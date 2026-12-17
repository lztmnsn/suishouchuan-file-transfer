/*
 * 随手传（Suishouchuan）V3.0 传输进度胶囊、静默通知与隐藏诊断暗门适配层
 * - 废除旧版顶栏劫持与「更多」五项菜单、「发送测试通知」
 * - 保留 MultiTransferTracker、V2NotificationCenter、#v2TransferDock（z-index: 9）
 * - 关于弹窗单击版本号触发；开发者隐藏诊断面板仅限 ?debug=1 或 1s 内连点 3 次版本号触发
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory(root);
    } else {
        const api = factory(root);
        root.MultiTransferTracker = api.MultiTransferTracker;
        root.V2NotificationCenter = api.V2NotificationCenter;
        root.mountV2Ui = api.mountV2Ui;
        root.v2TransferTracker = new api.MultiTransferTracker();
        root.v2NotificationCenter = new api.V2NotificationCenter(root);
        if (typeof document !== 'undefined') {
            if (document.readyState === 'loading') {
                document.addEventListener('DOMContentLoaded', function () { api.mountV2Ui(root); });
            } else {
                api.mountV2Ui(root);
            }
        }
    }
})(typeof window !== 'undefined' ? window : globalThis, function (globalRoot) {
    'use strict';

    function getEvents(w) {
        if (typeof Events !== 'undefined' && Events) return Events;
        return (w && w.Events) ? w.Events : null;
    }

    function formatSize(bytes) {
        const n = Number(bytes) || 0;
        if (n < 1024) return n + ' B';
        if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
        if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
        return (n / 1073741824).toFixed(2) + ' GB';
    }

    function formatSpeed(bps) {
        const n = Number(bps) || 0;
        if (n <= 0) return '';
        if (n < 1048576) return (n / 1024).toFixed(0) + ' KB/s';
        return (n / 1048576).toFixed(1) + ' MB/s';
    }

    class MultiTransferTracker {
        constructor() {
            this._tasks = new Map();
            this._listeners = new Set();
        }

        onChange(fn) {
            if (typeof fn === 'function') this._listeners.add(fn);
            return () => this._listeners.delete(fn);
        }

        _emit() {
            const list = this.listTasks();
            this._listeners.forEach((fn) => {
                try { fn(list); } catch (e) { /* ignore */ }
            });
        }

        _resolveKey(detail) {
            if (detail && detail.transferId) return String(detail.transferId);
            const dir = detail && (detail.receiving || detail.state === 'receiving') ? 'rx' : 'tx';
            return String((detail && detail.peerId) || 'unknown') + ':' + dir;
        }

        upsertState(detail) {
            if (!detail || !detail.peerId) return null;
            const key = this._resolveKey(detail);
            if (detail.state === 'idle') {
                this.resetPeer(detail.peerId, detail.reason || '', !!detail.retryable, detail.transferId);
                return null;
            }
            const prev = this._tasks.get(key) || {};
            const now = Date.now();
            const total = Number(detail.size) || prev.total || 0;
            const task = Object.assign({
                key: key,
                peerId: detail.peerId,
                transferId: detail.transferId || key,
                direction: detail.state === 'receiving' ? 'receiving' : 'sending',
                name: detail.name || prev.name || '文件',
                size: total,
                total: total,
                sent: 0,
                bps: 0,
                etaSec: 0,
                progress: 0,
                state: 'active',
                status: 'active',
                reason: '',
                retryable: false,
                updatedAt: now,
                batchId: detail.batchId || prev.batchId || null,
                itemIndex: typeof detail.itemIndex === 'number' ? detail.itemIndex : (prev.itemIndex || 0),
                batchTotal: typeof detail.batchTotal === 'number' ? detail.batchTotal : (prev.batchTotal || 1),
                itemState: 'active',
                resumeMeta: {
                    resumeKey: detail.resumeKey || (prev.resumeMeta && prev.resumeMeta.resumeKey) || null,
                    fileFingerprint: detail.fileFingerprint || (prev.resumeMeta && prev.resumeMeta.fileFingerprint) || null,
                    persistedOffset: (prev.resumeMeta && prev.resumeMeta.persistedOffset) || 0,
                    opfsTempName: (prev.resumeMeta && prev.resumeMeta.opfsTempName) || null
                }
            }, detail.resumeMeta ? { resumeMeta: Object.assign({ resumeKey: null, fileFingerprint: null, persistedOffset: 0, opfsTempName: null }, detail.resumeMeta) } : {});
            this._tasks.set(key, task);
            this._emit();
            return task;
        }

        updateProgress(detail) {
            if (!detail || !detail.peerId) return null;
            const key = this._resolveKey(detail);
            let task = this._tasks.get(key);
            if (!task) {
                this._tasks.forEach((t) => {
                    if (!task && t.peerId === detail.peerId && t.state === 'active') task = t;
                });
            }
            if (!task) {
                task = this.upsertState({
                    peerId: detail.peerId,
                    transferId: detail.transferId,
                    state: detail.receiving ? 'receiving' : 'sending',
                    name: detail.name || '文件',
                    size: detail.total || 0
                });
            }
            const total = Number(detail.total) || task.total || 0;
            const sent = Number(detail.sent) || 0;
            task.sent = sent;
            task.total = total;
            task.bps = Number(detail.bps) || 0;
            task.etaSec = Number(detail.etaSec) || 0;
            task.progress = total > 0 ? Math.min(1, Math.max(0, sent / total)) : 0;
            task.resumeMeta.persistedOffset = sent;
            task.updatedAt = Date.now();
            this._emit();
            return task;
        }

        resetPeer(peerId, reason, retryable, transferId) {
            let changed = false;
            const now = Date.now();
            for (const [k, t] of this._tasks.entries()) {
                if (t.peerId !== peerId) continue;
                if (transferId && t.transferId !== transferId) continue;
                if (retryable && reason) {
                    t.state = 'failed';
                    t.status = 'failed';
                    t.reason = reason;
                    t.retryable = true;
                    t.itemState = 'failed';
                    t.updatedAt = now;
                } else {
                    this._tasks.delete(k);
                }
                changed = true;
            }
            if (changed) this._emit();
        }

        dismissTask(key) {
            if (this._tasks.delete(key)) this._emit();
        }

        getActiveCount() {
            let n = 0;
            for (const t of this._tasks.values()) {
                if (t.state === 'active') n++;
            }
            return n;
        }

        listTasks() {
            return Array.from(this._tasks.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
    }

    class V2NotificationCenter {
        constructor(win) {
            this._win = win || globalRoot || (typeof window !== 'undefined' ? window : {});
            this._origTitle = (this._win.document && this._win.document.title) || '随手传';
            this._blinkTimer = null;
            if (this._win.document) {
                this._win.document.addEventListener('visibilitychange', () => {
                    if (this._win.document.visibilityState === 'visible') {
                        this._stopBlink();
                        this._closeSwNotifications();
                    }
                });
            }
        }

        isIOS() {
            const ua = (this._win.navigator && this._win.navigator.userAgent) || '';
            return /iPhone|iPad|iPod/i.test(ua);
        }

        isAndroid() {
            const ua = (this._win.navigator && this._win.navigator.userAgent) || '';
            return /Android/i.test(ua);
        }

        isStandalone() {
            try {
                return (this._win.matchMedia && this._win.matchMedia('(display-mode: standalone)').matches)
                    || (this._win.navigator && this._win.navigator.standalone === true);
            } catch (e) {
                return false;
            }
        }

        getPermissionState() {
            if (this.isIOS() && !this.isStandalone()) return 'ios_browser';
            if (!this._win || !('Notification' in this._win)) return 'unsupported';
            return this._win.Notification.permission || 'default';
        }

        requestPermission() {
            const state = this.getPermissionState();
            if (state === 'granted') return Promise.resolve('granted');
            if (state === 'unsupported' || state === 'ios_browser' || state === 'denied') {
                return Promise.resolve(state);
            }
            try {
                return Promise.resolve(this._win.Notification.requestPermission());
            } catch (e) {
                return Promise.resolve('denied');
            }
        }

        notify(title, body) {
            const doc = this._win.document;
            const ev = getEvents(this._win);
            if (ev && title) {
                ev.fire('notify-user', body ? (title + '：' + body) : title);
            }
            try {
                const audio = doc && doc.getElementById('blop');
                if (audio && typeof audio.play === 'function') {
                    const p = audio.play();
                    if (p && typeof p.catch === 'function') p.catch(() => {});
                }
            } catch (e) { /* ignore */ }

            if (doc && doc.visibilityState !== 'visible') {
                this._startBlink(title || '收到新文件');
                this._showSystemNotification(title || '随手传', body || '');
            }
        }

        _startBlink(msg) {
            if (this._blinkTimer) return;
            let on = false;
            this._blinkTimer = setInterval(() => {
                on = !on;
                this._win.document.title = on ? ('[新消息] ' + msg) : this._origTitle;
            }, 900);
        }

        _stopBlink() {
            if (this._blinkTimer) {
                clearInterval(this._blinkTimer);
                this._blinkTimer = null;
                this._win.document.title = this._origTitle;
            }
        }

        _showSystemNotification(title, body) {
            if (this.getPermissionState() !== 'granted') return;
            const opts = { body: body, icon: 'images/favicon-96x96.png', tag: 'suishouchuan-rx' };
            const sw = this._win.serviceWorker;
            if (sw && typeof sw.showNotification === 'function') {
                sw.showNotification(title, opts).catch(() => {});
                return;
            }
            if (!this.isAndroid()) {
                try { new this._win.Notification(title, opts); } catch (e) { /* ignore */ }
            }
        }

        _closeSwNotifications() {
            const sw = this._win.serviceWorker;
            if (sw && typeof sw.getNotifications === 'function') {
                sw.getNotifications().then((list) => {
                    list.forEach((n) => { try { n.close(); } catch (e) { /* ignore */ } });
                }).catch(() => {});
            }
        }
    }

    function mountV2Ui(win) {
        const w = win || (typeof window !== 'undefined' ? window : globalRoot);
        const doc = w && w.document;
        if (!doc || (doc.body && doc.body.dataset.v2Mounted === '1')) return;
        if (doc.body) doc.body.dataset.v2Mounted = '1';

        const tracker = w.v2TransferTracker || new MultiTransferTracker();
        const notifyCenter = w.v2NotificationCenter || new V2NotificationCenter(w);
        w.v2TransferTracker = tracker;
        w.v2NotificationCenter = notifyCenter;

        // 1. 挂载轻量悬浮进度胶囊 #v2TransferDock（z-index: 9，严格低于弹窗）
        let dock = doc.getElementById('v2TransferDock');
        if (!dock) {
            dock = doc.createElement('section');
            dock.id = 'v2TransferDock';
            dock.setAttribute('aria-label', '传输进度');
            dock.hidden = true;
            dock.innerHTML =
                '<div class="v2-dock-head" id="v2DockHeader">' +
                '  <span id="v2DockTitle">正在传输</span>' +
                '  <button type="button" id="v2DockToggle" class="v2-dock-toggle">收起</button>' +
                '</div>' +
                '<div class="v2-dock-list" id="v2DockList"></div>';
            doc.body.appendChild(dock);
        }

        let collapsed = false;
        const batchesByPeer = new Map();
        const $dockTitle = doc.getElementById('v2DockTitle');
        const $dockToggle = doc.getElementById('v2DockToggle');
        const $dockList = doc.getElementById('v2DockList');

        if ($dockToggle) {
            $dockToggle.addEventListener('click', () => {
                collapsed = !collapsed;
                if ($dockList) $dockList.hidden = collapsed;
                $dockToggle.textContent = collapsed ? '展开' : '收起';
            });
        }

        function getPeerLabel(peerId) {
            const el = doc.getElementById(peerId);
            const nameEl = el && el.querySelector('.name');
            return (nameEl && nameEl.textContent.trim()) || '设备';
        }

        function renderDock() {
            const tasks = tracker.listTasks();
            const activeBatches = [];
            batchesByPeer.forEach((snap) => {
                if (snap && Array.isArray(snap.batches)) {
                    snap.batches.forEach((b) => {
                        if (b && b.totalCount > 1 && (b.hasPending || b.failedCount > 0)) {
                            activeBatches.push({ peerId: snap.peerId || b.peerId, batch: b });
                        }
                    });
                }
            });

            if (!tasks.length && !activeBatches.length) {
                dock.hidden = true;
                return;
            }
            dock.hidden = false;
            const totalActive = tasks.filter((t) => t.state === 'active').length;
            if ($dockTitle) {
                $dockTitle.textContent = totalActive > 1
                    ? ('正在传输 · ' + totalActive + ' 个任务')
                    : (activeBatches.length ? '批量传输' : '正在传输');
            }
            if (!$dockList) return;
            $dockList.innerHTML = '';

            // 渲染批量队列卡
            const renderedBatchPeers = new Set();
            activeBatches.forEach(({ peerId, batch }) => {
                const items = batch.items || [];
                if (items.length <= 1) return;
                renderedBatchPeers.add(peerId);
                const done = typeof batch.completedCount === 'number'
                    ? batch.completedCount
                    : items.filter((i) => i.state === 'completed').length;
                const pct = typeof batch.progressPct === 'number'
                    ? batch.progressPct
                    : (batch.totalBytes > 0 ? Math.min(100, Math.round((batch.transferredBytes || 0) * 100 / batch.totalBytes)) : 0);
                const card = doc.createElement('div');
                card.className = 'v2-batch-card';
                card.innerHTML =
                    '<div class="v2-task-top"><span class="v2-task-name"></span><span>' + pct + '%</span></div>' +
                    '<div class="v2-task-bar"><span style="width:' + pct + '%"></span></div>' +
                    '<div class="v2-batch-items"></div>';
                card.querySelector('.v2-task-name').textContent = getPeerLabel(peerId) + ' · ' + done + '/' + items.length;
                const listBox = card.querySelector('.v2-batch-items');
                items.slice(0, 6).forEach((it) => {
                    const itemId = it.itemId || it.id;
                    const row = doc.createElement('div');
                    row.className = 'v2-batch-item';
                    const stateMap = { queued: '排队中', active: '传输中', paused: '已暂停', skipped: '已跳过', completed: '已完成', failed: '失败', cancelled: '已取消' };
                    const left = doc.createElement('span');
                    left.className = 'v2-task-name';
                    left.textContent = it.name + ' · ' + (stateMap[it.state] || it.state);
                    const acts = doc.createElement('div');
                    acts.className = 'v2-batch-item-actions';
                    if (it.state === 'active' || it.state === 'queued') {
                        const bSkip = doc.createElement('button');
                        bSkip.type = 'button';
                        bSkip.className = 'v2-mini-btn';
                        bSkip.textContent = '跳过';
                        bSkip.onclick = () => {
                            const ev = getEvents(w);
                            if (ev) ev.fire('batch-item-action', { peerId: peerId, batchId: batch.batchId, itemId: itemId, action: 'skip' });
                        };
                        acts.appendChild(bSkip);
                    } else if (it.state === 'failed' || it.state === 'paused') {
                        const bRetry = doc.createElement('button');
                        bRetry.type = 'button';
                        bRetry.className = 'v2-mini-btn v2-mini-btn-accent';
                        bRetry.textContent = it.state === 'paused' ? '继续' : '重试';
                        bRetry.onclick = () => {
                            const ev = getEvents(w);
                            if (ev) ev.fire('batch-item-action', { peerId: peerId, batchId: batch.batchId, itemId: itemId, action: it.state === 'paused' ? 'resume' : 'retry' });
                        };
                        acts.appendChild(bRetry);
                    }
                    row.appendChild(left);
                    row.appendChild(acts);
                    listBox.appendChild(row);
                });
                $dockList.appendChild(card);
            });

            // 渲染单任务卡
            tasks.forEach((t) => {
                if (renderedBatchPeers.has(t.peerId)) return;
                const pct = t.total > 0 ? Math.min(100, Math.round(t.sent * 100 / t.total)) : 0;
                const card = doc.createElement('div');
                card.className = 'v2-task-card';
                const spd = formatSpeed(t.bps);
                const dirLabel = t.direction === 'receiving' ? '接收' : '发送';
                const metaText = t.state === 'failed'
                    ? (t.reason || '传输中断')
                    : (dirLabel + ' · ' + formatSize(t.sent) + ' / ' + formatSize(t.total) + (spd ? ' · ' + spd : ''));
                card.innerHTML =
                    '<div class="v2-task-top">' +
                    '  <span class="v2-task-name"></span>' +
                    '  <button type="button" class="v2-mini-btn v2-mini-btn-danger">取消</button>' +
                    '</div>' +
                    '<div class="v2-task-meta"></div>' +
                    '<div class="v2-task-bar"><span style="width:' + pct + '%"></span></div>';
                card.querySelector('.v2-task-name').textContent = t.name;
                card.querySelector('.v2-task-meta').textContent = metaText;
                const actBtn = card.querySelector('button');
                if (t.state === 'failed' && t.retryable) {
                    actBtn.textContent = '重试';
                    actBtn.className = 'v2-mini-btn v2-mini-btn-accent';
                    actBtn.onclick = () => {
                        const p = w.peersManager && w.peersManager.peers && w.peersManager.peers[t.peerId];
                        if (p && typeof p.retryLastFile === 'function') p.retryLastFile();
                    };
                } else {
                    actBtn.onclick = () => {
                        const p = w.peersManager && w.peersManager.peers && w.peersManager.peers[t.peerId];
                        if (t.state === 'active' && p && typeof p.cancelTransfer === 'function') {
                            p.cancelTransfer();
                        }
                        tracker.dismissTask(t.key);
                    };
                }
                $dockList.appendChild(card);
            });
        }

        tracker.onChange(renderDock);

        const evBus = getEvents(w);
        if (evBus) {
            evBus.on('transfer-state', (e) => tracker.upsertState(e.detail));
            evBus.on('transfer-progress', (e) => tracker.updateProgress(e.detail));
            evBus.on('transfer-reset', (e) => {
                const d = e.detail || {};
                tracker.resetPeer(d.peerId, d.reason || '', !!d.retryable);
            });
            evBus.on('peer-left', (e) => {
                batchesByPeer.delete(e.detail);
                tracker.resetPeer(e.detail, '对方已离线', false);
            });
            evBus.on('batch-queue-updated', (e) => {
                const d = e.detail || {};
                if (d.peerId && d.snapshot) {
                    batchesByPeer.set(d.peerId, d.snapshot);
                    renderDock();
                }
            });
        }

        // 2. 关于弹窗与隐藏开发者诊断暗门（?debug=1 或连点 3 次版本号 v3.0.0）
        const $ver = doc.getElementById('appVersion');
        const $aboutModal = doc.getElementById('v3AboutModal');
        const $btnCloseAbout = doc.getElementById('btnCloseAboutModal');
        const $btnCloseAboutDone = doc.getElementById('btnCloseAboutDone');
        const $debugBtn = doc.getElementById('v3DebugTrigger');

        function openAbout() {
            if (!$aboutModal) return;
            $aboutModal.hidden = false;
            requestAnimationFrame(() => $aboutModal.classList.add('open'));
        }

        function closeAbout() {
            if (!$aboutModal) return;
            $aboutModal.classList.remove('open');
            setTimeout(() => {
                if (!$aboutModal.classList.contains('open')) $aboutModal.hidden = true;
            }, 180);
        }

        function openHiddenDiagnostics() {
            const firstPeer = doc.querySelector('x-peers x-peer');
            const peerId = firstPeer ? firstPeer.id : null;
            const ev = getEvents(w);
            if (ev) {
                ev.fire('ux-open-conn-card', { peerId: peerId, debugMode: true });
            }
        }

        if ($btnCloseAbout) $btnCloseAbout.addEventListener('click', closeAbout);
        if ($btnCloseAboutDone) $btnCloseAboutDone.addEventListener('click', closeAbout);
        if ($aboutModal) {
            $aboutModal.addEventListener('click', (e) => {
                if (e.target === $aboutModal) closeAbout();
            });
        }

        try {
            const params = new URLSearchParams(w.location.search);
            if (params.get('debug') === '1' && $debugBtn) {
                $debugBtn.hidden = false;
                $debugBtn.addEventListener('click', openHiddenDiagnostics);
            }
        } catch (e) { /* ignore */ }

        if ($ver) {
            let clickCount = 0;
            let clickTimer = null;
            $ver.addEventListener('click', () => {
                clickCount += 1;
                if (clickTimer) clearTimeout(clickTimer);
                if (clickCount >= 3) {
                    clickCount = 0;
                    openHiddenDiagnostics();
                    return;
                }
                clickTimer = setTimeout(() => {
                    if (clickCount === 1) openAbout();
                    clickCount = 0;
                }, 480);
            });
        }
    }

    return {
        MultiTransferTracker: MultiTransferTracker,
        V2NotificationCenter: V2NotificationCenter,
        mountV2Ui: mountV2Ui
    };
});
