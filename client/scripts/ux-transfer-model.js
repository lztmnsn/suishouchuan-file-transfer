/*
 * 随手传（Suishouchuan）OPT-3A/3B/4A 传输中心纯状态机与大文件内存安全预算模型
 * 职责：
 *   1. 多文件发送/接收队列状态机（兼容 network.js 串行 _filesQueue、热通道同步 sending 并轨、异常中断清空剩余队列与原生 retryLastFile）；
 *   2. 严格落实大文件内存安全红线（单文件 >16MB 绝不驻留 Blob、总预算 <=48MB / <=12 项 FIFO 驱逐并回调回收）；
 *   3. 安全图片预览判定、SVG 强制 octet-stream 降级与缩略图白名单校验（100% 对齐 ui.js 与 D3 回归基线）；
 *   4. 批量保存安全文件名去重与节流计划、以及安全上下文异步 SHA-256 校验工具（零抛错、超限跳过）。
 */
(function (globalScope) {
    'use strict';

    const DEFAULT_LIMITS = Object.freeze({
        maxRetainedFileBytes: 16 * 1024 * 1024,
        maxRetainedTotalBytes: 48 * 1024 * 1024,
        maxRetainedItems: 12,
        maxHistoryItems: 40,
        maxRetryFileRefs: 20,
        maxHashBytes: 16 * 1024 * 1024,
        batchSaveDelayMs: 220,
    });

    const THUMB_SAFE_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,14000}$/;

    const IMAGE_EXT_MAP = Object.freeze({
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        webp: 'image/webp',
        bmp: 'image/bmp',
        heic: 'image/heic',
        heif: 'image/heif',
        avif: 'image/avif',
    });

    const EXT_CATEGORY_MAP = Object.freeze({
        mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video', m4v: 'video',
        mp3: 'audio', wav: 'audio', flac: 'audio', m4a: 'audio', ogg: 'audio', aac: 'audio',
        pdf: 'doc', doc: 'doc', docx: 'doc', xls: 'doc', xlsx: 'doc', ppt: 'doc', pptx: 'doc', txt: 'doc', md: 'doc', csv: 'doc',
        zip: 'archive', rar: 'archive', '7z': 'archive', tar: 'archive', gz: 'archive', bz2: 'archive',
    });

    function toNonNegativeInt(val, fallback) {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0) return fallback;
        return Math.floor(n);
    }

    function mergeLimits(custom) {
        const src = custom && typeof custom === 'object' ? custom : {};
        const maxRetainedFileBytes = toNonNegativeInt(src.maxRetainedFileBytes, DEFAULT_LIMITS.maxRetainedFileBytes);
        const maxRetainedTotalBytes = Math.max(
            maxRetainedFileBytes,
            toNonNegativeInt(src.maxRetainedTotalBytes, DEFAULT_LIMITS.maxRetainedTotalBytes)
        );
        return {
            maxRetainedFileBytes,
            maxRetainedTotalBytes,
            maxRetainedItems: Math.max(1, toNonNegativeInt(src.maxRetainedItems, DEFAULT_LIMITS.maxRetainedItems)),
            maxHistoryItems: Math.max(4, toNonNegativeInt(src.maxHistoryItems, DEFAULT_LIMITS.maxHistoryItems)),
            maxRetryFileRefs: Math.max(1, toNonNegativeInt(src.maxRetryFileRefs, DEFAULT_LIMITS.maxRetryFileRefs)),
            maxHashBytes: toNonNegativeInt(src.maxHashBytes, DEFAULT_LIMITS.maxHashBytes),
            batchSaveDelayMs: Math.max(0, toNonNegativeInt(src.batchSaveDelayMs, DEFAULT_LIMITS.batchSaveDelayMs)),
        };
    }

    function getExt(name) {
        const m = String(name || '').trim().toLowerCase().match(/\.([a-z0-9]{1,12})$/);
        return m ? m[1] : '';
    }

    function normalizeMimeHead(mime) {
        return String(mime || '').split(';')[0].trim().toLowerCase();
    }

    function isSvgFile(name, mime) {
        const raw = normalizeMimeHead(mime);
        if (raw === 'image/svg+xml') return true;
        return /\.svg$/i.test(String(name || '').trim());
    }

    function sanitizeThumb(thumb) {
        if (typeof thumb !== 'string') return '';
        return THUMB_SAFE_RE.test(thumb) ? thumb : '';
    }

    function classifyFile(name, mime) {
        const ext = getExt(name);
        const raw = normalizeMimeHead(mime);
        if (isSvgFile(name, mime)) {
            return {
                category: 'other',
                isImage: false,
                isSvg: true,
                previewable: false,
                safeMime: 'image/svg+xml',
                downloadMime: 'application/octet-stream',
                ext: ext || 'svg',
            };
        }
        if (raw.startsWith('image/')) {
            return {
                category: 'image',
                isImage: true,
                isSvg: false,
                previewable: true,
                safeMime: raw,
                downloadMime: raw,
                ext,
            };
        }
        if (ext && IMAGE_EXT_MAP[ext]) {
            const inferred = IMAGE_EXT_MAP[ext];
            return {
                category: 'image',
                isImage: true,
                isSvg: false,
                previewable: true,
                safeMime: inferred,
                downloadMime: inferred,
                ext,
            };
        }
        let category = EXT_CATEGORY_MAP[ext] || 'other';
        if (category === 'other') {
            if (raw.startsWith('video/')) category = 'video';
            else if (raw.startsWith('audio/')) category = 'audio';
            else if (raw.startsWith('text/') || raw === 'application/pdf') category = 'doc';
        }
        const safeMime = raw || 'application/octet-stream';
        return {
            category,
            isImage: false,
            isSvg: false,
            previewable: false,
            safeMime,
            downloadMime: safeMime,
            ext,
        };
    }

    function formatBytes(bytes) {
        const n = Number(bytes);
        if (!Number.isFinite(n) || n <= 0) return '0 B';
        if (n < 1024) return Math.round(n) + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
        return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    function formatRate(bps) {
        const n = Number(bps);
        if (!Number.isFinite(n) || n < 1024) return '计算中…';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB/s';
        return (n / (1024 * 1024)).toFixed(2) + ' MB/s';
    }

    function formatEta(etaSec) {
        const s = Math.round(Number(etaSec));
        if (!Number.isFinite(s) || s <= 0 || s > 86400) return '';
        if (s < 60) return '约 ' + s + ' 秒';
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return rem > 0 ? ('约 ' + m + ' 分 ' + rem + ' 秒') : ('约 ' + m + ' 分钟');
    }

    function sanitizeFileName(name) {
        let s = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '');
        s = s.replace(/[\\/]+/g, '_').replace(/^\.+/, '').trim();
        if (!s || s === '.' || s === '..') return 'file';
        return s.slice(0, 180);
    }

    function dedupeFileName(name, usedLowerSet) {
        const clean = sanitizeFileName(name);
        const used = usedLowerSet || new Set();
        const lower = clean.toLowerCase();
        if (!used.has(lower)) {
            used.add(lower);
            return clean;
        }
        const dotIdx = clean.lastIndexOf('.');
        const hasExt = dotIdx > 0 && dotIdx < clean.length - 1;
        const base = hasExt ? clean.slice(0, dotIdx) : clean;
        const ext = hasExt ? clean.slice(dotIdx) : '';
        let seq = 2;
        while (seq < 10000) {
            const candidate = base + ' (' + seq + ')' + ext;
            const candLower = candidate.toLowerCase();
            if (!used.has(candLower)) {
                used.add(candLower);
                return candidate;
            }
            seq += 1;
        }
        const fallback = base + '_' + Date.now() + ext;
        used.add(fallback.toLowerCase());
        return fallback;
    }

    function toHex(buffer) {
        const bytes = new Uint8Array(buffer);
        let hex = '';
        for (let i = 0; i < bytes.length; i += 1) {
            hex += bytes[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    async function computeSha256IfEligible(input, opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const maxBytes = toNonNegativeInt(cfg.maxBytes, DEFAULT_LIMITS.maxHashBytes);
        const secure = typeof cfg.isSecureContext === 'boolean'
            ? cfg.isSecureContext
            : !!(typeof globalScope !== 'undefined' && globalScope.isSecureContext);
        const subtle = cfg.subtle || (
            typeof globalScope !== 'undefined' && globalScope.crypto && globalScope.crypto.subtle
                ? globalScope.crypto.subtle
                : null
        );
        if (!secure || !subtle || typeof subtle.digest !== 'function') {
            return { ok: false, status: 'unsupported_context', sha256: '', shortHash: '' };
        }
        if (!input) {
            return { ok: false, status: 'error', sha256: '', shortHash: '' };
        }
        const byteLen = typeof input.size === 'number'
            ? input.size
            : (typeof input.byteLength === 'number' ? input.byteLength : -1);
        if (byteLen < 0) {
            return { ok: false, status: 'error', sha256: '', shortHash: '' };
        }
        if (byteLen > maxBytes) {
            return { ok: false, status: 'skipped_large', sha256: '', shortHash: '' };
        }
        try {
            let buf;
            if (typeof input.arrayBuffer === 'function') {
                buf = await input.arrayBuffer();
            } else if (input instanceof ArrayBuffer) {
                buf = input;
            } else if (ArrayBuffer.isView(input)) {
                buf = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
            } else {
                return { ok: false, status: 'error', sha256: '', shortHash: '' };
            }
            if (buf.byteLength > maxBytes) {
                return { ok: false, status: 'skipped_large', sha256: '', shortHash: '' };
            }
            const digest = await subtle.digest('SHA-256', buf);
            const sha256 = toHex(digest);
            return {
                ok: true,
                status: 'verified',
                sha256,
                shortHash: sha256.slice(0, 8),
            };
        } catch (_) {
            return { ok: false, status: 'error', sha256: '', shortHash: '' };
        }
    }

    function isCancelReason(reason) {
        const s = String(reason || '');
        return s.indexOf('取消') >= 0 || s.indexOf('离线') >= 0 || s.indexOf('离开房间') >= 0;
    }

    function createTransferStore(options) {
        const opts = options && typeof options === 'object' ? options : {};
        const limits = mergeLimits(opts.limits);
        const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
        const onEvictBlob = typeof opts.onEvictBlob === 'function' ? opts.onEvictBlob : null;

        let seq = 0;
        let batchSeq = 0;
        let items = [];
        const pendingRetryEchoes = [];

        function nextId(prefix) {
            seq += 1;
            return prefix + '_' + seq;
        }

        function releaseBlob(item, reason) {
            if (!item || !item.blobRetained) return false;
            const prevBlob = item.blob;
            item.blob = null;
            item.blobRetained = false;
            item.blobBytes = 0;
            item.retainReason = reason || 'cleared';
            if (onEvictBlob && prevBlob) {
                try { onEvictBlob(item); } catch (_) {}
            }
            return true;
        }

        function enforceBlobBudget(protectedId) {
            const retained = items.filter(it => it.blobRetained);
            let totalBytes = retained.reduce((acc, it) => acc + (it.blobBytes || 0), 0);
            let count = retained.length;
            // FIFO: items 按创建升序，优先驱逐最旧的活跃 Blob，永不驱逐刚收到的受保护项
            for (let i = 0; i < retained.length; i += 1) {
                if (count <= limits.maxRetainedItems && totalBytes <= limits.maxRetainedTotalBytes) break;
                const cand = retained[i];
                if (cand.id === protectedId) continue;
                const reason = count > limits.maxRetainedItems ? 'evicted_count' : 'evicted_budget';
                const freed = cand.blobBytes || 0;
                releaseBlob(cand, reason);
                totalBytes = Math.max(0, totalBytes - freed);
                count -= 1;
            }
        }

        function enforceRetryFileBudget() {
            const failedRetryable = items.filter(it => it.direction === 'send' && it.status === 'failed' && it.fileRef);
            let excess = failedRetryable.length - limits.maxRetryFileRefs;
            for (let i = 0; i < failedRetryable.length && excess > 0; i += 1) {
                failedRetryable[i].fileRef = null;
                failedRetryable[i].retryable = false;
                excess -= 1;
            }
        }

        function enforceHistoryLimit() {
            if (items.length <= limits.maxHistoryItems) return;
            while (items.length > limits.maxHistoryItems) {
                let dropIdx = items.findIndex(it => it.status === 'done' || it.status === 'cancelled');
                if (dropIdx < 0) dropIdx = items.findIndex(it => it.status === 'failed');
                if (dropIdx < 0) dropIdx = 0;
                const removed = items.splice(dropIdx, 1)[0];
                if (removed) {
                    removed.fileRef = null;
                    releaseBlob(removed, 'evicted_history');
                }
            }
        }

        function sameFileList(a, b) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
            for (let i = 0; i < a.length; i += 1) {
                if (a[i] !== b[i]) return false;
            }
            return true;
        }

        function consumeRetryEcho(peerId, filesArr) {
            for (let i = 0; i < pendingRetryEchoes.length; i += 1) {
                const entry = pendingRetryEchoes[i];
                if (entry.peerId === peerId && sameFileList(entry.files, filesArr)) {
                    pendingRetryEchoes.splice(i, 1);
                    return entry.itemIds;
                }
            }
            return null;
        }

        function enqueueSendBatch(payload) {
            if (!payload || !payload.peerId || !payload.files) return [];
            const filesArr = Array.from(payload.files).filter(Boolean);
            if (!filesArr.length) return [];

            const peerId = String(payload.peerId);
            const echoedIds = consumeRetryEcho(peerId, filesArr);
            if (echoedIds) {
                return echoedIds.map(id => items.find(it => it.id === id)).filter(Boolean);
            }

            batchSeq += 1;
            const batchId = 'batch_' + batchSeq;
            const ts = nowFn();
            const created = [];
            for (let i = 0; i < filesArr.length; i += 1) {
                const file = filesArr[i];
                const name = String(file.name || ('文件_' + (i + 1)));
                const size = toNonNegativeInt(file.size, 0);
                const cls = classifyFile(name, file.type);

                // P0-1 防护：若 network.js 在热通道上先于 transfer-hub.js 同步派发了 transfer-state('sending')，
                // 将其孤立 active 项（batchId='single_*' 且 fileRef===null）与本批首文件并轨，防止幽灵 queued 锁死 hasActive。
                if (i === 0) {
                    const orphanActive = findActive(peerId, 'send', '');
                    if (
                        orphanActive
                        && orphanActive.fileRef === null
                        && String(orphanActive.batchId || '').indexOf('single_') === 0
                        && orphanActive.name === name
                        && (orphanActive.size === size || orphanActive.size === 0)
                        && Math.abs(ts - orphanActive.createdAt) <= 2000
                    ) {
                        orphanActive.batchId = batchId;
                        if (payload.peerName && !orphanActive.peerName) {
                            orphanActive.peerName = String(payload.peerName);
                        }
                        if (orphanActive.size === 0 && size > 0) {
                            orphanActive.size = size;
                        }
                        orphanActive.mime = cls.safeMime;
                        orphanActive.downloadMime = cls.downloadMime;
                        orphanActive.category = cls.category;
                        orphanActive.isImage = cls.isImage;
                        orphanActive.isSvg = cls.isSvg;
                        orphanActive.previewable = cls.previewable;
                        orphanActive.fileRef = file;
                        orphanActive.updatedAt = ts;
                        created.push(orphanActive);
                        continue;
                    }
                }

                const item = {
                    id: nextId('tx'),
                    batchId,
                    direction: 'send',
                    peerId,
                    peerName: String(payload.peerName || ''),
                    name,
                    size,
                    mime: cls.safeMime,
                    downloadMime: cls.downloadMime,
                    category: cls.category,
                    isImage: cls.isImage,
                    isSvg: cls.isSvg,
                    previewable: cls.previewable,
                    thumb: '',
                    status: 'queued',
                    progress: 0,
                    sent: 0,
                    bps: 0,
                    etaSec: null,
                    transferId: '',
                    reason: '',
                    retryable: false,
                    fileRef: file,
                    blob: null,
                    blobRetained: false,
                    blobBytes: 0,
                    retainReason: 'none',
                    hashStatus: 'idle',
                    sha256: '',
                    shortHash: '',
                    createdAt: ts,
                    updatedAt: ts,
                    completedAt: null,
                };
                items.push(item);
                created.push(item);
            }
            enforceHistoryLimit();
            return created;
        }

        function findActive(peerId, direction, transferId) {
            if (transferId) {
                const byTid = items.find(it => it.peerId === peerId && it.direction === direction && it.transferId === transferId && it.status === 'active');
                if (byTid) return byTid;
            }
            for (let i = items.length - 1; i >= 0; i -= 1) {
                const it = items[i];
                if (it.peerId === peerId && it.direction === direction && it.status === 'active') {
                    return it;
                }
            }
            return null;
        }

        function onTransferState(detail) {
            if (!detail || !detail.peerId || !detail.state) return null;
            const peerId = String(detail.peerId);
            const peerName = detail.peerName ? String(detail.peerName) : '';
            const ts = nowFn();

            if (detail.state === 'sending') {
                const tid = String(detail.transferId || '');
                // 并发互传时前一个发送可能未发 idle 即切到下一个文件，先结转前项
                const prevActive = findActive(peerId, 'send', '');
                if (prevActive && (!tid || prevActive.transferId !== tid)) {
                    prevActive.status = 'done';
                    prevActive.progress = 1;
                    prevActive.sent = prevActive.size;
                    prevActive.bps = 0;
                    prevActive.etaSec = null;
                    prevActive.fileRef = null;
                    prevActive.retryable = false;
                    prevActive.completedAt = ts;
                    prevActive.updatedAt = ts;
                }

                const targetName = String(detail.name || '');
                const hasSize = detail.size !== undefined && detail.size !== null;
                const targetSize = hasSize ? toNonNegativeInt(detail.size, 0) : null;

                let item = items.find(it =>
                    it.peerId === peerId && it.direction === 'send' && it.status === 'queued'
                    && (!targetName || it.name === targetName)
                    && (targetSize === null || it.size === targetSize)
                );
                if (!item && targetName) {
                    // 兼容原生 #btnRetryTransfer（peer.retryLastFile 不派发 files-selected）
                    for (let i = items.length - 1; i >= 0; i -= 1) {
                        const cand = items[i];
                        if (cand.peerId === peerId && cand.direction === 'send' && cand.status === 'failed'
                            && cand.name === targetName && (targetSize === null || cand.size === targetSize)) {
                            item = cand;
                            break;
                        }
                    }
                }
                if (!item) {
                    const cls = classifyFile(targetName, '');
                    item = {
                        id: nextId('tx'),
                        batchId: 'single_' + seq,
                        direction: 'send',
                        peerId,
                        peerName,
                        name: targetName || '文件',
                        size: targetSize || 0,
                        mime: cls.safeMime,
                        downloadMime: cls.downloadMime,
                        category: cls.category,
                        isImage: cls.isImage,
                        isSvg: cls.isSvg,
                        previewable: cls.previewable,
                        thumb: '',
                        status: 'active',
                        progress: 0,
                        sent: 0,
                        bps: 0,
                        etaSec: null,
                        transferId: tid,
                        reason: '',
                        retryable: false,
                        fileRef: null,
                        blob: null,
                        blobRetained: false,
                        blobBytes: 0,
                        retainReason: 'none',
                        hashStatus: 'idle',
                        sha256: '',
                        shortHash: '',
                        createdAt: ts,
                        updatedAt: ts,
                        completedAt: null,
                    };
                    items.push(item);
                    enforceHistoryLimit();
                }

                if (peerName) item.peerName = peerName;
                item.status = 'active';
                item.progress = 0;
                item.sent = 0;
                item.bps = 0;
                item.etaSec = null;
                item.transferId = tid;
                item.reason = '';
                item.retryable = false;
                item.updatedAt = ts;
                return item;
            }

            if (detail.state === 'receiving') {
                const tid = String(detail.transferId || '');
                // 同一 peer 仅有一个活跃 FileDigester；若上一条接收被断链重试覆盖，先结转为失败防卡死
                const prevRecv = findActive(peerId, 'receive', '');
                if (prevRecv && (!tid || prevRecv.transferId !== tid)) {
                    prevRecv.status = 'failed';
                    prevRecv.reason = '接收被新传输覆盖';
                    prevRecv.bps = 0;
                    prevRecv.etaSec = null;
                    prevRecv.updatedAt = ts;
                }
                const name = String(detail.name || '文件');
                const size = toNonNegativeInt(detail.size, 0);
                const cls = classifyFile(name, detail.mime || '');
                const item = {
                    id: nextId('rx'),
                    batchId: 'recv_' + seq,
                    direction: 'receive',
                    peerId,
                    peerName,
                    name,
                    size,
                    mime: cls.safeMime,
                    downloadMime: cls.downloadMime,
                    category: cls.category,
                    isImage: cls.isImage,
                    isSvg: cls.isSvg,
                    previewable: cls.previewable,
                    thumb: '',
                    status: 'active',
                    progress: 0,
                    sent: 0,
                    bps: 0,
                    etaSec: null,
                    transferId: tid,
                    reason: '',
                    retryable: false,
                    fileRef: null,
                    blob: null,
                    blobRetained: false,
                    blobBytes: 0,
                    retainReason: 'none',
                    hashStatus: 'idle',
                    sha256: '',
                    shortHash: '',
                    createdAt: ts,
                    updatedAt: ts,
                    completedAt: null,
                };
                items.push(item);
                enforceHistoryLimit();
                return item;
            }

            if (detail.state === 'idle') {
                const reason = String(detail.reason || '');
                const hasReason = !!reason;
                const retryableFlag = detail.retryable === true;
                const hardCancel = detail.retryable === false || isCancelReason(reason);

                if (!hasReason && !retryableFlag && detail.retryable !== false) {
                    // 正常完成：结转 active 发送项，保留后续 queued 项等待 network.js 下一轮 dequeue
                    const activeSend = findActive(peerId, 'send', '');
                    if (activeSend) {
                        activeSend.status = 'done';
                        activeSend.progress = 1;
                        activeSend.sent = activeSend.size;
                        activeSend.bps = 0;
                        activeSend.etaSec = null;
                        activeSend.fileRef = null;
                        activeSend.retryable = false;
                        activeSend.completedAt = ts;
                        activeSend.updatedAt = ts;
                    }
                    return activeSend;
                }

                // 异常中断、取消或对端离房/离线
                let assignedPrimarySendReason = false;
                items.forEach(it => {
                    if (it.peerId !== peerId) return;
                    if (it.direction === 'send') {
                        if (it.status === 'active' || it.status === 'queued') {
                            const wasQueued = it.status === 'queued';
                            if (hardCancel || !retryableFlag) {
                                it.status = 'cancelled';
                                it.reason = reason || '传输已取消';
                                it.retryable = false;
                                it.fileRef = null;
                            } else {
                                it.status = 'failed';
                                if (!wasQueued || !assignedPrimarySendReason) {
                                    it.reason = reason || '传输已中断';
                                    assignedPrimarySendReason = true;
                                } else {
                                    it.reason = '前置文件中断，待重试';
                                }
                                it.retryable = !!it.fileRef;
                            }
                            it.bps = 0;
                            it.etaSec = null;
                            it.updatedAt = ts;
                        } else if (hardCancel && it.status === 'failed') {
                            // 对端离线/离房（S-04）：清除旧失败项的重试按钮
                            it.retryable = false;
                            it.fileRef = null;
                            it.updatedAt = ts;
                        }
                    } else if (it.direction === 'receive' && it.status === 'active') {
                        it.status = hardCancel ? 'cancelled' : 'failed';
                        it.reason = reason || '接收已中断';
                        it.bps = 0;
                        it.etaSec = null;
                        it.updatedAt = ts;
                    }
                });
                enforceRetryFileBudget();
                return null;
            }
            return null;
        }

        function onTransferReset(detail) {
            if (!detail || !detail.peerId) return;
            // 幂等兜底：若仅收到 transfer-reset 而未先收到 transfer-state(idle)
            onTransferState({
                peerId: detail.peerId,
                state: 'idle',
                reason: detail.reason || '传输已复位',
                retryable: detail.retryable,
            });
        }

        function onTransferProgress(detail) {
            if (!detail || !detail.peerId) return null;
            const peerId = String(detail.peerId);
            const dir = detail.receiving ? 'receive' : 'send';
            const item = findActive(peerId, dir, String(detail.transferId || ''));
            if (!item) return null;
            const total = toNonNegativeInt(detail.total, item.size);
            const sent = Math.min(total || toNonNegativeInt(detail.sent, 0), toNonNegativeInt(detail.sent, 0));
            item.size = total || item.size;
            item.sent = sent;
            item.progress = total > 0 ? Math.max(0, Math.min(1, sent / total)) : 1;
            item.bps = toNonNegativeInt(detail.bps, 0);
            item.etaSec = detail.etaSec !== undefined ? detail.etaSec : null;
            item.updatedAt = nowFn();
            return item;
        }

        function onFileReceived(detail) {
            if (!detail) return null;
            const ts = nowFn();
            const name = String(detail.name || '未命名文件');
            const blob = detail.blob || null;
            const blobSize = blob && typeof blob.size === 'number' ? toNonNegativeInt(blob.size, 0) : 0;
            const declaredSize = toNonNegativeInt(detail.size, blobSize);
            const effectiveSize = Math.max(declaredSize, blobSize);
            const cls = classifyFile(name, detail.mime || (blob && blob.type) || '');
            const thumb = cls.isSvg ? '' : sanitizeThumb(detail.thumb);

            let item = null;
            for (let i = items.length - 1; i >= 0; i -= 1) {
                const cand = items[i];
                if (cand.direction === 'receive' && cand.status === 'active'
                    && cand.name === name && (cand.size === declaredSize || cand.size === effectiveSize)) {
                    item = cand;
                    break;
                }
            }
            if (!item) {
                item = {
                    id: nextId('rx'),
                    batchId: 'recv_' + seq,
                    direction: 'receive',
                    peerId: String(detail.peerId || ''),
                    peerName: String(detail.peerName || ''),
                    name,
                    size: effectiveSize,
                    mime: cls.safeMime,
                    downloadMime: cls.downloadMime,
                    category: cls.category,
                    isImage: cls.isImage,
                    isSvg: cls.isSvg,
                    previewable: cls.previewable,
                    thumb,
                    status: 'done',
                    progress: 1,
                    sent: effectiveSize,
                    bps: 0,
                    etaSec: null,
                    transferId: '',
                    reason: '',
                    retryable: false,
                    fileRef: null,
                    blob: null,
                    blobRetained: false,
                    blobBytes: 0,
                    retainReason: 'no_blob',
                    hashStatus: 'idle',
                    sha256: '',
                    shortHash: '',
                    createdAt: ts,
                    updatedAt: ts,
                    completedAt: ts,
                };
                items.push(item);
            } else {
                item.size = effectiveSize;
                item.mime = cls.safeMime;
                item.downloadMime = cls.downloadMime;
                item.category = cls.category;
                item.isImage = cls.isImage;
                item.isSvg = cls.isSvg;
                item.previewable = cls.previewable;
                item.thumb = thumb;
                item.status = 'done';
                item.progress = 1;
                item.sent = effectiveSize;
                item.bps = 0;
                item.etaSec = null;
                item.reason = '';
                item.completedAt = ts;
                item.updatedAt = ts;
            }

            if (!blob) {
                item.blob = null;
                item.blobRetained = false;
                item.blobBytes = 0;
                item.retainReason = 'no_blob';
            } else if (effectiveSize > limits.maxRetainedFileBytes) {
                // 严守大文件内存安全红线：>16MB 绝不驻留 Blob（保障 20/50/100MB P1 零内存叠加）
                item.blob = null;
                item.blobRetained = false;
                item.blobBytes = 0;
                item.retainReason = 'over_size_limit';
            } else {
                item.blob = blob;
                item.blobRetained = true;
                item.blobBytes = effectiveSize;
                item.retainReason = 'retained';
                enforceBlobBudget(item.id);
            }

            enforceHistoryLimit();
            return item;
        }

        function onPeerLeft(peerId) {
            if (!peerId) return;
            const pid = String(peerId);
            for (let i = pendingRetryEchoes.length - 1; i >= 0; i -= 1) {
                if (pendingRetryEchoes[i].peerId === pid) {
                    pendingRetryEchoes.splice(i, 1);
                }
            }
            onTransferState({
                peerId: pid,
                state: 'idle',
                reason: '对方已离线',
                retryable: false,
            });
        }

        function updatePeerName(peerId, peerName) {
            if (!peerId || !peerName) return;
            const pid = String(peerId);
            const name = String(peerName);
            items.forEach(it => {
                if (it.peerId === pid) it.peerName = name;
            });
        }

        function takeRetryFiles(filter) {
            let candidates = [];
            if (typeof filter === 'string') {
                const byId = items.find(it => it.id === filter);
                if (byId) {
                    candidates = [byId];
                } else {
                    candidates = items.filter(it => it.peerId === filter && it.direction === 'send' && it.status === 'failed' && it.retryable && it.fileRef);
                }
            } else if (Array.isArray(filter)) {
                const idSet = new Set(filter);
                candidates = items.filter(it => idSet.has(it.id));
            } else {
                candidates = items.filter(it => it.direction === 'send' && it.status === 'failed' && it.retryable && it.fileRef);
            }

            candidates = candidates.filter(it => it.direction === 'send' && it.status === 'failed' && it.retryable && it.fileRef && it.peerId);
            if (!candidates.length) return [];

            const byPeer = new Map();
            const ts = nowFn();
            candidates.forEach(it => {
                it.status = 'queued';
                it.progress = 0;
                it.sent = 0;
                it.bps = 0;
                it.etaSec = null;
                it.reason = '';
                it.retryable = false;
                it.updatedAt = ts;
                if (!byPeer.has(it.peerId)) byPeer.set(it.peerId, { peerId: it.peerId, itemIds: [], files: [] });
                const group = byPeer.get(it.peerId);
                group.itemIds.push(it.id);
                group.files.push(it.fileRef);
            });

            const plans = Array.from(byPeer.values());
            plans.forEach(plan => {
                pendingRetryEchoes.push({ peerId: plan.peerId, itemIds: plan.itemIds.slice(), files: plan.files.slice() });
            });
            return plans;
        }

        function buildBatchSavePlan(itemIds) {
            let pool = items.filter(it => it.direction === 'receive' && it.status === 'done');
            if (Array.isArray(itemIds) && itemIds.length > 0) {
                const idSet = new Set(itemIds);
                pool = pool.filter(it => idSet.has(it.id));
            }
            const used = new Set();
            const entries = [];
            let skippedLargeCount = 0;
            let skippedEvictedCount = 0;

            pool.forEach(it => {
                if (it.blobRetained && it.blob) {
                    entries.push({
                        itemId: it.id,
                        fileName: dedupeFileName(it.name, used),
                        originalName: it.name,
                        size: it.size,
                        downloadMime: it.downloadMime,
                        isSvg: it.isSvg,
                        blob: it.blob,
                        delayMs: entries.length * limits.batchSaveDelayMs,
                    });
                } else if (it.retainReason === 'over_size_limit') {
                    skippedLargeCount += 1;
                } else {
                    skippedEvictedCount += 1;
                }
            });

            const noticeParts = [];
            if (skippedLargeCount > 0) {
                noticeParts.push(skippedLargeCount + ' 个超过 ' + formatBytes(limits.maxRetainedFileBytes) + ' 的大文件未驻留内存，请通过原接收弹窗保存');
            }
            if (skippedEvictedCount > 0) {
                noticeParts.push(skippedEvictedCount + ' 个较早文件已按内存上限自动释放');
            }

            return {
                entries,
                savableCount: entries.length,
                skippedLargeCount,
                skippedEvictedCount,
                notice: noticeParts.join('；'),
            };
        }

        function setItemHashResult(itemId, result) {
            const item = items.find(it => it.id === itemId);
            if (!item || !result) return null;
            item.hashStatus = String(result.status || 'idle');
            item.sha256 = String(result.sha256 || '');
            item.shortHash = String(result.shortHash || '');
            item.updatedAt = nowFn();
            return item;
        }

        function getItem(itemId) {
            return items.find(it => it.id === itemId) || null;
        }

        function evictBlobById(itemId) {
            const item = getItem(itemId);
            return releaseBlob(item, 'cleared');
        }

        function removeItem(itemId) {
            const idx = items.findIndex(it => it.id === itemId);
            if (idx < 0) return false;
            const item = items[idx];
            if (item.status === 'active') return false;
            items.splice(idx, 1);
            item.fileRef = null;
            releaseBlob(item, 'cleared');
            return true;
        }

        function clearFinished() {
            let removed = 0;
            const kept = [];
            for (let i = 0; i < items.length; i += 1) {
                const it = items[i];
                if (it.status === 'active' || it.status === 'queued') {
                    kept.push(it);
                } else {
                    it.fileRef = null;
                    releaseBlob(it, 'cleared');
                    removed += 1;
                }
            }
            items = kept;
            return removed;
        }

        function clearAll() {
            const count = items.length;
            items.forEach(it => {
                it.fileRef = null;
                releaseBlob(it, 'cleared');
            });
            items = [];
            pendingRetryEchoes.length = 0;
            return count;
        }

        function getSnapshot() {
            let active = 0;
            let queued = 0;
            let done = 0;
            let failed = 0;
            let cancelled = 0;
            let retryableSend = 0;
            let savableReceived = 0;
            let previewableImages = 0;
            let retainedBlobCount = 0;
            let retainedBlobBytes = 0;

            const projected = [];
            for (let i = items.length - 1; i >= 0; i -= 1) {
                const it = items[i];
                if (it.status === 'active') active += 1;
                else if (it.status === 'queued') queued += 1;
                else if (it.status === 'done') done += 1;
                else if (it.status === 'failed') failed += 1;
                else if (it.status === 'cancelled') cancelled += 1;

                const canRetry = it.direction === 'send' && it.status === 'failed' && !!it.retryable && !!it.fileRef;
                const canSave = it.direction === 'receive' && it.status === 'done' && !!it.blobRetained && !!it.blob;
                const canPreview = it.direction === 'receive' && it.status === 'done' && it.previewable && !it.isSvg && (!!it.blob || !!it.thumb);

                if (canRetry) retryableSend += 1;
                if (canSave) savableReceived += 1;
                if (canPreview) previewableImages += 1;
                if (it.blobRetained) {
                    retainedBlobCount += 1;
                    retainedBlobBytes += it.blobBytes || 0;
                }

                projected.push({
                    id: it.id,
                    batchId: it.batchId,
                    direction: it.direction,
                    peerId: it.peerId,
                    peerName: it.peerName,
                    name: it.name,
                    size: it.size,
                    sizeText: formatBytes(it.size),
                    mime: it.mime,
                    downloadMime: it.downloadMime,
                    category: it.category,
                    isImage: it.isImage,
                    isSvg: it.isSvg,
                    previewable: it.previewable,
                    thumb: it.thumb,
                    status: it.status,
                    progress: it.progress,
                    percent: Math.round(it.progress * 100),
                    sent: it.sent,
                    bps: it.bps,
                    rateText: it.status === 'active' ? formatRate(it.bps) : '',
                    etaSec: it.etaSec,
                    etaText: it.status === 'active' ? formatEta(it.etaSec) : '',
                    reason: it.reason,
                    canRetry,
                    canSave,
                    canPreview,
                    blobRetained: it.blobRetained,
                    retainReason: it.retainReason,
                    hashStatus: it.hashStatus,
                    sha256: it.sha256,
                    shortHash: it.shortHash,
                    createdAt: it.createdAt,
                    updatedAt: it.updatedAt,
                    completedAt: it.completedAt,
                });
            }

            const hasActive = active > 0 || queued > 0;
            const badgeCount = hasActive ? (active + queued) : (retryableSend > 0 ? retryableSend : savableReceived);

            return {
                items: projected,
                counts: {
                    total: items.length,
                    active,
                    queued,
                    done,
                    failed,
                    cancelled,
                    retryableSend,
                    savableReceived,
                    previewableImages,
                    retainedBlobCount,
                    retainedBlobBytes,
                },
                budget: {
                    maxRetainedFileBytes: limits.maxRetainedFileBytes,
                    maxRetainedTotalBytes: limits.maxRetainedTotalBytes,
                    maxRetainedItems: limits.maxRetainedItems,
                    maxHistoryItems: limits.maxHistoryItems,
                    usedBytes: retainedBlobBytes,
                    usedCount: retainedBlobCount,
                },
                hasActive,
                badgeCount,
            };
        }

        return {
            limits,
            enqueueSendBatch,
            onTransferState,
            onTransferReset,
            onTransferProgress,
            onFileReceived,
            onPeerLeft,
            updatePeerName,
            takeRetryFiles,
            buildBatchSavePlan,
            setItemHashResult,
            getItem,
            evictBlobById,
            removeItem,
            clearFinished,
            clearAll,
            getSnapshot,
        };
    }

    const api = {
        DEFAULT_LIMITS,
        THUMB_SAFE_RE,
        isSvgFile,
        sanitizeThumb,
        classifyFile,
        formatBytes,
        formatRate,
        formatEta,
        sanitizeFileName,
        dedupeFileName,
        computeSha256IfEligible,
        createTransferStore,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.UxTransferModel = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
