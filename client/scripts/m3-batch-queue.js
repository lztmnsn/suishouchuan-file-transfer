/**
 * m3-batch-queue.js —— Milestone 3 批量多文件真正队列化状态机
 *
 * 工程目标：
 *   1. 为每次多选发送分配 batchId，逐项维护 7 态：
 *      queued | active | paused | skipped | completed | failed | cancelled
 *   2. 故障隔离不连坐：单项失败/跳过/暂停绝不清空剩余排队文件，自动推进下一项，
 *      且保留失败项 File 引用支持一键单项重试。
 *   3. 实时汇总批次总文件数、已完成数、总字节与总已传字节，直接喂给极简悬浮胶囊与传输中心。
 */
(function (globalScope) {
    'use strict';

    const ITEM_STATES = Object.freeze({
        QUEUED: 'queued',
        ACTIVE: 'active',
        PAUSED: 'paused',
        SKIPPED: 'skipped',
        COMPLETED: 'completed',
        FAILED: 'failed',
        CANCELLED: 'cancelled'
    });

    function createBatchQueueManager(opts) {
        const cfg = opts || {};
        const onChange = typeof cfg.onChange === 'function' ? cfg.onChange : null;
        let batchSeq = 0;
        let itemSeq = 0;
        // peerId -> { batches: Map<batchId, batch>, itemIndex: Map<itemId, item>, activeItemId: string|null }
        const peerMap = new Map();

        function ensurePeer(peerId) {
            const pid = String(peerId || '');
            let rec = peerMap.get(pid);
            if (!rec) {
                rec = { batches: new Map(), itemIndex: new Map(), activeItemId: null };
                peerMap.set(pid, rec);
            }
            return rec;
        }

        function emit(peerId, reason) {
            if (!onChange) return;
            try {
                onChange(getPeerSnapshot(peerId), reason || 'update');
            } catch (_) { /* ignore listener errors */ }
        }

        function enqueueBatch(peerId, files, meta) {
            const list = Array.isArray(files) ? files : Array.from(files || []);
            if (!list.length) return null;
            const rec = ensurePeer(peerId);
            batchSeq += 1;
            const batchId = (meta && meta.batchId) || ('b3_' + Date.now().toString(36) + '_' + batchSeq);
            const batch = {
                batchId,
                peerId: String(peerId || ''),
                createdAt: Date.now(),
                items: []
            };
            for (let i = 0; i < list.length; i++) {
                const file = list[i];
                if (!file) continue;
                itemSeq += 1;
                const itemId = batchId + '_i' + itemSeq;
                const size = Math.max(0, Number(file.size) || 0);
                const item = {
                    itemId,
                    batchId,
                    peerId: batch.peerId,
                    itemIndex: i,
                    batchTotal: list.length,
                    name: String(file.name || ('file_' + (i + 1))),
                    size,
                    mime: String(file.type || 'application/octet-stream'),
                    sentBytes: 0,
                    persistedOffset: 0,
                    state: ITEM_STATES.QUEUED,
                    reason: '',
                    fileRef: file,
                    fileFingerprint: null,
                    resumeKey: [String(file.name || ''), size, Number(file.lastModified) || 0].join('|'),
                    updatedAt: Date.now()
                };
                batch.items.push(item);
                rec.itemIndex.set(itemId, item);
            }
            if (!batch.items.length) return null;
            rec.batches.set(batchId, batch);
            emit(peerId, 'enqueue');
            return {
                batchId,
                batchTotal: batch.items.length,
                items: batch.items.slice()
            };
        }

        function nextQueuedItem(peerId) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return null;
            for (const batch of rec.batches.values()) {
                for (let i = 0; i < batch.items.length; i++) {
                    const it = batch.items[i];
                    if (it.state === ITEM_STATES.QUEUED && it.fileRef) {
                        return it;
                    }
                }
            }
            return null;
        }

        function getActiveItem(peerId) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec || !rec.activeItemId) return null;
            return rec.itemIndex.get(rec.activeItemId) || null;
        }

        function getItem(peerId, itemId) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return null;
            return rec.itemIndex.get(String(itemId || '')) || null;
        }

        function startNextItem(peerId) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return null;
            if (rec.activeItemId) {
                const cur = rec.itemIndex.get(rec.activeItemId);
                if (cur && cur.state === ITEM_STATES.ACTIVE) return cur;
            }
            const next = nextQueuedItem(peerId);
            if (!next) {
                rec.activeItemId = null;
                return null;
            }
            next.state = ITEM_STATES.ACTIVE;
            next.reason = '';
            next.updatedAt = Date.now();
            rec.activeItemId = next.itemId;
            emit(peerId, 'start');
            return next;
        }

        function updateItemProgress(peerId, itemId, sentBytes, persistedOffset) {
            const it = getItem(peerId, itemId);
            if (!it) return null;
            const sent = Math.max(0, Math.min(it.size, Number(sentBytes) || 0));
            it.sentBytes = sent;
            if (typeof persistedOffset === 'number' && Number.isFinite(persistedOffset)) {
                it.persistedOffset = Math.max(it.persistedOffset, Math.min(it.size, persistedOffset));
            }
            it.updatedAt = Date.now();
            emit(peerId, 'progress');
            return it;
        }

        function setItemFingerprint(peerId, itemId, fingerprint) {
            const it = getItem(peerId, itemId);
            if (!it) return null;
            it.fileFingerprint = fingerprint || null;
            return it;
        }

        function completeItem(peerId, itemId) {
            const rec = peerMap.get(String(peerId || ''));
            const it = getItem(peerId, itemId);
            if (!rec || !it) return null;
            it.state = ITEM_STATES.COMPLETED;
            it.sentBytes = it.size;
            it.persistedOffset = it.size;
            it.reason = '';
            it.updatedAt = Date.now();
            if (rec.activeItemId === it.itemId) rec.activeItemId = null;
            emit(peerId, 'complete');
            return it;
        }

        /**
         * 故障隔离核心：仅将当前项标为 failed，保留 fileRef 供重试，绝对不清空剩余 queued 项！
         */
        function failItem(peerId, itemId, reason) {
            const rec = peerMap.get(String(peerId || ''));
            const it = getItem(peerId, itemId);
            if (!rec || !it) return null;
            it.state = ITEM_STATES.FAILED;
            it.reason = String(reason || '传输失败');
            it.updatedAt = Date.now();
            if (rec.activeItemId === it.itemId) rec.activeItemId = null;
            emit(peerId, 'fail');
            return { failedItem: it, nextQueued: nextQueuedItem(peerId) };
        }

        function pauseItem(peerId, itemId, reason) {
            const rec = peerMap.get(String(peerId || ''));
            const it = getItem(peerId, itemId);
            if (!rec || !it) return null;
            if (it.state !== ITEM_STATES.ACTIVE && it.state !== ITEM_STATES.QUEUED) return null;
            const wasActive = rec.activeItemId === it.itemId;
            it.state = ITEM_STATES.PAUSED;
            it.reason = String(reason || '已暂停');
            it.updatedAt = Date.now();
            if (wasActive) rec.activeItemId = null;
            emit(peerId, 'pause');
            return { item: it, wasActive, nextQueued: nextQueuedItem(peerId) };
        }

        function resumeItem(peerId, itemId) {
            const it = getItem(peerId, itemId);
            if (!it || it.state !== ITEM_STATES.PAUSED || !it.fileRef) return null;
            it.state = ITEM_STATES.QUEUED;
            it.reason = '';
            it.updatedAt = Date.now();
            emit(peerId, 'resume');
            return it;
        }

        function skipItem(peerId, itemId, reason) {
            const rec = peerMap.get(String(peerId || ''));
            const it = getItem(peerId, itemId);
            if (!rec || !it) return null;
            if (it.state === ITEM_STATES.COMPLETED || it.state === ITEM_STATES.SKIPPED) return null;
            const wasActive = rec.activeItemId === it.itemId;
            it.state = ITEM_STATES.SKIPPED;
            it.reason = String(reason || '已跳过');
            it.updatedAt = Date.now();
            if (wasActive) rec.activeItemId = null;
            emit(peerId, 'skip');
            return { item: it, wasActive, nextQueued: nextQueuedItem(peerId) };
        }

        function removeItem(peerId, itemId) {
            const rec = peerMap.get(String(peerId || ''));
            const it = getItem(peerId, itemId);
            if (!rec || !it) return null;
            const wasActive = rec.activeItemId === it.itemId;
            it.state = ITEM_STATES.CANCELLED;
            it.reason = '已移除';
            it.fileRef = null;
            it.updatedAt = Date.now();
            if (wasActive) rec.activeItemId = null;
            emit(peerId, 'remove');
            return { item: it, wasActive, nextQueued: nextQueuedItem(peerId) };
        }

        function retryItem(peerId, itemId) {
            const it = getItem(peerId, itemId);
            if (!it || !it.fileRef) return null;
            if (
                it.state !== ITEM_STATES.FAILED &&
                it.state !== ITEM_STATES.SKIPPED &&
                it.state !== ITEM_STATES.CANCELLED &&
                it.state !== ITEM_STATES.PAUSED
            ) {
                return null;
            }
            it.state = ITEM_STATES.QUEUED;
            it.reason = '';
            it.updatedAt = Date.now();
            emit(peerId, 'retry');
            return it;
        }

        function cancelBatch(peerId, batchId, reason) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return false;
            const batch = rec.batches.get(String(batchId || ''));
            if (!batch) return false;
            for (let i = 0; i < batch.items.length; i++) {
                const it = batch.items[i];
                if (it.state === ITEM_STATES.QUEUED || it.state === ITEM_STATES.ACTIVE || it.state === ITEM_STATES.PAUSED) {
                    it.state = ITEM_STATES.CANCELLED;
                    it.reason = String(reason || '已取消');
                    it.updatedAt = Date.now();
                    if (rec.activeItemId === it.itemId) rec.activeItemId = null;
                }
            }
            emit(peerId, 'cancel-batch');
            return true;
        }

        function clearPeerQueue(peerId, reason) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return;
            for (const batch of rec.batches.values()) {
                for (let i = 0; i < batch.items.length; i++) {
                    const it = batch.items[i];
                    if (it.state === ITEM_STATES.QUEUED || it.state === ITEM_STATES.ACTIVE || it.state === ITEM_STATES.PAUSED) {
                        it.state = ITEM_STATES.CANCELLED;
                        it.reason = String(reason || '队列已清空');
                        it.updatedAt = Date.now();
                    }
                }
            }
            rec.activeItemId = null;
            emit(peerId, 'clear');
        }

        function summarizeBatch(batch) {
            let totalBytes = 0;
            let transferredBytes = 0;
            let completedCount = 0;
            let failedCount = 0;
            let skippedCount = 0;
            let pausedCount = 0;
            let queuedCount = 0;
            let activeCount = 0;
            let cancelledCount = 0;

            const items = batch.items.map((it) => {
                if (it.state !== ITEM_STATES.SKIPPED && it.state !== ITEM_STATES.CANCELLED) {
                    totalBytes += it.size;
                    transferredBytes += (it.state === ITEM_STATES.COMPLETED ? it.size : it.sentBytes);
                }
                if (it.state === ITEM_STATES.COMPLETED) completedCount++;
                else if (it.state === ITEM_STATES.FAILED) failedCount++;
                else if (it.state === ITEM_STATES.SKIPPED) skippedCount++;
                else if (it.state === ITEM_STATES.PAUSED) pausedCount++;
                else if (it.state === ITEM_STATES.QUEUED) queuedCount++;
                else if (it.state === ITEM_STATES.ACTIVE) activeCount++;
                else if (it.state === ITEM_STATES.CANCELLED) cancelledCount++;

                return {
                    itemId: it.itemId,
                    batchId: it.batchId,
                    peerId: it.peerId,
                    itemIndex: it.itemIndex,
                    batchTotal: it.batchTotal,
                    name: it.name,
                    size: it.size,
                    sentBytes: it.sentBytes,
                    persistedOffset: it.persistedOffset,
                    state: it.state,
                    reason: it.reason,
                    canRetry: Boolean(it.fileRef) && (
                        it.state === ITEM_STATES.FAILED ||
                        it.state === ITEM_STATES.SKIPPED ||
                        it.state === ITEM_STATES.PAUSED
                    ),
                    canPause: it.state === ITEM_STATES.ACTIVE || it.state === ITEM_STATES.QUEUED,
                    canResume: it.state === ITEM_STATES.PAUSED && Boolean(it.fileRef),
                    canSkip: it.state === ITEM_STATES.ACTIVE || it.state === ITEM_STATES.QUEUED || it.state === ITEM_STATES.PAUSED
                };
            });

            const totalCount = batch.items.length;
            const progressPct = totalBytes > 0
                ? Math.min(100, Math.round((transferredBytes / totalBytes) * 100))
                : (completedCount === totalCount && totalCount > 0 ? 100 : 0);

            return {
                batchId: batch.batchId,
                peerId: batch.peerId,
                createdAt: batch.createdAt,
                totalCount,
                completedCount,
                failedCount,
                skippedCount,
                pausedCount,
                queuedCount,
                activeCount,
                cancelledCount,
                totalBytes,
                transferredBytes,
                progressPct,
                hasPending: (activeCount + queuedCount + pausedCount) > 0,
                items
            };
        }

        function getBatchSummary(peerId, batchId) {
            const rec = peerMap.get(String(peerId || ''));
            if (!rec) return null;
            const batch = rec.batches.get(String(batchId || ''));
            return batch ? summarizeBatch(batch) : null;
        }

        function getPeerSnapshot(peerId) {
            const pid = String(peerId || '');
            const rec = peerMap.get(pid);
            if (!rec) return { peerId: pid, activeItemId: null, batches: [], pendingCount: 0 };
            const batches = [];
            let pendingCount = 0;
            for (const batch of rec.batches.values()) {
                const sum = summarizeBatch(batch);
                batches.push(sum);
                pendingCount += sum.activeCount + sum.queuedCount + sum.pausedCount;
            }
            return {
                peerId: pid,
                activeItemId: rec.activeItemId,
                pendingCount,
                batches
            };
        }

        return {
            ITEM_STATES,
            enqueueBatch,
            nextQueuedItem,
            getActiveItem,
            getItem,
            startNextItem,
            updateItemProgress,
            setItemFingerprint,
            completeItem,
            failItem,
            pauseItem,
            resumeItem,
            skipItem,
            removeItem,
            retryItem,
            cancelBatch,
            clearPeerQueue,
            getBatchSummary,
            getPeerSnapshot
        };
    }

    const api = {
        ITEM_STATES,
        createBatchQueueManager
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.M3BatchQueue = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
