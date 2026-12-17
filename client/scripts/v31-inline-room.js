/*
 * Suishouchuan v3.1.0 — Inline Room Invitation Card & Zero-Duplication UX Controller
 * Responsibilities:
 *   1. Drive #v3InlineRoomCard in-stage (0-click pure white QR, 6-char code, share link, copy, leave).
 *   2. Auto-collapse via CSS Grid when >=1 remote peer joins; preserve manual toggle state across heartbeats.
 *   3. Enforce strict 4-state exclusivity (header 3 icons in LAN vs 2 icons in room; LAN >=1 peer bottom link).
 *   4. Wire #btnEmptyOpenRoom & #btnPeersOpenRoom directly to window.roomController.openRoomModal().
 *   5. Add backdrop click & Escape close to #qrScanModal (delegating to #btnScanQrClose for clean stopCamera).
 *   6. Keep <meta name="theme-color"> synced to #090B10 (dark) / #F6F7FA (light) with smooth theme switch.
 */
(function (global) {
    'use strict';

    const THEME_LIGHT_COLOR = '#F6F7FA';
    const THEME_DARK_COLOR = '#090B10';
    const EMPTY_LAN_SUB = '同 Wi-Fi 自动发现，跨网可点下方或右上角扫一扫';

    function computeLayoutState(input) {
        const inRoom = !!(input && input.inRoom && input.code);
        const memberCount = Math.max(1, Number((input && input.memberCount) || 1));
        const domPeerCount = Math.max(0, Number((input && input.domPeerCount) || 0));
        const hasPeers = memberCount > 1 || domPeerCount > 0;
        const manualExpanded = input ? input.manualExpanded : null;
        if (!inRoom) {
            return {
                inRoom: false,
                hasPeers: domPeerCount > 0,
                expanded: false,
                showHeaderScan: true,
                showInlineCard: false,
                showLanBottomLink: domPeerCount > 0,
                showEmptyCard: domPeerCount === 0
            };
        }
        const expanded = hasPeers ? (manualExpanded === true) : true;
        return {
            inRoom: true,
            hasPeers: hasPeers,
            expanded: expanded,
            showHeaderScan: false,
            showInlineCard: true,
            showLanBottomLink: false,
            showEmptyCard: false
        };
    }

    function fallbackCopyText(text) {
        return new Promise(function (resolve, reject) {
            if (global.navigator && global.navigator.clipboard && typeof global.navigator.clipboard.writeText === 'function') {
                global.navigator.clipboard.writeText(text).then(resolve, function () {
                    legacyExecCopy(text) ? resolve() : reject(new Error('copy_failed'));
                });
                return;
            }
            legacyExecCopy(text) ? resolve() : reject(new Error('copy_failed'));
        });
    }

    function legacyExecCopy(text) {
        try {
            const ta = global.document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', 'readonly');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            ta.style.pointerEvents = 'none';
            global.document.body.appendChild(ta);
            ta.select();
            const ok = global.document.execCommand('copy');
            global.document.body.removeChild(ta);
            return !!ok;
        } catch (_) {
            return false;
        }
    }

    function formatCountdown(remainMs) {
        const sec = Math.max(0, Math.ceil(remainMs / 1000));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }

    function initInlineRoomController() {
        const doc = global.document;
        if (!doc || !doc.body) return null;

        const card = doc.getElementById('v3InlineRoomCard');
        const headerCodeEl = doc.getElementById('inlineRoomHeaderCode');
        const memberCountEl = doc.getElementById('inlineRoomMemberCount');
        const countdownEl = doc.getElementById('inlineRoomCountdown');
        const toggleBtn = doc.getElementById('btnInlineToggleQr');
        const toggleLabel = doc.getElementById('inlineToggleLabel');
        const leaveTopBtn = doc.getElementById('btnInlineLeaveRoom');
        const leaveBottomBtn = doc.getElementById('btnInlineLeaveBottom');
        const qrImg = doc.getElementById('inlineQrImage');
        const codeSlots = doc.getElementById('inlineRoomCodeSlots');
        const urlRow = doc.getElementById('inlineShareUrlRow');
        const urlText = doc.getElementById('inlineShareUrlText');
        const copyLinkBtn = doc.getElementById('btnInlineCopyLink');
        const copyCodeBtn = doc.getElementById('btnInlineCopyCode');
        const scanBtn = doc.getElementById('btnScanQr');
        const emptyOpenBtn = doc.getElementById('btnEmptyOpenRoom');
        const peersOpenBtn = doc.getElementById('btnPeersOpenRoom');
        const emptySubEl = doc.getElementById('uxEmptySub');
        const peersContainer = doc.querySelector('x-peers');
        const themeToggleBtn = doc.getElementById('btnThemeToggle');

        const state = {
            inRoom: false,
            code: '',
            memberCount: 1,
            maxPeers: 100,
            expiresAt: null,
            clockOffsetMs: 0,
            lastQrCode: '',
            lastSlotsCode: '',
            manualExpanded: null,
            countdownTimer: null
        };

        function getDomPeerCount() {
            return peersContainer ? peersContainer.querySelectorAll('x-peer').length : 0;
        }

        function stopCountdown() {
            if (state.countdownTimer) {
                global.clearInterval(state.countdownTimer);
                state.countdownTimer = null;
            }
        }

        function updateCountdownText() {
            if (!countdownEl) return;
            const hasPeers = state.memberCount > 1 || getDomPeerCount() > 0;
            if (!state.inRoom || hasPeers || !state.expiresAt) {
                countdownEl.hidden = true;
                countdownEl.textContent = '';
                stopCountdown();
                return;
            }
            const nowServer = Date.now() + state.clockOffsetMs;
            const remain = Math.max(0, state.expiresAt - nowServer);
            countdownEl.hidden = false;
            countdownEl.textContent = formatCountdown(remain);
            if (remain <= 0) stopCountdown();
        }

        function startCountdown() {
            stopCountdown();
            updateCountdownText();
            const hasPeers = state.memberCount > 1 || getDomPeerCount() > 0;
            if (state.inRoom && !hasPeers && state.expiresAt) {
                state.countdownTimer = global.setInterval(updateCountdownText, 1000);
            }
        }

        function renderCodeSlots(code) {
            if (!codeSlots || state.lastSlotsCode === code) return;
            codeSlots.textContent = '';
            codeSlots.setAttribute('data-room-code', code);
            for (let i = 0; i < code.length; i++) {
                const span = doc.createElement('span');
                span.className = 'v3-inline-code-char' + (i === 2 ? ' is-gap' : '');
                span.textContent = code.charAt(i);
                codeSlots.appendChild(span);
            }
            state.lastSlotsCode = code;
        }

        function renderQr(code, shareUrl) {
            if (!qrImg || !code || state.lastQrCode === code) return;
            if (typeof global.qrcode === 'function') {
                const qr = global.qrcode(0, 'M');
                qr.addData(shareUrl);
                qr.make();
                qrImg.src = qr.createDataURL(8, 32);
                qrImg.alt = '房间 ' + code + ' 二维码';
                state.lastQrCode = code;
            }
        }

        function syncFromController() {
            const rc = global.roomController;
            if (!rc) return;
            const rcCode = rc._code ? String(rc._code).trim().toUpperCase() : '';
            if (rcCode) {
                if (rcCode !== state.code) {
                    state.manualExpanded = null;
                    state.lastQrCode = '';
                    state.lastSlotsCode = '';
                }
                state.inRoom = true;
                state.code = rcCode;
                if (typeof rc._memberCount === 'number' && rc._memberCount >= 1) {
                    state.memberCount = rc._memberCount;
                }
                if (typeof rc._maxPeers === 'number' && rc._maxPeers > 0) {
                    state.maxPeers = rc._maxPeers;
                }
                if (typeof rc._expiresAt === 'number' || rc._expiresAt === null) {
                    state.expiresAt = rc._expiresAt;
                }
            } else if (state.inRoom && rc._code === null) {
                state.inRoom = false;
                state.code = '';
                state.memberCount = 1;
                state.expiresAt = null;
                state.manualExpanded = null;
                state.lastQrCode = '';
                state.lastSlotsCode = '';
            }
        }

        function render() {
            const domPeers = getDomPeerCount();
            if (state.inRoom && state.memberCount <= 1 && domPeers === 0) {
                state.manualExpanded = null;
            }
            const layout = computeLayoutState({
                inRoom: state.inRoom,
                code: state.code,
                memberCount: state.memberCount,
                domPeerCount: domPeers,
                manualExpanded: state.manualExpanded
            });

            doc.body.classList.toggle('v3-in-room', layout.inRoom);
            if (scanBtn) scanBtn.hidden = !layout.showHeaderScan;

            if (!layout.inRoom) {
                if (card) {
                    card.hidden = true;
                    card.classList.remove('is-collapsed');
                    card.dataset.hasPeers = '0';
                    card.dataset.roomState = 'hidden';
                }
                stopCountdown();
                if (emptySubEl) {
                    emptySubEl.textContent = EMPTY_LAN_SUB;
                }
                return layout;
            }

            const shareUrl = global.location.origin + '/?room=' + state.code;
            const displayMembers = Math.max(state.memberCount, domPeers + 1);

            if (card) {
                card.hidden = false;
                card.dataset.hasPeers = layout.hasPeers ? '1' : '0';
                card.dataset.roomState = layout.expanded ? 'expanded' : 'collapsed';
                card.classList.toggle('is-collapsed', !layout.expanded);
            }
            if (headerCodeEl) headerCodeEl.textContent = state.code;
            if (memberCountEl) memberCountEl.textContent = displayMembers + ' / ' + state.maxPeers + ' 人';
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', layout.expanded ? 'true' : 'false');
            if (toggleLabel) toggleLabel.textContent = layout.expanded ? '收起邀请码' : '展开邀请码';
            if (urlText) {
                urlText.textContent = shareUrl;
                urlText.title = shareUrl;
            }

            renderCodeSlots(state.code);
            renderQr(state.code, shareUrl);
            startCountdown();
            return layout;
        }

        function flashCopied(el, defaultLabel, copiedLabel) {
            if (!el) return;
            el.classList.add('is-copied');
            if (copiedLabel) el.textContent = copiedLabel;
            if (el._copyTimer) global.clearTimeout(el._copyTimer);
            el._copyTimer = global.setTimeout(function () {
                el.classList.remove('is-copied');
                if (defaultLabel) el.textContent = defaultLabel;
            }, 1600);
        }

        function notify(msg) {
            if (global.Events && typeof global.Events.fire === 'function') {
                global.Events.fire('notify-user', msg);
            }
        }

        function copyRoomCode() {
            if (!state.code) return;
            fallbackCopyText(state.code).then(function () {
                flashCopied(codeSlots);
                flashCopied(copyCodeBtn, '复制房号', '已复制房号');
                notify('已复制房间码 ' + state.code);
            }).catch(function () {
                notify('复制失败，请手动抄写房间码 ' + state.code);
            });
        }

        function copyRoomLink() {
            if (!state.code) return;
            const shareUrl = global.location.origin + '/?room=' + state.code;
            fallbackCopyText(shareUrl).then(function () {
                flashCopied(copyLinkBtn, '复制链接', '已复制链接');
                notify('已复制房间链接');
            }).catch(function () {
                notify('复制链接失败');
            });
        }

        function openRoomModalDirect(e) {
            if (e) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
            if (global.roomController && typeof global.roomController.openRoomModal === 'function') {
                global.roomController.openRoomModal(false);
                return;
            }
            const modal = doc.getElementById('v3RoomModal');
            if (modal) {
                modal.hidden = false;
                modal.classList.add('open');
            }
        }

        function triggerLeaveRoom() {
            const rc = global.roomController;
            if (!rc || !state.inRoom) return;
            const domPeers = getDomPeerCount();
            const hasPeers = state.memberCount > 1 || domPeers > 0;
            const dock = doc.getElementById('v2TransferDock');
            const activeTransfer = !!(dock && !dock.hidden && dock.querySelector('.v2-task-card, .v2-batch-card'));
            if (hasPeers || activeTransfer) {
                const modal = doc.getElementById('v3LeaveConfirmModal');
                const text = doc.getElementById('v3LeaveConfirmText');
                if (text) {
                    text.textContent = activeTransfer
                        ? '当前有正在进行的传输，退出房间会中断传输并返回局域网模式。'
                        : '房间内还有其他设备在线，退出后将断开当前跨网连接并返回局域网模式。';
                }
                if (modal) {
                    modal.hidden = false;
                    modal.classList.add('open');
                    return;
                }
            }
            if (typeof rc.leaveRoom === 'function') {
                rc.leaveRoom();
            } else if (rc._server && typeof rc._server.sendRoomLeave === 'function') {
                rc._server.sendRoomLeave();
            }
        }

        function syncThemeColorMeta() {
            const meta = doc.querySelector('meta[name="theme-color"]');
            if (!meta) return;
            const explicit = doc.documentElement.getAttribute('data-theme');
            const prefersDark = !!(global.matchMedia && global.matchMedia('(prefers-color-scheme: dark)').matches);
            const isDark = explicit === 'dark' || (!explicit && prefersDark);
            meta.setAttribute('content', isDark ? THEME_DARK_COLOR : THEME_LIGHT_COLOR);
        }

        /* Wire direct interactions */
        if (emptyOpenBtn) emptyOpenBtn.addEventListener('click', openRoomModalDirect, true);
        if (peersOpenBtn) peersOpenBtn.addEventListener('click', openRoomModalDirect, true);
        if (toggleBtn) {
            toggleBtn.addEventListener('click', function () {
                const currentlyExpanded = card && card.dataset.roomState === 'expanded';
                state.manualExpanded = !currentlyExpanded;
                render();
            });
        }
        if (copyLinkBtn) copyLinkBtn.addEventListener('click', copyRoomLink);
        if (urlRow) urlRow.addEventListener('click', copyRoomLink);
        if (copyCodeBtn) copyCodeBtn.addEventListener('click', copyRoomCode);
        if (codeSlots) codeSlots.addEventListener('click', copyRoomCode);
        if (headerCodeEl) headerCodeEl.addEventListener('click', copyRoomCode);
        if (leaveTopBtn) leaveTopBtn.addEventListener('click', triggerLeaveRoom);
        if (leaveBottomBtn) leaveBottomBtn.addEventListener('click', triggerLeaveRoom);

        /* Scan modal backdrop click & Escape close */
        const scanModal = doc.getElementById('qrScanModal');
        if (scanModal) {
            const bg = scanModal.querySelector('x-background');
            if (bg) {
                bg.addEventListener('click', function (e) {
                    if (e.target === bg) {
                        const closeBtn = doc.getElementById('btnScanQrClose');
                        if (closeBtn) closeBtn.click();
                    }
                });
            }
            doc.addEventListener('keydown', function (e) {
                if (e.key === 'Escape' && scanModal.hasAttribute('show')) {
                    const closeBtn = doc.getElementById('btnScanQrClose');
                    if (closeBtn) closeBtn.click();
                }
            });
        }

        /* Smooth theme switch animation & theme-color sync */
        if (themeToggleBtn) {
            themeToggleBtn.addEventListener('click', function () {
                doc.documentElement.classList.add('v3-theme-animating');
                global.setTimeout(syncThemeColorMeta, 0);
                global.setTimeout(function () {
                    doc.documentElement.classList.remove('v3-theme-animating');
                }, 300);
            });
        }
        if (typeof global.MutationObserver === 'function') {
            new global.MutationObserver(syncThemeColorMeta).observe(doc.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme']
            });
            if (peersContainer) {
                new global.MutationObserver(function () {
                    render();
                }).observe(peersContainer, { childList: true });
            }
        }
        syncThemeColorMeta();

        /* Subscribe to Events bus */
        if (global.Events && typeof global.Events.on === 'function') {
            global.Events.on('room-joined', function (e) {
                const d = (e && e.detail) || {};
                const code = d.code ? String(d.code).trim().toUpperCase() : '';
                if (!code) return;
                if (code !== state.code) {
                    state.manualExpanded = null;
                    state.lastQrCode = '';
                    state.lastSlotsCode = '';
                }
                state.inRoom = true;
                state.code = code;
                state.memberCount = Math.max(1, Number(d.memberCount || (Array.isArray(d.peers) ? d.peers.length + 1 : 1)));
                state.maxPeers = Number(d.maxPeers || state.maxPeers || 100);
                state.expiresAt = typeof d.expiresAt === 'number' ? d.expiresAt : null;
                if (typeof d.serverNow === 'number') {
                    state.clockOffsetMs = d.serverNow - Date.now();
                }
                render();
            });

            global.Events.on('room-members', function (e) {
                const d = (e && e.detail) || {};
                if (!state.inRoom) syncFromController();
                if (typeof d.memberCount === 'number' && d.memberCount >= 1) {
                    state.memberCount = d.memberCount;
                }
                if (typeof d.maxPeers === 'number' && d.maxPeers > 0) {
                    state.maxPeers = d.maxPeers;
                }
                if (typeof d.expiresAt === 'number' || d.expiresAt === null) {
                    state.expiresAt = d.expiresAt;
                }
                if (typeof d.serverNow === 'number') {
                    state.clockOffsetMs = d.serverNow - Date.now();
                }
                render();
            });

            global.Events.on('room-left', function () {
                state.inRoom = false;
                state.code = '';
                state.memberCount = 1;
                state.expiresAt = null;
                state.manualExpanded = null;
                state.lastQrCode = '';
                state.lastSlotsCode = '';
                render();
            });

            ['peers', 'room-peers-sync', 'peer-joined', 'peer-left'].forEach(function (evName) {
                global.Events.on(evName, function () {
                    global.setTimeout(render, 0);
                });
            });
        }

        /* Hook roomController._render cleanly */
        function hookRoomController() {
            const rc = global.roomController;
            if (!rc || rc.__v31InlineHooked) return;
            rc.__v31InlineHooked = true;
            if (typeof rc._render === 'function') {
                const origRender = rc._render.bind(rc);
                rc._render = function () {
                    const ret = origRender();
                    syncFromController();
                    render();
                    return ret;
                };
            }
            syncFromController();
            render();
        }

        hookRoomController();
        global.setTimeout(hookRoomController, 80);

        const api = {
            computeLayoutState: computeLayoutState,
            getState: function () { return Object.assign({}, state, { domPeers: getDomPeerCount() }); },
            render: render,
            triggerLeaveRoom: triggerLeaveRoom
        };
        global.__v31InlineRoom = api;
        return api;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { computeLayoutState: computeLayoutState, formatCountdown: formatCountdown };
    }

    if (global.document) {
        if (global.document.readyState === 'loading') {
            global.document.addEventListener('DOMContentLoaded', initInlineRoomController);
        } else {
            initInlineRoomController();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
