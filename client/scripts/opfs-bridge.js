/*
 * 随手传（Suishouchuan）OPFS 零侵入原型桥接模块（Phase 2B-2B / 15E-2）
 * 职责：
 *   1. 通过原型增强零侵入包装 Peer.prototype、RTCPeer.prototype.close 与 ReceiveDialog.prototype
 *      （零修改 network.js / ui.js），同时兼容浏览器顶层词法 class 绑定与 Node vm 沙箱；
 *   2. 同步挂载 PendingOpfsDigester / ResumingOpfsGate 缓存首片，消除异步 checkOpfsEligibility 与
 *      unfreezeAt 期间的建链/续传首片竞态；<64 MiB 文件直接走原生 FileDigester 零退化；
 *   3. 接入控制帧 flow-credit（32 MiB 滑动信用反压、4 MiB 步进授信、动态读取 _receiveTransferId 与
 *      _recvCreditTracker 解决断点续传新 transferId 信用同步；未收授信前直通兼容旧对端）；
 *   4. 断链暂存幂等冻结 freezeForResume()，resume-query 等待落盘完成后按精确 persistedBytes 应答；
 *   5. 包装 _resetTransfer 与 _clearStashedReceive 确保取消/失败/清理暂存时立即 dispose 释放句柄并删盘；
 *   6. ReceiveDialog 捕获期监听 #download 点击严格分流完传 OPFS 临时文件：点击保存保留供浏览器下载管线
 *      完整读取（待下次启动 cleanupOrphanTempFiles 清理），点击忽略/取消/写盘失败即刻删除；
 *   7. 暴露 globalScope.OpfsBridge 与只读诊断快照 globalScope.__opfsBridgeDiag。
 */
