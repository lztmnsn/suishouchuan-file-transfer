/*
 * 随手传（Suishouchuan）V3.0 空状态引导与 2 选轻面板
 * - 空状态：局域网态仅简洁人话；房间态仅多 1 枚主按钮「分享二维码」
 * - 点击设备卡：极简 2 选轻面板（发送文件 / 发送文字），零网络参数与模式切换
 */
(function () {
    'use strict';

    let activePeerId = null;

    function init() {
        const $emptyCard = document.getElementById('emptyStateCard');
        const $emptyTitle = document.getElementById('uxEmptyTitle');
        const $emptySub = document.getElementById('uxEmptySub');
        const $btnEmptyShowQr = document.getElementById('btnEmptyShowQr');

        const $sheet = document.getElementById('peerActionSheet');
        const $sheetIconUse = document.getElementById('sheetPeerIconUse');
        const $sheetName = document.getElementById('sheetPeerName');
        const $btnCloseSheet = document.getElementById('btnCloseActionSheet');
        const $btnSendFile = document.getElementById('btnSheetSendFile');
        const $btnSendText = document.getElementById('btnSheetSendText');
        const $peersContainer = document.querySelector('x-peers');

        function syncEmptyState(inRoom) {
            if (!$emptyCard) return;
            $emptyCard.dataset.emptyMode = inRoom ? 'room' : 'lan';
            if (inRoom) {
                if ($emptyTitle) $emptyTitle.textContent = '房间已就绪';
                if ($emptySub) $emptySub.textContent = '让对方扫码或输入右上角 6 位房间码即可互联';
                if ($btnEmptyShowQr) $btnEmptyShowQr.hidden = false;
            } else {
                if ($emptyTitle) $emptyTitle.textContent = '等待附近设备';
                if ($emptySub) $emptySub.textContent = '同 Wi-Fi 自动发现，跨网可点下方或右上角扫一扫';
                if ($btnEmptyShowQr) $btnEmptyShowQr.hidden = true;
            }
        }

        function openSheet(peerEl) {
            if (!$sheet || !peerEl) return;
            activePeerId = peerEl.id;
            const nameEl = peerEl.querySelector('.name');
            if ($sheetName) $sheetName.textContent = (nameEl && nameEl.textContent.trim()) || '设备';
            const useEl = peerEl.querySelector('x-icon use');
            if ($sheetIconUse && useEl) {
                const href = useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '#desktop-mac';
                $sheetIconUse.setAttribute('xlink:href', href);
            }
            $sheet.hidden = false;
            requestAnimationFrame(() => $sheet.classList.add('open'));
        }

        function closeSheet() {
            if (!$sheet) return;
            $sheet.classList.remove('open');
            setTimeout(() => {
                if (!$sheet.classList.contains('open')) {
                    $sheet.hidden = true;
                    activePeerId = null;
                }
            }, 180);
        }

        if ($btnEmptyShowQr) {
            $btnEmptyShowQr.addEventListener('click', () => {
                if (window.roomController && typeof window.roomController.showQr === 'function') {
                    window.roomController.showQr();
                }
            });
        }

        if ($btnCloseSheet) $btnCloseSheet.addEventListener('click', closeSheet);
        if ($sheet) {
            $sheet.addEventListener('click', (e) => {
                if (e.target === $sheet) closeSheet();
            });
        }

        if ($btnSendFile) {
            $btnSendFile.addEventListener('click', () => {
                const peerId = activePeerId;
                closeSheet();
                if (!peerId) return;
                const peerEl = document.getElementById(peerId);
                const input = peerEl && peerEl.querySelector('input[type="file"]');
                if (input) {
                    input.value = '';
                    input.click();
                }
            });
        }

        if ($btnSendText) {
            $btnSendText.addEventListener('click', () => {
                const peerId = activePeerId;
                closeSheet();
                if (!peerId) return;
                Events.fire('text-recipient', peerId);
            });
        }

        // 点击设备卡片弹出极简 2 选轻面板（不与多选态冲突）
        if ($peersContainer) {
            $peersContainer.addEventListener('click', (e) => {
                if (document.body.classList.contains('v2-fanout-mode')) return;
                if (e.target && e.target.closest('.v3-peer-check')) return;
                if (e.target && e.target.tagName === 'INPUT') return;
                const peerEl = e.target && e.target.closest('x-peer');
                if (!peerEl) return;
                e.preventDefault();
                e.stopPropagation();
                openSheet(peerEl);
            }, true);
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeSheet();
        });

        Events.on('v3-room-state', (e) => {
            const d = e.detail || {};
            syncEmptyState(!!d.inRoom);
            closeSheet();
        });

        Events.on('peer-left', (e) => {
            if (activePeerId && e.detail === activePeerId) closeSheet();
        });

        syncEmptyState(!!(window.roomController && window.roomController._code));
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();

/* V301_EMPTY_ROOM_LINK */
(function bindV301EmptyRoomLink() {
  function syncEmptyLink() {
    var card = document.getElementById('emptyStateCard');
    var btn = document.getElementById('btnEmptyOpenRoom');
    if (!card || !btn) return;
    btn.hidden = card.dataset.emptyMode === 'room';
  }
  function wire() {
    var btn = document.getElementById('btnEmptyOpenRoom');
    if (btn && !btn.__v301Bound) {
      btn.__v301Bound = true;
      btn.addEventListener('click', function () {
        var trigger = document.getElementById('__v31_removed_room_btn__');
        if (trigger && !trigger.hidden) trigger.click();
      });
    }
    var card = document.getElementById('emptyStateCard');
    if (card && !card.__v301Observed && typeof MutationObserver === 'function') {
      card.__v301Observed = true;
      new MutationObserver(syncEmptyLink).observe(card, { attributes: true, attributeFilter: ['data-empty-mode'] });
    }
    syncEmptyLink();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wire);
  } else {
    wire();
  }
})();
