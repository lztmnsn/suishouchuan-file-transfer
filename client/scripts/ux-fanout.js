/*
 * 随手传（Suishouchuan）一键多选群发 UI 挂载模块（Milestone 9）
 * Modified by 网工2402第五组 on 2026-12-17
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * 约束：
 *   1. 纯外挂零侵入：未开启多选态时 100% 保持原版点击/拖拽/右键/长按交互；
 *   2. 入口条严格位于 <x-peers> 之前，严禁破坏 x-peers:not(:empty)+x-no-peers 相邻选择器；
 *   3. 捕获期 click 监听挂在 document 上，确保先于 ux-room-guide.js(<x-peers>捕获) 与 <label> 拦截；
 *   4. 复用既有 Events.fire('files-selected', { files, to }) 与 Events.fire('send-text', { to, text })。
 */
(function (win, doc) {
    'use strict';

    if (!win || !doc || win.__v2FanoutMounted) return;
    win.__v2FanoutMounted = true;

    const MAX_CONCURRENT = 3;
    const MAX_SELECT = 20;
    const INACTIVITY_TIMEOUT_MS = 60000;

    function getPeersContainer() {
        return doc.querySelector('x-peers');
    }

    function getAllPeerElements() {
        const box = getPeersContainer();
        if (!box) return [];
        return Array.prototype.slice.call(box.querySelectorAll('x-peer'));
    }

    function getVisiblePeerElements() {
        return getAllPeerElements().filter(function (el) {
            return !el.hidden && !el.classList.contains('v2-peer-filtered-out');
        });
    }

    function getAlivePeerIdSet() {
        const set = new Set();
        const els = getAllPeerElements();
        for (let i = 0; i < els.length; i++) {
            if (els[i].id) set.add(els[i].id);
        }
        return set;
    }

    function fireEvent(name, detail) {
        if (win.Events && typeof win.Events.fire === 'function') {
            win.Events.fire(name, detail);
        } else {
            win.dispatchEvent(new CustomEvent(name, { detail: detail }));
        }
    }

    function onEvent(name, handler) {
        if (win.Events && typeof win.Events.on === 'function') {
            win.Events.on(name, handler);
        } else {
            win.addEventListener(name, handler);
        }
    }

    function notifyUser(text) {
        fireEvent('notify-user', text);
    }

    function getPeerBatchSnapshot(peerId) {
        const pm = win.peersManager;
        const peer = pm && pm.peers ? pm.peers[peerId] : null;
        if (!peer || !peer._m3Queue || typeof peer._m3Queue.getPeerSnapshot !== 'function') {
            return null;
        }
        try {
            return peer._m3Queue.getPeerSnapshot(peerId);
        } catch (_) {
            return null;
        }
    }

    function getPeerBatchIdSet(peerId) {
        const ids = new Set();
        const snap = getPeerBatchSnapshot(peerId);
        if (snap && Array.isArray(snap.batches)) {
            for (let i = 0; i < snap.batches.length; i++) {
                if (snap.batches[i] && snap.batches[i].batchId) {
                    ids.add(snap.batches[i].batchId);
                }
            }
        }
        return ids;
    }

    function evaluateBatchOutcome(batch) {
        if (!batch || !Array.isArray(batch.items) || batch.items.length === 0) {
            return null;
        }
        let activeOrPending = 0;
        let completed = 0;
        let failed = 0;
        for (let i = 0; i < batch.items.length; i++) {
            const st = batch.items[i].state;
            if (st === 'queued' || st === 'active' || st === 'paused') {
                activeOrPending += 1;
            } else if (st === 'completed') {
                completed += 1;
            } else if (st === 'failed') {
                failed += 1;
            }
        }
        if (activeOrPending > 0) return null;
        if (completed > 0) return { ok: true, reason: '' };
        if (failed > 0) return { ok: false, reason: '文件传输失败' };
        return { ok: true, reason: '已跳过' };
    }

    function mountFanoutUi() {
        const SchedulerCls = win.FanoutScheduler;
        if (typeof SchedulerCls !== 'function') return;

        const peersEl = getPeersContainer();
        if (!peersEl || !peersEl.parentNode) return;

        let inMode = false;
        let pendingFiles = [];
        const selectedIds = new Set();
        const targetMeta = new Map(); // peerId -> { batchId: string|null, dispatchedAt: number }

        // 1. 入口条：严格插在 #v2RoomSearchBar（或 <x-peers>）之前，保护 <x-peers> + <x-no-peers>
        let entryBar = doc.getElementById('v2FanoutEntryBar');
        if (!entryBar) {
            entryBar = doc.createElement('div');
            entryBar.id = 'v2FanoutEntryBar';
            entryBar.className = 'v2-fanout-entry-bar';
            entryBar.hidden = true;
            entryBar.setAttribute('role', 'region');
            entryBar.setAttribute('aria-label', '多选群发控制');
            entryBar.innerHTML =
                '<button type="button" id="btnFanoutToggle" class="v2-fanout-pill v2-fanout-pill-primary">多选群发</button>' +
                '<div id="v2FanoutModeTools" class="v2-fanout-mode-tools" hidden>' +
                '  <span id="v2FanoutTopHint" class="v2-fanout-top-hint">轻点设备卡片即可多选</span>' +
                '  <button type="button" id="btnFanoutSelectAll" class="v2-fanout-pill">全选</button>' +
                '  <button type="button" id="btnFanoutExit" class="v2-fanout-pill v2-fanout-pill-ghost">退出多选</button>' +
                '</div>';
            const searchBar = doc.getElementById('v2RoomSearchBar');
            peersEl.parentNode.insertBefore(entryBar, searchBar || peersEl);
        }

        // 2. 底部极简群发条（z-index <= 9，动态避让 #v2TransferDock）
        let fanoutBar = doc.getElementById('v2FanoutBar');
        if (!fanoutBar) {
            fanoutBar = doc.createElement('section');
            fanoutBar.id = 'v2FanoutBar';
            fanoutBar.className = 'v2-fanout-bar';
            fanoutBar.hidden = true;
            fanoutBar.setAttribute('aria-label', '多选群发操作条');
            fanoutBar.innerHTML =
                '<input type="file" id="v2FanoutFileInput" multiple hidden>' +
                '<div class="v2-fanout-bar-info">' +
                '  <div id="v2FanoutBarTitle" class="v2-fanout-bar-title">已选 0 台</div>' +
                '  <div id="v2FanoutBarSub" class="v2-fanout-bar-sub">最多 3 路并发接力</div>' +
                '</div>' +
                '<div id="v2FanoutSelectActions" class="v2-fanout-bar-actions">' +
                '  <button type="button" id="btnFanoutSendFile" class="v2-fanout-btn v2-fanout-btn-primary" disabled>群发文件</button>' +
                '  <button type="button" id="btnFanoutSendText" class="v2-fanout-btn v2-fanout-btn-secondary" disabled>群发文字</button>' +
                '  <button type="button" id="btnFanoutBarCancel" class="v2-fanout-btn v2-fanout-btn-ghost">取消</button>' +
                '</div>' +
                '<div id="v2FanoutRunActions" class="v2-fanout-bar-actions" hidden>' +
                '  <button type="button" id="btnFanoutCancelRemaining" class="v2-fanout-btn v2-fanout-btn-danger">取消剩余</button>' +
                '  <button type="button" id="btnFanoutCloseSummary" class="v2-fanout-btn v2-fanout-btn-ghost" hidden>完成</button>' +
                '</div>';
            doc.body.appendChild(fanoutBar);
        }

        // 3. 轻量群发文字弹窗（独立于单人 #sendTextDialog，零冲突）
        let textDialog = doc.getElementById('v2FanoutTextDialog');
        if (!textDialog) {
            textDialog = doc.createElement('div');
            textDialog.id = 'v2FanoutTextDialog';
            textDialog.className = 'v2-fanout-modal-backdrop';
            textDialog.hidden = true;
            textDialog.setAttribute('role', 'dialog');
            textDialog.setAttribute('aria-modal', 'true');
            textDialog.setAttribute('aria-labelledby', 'v2FanoutTextTitle');
            textDialog.innerHTML =
                '<div class="v2-fanout-modal-card">' +
                '  <h3 id="v2FanoutTextTitle" class="v2-fanout-modal-title">群发文字</h3>' +
                '  <textarea id="v2FanoutTextInput" class="v2-fanout-textarea" rows="4" placeholder="输入要同时发给多台设备的文字内容…"></textarea>' +
                '  <div class="v2-fanout-modal-actions">' +
                '    <button type="button" id="btnFanoutTextCancel" class="v2-fanout-btn v2-fanout-btn-ghost">取消</button>' +
                '    <button type="button" id="btnFanoutTextConfirm" class="v2-fanout-btn v2-fanout-btn-primary">立即群发</button>' +
                '  </div>' +
                '</div>';
            doc.body.appendChild(textDialog);
        }

        const btnToggle = doc.getElementById('btnFanoutToggle');
        const modeTools = doc.getElementById('v2FanoutModeTools');
        const topHint = doc.getElementById('v2FanoutTopHint');
        const btnSelectAll = doc.getElementById('btnFanoutSelectAll');
        const btnExit = doc.getElementById('btnFanoutExit');
        const fileInput = doc.getElementById('v2FanoutFileInput');
        const barTitle = doc.getElementById('v2FanoutBarTitle');
        const barSub = doc.getElementById('v2FanoutBarSub');
        const selectActions = doc.getElementById('v2FanoutSelectActions');
        const runActions = doc.getElementById('v2FanoutRunActions');
        const btnSendFile = doc.getElementById('btnFanoutSendFile');
        const btnSendText = doc.getElementById('btnFanoutSendText');
        const btnBarCancel = doc.getElementById('btnFanoutBarCancel');
        const btnCancelRemaining = doc.getElementById('btnFanoutCancelRemaining');
        const btnCloseSummary = doc.getElementById('btnFanoutCloseSummary');
        const textTitle = doc.getElementById('v2FanoutTextTitle');
        const textInput = doc.getElementById('v2FanoutTextInput');
        const btnTextCancel = doc.getElementById('btnFanoutTextCancel');
        const btnTextConfirm = doc.getElementById('btnFanoutTextConfirm');

        const scheduler = new SchedulerCls({
            maxConcurrent: MAX_CONCURRENT,
            maxSelect: MAX_SELECT,
            inactivityTimeoutMs: INACTIVITY_TIMEOUT_MS,
            dispatch: function (peerId) {
                const alive = getAlivePeerIdSet();
                if (!alive.has(peerId)) return false;
                if (!pendingFiles || pendingFiles.length === 0) return false;

                const beforeBatches = getPeerBatchIdSet(peerId);
                const filesCopy = pendingFiles.slice();
                fireEvent('files-selected', { files: filesCopy, to: peerId });

                let newBatchId = null;
                const afterSnap = getPeerBatchSnapshot(peerId);
                if (afterSnap && Array.isArray(afterSnap.batches)) {
                    for (let i = afterSnap.batches.length - 1; i >= 0; i--) {
                        const b = afterSnap.batches[i];
                        if (b && b.batchId && !beforeBatches.has(b.batchId)) {
                            newBatchId = b.batchId;
                            break;
                        }
                    }
                }
                targetMeta.set(peerId, {
                    batchId: newBatchId,
                    dispatchedAt: Date.now(),
                });

                // WSPeer 无完成事件回执时的降级槽位释放
                if (win.isRtcSupported === false) {
                    setTimeout(function () {
                        if (scheduler.isTargetSending(peerId)) {
                            scheduler.markDone(peerId, '');
                        }
                    }, 300);
                }
                return true;
            },
            onUpdate: function () {
                renderUi();
            },
        });

        function ensurePeerBadges() {
            const els = getAllPeerElements();
            for (let i = 0; i < els.length; i++) {
                const el = els[i];
                let badge = el.querySelector('.v2-fanout-badge');
                if (!badge) {
                    badge = doc.createElement('span');
                    badge.className = 'v2-fanout-badge';
                    badge.setAttribute('aria-hidden', 'true');
                    el.appendChild(badge);
                }
                const selected = inMode && selectedIds.has(el.id);
                el.classList.toggle('v2-fanout-selected', selected);
                el.setAttribute('aria-selected', selected ? 'true' : 'false');
            }
        }

        function pruneOfflineSelection() {
            const alive = getAlivePeerIdSet();
            let changed = false;
            selectedIds.forEach(function (id) {
                if (!alive.has(id)) {
                    selectedIds.delete(id);
                    changed = true;
                }
            });
            return changed;
        }

        function syncDockAvoidance() {
            const dock = doc.getElementById('v2TransferDock');
            const dockVisible = !!(dock && !dock.hidden && dock.offsetHeight > 0);
            doc.body.classList.toggle('v2-dock-visible', dockVisible);
            if (dockVisible) {
                const h = Math.ceil(dock.getBoundingClientRect().height || dock.offsetHeight || 0);
                doc.documentElement.style.setProperty('--v2-fanout-dock-h', h + 'px');
            } else {
                doc.documentElement.style.setProperty('--v2-fanout-dock-h', '0px');
            }
        }

        function renderUi() {
            pruneOfflineSelection();
            const allPeers = getAllPeerElements();
            const visiblePeers = getVisiblePeerElements();
            const snap = scheduler.getSnapshot();
            const hasActiveRun = snap.active;

            // < 2 台设备且无正在展示的群发任务时自动退出多选态并隐藏入口
            if (allPeers.length < 2 && !hasActiveRun) {
                if (inMode) {
                    inMode = false;
                    selectedIds.clear();
                    doc.body.classList.remove('v2-fanout-mode');
                }
                closeTextDialog();
                entryBar.hidden = true;
                fanoutBar.hidden = true;
                ensurePeerBadges();
                syncDockAvoidance();
                return;
            }

            entryBar.hidden = false;
            btnToggle.hidden = inMode || snap.running;
            modeTools.hidden = !inMode;

            if (inMode) {
                const selectableCount = Math.min(visiblePeers.length, MAX_SELECT);
                let visibleSelected = 0;
                for (let i = 0; i < visiblePeers.length; i++) {
                    if (selectedIds.has(visiblePeers[i].id)) visibleSelected += 1;
                }
                const allSelected = selectableCount > 0 && visibleSelected >= selectableCount;
                btnSelectAll.textContent = allSelected ? '取消全选' : '全选';
                topHint.textContent = '已选 ' + selectedIds.size + ' / ' + allPeers.length + ' 台（单次上限 ' + MAX_SELECT + ' 台）';
            }

            if (hasActiveRun) {
                fanoutBar.hidden = false;
                selectActions.hidden = true;
                runActions.hidden = false;
                if (snap.running) {
                    const failNote = snap.error > 0 ? (' · 失败 ' + snap.error) : '';
                    barTitle.textContent = '群发中 ' + snap.finished + '/' + snap.total + ' · 并发 ' + snap.sending + failNote;
                    barSub.textContent = snap.queued > 0
                        ? ('队列剩余 ' + snap.queued + ' 台，单台故障自动跳过')
                        : '正在完成最后发送，详细进度见右下角胶囊';
                    btnCancelRemaining.hidden = snap.queued === 0;
                    btnCloseSummary.hidden = true;
                } else {
                    barTitle.textContent = '群发结束：成功 ' + snap.done + '/' + snap.total +
                        (snap.error > 0 ? (' · 失败 ' + snap.error) : '') +
                        (snap.cancelled > 0 ? (' · 取消 ' + snap.cancelled) : '');
                    barSub.textContent = '可点击完成关闭汇总条，或重新多选发送';
                    btnCancelRemaining.hidden = true;
                    btnCloseSummary.hidden = false;
                }
            } else if (inMode) {
                fanoutBar.hidden = false;
                selectActions.hidden = false;
                runActions.hidden = true;
                barTitle.textContent = '已选 ' + selectedIds.size + ' 台';
                barSub.textContent = '最多 ' + MAX_CONCURRENT + ' 路并发接力';
                const disabled = selectedIds.size === 0;
                btnSendFile.disabled = disabled;
                btnSendText.disabled = disabled;
            } else {
                fanoutBar.hidden = true;
            }

            ensurePeerBadges();
            syncDockAvoidance();
        }

        function enterMode() {
            const allPeers = getAllPeerElements();
            if (allPeers.length < 2) {
                notifyUser('当前房间需至少 2 台其他设备才可多选群发');
                return false;
            }
            if (!scheduler.isRunning()) {
                scheduler.reset({ silent: true });
                targetMeta.clear();
            }
            inMode = true;
            doc.body.classList.add('v2-fanout-mode');
            renderUi();
            return true;
        }

        function exitMode() {
            inMode = false;
            selectedIds.clear();
            doc.body.classList.remove('v2-fanout-mode');
            closeTextDialog();
            renderUi();
        }

        function togglePeerSelection(peerId) {
            if (!peerId) return;
            if (selectedIds.has(peerId)) {
                selectedIds.delete(peerId);
            } else {
                if (selectedIds.size >= MAX_SELECT) {
                    notifyUser('单次最多选择 ' + MAX_SELECT + ' 台设备（最多 ' + MAX_CONCURRENT + ' 路并发接力）');
                    return;
                }
                selectedIds.add(peerId);
            }
            renderUi();
        }

        function toggleSelectAll() {
            const visiblePeers = getVisiblePeerElements();
            const selectableCount = Math.min(visiblePeers.length, MAX_SELECT);
            let visibleSelected = 0;
            for (let i = 0; i < visiblePeers.length; i++) {
                if (selectedIds.has(visiblePeers[i].id)) visibleSelected += 1;
            }
            if (selectableCount > 0 && visibleSelected >= selectableCount) {
                for (let i = 0; i < visiblePeers.length; i++) {
                    selectedIds.delete(visiblePeers[i].id);
                }
            } else {
                let capped = false;
                for (let i = 0; i < visiblePeers.length; i++) {
                    if (selectedIds.size >= MAX_SELECT) {
                        capped = true;
                        break;
                    }
                    if (visiblePeers[i].id) selectedIds.add(visiblePeers[i].id);
                }
                if (capped && visiblePeers.length > MAX_SELECT) {
                    notifyUser('已自动选中前 ' + MAX_SELECT + ' 台设备（单次软上限）');
                }
            }
            renderUi();
        }

        function openTextDialog() {
            if (selectedIds.size === 0) {
                notifyUser('请先勾选至少 1 台目标设备');
                return;
            }
            textTitle.textContent = '群发文字（已选 ' + selectedIds.size + ' 台）';
            textInput.value = '';
            textDialog.hidden = false;
            setTimeout(function () {
                try { textInput.focus(); } catch (_) {}
            }, 30);
        }

        function closeTextDialog() {
            textDialog.hidden = true;
        }

        function submitTextFanout() {
            const text = String(textInput.value || '').trim();
            if (!text) {
                notifyUser('请输入要群发的文字内容');
                return;
            }
            pruneOfflineSelection();
            const targets = Array.from(selectedIds);
            if (targets.length === 0) {
                closeTextDialog();
                notifyUser('目标设备已离线，请重新选择');
                return;
            }
            for (let i = 0; i < targets.length; i++) {
                fireEvent('send-text', { to: targets[i], text: text });
            }
            closeTextDialog();
            notifyUser('已向 ' + targets.length + ' 台设备群发文字');
            exitMode();
        }

        function startFileFanout(files) {
            const list = Array.prototype.slice.call(files || []);
            if (list.length === 0) return;
            pruneOfflineSelection();
            const targets = Array.from(selectedIds);
            if (targets.length === 0) {
                notifyUser('请先选择至少 1 台目标设备');
                return;
            }
            pendingFiles = list;
            targetMeta.clear();
            inMode = false;
            selectedIds.clear();
            doc.body.classList.remove('v2-fanout-mode');
            notifyUser('开始向 ' + targets.length + ' 台设备群发 ' + list.length + ' 个文件（最多 ' + MAX_CONCURRENT + ' 路并发）');
            scheduler.start(targets, { fileCount: list.length });
        }

        // === DOM 事件绑定 ===
        btnToggle.addEventListener('click', function () { enterMode(); });
        btnSelectAll.addEventListener('click', function () { toggleSelectAll(); });
        btnExit.addEventListener('click', function () { exitMode(); });
        btnBarCancel.addEventListener('click', function () { exitMode(); });

        btnSendFile.addEventListener('click', function () {
            if (selectedIds.size === 0) {
                notifyUser('请先勾选至少 1 台目标设备');
                return;
            }
            fileInput.value = '';
            fileInput.click();
        });

        fileInput.addEventListener('change', function (e) {
            const files = e.target && e.target.files ? e.target.files : [];
            if (files.length > 0) {
                startFileFanout(files);
            }
            fileInput.value = '';
        });

        btnSendText.addEventListener('click', function () { openTextDialog(); });
        btnTextCancel.addEventListener('click', function () { closeTextDialog(); });
        btnTextConfirm.addEventListener('click', function () { submitTextFanout(); });
        textDialog.addEventListener('click', function (e) {
            if (e.target === textDialog) closeTextDialog();
        });
        textInput.addEventListener('keydown', function (e) {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                submitTextFanout();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                closeTextDialog();
            }
        });

        btnCancelRemaining.addEventListener('click', function () {
            const n = scheduler.cancelRemaining();
            if (n > 0) notifyUser('已取消剩余 ' + n + ' 台排队设备');
        });

        btnCloseSummary.addEventListener('click', function () {
            pendingFiles = [];
            targetMeta.clear();
            scheduler.reset();
            renderUi();
        });

        // === document 捕获期拦截：先于 ux-room-guide.js(<x-peers>捕获) 与 <label> 唤起文件选择 ===
        doc.addEventListener('click', function (e) {
            if (!inMode) return;
            const peerEl = e.target && e.target.closest ? e.target.closest('x-peer') : null;
            if (!peerEl || !peerEl.id) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            togglePeerSelection(peerEl.id);
        }, true);

        doc.addEventListener('contextmenu', function (e) {
            if (!inMode) return;
            const peerEl = e.target && e.target.closest ? e.target.closest('x-peer') : null;
            if (!peerEl) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
        }, true);

        doc.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
                if (!textDialog.hidden) {
                    closeTextDialog();
                } else if (inMode) {
                    exitMode();
                }
            }
        });

        // === 精准监听底层传输与离房事件释放并发槽 ===
        onEvent('transfer-progress', function (e) {
            const d = e && e.detail ? e.detail : null;
            if (!d || !d.peerId || d.receiving) return;
            scheduler.touchTarget(d.peerId);
        });

        onEvent('batch-queue-updated', function (e) {
            const d = e && e.detail ? e.detail : null;
            if (!d || !d.peerId || !scheduler.isTargetSending(d.peerId)) return;
            const meta = targetMeta.get(d.peerId);
            const snap = d.snapshot;
            if (!snap) return;

            if (meta && meta.batchId && Array.isArray(snap.batches)) {
                for (let i = 0; i < snap.batches.length; i++) {
                    if (snap.batches[i] && snap.batches[i].batchId === meta.batchId) {
                        const outcome = evaluateBatchOutcome(snap.batches[i]);
                        if (outcome) {
                            if (outcome.ok) scheduler.markDone(d.peerId, outcome.reason);
                            else scheduler.markError(d.peerId, outcome.reason);
                        }
                        return;
                    }
                }
            }

            const terminalReasons = {
                complete: true,
                fail: true,
                skip: true,
                remove: true,
                'cancel-batch': true,
                clear: true,
            };
            if (terminalReasons[d.reason] && snap.pendingCount === 0 && !snap.activeItemId) {
                if (d.reason === 'fail') scheduler.markError(d.peerId, '文件传输失败');
                else scheduler.markDone(d.peerId, '');
            }
        });

        onEvent('transfer-reset', function (e) {
            const d = e && e.detail ? e.detail : null;
            if (!d || !d.peerId || !scheduler.isTargetSending(d.peerId)) return;
            const snap = getPeerBatchSnapshot(d.peerId);
            const hasMore = !!(d.itemIsolated && snap && snap.pendingCount > 0);
            if (!hasMore) {
                scheduler.markError(d.peerId, d.reason || '传输中断');
            }
        });

        onEvent('transfer-state', function (e) {
            const d = e && e.detail ? e.detail : null;
            if (!d || !d.peerId || d.state !== 'idle' || !scheduler.isTargetSending(d.peerId)) return;
            const peerId = d.peerId;
            const idleReason = d.reason || '';
            setTimeout(function () {
                if (!scheduler.isTargetSending(peerId)) return;
                const pm = win.peersManager;
                const peer = pm && pm.peers ? pm.peers[peerId] : null;
                if (peer && (peer._busy || (peer._filesQueue && peer._filesQueue.length > 0))) return;
                const snap = getPeerBatchSnapshot(peerId);
                if (snap && (snap.pendingCount > 0 || snap.activeItemId)) return;
                if (idleReason && !/完成|成功/.test(idleReason)) {
                    scheduler.markError(peerId, idleReason);
                } else {
                    scheduler.markDone(peerId, '');
                }
            }, 90);
        });

        onEvent('peer-left', function (e) {
            const peerId = typeof e.detail === 'string' ? e.detail : (e.detail && e.detail.peerId);
            if (!peerId) return;
            selectedIds.delete(peerId);
            scheduler.onTargetLeft(peerId);
            renderUi();
        });

        function handlePeersListSync() {
            const alive = getAlivePeerIdSet();
            const snap = scheduler.getSnapshot();
            for (let i = 0; i < snap.items.length; i++) {
                const it = snap.items[i];
                if ((it.state === 'sending' || it.state === 'queued') && !alive.has(it.peerId)) {
                    scheduler.onTargetLeft(it.peerId);
                }
            }
            renderUi();
        }

        onEvent('peers', function () { setTimeout(handlePeersListSync, 20); });
        onEvent('room-peers-sync', function () { setTimeout(handlePeersListSync, 20); });
        onEvent('peer-joined', function () { setTimeout(renderUi, 20); });
        onEvent('room-left', function () { setTimeout(handlePeersListSync, 20); });
        onEvent('room-joined', function () { setTimeout(renderUi, 20); });

        // 监听 <x-peers> DOM 变化与搜索过滤 class 变化
        if (typeof MutationObserver === 'function') {
            const peersObs = new MutationObserver(function () {
                renderUi();
            });
            peersObs.observe(peersEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });

            const dockObs = new MutationObserver(function () {
                syncDockAvoidance();
            });
            const attachDockObserver = function () {
                const dock = doc.getElementById('v2TransferDock');
                if (dock) {
                    dockObs.observe(dock, { attributes: true, childList: true, subtree: true, attributeFilter: ['hidden', 'class', 'style'] });
                    syncDockAvoidance();
                }
            };
            attachDockObserver();
            setTimeout(attachDockObserver, 300);
        }

        win.addEventListener('resize', syncDockAvoidance);

        // 暴露干净状态诊断接口（供测试与维护排查）
        win.__v2Fanout = {
            enterMode: enterMode,
            exitMode: exitMode,
            selectAll: toggleSelectAll,
            getSelectedIds: function () { return Array.from(selectedIds); },
            isModeActive: function () { return inMode; },
            getSnapshot: function () { return scheduler.getSnapshot(); },
            startFileFanout: startFileFanout,
        };

        renderUi();
    }

    if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', mountFanoutUi);
    } else {
        mountFanoutUi();
    }
})(window, document);
