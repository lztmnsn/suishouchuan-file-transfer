/* M2_VIRTUAL_PATH_PROXY */
function __v2QueryPathMode(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  var real = root.querySelector('.path-mode');
  if (real) return real;
  var peerEl = root.tagName === 'X-PEER' ? root : (root.closest ? root.closest('x-peer') : null);
  if (!peerEl) return null;
  var peerId = peerEl.id;
  return {
    get value() {
      if (peerEl.dataset && peerEl.dataset.pathMode) return peerEl.dataset.pathMode;
      var pm = window.peersManager && window.peersManager.peers;
      if (pm && peerId && pm[peerId] && pm[peerId]._mode) return pm[peerId]._mode;
      return 'auto';
    },
    set value(v) {
      var m = String(v || 'auto');
      if (peerEl.dataset) peerEl.dataset.pathMode = m;
      this._pendingMode = m;
    },
    dispatchEvent: function (ev) {
      if (ev && ev.type === 'change') {
        var m = this._pendingMode || this.value || 'auto';
        if (peerEl.dataset) peerEl.dataset.pathMode = m;
        if (typeof Events !== 'undefined' && typeof Events.fire === 'function' && peerId) {
          Events.fire('conn-mode-change', { peerId: peerId, mode: m });
        }
      }
      return true;
    }
  };
}
function __v2QueryPathBadge(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  var real = root.querySelector('.path-badge');
  if (real) return real;
  var peerEl = root.tagName === 'X-PEER' ? root : (root.closest ? root.closest('x-peer') : null);
  if (!peerEl) return null;
  var txt = (peerEl.dataset && peerEl.dataset.pathText) ? peerEl.dataset.pathText : '';
  return {
    textContent: txt,
    hidden: !txt,
    className: 'path-badge path-' + ((peerEl.dataset && peerEl.dataset.pathType) || 'unknown')
  };
}

/*
 * 随手传（Suishouchuan）OPT-2B-1 引导交互与统一设备操作面板控制器
 * 职责：
 *   1. 智能空状态卡片：局域网自动发现态 <-> 在房等待态自动切换、快捷按钮委托；
 *   2. 3 步首次微引导：localStorage 记忆收起状态并支持随时重开；
 *   3. 手机/桌面统一设备操作面板（#peerActionSheet）：发文件 / 发照片视频 / 发文字 /
 *      四态连接切换（与 .path-mode 双向同步）/ 连接透视入口预留；
 *   4. 100% 兼容原生 x-peer input[type=file] 直接注入、桌面右键发文字、长按与拖拽。
 */
