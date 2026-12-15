/*
 * OPT-3A/3B 传输中心纯模型与大文件内存安全预算单测：
 * 直接加载真实 client/scripts/ux-transfer-model.js（Node UMD + 浏览器 vm 双重验证），
 * 覆盖多文件队列、断链重试防重复回声、取消/离线清重试、原生 retryLastFile 协同、
 * 20/50/100MB 零 Blob 驻留、48MB/12条 FIFO 驱逐回收、SVG/thumb 安全降级、批量保存去重、
 * 安全上下文 SHA-256 及断链重试覆盖旧接收不卡死。
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const Model = require('../client/scripts/ux-transfer-model.js');

function fakeFile(name, size, type) {
    return { name, size, type: type || 'application/octet-stream' };
}

function fakeBlob(size, type, payload) {
    const data = payload || new Uint8Array(Math.min(size, 16));
    return {
        size,
        type: type || 'application/octet-stream',
        async arrayBuffer() {
            return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        },
    };
}

async function runTests() {
    let cases = 0;

    // Case 1: 多文件批量入队 -> 串行发送 -> 全部完成并释放本地 File 引用
    {
        let now = 1000;
        const store = Model.createTransferStore({ now: () => (now += 100) });
        const f1 = fakeFile('a.png', 2048, 'image/png');
        const f2 = fakeFile('b.pdf', 4096, 'application/pdf');
        const f3 = fakeFile('c.zip', 8192, 'application/zip');
        const batch = store.enqueueSendBatch({ peerId: 'p1', peerName: '手机 1', files: [f1, f2, f3] });
        assert.strictEqual(batch.length, 3);
        assert.strictEqual(store.getSnapshot().counts.queued, 3);

        for (const [idx, f] of [f1, f2, f3].entries()) {
            const tid = 't_' + idx;
            store.onTransferState({ peerId: 'p1', state: 'sending', name: f.name, size: f.size, transferId: tid });
            store.onTransferProgress({ peerId: 'p1', name: f.name, sent: f.size / 2, total: f.size, bps: 204800, etaSec: 2, transferId: tid });
            const mid = store.getItem(batch[idx].id);
            assert.strictEqual(mid.status, 'active');
            assert.strictEqual(mid.progress, 0.5);
            store.onTransferState({ peerId: 'p1', state: 'idle' });
            const doneItem = store.getItem(batch[idx].id);
            assert.strictEqual(doneItem.status, 'done');
            assert.strictEqual(doneItem.progress, 1);
            assert.strictEqual(doneItem.fileRef, null);
        }
        const snap = store.getSnapshot();
        assert.strictEqual(snap.counts.done, 3);
        assert.strictEqual(snap.counts.queued, 0);
        assert.strictEqual(snap.hasActive, false);
        cases += 1;
    }

    // Case 2: 发送中途断链（network.js 清空剩余队列）-> 剩余项转失败可重试 -> 重试回声去重不重复建项
    {
        const store = Model.createTransferStore();
        const f1 = fakeFile('one.png', 1000, 'image/png');
        const f2 = fakeFile('two.png', 2000, 'image/png');
        const f3 = fakeFile('three.png', 3000, 'image/png');
        const batch = store.enqueueSendBatch({ peerId: 'p2', peerName: '电脑 1', files: [f1, f2, f3] });

        store.onTransferState({ peerId: 'p2', state: 'sending', name: 'one.png', size: 1000, transferId: 't1' });
        store.onTransferState({ peerId: 'p2', state: 'idle' });
        store.onTransferState({ peerId: 'p2', state: 'sending', name: 'two.png', size: 2000, transferId: 't2' });
        store.onTransferState({ peerId: 'p2', state: 'idle', reason: '传输通道已关闭', retryable: true });
        store.onTransferReset({ peerId: 'p2', reason: '传输通道已关闭', retryable: true });

        const snapFail = store.getSnapshot();
        assert.strictEqual(snapFail.counts.done, 1);
        assert.strictEqual(snapFail.counts.failed, 2);
        assert.strictEqual(snapFail.counts.retryableSend, 2);
        assert.strictEqual(store.getItem(batch[1].id).reason, '传输通道已关闭');
        assert.strictEqual(store.getItem(batch[2].id).reason, '前置文件中断，待重试');

        const retryPlans = store.takeRetryFiles('p2');
        assert.strictEqual(retryPlans.length, 1);
        assert.deepStrictEqual(retryPlans[0].files, [f2, f3]);

        // 模拟 UI 层派发 files-selected 后再次进入 enqueueSendBatch：必须消费回声、总条数仍为 3
        const echoRes = store.enqueueSendBatch({ peerId: 'p2', peerName: '电脑 1', files: retryPlans[0].files });
        assert.strictEqual(echoRes.length, 2);
        assert.strictEqual(store.getSnapshot().counts.total, 3);
        assert.strictEqual(store.getSnapshot().counts.queued, 2);

        store.onTransferState({ peerId: 'p2', state: 'sending', name: 'two.png', size: 2000, transferId: 't2b' });
        store.onTransferState({ peerId: 'p2', state: 'idle' });
        store.onTransferState({ peerId: 'p2', state: 'sending', name: 'three.png', size: 3000, transferId: 't3b' });
        store.onTransferState({ peerId: 'p2', state: 'idle' });
        assert.strictEqual(store.getSnapshot().counts.done, 3);
        cases += 1;
    }

    // Case 3: 主动取消与对端离线（S-04 / D2C）必须清空 retryable 与 fileRef
    {
        const store = Model.createTransferStore();
        const f1 = fakeFile('cancel.bin', 5000);
        const f2 = fakeFile('wait.bin', 5000);
        store.enqueueSendBatch({ peerId: 'p3', files: [f1, f2] });
        store.onTransferState({ peerId: 'p3', state: 'sending', name: 'cancel.bin', size: 5000, transferId: 'c1' });
        store.onTransferState({ peerId: 'p3', state: 'idle', reason: '已取消传输', retryable: false });
        assert.strictEqual(store.getSnapshot().counts.cancelled, 2);
        assert.strictEqual(store.getSnapshot().counts.retryableSend, 0);
        assert.deepStrictEqual(store.takeRetryFiles('p3'), []);

        const f3 = fakeFile('drop.bin', 5000);
        store.enqueueSendBatch({ peerId: 'p4', files: [f3] });
        store.onTransferState({ peerId: 'p4', state: 'sending', name: 'drop.bin', size: 5000, transferId: 'd1' });
        store.onTransferState({ peerId: 'p4', state: 'idle', reason: '传输超时，已复位', retryable: true });
        assert.strictEqual(store.getSnapshot().counts.retryableSend, 1);
        store.onPeerLeft('p4');
        assert.strictEqual(store.getSnapshot().counts.retryableSend, 0);
        cases += 1;
    }

    // Case 4: 原生 #btnRetryTransfer（未走 files-selected）复用同名失败记录
    {
        const store = Model.createTransferStore();
        const f = fakeFile('native-retry.bin', 4096);
        const [item] = store.enqueueSendBatch({ peerId: 'p5', files: [f] });
        store.onTransferState({ peerId: 'p5', state: 'sending', name: 'native-retry.bin', size: 4096, transferId: 'n1' });
        store.onTransferState({ peerId: 'p5', state: 'idle', reason: '传输通道异常', retryable: true });
        assert.strictEqual(store.getItem(item.id).status, 'failed');

        store.onTransferState({ peerId: 'p5', state: 'sending', name: 'native-retry.bin', size: 4096, transferId: 'n2' });
        assert.strictEqual(store.getSnapshot().counts.total, 1);
        assert.strictEqual(store.getItem(item.id).status, 'active');
        store.onTransferState({ peerId: 'p5', state: 'idle' });
        assert.strictEqual(store.getItem(item.id).status, 'done');
        cases += 1;
    }

    // Case 5: P1 大文件（20MB / 50MB / 100MB）严禁驻留 Blob，内存预算占用保持为 0
    {
        const store = Model.createTransferStore();
        for (const mb of [20, 50, 100]) {
            const bytes = mb * 1024 * 1024;
            const name = 'p1-' + mb + 'mb.bin';
            store.onTransferState({ peerId: 'p1', state: 'receiving', name, size: bytes, transferId: 'rx_' + mb });
            const rec = store.onFileReceived({ name, mime: 'application/octet-stream', size: bytes, blob: fakeBlob(bytes) });
            assert.strictEqual(rec.blob, null, mb + 'MB 文件绝不可留 Blob');
            assert.strictEqual(rec.blobRetained, false);
            assert.strictEqual(rec.retainReason, 'over_size_limit');
        }
        const snap = store.getSnapshot();
        assert.strictEqual(snap.counts.done, 3);
        assert.strictEqual(snap.budget.usedBytes, 0);
        assert.strictEqual(snap.budget.usedCount, 0);
        cases += 1;
    }

    // Case 6: 48MB 总预算与 12 条上限 FIFO 驱逐并精确触发 onEvictBlob 回收回调
    {
        const evicted = [];
        const store = Model.createTransferStore({ onEvictBlob: it => evicted.push({ id: it.id, reason: it.retainReason }) });
        const mb10 = 10 * 1024 * 1024;
        const ids = [];
        for (let i = 1; i <= 6; i += 1) {
            const rec = store.onFileReceived({ name: 'vid_' + i + '.bin', mime: 'application/octet-stream', size: mb10, blob: fakeBlob(mb10) });
            ids.push(rec.id);
        }
        const snap1 = store.getSnapshot();
        assert.strictEqual(snap1.budget.usedBytes, 40 * 1024 * 1024);
        assert.strictEqual(snap1.budget.usedCount, 4);
        assert.strictEqual(store.getItem(ids[0]).blob, null);
        assert.strictEqual(store.getItem(ids[1]).blob, null);
        assert.strictEqual(store.getItem(ids[5]).blobRetained, true);
        assert.strictEqual(evicted.length, 2);
        assert.strictEqual(evicted[0].reason, 'evicted_budget');

        // 再收 12 个小图，触发 maxRetainedItems=12 上限驱逐
        for (let j = 1; j <= 12; j += 1) {
            store.onFileReceived({ name: 'pic_' + j + '.png', mime: 'image/png', size: 1024, blob: fakeBlob(1024, 'image/png') });
        }
        const snap2 = store.getSnapshot();
        assert.strictEqual(snap2.budget.usedCount, 12);
        assert.ok(evicted.some(e => e.reason === 'evicted_count'));
        cases += 1;
    }

    // Case 7: SVG 安全降级与缩略图白名单校验（对齐 D3 回归基线）
    {
        const svg1 = Model.classifyFile('x.svg', 'image/svg+xml');
        const svg2 = Model.classifyFile('x2.svg', 'IMAGE/SVG+XML; charset=utf-8');
        const svg3 = Model.classifyFile('disguised.SVG', 'application/octet-stream');
        for (const s of [svg1, svg2, svg3]) {
            assert.strictEqual(s.isSvg, true);
            assert.strictEqual(s.previewable, false);
            assert.strictEqual(s.downloadMime, 'application/octet-stream');
        }
        const extPng = Model.classifyFile('noext.png', 'application/octet-stream');
        assert.strictEqual(extPng.isImage, true);
        assert.strictEqual(extPng.previewable, true);
        assert.strictEqual(extPng.safeMime, 'image/png');

        assert.strictEqual(Model.sanitizeThumb('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), '');
        assert.strictEqual(Model.sanitizeThumb('data:image/jpeg;base64,' + 'A'.repeat(14001)), '');
        const okThumb = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
        assert.strictEqual(Model.sanitizeThumb(okThumb), okThumb);

        const store = Model.createTransferStore();
        const svgRec = store.onFileReceived({
            name: 'evil.svg',
            mime: 'image/svg+xml',
            size: 128,
            blob: fakeBlob(128, 'image/svg+xml'),
            thumb: okThumb,
        });
        assert.strictEqual(svgRec.previewable, false);
        assert.strictEqual(svgRec.thumb, '');
        assert.strictEqual(svgRec.downloadMime, 'application/octet-stream');
        cases += 1;
    }

    // Case 8: 批量保存计划、路径字符清洗、重名自动去重与大文件跳过提示
    {
        const store = Model.createTransferStore();
        store.onFileReceived({ name: '../dir/photo.png', mime: 'image/png', size: 512, blob: fakeBlob(512, 'image/png') });
        store.onFileReceived({ name: '..\\dir\\photo.png', mime: 'image/png', size: 512, blob: fakeBlob(512, 'image/png') });
        store.onFileReceived({ name: 'big.iso', mime: 'application/octet-stream', size: 25 * 1024 * 1024, blob: fakeBlob(25 * 1024 * 1024) });
        store.onFileReceived({ name: 'vec.svg', mime: 'image/svg+xml', size: 100, blob: fakeBlob(100, 'image/svg+xml') });

        const plan = store.buildBatchSavePlan();
        assert.strictEqual(plan.savableCount, 3);
        assert.strictEqual(plan.skippedLargeCount, 1);
        assert.strictEqual(plan.entries[0].fileName, '_dir_photo.png');
        assert.strictEqual(plan.entries[1].fileName, '_dir_photo (2).png');
        assert.strictEqual(plan.entries[2].fileName, 'vec.svg');
        assert.strictEqual(plan.entries[2].downloadMime, 'application/octet-stream');
        assert.strictEqual(plan.entries[1].delayMs, Model.DEFAULT_LIMITS.batchSaveDelayMs);
        assert.ok(plan.notice.includes('1 个超过'), '应提示跳过了大文件');
        cases += 1;
    }

    // Case 9: 安全上下文异步 SHA-256 校验（真实 subtle 计算 + 非安全上下文降级 + 超限跳过）
    {
        const bytes = new TextEncoder().encode('suishouchuan-opt3-integrity-check');
        const expected = crypto.createHash('sha256').update(bytes).digest('hex');
        const subtle = crypto.webcrypto && crypto.webcrypto.subtle;
        assert.ok(subtle, 'Node 环境应具备 webcrypto.subtle');

        const okRes = await Model.computeSha256IfEligible(fakeBlob(bytes.byteLength, 'text/plain', bytes), {
            isSecureContext: true,
            subtle,
        });
        assert.strictEqual(okRes.ok, true);
        assert.strictEqual(okRes.status, 'verified');
        assert.strictEqual(okRes.sha256, expected);
        assert.strictEqual(okRes.shortHash, expected.slice(0, 8));

        const insecureRes = await Model.computeSha256IfEligible(fakeBlob(bytes.byteLength, 'text/plain', bytes), {
            isSecureContext: false,
            subtle,
        });
        assert.strictEqual(insecureRes.ok, false);
        assert.strictEqual(insecureRes.status, 'unsupported_context');

        const largeRes = await Model.computeSha256IfEligible(fakeBlob(20 * 1024 * 1024), {
            isSecureContext: true,
            subtle,
        });
        assert.strictEqual(largeRes.ok, false);
        assert.strictEqual(largeRes.status, 'skipped_large');
        cases += 1;
    }

    // Case 10: 浏览器 vm 沙箱挂载验证与 clearAll 回收全部活跃 Blob
    {
        const code = fs.readFileSync(path.join(__dirname, '..', 'client', 'scripts', 'ux-transfer-model.js'), 'utf8');
        const sandbox = { window: {}, globalThis: null, console };
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(code, sandbox, { filename: 'client/scripts/ux-transfer-model.js' });
        const BrowserModel = sandbox.window.UxTransferModel;
        assert.ok(BrowserModel && typeof BrowserModel.createTransferStore === 'function');

        let clearedCount = 0;
        const store = BrowserModel.createTransferStore({ onEvictBlob: () => { clearedCount += 1; } });
        store.onFileReceived({ name: 'a.png', mime: 'image/png', size: 100, blob: fakeBlob(100, 'image/png') });
        store.onFileReceived({ name: 'b.png', mime: 'image/png', size: 200, blob: fakeBlob(200, 'image/png') });
        assert.strictEqual(store.clearAll(), 2);
        assert.strictEqual(clearedCount, 2);
        assert.strictEqual(store.getSnapshot().counts.total, 0);
        cases += 1;
    }

    // Case 11: 接收端旧传输被重发覆盖不卡死 + 建连超时首项保留原原因 + 离线清理残余重试回声
    {
        const store = Model.createTransferStore();
        const rx1 = store.onTransferState({ peerId: 'p6', state: 'receiving', name: 'retry.bin', size: 4096, transferId: 'r1' });
        const rx2 = store.onTransferState({ peerId: 'p6', state: 'receiving', name: 'retry.bin', size: 4096, transferId: 'r2' });
        assert.strictEqual(store.getItem(rx1.id).status, 'failed');
        assert.strictEqual(store.getItem(rx1.id).reason, '接收被新传输覆盖');
        assert.strictEqual(store.getItem(rx2.id).status, 'active');

        store.onFileReceived({ name: 'retry.bin', mime: 'application/octet-stream', size: 4096, blob: fakeBlob(4096) });
        assert.strictEqual(store.getItem(rx2.id).status, 'done');
        assert.strictEqual(store.getSnapshot().hasActive, false);

        const q1 = fakeFile('first.txt', 100, 'text/plain');
        const q2 = fakeFile('second.txt', 200, 'text/plain');
        const [i1, i2] = store.enqueueSendBatch({ peerId: 'p7', files: [q1, q2] });
        store.onTransferState({ peerId: 'p7', state: 'idle', reason: '连接尚未建立，请稍后重试', retryable: true });
        assert.strictEqual(store.getItem(i1.id).reason, '连接尚未建立，请稍后重试');
        assert.strictEqual(store.getItem(i2.id).reason, '前置文件中断，待重试');

        const plans = store.takeRetryFiles('p7');
        assert.strictEqual(plans.length, 1);
        store.onPeerLeft('p7');
        // 离线已清空回声：后续若重新入队同一文件对象应正常建新项而非误吞
        const fresh = store.enqueueSendBatch({ peerId: 'p7', files: [q1] });
        assert.strictEqual(fresh.length, 1);
        assert.notStrictEqual(fresh[0].id, i1.id);
        cases += 1;
    }

    console.log('TRANSFER_MODEL_UNIT_PASS cases=' + cases);
}

runTests().catch(err => {
    console.error('TRANSFER_MODEL_UNIT_FAIL', err);
    process.exit(1);
});
