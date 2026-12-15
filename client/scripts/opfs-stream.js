/*
 * 随手传（Suishouchuan）OPFS 多 GB 流式落盘与 32MB 滑动信用反压引擎（Phase 2B-2A / A1）
 * 职责：
 *   1. 安全上下文 + 存储配额预检（<64MB 保留原生内存链路；配额不足/非安全上下文优雅回退）；
 *   2. 双轨 OPFS 流式落盘器 OpfsFileDigester：优先 Dedicated Worker SyncAccessHandle（兼容 Safari/iOS），
 *      不可用时自动降级主线程 createWritable()；4MB 批量写合并抑制 IPC 开销；
 *   3. 断点续传严密一致性：freezeForResume() 等待在途写盘 flush 并截断未刷盘尾部，保证 resume-ack 偏移逐字节精确；
 *   4. 32MB 滑动信用窗口流控状态机（发送端反压 + 接收端 4MB 步进授信）；
 *   5. 启动清理上次遗留的孤儿临时文件（ssc-rx-*），跳过当前会话活跃与导出中的文件。
 */
(function (globalScope) {
    'use strict';

    const OPFS_THRESHOLD_BYTES = 64 * 1024 * 1024;      // 64 MiB 起启用 OPFS，<64 MiB 零退化走内存
    const FLOW_WINDOW_BYTES = 32 * 1024 * 1024;         // 32 MiB 滑动信用窗口
    const FLOW_CREDIT_STEP_BYTES = 4 * 1024 * 1024;     // 每落盘 4 MiB 推进一次信用
    const WRITE_BATCH_BYTES = 4 * 1024 * 1024;          // 4 MiB 写批合并
    const QUOTA_SAFETY_RATIO = 1.15;
    const QUOTA_SAFETY_PADDING_LARGE = 64 * 1024 * 1024;
    const QUOTA_SAFETY_PADDING_SMALL = 4 * 1024 * 1024;
    const TMP_FILE_PREFIX = 'ssc-rx-';
    const TMP_FILE_RE = /^ssc-rx-([a-z0-9]+)-(\d+)\.part$/;
    const DEFAULT_WORKER_URL = 'scripts/opfs-worker.js';
    const MAX_SAFE_MEMORY_FALLBACK_BYTES = 128 * 1024 * 1024;
    const QUOTA_PROGRESSIVE_RATIO = 0.05;

    let fileSeq = 0;
    const activeTempFiles = new Set();
    const retainedExportFiles = new Set();

    function makeSessionId() {
        const rand = Math.floor(Math.random() * 1e9).toString(36);
        const ts = Date.now().toString(36).slice(-5);
        return (ts + rand).replace(/[^a-z0-9]/g, '').slice(0, 12) || 'sess0';
    }

    const SESSION_ID = makeSessionId();

    function makeTempFileName(sessionId, seq) {
        const sid = String(sessionId || SESSION_ID).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16) || 'sess0';
        const num = Number.isFinite(Number(seq)) && Number(seq) > 0 ? Math.floor(Number(seq)) : (++fileSeq);
        return TMP_FILE_PREFIX + sid + '-' + num + '.part';
    }

    function computeRequiredQuota(fileSize) {
        const size = Math.max(0, Number(fileSize) || 0);
        if (size === 0) return 0;
        const margin = Math.min(
            QUOTA_SAFETY_PADDING_LARGE,
            Math.max(QUOTA_SAFETY_PADDING_SMALL, Math.ceil(size * QUOTA_PROGRESSIVE_RATIO))
        );
        return size + margin;
    }

    async function requestPersistentStorage(storage) {
        const st = storage || (globalScope.navigator && globalScope.navigator.storage);
        if (!st || typeof st.persist !== 'function') return { supported: false, persisted: false };
        try {
            if (typeof st.persisted === 'function') {
                const already = await st.persisted();
                if (already) return { supported: true, persisted: true };
            }
            const granted = await st.persist();
            return { supported: true, persisted: Boolean(granted) };
        } catch (_) {
            return { supported: true, persisted: false };
        }
    }

    function canUseDirectSavePicker() {
        return typeof globalScope.showSaveFilePicker === 'function' && globalScope.isSecureContext !== false;
    }

    async function openDirectSaveWritable(suggestedName) {
        if (!canUseDirectSavePicker()) return null;
        const handle = await globalScope.showSaveFilePicker({
            suggestedName: String(suggestedName || 'download.bin')
        });
        const writable = await handle.createWritable();
        return { handle, writable };
    }

    async function releaseAllRetainedExports(opts) {
        const cfg = opts || {};
        const getDir = cfg.getDirectory || (() => {
            const storage = cfg.storage || (globalScope.navigator && globalScope.navigator.storage);
            return storage && typeof storage.getDirectory === 'function' ? storage.getDirectory() : null;
        });
        const names = Array.from(retainedExportFiles);
        const report = { released: 0, errors: 0, totalBefore: names.length };
        if (!names.length) return report;
        let rootDir;
        try {
            rootDir = await getDir();
        } catch (_) {
            report.errors = names.length;
            return report;
        }
        if (!rootDir || typeof rootDir.removeEntry !== 'function') return report;
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (activeTempFiles.has(name)) continue;
            try {
                await rootDir.removeEntry(name);
                retainedExportFiles.delete(name);
                report.released++;
            } catch (_) {
                retainedExportFiles.delete(name);
                report.errors++;
            }
        }
        return report;
    }

    function isOrphanTempFileName(name, currentSessionId, protectedSet) {
        const m = TMP_FILE_RE.exec(String(name || ''));
        if (!m) return false;
        if (protectedSet && protectedSet.has(name)) return false;
        const sid = String(currentSessionId || SESSION_ID);
        return m[1] !== sid;
    }

    async function collectDirectoryNames(rootDir) {
        const names = [];
        if (!rootDir) return names;
        if (typeof rootDir.keys === 'function') {
            for await (const key of rootDir.keys()) {
                names.push(String(key));
            }
            return names;
        }
        if (typeof rootDir.entries === 'function') {
            for await (const pair of rootDir.entries()) {
                if (Array.isArray(pair) && pair.length > 0) names.push(String(pair[0]));
            }
        }
        return names;
    }

    /**
     * 启动时清理历史异常中断遗留的孤儿 OPFS 临时文件（绝不删除当前会话活跃/导出文件）。
     */
    async function cleanupOrphanTempFiles(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const sid = String(cfg.currentSessionId || cfg.sessionId || SESSION_ID);
        const report = {
            scanned: 0,
            removed: 0,
            errors: 0,
            skipped: 0,
            protectedByMeta: 0,
            expiredMetasRemoved: 0,
            reason: 'OK'
        };
        const getDir = cfg.getDirectory || (() => {
            const storage = cfg.storage || (
                typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null
            );
            return storage && typeof storage.getDirectory === 'function' ? storage.getDirectory() : null;
        });
        let rootDir = cfg.rootDir || null;
        if (!rootDir) {
            try {
                rootDir = await getDir();
            } catch (_) {
                rootDir = null;
            }
        }
        if (!rootDir || (typeof rootDir.keys !== 'function' && typeof rootDir.entries !== 'function')) {
            report.reason = 'OPFS_UNAVAILABLE';
            return report;
        }

        const protectedSet = new Set(activeTempFiles);
        retainedExportFiles.forEach((n) => protectedSet.add(n));
        if (cfg.protectedFiles) {
            for (const n of cfg.protectedFiles) protectedSet.add(String(n));
        }

        // M3: 扫描并保护 24 小时内合法 .meta.json 对应的未完成 .part，同时清理超期 .meta.json
        const metaStore = cfg.metaStore || (
            globalScope.M3ResumeStore && typeof globalScope.M3ResumeStore.createOpfsMetaStore === 'function'
                ? globalScope.M3ResumeStore.createOpfsMetaStore({ getDirectory: async () => rootDir, ttlMs: cfg.metaTtlMs })
                : null
        );
        if (metaStore && typeof metaStore.purgeExpiredMetas === 'function') {
            try {
                const purged = await metaStore.purgeExpiredMetas(cfg.nowMs);
                report.expiredMetasRemoved = purged.removedMetas || 0;
                if (purged.protectedNames) {
                    purged.protectedNames.forEach((n) => {
                        if (!protectedSet.has(n)) {
                            protectedSet.add(n);
                            report.protectedByMeta++;
                        }
                    });
                }
            } catch (_) { /* ignore meta cleanup error */ }
        }

        try {
            const names = await collectDirectoryNames(rootDir);
            for (const name of names) {
                if (!TMP_FILE_RE.test(name)) continue;
                report.scanned += 1;
                if (!isOrphanTempFileName(name, sid, protectedSet)) {
                    report.skipped += 1;
                    continue;
                }
                try {
                    await rootDir.removeEntry(name);
                    report.removed += 1;
                } catch (_) {
                    report.errors += 1;
                }
            }
        } catch (_) {
            report.errors += 1;
        }
        return report;
    }

    /**
     * 预检某次文件接收是否应启用 OPFS 流式落盘（满足安全上下文、能力与磁盘配额红线）。
     */
    function buildOpfsGuidance(reason, fileSize) {
        const mb = Math.round((Number(fileSize) || 0) / (1024 * 1024));
        if (reason === 'QUOTA_INSUFFICIENT') {
            return `浏览器可用缓存空间不足以接收 ${mb} MB 大文件，请在传输中心点击「释放临时缓存」或清理磁盘空间后重试。`;
        }
        if (reason === 'INSECURE_CONTEXT') {
            return `当前为非 HTTPS 页面，浏览器禁止启用大文件流式存储（${mb} MB 无法放入内存），请通过 HTTPS 访问或改用桌面直存。`;
        }
        if (reason === 'OPFS_UNAVAILABLE' || reason === 'OPFS_BACKEND_UNAVAILABLE') {
            return `当前浏览器不支持大文件流式落盘（${mb} MB 超过安全内存上限），请升级至新版 Chrome / Edge / Safari 后重试。`;
        }
        return '';
    }

    async function checkOpfsEligibility(fileSize, opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const size = Math.max(0, Number(fileSize) || 0);
        const threshold = Number.isFinite(Number(cfg.thresholdBytes))
            ? Math.max(0, Number(cfg.thresholdBytes))
            : OPFS_THRESHOLD_BYTES;
        const maxSafeMemoryBytes = typeof cfg.maxSafeMemoryFallbackBytes === 'number'
            ? cfg.maxSafeMemoryFallbackBytes
            : MAX_SAFE_MEMORY_FALLBACK_BYTES;
        const memoryFallbackAllowed = size <= maxSafeMemoryBytes;
        const requiredBytes = computeRequiredQuota(size);

        if (size < threshold) {
            return {
                eligible: false,
                mode: 'memory',
                reason: 'BELOW_THRESHOLD',
                requiredBytes: 0,
                availableBytes: null,
                memoryFallbackAllowed: true,
                userGuidance: ''
            };
        }

        const isSecure = typeof cfg.isSecureContext === 'boolean'
            ? cfg.isSecureContext
            : !!(typeof globalScope !== 'undefined' && globalScope.isSecureContext);
        if (!isSecure) {
            return {
                eligible: false,
                mode: memoryFallbackAllowed ? 'memory' : 'blocked-oom-guard',
                reason: 'INSECURE_CONTEXT',
                requiredBytes,
                availableBytes: null,
                memoryFallbackAllowed,
                userGuidance: buildOpfsGuidance('INSECURE_CONTEXT', size)
            };
        }

        const storage = cfg.storage || (
            typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null
        );
        const hasGetDir = Boolean(storage && typeof storage.getDirectory === 'function') || typeof cfg.getDirectory === 'function';
        if (!hasGetDir) {
            return {
                eligible: false,
                mode: memoryFallbackAllowed ? 'memory' : 'blocked-oom-guard',
                reason: 'OPFS_UNAVAILABLE',
                requiredBytes,
                availableBytes: null,
                memoryFallbackAllowed,
                userGuidance: buildOpfsGuidance('OPFS_UNAVAILABLE', size)
            };
        }

        // Best-effort 静默持久化申请（不阻塞、不抛错）
        if (cfg.requestPersist !== false && storage && typeof storage.persist === 'function') {
            requestPersistentStorage(storage).catch(() => {});
        }

        let availableBytes = null;
        if (storage && typeof storage.estimate === 'function') {
            try {
                const est = await storage.estimate();
                if (est && typeof est.quota === 'number' && Number.isFinite(est.quota) && est.quota > 0) {
                    const usage = (typeof est.usage === 'number' && Number.isFinite(est.usage)) ? est.usage : 0;
                    availableBytes = Math.max(0, est.quota - usage);
                }
            } catch (_) { /* ignore */ }
        }

        if (availableBytes !== null && availableBytes < requiredBytes && cfg.reclaimOnLowQuota !== false && retainedExportFiles.size > 0) {
            try {
                await releaseAllRetainedExports({ storage, getDirectory: cfg.getDirectory });
                if (storage && typeof storage.estimate === 'function') {
                    const est2 = await storage.estimate();
                    if (est2 && typeof est2.quota === 'number' && Number.isFinite(est2.quota) && est2.quota > 0) {
                        const usage2 = (typeof est2.usage === 'number' && Number.isFinite(est2.usage)) ? est2.usage : 0;
                        availableBytes = Math.max(0, est2.quota - usage2);
                    }
                }
            } catch (_) { /* ignore */ }
        }

        if (availableBytes !== null && availableBytes < requiredBytes) {
            return {
                eligible: false,
                mode: memoryFallbackAllowed ? 'memory' : 'blocked-oom-guard',
                reason: 'QUOTA_INSUFFICIENT',
                requiredBytes,
                availableBytes,
                memoryFallbackAllowed,
                userGuidance: buildOpfsGuidance('QUOTA_INSUFFICIENT', size)
            };
        }

        const hasWorker = typeof cfg.hasWorker === 'boolean'
            ? cfg.hasWorker
            : (typeof Worker === 'function' || typeof cfg.createWorker === 'function');
        const hasWritable = typeof cfg.hasWritable === 'boolean'
            ? cfg.hasWritable
            : (typeof globalScope.FileSystemFileHandle === 'function'
                && globalScope.FileSystemFileHandle.prototype
                && typeof globalScope.FileSystemFileHandle.prototype.createWritable === 'function');

        if (!hasWorker && !hasWritable) {
            return {
                eligible: false,
                mode: memoryFallbackAllowed ? 'memory' : 'blocked-oom-guard',
                reason: 'OPFS_BACKEND_UNAVAILABLE',
                requiredBytes,
                availableBytes,
                memoryFallbackAllowed,
                userGuidance: buildOpfsGuidance('OPFS_BACKEND_UNAVAILABLE', size)
            };
        }

        return {
            eligible: true,
            mode: hasWorker ? 'opfs-worker' : 'opfs-writable',
            reason: 'OK',
            requiredBytes,
            availableBytes,
            memoryFallbackAllowed,
            userGuidance: ''
        };
    }

    /**
     * 发送端 32MB 滑动信用窗口反压控制器：
     * - 未收到对端 flow-credit 前保持非激活态，完全兼容旧版客户端；
     * - 激活后，若待发送字节超出 creditLimit 则挂起等待对端落盘授信，防止内存与 SCTP 队列积压。
     */
    function createSendCreditController(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const windowBytes = Math.max(1024 * 1024, Number(cfg.windowBytes) || FLOW_WINDOW_BYTES);
        const defaultTimeoutMs = Math.max(1000, Number(cfg.waitTimeoutMs) || 20000);

        let active = false;
        let aborted = false;
        let creditLimit = 0;
        let remotePersisted = 0;
        let waiters = [];

        function wakeEligible() {
            if (!waiters.length) return;
            const remaining = [];
            for (const w of waiters) {
                if (aborted) {
                    clearTimeout(w.timer);
                    w.resolve(false);
                } else if (!active || w.wantOffset <= creditLimit) {
                    clearTimeout(w.timer);
                    w.resolve(true);
                } else {
                    remaining.push(w);
                }
            }
            waiters = remaining;
        }

        function onCredit(grantedOffset, persistedOffset) {
            if (aborted) return;
            const g = Math.max(0, Number(grantedOffset) || 0);
            const p = Math.max(0, Number(persistedOffset) || 0);
            active = true;
            if (g > creditLimit) creditLimit = g;
            if (p > remotePersisted) remotePersisted = p;
            wakeEligible();
        }

        function resetOffset(offset) {
            const base = Math.max(0, Number(offset) || 0);
            aborted = false;
            remotePersisted = base;
            if (active) {
                creditLimit = Math.max(base + windowBytes, creditLimit);
            }
            wakeEligible();
        }

        function canSend(wantOffset) {
            if (aborted) return false;
            if (!active) return true;
            return (Number(wantOffset) || 0) <= creditLimit;
        }

        function waitForCredit(wantOffset, timeoutMs) {
            const target = Math.max(0, Number(wantOffset) || 0);
            if (aborted) return Promise.resolve(false);
            if (!active || target <= creditLimit) return Promise.resolve(true);
            const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
                ? Number(timeoutMs)
                : defaultTimeoutMs;
            return new Promise((resolve) => {
                const entry = {
                    wantOffset: target,
                    resolve,
                    timer: null,
                };
                entry.timer = setTimeout(() => {
                    const idx = waiters.indexOf(entry);
                    if (idx >= 0) waiters.splice(idx, 1);
                    resolve(false);
                }, ms);
                waiters.push(entry);
            });
        }

        function abort() {
            aborted = true;
            wakeEligible();
        }

        function getState() {
            return {
                active,
                aborted,
                windowBytes,
                creditLimit,
                remotePersisted,
                pendingWaiters: waiters.length,
            };
        }

        return {
            onCredit,
            resetOffset,
            canSend,
            waitForCredit,
            abort,
            getState,
            isActive: () => active,
        };
    }

    /**
     * 接收端信用推进器：每落盘 stepBytes（默认 4MB）发出一次新授信，维持 32MB 滑动窗口。
     */
    function createReceiveCreditTracker(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const windowBytes = Math.max(1024 * 1024, Number(cfg.windowBytes) || FLOW_WINDOW_BYTES);
        const stepBytes = Math.max(256 * 1024, Number(cfg.stepBytes) || FLOW_CREDIT_STEP_BYTES);
        const totalSize = Math.max(0, Number(cfg.totalSize) || 0);

        let lastPersisted = 0;
        let lastGranted = 0;

        function computeGrant(persisted) {
            const p = Math.max(0, Math.floor(Number(persisted) || 0));
            const rawGrant = p + windowBytes;
            const grantedOffset = totalSize > 0 ? Math.min(totalSize, rawGrant) : rawGrant;
            return { persistedOffset: p, grantedOffset };
        }

        function initialGrant(startOffset) {
            const res = computeGrant(startOffset);
            lastPersisted = res.persistedOffset;
            lastGranted = res.grantedOffset;
            return res;
        }

        function onPersisted(persistedOffset) {
            const p = Math.max(0, Math.floor(Number(persistedOffset) || 0));
            const reachedEnd = totalSize > 0 && p >= totalSize;
            if (!reachedEnd && (p - lastPersisted) < stepBytes) return null;
            const res = computeGrant(p);
            if (res.grantedOffset <= lastGranted && !reachedEnd) return null;
            lastPersisted = res.persistedOffset;
            lastGranted = res.grantedOffset;
            return res;
        }

        return {
            initialGrant,
            onPersisted,
            getState: () => ({ windowBytes, stepBytes, totalSize, lastPersisted, lastGranted }),
        };
    }

    function concatUint8Arrays(chunks, totalLen) {
        if (chunks.length === 1) {
            const only = chunks[0];
            if (only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) {
                return only;
            }
            return only.slice();
        }
        const merged = new Uint8Array(totalLen);
        let pos = 0;
        for (let i = 0; i < chunks.length; i += 1) {
            merged.set(chunks[i], pos);
            pos += chunks[i].byteLength;
        }
        return merged;
    }

    function toUint8View(chunk) {
        if (chunk instanceof Uint8Array) return chunk;
        if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
        return null;
    }

    /**
     * 双轨 OPFS 流式写盘接收器（鸭子类型完全兼容 network.js 原生 FileDigester）。
     */
    class OpfsFileDigester {
        constructor(meta, callback, opts) {
            const m = meta || {};
            const cfg = opts && typeof opts === 'object' ? opts : {};
            this._name = String(m.name || 'file');
            this._mime = m.mime || 'application/octet-stream';
            this._size = Math.max(0, Number(m.size) || 0);
            this._thumb = m.thumb || '';
            this._callback = callback;
            this._onPersisted = typeof cfg.onPersisted === 'function' ? cfg.onPersisted : null;
            this._onError = typeof cfg.onError === 'function' ? cfg.onError : null;
            this._batchBytes = Math.max(65536, Number(cfg.batchBytes) || WRITE_BATCH_BYTES);
            this._workerUrl = cfg.workerUrl || DEFAULT_WORKER_URL;
            this._createWorker = typeof cfg.createWorker === 'function' ? cfg.createWorker : null;
            this._getDirectory = typeof cfg.getDirectory === 'function' ? cfg.getDirectory : null;
            this._storage = cfg.storage || (
                typeof navigator !== 'undefined' && navigator.storage ? navigator.storage : null
            );
            this._sessionId = String(cfg.sessionId || SESSION_ID);
            this._resumeExisting = Boolean(cfg.resumeExisting && cfg.tempFileName);
            this._tempFileName = this._resumeExisting ? String(cfg.tempFileName) : makeTempFileName(this._sessionId);
            this._preserveOnQuotaError = Boolean(cfg.preserveOnQuotaError);
            this._onQuotaPaused = typeof cfg.onQuotaPaused === 'function' ? cfg.onQuotaPaused : null;
            this._quotaPaused = false;
            this._metaStore = cfg.metaStore || null;
            this._resumeMeta = cfg.resumeMeta ? Object.assign({}, cfg.resumeMeta) : null;
            this._lastMetaSavedBytes = 0;

            this._pendingChunks = [];
            this._pendingBytes = 0;
            const initOffset = this._resumeExisting ? Math.max(0, Math.floor(Number(cfg.initialPersistedBytes) || 0)) : 0;
            this._bytesReceived = initOffset;
            this._queuedEndOffset = initOffset;
            this._persistedBytes = initOffset;
            this.progress = this._size === 0 ? 1 : 0;
            this._frozen = false;
            this._disposed = false;
            this._failed = false;
            this._finalized = false;

            this._backendMode = 'uninitialized'; // 'worker' | 'writable'
            this._worker = null;
            this._workerReqId = 0;
            this._workerPending = new Map();
            this._rootDir = null;
            this._fileHandle = null;
            this._writable = null;
            this._openPromise = null;
            this._writeChain = Promise.resolve();

            activeTempFiles.add(this._tempFileName);
        }

        get bytesReceived() {
            return this._bytesReceived;
        }

        get persistedBytes() {
            return this._persistedBytes;
        }

        get storageMode() {
            return this._backendMode;
        }

        get tempFileName() {
            return this._tempFileName;
        }

        getTempFileName() {
            return this._tempFileName;
        }

        async _resolveRootDir() {
            if (this._rootDir) return this._rootDir;
            if (this._getDirectory) {
                this._rootDir = await this._getDirectory();
                return this._rootDir;
            }
            if (this._storage && typeof this._storage.getDirectory === 'function') {
                this._rootDir = await this._storage.getDirectory();
                return this._rootDir;
            }
            throw new Error('OPFS_ROOT_UNAVAILABLE');
        }

        _sendWorkerRequest(payload, transferables) {
            return new Promise((resolve, reject) => {
                if (!this._worker) {
                    reject(new Error('WORKER_CLOSED'));
                    return;
                }
                const id = ++this._workerReqId;
                const msg = Object.assign({}, payload, { id });
                this._workerPending.set(id, { resolve, reject });
                try {
                    if (transferables && transferables.length) {
                        this._worker.postMessage(msg, transferables);
                    } else {
                        this._worker.postMessage(msg);
                    }
                } catch (err) {
                    this._workerPending.delete(id);
                    reject(err);
                }
            });
        }

        _teardownWorker() {
            const w = this._worker;
            this._worker = null;
            for (const pending of this._workerPending.values()) {
                pending.reject(new Error('WORKER_TERMINATED'));
            }
            this._workerPending.clear();
            if (w) {
                try { w.onmessage = null; w.onerror = null; } catch (_) {}
                try { if (typeof w.terminate === 'function') w.terminate(); } catch (_) {}
            }
        }

        async _tryOpenWorkerBackend() {
            const factory = this._createWorker || (
                typeof Worker === 'function' ? ((url) => new Worker(url)) : null
            );
            if (!factory) return false;

            let worker = null;
            try {
                worker = factory(this._workerUrl);
            } catch (_) {
                return false;
            }
            if (!worker || typeof worker.postMessage !== 'function') return false;

            this._worker = worker;
            worker.onmessage = (ev) => {
                const resp = ev && ev.data ? ev.data : {};
                const pending = this._workerPending.get(resp.id);
                if (!pending) return;
                this._workerPending.delete(resp.id);
                if (resp.ok) pending.resolve(resp);
                else {
                    const err = new Error(resp.error || resp.code || 'OPFS_WORKER_ERROR');
                    err.code = resp.code || 'OPFS_WORKER_ERROR';
                    pending.reject(err);
                }
            };
            worker.onerror = (ev) => {
                const err = new Error((ev && ev.message) || 'OPFS_WORKER_RUNTIME_ERROR');
                for (const pending of this._workerPending.values()) {
                    pending.reject(err);
                }
                this._workerPending.clear();
            };

            try {
                await this._sendWorkerRequest({
                    type: 'init',
                    fileName: this._tempFileName,
                    reset: !this._resumeExisting,
                });
                this._backendMode = 'worker';
                return true;
            } catch (err) {
                this._teardownWorker();
                return false;
            }
        }

        async _openWritableBackend() {
            const rootDir = await this._resolveRootDir();
            const handle = await rootDir.getFileHandle(this._tempFileName, { create: true });
            if (typeof handle.createWritable !== 'function') {
                throw new Error('OPFS_WRITABLE_UNSUPPORTED');
            }
            const writable = await handle.createWritable({ keepExistingData: Boolean(this._resumeExisting) });
            this._fileHandle = handle;
            this._writable = writable;
            this._backendMode = 'writable';
        }

        async _ensureOpen() {
            if (this._backendMode === 'worker' || this._backendMode === 'writable') return;
            if (!this._openPromise) {
                this._openPromise = (async () => {
                    const workerOk = await this._tryOpenWorkerBackend();
                    if (!workerOk) {
                        await this._openWritableBackend();
                    }
                })();
            }
            return this._openPromise;
        }

        async _writeBlock(block, offset) {
            if (this._disposed || this._failed || this._quotaPaused) return;
            await this._ensureOpen();
            if (this._disposed || this._failed || this._quotaPaused) return;
            if (block.byteLength === 0) return;

            if (this._backendMode === 'worker') {
                const buf = block.byteOffset === 0 && block.byteLength === block.buffer.byteLength
                    ? block.buffer
                    : block.slice().buffer;
                await this._sendWorkerRequest(
                    { type: 'write', buffer: buf, offset },
                    [buf]
                );
            } else if (this._backendMode === 'writable' && this._writable) {
                await this._writable.write({ type: 'write', position: offset, data: block });
            } else {
                throw new Error('OPFS_BACKEND_CLOSED');
            }

            const nextPersisted = offset + block.byteLength;
            if (nextPersisted > this._persistedBytes) {
                this._persistedBytes = nextPersisted;
            }
            if (this._metaStore && this._resumeMeta && this._persistedBytes < this._size && (this._persistedBytes - this._lastMetaSavedBytes >= this._batchBytes)) {
                this._lastMetaSavedBytes = this._persistedBytes;
                this._metaChain = (this._metaChain || Promise.resolve())
                    .then(() => this._persistMetaRecord('in_progress'))
                    .catch(() => {});
            }
            if (this._onPersisted) {
                try { this._onPersisted(this._persistedBytes, this._size); } catch (_) {}
            }
        }

        async _persistMetaRecord(status) {
            if (!this._metaStore || !this._resumeMeta) return false;
            return await this._metaStore.saveMeta({
                tempFileName: this._tempFileName,
                resumeKey: this._resumeMeta.resumeKey || '',
                fileFingerprint: this._resumeMeta.fileFingerprint || '',
                fileName: this._name,
                fileSize: this._size,
                mime: this._mime,
                persistedOffset: this._persistedBytes,
                batchId: this._resumeMeta.batchId || null,
                itemId: this._resumeMeta.itemId || null,
                status: status || 'in_progress',
                updatedAt: Date.now()
            });
        }

        async _handleWriteError(err) {
            if (this._failed || this._disposed || this._quotaPaused) return;
            const isQuotaErr = Boolean(
                err && (
                    err.name === 'QuotaExceededError' ||
                    err.code === 'QuotaExceededError' ||
                    String(err.message || '').indexOf('QuotaExceeded') >= 0
                )
            );
            if (isQuotaErr && this._preserveOnQuotaError) {
                this._quotaPaused = true;
                this._frozen = true;
                this._pendingChunks = [];
                this._pendingBytes = 0;
                this._queuedEndOffset = this._persistedBytes;
                this._bytesReceived = this._persistedBytes;
                try {
                    await this._closeAndCleanup(false);
                } catch (_) { /* ignore */ }
                try {
                    if (this._metaChain) await this._metaChain;
                    await this._persistMetaRecord('paused_quota');
                } catch (_) { /* ignore */ }
                if (this._onQuotaPaused) {
                    try { this._onQuotaPaused(err, this._persistedBytes); } catch (_) { /* ignore */ }
                }
                return;
            }
            this._failed = true;
            this._frozen = true;
            this._pendingChunks = [];
            this._pendingBytes = 0;
            this._failedError = err;
            try {
                await this._closeAndCleanup(true);
            } catch (_) {}
            if (this._metaStore) {
                try {
                    if (this._metaChain) await this._metaChain;
                    await this._metaStore.deleteMeta(this._tempFileName);
                } catch (_) {}
            }
            if (this._onError) {
                try { this._onError(err); } catch (_) { /* ignore */ }
            }
        }

        _scheduleFlushBatch(isFinal) {
            const chunks = this._pendingChunks;
            const batchLen = this._pendingBytes;
            this._pendingChunks = [];
            this._pendingBytes = 0;

            if (batchLen > 0) {
                const block = concatUint8Arrays(chunks, batchLen);
                const writeOffset = this._queuedEndOffset;
                this._queuedEndOffset += batchLen;
                this._writeChain = this._writeChain
                    .then(() => this._writeBlock(block, writeOffset))
                    .catch((err) => this._handleWriteError(err));
            }

            if (isFinal && !this._finalized) {
                this._finalized = true;
                this._writeChain = this._writeChain
                    .then(() => this._finalize())
                    .catch((err) => this._handleWriteError(err));
            }
        }

        async _finalize() {
            if (this._disposed || this._failed || this._quotaPaused) return;
            await this._ensureOpen();
            if (this._disposed || this._failed || this._quotaPaused) return;

            if (this._backendMode === 'worker') {
                await this._sendWorkerRequest({ type: 'finalize' });
                this._teardownWorker();
            } else if (this._backendMode === 'writable' && this._writable) {
                const w = this._writable;
                this._writable = null;
                await w.close();
            }

            const rootDir = await this._resolveRootDir();
            const handle = this._fileHandle || await rootDir.getFileHandle(this._tempFileName, { create: false });
            this._fileHandle = handle;
            const diskFile = await handle.getFile();
            if (diskFile.size !== this._size) {
                throw new Error('OPFS_FINAL_SIZE_MISMATCH: expect=' + this._size + ' got=' + diskFile.size);
            }

            activeTempFiles.delete(this._tempFileName);
            retainedExportFiles.add(this._tempFileName);
            if (this._metaStore) {
                try {
                    if (this._metaChain) await this._metaChain;
                    await this._metaStore.deleteMeta(this._tempFileName);
                } catch (_) {}
            }
            const tempName = this._tempFileName;
            const selfRef = this;
            let released = false;
            const releaseTempFile = async () => {
                if (released) return;
                released = true;
                retainedExportFiles.delete(tempName);
                try {
                    const dir = await selfRef._resolveRootDir();
                    if (dir && typeof dir.removeEntry === 'function') {
                        await dir.removeEntry(tempName);
                    }
                } catch (_) {}
            };

            if (typeof this._callback === 'function') {
                this._callback({
                    name: this._name,
                    mime: this._mime,
                    size: this._size,
                    blob: diskFile,
                    thumb: this._thumb,
                    storageMode: this._backendMode,
                    opfsTempName: tempName,
                    releaseTempFile,
                });
            }
        }

        /**
         * 同步分片入口（与原生 FileDigester.unchunk 完全同签名）。
         */
        unchunk(chunk) {
            if (this._frozen || this._disposed || this._failed || this._finalized) return;
            const view = toUint8View(chunk);
            if (!view || view.byteLength === 0) return;

            // 防止上层复用底层缓冲，压入独立视图切片
            this._pendingChunks.push(view.slice());
            this._pendingBytes += view.byteLength;
            this._bytesReceived += view.byteLength;
            this.progress = this._size > 0 ? Math.min(1, this._bytesReceived / this._size) : 1;

            const reachedEnd = this._bytesReceived >= this._size;
            if (reachedEnd || this._pendingBytes >= this._batchBytes) {
                this._scheduleFlushBatch(reachedEnd);
            }
        }

        /**
         * 断链暂存冻结：立即停止接片、丢弃未提交缓冲、等待在途块刷盘并裁齐偏移，
         * 返回磁盘已严格落盘的字节数供 resume-ack 使用。
         */
        async freezeForResume() {
            this._frozen = true;
            this._pendingChunks = [];
            this._pendingBytes = 0;
            try {
                await this._writeChain;
            } catch (_) {}
            if (this._disposed || this._failed) return 0;

            if (this._backendMode === 'worker' && this._worker) {
                await this._sendWorkerRequest({ type: 'truncate', size: this._persistedBytes });
            } else if (this._backendMode === 'writable' && this._writable) {
                await this._writable.truncate(this._persistedBytes);
            }
            this._queuedEndOffset = this._persistedBytes;
            this._bytesReceived = this._persistedBytes;
            this.progress = this._size > 0 ? Math.min(1, this._persistedBytes / this._size) : 1;
            return this._persistedBytes;
        }

        /**
         * 断点续传恢复：校验对端 resumeOffset 与已落盘偏移严格一致后解冻继续追加。
         */
        async unfreezeAt(offset) {
            const want = Math.max(0, Math.floor(Number(offset) || 0));
            if (this._disposed || this._failed) return false;
            try {
                await this._writeChain;
            } catch (_) {}
            if (want !== this._persistedBytes) return false;
            this._pendingChunks = [];
            this._pendingBytes = 0;
            this._queuedEndOffset = want;
            this._bytesReceived = want;
            this.progress = this._size > 0 ? Math.min(1, want / this._size) : 1;
            this._frozen = false;
            return true;
        }

        async _closeAndCleanup(removeFile) {
            try {
                if (this._backendMode === 'worker' && this._worker) {
                    await this._sendWorkerRequest({ type: 'abort', removeFile: !!removeFile });
                }
            } catch (_) {}
            this._teardownWorker();

            if (this._writable) {
                const w = this._writable;
                this._writable = null;
                try {
                    if (typeof w.abort === 'function') await w.abort();
                    else if (typeof w.close === 'function') await w.close();
                } catch (_) {}
            }

            activeTempFiles.delete(this._tempFileName);
            if (removeFile) {
                retainedExportFiles.delete(this._tempFileName);
                try {
                    const dir = await this._resolveRootDir();
                    if (dir && typeof dir.removeEntry === 'function') {
                        await dir.removeEntry(this._tempFileName);
                    }
                } catch (_) {}
            }
        }

        /**
         * 同步发起销毁（兼容原生 FileDigester.dispose()），返回清理 Promise 供测试/调用方按需等待。
         */
        dispose(opts) {
            const keepFile = !!((opts && opts.keepFile) || this._quotaPaused);
            if (keepFile && this._metaStore && this._resumeMeta && this._persistedBytes > 0 && this._persistedBytes < this._size) {
                this._persistMetaRecord((opts && opts.metaStatus) || (this._quotaPaused ? 'paused_quota' : 'peer_offline')).catch(() => {});
            } else if (!keepFile && this._metaStore) {
                this._metaStore.deleteMeta(this._tempFileName).catch(() => {});
            }
            if (this._disposed) return this._writeChain;
            this._disposed = true;
            this._frozen = true;
            this._pendingChunks = [];
            this._pendingBytes = 0;
            this._writeChain = this._writeChain
                .catch(() => {})
                .then(() => this._closeAndCleanup(!keepFile));
            return this._writeChain;
        }

        waitIdle() {
            return this._writeChain;
        }
    }

    const api = {
        OPFS_THRESHOLD_BYTES,
        FLOW_WINDOW_BYTES,
        FLOW_CREDIT_STEP_BYTES,
        WRITE_BATCH_BYTES,
        TMP_FILE_PREFIX,
        SESSION_ID,
        makeSessionId,
        makeTempFileName,
        computeRequiredQuota,
        isOrphanTempFileName,
        cleanupOrphanTempFiles,
        checkOpfsEligibility,
        createSendCreditController,
        createReceiveCreditTracker,
        OpfsFileDigester,
        MAX_SAFE_MEMORY_FALLBACK_BYTES,
        requestPersistentStorage,
        canUseDirectSavePicker,
        openDirectSaveWritable,
        releaseAllRetainedExports,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.OpfsStream = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