(function () {
    'use strict';

    const MODE_DESC = {
        auto: '自动择优：同局域网优先直连，跨网自动启用服务器中转',
        lan: '仅局域网直连：强制走内网直连，适合同一 Wi-Fi 最高速传输',
        wan: '优先公网直连：通过 STUN 尝试点对点穿透，不经中转服务器',
        relay: '强制服务器中转：由 TURN 中转兜底，双 4G 或严格防火墙更稳',
    };
    const PATH_LABELS = {
        lan: '局域网直连',
        wan: '公网直连',
        relay: '服务器中转',
    };

    let activePeerId = null;
    let pendingMediaPeerId = null;
    let lastFocusedEl = null;
    let copyResetTimer = null;
    const peerPathCache = new Map();

    function notifyUser(msg) {
        if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
            Events.fire('notify-user', msg);
        }
    }

    async function copyTextSafe(text) {
        if (!text) return false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (err) {
                // 继续走降级复制通道
            }
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.top = '-9999px';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return !!ok;
        } catch (err) {
            return false;
        }
    }

    function getCurrentRoomCode() {
        const leaveBtn = document.getElementById('btnLeaveRoom');
        if (!leaveBtn || leaveBtn.hidden) return '';
        const codeEl = document.getElementById('roomCodeValue');
        if (!codeEl) return '';
        return String(codeEl.textContent || '').trim().toUpperCase();
    }

    function initEmptyStateAndGuide() {
        const card = document.getElementById('emptyStateCard');
        if (!card) return { syncEmptyState: function () {} };

        const statusText = document.getElementById('uxEmptyStatusText');
        const titleEl = document.getElementById('uxEmptyTitle');
        const subEl = document.getElementById('uxEmptySub');
        const roomChip = document.getElementById('uxEmptyRoomChip');
        const roomCodeEl = document.getElementById('uxEmptyRoomCode');
        const btnCopyCode = document.getElementById('btnEmptyCopyCode');

        async function handleCopyRoomCode() {
            const code = getCurrentRoomCode();
            if (!code) return;
            const ok = await copyTextSafe(code);
            if (ok) {
                if (btnCopyCode) {
                    btnCopyCode.classList.add('copied');
                    btnCopyCode.textContent = '已复制 ✓';
                    clearTimeout(copyResetTimer);
                    copyResetTimer = setTimeout(() => {
                        btnCopyCode.classList.remove('copied');
                        btnCopyCode.textContent = '复制房号';
                    }, 1500);
                }
                notifyUser('已复制房间码 ' + code);
            } else {
                notifyUser('复制失败，请手动输入房间码 ' + code);
            }
        }

        if (btnCopyCode) btnCopyCode.addEventListener('click', handleCopyRoomCode);
        if (roomCodeEl) roomCodeEl.addEventListener('click', handleCopyRoomCode);

        function syncEmptyState() {
            const code = getCurrentRoomCode();
            const inRoom = !!code;
            card.dataset.emptyMode = inRoom ? 'room' : 'lan';
            if (statusText) {
                statusText.textContent = inRoom ? '跨网房间已就绪' : '同 Wi-Fi 自动发现中';
            }
            if (titleEl) {
                titleEl.textContent = inRoom ? '等待对方加入' : '在其他设备上打开随手传，即可开始传输';
            }
            if (subEl) {
                subEl.textContent = inRoom
                    ? '让对方扫码或输入以下 6 位房间码'
                    : '同网自动发现，跨网点上方建房或扫码';
            }
            if (roomChip) roomChip.hidden = !inRoom;
            if (roomCodeEl) roomCodeEl.textContent = code;
        }

        const roomBar = document.getElementById('roomBar');
        if (roomBar && typeof MutationObserver !== 'undefined') {
            const obs = new MutationObserver(() => syncEmptyState());
            obs.observe(roomBar, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['hidden'],
            });
        }

        syncEmptyState();
        return { syncEmptyState };
    }

    function initPeerActionSheet() {
        const sheet = document.getElementById('peerActionSheet');
        const panel = document.getElementById('peerActionPanel');
        const peersContainer = document.querySelector('x-peers');
        if (!sheet || !panel || !peersContainer) {
            return {
                openPeerSheet: function () {},
                closePeerSheet: function () {},
                isOpen: function () { return false; },
            };
        }

        const iconUse = document.getElementById('sheetPeerIconUse');
        const nameEl = document.getElementById('sheetPeerName');
        const metaEl = document.getElementById('sheetPeerMeta');
        const pathEl = document.getElementById('sheetPeerPath');
        const btnClose = document.getElementById('btnCloseActionSheet');
        const btnSendFile = document.getElementById('btnSheetSendFile');
        const btnSendMedia = document.getElementById('btnSheetSendMedia');
        const btnSendText = document.getElementById('btnSheetSendText');
        const btnConnDetail = document.getElementById('btnSheetConnDetail');
        const summaryEl = document.getElementById('sheetConnSummary');
        const mediaInput = document.getElementById('uxMediaInput');
        const modePills = Array.from(sheet.querySelectorAll('.ux-mode-pill'));

        function buildSummaryText(peerId, selectedMode) {
            const detail = peerPathCache.get(peerId);
            if (detail && detail.mode && detail.mode !== 'unknown') {
                const label = detail.label || PATH_LABELS[detail.mode] || '已连接';
                const parts = ['当前通道：' + label];
                if (detail.rttMs != null) parts.push('往返延迟 ' + detail.rttMs + ' ms');
                if (detail.protocol) parts.push(detail.protocol);
                return parts.join(' · ') + '；' + (MODE_DESC[selectedMode] || MODE_DESC.auto);
            }
            return MODE_DESC[selectedMode] || MODE_DESC.auto;
        }

        function refreshSheet() {
            if (!activePeerId || sheet.hidden) return;
            const peerEl = document.getElementById(activePeerId);
            if (!peerEl) {
                closePeerSheet();
                notifyUser('目标设备已离线');
                return;
            }
            const peerName = (peerEl.querySelector('.name') && peerEl.querySelector('.name').textContent || '').trim() || '在线设备';
            const deviceName = (peerEl.querySelector('.device-name') && peerEl.querySelector('.device-name').textContent || '').trim();
            const sourceText = (peerEl.querySelector('.status') && peerEl.querySelector('.status').textContent || '').trim();
            const iconHref = (peerEl.querySelector('svg use') && peerEl.querySelector('svg use').getAttribute('xlink:href')) || '#desktop-mac';
            const selectEl = __v2QueryPathMode(peerEl);
            const selectedMode = (selectEl && selectEl.value) || 'auto';
            const badgeEl = __v2QueryPathBadge(peerEl);

            if (iconUse) iconUse.setAttribute('xlink:href', iconHref);
            if (nameEl) nameEl.textContent = peerName;
            if (metaEl) {
                const metaParts = [deviceName, sourceText].filter(Boolean);
                metaEl.textContent = metaParts.length ? metaParts.join(' · ') : '已发现，可立即发送';
            }
            if (pathEl) {
                if (badgeEl && !badgeEl.hidden && badgeEl.textContent.trim()) {
                    pathEl.textContent = badgeEl.textContent.trim();
                    pathEl.className = badgeEl.className;
                    pathEl.hidden = false;
                } else {
                    pathEl.hidden = true;
                }
            }
            modePills.forEach(pill => {
                const isActive = pill.dataset.mode === selectedMode;
                pill.classList.toggle('active', isActive);
                pill.setAttribute('aria-checked', isActive ? 'true' : 'false');
            });
            if (summaryEl) {
                summaryEl.textContent = buildSummaryText(activePeerId, selectedMode);
            }
        }

        function openPeerSheet(peerId, opts) {
            const peerEl = document.getElementById(peerId);
            if (!peerEl) return;
            const sendTextDlg = document.getElementById('sendTextDialog');
            if (sendTextDlg && sendTextDlg.hasAttribute('show')) return;

            lastFocusedEl = document.activeElement;
            activePeerId = peerId;
            sheet.hidden = false;
            refreshSheet();
            requestAnimationFrame(() => {
                sheet.classList.add('open');
            });
            document.body.dataset.uxSheetOpen = '1';

            const focusTarget = (opts && opts.focusConn)
                ? (sheet.querySelector('.ux-mode-pill.active') || btnConnDetail)
                : btnSendFile;
            if (focusTarget && typeof focusTarget.focus === 'function') {
                focusTarget.focus({ preventScroll: true });
            }
        }

        function closePeerSheet() {
            if (sheet.hidden) return;
            sheet.classList.remove('open');
            sheet.hidden = true;
            delete document.body.dataset.uxSheetOpen;
            activePeerId = null;
            if (lastFocusedEl && lastFocusedEl.isConnected && typeof lastFocusedEl.focus === 'function') {
                lastFocusedEl.focus({ preventScroll: true });
            }
            lastFocusedEl = null;
        }

        // 捕获阶段拦截 x-peer 点击：保留原生 input[type=file] 与 .path-mode，点卡片弹统一操作面板
        peersContainer.addEventListener('click', (e) => {
            const target = e.target;
            const peerEl = target && typeof target.closest === 'function' ? target.closest('x-peer') : null;
            if (!peerEl) return;

            if (target.matches && target.matches('input[type="file"]')) return;
            if (target.closest('.path-mode')) return;

            if (target.closest('.path-badge')) {
                e.preventDefault();
                e.stopPropagation();
                if (window.__uxConnCardReady && typeof Events !== 'undefined') {
                    Events.fire('ux-open-conn-card', { peerId: peerEl.id });
                } else {
                    openPeerSheet(peerEl.id, { focusConn: true });
                }
                return;
            }

            e.preventDefault();
            e.stopPropagation();
            openPeerSheet(peerEl.id);
        }, true);

        // 直接操作 .path-mode 时同步刷新面板状态
        peersContainer.addEventListener('change', (e) => {
            if (e.target && e.target.classList && e.target.classList.contains('path-mode')) {
                refreshSheet();
            }
        });

        sheet.addEventListener('click', (e) => {
            if (e.target === sheet) closePeerSheet();
        });
        if (btnClose) btnClose.addEventListener('click', closePeerSheet);

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !sheet.hidden) {
                e.preventDefault();
                closePeerSheet();
            }
        });

        // 拖入文件时自动收起操作面板，避免遮挡磁吸落区
        window.addEventListener('dragenter', () => {
            if (!sheet.hidden) closePeerSheet();
        });

        if (btnSendFile) {
            btnSendFile.addEventListener('click', () => {
                const targetId = activePeerId;
                closePeerSheet();
                const peerEl = targetId ? document.getElementById(targetId) : null;
                const nativeInput = peerEl ? peerEl.querySelector('input[type="file"]') : null;
                if (nativeInput) nativeInput.click();
            });
        }

        if (btnSendMedia && mediaInput) {
            btnSendMedia.addEventListener('click', () => {
                if (!activePeerId) return;
                pendingMediaPeerId = activePeerId;
                mediaInput.value = '';
                mediaInput.click();
            });
            mediaInput.addEventListener('change', () => {
                const files = mediaInput.files;
                const targetId = pendingMediaPeerId || activePeerId;
                pendingMediaPeerId = null;
                if (files && files.length > 0 && targetId && document.getElementById(targetId)) {
                    closePeerSheet();
                    if (typeof Events !== 'undefined') {
                        Events.fire('files-selected', {
                            files: files,
                            to: targetId,
                        });
                    }
                }
                mediaInput.value = '';
            });
        }

        if (btnSendText) {
            btnSendText.addEventListener('click', () => {
                const targetId = activePeerId;
                closePeerSheet();
                if (targetId && typeof Events !== 'undefined') {
                    Events.fire('text-recipient', targetId);
                }
            });
        }

        modePills.forEach(pill => {
            pill.addEventListener('click', () => {
                if (!activePeerId) return;
                const mode = pill.dataset.mode;
                const peerEl = document.getElementById(activePeerId);
                const selectEl = peerEl ? __v2QueryPathMode(peerEl) : null;
                if (selectEl && selectEl.value !== mode) {
                    selectEl.value = mode;
                    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
                }
                refreshSheet();
            });
        });

        if (btnConnDetail) {
            btnConnDetail.addEventListener('click', () => {
                const targetId = activePeerId;
                if (!targetId) return;
                if (window.__uxConnCardReady && typeof Events !== 'undefined') {
                    closePeerSheet();
                    Events.fire('ux-open-conn-card', { peerId: targetId });
                } else if (summaryEl) {
                    const peerEl = document.getElementById(targetId);
                    const selectEl = peerEl ? __v2QueryPathMode(peerEl) : null;
                    const mode = (selectEl && selectEl.value) || 'auto';
                    summaryEl.textContent = buildSummaryText(targetId, mode);
                    notifyUser(summaryEl.textContent);
                }
            });
        }

        if (typeof Events !== 'undefined') {
            Events.on('connection-path', (e) => {
                const detail = e && e.detail;
                if (!detail || !detail.peerId) return;
                peerPathCache.set(detail.peerId, detail);
                if (activePeerId === detail.peerId) refreshSheet();
            });

            Events.on('peer-renamed', (e) => {
                const data = e && e.detail;
                if (data && data.peerId === activePeerId) {
                    setTimeout(refreshSheet, 0);
                }
            });

            Events.on('peer-left', (e) => {
                const peerId = e && e.detail;
                if (peerId) peerPathCache.delete(peerId);
                if (activePeerId && activePeerId === peerId) {
                    closePeerSheet();
                }
            });

            ['peers', 'room-peers-sync'].forEach(evName => {
                Events.on(evName, () => {
                    setTimeout(() => {
                        if (activePeerId && !document.getElementById(activePeerId)) {
                            closePeerSheet();
                        }
                    }, 0);
                });
            });

            Events.on('transfer-state', (e) => {
                const detail = e && e.detail;
                if (detail && (detail.state === 'sending' || detail.state === 'receiving')) {
                    closePeerSheet();
                }
            });
        }

        return {
            openPeerSheet,
            closePeerSheet,
            isOpen: function () { return !sheet.hidden; },
        };
    }

    function boot() {
        const emptyCtrl = initEmptyStateAndGuide();
        const sheetCtrl = initPeerActionSheet();

        window.__uxOpt2Guide = {
            get emptyMode() {
                const card = document.getElementById('emptyStateCard');
                return card ? (card.dataset.emptyMode || 'lan') : 'lan';
            },
            get activePeerId() {
                return activePeerId;
            },
            get sheetOpen() {
                return sheetCtrl.isOpen();
            },
            openPeerSheet: sheetCtrl.openPeerSheet,
            closePeerSheet: sheetCtrl.closePeerSheet,
            syncEmptyState: emptyCtrl.syncEmptyState,
        };
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
