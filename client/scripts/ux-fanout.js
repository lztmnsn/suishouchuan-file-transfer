/*
 * 随手传（Suishouchuan）V3.0 微信/iOS 风格长按多选群发
 * - 平时界面零常驻「多选群发」按钮，画布绝对纯净
 * - 进入方式：
 *   1. 手机/电脑长按任意设备卡片 ~450ms（PointerEvents 统一状态机，滑动 >10px 取消）
 *   2. 电脑悬停卡片右上角淡出勾选圈点击
 *   3. 电脑 Ctrl / Cmd / Shift + 点击卡片
 * - 底层无缝复用 window.FanoutScheduler（3 路并发接力，上限 20 台）
 */
(function () {
    'use strict';

    const MAX_TARGETS = 20;
    const LONG_PRESS_MS = 450;
    const MOVE_CANCEL_PX = 10;

    let active = false;
    const selectedIds = new Set();
    let suppressNextClickUntil = 0;
    let scheduler = null;
    let pendingFiles = [];

    function fireEvent(name, detail) {
        if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
            Events.fire(name, detail);
        } else if (window.Events && typeof window.Events.fire === 'function') {
            window.Events.fire(name, detail);
        } else {
            window.dispatchEvent(new CustomEvent(name, { detail: detail }));
        }
    }

    function init() {
        const $peers = document.querySelector('x-peers');
        const $bar = document.getElementById('v2FanoutBar');
        const $count = document.getElementById('v2FanoutCount');
        const $btnSendFile = document.getElementById('btnFanoutSendFile');
        const $btnSendText = document.getElementById('btnFanoutSendText');
        const $btnCancel = document.getElementById('btnFanoutBarCancel');
        const $fileInput = document.getElementById('v2FanoutFileInput');

        const $textDialog = document.getElementById('v2FanoutTextDialog');
        const $textTitle = document.getElementById('v2FanoutTextTitle');
        const $textInput = document.getElementById('v2FanoutTextInput');
        const $btnTextSend = document.getElementById('btnFanoutTextSend');
        const $btnTextCancel = document.getElementById('btnFanoutTextCancel');
        const $btnTextX = document.getElementById('btnFanoutTextX');

        if (!$peers || !$bar) return;

        function getOnlinePeerEls() {
            return Array.from($peers.querySelectorAll('x-peer'));
        }

        function syncMultiReadyClass() {
            const count = getOnlinePeerEls().length;
            document.body.classList.toggle('v3-multi-ready', count >= 2);
            if (active && count === 0) exitMode();
        }

        function updateBar() {
            // 剔除已离线卡片
            const validIds = new Set(getOnlinePeerEls().map((el) => el.id));
            for (const id of Array.from(selectedIds)) {
                if (!validIds.has(id)) selectedIds.delete(id);
            }
            getOnlinePeerEls().forEach((el) => {
                el.classList.toggle('v2-fanout-selected', selectedIds.has(el.id));
            });
            const n = selectedIds.size;
            if ($count) $count.textContent = '已选 ' + n + ' 台';
            if ($btnSendFile) $btnSendFile.disabled = (n === 0);
            if ($btnSendText) $btnSendText.disabled = (n === 0);
            $bar.hidden = !active;
        }

        function enterMode(initialPeerId) {
            if (!active) {
                active = true;
                document.body.classList.add('v2-fanout-mode');
            }
            if (initialPeerId) {
                if (selectedIds.size < MAX_TARGETS) selectedIds.add(initialPeerId);
            }
            updateBar();
        }

        function exitMode() {
            active = false;
            selectedIds.clear();
            document.body.classList.remove('v2-fanout-mode');
            getOnlinePeerEls().forEach((el) => el.classList.remove('v2-fanout-selected'));
            $bar.hidden = true;
            closeTextDialog();
        }

        function togglePeer(peerId) {
            if (!peerId) return;
            if (selectedIds.has(peerId)) {
                selectedIds.delete(peerId);
            } else {
                if (selectedIds.size >= MAX_TARGETS) {
                    fireEvent('notify-user', '单次最多同时选择 ' + MAX_TARGETS + ' 台设备');
                    return;
                }
                selectedIds.add(peerId);
            }
            updateBar();
        }

        function openTextDialog() {
            if (!$textDialog || selectedIds.size === 0) return;
            if ($textTitle) $textTitle.textContent = '群发文字给 ' + selectedIds.size + ' 台设备';
            if ($textInput) $textInput.value = '';
            $textDialog.hidden = false;
            requestAnimationFrame(() => $textDialog.classList.add('open'));
            setTimeout(() => $textInput && $textInput.focus(), 60);
        }

        function closeTextDialog() {
            if (!$textDialog) return;
            $textDialog.classList.remove('open');
            setTimeout(() => {
                if (!$textDialog.classList.contains('open')) $textDialog.hidden = true;
            }, 180);
        }

        // ================= Unified PointerEvents Long-Press State Machine =================
        let pressTimer = null;
        let pressPeerEl = null;
        let startX = 0;
        let startY = 0;
        let longPressFired = false;

        function clearPress() {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = null;
            }
            if (pressPeerEl) {
                pressPeerEl.classList.remove('v3-pressing');
                pressPeerEl = null;
            }
        }

        $peers.addEventListener('pointerdown', (e) => {
            if (!e.isPrimary) return;
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (e.target && e.target.closest('.v3-peer-check')) return;
            const peerEl = e.target && e.target.closest('x-peer');
            if (!peerEl || active) return;

            clearPress();
            pressPeerEl = peerEl;
            startX = e.clientX;
            startY = e.clientY;
            longPressFired = false;
            peerEl.classList.add('v3-pressing');

            pressTimer = setTimeout(() => {
                longPressFired = true;
                suppressNextClickUntil = Date.now() + 550;
                const pid = peerEl.id;
                clearPress();
                try { if (navigator.vibrate) navigator.vibrate(12); } catch (err) { /* ignore */ }
                enterMode(pid);
            }, LONG_PRESS_MS);
        });

        window.addEventListener('pointermove', (e) => {
            if (!pressTimer) return;
            const dx = e.clientX - startX;
            const dy = e.clientY - startY;
            if (Math.hypot(dx, dy) > MOVE_CANCEL_PX) {
                clearPress();
            }
        }, { passive: true });

        window.addEventListener('pointerup', clearPress, { passive: true });
        window.addEventListener('pointercancel', clearPress, { passive: true });

        // 拦截触摸长按时的浏览器右键菜单
        $peers.addEventListener('contextmenu', (e) => {
            if (active || longPressFired || Date.now() < suppressNextClickUntil) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, true);

        // 全局捕获期点击拦截：优先于 ux-room-guide.js 处理多选与防误触
        document.addEventListener('click', (e) => {
            if (Date.now() < suppressNextClickUntil) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                suppressNextClickUntil = 0;
                return;
            }

            const checkEl = e.target && e.target.closest('.v3-peer-check');
            if (checkEl) {
                const peerEl = checkEl.closest('x-peer');
                if (peerEl) {
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    if (!active) enterMode(peerEl.id);
                    else togglePeer(peerEl.id);
                }
                return;
            }

            const peerEl = e.target && e.target.closest('x-peer');
            if (!peerEl) return;

            // 桌面端 Ctrl / Cmd / Shift + 点击快捷多选
            if (!active && (e.ctrlKey || e.metaKey || e.shiftKey)) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                enterMode(peerEl.id);
                return;
            }

            if (active) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                togglePeer(peerEl.id);
            }
        }, true);

        // ================= 群发文件（3 路并发接力） & 群发文字 =================
        function getScheduler() {
            if (!scheduler && window.FanoutScheduler) {
                scheduler = new window.FanoutScheduler({
                    maxConcurrent: 3,
                    maxSelect: MAX_TARGETS,
                    inactivityTimeoutMs: 60000,
                    dispatch: (peerId) => {
                        if (!document.getElementById(peerId) || !pendingFiles.length) return false;
                        fireEvent('files-selected', { files: pendingFiles.slice(), to: peerId });
                        return true;
                    }
                });
            }
            return scheduler;
        }

        function releaseSlotIfFinished(peerId, ok, reason) {
            if (!scheduler || !peerId) return;
            if (!scheduler.isTargetSending(peerId)) return;
            if (ok) {
                if (typeof scheduler.markDone === 'function') scheduler.markDone(peerId, reason);
            } else {
                if (typeof scheduler.markError === 'function') scheduler.markError(peerId, reason);
            }
        }

        if ($btnSendFile && $fileInput) {
            $btnSendFile.addEventListener('click', () => {
                if (selectedIds.size === 0) return;
                $fileInput.value = '';
                $fileInput.click();
            });
            $fileInput.addEventListener('change', () => {
                const files = Array.from($fileInput.files || []);
                if (!files.length) return;
                const targets = Array.from(selectedIds);
                pendingFiles = files;
                const sched = getScheduler();
                if (sched && typeof sched.start === 'function') {
                    sched.start(targets, { fileCount: files.length });
                } else {
                    targets.forEach((pid) => fireEvent('files-selected', { files: files.slice(), to: pid }));
                }
                fireEvent('notify-user', '开始向 ' + targets.length + ' 台设备发送文件');
                exitMode();
            });
        }

        if ($btnSendText) $btnSendText.addEventListener('click', openTextDialog);
        if ($btnCancel) $btnCancel.addEventListener('click', exitMode);
        if ($btnTextCancel) $btnTextCancel.addEventListener('click', closeTextDialog);
        if ($btnTextX) $btnTextX.addEventListener('click', closeTextDialog);
        if ($textDialog) {
            $textDialog.addEventListener('click', (e) => {
                if (e.target === $textDialog) closeTextDialog();
            });
        }
        if ($btnTextSend) {
            $btnTextSend.addEventListener('click', () => {
                const text = ($textInput ? $textInput.value : '').trim();
                if (!text) return;
                const targets = Array.from(selectedIds);
                targets.forEach((pid) => fireEvent('send-text', { to: pid, text: text }));
                fireEvent('notify-user', '已向 ' + targets.length + ' 台设备发送文字');
                exitMode();
            });
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && active) exitMode();
        });

        // 监听对端变化与传输完成释放 3 路并发槽位
        const mo = new MutationObserver(() => {
            syncMultiReadyClass();
            if (active) updateBar();
        });
        mo.observe($peers, { childList: true });
        syncMultiReadyClass();

        Events.on('room-left', exitMode);
        Events.on('peer-left', (e) => {
            selectedIds.delete(e.detail);
            if (scheduler && typeof scheduler.onTargetLeft === 'function') {
                scheduler.onTargetLeft(e.detail);
            }
            if (active) updateBar();
            syncMultiReadyClass();
        });
        Events.on('transfer-progress', (e) => {
            const d = e.detail || {};
            if (scheduler && d.peerId && !d.receiving && typeof scheduler.touchTarget === 'function') {
                scheduler.touchTarget(d.peerId);
            }
        });
        Events.on('batch-queue-updated', (e) => {
            const d = e.detail || {};
            if (d.peerId && d.snapshot && d.snapshot.pendingCount === 0 && !d.snapshot.activeItemId &&
                (d.reason === 'complete' || d.reason === 'fail' || d.reason === 'skip' || d.reason === 'cancel-batch')) {
                releaseSlotIfFinished(d.peerId, d.reason !== 'fail', d.reason);
            }
        });
        Events.on('transfer-reset', (e) => {
            const d = e.detail || {};
            if (d.peerId && !d.itemIsolated) {
                releaseSlotIfFinished(d.peerId, false, d.reason || 'reset');
            }
        });
        Events.on('transfer-state', (e) => {
            const d = e.detail || {};
            if (d.peerId && d.state === 'idle') {
                setTimeout(() => {
                    const pm = window.peersManager || window.__peersManager;
                    const peer = pm && pm.peers && pm.peers[d.peerId];
                    if (peer && (peer._busy || (peer._filesQueue && peer._filesQueue.length > 0))) return;
                    const snap = peer && peer._m3Queue && peer._m3Queue.getPeerSnapshot(d.peerId);
                    if (!snap || (snap.pendingCount === 0 && !snap.activeItemId)) {
                        releaseSlotIfFinished(d.peerId, !d.reason || /完成|成功/.test(d.reason), d.reason || '');
                    }
                }, 90);
            }
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
