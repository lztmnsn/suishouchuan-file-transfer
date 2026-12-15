/*
 * RateMeter 虚拟时钟单元测试（5 组用例）
 * 运行：node tests/test-ratemeter-unit.js
 */
const assert = require('assert');
const { RateMeter, TransferRecorder, TransferWakeLock } = require('../client/scripts/rtc-stats.js');

const results = [];
let now = 1000000;

function newMeter() {
    return new RateMeter({ windowMs: 5000, nowFn: () => now });
}

function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

// 用例 1：134 KB/s 稳态 240 秒（180 KB 与 88 KB 交替，均值 134 KB）
(function steady() {
    const meter = newMeter();
    const total = 31.5 * 1024 * 1024;
    let delivered = 0;
    const rates = [];
    for (let sec = 1; sec <= 240; sec++) {
        now += 1000;
        delivered = Math.min(total, delivered + (sec % 2 === 0 ? 180 : 88) * 1024);
        const snap = meter.sample(delivered, total);
        assert(isFiniteNumber(snap.speedBps), 'speed 必须是有限数');
        assert(snap.etaSec === null || snap.etaSec <= 86400, 'ETA 不得超过 86400');
        if (sec >= 10 && sec <= 230) rates.push(snap.speedBps);
    }
    const sorted = rates.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const ratio = median / (134 * 1024);
    assert(ratio >= 0.85 && ratio <= 1.15, '稳态误差应在 15% 内，实际 ' + ratio.toFixed(3));
    results.push({ case: 'steady_134KBps', medianKbps: +(median / 1024).toFixed(1), ratio: +ratio.toFixed(3) });
})();

// 用例 2：1 MB 突发 + 2 秒空档的背压锯齿
(function sawtooth() {
    const meter = newMeter();
    const total = 20 * 1024 * 1024;
    let delivered = 0;
    let maxRate = 0;
    for (let sec = 1; sec <= 60; sec++) {
        now += 1000;
        const burst = sec % 3 === 0 ? 1024 * 1024 : 0;
        delivered = Math.min(total, delivered + burst);
        const snap = meter.sample(delivered, total);
        assert(isFiniteNumber(snap.speedBps), '锯齿场景不得出现 NaN/Infinity');
        assert(snap.etaSec === null || snap.etaSec <= 86400, '锯齿场景 ETA 不得溢出');
        maxRate = Math.max(maxRate, snap.speedBps);
    }
    assert(maxRate < 2 * 1024 * 1024, '窗口速率不应超过 2 MB/s');
    results.push({ case: 'sawtooth', maxKbps: +(maxRate / 1024).toFixed(1) });
})();

// 用例 3：3 秒断流后恢复
(function stall() {
    const meter = newMeter();
    const total = 10 * 1024 * 1024;
    let delivered = 0;
    for (let sec = 1; sec <= 30; sec++) {
        now += 1000;
        const delta = (sec >= 15 && sec <= 17) ? 0 : 128 * 1024;
        delivered = Math.min(total, delivered + delta);
        const snap = meter.sample(delivered, total);
        assert(isFiniteNumber(snap.speedBps), '断流场景不得出现 NaN');
        assert(snap.etaSec === null || snap.etaSec <= 86400, '断流场景 ETA 不得溢出');
    }
    const after = meter.sample(delivered, total);
    assert(after.speedBps >= 100 * 1024, '恢复后速率应回到 100 KB/s 以上');
    results.push({ case: 'stall_3s', recoveredKbps: +(after.speedBps / 1024).toFixed(1) });
})();

// 用例 4：512 KB 瞬传（小于 1 秒）
(function instant() {
    const meter = newMeter();
    const total = 512 * 1024;
    now += 500;
    const snap = meter.sample(total, total);
    assert(isFiniteNumber(snap.speedBps), '瞬传场景不得出现 NaN');
    assert(snap.etaSec === null, '已传完时 ETA 应为 null');
    results.push({ case: 'instant_512KB', speedKbps: +(snap.speedBps / 1024).toFixed(1), eta: snap.etaSec });
})();

