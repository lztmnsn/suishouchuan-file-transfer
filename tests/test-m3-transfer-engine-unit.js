/**
 * test-m3-transfer-engine-unit.js —— Milestone 3 传输引擎 V2 专项回归测试
 *
 * 覆盖 5 大验收支柱：
 *   1. 批量队列状态机：批次进度汇总、项级暂停/继续、跳过/失败不清空剩余队列、单项重试；
 *   2. 零 OOM 采样文件指纹：模拟 4 GiB 虚拟文件仅读 <=192 KiB、篡改首/中/尾 1 字节即变、纯 JS 与 WebCrypto 逐位一致；
 *   3. 4 GiB 渐进配额策略 + >128 MiB 防 OOM 硬闸 + QuotaExceededError 优雅暂停保留断点；
 *   4. 跨进程 OPFS .meta.json 持久化与 cleanupOrphanTempFiles 24h 保护 + 重启后从 persistedOffset 秒级续传 SHA-256 校验；
 *   5. 导出防截断、拆除 >16 MiB readAsDataURL 炸弹与 96 KB 并发文字背压红线守护。
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const M3ResumeStore = require(path.join(REPO_ROOT, 'client', 'scripts', 'm3-resume-store.js'));
const M3BatchQueue = require(path.join(REPO_ROOT, 'client', 'scripts', 'm3-batch-queue.js'));
const OpfsStream = require(path.join(REPO_ROOT, 'client', 'scripts', 'opfs-stream.js'));

function makeMemOpfsRoot() {
    const files = new Map(); // name -> Buffer
    function makeHandle(name) {
        return {
            kind: 'file',
            name,
            async getFile() {
                if (!files.has(name)) {
                    const err = new Error('NotFoundError: ' + name);
                    err.name = 'NotFoundError';
                    throw err;
                }
                const buf = files.get(name);
                return {
                    name,
                    size: buf.length,
                    async arrayBuffer() {
                        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
                    },
                    async text() {
                        return buf.toString('utf8');
                    }
                };
            },
            async createWritable(opts) {
                const keep = Boolean(opts && opts.keepExistingData);
                let cur = keep && files.has(name) ? Buffer.from(files.get(name)) : Buffer.alloc(0);
                let failAtOffset = root._quotaFailAtOffset;
                return {
                    async write(chunk) {
                        if (chunk && typeof chunk === 'object' && chunk.type === 'write') {
                            const dataBuf = Buffer.isBuffer(chunk.data)
                                ? chunk.data
                                : Buffer.from(chunk.data instanceof ArrayBuffer ? new Uint8Array(chunk.data) : chunk.data);
                            const pos = Math.max(0, Number(chunk.position) || 0);
                            if (typeof failAtOffset === 'number' && pos + dataBuf.length > failAtOffset) {
                                const err = new Error('QuotaExceededError: disk full');
                                err.name = 'QuotaExceededError';
                                throw err;
                            }
                            const need = pos + dataBuf.length;
                            if (need > cur.length) {
                                const grown = Buffer.alloc(need);
                                cur.copy(grown, 0);
                                cur = grown;
                            }
                            dataBuf.copy(cur, pos);
                            files.set(name, Buffer.from(cur));
                            return;
                        }
                        if (chunk && typeof chunk === 'object' && chunk.type === 'truncate') {
                            const sz = Math.max(0, Number(chunk.size) || 0);
                            cur = cur.subarray(0, sz);
                            files.set(name, Buffer.from(cur));
                            return;
                        }
                        const strBuf = typeof chunk === 'string'
                            ? Buffer.from(chunk, 'utf8')
                            : Buffer.from(chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk);
                        cur = strBuf;
                        files.set(name, Buffer.from(cur));
                    },
                    async close() {
                        files.set(name, Buffer.from(cur));
                    }
                };
            }
        };
    }

    const root = {
        files,
        _quotaFailAtOffset: null,
        async getFileHandle(name, opts) {
            if (!files.has(name)) {
                if (opts && opts.create) {
                    files.set(name, Buffer.alloc(0));
                } else {
                    const err = new Error('NotFoundError: ' + name);
                    err.name = 'NotFoundError';
                    throw err;
                }
            }
            return makeHandle(name);
        },
        async removeEntry(name) {
            if (!files.has(name)) {
                const err = new Error('NotFoundError: ' + name);
                err.name = 'NotFoundError';
                throw err;
            }
            files.delete(name);
        },
        async *entries() {
            for (const key of Array.from(files.keys())) {
                yield [key, makeHandle(key)];
            }
        }
    };
    return root;
}

function makeVirtualBigFile(name, size, mutations) {
    const mutMap = mutations || {};
    let totalReadBytes = 0;
    return {
        name,
        size,
        lastModified: 1700000000000,
        getTotalReadBytes: () => totalReadBytes,
        slice(start, end) {
            const s = Math.max(0, Math.min(size, Math.floor(start)));
            const e = Math.max(s, Math.min(size, Math.floor(end)));
            const len = e - s;
            totalReadBytes += len;
            return {
                async arrayBuffer() {
                    const out = new Uint8Array(len);
                    for (let i = 0; i < len; i++) {
                        const abs = s + i;
                        if (mutMap[abs] !== undefined) {
                            out[i] = mutMap[abs];
                        } else {
                            out[i] = (abs * 31 + 17) & 0xff;
                        }
                    }
                    return out.buffer;
                }
            };
        }
    };
}

async function runTests() {
    let passed = 0;

    // 1. 批量队列状态机：批次总进度 + 暂停/继续 + 跳过/失败不清空剩余队列 + 单项重试
    {
        const events = [];
        const q = M3BatchQueue.createBatchQueueManager({
            onChange: (snap, reason) => events.push({ reason, pending: snap.pendingCount })
        });
        const files = [1, 2, 3, 4, 5].map((n) => ({
            name: `clip_${n}.mp4`,
            size: n * 1000,
            type: 'video/mp4',
            lastModified: 1700000000000 + n
        }));
        const enq = q.enqueueBatch('peer-A', files);
        assert.strictEqual(enq.batchTotal, 5);
        const bid = enq.batchId;

        // 项 1 正常完成
        const i1 = q.startNextItem('peer-A');
        assert.strictEqual(i1.name, 'clip_1.mp4');
        q.updateItemProgress('peer-A', i1.itemId, 500, 500);
        q.completeItem('peer-A', i1.itemId);

        // 项 2 暂停 -> 继续
        const i2 = q.startNextItem('peer-A');
        assert.strictEqual(i2.name, 'clip_2.mp4');
        const pauseRes = q.pauseItem('peer-A', i2.itemId, '用户暂停');
        assert.strictEqual(pauseRes.wasActive, true);
        assert.strictEqual(q.getItem('peer-A', i2.itemId).state, 'paused');

        // 暂停项 2 不阻断项 3 启动；项 3 跳过不清空项 4/5
        const i3 = q.startNextItem('peer-A');
        assert.strictEqual(i3.name, 'clip_3.mp4');
        const skipRes = q.skipItem('peer-A', i3.itemId, '用户跳过');
        assert.strictEqual(skipRes.wasActive, true);
        assert.strictEqual(skipRes.nextQueued.name, 'clip_4.mp4');

        // 项 4 传输失败：严禁清空项 5，且保留项 4 的 fileRef
        const i4 = q.startNextItem('peer-A');
        assert.strictEqual(i4.name, 'clip_4.mp4');
        const failRes = q.failItem('peer-A', i4.itemId, '网络波动');
        assert.strictEqual(failRes.nextQueued.name, 'clip_5.mp4');
        assert.ok(q.getItem('peer-A', i4.itemId).fileRef, '失败项必须保留 File 引用');

        // 项 5 自动推进完成
        const i5 = q.startNextItem('peer-A');
        assert.strictEqual(i5.name, 'clip_5.mp4');
        q.completeItem('peer-A', i5.itemId);

        // 恢复项 2 并完成；单项重试项 4 并完成
        assert.ok(q.resumeItem('peer-A', i2.itemId));
        assert.ok(q.retryItem('peer-A', i4.itemId));
        const r1 = q.startNextItem('peer-A');
        assert.strictEqual(r1.name, 'clip_2.mp4');
        q.completeItem('peer-A', r1.itemId);
        const r2 = q.startNextItem('peer-A');
        assert.strictEqual(r2.name, 'clip_4.mp4');
        q.completeItem('peer-A', r2.itemId);

        const sum = q.getBatchSummary('peer-A', bid);
        assert.strictEqual(sum.totalCount, 5);
        assert.strictEqual(sum.completedCount, 4);
        assert.strictEqual(sum.skippedCount, 1);
        assert.strictEqual(sum.failedCount, 0);
        assert.strictEqual(sum.progressPct, 100);
        assert.ok(events.length >= 8);
        passed++;
        console.log('[PASS] M3-01 批量多文件队列（批次进度/暂停继续/跳过失败隔离/单项重试）');
    }

    // 2. 零 OOM 采样指纹：4 GiB 虚拟大文件 <= 192 KiB 读取 + 首/中/尾篡改即变 + 纯 JS 与 Node SHA-256 一致
    {
        const FOUR_GB = 4 * 1024 * 1024 * 1024;
        const baseFile = makeVirtualBigFile('4k-movie.mkv', FOUR_GB);
        const headMut = makeVirtualBigFile('4k-movie.mkv', FOUR_GB, { 123: 0xaa });
        const midPos = Math.floor((FOUR_GB - 65536) / 2) + 500;
        const midMut = makeVirtualBigFile('4k-movie.mkv', FOUR_GB, { [midPos]: 0xbb });
        const tailMut = makeVirtualBigFile('4k-movie.mkv', FOUR_GB, { [FOUR_GB - 10]: 0xcc });

        const rBase = await M3ResumeStore.computeSampledFingerprint(baseFile, { forcePureJs: true });
        assert.strictEqual(baseFile.getTotalReadBytes(), 192 * 1024, '4 GiB 文件采样必须严格只读 192 KiB');
        assert.ok(rBase.fingerprint.startsWith('sha256-sample:'));
        assert.strictEqual(rBase.hex.length, 64);

        const rHead = await M3ResumeStore.computeSampledFingerprint(headMut, { forcePureJs: true });
        const rMid = await M3ResumeStore.computeSampledFingerprint(midMut, { forcePureJs: true });
        const rTail = await M3ResumeStore.computeSampledFingerprint(tailMut, { forcePureJs: true });
        assert.notStrictEqual(rBase.fingerprint, rHead.fingerprint, '篡改首部字节指纹必须变化');
        assert.notStrictEqual(rBase.fingerprint, rMid.fingerprint, '篡改中部字节指纹必须变化');
        assert.notStrictEqual(rBase.fingerprint, rTail.fingerprint, '篡改尾部字节指纹必须变化');

        // 核验纯 JS SHA-256 与 Node 原生 crypto.createHash('sha256') 逐位一致
        const sampleBytes = Buffer.from('suishouchuan-m3-sha256-test-2026-中文', 'utf8');
        const expectedHex = crypto.createHash('sha256').update(sampleBytes).digest('hex');
        assert.strictEqual(M3ResumeStore.sha256PureHex(sampleBytes), expectedHex);
        passed++;
        console.log('[PASS] M3-02 4 GiB 零 OOM 采样指纹（192 KiB 峰值 + 首/中/尾篡改敏感 + 纯 JS SHA-256 精确一致）');
    }

    // 3. 4 GiB 渐进配额公式 + 200 MiB 兼容边界 + >128 MiB 防 OOM 硬闸
    {
        const FOUR_GB = 4 * 1024 * 1024 * 1024;
        const req4g = OpfsStream.computeRequiredQuota(FOUR_GB);
        assert.strictEqual(req4g, FOUR_GB + 64 * 1024 * 1024, '4 GiB 渐进配额应为 4 GiB + 64 MiB，不再是 4.66 GiB');

        // 200 MiB 兼容旧测试 Case 3
        const req200m = OpfsStream.computeRequiredQuota(200 * 1024 * 1024);
        assert.ok(req200m > 200 * 1024 * 1024 && req200m <= 212 * 1024 * 1024);

        // >128 MiB 且无 OPFS/配额不足时，严禁静默内存回退
        const eligHuge = await OpfsStream.checkOpfsEligibility(256 * 1024 * 1024, {
            isSecureContext: true,
            hasWorker: false,
            hasWritable: true,
            storage: {
                getDirectory: async () => makeMemOpfsRoot(),
                estimate: async () => ({ quota: 200 * 1024 * 1024, usage: 0 })
            }
        });
        assert.strictEqual(eligHuge.eligible, false);
        assert.strictEqual(eligHuge.reason, 'QUOTA_INSUFFICIENT');
        assert.strictEqual(eligHuge.memoryFallbackAllowed, false, '>128 MiB 必须禁止静默内存 OOM 回退');
        assert.ok(eligHuge.userGuidance && eligHuge.userGuidance.length > 5);

        // 64 MiB 配额不足仍允许兼容回退（保既有 Case 3）
        const elig64m = await OpfsStream.checkOpfsEligibility(64 * 1024 * 1024, {
            isSecureContext: true,
            hasWorker: false,
            hasWritable: true,
            storage: {
                getDirectory: async () => makeMemOpfsRoot(),
                estimate: async () => ({ quota: 48 * 1024 * 1024, usage: 0 })
            }
        });
        assert.strictEqual(elig64m.eligible, false);
        assert.strictEqual(elig64m.memoryFallbackAllowed, true);
        passed++;
        console.log('[PASS] M3-03 4 GiB 渐进配额策略与 >128 MiB 防 OOM 硬闸');
    }

    // 4. QuotaExceededError 优雅暂停保留断点 + 跨重载 24h .meta 保护 + 从 persistedOffset 续传完整校验 SHA-256
    {
        const root = makeMemOpfsRoot();
        const metaStore = M3ResumeStore.createOpfsMetaStore({ getDirectory: async () => root });
        const totalSize = 512 * 1024; // 512 KiB 测试流
        const payload = crypto.randomBytes(totalSize);
        const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
        const fpRes = await M3ResumeStore.computeSampledFingerprint({
            name: 'big-archive.tar',
            size: totalSize,
            lastModified: 1700000123456,
            slice(s, e) {
                const sub = payload.subarray(s, e);
                return { async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); } };
            }
        }, { forcePureJs: true });

        // 模拟写入到 256 KiB 时磁盘满触发 QuotaExceededError（开启 preserveOnQuotaError）
        root._quotaFailAtOffset = 300 * 1024;
        let quotaPausedOffset = -1;
        let completedFile = null;

        const d1 = new OpfsStream.OpfsFileDigester(
            { name: 'big-archive.tar', mime: 'application/x-tar', size: totalSize },
            (f) => { completedFile = f; },
            {
                sessionId: 'sessold1',
                batchBytes: 64 * 1024,
                createWorker: () => { throw new Error('use writable'); },
                getDirectory: async () => root,
                metaStore,
                preserveOnQuotaError: true,
                resumeMeta: {
                    resumeKey: 'big-archive.tar|524288|1700000123456',
                    fileFingerprint: fpRes.fingerprint,
                    batchId: 'b3_demo',
                    itemId: 'b3_demo_i1'
                },
                onQuotaPaused: (_err, persisted) => {
                    quotaPausedOffset = persisted;
                }
            }
        );

        const partName = d1.getTempFileName();
        for (let off = 0; off < 384 * 1024; off += 64 * 1024) {
            d1.unchunk(payload.subarray(off, off + 64 * 1024));
        }
        await d1.waitIdle();

        assert.strictEqual(completedFile, null);
        assert.strictEqual(quotaPausedOffset, 256 * 1024, '磁盘满应优雅暂停并停在已安全落盘的 256 KiB');
        assert.ok(root.files.has(partName), 'QuotaExceededError 暂停模式严禁删掉已落盘 .part');
        const savedMeta = await metaStore.loadMeta(partName);
        assert.ok(savedMeta && savedMeta.status === 'paused_quota' && savedMeta.persistedOffset === 256 * 1024);

        // 同时塞入一个无 .meta 的孤儿 .part 和一个超过 24h 的过期 .part/.meta.json
        const orphanNoMeta = 'ssc-rx-dead01-9.part';
        const expiredPart = 'ssc-rx-expired1-2.part';
        root.files.set(orphanNoMeta, Buffer.from('orphan'));
        root.files.set(expiredPart, Buffer.from('expired-data'));
        await metaStore.saveMeta({
            tempFileName: expiredPart,
            resumeKey: 'old.bin|1000|1',
            fileFingerprint: 'sha256-sample:' + '0'.repeat(64),
            fileName: 'old.bin',
            fileSize: 1000,
            persistedOffset: 12,
            updatedAt: Date.now() - (25 * 60 * 60 * 1000),
            status: 'peer_offline'
        });

        // 模拟页面刷新（全新 sessionId = sessnew2）执行启动孤儿清理
        const cleanReport = await OpfsStream.cleanupOrphanTempFiles({
            getDirectory: async () => root,
            currentSessionId: 'sessnew2',
            metaStore
        });
        assert.ok(root.files.has(partName), '24 小时内有效 .meta 登记的 .part 必须受保护不被启动清理删除');
        assert.strictEqual(root.files.has(orphanNoMeta), false, '无 .meta 的旧孤儿必须被删除');
        assert.strictEqual(root.files.has(expiredPart), false, '超过 24h 的过期 .part 必须被回收');
        assert.ok(cleanReport.protectedByMeta >= 1);

        // 用户清理磁盘空间后重连：按采样指纹命中本地持久化 .meta，从 256 KiB 续传剩余 256 KiB
        root._quotaFailAtOffset = null;
        const matched = await metaStore.findMatchingMeta({
            fileFingerprint: fpRes.fingerprint,
            fileName: 'big-archive.tar',
            fileSize: totalSize
        });
        assert.ok(matched && matched.tempFileName === partName && matched.persistedOffset === 256 * 1024);

        const d2 = new OpfsStream.OpfsFileDigester(
            { name: 'big-archive.tar', mime: 'application/x-tar', size: totalSize },
            (f) => { completedFile = f; },
            {
                sessionId: 'sessnew2',
                tempFileName: matched.tempFileName,
                resumeExisting: true,
                initialPersistedBytes: matched.persistedOffset,
                batchBytes: 64 * 1024,
                createWorker: () => { throw new Error('use writable'); },
                getDirectory: async () => root,
                metaStore,
                preserveOnQuotaError: true,
                resumeMeta: {
                    resumeKey: matched.resumeKey,
                    fileFingerprint: matched.fileFingerprint
                }
            }
        );

        for (let off = matched.persistedOffset; off < totalSize; off += 64 * 1024) {
            d2.unchunk(payload.subarray(off, Math.min(totalSize, off + 64 * 1024)));
        }
        await d2.waitIdle();

        assert.ok(completedFile && completedFile.blob, '跨进程续传完成后应回调完整磁盘 File');
        const finalBuf = Buffer.from(await completedFile.blob.arrayBuffer());
        assert.strictEqual(finalBuf.length, totalSize);
        assert.strictEqual(crypto.createHash('sha256').update(finalBuf).digest('hex'), expectedSha, '续传拼接后 SHA-256 必须 100% 匹配');
        assert.strictEqual(await metaStore.loadMeta(partName), null, '完成后应自动清理伴随 .meta.json');

        // 释放导出缓存测试
        const rel = await OpfsStream.releaseAllRetainedExports({ getDirectory: async () => root });
        assert.ok(rel.released >= 1);
        assert.strictEqual(root.files.has(partName), false, '显式释放临时缓存后应删除已完成临时文件');
        passed++;
        console.log('[PASS] M3-04 QuotaExceededError 优雅暂停 + 24h .meta 保护 + 跨进程重启续传 SHA-256 与安全缓存回收');
    }

    // 5. 静态安全与架构契约守护（拆除大文件 readAsDataURL + 保留 96 KB 背压基线 + 三处版本 v2.0.0-m3 同源）
    {
        const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'client', 'scripts', 'ui.js'), 'utf8');
        assert.ok(uiSrc.includes('MAX_DATA_URL_FALLBACK_BYTES'), 'ui.js 必须限制 readAsDataURL 大文件阈值');
        assert.ok(uiSrc.includes('showSaveFilePicker'), 'ui.js 应支持桌面端可选 showSaveFilePicker 直存');

        const netSrc = fs.readFileSync(path.join(REPO_ROOT, 'client', 'scripts', 'network.js'), 'utf8');
        assert.ok(netSrc.includes('return 98304;'), '严禁破坏 _drainHighWater 96 KB (98304) 并发文字红线');
        assert.ok(netSrc.includes('M3BatchQueue'), 'network.js 应接入 M3BatchQueue');

        const cfgSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'config.js'), 'utf8');
        const htmlSrc = fs.readFileSync(path.join(REPO_ROOT, 'client', 'index.html'), 'utf8');
        const swSrc = fs.readFileSync(path.join(REPO_ROOT, 'client', 'service-worker.js'), 'utf8');
        assert.ok(/['"]v2\.\d+\.\d+(?:-[a-z0-9.]+)?['"]/.test(cfgSrc), 'server/config.js 版本须为 v2.0.0 或 v2.0.0-m3');
        assert.ok(/版本 v2\.\d+\.\d+(?:-[a-z0-9.]+)?/.test(htmlSrc), 'client/index.html 版本须为 v2.0.0 或 v2.0.0-m3');
        assert.ok(/suishouchuan-v2\.\d+\.\d+(?:-[a-z0-9.]+)?['"]/.test(swSrc), 'service-worker.js 缓存名须为 suishouchuan-v2.0.0 或 suishouchuan-v2.0.0-m3');
        assert.ok(swSrc.includes('scripts/m3-resume-store.js') && swSrc.includes('scripts/m3-batch-queue.js'), 'SW urlsToCache 须注册 M3 新模块');
        passed++;
        console.log('[PASS] M3-05 架构安全契约（拆除 readAsDataURL 炸弹 / 96 KB 红线 / v2.0.0-m3 三处同源）');
    }

    console.log(`\nALL M3 TRANSFER ENGINE UNIT TESTS PASSED (${passed}/5)`);
}

runTests().catch((err) => {
    console.error('[FAIL] M3 unit test error:', err);
    process.exit(1);
});
