/*
 * 随手传（Suishouchuan）房间码界面控制
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增文件，负责创建/加入/退出房间码、复制链接、二维码与倒计时
 */

const ROOM_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const LAST_ROOM_STORAGE_KEY = 'suishouchuan_last_room';
const LAST_ROOM_TTL_MS = 30 * 60 * 1000;
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const PREFERRED_NAME_KEY = 'suishouchuan_preferred_name';

function normalizeRoomCode(code) {
    const c = String(code || '').trim().toUpperCase();
    return ROOM_CODE_RE.test(c) ? c : '';
}

function saveLastRoom(code, now = Date.now()) {
    const clean = normalizeRoomCode(code);
    if (!clean) return false;
    try {
        window.localStorage.setItem(LAST_ROOM_STORAGE_KEY, JSON.stringify({ code: clean, savedAt: now }));
        return true;
    } catch (_) {
        return false;
    }
}

function clearLastRoom() {
    try {
        window.localStorage.removeItem(LAST_ROOM_STORAGE_KEY);
    } catch (_) {}
}

function readValidLastRoom(now = Date.now()) {
    try {
        const raw = window.localStorage.getItem(LAST_ROOM_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        const clean = normalizeRoomCode(parsed && parsed.code);
        const savedAt = parsed && parsed.savedAt;
        if (!clean || typeof savedAt !== 'number' || !Number.isFinite(savedAt)) {
            clearLastRoom();
            return null;
        }
        const elapsed = now - savedAt;
        if (elapsed < 0 || elapsed > LAST_ROOM_TTL_MS) {
            clearLastRoom();
            return null;
        }
        return { code: clean, savedAt, remainingMs: LAST_ROOM_TTL_MS - elapsed };
    } catch (_) {
        clearLastRoom();
        return null;
    }
}

function stripRoomQueryFromUrl() {
    try {
        const url = new URL(window.location.href);
        if (url.searchParams.has('room')) {
            url.searchParams.delete('room');
            const nextUrl = url.pathname + (url.search ? url.search : '') + url.hash;
            window.history.replaceState(null, '', nextUrl);
        }
    } catch (_) {}
}

function savePreferredName(rawName) {
    const clean = String(rawName || '').trim().slice(0, 20);
    try {
        if (clean) {
            window.localStorage.setItem(PREFERRED_NAME_KEY, clean);
        } else {
            window.localStorage.removeItem(PREFERRED_NAME_KEY);
        }
    } catch (_) {}
    return clean;
}

class RoomController {

    constructor() {
        this._server = window.serverConnection;
        this._code = null;
        this._expiresAt = null;
        this._memberCount = 0;
        this._maxPeers = 100;
        this._ownerPeerId = null;
        this._countdownTimer = null;
        this._pendingRejoinCode = null;

        this.$rejoinBanner = document.getElementById('rejoinBanner');
        this.$rejoinCode = document.getElementById('rejoinRoomCode');
        this.$rejoinRemain = document.getElementById('rejoinRemain');
        this.$renameDialog = document.getElementById('renameDialog');
        this.$renameInput = document.getElementById('renameInput');

        this.$status = document.getElementById('roomStatus');
        this.$actions = document.getElementById('roomActions');
        this.$joinDialog = document.getElementById('joinRoomDialog');
        this.$joinInput = document.getElementById('roomCodeInput');
        this.$qrDialog = document.getElementById('qrDialog');
        this.$qrImage = document.getElementById('qrImage');
        this.$qrCode = document.getElementById('qrCodeText');

        this._bind();
        this._render();
        this._handleUrlRoom();
        this._maybeShowRejoinBanner();
        // ?demo=1：答辩投影高对比巨幅二维码模式（普通页面零感知）
        if (new URLSearchParams(location.search).get('demo') === '1') {
            document.body.classList.add('demo-mode');
        }
    }

    _bind() {
        document.getElementById('btnCreateRoom').addEventListener('click', () => this.createRoom());
        document.getElementById('btnJoinRoom').addEventListener('click', () => this.showJoinDialog());
        document.getElementById('btnLeaveRoom').addEventListener('click', () => this.leaveRoom());
        document.getElementById('btnCopyLink').addEventListener('click', () => this.copyLink());
        document.getElementById('btnShowQr').addEventListener('click', () => this.showQr());
        document.getElementById('btnJoinConfirm').addEventListener('click', () => this.confirmJoin());
        document.getElementById('btnJoinCancel').addEventListener('click', () => this.hideJoinDialog());
        this.$joinInput.addEventListener('input', () => this._normalizeInput());
        this.$joinInput.addEventListener('keydown', e => {
            if (e.key === 'Enter') this.confirmJoin();
        });

        Events.on('room-joined', e => this._onRoomJoined(e.detail));
        Events.on('room-left', e => this._onRoomLeft(e.detail));
        Events.on('room-error', e => this._onRoomError(e.detail));
        Events.on('room-members', e => this._onRoomMembers(e.detail));
        Events.on('ws-open', () => {
            this._flushPendingRejoin();
            this._handleUrlRoom();
        });
        Events.on('display-name', () => this._flushPendingRejoin());
        this.$status.addEventListener('click', e => {
            const codeEl = e.target.closest('#roomCodeValue');
            if (codeEl) this._copyRoomCode(codeEl);
        });
        Events.on('transfer-state', e => {
            if (e.detail && e.detail.state === 'receiving') this._closeQrOnIncoming();
        });
        Events.on('file-received', () => this._closeQrOnIncoming());

        const displayNameEl = document.getElementById('displayName');
        if (displayNameEl) {
            displayNameEl.classList.add('editable-name');
            displayNameEl.title = '点击修改设备名';
            displayNameEl.addEventListener('click', () => this._openRenameDialog());
        }
        if (this.$rejoinBanner) {
            document.getElementById('rejoinRoomBtn').addEventListener('click', () => this._rejoinLastRoom());
            document.getElementById('dismissRejoinBtn').addEventListener('click', () => {
                clearLastRoom();
                this._hideRejoinBanner();
            });
        }
        if (this.$renameDialog) {
            document.getElementById('renameForm').addEventListener('submit', e => {
                e.preventDefault();
                this._applyRename(this.$renameInput ? this.$renameInput.value : '');
            });
            document.getElementById('renameResetBtn').addEventListener('click', () => this._applyRename(''));
            document.getElementById('renameCancelBtn').addEventListener('click', () => this._closeRenameDialog());
        }
    }

    _normalizeInput() {
        const value = this.$joinInput.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 6);
        this.$joinInput.value = value;
        const valid = value.length === 6 && value.split('').every(c => ROOM_ALPHABET.includes(c));
        this.$joinInput.classList.toggle('invalid', value.length === 6 && !valid);
        document.getElementById('btnJoinConfirm').disabled = value.length !== 6 || !valid;
    }

    _handleUrlRoom() {
        /* M2_URL_ROOM_SCHED */
        const code = new URLSearchParams(location.search).get('room');
        if (!code) return;
        const normalized = String(code).toUpperCase().slice(0, 6);
        if (normalized.length !== 6) return;
        const sched = window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared;
        if (sched) {
            const r = sched.scheduleJoin(normalized, 'url', (c) => this._server.sendRoomJoin(c));
            if (!r.dispatched && r.reason === 'transport_not_ready') {
                setTimeout(() => this._handleUrlRoom(), 800);
            }
            return;
        }
        if (!window.serverConnection.sendRoomJoin(normalized)) {
            setTimeout(() => this._handleUrlRoom(), 800);
        }
    }

    createRoom() {
        if (!this._server.sendRoomCreate()) {
            Events.fire('notify-user', '尚未连接服务器，请稍后再试');
        }
    }

    showJoinDialog() {
        this.$joinInput.value = '';
        this._normalizeInput();
        this.$joinDialog.setAttribute('show', 1);
        this.$joinInput.focus();
    }

    hideJoinDialog() {
        this.$joinDialog.removeAttribute('show');
    }

    confirmJoin() {
        const code = this.$joinInput.value.trim().toUpperCase();
        if (code.length !== 6) return;
        this.hideJoinDialog();
        /* M2_MANUAL_JOIN_ALLOW */
        if (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared) window.RoomRejoinScheduler.shared.allowManualJoin(code);
        if (!this._server.sendRoomJoin(code)) {
            Events.fire('notify-user', '尚未连接服务器，请稍后再试');
            return;
        }
        this.$status.textContent = '正在加入房间 ' + code + ' …';
    }

    /**
     * 扫码识别后直接加入：只接受合法 6 位码，避免把任意二维码内容发给服务端。
     */
    joinByCode(code) {
        const normalized = String(code || '').trim().toUpperCase();
        if (!/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(normalized)) {
            Events.fire('notify-user', '房间码格式不正确');
            return false;
        }
        if (!this._server.sendRoomJoin(normalized)) {
            Events.fire('notify-user', '尚未连接服务器，请稍后再试');
            return false;
        }
        this.$status.textContent = '正在加入房间 ' + normalized + ' …';
        return true;
    }

    leaveRoom() {
        this._server.sendRoomLeave();
    }

    copyLink() {
        if (!this._code) return;
        const link = location.origin + '/?room=' + this._code;
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(link)
                .then(() => Events.fire('notify-user', '加入链接已复制'))
                .catch(() => this._fallbackCopy(link));
        } else {
            this._fallbackCopy(link);
        }
    }

    _fallbackCopy(text) {
        const input = document.createElement('textarea');
        input.value = text;
        document.body.appendChild(input);
        input.select();
        try { document.execCommand('copy'); } catch (e) {}
        document.body.removeChild(input);
        Events.fire('notify-user', '加入链接已复制');
    }

    _copyRoomCode(codeEl) {
        const code = this._code;
        if (!code) return;
        const done = ok => {
            if (ok && codeEl) {
                codeEl.classList.add('copied');
                clearTimeout(codeEl._copyTimer);
                codeEl._copyTimer = setTimeout(() => codeEl.classList.remove('copied'), 1200);
            }
            Events.fire('notify-user', ok ? '已复制房间码：' + code : '复制失败，请手动输入：' + code);
        };
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(code).then(() => done(true)).catch(() => done(this._fallbackCopyCode(code)));
        } else {
            done(this._fallbackCopyCode(code));
        }
    }

    _fallbackCopyCode(code) {
        const ta = document.createElement('textarea');
        ta.value = code;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch (e) {}
        ta.remove();
        return ok;
    }

    _closeQrOnIncoming() {
        const dlg = document.getElementById('qrDialog');
        if (!dlg || !dlg.hasAttribute('show')) return;
        dlg.removeAttribute('show');
        Events.fire('notify-user', '正在接收文件，已自动关闭二维码');
    }

    showQr() {
        if (!this._code) return;
        const link = location.origin + '/?room=' + this._code;
        this.$qrCode.textContent = this._code;
        if (typeof qrcode === 'function') {
            const qr = qrcode(0, 'M');
            qr.addData(link);
            qr.make();
            this.$qrImage.src = qr.createDataURL(8, 32);
        }
        this.$qrDialog.setAttribute('show', 1);
    }

    _onRoomJoined(data) {
        /* M2_JOINED_STRIP */
        stripRoomQueryFromUrl();
        if (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared) {
            window.RoomRejoinScheduler.shared.onRoomJoined(data && data.code, data && data.serverNow, window);
        }

        this._code = data.code;
        this._expiresAt = data.expiresAt;
        this._memberCount = data.memberCount || 1;
        this._maxPeers = data.maxPeers || 100;
        this._ownerPeerId = data.ownerPeerId || null;
        Events.fire('room-owner-changed', { ownerPeerId: this._ownerPeerId, code: this._code });
        this._pendingRejoinCode = null;
        // UI-055/056：进入口令房即写入 30 分钟有效的“上次房间”，并收起重进横幅
        saveLastRoom(data.code);
        this._hideRejoinBanner();
        this._clearCountdown();
        this._render();
        if (document.getElementById('qrDialog').hasAttribute('show')) this.showQr();
        Events.fire('notify-user', '已进入房间 ' + data.code);
    }

    /**
     * 房内成员数变化：由服务端在有人加入/离开时广播。
     */
    _onRoomMembers(data) {
        if (data && typeof data.maxPeers === 'number' && data.maxPeers > 0) this._maxPeers = data.maxPeers;
        if (data && Object.prototype.hasOwnProperty.call(data, 'ownerPeerId')) {
            this._ownerPeerId = data.ownerPeerId || null;
            Events.fire('room-owner-changed', { ownerPeerId: this._ownerPeerId, code: this._code });
        }
        /* M2_MEMBERS_EXPIRES */
        if (!this._code || !data || data.code !== this._code) return;
        this._memberCount = data.memberCount || this._memberCount;
        if (data.maxPeers) this._maxPeers = data.maxPeers;
        if (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared && typeof data.serverNow === 'number') {
            window.RoomRejoinScheduler.shared.syncServerClock(data.serverNow);
        }
        if (Object.prototype.hasOwnProperty.call(data, 'expiresAt')) {
            this._expiresAt = data.expiresAt || null;
            this._clearCountdown();
        }
        this._render();
    }

    _onRoomLeft(data) {
        this._ownerPeerId = null;
        Events.fire('room-owner-changed', { ownerPeerId: null, code: null });
        this._code = null;
        this._expiresAt = null;
        this._clearCountdown();
        // 主动退房 / 房间过期：立即清空上次房间缓存并剥离 URL 上的 ?room=
        clearLastRoom();
        stripRoomQueryFromUrl();
        this._hideRejoinBanner();
        this._render();
        if (data && data.reason === 'expired') {
            Events.fire('notify-user', '原房间已过期，已切回局域网模式');
        } else if (data && data.reason === 'user') {
            Events.fire('notify-user', '已退出房间，回到局域网模式');
        }
        document.getElementById('qrDialog').removeAttribute('show');
    }

    _onRoomError(data) {
        /* M2_ERROR_INVALIDATE */
        if (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared && data && data.code) {
            window.RoomRejoinScheduler.shared.onRoomError(data.code, this._pendingRejoinCode || this._code, window);
        }

        const messages = {
            ROOM_NOT_FOUND: '房间码不存在或已过期',
            ROOM_FULL: '房间已满，最多 ' + (this._maxPeers || 100) + ' 台设备',
            RATE_LIMITED: '尝试过于频繁，请稍后再试',
            CODE_EXHAUSTED: '系统繁忙，请稍后再试',
        };
        // 房间已失效：清空缓存、剥离 URL 房号、收起重进横幅，避免反复失败
        if (data && data.code === 'ROOM_NOT_FOUND') {
            clearLastRoom();
            stripRoomQueryFromUrl();
            this._hideRejoinBanner();
            this._pendingRejoinCode = null;
        }
        Events.fire('notify-user', messages[data.code] || ('房间操作失败：' + data.code));
        this._render();
    }

    /**
     * UI-055/056：页面打开时若存在 30 分钟内的上次房间且当前不在口令房，展示可一键重进的横幅。
     */
    _maybeShowRejoinBanner() {
        /* M2_PROBE_REJOIN */
        if (this._code) return;
        if (new URLSearchParams(location.search).get('room')) return;
        const last = readValidLastRoom();
        if (!last) {
            this._hideRejoinBanner();
            return;
        }
        const sched = window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared;
        if (!sched) {
            this._showRejoinBanner(last);
            return;
        }
        sched.setClearStorageHandler(() => {
            clearLastRoom();
            this._hideRejoinBanner();
        });
        sched.probeRoomStatus(last.code).then((st) => {
            if (this._code) return;
            if (!st || !st.exists) {
                clearLastRoom();
                this._hideRejoinBanner();
                return;
            }
            const remainMs = sched.estimateRemainMs(st.expiresAt, st.serverNow);
            this._showRejoinBanner({
                code: st.code || last.code,
                remainingMs: remainMs,
                active: st.expiresAt === null,
            });
        });
    }

    _showRejoinBanner(last) {
        if (!this.$rejoinBanner || !last) return;
        if (this.$rejoinCode) this.$rejoinCode.textContent = last.code;
        if (this.$rejoinRemain) {
            if (last.active || last.remainingMs === null || typeof last.remainingMs === 'undefined') {
                this.$rejoinRemain.textContent = '（房间活跃中）';
            } else {
                const minutes = Math.max(1, Math.ceil(last.remainingMs / 60000));
                this.$rejoinRemain.textContent = '（约剩 ' + minutes + ' 分钟）';
            }
        }
        this.$rejoinBanner.hidden = false;
    }

    _hideRejoinBanner() {
        if (this.$rejoinBanner) this.$rejoinBanner.hidden = true;
    }

    _rejoinLastRoom() {
        const last = readValidLastRoom();
        if (!last) {
            this._hideRejoinBanner();
            return;
        }
        if (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared) window.RoomRejoinScheduler.shared.allowManualJoin(last.code);
        if (!this._server.sendRoomJoin(last.code)) {
            // WS 未就绪：暂存房号，握手完成（ws-open / display-name）后自动重进
            this._pendingRejoinCode = last.code;
            Events.fire('notify-user', '正在连接服务器，稍后自动重进房间 ' + last.code);
            return;
        }
        this.$status.textContent = '正在加入房间 ' + last.code + ' …';
    }

    _flushPendingRejoin() {
        /* M2_FLUSH_REJOIN_SCHED */
        if (!this._pendingRejoinCode) return;
        const code = this._pendingRejoinCode;
        const sched = window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared;
        if (sched) {
            const r = sched.scheduleJoin(code, 'pending', (c) => this._server.sendRoomJoin(c));
            if (r.dispatched || r.reason === 'dedup_window') {
                this._pendingRejoinCode = null;
                if (r.dispatched) this.$status.textContent = '正在加入房间 ' + code + ' …';
            } else if (r.reason === 'disposed_code') {
                this._pendingRejoinCode = null;
            }
            return;
        }
        if (this._server.sendRoomJoin(code)) {
            this._pendingRejoinCode = null;
            this.$status.textContent = '正在加入房间 ' + code + ' …';
        }
    }

    _openRenameDialog() {
        if (!this.$renameDialog) return;
        let current = '';
        try { current = window.localStorage.getItem(PREFERRED_NAME_KEY) || ''; } catch (_) {}
        if (this.$renameInput) this.$renameInput.value = current;
        if (typeof this.$renameDialog.showModal === 'function') {
            if (!this.$renameDialog.open) this.$renameDialog.showModal();
        } else {
            this.$renameDialog.setAttribute('open', '');
        }
        if (this.$renameInput) this.$renameInput.focus();
    }

    _closeRenameDialog() {
        if (!this.$renameDialog) return;
        if (typeof this.$renameDialog.close === 'function') {
            this.$renameDialog.close();
        } else {
            this.$renameDialog.removeAttribute('open');
        }
    }

    _applyRename(rawName) {
        const clean = savePreferredName(rawName);
        Events.fire('set-display-name', { name: clean });
        this._closeRenameDialog();
        Events.fire('notify-user', clean ? '设备名已改为：' + clean : '已恢复默认设备名');
    }

    _clearCountdown() {
        clearInterval(this._countdownTimer);
        this._countdownTimer = null;
    }

    _render() {
        if (this._code) {
            this.$status.innerHTML = '房间码：<strong id="roomCodeValue">' + this._code + '</strong>'
                + ' · 成员 ' + this._memberCount + '/' + this._maxPeers
                + (this._expiresAt ? ' · <span id="roomCountdown">剩余 ' + this._formatRemain() + '</span>' : '');
            this.$actions.setAttribute('in-room', 1);
            document.getElementById('btnLeaveRoom').removeAttribute('hidden');
            document.getElementById('btnCopyLink').removeAttribute('hidden');
            document.getElementById('btnShowQr').removeAttribute('hidden');
            document.getElementById('btnCreateRoom').setAttribute('hidden', 1);
            document.getElementById('btnJoinRoom').setAttribute('hidden', 1);
            if (this._expiresAt && !this._countdownTimer) {
                this._countdownTimer = setInterval(() => this._tickCountdown(), 1000);
            }
        } else {
            this.$status.textContent = '当前：局域网发现模式';
            this.$actions.removeAttribute('in-room');
            document.getElementById('btnLeaveRoom').setAttribute('hidden', 1);
            document.getElementById('btnCopyLink').setAttribute('hidden', 1);
            document.getElementById('btnShowQr').setAttribute('hidden', 1);
            document.getElementById('btnCreateRoom').removeAttribute('hidden');
            document.getElementById('btnJoinRoom').removeAttribute('hidden');
        }
    }

    _formatRemain() {
        if (!this._expiresAt) return '';
        const sched = window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared;
        const nowTs = sched ? sched.nowServer() : Date.now();
        const sec = Math.max(0, Math.floor((this._expiresAt - nowTs) / 1000));
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        return mm + ':' + ss;
    }

    _tickCountdown() {
        /* M2_COUNTDOWN_RECONCILE */
        if (!this._expiresAt) return;
        const $countdown = document.getElementById('roomCountdown');
        if ($countdown) {
            $countdown.textContent = '剩余 ' + this._formatRemain();
        }
        const sched = window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared;
        const nowTs = sched ? sched.nowServer() : Date.now();
        if (nowTs >= this._expiresAt) {
            this._clearCountdown();
            if (this._code && sched) {
                const codeSnap = this._code;
                sched.probeRoomStatus(codeSnap).then((st) => {
                    if (!st || this._code !== codeSnap) return;
                    if (!st.exists) {
                        this._onRoomLeft({ reason: 'expired' });
                    } else {
                        this._expiresAt = st.expiresAt || null;
                        this._render();
                    }
                });
            }
        }
    }

    setMemberCount(count) {
        this._memberCount = count;
        this._render();
    }
}

window.RoomController = RoomController;