// 用例 5：取消后清理定时器
(function cleanup() {
    const meter = newMeter();
    meter.start(() => 0);
    assert(meter._timer !== null, '启动后应有定时器');
    meter.stop();
    assert(meter._timer === null, '停止后定时器必须清空');
    results.push({ case: 'cleanup', timerCleared: true });
})();

// 用例 6：双对端隔离（S-07）
(function recorderPeerIsolation() {
    const rec = new TransferRecorder({ enabled: true, nowFn: () => now });
    rec._onState({ peerId: 'peer-A', state: 'sending', name: 'a.bin', size: 1000, transferId: 'ta' });
    rec._onState({ peerId: 'peer-B', state: 'receiving', name: 'b.bin', size: 2000, transferId: 'tb' });
    rec.record({ peerId: 'peer-A', sent: 600, total: 1000, transferId: 'ta' });
    rec.record({ peerId: 'peer-B', sent: 800, total: 2000, transferId: 'tb' });
    rec._onState({ peerId: 'peer-B', state: 'idle', reason: '传输通道已关闭' });
    rec._onState({ peerId: 'peer-A', state: 'idle' });
    assert.strictEqual(rec.rows.length, 2, '应落账 2 条');
    const a = rec.rows.find(r => r.peerId === 'peer-A');
    const b = rec.rows.find(r => r.peerId === 'peer-B');
    assert(a && a.status === 'ok' && a.name === 'a.bin' && a.totalBytes === 1000, 'A 记录错误');
    assert(b && b.status === 'failed' && b.name === 'b.bin' && b.totalBytes === 2000 && b.bytes === 800, 'B 记录错误');
    results.push({ case: 'recorder_peer_isolation', ok: true });
})();

// 用例 7：无 progress 的早期失败（S-07）
(function recorderEarlyFail() {
    const rec = new TransferRecorder({ enabled: true, nowFn: () => now });
    rec._onState({ peerId: 'p', state: 'receiving', name: 'x', size: 4096, transferId: 't1' });
    now += 350;
    rec._onState({ peerId: 'p', state: 'idle', reason: '传输通道已关闭' });
    const row = rec.rows[0];
    assert(row && row.status === 'failed', '早期失败应标 failed');
    assert(row.bytes === 0 && row.totalBytes === 4096, 'bytes/total 应正确');
    assert(row.elapsedMs === 350, 'elapsed 应为 350，实际 ' + row.elapsedMs);
    results.push({ case: 'recorder_early_fail_no_progress', status: row.status, elapsedMs: row.elapsedMs });
})();

// 用例 8：WakeLock 竞态与并发去重（S-12/R-05）
(async function wakelockRace() {
    const lock = new TransferWakeLock();
    let requested = 0;
    let released = 0;
    const sentinels = [];
    const originalNavigator = global.navigator;
    try {
        Object.defineProperty(global, 'navigator', {
            configurable: true,
            value: {
                wakeLock: {
                    request: async () => {
                        requested += 1;
                        const s = {
                            released: false,
                            addEventListener() {},
                            release: async () => { released += 1; },
                        };
                        sentinels.push(s);
                        return s;
                    },
                },
            },
        });
        // ① request 挂起期间 release：解析后应自动归还
        const p1 = lock.request();
        await lock.release();
        await p1;
        assert(requested === 1 && released === 1 && lock._sentinel === null, '挂起期 release 应自动归还');
        // ② 并发两次 request 仅底层申请一次
        const p2 = lock.request();
        const p3 = lock.request();
        await Promise.all([p2, p3]);
        assert(requested === 2, '并发 request 底层应只调用 1 次（累计 2），实际 ' + requested);
        assert(lock._sentinel === sentinels[1], '应持有最新哨兵');
        await lock.release();
        assert(lock._sentinel === null && released === 2, 'release 应释放');
        results.push({ case: 'wakelock_race_and_dedup', requested, released });
    } finally {
        Object.defineProperty(global, 'navigator', { configurable: true, value: originalNavigator });
    }
})().then(() => {
    const summary = { pass: true, cases: results };
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
}).catch(err => {
    console.error('RATEMETER_FAIL ' + (err && err.message));
    process.exit(1);
});