(function (globalScope) {
    'use strict';

    const DEFAULT_THRESHOLD_BYTES = 64 * 1024 * 1024;
    const DEFAULT_CREDIT_WAIT_MS = 15000;
    const THUMB_WHITELIST_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,14000}$/;

    const CONFIG_KEYS = [
        'thresholdBytes',
        'windowBytes',
        'stepBytes',
        'batchBytes',
        'creditWaitTimeoutMs',
        'workerUrl',
        'createWorker',
        'storage',
        'getDirectory',
        'rootDir',
        'isSecureContext',
        'hasWorker',
        'hasWritable',
        'sessionId',
        'skipStartupCleanup',
    ];

    const config = {
        thresholdBytes: undefined,
        windowBytes: undefined,
        stepBytes: undefined,
        batchBytes: undefined,
        creditWaitTimeoutMs: DEFAULT_CREDIT_WAIT_MS,
        workerUrl: undefined,
        createWorker: undefined,
        storage: undefined,
        getDirectory: undefined,
        rootDir: undefined,
        isSecureContext: undefined,
        hasWorker: undefined,
        hasWritable: undefined,
        sessionId: undefined,
        skipStartupCleanup: false,
    };

    let hosts = {
        Peer: null,
        RTCPeer: null,
        FileDigester: null,
        ReceiveDialog: null,
        Events: null,
        OpfsStream: null,
    };

    let installed = false;
    let cleanupTriggered = false;
    let lastOffsetTransferId = '';

    function createInitialCounters() {
        return {
            opfsActivations: 0,
            opfsCompleted: 0,
            memoryFallbacks: 0,
            belowThresholdCount: 0,
            lastReceiveMode: 'none',
            lastStorageMode: 'none',
            lastFallbackReason: '',
            lastTempFileName: '',
            flowCreditSent: 0,
            flowCreditReceived: 0,
            creditWaits: 0,
            lastGrantedOffset: 0,
            lastPersistedOffset: 0,
            resumeFreezes: 0,
            resumeUnfreezes: 0,
            tempFilesRetainedForSave: 0,
            tempFilesReleasedOnIgnore: 0,
            writeErrors: 0,
            lastError: '',
            oomGuardBlocked: 0,
            quotaPauses: 0,
            crossReloadResumes: 0,
            cachedExportsReleased: 0,
            orphanCleanup: {
                ran: false,
                scanned: 0,
                removed: 0,
                skipped: 0,
                errors: 0,
            },
        };
    }

    let diag = createInitialCounters();

    function recordCreditOffsets(transferId, grantedOffset, persistedOffset) {
        const tid = String(transferId || '');
        const hasGranted = typeof grantedOffset === 'number' && Number.isFinite(grantedOffset);
        const hasPersisted = typeof persistedOffset === 'number' && Number.isFinite(persistedOffset);
        const g = hasGranted ? Math.max(0, Math.floor(grantedOffset)) : null;
        const p = hasPersisted ? Math.max(0, Math.floor(persistedOffset)) : null;

        if (tid && tid !== lastOffsetTransferId) {
            lastOffsetTransferId = tid;
            if (g !== null) diag.lastGrantedOffset = g;
            if (p !== null) diag.lastPersistedOffset = p;
            return;
        }
        if (g !== null && g > diag.lastGrantedOffset) {
            diag.lastGrantedOffset = g;
        }
        if (p !== null && p > diag.lastPersistedOffset) {
            diag.lastPersistedOffset = p;
        }
    }

    function resolveHostBindings(explicit) {
        const h = explicit && typeof explicit === 'object' ? explicit : {};
        const PeerCls = h.Peer || (typeof Peer === 'function' ? Peer : (globalScope && globalScope.Peer));
        const RTCPeerCls = h.RTCPeer || (typeof RTCPeer === 'function' ? RTCPeer : (globalScope && globalScope.RTCPeer));
        const FileDigesterCls = h.FileDigester || (typeof FileDigester === 'function' ? FileDigester : (globalScope && globalScope.FileDigester));
        const ReceiveDialogCls = h.ReceiveDialog || (typeof ReceiveDialog === 'function' ? ReceiveDialog : (globalScope && globalScope.ReceiveDialog));
        const EventsObj = h.Events || (typeof Events === 'function' ? Events : (globalScope && globalScope.Events));
        const OpfsStreamObj = h.OpfsStream || (typeof OpfsStream !== 'undefined' && OpfsStream ? OpfsStream : (globalScope && globalScope.OpfsStream));

        return {
            Peer: PeerCls || null,
            RTCPeer: RTCPeerCls || null,
            FileDigester: FileDigesterCls || null,
            ReceiveDialog: ReceiveDialogCls || null,
            Events: EventsObj || null,
            OpfsStream: OpfsStreamObj || null,
        };
    }

    function getEffectiveThresholdBytes() {
        if (typeof config.thresholdBytes === 'number' && Number.isFinite(config.thresholdBytes) && config.thresholdBytes >= 0) {
            return config.thresholdBytes;
        }
        if (hosts.OpfsStream && typeof hosts.OpfsStream.OPFS_THRESHOLD_BYTES === 'number') {
            return hosts.OpfsStream.OPFS_THRESHOLD_BYTES;
        }
        return DEFAULT_THRESHOLD_BYTES;
    }

    function getEffectiveSessionId() {
        if (typeof config.sessionId === 'string' && config.sessionId) {
            return config.sessionId;
        }
        if (hosts.OpfsStream && typeof hosts.OpfsStream.SESSION_ID === 'string') {
            return hosts.OpfsStream.SESSION_ID;
        }
        return '';
    }

    function getCreditWaitTimeoutMs() {
        if (typeof config.creditWaitTimeoutMs === 'number' && Number.isFinite(config.creditWaitTimeoutMs) && config.creditWaitTimeoutMs > 0) {
            return config.creditWaitTimeoutMs;
        }
        return DEFAULT_CREDIT_WAIT_MS;
    }

    function isEffectiveSecureContext() {
        if (typeof config.isSecureContext === 'boolean') return config.isSecureContext;
        return !!(globalScope && globalScope.isSecureContext);
    }

    function fireEvent(type, detail) {
        const ev = hosts.Events || (typeof Events === 'function' ? Events : (globalScope && globalScope.Events));
        if (ev && typeof ev.fire === 'function') {
            try {
                ev.fire(type, detail);
            } catch (_) {}
        }
    }

    function sanitizeThumb(thumb) {
        return (typeof thumb === 'string' && THUMB_WHITELIST_RE.test(thumb)) ? thumb : '';
    }

    /**
     * 将任意二进制分片安全拷贝为当前 realm 独立的 Uint8Array，
     * 防止上层缓冲复用或 Node vm 跨 realm instanceof 失效。
     */
    function cloneChunkToUint8Array(chunk) {
        if (!chunk) return null;
        let view = null;
        if (chunk instanceof Uint8Array) {
            view = chunk;
        } else if (ArrayBuffer.isView(chunk)) {
            view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else if (chunk instanceof ArrayBuffer) {
            view = new Uint8Array(chunk);
        } else if (typeof chunk.byteLength === 'number' && chunk.byteLength > 0) {
            try {
                if (chunk.buffer && typeof chunk.byteOffset === 'number') {
                    view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                } else {
                    view = new Uint8Array(chunk);
                }
            } catch (_) {
                return null;
            }
        }
        if (!view || view.byteLength === 0) return null;
        const copy = new Uint8Array(view.byteLength);
        copy.set(view);
        return copy;
    }

    /**
     * 异步 checkOpfsEligibility 期间的同步首片闸门：
     * 鸭子类型完全兼容 FileDigester，先缓存首片，待判定完成后无损重放到 OPFS 或内存 Digester。
     */
    class PendingOpfsDigester {
        constructor(meta) {
            const m = meta || {};
            this._isPendingOpfsGate = true;
            this._name = String(m.name || 'file');
            this._mime = m.mime || 'application/octet-stream';
            this._size = Math.max(0, Number(m.size) || 0);
            this._thumb = m.thumb || '';
            this._buffer = [];
            this._bytesReceived = 0;
            this.progress = 0;
            this._frozen = false;
            this._disposed = false;
            this._handedOff = false;
        }

        get bytesReceived() {
            return this._bytesReceived;
        }

        unchunk(chunk) {
            if (this._frozen || this._disposed || this._handedOff) return;
            const copy = cloneChunkToUint8Array(chunk);
            if (!copy) return;
            this._buffer.push(copy);
            this._bytesReceived += copy.byteLength;
            this.progress = this._size > 0 ? Math.min(0.999, this._bytesReceived / this._size) : 1;
        }

        drainChunks() {
            const chunks = this._buffer;
            this._buffer = [];
            return chunks;
        }

        dispose() {
            this._disposed = true;
            this._frozen = true;
            this._buffer = [];
        }
    }

    /**
     * 断点续传异步 unfreezeAt 期间的同步首片闸门：
     * 缓存新通道先到的续传分片，待 freezeForResume 与 unfreezeAt 校验通过后换回原 OpfsFileDigester 并按序重放。
     */
    class ResumingOpfsGate {
        constructor(meta) {
            const m = meta || {};
            this._isResumingOpfsGate = true;
            this._name = String(m.name || 'file');
            this._mime = m.mime || 'application/octet-stream';
            this._size = Math.max(0, Number(m.size) || 0);
            this._thumb = m.thumb || '';
            this._baseOffset = Math.max(0, Number(m.baseOffset) || 0);
            this._targetDigester = m.targetDigester || null;
            this._buffer = [];
            this._bytesReceived = this._baseOffset;
            this.progress = this._size > 0 ? Math.min(0.999, this._baseOffset / this._size) : 1;
            this._frozen = false;
            this._disposed = false;
            this._handedOff = false;
        }

        get bytesReceived() {
            return this._bytesReceived;
        }

        unchunk(chunk) {
            if (this._frozen || this._disposed || this._handedOff) return;
            const copy = cloneChunkToUint8Array(chunk);
            if (!copy) return;
            this._buffer.push(copy);
            this._bytesReceived += copy.byteLength;
            this.progress = this._size > 0 ? Math.min(0.999, this._bytesReceived / this._size) : 1;
        }

        drainChunks() {
            const chunks = this._buffer;
            this._buffer = [];
            return chunks;
        }

        dispose() {
            this._disposed = true;
            this._frozen = true;
            this._buffer = [];
            if (!this._handedOff && this._targetDigester && typeof this._targetDigester.dispose === 'function') {
                const target = this._targetDigester;
                this._targetDigester = null;
                try {
                    target.dispose();
                } catch (_) {}
            }
        }
    }

    function buildEligibilityOpts() {
        const opts = {
            thresholdBytes: getEffectiveThresholdBytes(),
        };
        if (typeof config.isSecureContext === 'boolean') opts.isSecureContext = config.isSecureContext;
        if (config.storage) opts.storage = config.storage;
        if (typeof config.hasWorker === 'boolean') opts.hasWorker = config.hasWorker;
        if (typeof config.hasWritable === 'boolean') opts.hasWritable = config.hasWritable;
        if (typeof config.createWorker === 'function') opts.createWorker = config.createWorker;
        return opts;
    }

    function buildSendCreditOpts() {
        const opts = {
            waitTimeoutMs: getCreditWaitTimeoutMs(),
        };
        if (typeof config.windowBytes === 'number' && Number.isFinite(config.windowBytes) && config.windowBytes > 0) {
            opts.windowBytes = config.windowBytes;
        }
        return opts;
    }

    function buildReceiveCreditOpts(totalSize) {
        const opts = {
            totalSize: Math.max(0, Number(totalSize) || 0),
        };
        if (typeof config.windowBytes === 'number' && Number.isFinite(config.windowBytes) && config.windowBytes > 0) {
            opts.windowBytes = config.windowBytes;
        }
        if (typeof config.stepBytes === 'number' && Number.isFinite(config.stepBytes) && config.stepBytes > 0) {
            opts.stepBytes = config.stepBytes;
        }
        return opts;
    }

    function buildDigesterOpts(onPersisted, onError) {
        const opts = {
            sessionId: getEffectiveSessionId(),
            onPersisted,
            onError,
        };
        if (typeof config.batchBytes === 'number' && Number.isFinite(config.batchBytes) && config.batchBytes > 0) {
            opts.batchBytes = config.batchBytes;
        }
        if (typeof config.workerUrl === 'string' && config.workerUrl) {
            opts.workerUrl = config.workerUrl;
        }
        if (typeof config.createWorker === 'function') {
            opts.createWorker = config.createWorker;
        }
        if (typeof config.getDirectory === 'function') {
            opts.getDirectory = config.getDirectory;
        }
        if (config.storage) {
            opts.storage = config.storage;
        }
        return opts;
    }

    function clearSendCreditController(peer) {
        if (!peer) return;
        const ctrl = peer._sendCreditCtrl;
        peer._sendCreditCtrl = null;
        if (ctrl && typeof ctrl.abort === 'function') {
            try {
                ctrl.abort();
            } catch (_) {}
        }
    }

    function clearCreditStates(peer) {
        if (!peer) return;
        clearSendCreditController(peer);
        peer._recvCreditTracker = null;
    }

    function isOpfsOrGateDigester(d) {
        return !!(d && (
            d._isPendingOpfsGate ||
            d._isResumingOpfsGate ||
            typeof d.freezeForResume === 'function'
        ));
    }

    function safeDisposeDigester(d, disposeOpts) {
        if (!isOpfsOrGateDigester(d) || typeof d.dispose !== 'function') return;
        try {
            d.dispose(disposeOpts);
        } catch (_) {}
    }

    function isOpfsProxyFile(file) {
        return !!(file && (
            typeof file.releaseTempFile === 'function' ||
            file.storageMode === 'worker' ||
            file.storageMode === 'writable' ||
            (typeof file.opfsTempName === 'string' && file.opfsTempName.length > 0)
        ));
    }

    function sendFlowCredit(peer, transferId, grant) {
        if (!peer || !grant) return false;
        const payload = {
            type: 'flow-credit',
            transferId: transferId || '',
            grantedOffset: Math.max(0, Math.floor(Number(grant.grantedOffset) || 0)),
            persistedOffset: Math.max(0, Math.floor(Number(grant.persistedOffset) || 0)),
        };
        let sent = false;
        if (typeof peer._sendControlJSON === 'function') {
            try {
                const res = peer._sendControlJSON(payload);
                sent = res !== false;
            } catch (_) {
                sent = false;
            }
        }
        if (sent) {
            diag.flowCreditSent += 1;
            recordCreditOffsets(payload.transferId, payload.grantedOffset, payload.persistedOffset);
        }
        return sent;
    }

    function handleFlowCreditMessage(peer, data) {
        if (!peer || !data) return;
        if (!peer._busy || !peer._transferId) return;
        if (data.transferId && data.transferId !== peer._transferId) return;
        if (!hosts.OpfsStream || typeof hosts.OpfsStream.createSendCreditController !== 'function') return;

        diag.flowCreditReceived += 1;
        if (!peer._sendCreditCtrl) {
            peer._sendCreditCtrl = hosts.OpfsStream.createSendCreditController(buildSendCreditOpts());
        }

        const prevState = typeof peer._sendCreditCtrl.getState === 'function'
            ? peer._sendCreditCtrl.getState()
            : null;
        const prevPersisted = prevState ? (Number(prevState.remotePersisted) || 0) : 0;

        const grantedOffset = Math.max(0, Math.floor(Number(data.grantedOffset) || 0));
        const persistedOffset = Math.max(0, Math.floor(Number(data.persistedOffset) || 0));

        peer._sendCreditCtrl.onCredit(grantedOffset, persistedOffset);
        recordCreditOffsets(data.transferId || peer._transferId, grantedOffset, persistedOffset);

        if (persistedOffset > prevPersisted) {
            peer._lastProgressAt = Date.now();
            peer._stallWarned = false;
        }
    }

    function ensureFreezePromise(stashed) {
        if (!stashed || !stashed.digester || typeof stashed.digester.freezeForResume !== 'function') {
            return null;
        }
        if (!stashed._freezePromise) {
            diag.resumeFreezes += 1;
            stashed._freezePromise = Promise.resolve()
                .then(() => stashed.digester.freezeForResume())
                .then((persisted) => {
                    const safe = Math.max(0, Math.floor(Number(persisted) || 0));
                    if (safe > 0) diag.lastPersistedOffset = safe;
                    return safe;
                })
                .catch(() => 0);
        }
        return stashed._freezePromise;
    }

    let sharedMetaStore = null;
    function getSharedMetaStore() {
        if (sharedMetaStore) return sharedMetaStore;
        const R = globalScope.M3ResumeStore;
        if (!R || typeof R.createOpfsMetaStore !== 'function') return null;
        const storage = config.storage || (globalScope.navigator && globalScope.navigator.storage);
        sharedMetaStore = R.createOpfsMetaStore({
            storage,
            getDirectory: config.getDirectory || undefined
        });
        return sharedMetaStore;
    }

    function createOpfsDigesterForPeer(peer, meta, resumeOpts) {
        let digesterRef = null;

        const onPersisted = (persistedBytes) => {
            if (!digesterRef || peer._digester !== digesterRef || digesterRef._frozen) return;
            const safePersisted = Math.max(0, Math.floor(Number(persistedBytes) || 0));
            peer._recvLastProgressAt = Date.now();
            const activeTid = peer._receiveTransferId || '';
            recordCreditOffsets(activeTid, null, safePersisted);
            const mode = digesterRef.storageMode;
            if (mode === 'worker' || mode === 'writable') {
                diag.lastStorageMode = mode;
            }
            const tracker = peer._recvCreditTracker;
            if (tracker && typeof tracker.onPersisted === 'function') {
                const grant = tracker.onPersisted(safePersisted);
                if (grant) {
                    sendFlowCredit(peer, activeTid, grant);
                }
            }
        };

        const onError = (err) => {
            const msg = err && err.message ? String(err.message) : String(err || 'OPFS_WRITE_ERROR');
            diag.writeErrors += 1;
            diag.lastError = msg;
            if (!digesterRef || peer._digester !== digesterRef) return;
            peer._recvCreditTracker = null;
            fireEvent('notify-user', '本地磁盘写入失败：' + msg);
            if (typeof peer._resetTransfer === 'function') {
                peer._resetTransfer('本地磁盘写入失败', { retryable: false });
            }
        };

        const rOpts = resumeOpts || {};
        const maxMemBytes = (hosts.OpfsStream && hosts.OpfsStream.MAX_SAFE_MEMORY_FALLBACK_BYTES) || (128 * 1024 * 1024);
        const hasResumeContext = Boolean(meta && (meta.fileFingerprint || meta.size > maxMemBytes));
        const metaStore = hasResumeContext ? getSharedMetaStore() : null;
        const digesterOpts = buildDigesterOpts(onPersisted, onError);
        if (rOpts.tempFileName) digesterOpts.tempFileName = rOpts.tempFileName;
        if (rOpts.resumeExisting && rOpts.tempFileName) {
            digesterOpts.resumeExisting = true;
            digesterOpts.initialPersistedBytes = rOpts.initialPersistedBytes || 0;
        }
        if (metaStore) digesterOpts.metaStore = metaStore;
        if (hasResumeContext) {
            digesterOpts.resumeMeta = {
                resumeKey: meta.resumeKey || '',
                fileFingerprint: meta.fileFingerprint || '',
                batchId: meta.batchId || null,
                itemId: meta.itemId || null
            };
        }
        digesterOpts.preserveOnQuotaError = Boolean(rOpts.preserveOnQuotaError || hasResumeContext);
        digesterOpts.onQuotaPaused = (_err, persistedBytes) => {
            diag.quotaPauses += 1;
            const mb = Math.round((persistedBytes || 0) / (1024 * 1024));
            fireEvent('notify-user', `磁盘缓存空间不足，已在 ${mb} MB 处保留断点并暂停；释放缓存后可继续续传`);
            if (typeof peer._sendControlJSON === 'function') {
                peer._sendControlJSON({ type: 'transfer-control', action: 'pause', reason: 'QUOTA_EXCEEDED', persistedOffset: persistedBytes });
            }
            if (typeof peer._resetTransfer === 'function') {
                peer._resetTransfer('存储空间不足，已保留断点暂停', { retryable: false, preserveDiskResume: true, clearQueue: false });
            }
        };
        digesterRef = new hosts.OpfsStream.OpfsFileDigester(
            meta,
            (file) => peer._onFileReceived(file),
            digesterOpts
        );
        return digesterRef;
    }

    function activateMemoryFallback(peer, pendingGate, tid, meta, reason) {
        if (pendingGate._disposed || peer._digester !== pendingGate || peer._receiveTransferId !== tid) {
            return;
        }
        diag.memoryFallbacks += 1;
        diag.lastFallbackReason = String(reason || 'OPFS_UNAVAILABLE');
        diag.lastReceiveMode = 'memory';
        diag.lastStorageMode = 'memory';

        const FileDigesterCls = hosts.FileDigester || (typeof FileDigester === 'function' ? FileDigester : (globalScope && globalScope.FileDigester));
        if (!FileDigesterCls) {
            diag.writeErrors += 1;
            diag.lastError = 'FILE_DIGESTER_MISSING';
            pendingGate._handedOff = true;
            peer._digester = null;
            if (typeof peer._resetTransfer === 'function') {
                peer._resetTransfer('接收器初始化失败', { retryable: false });
            }
            return;
        }

        const memDigester = new FileDigesterCls(meta, (file) => peer._onFileReceived(file));
        pendingGate._handedOff = true;
        peer._digester = memDigester;

        const buffered = pendingGate.drainChunks();
        for (let i = 0; i < buffered.length; i += 1) {
            if (peer._digester !== memDigester) break;
            memDigester.unchunk(buffered[i]);
        }
    }

    function disposeAbandonedOpfsDigester(peer, keepDigester) {
        const cur = peer && peer._digester;
        if (!cur || cur === keepDigester) return;
        safeDisposeDigester(cur);
    }

    function patchPeerPrototype(PeerCls) {
        if (!PeerCls || !PeerCls.prototype) return false;
        if (PeerCls.prototype.__opfsBridgePatched) return true;

        const proto = PeerCls.prototype;
        const origOnMessage = proto._onMessage;
        const origSendFile = proto._sendFile;
        const origSendChunk = proto._sendChunk;
        const origOnFileHeader = proto._onFileHeader;
        const origStashCurrentReceive = proto._stashCurrentReceive;
        const origClearStashedReceive = proto._clearStashedReceive;
        const origOnResumeQuery = proto._onResumeQuery;
        const origOnFileReceived = proto._onFileReceived;
        const origFinishTransfer = proto._finishTransfer;
        const origResetTransfer = proto._resetTransfer;

        // 6a) 拦截控制帧 flow-credit
        if (typeof origOnMessage === 'function') {
            proto._onMessage = function (message, sourceCh) {
                if (typeof message === 'string' && message.indexOf('flow-credit') !== -1) {
                    let data = null;
                    try {
                        data = JSON.parse(message);
                    } catch (_) {
                        data = null;
                    }
                    if (data && data.type === 'flow-credit') {
                        handleFlowCreditMessage(this, data);
                        return;
                    }
                }
                return origOnMessage.call(this, message, sourceCh);
            };
        }

        // 6b) _sendFile 开始前 abort/清空旧 _sendCreditCtrl
        if (typeof origSendFile === 'function') {
            proto._sendFile = function (file) {
                clearSendCreditController(this);
                return origSendFile.apply(this, arguments);
            };
        }

        // 6b) _sendChunk 发送端 32 MiB 滑动信用反压等待
        if (typeof origSendChunk === 'function') {
            proto._sendChunk = async function (chunk, tid) {
                if (this._cancelled || !this._busy || this._transferId !== tid) return;
                const chunkLen = chunk ? (chunk.byteLength || chunk.size || 0) : 0;
                const wantOffset = (Number(this._bytesSent) || 0) + chunkLen;
                const waitMs = getCreditWaitTimeoutMs();
                let countedWait = false;

                while (true) {
                    if (this._cancelled || !this._busy || this._transferId !== tid) return;
                    const ctrl = this._sendCreditCtrl;
                    if (!ctrl || typeof ctrl.isActive !== 'function' || !ctrl.isActive()) break;
                    if (ctrl.canSend(wantOffset)) break;
                    if (!countedWait) {
                        diag.creditWaits += 1;
                        countedWait = true;
                    }
                    const ok = await ctrl.waitForCredit(wantOffset, waitMs);
                    if (this._cancelled || !this._busy || this._transferId !== tid) return;
                    if (ok) break;
                    const st = typeof ctrl.getState === 'function' ? ctrl.getState() : null;
                    if (st && st.aborted) return;
                    if (!this._channel || this._channel.readyState !== 'open') break;
                }

                if (this._cancelled || !this._busy || this._transferId !== tid) return;
                return origSendChunk.call(this, chunk, tid);
            };
        }

        // 6c) _onFileHeader：OPFS 续传闸门 / 阈值分流 / PendingOpfsDigester 异步资格预检与回退
        if (typeof origOnFileHeader === 'function') {
            proto._onFileHeader = function (header, sourceCh) {
                const hdr = header || {};
                const size = Math.max(0, Number(hdr.size) || 0);
                const wantOffset = Math.max(0, Number(hdr.resumeOffset) || 0);
                const tid = hdr.transferId || '';
                const resumeKey = hdr.resumeKey || '';
                const thumb = sanitizeThumb(hdr.thumb);
                const stashed = this._stashedReceive;

                // 分支 1：命中暂存 OPFS Digester 的断点续传
                const isStashedOpfsMatch = !!(
                    wantOffset > 0 &&
                    stashed &&
                    stashed.digester &&
                    typeof stashed.digester.unfreezeAt === 'function' &&
                    stashed.resumeKey &&
                    stashed.resumeKey === resumeKey &&
                    stashed.name === hdr.name &&
                    stashed.size === size
                );

                if (isStashedOpfsMatch) {
                    clearTimeout(stashed.timer);
                    this._stashedReceive = null;
                    disposeAbandonedOpfsDigester(this, stashed.digester);

                    this._receiveChannel = sourceCh || this._channel || null;
                    this._receiveTransferId = tid;
                    this._receiveResumeKey = resumeKey;
                    this._state = 'receiving';
                    this._receiving = true;
                    if (typeof document !== 'undefined' && document.hidden && !this._hiddenAt) {
                        this._hiddenAt = Date.now();
                    }
                    this._recvTotalBytes = size;
                    this._receivedBytes = wantOffset;
                    this._lastProgress = size > 0 ? (wantOffset / size) : 0;
                    this._recvCreditTracker = null;

                    const gate = new ResumingOpfsGate({
                        name: hdr.name,
                        mime: hdr.mime,
                        size: size,
                        thumb: thumb,
                        baseOffset: wantOffset,
                        targetDigester: stashed.digester,
                    });
                    this._digester = gate;
                    diag.lastReceiveMode = 'opfs-pending';

                    if (typeof this._startReceiveMeters === 'function') {
                        this._startReceiveMeters();
                    }
                    fireEvent('transfer-state', {
                        peerId: this._peerId,
                        state: 'receiving',
                        name: hdr.name,
                        size: size,
                        transferId: tid,
                    });

                    const peer = this;
                    const targetDigester = stashed.digester;
                    const freezeWait = stashed._freezePromise || Promise.resolve();

                    Promise.resolve(freezeWait)
                        .catch(() => 0)
                        .then(() => {
                            if (gate._disposed || peer._digester !== gate || peer._receiveTransferId !== tid) {
                                return null;
                            }
                            return targetDigester.unfreezeAt(wantOffset);
                        })
                        .then((unfrozen) => {
                            if (unfrozen === null) return;
                            if (gate._disposed || peer._digester !== gate || peer._receiveTransferId !== tid) {
                                return;
                            }
                            if (!unfrozen) {
                                diag.writeErrors += 1;
                                diag.lastError = 'OPFS_RESUME_UNFREEZE_FAILED';
                                try { targetDigester.dispose(); } catch (_) {}
                                gate._handedOff = true;
                                peer._digester = null;
                                peer._recvCreditTracker = null;
                                if (typeof peer._resetTransfer === 'function') {
                                    peer._resetTransfer('断点续传校验失败，请重试', { retryable: false });
                                }
                                return;
                            }

                            gate._handedOff = true;
                            peer._digester = targetDigester;

                            const tracker = hosts.OpfsStream.createReceiveCreditTracker(buildReceiveCreditOpts(size));
                            peer._recvCreditTracker = tracker;

                            diag.resumeUnfreezes += 1;
                            diag.opfsActivations += 1;
                            diag.lastReceiveMode = 'opfs';
                            if (targetDigester.storageMode === 'worker' || targetDigester.storageMode === 'writable') {
                                diag.lastStorageMode = targetDigester.storageMode;
                            }
                            if (targetDigester.tempFileName) {
                                diag.lastTempFileName = targetDigester.tempFileName;
                            }
                            recordCreditOffsets(tid, 0, wantOffset);

                            const initGrant = tracker.initialGrant(wantOffset);
                            sendFlowCredit(peer, tid, initGrant);

                            const buffered = gate.drainChunks();
                            for (let i = 0; i < buffered.length; i += 1) {
                                if (peer._digester !== targetDigester) break;
                                targetDigester.unchunk(buffered[i]);
                            }
                        })
                        .catch((err) => {
                            if (gate._disposed || peer._digester !== gate || peer._receiveTransferId !== tid) {
                                return;
                            }
                            const msg = err && err.message ? String(err.message) : String(err || 'OPFS_RESUME_ERROR');
                            diag.writeErrors += 1;
                            diag.lastError = msg;
                            try { targetDigester.dispose(); } catch (_) {}
                            gate._handedOff = true;
                            peer._digester = null;
                            peer._recvCreditTracker = null;
                            if (typeof peer._resetTransfer === 'function') {
                                peer._resetTransfer('断点续传失败，请重试', { retryable: false });
                            }
                        });

                    return;
                }

                // 分支 2：命中暂存原生内存 FileDigester 的断点续传（含曾回退内存的大文件续传）
                const isStashedMemoryMatch = !!(
                    wantOffset > 0 &&
                    stashed &&
                    stashed.digester &&
                    typeof stashed.digester.unfreezeAt !== 'function' &&
                    stashed.resumeKey &&
                    stashed.resumeKey === resumeKey &&
                    stashed.name === hdr.name &&
                    stashed.size === size &&
                    stashed.digester.bytesReceived === wantOffset
                );
                if (isStashedMemoryMatch) {
                    this._recvCreditTracker = null;
                    diag.lastReceiveMode = 'memory';
                    diag.lastStorageMode = 'memory';
                    return origOnFileHeader.call(this, header, sourceCh);
                }

                // 分支 3：新传小于阈值（或 0 字节）直接走原生内存链路，零退化
                const thresholdBytes = getEffectiveThresholdBytes();
                if (size === 0 || size < thresholdBytes) {
                    this._recvCreditTracker = null;
                    diag.belowThresholdCount += 1;
                    diag.lastReceiveMode = 'memory';
                    diag.lastStorageMode = 'memory';
                    return origOnFileHeader.call(this, header, sourceCh);
                }

                // 分支 4：新传 size >= thresholdBytes，同步挂载 PendingOpfsDigester 并异步预检 OPFS 资格
                if (typeof this._clearStashedReceive === 'function') {
                    this._clearStashedReceive();
                }
                disposeAbandonedOpfsDigester(this, null);
                this._recvCreditTracker = null;

                this._receiveChannel = sourceCh || this._channel || null;
                this._receiveTransferId = tid;
                this._receiveResumeKey = resumeKey;
                this._state = 'receiving';
                this._receiving = true;
                if (typeof document !== 'undefined' && document.hidden && !this._hiddenAt) {
                    this._hiddenAt = Date.now();
                }
                this._recvTotalBytes = size;
                this._receivedBytes = 0;
                this._lastProgress = 0;

                const meta = {
                    name: hdr.name,
                    mime: hdr.mime,
                    size: size,
                    thumb: thumb,
                    resumeKey: resumeKey,
                    fileFingerprint: hdr.fileFingerprint || '',
                    batchId: hdr.batchId || null,
                    itemId: hdr.itemId || null,
                };
                const pendingGate = new PendingOpfsDigester(meta);
                this._digester = pendingGate;
                diag.lastReceiveMode = 'opfs-pending';

                if (typeof this._startReceiveMeters === 'function') {
                    this._startReceiveMeters();
                }
                fireEvent('transfer-state', {
                    peerId: this._peerId,
                    state: 'receiving',
                    name: hdr.name,
                    size: size,
                    transferId: tid,
                });

                const peer = this;
                Promise.resolve()
                    .then(() => hosts.OpfsStream.checkOpfsEligibility(size, buildEligibilityOpts()))
                    .then(async (elig) => {
                        if (pendingGate._disposed || peer._digester !== pendingGate || peer._receiveTransferId !== tid) {
                            return;
                        }
                        if (!elig || !elig.eligible) {
                            if (elig && elig.memoryFallbackAllowed === false) {
                                diag.oomGuardBlocked += 1;
                                fireEvent('notify-user', elig.userGuidance || '大文件无法回退内存，请清理缓存或切换 HTTPS');
                                if (peer._digester === pendingGate) {
                                    peer._digester = null;
                                }
                                if (typeof peer._resetTransfer === 'function') {
                                    peer._resetTransfer(elig.userGuidance || '空间或环境不支持大文件流式落盘', { retryable: false, clearQueue: false });
                                }
                                return;
                            }
                            activateMemoryFallback(peer, pendingGate, tid, meta, (elig && elig.reason) || 'OPFS_UNAVAILABLE');
                            return;
                        }

                        let realDigester = null;
                        try {
                            let resumeOpts = null;
                            if (wantOffset > 0) {
                                const ms = getSharedMetaStore();
                                if (ms) {
                                    try {
                                        const diskMeta = await ms.findMatchingMeta({
                                            fileFingerprint: hdr.fileFingerprint || '',
                                            resumeKey: resumeKey,
                                            fileName: hdr.name,
                                            fileSize: size
                                        });
                                        if (diskMeta && diskMeta.persistedOffset >= wantOffset) {
                                            resumeOpts = {
                                                resumeExisting: true,
                                                tempFileName: diskMeta.tempFileName,
                                                initialPersistedBytes: wantOffset,
                                                preserveOnQuotaError: true
                                            };
                                            diag.crossReloadResumes += 1;
                                        }
                                    } catch (_) { /* ignore */ }
                                }
                                if (pendingGate._disposed || peer._digester !== pendingGate || peer._receiveTransferId !== tid) {
                                    return;
                                }
                            }
                            realDigester = createOpfsDigesterForPeer(peer, meta, resumeOpts);
                        } catch (err) {
                            const errReason = (err && err.code) || (err && err.message) || 'OPFS_INIT_ERROR';
                            activateMemoryFallback(peer, pendingGate, tid, meta, errReason);
                            return;
                        }

                        pendingGate._handedOff = true;
                        peer._digester = realDigester;

                        const tracker = hosts.OpfsStream.createReceiveCreditTracker(buildReceiveCreditOpts(size));
                        peer._recvCreditTracker = tracker;

                        diag.opfsActivations += 1;
                        diag.lastReceiveMode = 'opfs';
                        diag.lastFallbackReason = '';
                        diag.lastTempFileName = realDigester.tempFileName || '';
                        const creditBase = (realDigester && realDigester.persistedBytes) ? realDigester.persistedBytes : 0;
                        if (creditBase > 0) {
                            peer._receivedBytes = creditBase;
                            peer._lastProgress = size > 0 ? (creditBase / size) : 0;
                        }
                        recordCreditOffsets(tid, 0, creditBase);

                        const initGrant = tracker.initialGrant(creditBase);
                        sendFlowCredit(peer, tid, initGrant);

                        const buffered = pendingGate.drainChunks();
                        for (let i = 0; i < buffered.length; i += 1) {
                            if (peer._digester !== realDigester) break;
                            realDigester.unchunk(buffered[i]);
                        }
                    })
                    .catch((err) => {
                        const errReason = (err && err.code) || (err && err.message) || 'ELIGIBILITY_ERROR';
                        activateMemoryFallback(peer, pendingGate, tid, meta, errReason);
                    });
            };
        }

        // 6d) _stashCurrentReceive：命中 OPFS digester 幂等缓存 _freezePromise 并递增 resumeFreezes
        if (typeof origStashCurrentReceive === 'function') {
            proto._stashCurrentReceive = function () {
                const cur = this._digester;
                if (cur && cur._isPendingOpfsGate) {
                    cur.dispose();
                    this._digester = null;
                    if (typeof this._clearStashedReceive === 'function') {
                        this._clearStashedReceive();
                    }
                    return;
                }
                if (cur && cur._isResumingOpfsGate) {
                    const target = cur._targetDigester;
                    cur._handedOff = true;
                    cur._disposed = true;
                    cur._buffer = [];
                    this._digester = target;
                }

                const ret = origStashCurrentReceive.call(this);
                const stashed = this._stashedReceive;
                if (stashed && stashed.digester && typeof stashed.digester.freezeForResume === 'function') {
                    ensureFreezePromise(stashed);
                }
                return ret;
            };
        }

        // 6d) _clearStashedReceive：丢弃暂存 OPFS digester 时立即 dispose 释放句柄并删盘
        if (typeof origClearStashedReceive === 'function') {
            proto._clearStashedReceive = function () {
                const prevStashed = this._stashedReceive;
                const ret = origClearStashedReceive.apply(this, arguments);
                if (
                    prevStashed &&
                    prevStashed.digester &&
                    prevStashed.digester !== this._digester &&
                    (!this._stashedReceive || this._stashedReceive.digester !== prevStashed.digester)
                ) {
                    safeDisposeDigester(prevStashed.digester);
                }
                return ret;
            };
        }

        // 6d) _onResumeQuery：命中 OPFS digester 时先 stash 再 await _freezePromise 后按精确 persistedBytes 回复
        if (typeof origOnResumeQuery === 'function') {
            proto._onResumeQuery = function (data) {
                const req = data || {};
                if (
                    this._digester &&
                    this._receiving &&
                    this._receiveResumeKey &&
                    (!this._stashedReceive || this._stashedReceive.digester === this._digester)
                ) {
                    this._stashCurrentReceive();
                }

                const stashed = this._stashedReceive;
                const isOpfsStashed = !!(
                    stashed &&
                    stashed.digester &&
                    typeof stashed.digester.freezeForResume === 'function'
                );

                if (!isOpfsStashed) {
                    const thresholdBytes = getEffectiveThresholdBytes();
                    const hasMemStash = !!(this._stashedReceive && this._stashedReceive.digester);
                    if (!hasMemStash && req && (req.fileFingerprint || req.resumeKey) && ((Number(req.size) || 0) >= thresholdBytes)) {
                        const ms = getSharedMetaStore();
                        if (ms) {
                            const selfPeer = this;
                            ms.findMatchingMeta({
                                fileFingerprint: req.fileFingerprint || '',
                                resumeKey: req.resumeKey || '',
                                fileName: req.name,
                                fileSize: req.size
                            }).then((matched) => {
                                const offset = matched ? matched.persistedOffset : 0;
                                if (typeof selfPeer._sendControlJSON === 'function') {
                                    selfPeer._sendControlJSON({
                                        type: 'resume-ack',
                                        transferId: req.transferId || '',
                                        resumeKey: req.resumeKey,
                                        fileFingerprint: req.fileFingerprint || undefined,
                                        offset,
                                        persistedDisk: Boolean(matched)
                                    });
                                }
                            }).catch(() => {
                                origOnResumeQuery.call(selfPeer, data);
                            });
                            return;
                        }
                    }
                    return origOnResumeQuery.call(this, data);
                }

                const queryTid = req.transferId || '';
                const metaMatch = !!(
                    stashed.resumeKey &&
                    stashed.resumeKey === req.resumeKey &&
                    stashed.name === req.name &&
                    stashed.size === req.size
                );

                if (!metaMatch) {
                    if (typeof this._clearStashedReceive === 'function') {
                        this._clearStashedReceive();
                    }
                    this._sendControlJSON({
                        type: 'resume-ack',
                        transferId: queryTid,
                        offset: 0,
                    });
                    return Promise.resolve(0);
                }

                const freezePromise = ensureFreezePromise(stashed);
                const expectedDigester = stashed.digester;
                const peer = this;

                return Promise.resolve(freezePromise)
                    .catch(() => 0)
                    .then((frozenBytes) => {
                        const curStashed = peer._stashedReceive;
                        if (!curStashed || curStashed.digester !== expectedDigester) {
                            peer._sendControlJSON({
                                type: 'resume-ack',
                                transferId: queryTid,
                                offset: 0,
                            });
                            return 0;
                        }
                        const persisted = Number.isFinite(Number(frozenBytes))
                            ? Math.floor(Number(frozenBytes))
                            : Math.floor(Number(expectedDigester.persistedBytes) || 0);
                        let offset = 0;
                        if (persisted > 0 && persisted < curStashed.size) {
                            offset = persisted;
                        } else {
                            if (typeof peer._clearStashedReceive === 'function') {
                                peer._clearStashedReceive();
                            }
                            offset = 0;
                        }
                        peer._sendControlJSON({
                            type: 'resume-ack',
                            transferId: queryTid,
                            offset: offset,
                        });
                        return offset;
                    });
            };
        }

        // 6e) _onFileReceived：命中 OPFS proxyFile 更新完传统计并清 _recvCreditTracker
        if (typeof origOnFileReceived === 'function') {
            proto._onFileReceived = function (proxyFile) {
                if (isOpfsProxyFile(proxyFile)) {
                    diag.opfsCompleted += 1;
                    diag.lastReceiveMode = 'opfs';
                    if (proxyFile.storageMode === 'worker' || proxyFile.storageMode === 'writable') {
                        diag.lastStorageMode = proxyFile.storageMode;
                    }
                    if (typeof proxyFile.opfsTempName === 'string' && proxyFile.opfsTempName) {
                        diag.lastTempFileName = proxyFile.opfsTempName;
                    }
                    // 完传时 getFile() 已把尾部刷盘；onPersisted 仅按 4 MiB 步进上报，
                    // 这里按文件总长补记最终持久化偏移，保证诊断快照与实际落盘一致。
                    const doneSize = Math.floor(Number(proxyFile.size) || 0);
                    if (doneSize > 0) {
                        recordCreditOffsets(this._receiveTransferId || '', null, doneSize);
                    }
                }
                this._recvCreditTracker = null;
                return origOnFileReceived.call(this, proxyFile);
            };
        }

        // 6f) _finishTransfer 清理信用状态
        if (typeof origFinishTransfer === 'function') {
            proto._finishTransfer = function () {
                clearCreditStates(this);
                return origFinishTransfer.apply(this, arguments);
            };
        }

        // 6f) _resetTransfer 清理信用状态，并对未被暂存留作续传的 OPFS digester 立即 dispose 删盘
        if (typeof origResetTransfer === 'function') {
            proto._resetTransfer = function (reason, opts) {
                clearCreditStates(this);
                const curDigester = this._digester;
                const prevStashed = this._stashedReceive;
                const ret = origResetTransfer.apply(this, arguments);
                const preserveDisk = Boolean(opts && opts.preserveDiskResume);

                const keptCurInStash = !!(
                    curDigester &&
                    this._stashedReceive &&
                    this._stashedReceive.digester === curDigester
                );
                if (curDigester && !keptCurInStash && this._digester !== curDigester) {
                    const keepThis = preserveDisk && curDigester._persistedBytes > 0 && curDigester._persistedBytes < curDigester._size;
                    safeDisposeDigester(curDigester, keepThis ? { keepFile: true, metaStatus: 'peer_offline' } : undefined);
                }

                if (
                    prevStashed &&
                    prevStashed.digester &&
                    prevStashed.digester !== curDigester &&
                    prevStashed.digester !== this._digester &&
                    (!this._stashedReceive || this._stashedReceive.digester !== prevStashed.digester)
                ) {
                    safeDisposeDigester(prevStashed.digester);
                }

                return ret;
            };
        }

        proto.__opfsBridgePatched = true;
        return true;
    }

    function patchRtcPeerPrototype(RTCPeerCls) {
        if (!RTCPeerCls || !RTCPeerCls.prototype) return false;
        if (RTCPeerCls.prototype.__opfsBridgeRtcPatched) return true;

        const proto = RTCPeerCls.prototype;
        const origClose = proto.close;

        // 6f) RTCPeer.prototype.close 清理信用状态并释放未关闭 OPFS Digester
        if (typeof origClose === 'function') {
            proto.close = function () {
                clearCreditStates(this);
                disposeAbandonedOpfsDigester(this, null);
                if (this._digester && isOpfsOrGateDigester(this._digester)) {
                    this._digester = null;
                }
                return origClose.apply(this, arguments);
            };
        }

        proto.__opfsBridgeRtcPatched = true;
        return true;
    }

    function patchReceiveDialogPrototype(ReceiveDialogCls) {
        if (!ReceiveDialogCls || !ReceiveDialogCls.prototype) return false;
        if (ReceiveDialogCls.prototype.__opfsBridgeDialogPatched) return true;

        const proto = ReceiveDialogCls.prototype;
        const origDisplayFile = proto._displayFile;
        const origHide = proto.hide;

        // 6g) 捕获期单次绑定 #download click，标记点击保存
        if (typeof origDisplayFile === 'function') {
            proto._displayFile = function (file) {
                this._opfsCurrentFile = (file && typeof file.releaseTempFile === 'function') ? file : null;
                this._opfsDownloadClicked = false;

                const $a = this.$el && typeof this.$el.querySelector === 'function'
                    ? this.$el.querySelector('#download')
                    : null;
                if ($a && !this._opfsDownloadListenerBound && typeof $a.addEventListener === 'function') {
                    this._opfsDownloadListenerBound = true;
                    $a.addEventListener('click', () => {
                        this._opfsDownloadClicked = true;
                    }, true);
                }

                const ret = origDisplayFile.call(this, file);

                if (this._opfsCurrentFile && typeof this._autoDownload === 'function' && this._autoDownload()) {
                    this._opfsCurrentFile = null;
                    this._opfsDownloadClicked = false;
                    diag.tempFilesRetainedForSave += 1;
                }
                return ret;
            };
        }

        // 6g) 关闭弹窗分流：保存绝不删盘（留待下次启动清理），忽略即刻删除
        if (typeof origHide === 'function') {
            proto.hide = function () {
                const file = this._opfsCurrentFile;
                const saved = !!this._opfsDownloadClicked;
                this._opfsCurrentFile = null;
                this._opfsDownloadClicked = false;

                if (file && typeof file.releaseTempFile === 'function') {
                    if (saved) {
                        diag.tempFilesRetainedForSave += 1;
                    } else {
                        diag.tempFilesReleasedOnIgnore += 1;
                        try {
                            Promise.resolve(file.releaseTempFile()).catch(() => {});
                        } catch (_) {}
                    }
                }
                return origHide.apply(this, arguments);
            };
        }

        proto.__opfsBridgeDialogPatched = true;
        return true;
    }

    function runStartupCleanup() {
        if (config.skipStartupCleanup) return Promise.resolve(null);
        if (!isEffectiveSecureContext()) return Promise.resolve(null);
        if (!hosts.OpfsStream || typeof hosts.OpfsStream.cleanupOrphanTempFiles !== 'function') {
            return Promise.resolve(null);
        }

        const cleanupOpts = {
            sessionId: getEffectiveSessionId(),
        };
        if (config.storage) cleanupOpts.storage = config.storage;
        if (config.rootDir) cleanupOpts.rootDir = config.rootDir;

        return Promise.resolve()
            .then(() => hosts.OpfsStream.cleanupOrphanTempFiles(cleanupOpts))
            .then((res) => {
                diag.orphanCleanup = {
                    ran: true,
                    scanned: Number(res && res.scanned) || 0,
                    removed: Number(res && res.removed) || 0,
                    skipped: Number(res && res.skipped) || 0,
                    errors: Number(res && res.errors) || 0,
                };
                return diag.orphanCleanup;
            })
            .catch(() => {
                diag.orphanCleanup = {
                    ran: true,
                    scanned: 0,
                    removed: 0,
                    skipped: 0,
                    errors: 1,
                };
                return diag.orphanCleanup;
            });
    }

    function configure(opts) {
        if (opts && typeof opts === 'object') {
            for (let i = 0; i < CONFIG_KEYS.length; i += 1) {
                const key = CONFIG_KEYS[i];
                if (Object.prototype.hasOwnProperty.call(opts, key)) {
                    config[key] = opts[key];
                }
            }
        }
        return Object.assign({}, config);
    }

    function getDiagnostics() {
        return {
            installed: !!installed,
            sessionId: getEffectiveSessionId(),
            thresholdBytes: getEffectiveThresholdBytes(),
            opfsActivations: diag.opfsActivations,
            opfsCompleted: diag.opfsCompleted,
            memoryFallbacks: diag.memoryFallbacks,
            belowThresholdCount: diag.belowThresholdCount,
            lastReceiveMode: diag.lastReceiveMode,
            lastStorageMode: diag.lastStorageMode,
            lastFallbackReason: diag.lastFallbackReason,
            lastTempFileName: diag.lastTempFileName,
            flowCreditSent: diag.flowCreditSent,
            flowCreditReceived: diag.flowCreditReceived,
            creditWaits: diag.creditWaits,
            lastGrantedOffset: diag.lastGrantedOffset,
            lastPersistedOffset: diag.lastPersistedOffset,
            resumeFreezes: diag.resumeFreezes,
            resumeUnfreezes: diag.resumeUnfreezes,
            tempFilesRetainedForSave: diag.tempFilesRetainedForSave,
            tempFilesReleasedOnIgnore: diag.tempFilesReleasedOnIgnore,
            writeErrors: diag.writeErrors,
            lastError: diag.lastError,
            oomGuardBlocked: diag.oomGuardBlocked,
            quotaPauses: diag.quotaPauses,
            crossReloadResumes: diag.crossReloadResumes,
            cachedExportsReleased: diag.cachedExportsReleased,
            orphanCleanup: {
                ran: !!diag.orphanCleanup.ran,
                scanned: diag.orphanCleanup.scanned,
                removed: diag.orphanCleanup.removed,
                skipped: diag.orphanCleanup.skipped,
                errors: diag.orphanCleanup.errors,
            },
        };
    }

    function resetDiagnostics() {
        lastOffsetTransferId = '';
        diag = createInitialCounters();
        return getDiagnostics();
    }

    function install(opts) {
        if (opts && typeof opts === 'object') {
            configure(opts);
        }
        hosts = resolveHostBindings(opts);
        if (!hosts.OpfsStream || !hosts.Peer) {
            return false;
        }

        const peerOk = patchPeerPrototype(hosts.Peer);
        if (hosts.RTCPeer) {
            patchRtcPeerPrototype(hosts.RTCPeer);
        }
        if (hosts.ReceiveDialog) {
            patchReceiveDialogPrototype(hosts.ReceiveDialog);
        }

        installed = !!peerOk;

        const forceCleanup = !!(opts && opts.forceStartupCleanup);
        if (installed && !config.skipStartupCleanup && (!cleanupTriggered || forceCleanup)) {
            if (isEffectiveSecureContext()) {
                cleanupTriggered = true;
                runStartupCleanup();
            }
        }
        return installed;
    }

    const api = {
        install,
        configure,
        getDiagnostics,
        getMetaStore: getSharedMetaStore,
        releaseCachedTempFiles: async function () {
            const streamApi = hosts.OpfsStream || globalScope.OpfsStream;
            if (!streamApi || typeof streamApi.releaseAllRetainedExports !== 'function') {
                return { released: 0, errors: 0, totalBefore: 0 };
            }
            const res = await streamApi.releaseAllRetainedExports({
                storage: config.storage,
                getDirectory: config.getDirectory
            });
            diag.cachedExportsReleased += (res.released || 0);
            return res;
        },
        getStorageQuotaSummary: async function () {
            const st = config.storage || (globalScope.navigator && globalScope.navigator.storage);
            if (!st || typeof st.estimate !== 'function') return null;
            try {
                const est = await st.estimate();
                return {
                    quota: Number(est.quota) || 0,
                    usage: Number(est.usage) || 0,
                    available: Math.max(0, (Number(est.quota) || 0) - (Number(est.usage) || 0))
                };
            } catch (_) {
                return null;
            }
        },
        resetDiagnostics,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.OpfsBridge = api;
        try {
            Object.defineProperty(globalScope, '__opfsBridgeDiag', {
                configurable: true,
                enumerable: true,
                get: () => getDiagnostics(),
            });
        } catch (_) {}

        if (globalScope.__opfsBridgeConfig && typeof globalScope.__opfsBridgeConfig === 'object') {
            configure(globalScope.__opfsBridgeConfig);
        }
    }

    const initialHosts = resolveHostBindings();
    if (initialHosts.OpfsStream && initialHosts.Peer) {
        install();
    }
})(typeof window !== 'undefined' ? window : globalThis);
