/*
 * 随手传（Suishouchuan）跨网房间与本机昵称控制器（V3.0 极简重构）
 * - 严格互斥顶栏状态：在房内 100% 隐藏创建/加入/扫码入口
 * - 退房防误触确认（>1人或传输中）
 * - 切房防错乱守卫（已在其他房间时先干净退房再入新房）
 * - 上次活跃房间轻提示收口至「跨网房间」弹窗底部
 */
(function () {
    'use strict';

    const ROOM_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    const ROOM_CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
    const LAST_ROOM_STORAGE_KEY = 'suishouchuan_last_room';
    const PREFERRED_NAME_STORAGE_KEY = 'suishouchuan_preferred_name';
    const LAST_ROOM_TTL_MS = 30 * 60 * 1000;

    function normalizeCode(raw) {
        if (typeof raw !== 'string') return '';
        let out = '';
        const up = raw.toUpperCase();
        for (let i = 0; i < up.length && out.length < 6; i++) {
            if (ROOM_ALPHABET.includes(up[i])) out += up[i];
        }
        return out;
    }

    function readLastRoom() {
        try {
            const raw = localStorage.getItem(LAST_ROOM_STORAGE_KEY);
            if (!raw) return null;
            const data = JSON.parse(raw);
            if (!data || !ROOM_CODE_RE.test(data.code)) return null;
            if (data.expiresAt && Date.now() >= data.expiresAt) {
                localStorage.removeItem(LAST_ROOM_STORAGE_KEY);
                return null;
            }
            if (Date.now() - (data.savedAt || 0) > LAST_ROOM_TTL_MS) {
                localStorage.removeItem(LAST_ROOM_STORAGE_KEY);
                return null;
            }
            return data;
        } catch (e) {
            return null;
        }
    }

    function saveLastRoom(code, expiresAt) {
        try {
            localStorage.setItem(LAST_ROOM_STORAGE_KEY, JSON.stringify({
                code: code,
                savedAt: Date.now(),
                expiresAt: expiresAt || null
            }));
        } catch (e) { /* ignore */ }
    }

    function clearLastRoom() {
        try { localStorage.removeItem(LAST_ROOM_STORAGE_KEY); } catch (e) { /* ignore */ }
    }

    function stripRoomQueryFromUrl() {
        try {
            const url = new URL(location.href);
            if (url.searchParams.has('room')) {
                url.searchParams.delete('room');
                history.replaceState(null, '', url.pathname + url.search + url.hash);
            }
        } catch (e) { /* ignore */ }
    }

    function copyTextSafe(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
        }
        return fallbackCopy(text);
    }

    function fallbackCopy(text) {
        return new Promise((resolve) => {
            try {
                const ta = document.createElement('textarea');
                ta.value = text;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.focus();
                ta.select();
                document.execCommand('copy');
                ta.remove();
            } catch (e) { /* ignore */ }
            resolve();
        });
    }

    function formatCountdown(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }

    class RoomController {
        constructor(server) {
            this._server = server || window.serverConnection;
            this._code = null;
            this._expiresAt = null;
            this._memberCount = 1;
            this._maxPeers = 100;
            this._ownerPeerId = null;
            this._countdownTimer = null;
            this._pendingJoinCode = null;
            this._switchPendingCode = null;
            this._scheduler = (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared) || null;

            this.$btnOpenRoomModal = document.getElementById('btnOpenRoomModal');
            this.$btnRoomPill = document.getElementById('btnRoomPill');
            this.$roomCodeValue = document.getElementById('roomCodeValue');
            this.$roomMemberCount = document.getElementById('roomMemberCount');
            this.$roomCountdown = document.getElementById('roomCountdown');
            this.$btnLeaveRoom = document.getElementById('btnLeaveRoom');

            this.$roomModal = document.getElementById('v3RoomModal');
            this.$btnCloseRoomModal = document.getElementById('btnCloseRoomModal');
            this.$btnCreateRoom = document.getElementById('btnCreateRoom');
            this.$roomCodeInput = document.getElementById('roomCodeInput');
            this.$btnJoinConfirm = document.getElementById('btnJoinConfirm');
            this.$btnScanQr = document.getElementById('btnScanQr');

            this.$rejoinBanner = document.getElementById('rejoinBanner');
            this.$rejoinRoomCode = document.getElementById('rejoinRoomCode');
            this.$rejoinRoomBtn = document.getElementById('rejoinRoomBtn');
            this.$dismissRejoinBtn = document.getElementById('dismissRejoinBtn');

            this.$leaveConfirmModal = document.getElementById('v3LeaveConfirmModal');
            this.$leaveConfirmText = document.getElementById('v3LeaveConfirmText');
            this.$btnLeaveConfirmCancel = document.getElementById('btnLeaveConfirmCancel');
            this.$btnLeaveConfirmOk = document.getElementById('btnLeaveConfirmOk');
            this.$btnLeaveConfirmX = document.getElementById('btnLeaveConfirmX');

            this.$qrDialog = document.getElementById('qrDialog');
            this.$qrMeta = document.getElementById('v3QrMeta');
            this.$qrCodeDisplay = document.getElementById('v3QrCodeDisplay');
            this.$qrImage = document.getElementById('qrImage');
            this.$btnCloseQrDialog = document.getElementById('btnCloseQrDialog');
            this.$btnCopyLink = document.getElementById('btnCopyLink');
            this.$btnCopyCode = document.getElementById('btnCopyCode');

            this.$btnRenameSelf = document.getElementById('btnRenameSelf');
            this.$renameDialog = document.getElementById('renameDialog');
            this.$renameForm = document.getElementById('renameForm');
            this.$renameInput = document.getElementById('renameInput');
            this.$renameResetBtn = document.getElementById('renameResetBtn');
            this.$renameCancelBtn = document.getElementById('renameCancelBtn');

            this._bindUi();
            this._bindEvents();
            this._render();
            this._handleUrlRoom();
            this._probeLastRoomForModal();
        }

        _bindUi() {
            if (this.$btnOpenRoomModal) {
                this.$btnOpenRoomModal.addEventListener('click', () => this.openRoomModal());
            }
            if (this.$btnCloseRoomModal) {
                this.$btnCloseRoomModal.addEventListener('click', () => this.closeRoomModal());
            }
            if (this.$roomModal) {
                this.$roomModal.addEventListener('click', (e) => {
                    if (e.target === this.$roomModal) this.closeRoomModal();
                });
            }
            if (this.$btnCreateRoom) {
                this.$btnCreateRoom.addEventListener('click', () => {
                    if (this._code) return;
                    this.closeRoomModal();
                    if (!this._server || !this._server.sendRoomCreate()) {
                        Events.fire('notify-user', '尚未连接服务器，请稍后再试');
                    }
                });
            }
            if (this.$roomCodeInput) {
                this.$roomCodeInput.addEventListener('input', () => {
                    const clean = normalizeCode(this.$roomCodeInput.value);
                    if (this.$roomCodeInput.value !== clean) {
                        this.$roomCodeInput.value = clean;
                    }
                });
                this.$roomCodeInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        this._submitJoinInput();
                    }
                });
            }
            if (this.$btnJoinConfirm) {
                this.$btnJoinConfirm.addEventListener('click', () => this._submitJoinInput());
            }
            if (this.$rejoinRoomBtn) {
                this.$rejoinRoomBtn.addEventListener('click', () => {
                    const last = readLastRoom();
                    if (!last) return;
                    this.closeRoomModal();
                    this.joinByCode(last.code, true);
                });
            }
            if (this.$dismissRejoinBtn) {
                this.$dismissRejoinBtn.addEventListener('click', () => {
                    clearLastRoom();
                    if (this.$rejoinBanner) this.$rejoinBanner.hidden = true;
                });
            }
            if (this.$btnRoomPill) {
                this.$btnRoomPill.addEventListener('click', () => this.showQr());
            }
            if (this.$btnLeaveRoom) {
                this.$btnLeaveRoom.addEventListener('click', () => this._requestLeaveRoom());
            }
            if (this.$btnLeaveConfirmCancel) {
                this.$btnLeaveConfirmCancel.addEventListener('click', () => this._closeLeaveConfirm());
            }
            if (this.$btnLeaveConfirmX) {
                this.$btnLeaveConfirmX.addEventListener('click', () => this._closeLeaveConfirm());
            }
            if (this.$leaveConfirmModal) {
                this.$leaveConfirmModal.addEventListener('click', (e) => {
                    if (e.target === this.$leaveConfirmModal) this._closeLeaveConfirm();
                });
            }
            if (this.$btnLeaveConfirmOk) {
                this.$btnLeaveConfirmOk.addEventListener('click', () => {
                    this._closeLeaveConfirm();
                    this.leaveRoom();
                });
            }
            if (this.$btnCloseQrDialog) {
                this.$btnCloseQrDialog.addEventListener('click', () => this.hideQr());
            }
            if (this.$qrDialog) {
                const bg = this.$qrDialog.querySelector('x-background');
                if (bg) {
                    bg.addEventListener('click', (e) => {
                        if (e.target === bg) this.hideQr();
                    });
                }
            }
            if (this.$btnCopyLink) {
                this.$btnCopyLink.addEventListener('click', () => this.copyInviteLink());
            }
            if (this.$btnCopyCode) {
                this.$btnCopyCode.addEventListener('click', () => this.copyRoomCode());
            }
            if (this.$qrCodeDisplay) {
                this.$qrCodeDisplay.addEventListener('click', () => this.copyRoomCode());
            }
            if (this.$btnRenameSelf) {
                this.$btnRenameSelf.addEventListener('click', () => this._openRenameDialog());
            }
            if (this.$renameCancelBtn) {
                this.$renameCancelBtn.addEventListener('click', () => this._closeRenameDialog());
            }
            if (this.$renameResetBtn) {
                this.$renameResetBtn.addEventListener('click', () => {
                    try { localStorage.removeItem(PREFERRED_NAME_STORAGE_KEY); } catch (e) { /* ignore */ }
                    Events.fire('set-display-name', { name: '' });
                    this._closeRenameDialog();
                });
            }
            if (this.$renameForm) {
                this.$renameForm.addEventListener('submit', (e) => {
                    e.preventDefault();
                    const raw = this.$renameInput ? this.$renameInput.value.trim() : '';
                    if (typeof this._applyRename === 'function') {
                        this._applyRename(raw);
                    } else {
                        try {
                            if (raw) localStorage.setItem(PREFERRED_NAME_STORAGE_KEY, raw);
                            else localStorage.removeItem(PREFERRED_NAME_STORAGE_KEY);
                        } catch (err) { /* ignore */ }
                        Events.fire('set-display-name', { name: raw });
                        this._closeRenameDialog();
                    }
                });
            }
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    this.closeRoomModal();
                    this._closeLeaveConfirm();
                    this.hideQr();
                }
            });
        }

        _bindEvents() {
            Events.on('room-joined', (e) => this._onRoomJoined(e.detail));
            Events.on('room-members', (e) => this._onRoomMembers(e.detail));
            Events.on('room-left', (e) => this._onRoomLeft(e.detail));
            Events.on('room-error', (e) => this._onRoomError(e.detail));
            Events.on('ws-open', () => this._flushPendingJoin());
            Events.on('file-received', () => this.hideQr());
            Events.on('text-received', () => this.hideQr());
        }

        openRoomModal(focusInput) {
            if (this._code) return; // 房内禁止打开创建/加入/扫码弹窗
            if (!this.$roomModal) return;
            this.$roomModal.hidden = false;
            requestAnimationFrame(() => this.$roomModal.classList.add('open'));
            this._probeLastRoomForModal();
            if (focusInput && this.$roomCodeInput) {
                setTimeout(() => this.$roomCodeInput.focus(), 80);
            }
        }

        closeRoomModal() {
            if (!this.$roomModal) return;
            this.$roomModal.classList.remove('open');
            setTimeout(() => {
                if (!this.$roomModal.classList.contains('open')) {
                    this.$roomModal.hidden = true;
                }
            }, 180);
        }

        _submitJoinInput() {
            if (this._code) return;
            const code = normalizeCode(this.$roomCodeInput ? this.$roomCodeInput.value : '');
            if (!ROOM_CODE_RE.test(code)) {
                Events.fire('notify-user', '请输入 6 位有效房间码');
                if (this.$roomCodeInput) this.$roomCodeInput.focus();
                return;
            }
            this.closeRoomModal();
            this.joinByCode(code, true);
        }

        joinByCode(rawCode, isManual) {
            const code = normalizeCode(rawCode);
            if (!ROOM_CODE_RE.test(code)) {
                Events.fire('notify-user', '房间码格式无效');
                return;
            }
            if (this._code && this._code === code) {
                Events.fire('notify-user', '已在房间 ' + code + ' 中');
                return;
            }
            // 已在另一房间时：先干净退房再入新房，杜绝状态错乱
            if (this._code && this._code !== code) {
                if (this._hasActiveTransfer()) {
                    Events.fire('notify-user', '当前正在传输中，请先完成或取消传输后再切换房间');
                    return;
                }
                this._switchPendingCode = code;
                this._server.sendRoomLeave();
                return;
            }
            this._dispatchJoin(code, isManual ? 'room' : 'url');
        }

        _dispatchJoin(code, source) {
            if (!this._server) return;
            if (this._scheduler) {
                if (source === 'room') {
                    this._scheduler.allowManualJoin(code);
                }
                const res = this._scheduler.scheduleJoin(code, source || 'room', (c) => this._server.sendRoomJoin(c));
                if (res && !res.dispatched && res.reason === 'transport_not_ready') {
                    this._pendingJoinCode = code;
                }
            } else {
                if (!this._server.sendRoomJoin(code)) {
                    this._pendingJoinCode = code;
                }
            }
        }

        _hasActiveTransfer() {
            try {
                if (this._server && typeof this._server._hasActiveTransfer === 'function' && this._server._hasActiveTransfer()) {
                    return true;
                }
                if (window.v2TransferTracker && window.v2TransferTracker.getActiveCount() > 0) {
                    return true;
                }
            } catch (e) { /* ignore */ }
            return false;
        }

        _requestLeaveRoom() {
            if (!this._code) return;
            const busy = this._hasActiveTransfer();
            if (busy || this._memberCount > 1) {
                if (this.$leaveConfirmText) {
                    this.$leaveConfirmText.textContent = busy
                        ? '当前有传输正在进行，退出房间将中断传输。'
                        : '当前房间共有 ' + this._memberCount + ' 台设备，退出后将断开连接。';
                }
                if (this.$leaveConfirmModal) {
                    this.$leaveConfirmModal.hidden = false;
                    requestAnimationFrame(() => this.$leaveConfirmModal.classList.add('open'));
                }
                return;
            }
            this.leaveRoom();
        }

        _closeLeaveConfirm() {
            if (!this.$leaveConfirmModal) return;
            this.$leaveConfirmModal.classList.remove('open');
            setTimeout(() => {
                if (!this.$leaveConfirmModal.classList.contains('open')) {
                    this.$leaveConfirmModal.hidden = true;
                }
            }, 180);
        }

        leaveRoom() {
            if (!this._code) return;
            this.hideQr();
            this._switchPendingCode = null;
            clearLastRoom();
            this._server.sendRoomLeave();
        }

        showQr() {
            if (!this._code || !this.$qrDialog || !this.$qrImage) return;
            const link = location.origin + '/?room=' + this._code;
            try {
                const qr = window.qrcode(0, 'M');
                qr.addData(link);
                qr.make();
                // ISO/IEC 18004 严格 4 模块纯白静区（8px * 4 = 32px）
                this.$qrImage.src = qr.createDataURL(8, 32);
            } catch (e) { /* ignore */ }
            if (this.$qrCodeDisplay) {
                this.$qrCodeDisplay.textContent = this._code.split('').join(' ');
            }
            this._updateQrMeta();
            this.$qrDialog.setAttribute('show', '1');
        }

        hideQr() {
            if (this.$qrDialog) this.$qrDialog.removeAttribute('show');
        }

        copyInviteLink() {
            if (!this._code) return;
            const link = location.origin + '/?room=' + this._code;
            copyTextSafe(link).then(() => Events.fire('notify-user', '已复制房间链接'));
        }

        copyRoomCode() {
            if (!this._code) return;
            copyTextSafe(this._code).then(() => Events.fire('notify-user', '已复制房间码 ' + this._code));
        }

        _handleUrlRoom() {
            try {
                const params = new URLSearchParams(location.search);
                const raw = params.get('room');
                if (!raw) return;
                const code = normalizeCode(raw);
                if (!ROOM_CODE_RE.test(code)) {
                    stripRoomQueryFromUrl();
                    return;
                }
                this._pendingJoinCode = code;
                this._flushPendingJoin();
            } catch (e) { /* ignore */ }
        }

        _flushPendingJoin() {
            if (!this._pendingJoinCode) return;
            if (!this._server || typeof this._server._isConnected !== 'function' || !this._server._isConnected()) return;
            const code = this._pendingJoinCode;
            this._pendingJoinCode = null;
            this.joinByCode(code, false);
        }

        _probeLastRoomForModal() {
            if (this._code || !this.$rejoinBanner) {
                if (this.$rejoinBanner) this.$rejoinBanner.hidden = true;
                return;
            }
            const last = readLastRoom();
            if (!last) {
                this.$rejoinBanner.hidden = true;
                return;
            }
            const probe = (this._scheduler && typeof this._scheduler.probeRoomStatus === 'function')
                ? this._scheduler.probeRoomStatus(last.code)
                : fetch('/api/room-status?code=' + encodeURIComponent(last.code)).then((r) => r.json());
            probe.then((res) => {
                if (this._code) {
                    this.$rejoinBanner.hidden = true;
                    return;
                }
                if (res && res.exists) {
                    if (this.$rejoinRoomCode) this.$rejoinRoomCode.textContent = last.code;
                    this.$rejoinBanner.hidden = false;
                } else {
                    clearLastRoom();
                    this.$rejoinBanner.hidden = true;
                }
            }).catch(() => {
                this.$rejoinBanner.hidden = true;
            });
        }

        _onRoomJoined(data) {
            if (!data || !data.code) return;
            this._code = data.code;
            this._memberCount = data.memberCount || 1;
            this._maxPeers = data.maxPeers || 100;
            this._expiresAt = data.expiresAt || null;
            this._ownerPeerId = data.ownerPeerId || null;
            this._pendingJoinCode = null;
            if (this._scheduler) {
                this._scheduler.onRoomJoined(this._code, data.serverNow, window);
            }
            saveLastRoom(this._code, this._expiresAt);
            stripRoomQueryFromUrl();
            this.closeRoomModal();
            this._render();
            this._startCountdown();
            Events.fire('room-owner-changed', { ownerPeerId: this._ownerPeerId, code: this._code });
            Events.fire('v3-room-state', { inRoom: true, code: this._code, memberCount: this._memberCount });
        }

        _onRoomMembers(data) {
            if (!data || !this._code) return;
            if (typeof data.memberCount === 'number') this._memberCount = data.memberCount;
            if (typeof data.maxPeers === 'number') this._maxPeers = data.maxPeers;
            if ('expiresAt' in data) this._expiresAt = data.expiresAt || null;
            if ('ownerPeerId' in data) {
                this._ownerPeerId = data.ownerPeerId || null;
                Events.fire('room-owner-changed', { ownerPeerId: this._ownerPeerId, code: this._code });
            }
            if (this._scheduler && data.serverNow) this._scheduler.syncServerClock(data.serverNow);
            saveLastRoom(this._code, this._expiresAt);
            this._render();
            this._startCountdown();
        }

        _onRoomLeft(data) {
            const nextCode = this._switchPendingCode;
            this._switchPendingCode = null;
            this._code = null;
            this._expiresAt = null;
            this._memberCount = 1;
            this._ownerPeerId = null;
            this._stopCountdown();
            this.hideQr();
            this._closeLeaveConfirm();
            stripRoomQueryFromUrl();
            if (data && data.reason === 'expired') {
                clearLastRoom();
                Events.fire('notify-user', '房间已过期，已回到局域网模式');
            }
            this._render();
            Events.fire('room-owner-changed', { ownerPeerId: null, code: null });
            Events.fire('v3-room-state', { inRoom: false, code: null, memberCount: 0 });
            if (nextCode) {
                this._dispatchJoin(nextCode, 'room');
            }
        }

        _onRoomError(data) {
            const code = data && data.code;
            if (this._scheduler) this._scheduler.onRoomError(code, data && data.roomCode, window);
            if (code === 'ROOM_NOT_FOUND') {
                clearLastRoom();
                stripRoomQueryFromUrl();
                if (this.$rejoinBanner) this.$rejoinBanner.hidden = true;
                Events.fire('notify-user', '房间不存在或已过期');
            } else if (code === 'ROOM_FULL') {
                Events.fire('notify-user', '房间已满（上限 ' + this._maxPeers + ' 台设备）');
            } else if (code === 'RATE_LIMITED') {
                Events.fire('notify-user', '操作过于频繁，请稍后再试');
            } else {
                Events.fire('notify-user', (data && data.message) || '加入房间失败');
            }
        }

        _render() {
            const inRoom = !!this._code;
            if (this.$btnOpenRoomModal) this.$btnOpenRoomModal.hidden = inRoom;
            if (this.$btnRoomPill) this.$btnRoomPill.hidden = !inRoom;
            if (this.$btnLeaveRoom) this.$btnLeaveRoom.hidden = !inRoom;

            // 双重锁定：在房内 100% 隐藏创建、加入、扫码全部入口
            if (this.$btnCreateRoom) this.$btnCreateRoom.hidden = inRoom;
            if (this.$btnJoinConfirm) this.$btnJoinConfirm.hidden = inRoom;
            if (this.$btnScanQr) this.$btnScanQr.hidden = inRoom;
            if (inRoom && this.$roomModal) {
                this.$roomModal.classList.remove('open');
                this.$roomModal.hidden = true;
            }

            if (inRoom) {
                if (this.$roomCodeValue) this.$roomCodeValue.textContent = this._code;
                if (this.$roomMemberCount) this.$roomMemberCount.textContent = String(this._memberCount);
                this._updateQrMeta();
            } else {
                if (this.$roomCountdown) this.$roomCountdown.hidden = true;
            }
        }

        _updateQrMeta() {
            if (!this.$qrMeta || !this._code) return;
            let text = '成员 ' + this._memberCount + '/' + this._maxPeers;
            if (this._expiresAt && this._memberCount <= 1) {
                const now = this._scheduler ? this._scheduler.nowServer() : Date.now();
                const rem = this._expiresAt - now;
                if (rem > 0) text += ' · 剩余 ' + formatCountdown(rem);
            }
            this.$qrMeta.textContent = text;
        }

        _startCountdown() {
            this._stopCountdown();
            if (!this._code || !this._expiresAt || this._memberCount > 1) {
                if (this.$roomCountdown) this.$roomCountdown.hidden = true;
                return;
            }
            const tick = () => {
                if (!this._code || !this._expiresAt || this._memberCount > 1) {
                    if (this.$roomCountdown) this.$roomCountdown.hidden = true;
                    this._stopCountdown();
                    return;
                }
                const now = this._scheduler ? this._scheduler.nowServer() : Date.now();
                const rem = this._expiresAt - now;
                if (rem <= 0) {
                    if (this.$roomCountdown) this.$roomCountdown.hidden = true;
                    this._stopCountdown();
                    return;
                }
                if (this.$roomCountdown) {
                    this.$roomCountdown.textContent = formatCountdown(rem);
                    this.$roomCountdown.hidden = false;
                }
                this._updateQrMeta();
            };
            tick();
            this._countdownTimer = setInterval(tick, 1000);
        }

        _stopCountdown() {
            if (this._countdownTimer) {
                clearInterval(this._countdownTimer);
                this._countdownTimer = null;
            }
        }

        _openRenameDialog() {
            if (!this.$renameDialog) return;
            const cur = document.getElementById('displayName');
            if (this.$renameInput) {
                let stored = '';
                try { stored = localStorage.getItem(PREFERRED_NAME_STORAGE_KEY) || ''; } catch (e) { /* ignore */ }
                this.$renameInput.value = stored || (cur ? cur.textContent.trim() : '');
                this.$renameInput.dispatchEvent(new Event('input'));
            }
            if (typeof this.$renameDialog.showModal === 'function') {
                if (!this.$renameDialog.open) this.$renameDialog.showModal();
            } else {
                this.$renameDialog.setAttribute('open', '1');
            }
        }

        _closeRenameDialog() {
            if (!this.$renameDialog) return;
            if (typeof this.$renameDialog.close === 'function' && this.$renameDialog.open) {
                this.$renameDialog.close();
            } else {
                this.$renameDialog.removeAttribute('open');
            }
        }
    }

    window.RoomController = RoomController;
})();
