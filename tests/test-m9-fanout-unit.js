'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const FanoutScheduler = require('../client/scripts/fanout-scheduler.js');

const ROOT = path.resolve(__dirname, '..');

function runTests() {
    let passed = 0;
    function test(name, fn) {
        fn();
        passed += 1;
        console.log('PASS:', name);
    }

    // 1. 默认最大 3 路并发不越界 + 完成后自动接力
    test('M9-01: 3-way concurrency cap & automatic relay across 7 targets', () => {
        const dispatched = [];
        const sched = new FanoutScheduler({
            maxConcurrent: 3,
            inactivityTimeoutMs: 0,
            dispatch(peerId) {
                dispatched.push(peerId);
                return true;
            },
        });

        const snap0 = sched.start(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p2']);
        assert.strictEqual(snap0.total, 7, 'duplicate peerIds must be deduplicated');
        assert.strictEqual(snap0.sending, 3, 'initial sending slots must equal 3');
        assert.strictEqual(snap0.queued, 4, 'remaining 4 must stay queued');
        assert.deepStrictEqual(dispatched, ['p1', 'p2', 'p3']);

        assert.strictEqual(sched.markDone('p2'), true);
        let snap = sched.getSnapshot();
        assert.strictEqual(snap.sending, 3);
        assert.strictEqual(snap.done, 1);
        assert.strictEqual(snap.queued, 3);
        assert.deepStrictEqual(dispatched, ['p1', 'p2', 'p3', 'p4']);

        sched.markDone('p1');
        sched.markDone('p3');
        sched.markDone('p4');
        sched.markDone('p5');
        sched.markDone('p6');
        sched.markDone('p7');
        snap = sched.getSnapshot();
        assert.strictEqual(snap.running, false);
        assert.strictEqual(snap.done, 7);
        assert.strictEqual(snap.error, 0);
        assert.strictEqual(snap.maxRunningObserved, 3, 'max concurrent must never exceed 3');
        assert.deepStrictEqual(dispatched, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
    });

    // 2. 单台故障隔离：发送中报错 + 派发抛异常均不阻塞队列接力
    test('M9-02: single target failure and sync dispatch throw isolate fault and continue', () => {
        const dispatched = [];
        const sched = new FanoutScheduler({
            maxConcurrent: 3,
            inactivityTimeoutMs: 0,
            dispatch(peerId) {
                dispatched.push(peerId);
                if (peerId === 'p2') throw new Error('channel closed');
                if (peerId === 'p4') return false;
                return true;
            },
        });

        const snap0 = sched.start(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
        // p2 sync-throws -> p4 returns false -> p5 & p6 immediately fill slots alongside p1 & p3
        assert.strictEqual(snap0.error, 2);
        assert.strictEqual(snap0.sending, 3);
        assert.strictEqual(snap0.queued, 1);
        assert.strictEqual(sched.isTargetSending('p1'), true);
        assert.strictEqual(sched.isTargetSending('p3'), true);
        assert.strictEqual(sched.isTargetSending('p5'), true);

        sched.markError('p3', 'timeout');
        const snap1 = sched.getSnapshot();
        assert.strictEqual(snap1.error, 3);
        assert.strictEqual(snap1.sending, 3);
        assert.strictEqual(sched.isTargetSending('p6'), true);

        sched.markDone('p1');
        sched.markDone('p5');
        sched.markDone('p6');
        const snapEnd = sched.getSnapshot();
        assert.strictEqual(snapEnd.running, false);
        assert.strictEqual(snapEnd.done, 3);
        assert.strictEqual(snapEnd.error, 3);
        assert.strictEqual(snapEnd.maxRunningObserved <= 3, true);
    });

    // 3. 目标离房（sending 中离房自动接力；queued 中离房标 cancelled）
    test('M9-03: peer-left frees sending slot and cancels queued peer', () => {
        const dispatched = [];
        const sched = new FanoutScheduler({
            maxConcurrent: 3,
            inactivityTimeoutMs: 0,
            dispatch(peerId) {
                dispatched.push(peerId);
                return true;
            },
        });

        sched.start(['a', 'b', 'c', 'd', 'e']);
        assert.strictEqual(sched.onTargetLeft('d'), true);
        let snap = sched.getSnapshot();
        assert.strictEqual(snap.cancelled, 1);
        assert.strictEqual(snap.queued, 1);

        assert.strictEqual(sched.onTargetLeft('b'), true);
        snap = sched.getSnapshot();
        assert.strictEqual(snap.error, 1);
        assert.strictEqual(snap.sending, 3);
        assert.deepStrictEqual(dispatched, ['a', 'b', 'c', 'e']);
    });

    // 4. cancelRemaining 只取消 queued，不影响 sending / done
    test('M9-04: cancelRemaining cancels only queued items without disturbing active/done', () => {
        const sched = new FanoutScheduler({
            maxConcurrent: 3,
            inactivityTimeoutMs: 0,
            dispatch() { return true; },
        });

        sched.start(['p1', 'p2', 'p3', 'p4', 'p5']);
        sched.markDone('p1'); // p4 starts
        const cancelledCount = sched.cancelRemaining();
        assert.strictEqual(cancelledCount, 1, 'only p5 was queued');

        const snap = sched.getSnapshot();
        assert.strictEqual(snap.done, 1);
        assert.strictEqual(snap.sending, 3);
        assert.strictEqual(snap.cancelled, 1);
        assert.strictEqual(snap.queued, 0);

        sched.markDone('p2');
        sched.markDone('p3');
        sched.markDone('p4');
        const end = sched.getSnapshot();
        assert.strictEqual(end.running, false);
        assert.strictEqual(end.done, 4);
        assert.strictEqual(end.cancelled, 1);
    });

    // 5. 看门狗超时兜底与 touchTarget 续期
    test('M9-05: inactivity watchdog fires on stall and resets on touchTarget', () => {
        const scheduledTimers = new Map();
        let nextTid = 1;
        const sched = new FanoutScheduler({
            maxConcurrent: 2,
            inactivityTimeoutMs: 1000,
            setTimer(fn) {
                const id = nextTid++;
                scheduledTimers.set(id, function () {
                    scheduledTimers.delete(id);
                    fn();
                });
                return id;
            },
            clearTimer(id) {
                scheduledTimers.delete(id);
            },
            dispatch() { return true; },
        });

        sched.start(['t1', 't2', 't3']);
        assert.strictEqual(scheduledTimers.size, 2);
        const firstTimerIds = Array.from(scheduledTimers.keys());
        assert.strictEqual(sched.touchTarget('t1'), true);
        // t1 timer was replaced
        assert.strictEqual(scheduledTimers.has(firstTimerIds[0]), false);
        assert.strictEqual(scheduledTimers.size, 2);

        // Trigger t2 timeout
        const t2Cb = scheduledTimers.get(firstTimerIds[1]);
        assert.strictEqual(typeof t2Cb, 'function');
        t2Cb();

        const snap = sched.getSnapshot();
        assert.strictEqual(snap.error, 1);
        assert.strictEqual(snap.sending, 2, 't3 must fill freed slot');
        assert.strictEqual(sched.isTargetSending('t3'), true);
        sched.reset();
        assert.strictEqual(scheduledTimers.size, 0);
    });

    // 6. 静态契约：版本 v2.1.0 不变、DOM 相邻红线、SW 预缓存与 CSS 按钮规则完整
    test('M9-06: static contracts for index.html, service-worker.js, ux-fanout.js and CSS', () => {
        const html = fs.readFileSync(path.join(ROOT, 'client/index.html'), 'utf8');
        const sw = fs.readFileSync(path.join(ROOT, 'client/service-worker.js'), 'utf8');
        const css = fs.readFileSync(path.join(ROOT, 'client/styles/v3-apple.css'), 'utf8');
        const fanoutUi = fs.readFileSync(path.join(ROOT, 'client/scripts/ux-fanout.js'), 'utf8');
        const cfg = fs.readFileSync(path.join(ROOT, 'server/config.js'), 'utf8');

        assert.ok(cfg.includes("'v3.0.1'"), 'server/config.js must be v3.0.0');
        assert.ok(html.includes('v3.0.1'), 'client/index.html must be v3.0.0');
        assert.ok(sw.includes("CACHE_NAME = 'suishouchuan-v3.0.1'"), 'SW CACHE_NAME must be suishouchuan-v3.0.0');

        assert.ok(html.includes('<x-peers class="center"></x-peers>\n        <x-no-peers') ||
            html.includes('<x-peers class="center"></x-peers>\r\n        <x-no-peers') ||
            html.includes('<x-peers class="center"></x-peers>\n    <x-no-peers') ||
            html.includes('<x-peers class="center"></x-peers>\r\n    <x-no-peers'),
            '<x-peers> and <x-no-peers> must remain adjacent siblings');

        assert.ok(html.includes('scripts/fanout-scheduler.js'), 'index.html must load fanout-scheduler.js');
        assert.ok(html.includes('scripts/ux-fanout.js'), 'index.html must load ux-fanout.js');
        assert.ok(sw.includes("'scripts/fanout-scheduler.js'"), 'SW urlsToCache must include fanout-scheduler.js');
        assert.ok(sw.includes("'scripts/ux-fanout.js'"), 'SW urlsToCache must include ux-fanout.js');

        assert.ok(fanoutUi.includes("fireEvent('files-selected'"), 'ux-fanout.js must fire real files-selected event');
        assert.ok(fanoutUi.includes("fireEvent('send-text'"), 'ux-fanout.js must fire send-text event');
        assert.ok(css.includes('.v2-fanout-bar'), 'v3-apple.css must include .v2-fanout-bar');
        assert.ok(css.includes('.v3-peer-check'), 'v3-apple.css must include .v3-peer-check');
        assert.ok(html.includes('id="download"'), 'index.html must include #download');
    });

    console.log(`ALL_M9_FANOUT_UNIT_PASS (${passed}/${passed})`);
}

runTests();
