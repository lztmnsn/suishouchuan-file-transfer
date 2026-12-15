/*
 * Phase 2B-2A / A1 OPFS 流式落盘与 32MB 滑动信用反压真实源码单测：
 * 用 Node vm 沙箱直接加载真实 client/scripts/opfs-worker.js 与 client/scripts/opfs-stream.js，
 * 严禁跨 realm 使用 assert.deepStrictEqual（统一逐字段 assert.strictEqual）。
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadOpfsModules() {
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        Promise,
        Uint8Array,
        ArrayBuffer,
        Blob,
        window: {},
        navigator: {},
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const workerCode = fs.readFileSync(
        path.join(__dirname, '..', 'client', 'scripts', 'opfs-worker.js'),
        'utf8'
    );
    vm.runInContext(
        workerCode + '\n;globalThis.__workerFactory = globalThis.__createOpfsWorkerHandler;',
        sandbox,
        { filename: 'client/scripts/opfs-worker.js' }
    );

    const streamCode = fs.readFileSync(
        path.join(__dirname, '..', 'client', 'scripts', 'opfs-stream.js'),
        'utf8'
    );
    vm.runInContext(
        streamCode + '\n;globalThis.__opfsStream = globalThis.OpfsStream;',
        sandbox,
        { filename: 'client/scripts/opfs-stream.js' }
    );

    assert.strictEqual(typeof sandbox.__workerFactory, 'function', '未能加载真实 opfs-worker.js');
    assert.ok(sandbox.__opfsStream && sandbox.__opfsStream.OpfsFileDigester, '未能加载真实 opfs-stream.js');
    return {
        createOpfsWorkerHandler: sandbox.__workerFactory,
        OpfsStream: sandbox.__opfsStream,
    };
}

/**
 * 内存虚拟 OPFS 目录（严格模拟 SyncAccessHandle 独占锁、createWritable、quota 报错与 getFile）。
 */
function makeFakeOpfsRoot(options) {
    const opts = options || {};
    const files = new Map(); // name -> { buf: Buffer, locked: boolean }
    const stats = { syncWrites: 0, writableWrites: 0, flushes: 0, removes: 0 };

    function ensureEntry(name, create) {
        if (!files.has(name)) {
            if (!create) throw new Error('NotFoundError: ' + name);
            files.set(name, { buf: Buffer.alloc(0), locked: false });
        }
        return files.get(name);
    }

    function writeAt(entry, dataView, offset) {
        if (opts.failWriteAfterBytes != null && (offset + dataView.byteLength) > opts.failWriteAfterBytes) {
            const err = new Error('Simulated disk full');
            err.name = 'QuotaExceededError';
            throw err;
        }
        const src = Buffer.from(dataView.buffer, dataView.byteOffset, dataView.byteLength);
        const end = offset + src.length;
        if (end > entry.buf.length) {
            const grown = Buffer.alloc(end);
            entry.buf.copy(grown, 0);
            entry.buf = grown;
        }
        src.copy(entry.buf, offset);
        return src.length;
    }

    const rootDir = {
        files,
        stats,
        async getFileHandle(name, hOpts) {
            const create = !!(hOpts && hOpts.create);
            const entry = ensureEntry(name, create);
            const handle = {
                name,
                async getFile() {
                    if (entry.locked) {
                        const err = new Error('NoModificationAllowedError: handle still locked');
                        err.name = 'NoModificationAllowedError';
                        throw err;
                    }
                    const snapshot = Buffer.from(entry.buf);
                    return {
                        name,
                        size: snapshot.length,
                        type: 'application/octet-stream',
                        async arrayBuffer() {
                            return snapshot.buffer.slice(
                                snapshot.byteOffset,
                                snapshot.byteOffset + snapshot.byteLength
                            );
                        },
                    };
                },
            };

            if (opts.supportSyncHandle !== false) {
                handle.createSyncAccessHandle = async () => {
                    if (entry.locked) throw new Error('Already locked');
                    entry.locked = true;
                    return {
                        getSize: () => entry.buf.length,
                        write(view, wOpts) {
                            stats.syncWrites += 1;
                            const at = (wOpts && typeof wOpts.at === 'number') ? wOpts.at : entry.buf.length;
                            return writeAt(entry, view, at);
                        },
                        truncate(size) {
                            const n = Math.max(0, Math.floor(Number(size) || 0));
                            if (n < entry.buf.length) entry.buf = Buffer.from(entry.buf.subarray(0, n));
                            else if (n > entry.buf.length) {
                                const grown = Buffer.alloc(n);
                                entry.buf.copy(grown, 0);
                                entry.buf = grown;
                            }
                        },
                        flush() {
                            stats.flushes += 1;
                        },
                        close() {
                            entry.locked = false;
                        },
                    };
                };
            }

            if (opts.supportWritable !== false) {
                handle.createWritable = async (wOpts) => {
                    if (entry.locked) throw new Error('Already locked');
                    entry.locked = true;
                    if (!wOpts || !wOpts.keepExistingData) entry.buf = Buffer.alloc(0);
                    let cursor = entry.buf.length;
                    return {
                        async write(payload) {
                            stats.writableWrites += 1;
                            if (payload && payload.type === 'write') {
                                const pos = typeof payload.position === 'number' ? payload.position : cursor;
                                const written = writeAt(entry, payload.data, pos);
                                cursor = pos + written;
                            } else {
                                const written = writeAt(entry, payload, cursor);
                                cursor += written;
                            }
                        },
                        async truncate(size) {
                            const n = Math.max(0, Math.floor(Number(size) || 0));
                            entry.buf = Buffer.from(entry.buf.subarray(0, n));
                            cursor = n;
                        },
                        async close() {
                            entry.locked = false;
                        },
                        async abort() {
                            entry.locked = false;
                        },
                    };
                };
            }

            return handle;
        },
        async removeEntry(name) {
            if (!files.has(name)) {
                const err = new Error('NotFoundError');
                err.name = 'NotFoundError';
                throw err;
            }
            files.delete(name);
            stats.removes += 1;
        },
        async *keys() {
            for (const k of Array.from(files.keys())) {
                yield k;
            }
        },
    };
    return rootDir;
}

function makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage) {
    return () => {
        const handler = createOpfsWorkerHandler({ storage: fakeStorage });
        const worker = {
            onmessage: null,
            onerror: null,
            terminated: false,
            postMessage(msg) {
                if (this.terminated) return;
                Promise.resolve().then(() => handler.handleMessage(msg)).then((resp) => {
                    if (!this.terminated && typeof this.onmessage === 'function') {
                        this.onmessage({ data: resp });
                    }
                });
            },
            terminate() {
                this.terminated = true;
            },
        };
        return worker;
    };
}

async function runTests() {
    const { createOpfsWorkerHandler, OpfsStream } = loadOpfsModules();
    let cases = 0;

    // Case 1: 小文件（<64MB）绝不触发 OPFS，保持原内存链路零退化
    {
        const res = await OpfsStream.checkOpfsEligibility(63 * 1024 * 1024, {
            isSecureContext: true,
            storage: { getDirectory: async () => ({}) },
        });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.mode, 'memory');
        assert.strictEqual(res.reason, 'BELOW_THRESHOLD');
        cases += 1;
    }

    // Case 2: 非安全上下文拦截
    {
        const res = await OpfsStream.checkOpfsEligibility(128 * 1024 * 1024, {
            isSecureContext: false,
            storage: { getDirectory: async () => ({}) },
        });
        assert.strictEqual(res.eligible, false);
        assert.strictEqual(res.reason, 'INSECURE_CONTEXT');
        cases += 1;
    }

    // Case 3: 存储配额不足拦截（预留安全余量），配额充足放行
    {
        const low = await OpfsStream.checkOpfsEligibility(200 * 1024 * 1024, {
            isSecureContext: true,
            storage: {
                getDirectory: async () => ({}),
                estimate: async () => ({ quota: 250 * 1024 * 1024, usage: 50 * 1024 * 1024 }),
            },
            hasWorker: true,
        });
        assert.strictEqual(low.eligible, false);
        assert.strictEqual(low.reason, 'QUOTA_INSUFFICIENT');

        const ok = await OpfsStream.checkOpfsEligibility(200 * 1024 * 1024, {
            isSecureContext: true,
            storage: {
                getDirectory: async () => ({}),
                estimate: async () => ({ quota: 1024 * 1024 * 1024, usage: 100 * 1024 * 1024 }),
            },
            hasWorker: true,
        });
        assert.strictEqual(ok.eligible, true);
        assert.strictEqual(ok.mode, 'opfs-worker');
        assert.strictEqual(ok.reason, 'OK');
        cases += 1;
    }

    // Case 4: Worker SyncAccessHandle 轨道流式写盘 + 批量合并 + 完传 getFile() 逐字节 SHA-256 一致
    {
        const root = makeFakeOpfsRoot({ supportSyncHandle: true, supportWritable: false });
        const fakeStorage = { getDirectory: async () => root };
        const raw = crypto.randomBytes(512 * 1024 + 321); // ~512KB
        let completed = null;
        const persistedLog = [];
        const digester = new OpfsStream.OpfsFileDigester(
            { name: 'movie.mkv', mime: 'video/x-matroska', size: raw.length, thumb: '' },
            (file) => { completed = file; },
            {
                batchBytes: 128 * 1024,
                storage: fakeStorage,
                createWorker: makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage),
                onPersisted: (p) => persistedLog.push(p),
            }
        );
        for (let off = 0; off < raw.length; off += 32768) {
            digester.unchunk(new Uint8Array(raw.subarray(off, Math.min(raw.length, off + 32768))));
        }
        await digester.waitIdle();
        assert.ok(completed, 'Worker 轨道完传未触发回调');
        assert.strictEqual(completed.storageMode, 'worker');
        assert.strictEqual(completed.size, raw.length);
        assert.strictEqual(completed.blob.size, raw.length);
        assert.ok(root.stats.syncWrites <= 6, '应经批量合并减少 IPC 次数，实际=' + root.stats.syncWrites);
        assert.strictEqual(persistedLog[persistedLog.length - 1], raw.length);
        const gotBuf = Buffer.from(await completed.blob.arrayBuffer());
        assert.strictEqual(sha256Hex(gotBuf), sha256Hex(raw), 'Worker 轨道 SHA-256 必须逐字节一致');
        // 调用 releaseTempFile 释放临时文件
        await completed.releaseTempFile();
        assert.strictEqual(root.files.size, 0, 'releaseTempFile 应清理 OPFS 临时文件');
        cases += 1;
    }

    // Case 5: Worker 不支持 SyncAccessHandle 时自动降级主线程 createWritable 并逐字节一致
    {
        const root = makeFakeOpfsRoot({ supportSyncHandle: false, supportWritable: true });
        const fakeStorage = { getDirectory: async () => root };
        const raw = crypto.randomBytes(300 * 1024 + 99);
        let completed = null;
        const digester = new OpfsStream.OpfsFileDigester(
            { name: 'archive.zip', mime: 'application/zip', size: raw.length, thumb: '' },
            (file) => { completed = file; },
            {
                batchBytes: 96 * 1024,
                storage: fakeStorage,
                createWorker: makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage),
            }
        );
        for (let off = 0; off < raw.length; off += 32768) {
            digester.unchunk(new Uint8Array(raw.subarray(off, Math.min(raw.length, off + 32768))));
        }
        await digester.waitIdle();
        assert.ok(completed, 'createWritable 降级轨道未触发回调');
        assert.strictEqual(completed.storageMode, 'writable');
        assert.ok(root.stats.writableWrites >= 3);
        const gotBuf = Buffer.from(await completed.blob.arrayBuffer());
        assert.strictEqual(sha256Hex(gotBuf), sha256Hex(raw), 'createWritable 轨道 SHA-256 必须一致');
        await completed.releaseTempFile();
        assert.strictEqual(root.files.size, 0);
        cases += 1;
    }

    // Case 6: 断点续传 freezeForResume / unfreezeAt 丢弃未刷盘尾部并从精确落盘偏移续传
    {
        const root = makeFakeOpfsRoot({ supportSyncHandle: true });
        const fakeStorage = { getDirectory: async () => root };
        const raw = crypto.randomBytes(400 * 1024 + 517);
        let completed = null;
        const digester = new OpfsStream.OpfsFileDigester(
            { name: 'iso.bin', mime: 'application/octet-stream', size: raw.length, thumb: '' },
            (file) => { completed = file; },
            {
                batchBytes: 128 * 1024,
                storage: fakeStorage,
                createWorker: makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage),
            }
        );
        // 喂入 200KB：128KB 已刷盘，72KB 仍在 pending 未刷盘
        for (let off = 0; off < 200 * 1024; off += 32768) {
            digester.unchunk(new Uint8Array(raw.subarray(off, Math.min(200 * 1024, off + 32768))));
        }
        const safeOffset = await digester.freezeForResume();
        assert.strictEqual(safeOffset, 128 * 1024, '冻结应返回严格已落盘偏移 128KB');
        assert.strictEqual(digester.bytesReceived, safeOffset);
        // 冻结期间旧通道残片到达不得污染数据
        digester.unchunk(new Uint8Array(4096));
        assert.strictEqual(digester.bytesReceived, safeOffset);

        // 错误偏移拒绝解冻
        assert.strictEqual(await digester.unfreezeAt(safeOffset + 1024), false);
        // 精确偏移解冻并续传剩余部分
        assert.strictEqual(await digester.unfreezeAt(safeOffset), true);
        for (let off = safeOffset; off < raw.length; off += 32768) {
            digester.unchunk(new Uint8Array(raw.subarray(off, Math.min(raw.length, off + 32768))));
        }
        await digester.waitIdle();
        assert.ok(completed, '断点续传完成后必须触发回调');
        const gotBuf = Buffer.from(await completed.blob.arrayBuffer());
        assert.strictEqual(sha256Hex(gotBuf), sha256Hex(raw), 'OPFS 断点续传 SHA-256 必须逐字节一致');
        await completed.releaseTempFile();
        cases += 1;
    }

    // Case 7: 发送端 32MB 滑动信用窗口（未激活直通、激活后超窗挂起、授信立即唤醒）
    {
        const ctrl = OpfsStream.createSendCreditController({
            windowBytes: 32 * 1024 * 1024,
            waitTimeoutMs: 500,
        });
        assert.strictEqual(ctrl.isActive(), false);
        assert.strictEqual(await ctrl.waitForCredit(100 * 1024 * 1024), true);

        ctrl.onCredit(32 * 1024 * 1024, 0);
        assert.strictEqual(ctrl.isActive(), true);
        assert.strictEqual(ctrl.canSend(32 * 1024 * 1024), true);
        assert.strictEqual(ctrl.canSend(32 * 1024 * 1024 + 1), false);

        let woken = false;
        const p = ctrl.waitForCredit(36 * 1024 * 1024, 1000).then((ok) => { woken = ok; return ok; });
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(woken, false, '未收到新信用前应保持挂起反压');
        assert.strictEqual(ctrl.getState().pendingWaiters, 1);

        ctrl.onCredit(36 * 1024 * 1024, 4 * 1024 * 1024);
        assert.strictEqual(await p, true, '收到新授信后应立刻唤醒');
        assert.strictEqual(ctrl.getState().remotePersisted, 4 * 1024 * 1024);
        cases += 1;
    }

    // Case 8: 发送端滑动信用 abort 与超时返回 false、resetOffset 支持续传偏移对齐
    {
        const ctrl = OpfsStream.createSendCreditController({
            windowBytes: 4 * 1024 * 1024,
            waitTimeoutMs: 40,
        });
        ctrl.onCredit(4 * 1024 * 1024, 0);
        const timedOut = await ctrl.waitForCredit(8 * 1024 * 1024, 30);
        assert.strictEqual(timedOut, false);

        const waitAbort = ctrl.waitForCredit(8 * 1024 * 1024, 2000);
        ctrl.abort();
        assert.strictEqual(await waitAbort, false);

        ctrl.resetOffset(10 * 1024 * 1024);
        assert.strictEqual(ctrl.canSend(14 * 1024 * 1024), true);
        cases += 1;
    }

    // Case 9: 接收端 4MB 步进授信节流（避免高频小包刷屏控制通道）
    {
        const tracker = OpfsStream.createReceiveCreditTracker({
            windowBytes: 32 * 1024 * 1024,
            stepBytes: 4 * 1024 * 1024,
            totalSize: 100 * 1024 * 1024,
        });
        const init = tracker.initialGrant(0);
        assert.strictEqual(init.grantedOffset, 32 * 1024 * 1024);
        assert.strictEqual(init.persistedOffset, 0);
        assert.strictEqual(tracker.onPersisted(2 * 1024 * 1024), null, '不足 4MB 步进不应发送授信');
        const step1 = tracker.onPersisted(4 * 1024 * 1024);
        assert.ok(step1);
        assert.strictEqual(step1.grantedOffset, 36 * 1024 * 1024);
        const tail = tracker.onPersisted(100 * 1024 * 1024);
        assert.ok(tail);
        assert.strictEqual(tail.grantedOffset, 100 * 1024 * 1024);
        cases += 1;
    }

    // Case 10: 启动孤儿临时文件清理（删除旧会话遗留，跳过当前会话与非本项目文件）
    {
        const root = makeFakeOpfsRoot();
        await root.getFileHandle('ssc-rx-oldsess1-1.part', { create: true });
        await root.getFileHandle('ssc-rx-oldsess2-2.part', { create: true });
        await root.getFileHandle('ssc-rx-currsess-1.part', { create: true });
        await root.getFileHandle('user-other-file.dat', { create: true });
        const cleaned = await OpfsStream.cleanupOrphanTempFiles({
            rootDir: root,
            sessionId: 'currsess',
        });
        assert.strictEqual(cleaned.scanned, 3);
        assert.strictEqual(cleaned.removed, 2);
        assert.strictEqual(cleaned.skipped, 1);
        assert.strictEqual(cleaned.errors, 0);
        assert.strictEqual(root.files.has('ssc-rx-currsess-1.part'), true);
        assert.strictEqual(root.files.has('user-other-file.dat'), true);
        assert.strictEqual(root.files.has('ssc-rx-oldsess1-1.part'), false);
        cases += 1;
    }

    // Case 11: 传输中途取消 dispose() 关闭句柄并立即删除 OPFS 临时文件
    {
        const root = makeFakeOpfsRoot({ supportSyncHandle: true });
        const fakeStorage = { getDirectory: async () => root };
        const digester = new OpfsStream.OpfsFileDigester(
            { name: 'cancel.bin', mime: 'application/octet-stream', size: 1024 * 1024, thumb: '' },
            () => { throw new Error('取消后不得触发完成回调'); },
            {
                batchBytes: 64 * 1024,
                storage: fakeStorage,
                createWorker: makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage),
            }
        );
        digester.unchunk(new Uint8Array(64 * 1024));
        await digester.waitIdle();
        assert.strictEqual(root.files.size, 1);
        await digester.dispose();
        assert.strictEqual(root.files.size, 0, 'dispose 应立即删除未完成临时文件');
        cases += 1;
    }

    // Case 12: 写盘途中磁盘满（QuotaExceededError）优雅报错回调并清理半成品临时文件
    {
        const root = makeFakeOpfsRoot({
            supportSyncHandle: true,
            failWriteAfterBytes: 100 * 1024,
        });
        const fakeStorage = { getDirectory: async () => root };
        let caughtErr = null;
        const digester = new OpfsStream.OpfsFileDigester(
            { name: 'oom-disk.bin', mime: 'application/octet-stream', size: 512 * 1024, thumb: '' },
            () => { throw new Error('磁盘满不得触发完成回调'); },
            {
                batchBytes: 64 * 1024,
                storage: fakeStorage,
                createWorker: makeBridgeWorkerFactory(createOpfsWorkerHandler, fakeStorage),
                onError: (err) => { caughtErr = err; },
            }
        );
        digester.unchunk(new Uint8Array(64 * 1024));
        digester.unchunk(new Uint8Array(64 * 1024));
        await digester.waitIdle();
        assert.ok(caughtErr, '写盘失败必须触发 onError');
        assert.strictEqual(root.files.size, 0, '写盘失败后应自动清理半成品临时文件');
        cases += 1;
    }

    console.log('OPFS_STREAM_UNIT_PASS cases=' + cases);
}

runTests().then(() => {
    process.exit(0);
}).catch((err) => {
    console.error('OPFS_STREAM_UNIT_FAIL: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
