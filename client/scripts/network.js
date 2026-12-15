/*
 * 随手传（Suishouchuan）客户端网络与传输模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 接入自建 ICE 配置与续期；房间码消息；5 秒防抖重连；
 *          16 KB 分片与缓冲背压；发送状态机、取消与看门狗；连接路径与速率事件
 */

window.URL = window.URL || window.webkitURL;
window.isRtcSupported = !!(window.RTCPeerConnection || window.mozRTCPeerConnection || window.webkitRTCPeerConnection);

const PREFERRED_NAME_STORAGE_KEY = 'suishouchuan_preferred_name';

function readPreferredName() {
    try {
        return (window.localStorage.getItem(PREFERRED_NAME_STORAGE_KEY) || '').trim();
    } catch (_) {
        return '';
    }
}

class ServerConnection {

    constructor() {
        this._reconnectTimer = null;
        this._connecting = false;
        this._roomCode = null;
        this._reconnectAttempts = 0;
        this._pendingSignals = [];
        this._lastActivityAt = Date.now();
        this._probeTimer = null;
        this._probeWaiters = [];
        this._wsOpenWaiters = [];
        Events.on('beforeunload', e => this._onBeforeUnload(e));
        // 切后台/进入 bfcache 触发的 pagehide 不再主动断开：尽力保持传输与接收稳定
        // （TURN 中继分配残留由 coturn 的 max-allocate-lifetime 兜底回收）
        Events.on('set-display-name', e => {
            const name = (e.detail && typeof e.detail.name === 'string') ? e.detail.name.trim() : '';
            this.send({ type: 'set-display-name', name });
        });
        document.addEventListener('visibilitychange', e => this._onVisibilityChange());
        window.addEventListener('online', e => this._connect());
        // Page Lifecycle：页面从冻结（freeze）恢复时若信令已断则立即重连
        document.addEventListener('resume', e => {
            if (!this._isConnected()) this._connect();
            else this.probeAlive(3000);
        });
        this._boot();
    }

    /**
     * 启动顺序：先拿到 /api/ice-config 的临时凭据与 Cookie，再建立信令连接。
     */
    async _boot() {
        try {
            await window.IceConfigManager.fetch();
        } catch (e) {
            console.warn('ICE 配置获取失败，使用空配置启动', e);
        }
        this._connect();
    }

    _connect() {
        if (this._isConnected() || this._isConnecting() || this._connecting) return;
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
        this._connecting = true;
        const ws = new WebSocket(this._endpoint());
        ws.binaryType = 'arraybuffer';
        ws.onopen = e => {
            if (this._socket !== ws) return;
            this._connecting = false;
            this._reconnectAttempts = 0;
            this._lastActivityAt = Date.now();
            console.log('信令连接已建立');
            if (window.DebugHUD) window.DebugHUD.log('ws', 'open');
            Events.fire('ws-open');
            /* M2_WS_OPEN_DEDUP */ if (this._roomCode) { if (typeof window !== 'undefined' && window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared) { window.RoomRejoinScheduler.shared.scheduleJoin(this._roomCode, 'ws-open', (c) => this.send({ type: 'room-join', code: c })); } else { this.send({ type: 'room-join', code: this._roomCode }); } }
            this._flushPendingSignals();
            this._resolveWsOpenWaiters(true);
        };
        ws.onmessage = e => {
            if (this._socket !== ws) return;
            this._lastActivityAt = Date.now();
            this._onMessage(e.data);
        };
        ws.onclose = e => {
            if (this._socket !== ws) return;
            this._connecting = false;
            this._resolveProbe(false);
            this._onDisconnect();
        };
        ws.onerror = e => { /* 由 onclose 统一处理 */ };
        this._socket = ws;
    }

    _onMessage(msg) {
        let data;
        try {
            data = JSON.parse(msg);
        } catch (e) {
            return;
        }
        switch (data.type) {
            case 'peers':
                Events.fire('peers', data.peers);
                break;
            case 'peer-joined':
                Events.fire('peer-joined', data.peer);
                break;
            case 'peer-left':
                Events.fire('peer-left', data.peerId);
                break;
            case 'signal':
                Events.fire('signal', data);
                break;
            case 'ping':
                this.send({ type: 'pong', ts: data.ts });
                break;
            case 'pong':
                this._resolveProbe(true);
                break;
            case 'display-name':
                if (data.peerId) window.__myPeerId = data.peerId;
                Events.fire('display-name', data);
                break;
            case 'peer-renamed':
                Events.fire('peer-renamed', data);
                break;
            case 'room-joined':
                this._roomCode = data.code;
                if (window.DebugHUD) window.DebugHUD.log('room', 'joined ' + data.code);
                Events.fire('room-joined', data);
                // 房间成员集合变化：差量同步，避免直接 fire('peers') 造成幽灵设备
                if (Array.isArray(data.peers)) Events.fire('room-peers-sync', data.peers);
                break;
            case 'room-left':
                this._roomCode = null;
                Events.fire('room-left', data);
                if (Array.isArray(data.peers)) Events.fire('room-peers-sync', data.peers);
                break;
            case 'room-members':
                Events.fire('room-members', data);
                break;
            case 'transfer-notify':
                Events.fire('transfer-notify', data);
                break;
            case 'conn-mode-switch':
                Events.fire('conn-mode-switch', data);
                break;
            case 'room-error':
                Events.fire('room-error', data);
                break;
            case 'error':
                Events.fire('server-error', data);
                break;
            case 'ice-config':
                if (data.iceServers) {
                    window.IceConfigManager.servers = data.iceServers;
                    window.IceConfigManager.apply();
                }
                break;
            case 'transfer-cancel':
                Events.fire('transfer-cancel', data);
                break;
            default:
                break;
        }
    }

    send(message) {
        if (!this._isConnected()) {
            if (this._shouldQueueMessage(message)) this._enqueueSignal(message);
            return false;
        }
        this._socket.send(JSON.stringify(message));
        return true;
    }

    _shouldQueueMessage(message) {
        if (!message || typeof message !== 'object') return false;
        return ['signal', 'transfer-notify', 'conn-mode-switch', 'transfer-cancel'].includes(message.type);
    }

    _enqueueSignal(message) {
        const now = Date.now();
        this._pendingSignals = (this._pendingSignals || []).filter(item => now - item.at < 15000);
        // 同目标发新 SDP 时覆盖队列中的过期 SDP，防重连后错乱协商
        if (message.type === 'signal' && message.sdp && message.to) {
            this._pendingSignals = this._pendingSignals.filter(item =>
                !(item.msg.type === 'signal' && item.msg.sdp && item.msg.to === message.to));
        }
        if (this._pendingSignals.length >= 64) this._pendingSignals.shift();
        this._pendingSignals.push({ msg: message, at: now });
    }

    clearPendingSignals(peerId) {
        if (!this._pendingSignals || !this._pendingSignals.length) return;
        this._pendingSignals = this._pendingSignals.filter(item => item.msg.to !== peerId);
    }

    _flushPendingSignals() {
        if (!this._isConnected() || !this._pendingSignals || !this._pendingSignals.length) return;
        const now = Date.now();
        const batch = this._pendingSignals.splice(0).filter(item => now - item.at < 15000);
        for (const item of batch) {
            if (!this._isConnected()) break;
            try { this._socket.send(JSON.stringify(item.msg)); } catch (e) {}
        }
    }

    _resolveWsOpenWaiters(ok) {
        const list = (this._wsOpenWaiters || []).splice(0);
        for (const w of list) {
            clearTimeout(w.timer);
            try { w.resolve(ok); } catch (e) {}
        }
    }

    waitForOpen(timeoutMs) {
        if (this._isConnected()) return Promise.resolve(true);
        this._connect();
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                const idx = this._wsOpenWaiters.findIndex(w => w.timer === timer);
                if (idx >= 0) this._wsOpenWaiters.splice(idx, 1);
                resolve(this._isConnected());
            }, timeoutMs || 6000);
            this._wsOpenWaiters.push({ resolve, timer });
        });
    }

    _resolveProbe(ok) {
        clearTimeout(this._probeTimer);
        this._probeTimer = null;
        const list = (this._probeWaiters || []).splice(0);
        for (const w of list) {
            try { w.resolve(ok); } catch (e) {}
        }
    }

    /**
     * 半开死链探活：移动端切后台选大文件归来后快速识别僵尸 WS 并重建。
     */
    probeAlive(timeoutMs) {
        const ms = timeoutMs || 3000;
        if (!this._isConnected()) return this.waitForOpen(ms);
        if (Date.now() - (this._lastActivityAt || 0) < 20000) return Promise.resolve(true);
        return new Promise((resolve) => {
            this._probeWaiters.push({ resolve });
            if (this._probeTimer) return;
            try {
                this._socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
            } catch (e) {
                this._resolveProbe(false);
                return;
            }
            this._probeTimer = setTimeout(() => {
                this._probeTimer = null;
                const old = this._socket;
                this._socket = null;
                this._connecting = false;
                if (old) {
                    try { old.onclose = old.onmessage = old.onopen = null; old.close(); } catch (e) {}
                }
                this._connect();
                this.waitForOpen(ms).then(ok => this._resolveProbe(ok));
            }, ms);
        });
    }

    sendRoomCreate() {
        return this.send({ type: 'room-create' });
    }

    sendRoomJoin(code) {
        return this.send({ type: 'room-join', code: code });
    }

    sendRoomLeave() {
        return this.send({ type: 'room-leave' });
    }

    _endpoint() {
        const protocol = location.protocol.startsWith('https') ? 'wss' : 'ws';
        const webrtc = window.isRtcSupported ? '/webrtc' : '/fallback';
        const url = new URL(protocol + '://' + location.host + location.pathname + 'server' + webrtc);
        const pref = readPreferredName();
        if (pref) url.searchParams.set('preferredName', pref);
        return url.toString();
    }

    _disconnect() {
        this._intentional = true;
        // beforeunload（真正关闭/刷新页面）时主动释放所有 RTCPeerConnection，触发 TURN Refresh(lifetime=0)，
        // 避免中继分配残留到 max-allocate-lifetime（600 秒）；切后台（pagehide）不再断开连接
        const pm = window.__peersManager || window.peersManager;
        if (pm && typeof pm.closeAll === 'function') {
            pm.closeAll();
        }
        this.send({ type: 'disconnect' });
        if (this._socket) {
            this._socket.onclose = null;
            this._socket.close(1000, 'unload');
        }
    }

    _onDisconnect() {
        Events.fire('ws-close');
        if (this._intentional) return;
        const delays = [800, 1500, 3000, 5000, 8000];
        const idx = Math.min(this._reconnectAttempts || 0, delays.length - 1);
        this._reconnectAttempts = (this._reconnectAttempts || 0) + 1;
        const delay = delays[idx] + Math.floor(Math.random() * 300);
        if (idx === 0 || delay >= 3000) {
            Events.fire('notify-user', '与服务器断开，正在自动重连');
        }
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(() => this._connect(), delay);
    }

    _onVisibilityChange() {
        if (document.hidden) return;
        if (!this._isConnected()) this._connect();
        else this.probeAlive(3000);
    }

    /** 是否存在进行中的传输（用于关闭页面确认） */
    _hasActiveTransfer() {
        const pm = window.__peersManager || window.peersManager;
        if (!pm || !pm.peers) return false;
        return Object.keys(pm.peers).some(id => {
            const peer = pm.peers[id];
            return !!(peer && (peer._busy || peer._receiving));
        });
    }

    _onBeforeUnload(e) {
        if (this._hasActiveTransfer()) {
            // 传输中关闭/刷新：交给浏览器弹确认，避免误关中断传输；用户确认后浏览器自然断连
            e.preventDefault();
            e.returnValue = '传输正在进行，离开页面会中断传输';
            return;
        }
        this._disconnect();
    }

    _isConnected() {
        return this._socket && this._socket.readyState === this._socket.OPEN;
    }

    _isConnecting() {
        return this._socket && this._socket.readyState === this._socket.CONNECTING;
    }
}

class Peer {

    constructor(serverConnection, peerId) {
        this._server = serverConnection;
        this._peerId = peerId;
        this._filesQueue = [];
        this._m3Queue = (typeof window !== 'undefined' && window.M3BatchQueue)
            ? window.M3BatchQueue.createBatchQueueManager({
                onChange: (snap, reason) => {
                    if (typeof Events !== 'undefined' && Events.fire) {
                        Events.fire('batch-queue-updated', { peerId: this._peerId, snapshot: snap, reason });
                    }
                }
            })
            : null;
        this._activeQueueItem = null;
        this._itemPaused = false;
        this._itemSkipped = false;
        this._busy = false;
        this._state = 'idle';
        this._receiving = false;
        this._cancelled = false;
        this._transferId = '';
        this._bytesSent = 0;
        this._sendTotalBytes = 0;
        this._recvTotalBytes = 0;
        this._fileName = '';
        this._lastProgressAt = 0;
        this._rate = new window.PathUtils.RateMeter({ sampleMs: 1000, windowMs: 5000 });
        this._recvRate = new window.PathUtils.RateMeter({ sampleMs: 1000, windowMs: 5000 });
        this._uiTimer = null;
        this._recvUiTimer = null;
        this._watchdog = null;
        this._recvWatchdog = null;
        this._channelWaiters = [];
        this._currentFile = null;
        this._lastInterruptedFile = null;
        this._textYieldUntil = 0;
        this._watchdogGraceUntil = 0;
        this._hiddenAt = 0;
        this._recvLastProgressAt = 0;
        this._rebuildAttempts = 0;
        this._rebuildTimer = null;
        this._lastDeliveredBytes = 0;
        this._lastInterruptedMeta = null;
        this._stashedReceive = null;
        this._receiveResumeKey = '';
        this._receiveChannel = null;
        this._pendingResumeHint = 0;
        this._resumeWaiter = null;
        this._stallWarned = false;
        this._stallRestartTried = false;
        if (typeof document !== 'undefined') {
            this._visibilityHandler = () => this._onVisibilityChange();
            document.addEventListener('visibilitychange', this._visibilityHandler);
        }
    }

    _makeResumeKey(fileOrMeta) {
        if (!fileOrMeta) return '';
        return [
            String(fileOrMeta.name || ''),
            Number(fileOrMeta.size) || 0,
            Number(fileOrMeta.lastModified) || 0,
        ].join('|');
    }

    _clearStashedReceive() {
        const s = this._stashedReceive;
        this._stashedReceive = null;
        if (!s) return;
        clearTimeout(s.timer);
        if (s.digester && typeof s.digester.dispose === 'function') {
            try { s.digester.dispose(); } catch (e) {}
        }
    }

    _stashCurrentReceive() {
        const digester = this._digester;
        if (!digester || !this._receiveResumeKey) return;
        const got = digester.bytesReceived || 0;
        if (got <= 0 || got >= this._recvTotalBytes) return;
        // 幂等：同一 digester 二次暂存只刷新 180s 定时器，绝不 dispose 正在续传的数据
        if (this._stashedReceive && this._stashedReceive.digester === digester) {
            clearTimeout(this._stashedReceive.timer);
            digester._frozen = true;
            this._stashedReceive.savedAt = Date.now();
            this._stashedReceive.timer = setTimeout(() => this._clearStashedReceive(), 180000);
            return;
        }
        this._clearStashedReceive();
        const timer = setTimeout(() => this._clearStashedReceive(), 180000);
        digester._frozen = true;
        this._stashedReceive = {
            resumeKey: this._receiveResumeKey,
            name: digester._name,
            size: digester._size,
            mime: digester._mime,
            digester: digester,
            savedAt: Date.now(),
            timer: timer,
        };
    }

    /**
     * 切后台/回前台：冻结期间暂停看门狗判定；回来后给 15 秒宽限，
     * 避免「一回来就报传输超时」（D2）。
     */
    _onVisibilityChange() {
        const active = this._busy || this._receiving;
        if (document.hidden) {
            if (active) this._hiddenAt = Date.now();
            return;
        }
        if (!this._hiddenAt) return;
        const awayMs = Date.now() - this._hiddenAt;
        this._hiddenAt = 0;
        if (!active) return;
        // 回前台：把双看门狗的时间戳垫到「15 秒前」，并追加 15 秒宽限，避免瞬间误杀
        this._lastProgressAt = Math.max(this._lastProgressAt || 0, Date.now() - 15000);
        this._recvLastProgressAt = Math.max(this._recvLastProgressAt || 0, Date.now() - 15000);
        this._watchdogGraceUntil = Date.now() + 15000;
        if (awayMs > 5000) Events.fire('notify-user', '页面曾切到后台，已恢复传输计时');
    }

    sendJSON(message) {
        this._send(JSON.stringify(message));
    }

    sendFiles(files) {
        const list = Array.from(files || []);
        if (!list.length) return;
        if (this._m3Queue) {
            this._m3Queue.enqueueBatch(this._peerId, list);
            for (let i = 0; i < list.length; i++) this._filesQueue.push(list[i]);
        } else {
            for (let i = 0; i < list.length; i++) this._filesQueue.push(list[i]);
        }
        if (this._busy) return;
        this._dequeueFile();
    }

    _dequeueFile() {
        if (this._m3Queue) {
            const nextItem = this._m3Queue.startNextItem(this._peerId);
            if (!nextItem || !nextItem.fileRef) {
                this._activeQueueItem = null;
                this._busy = false;
                if (!this._receiving) this._state = 'idle';
                return;
            }
            this._activeQueueItem = nextItem;
            this._itemPaused = false;
            this._itemSkipped = false;
            this._busy = true;
            const idx = this._filesQueue.indexOf(nextItem.fileRef);
            if (idx >= 0) this._filesQueue.splice(idx, 1);
            this._sendFile(nextItem.fileRef, nextItem);
            return;
        }
        if (!this._filesQueue.length) {
            this._state = 'idle';
            return;
        }
        const file = this._filesQueue.shift();
        this._sendFile(file);
    }

    pauseQueueItem(itemId) {
        if (!this._m3Queue) return false;
        const res = this._m3Queue.pauseItem(this._peerId, itemId, '已暂停');
        if (!res) return false;
        if (res.wasActive) {
            this._itemPaused = true;
            this._sendControlJSON({ type: 'transfer-control', action: 'pause', transferId: this._transferId, itemId });
            this._resetTransfer('已暂停当前文件', { retryable: true, clearQueue: false, preserveDiskResume: true, advanceNext: Boolean(res.nextQueued), skipMarkFail: true });
        }
        return true;
    }

    resumeQueueItem(itemId) {
        if (!this._m3Queue) return false;
        const it = this._m3Queue.resumeItem(this._peerId, itemId);
        if (!it) return false;
        if (!this._busy) this._dequeueFile();
        return true;
    }

    skipQueueItem(itemId) {
        if (!this._m3Queue) return false;
        const res = this._m3Queue.skipItem(this._peerId, itemId, '已跳过');
        if (!res) return false;
        if (res.wasActive) {
            this._itemSkipped = true;
            this._sendControlJSON({ type: 'transfer-control', action: 'skip', transferId: this._transferId, itemId });
            this._resetTransfer('已跳过当前文件', { retryable: false, clearQueue: false, advanceNext: true, skipMarkFail: true });
        }
        return true;
    }

    removeQueueItem(itemId) {
        if (!this._m3Queue) return false;
        const res = this._m3Queue.removeItem(this._peerId, itemId);
        if (!res) return false;
        if (res.wasActive) {
            this._itemSkipped = true;
            this._resetTransfer('已移除当前文件', { retryable: false, clearQueue: false, advanceNext: true, skipMarkFail: true });
        }
        return true;
    }

    retryQueueItem(itemId) {
        if (!this._m3Queue) return false;
        const it = this._m3Queue.retryItem(this._peerId, itemId);
        if (!it) return false;
        if (!this._busy) this._dequeueFile();
        return true;
    }

    /**
     * 发送端缩略图（D3/A-07）：仅对魔数命中的真实位图生成 ≤320px JPEG，
     * Base64 总长 ≤14000；1 秒超时或任何失败一律返回空串，绝不阻塞主流程。
     */
    async _buildImageThumbnail(file) {
        if (!file || !/^image\//.test(file.type || '') || file.size > 20 * 1024 * 1024) return '';
        if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return '';
        let timer = null;
        try {
            const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
            const isJpeg = head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF;
            const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47;
            const isGif = head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38;
            const isWebp = head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
                head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50;
            const isBmp = head[0] === 0x42 && head[1] === 0x4D;
            // 魔数不命中（含 SVG/HTML 伪装图片）一律不生成
            if (!(isJpeg || isPng || isGif || isWebp || isBmp)) return '';
            const make = (async () => {
                let bmp = null;
                try {
                    bmp = await createImageBitmap(file);
                    let scale = Math.min(1, 320 / Math.max(bmp.width || 1, bmp.height || 1));
                    for (let round = 0; round < 3; round++) {
                        const w = Math.max(1, Math.round((bmp.width || 1) * scale));
                        const h = Math.max(1, Math.round((bmp.height || 1) * scale));
                        const canvas = document.createElement('canvas');
                        canvas.width = w;
                        canvas.height = h;
                        const ctx = canvas.getContext('2d');
                        if (!ctx) return '';
                        ctx.drawImage(bmp, 0, 0, w, h);
                        for (const q of [0.65, 0.5, 0.3]) {
                            const url = canvas.toDataURL('image/jpeg', q);
                            if (url.length <= 14000) return url;
                        }
                        scale *= 0.75;
                    }
                    return '';
                } finally {
                    // ImageBitmap 必须在 make 内部释放，超时后到达也能回收（S-09）
                    if (bmp && typeof bmp.close === 'function') {
                        try { bmp.close(); } catch (e) {}
                    }
                }
            })().catch(() => '');
            const timeout = new Promise(resolve => {
                timer = setTimeout(() => resolve('__TIMEOUT__'), 1000);
            });
            const result = await Promise.race([make, timeout]);
            return result === '__TIMEOUT__' ? '' : (result || '');
        } catch (e) {
            return '';
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async _sendFile(file, queueItem) {
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        this._busy = true;
        this._state = 'sending';
        this._cancelled = false;
        this._transferId = Math.random().toString(36).slice(2, 10);
        const tid = this._transferId;
        const resumeKey = this._makeResumeKey(file);
        const qItem = queueItem || this._activeQueueItem || null;
        let fileFingerprint = (qItem && qItem.fileFingerprint) || null;
        if (!fileFingerprint && typeof window !== 'undefined' && window.M3ResumeStore && file && file.size >= 64 * 1024 * 1024) {
            try {
                const fp = await window.M3ResumeStore.computeSampledFingerprint(file);
                fileFingerprint = fp && fp.fingerprint ? fp.fingerprint : null;
                if (qItem && this._m3Queue && fileFingerprint) {
                    this._m3Queue.setItemFingerprint(this._peerId, qItem.itemId, fileFingerprint);
                }
            } catch (_) { /* ignore */ }
        }
        const prevMeta = this._lastInterruptedMeta;
        const isSameRetry = !!(prevMeta && prevMeta.resumeKey === resumeKey &&
            (Date.now() - prevMeta.at < 180000));
        const prevConnectFailed = !!(isSameRetry && prevMeta.connectFailed);
        const shouldQueryResume = !!((isSameRetry && prevMeta.bytesSent > 0 && file.size > 0) || (fileFingerprint && file.size > 0));
        if (isSameRetry) this._lastInterruptedMeta = null;
        // 建连/查询阶段若再次中断，用旧断点兜底，避免 bytesSent 被覆写成 0 丢失续传
        this._pendingResumeHint = (isSameRetry && prevMeta && prevMeta.bytesSent > 0) ? prevMeta.bytesSent : 0;

        this._bytesSent = 0;
        this._lastDeliveredBytes = 0;
        this._sendTotalBytes = file.size;
        this._fileName = file.name;
        this._currentFile = file;
        this._lastInterruptedFile = null;
        this._stallWarned = false;
        this._stallRestartTried = false;
        this._lastProgressAt = Date.now();
        if (typeof document !== 'undefined' && document.hidden && !this._hiddenAt) {
            this._hiddenAt = Date.now();
        }

        // 点击发送即通过信令通道通知接收端，避免跨网建连期间接收端全程无感知
        this._notifyTransfer('connecting', file);
        // 分阶段建连：WS 探活 → 常规直连/STUN → 自动切换服务器中转
        let ready = null;
        try {
            ready = await this._waitForChannelOpenStaged({
                totalTimeoutMs: 35000,
                preferRelay: prevConnectFailed,
                transferId: tid,
            });
        } catch (e) {
            ready = null;
        }
        if (this._cancelled || !this._busy || this._transferId !== tid) return;
        if (!ready) {
            if (this._cleanupStuckConnection) this._cleanupStuckConnection();
            this._notifyTransfer('failed', file);
            this._resetTransfer('连接尚未建立，请稍后重试', { connectFailed: true });
            return;
        }

        // 中断重传同一文件：先向接收端确认已落盘/暂存偏移量，实现字节级断点续传
        let resumeOffset = 0;
        if (shouldQueryResume) {
            resumeOffset = await this._queryResumeOffset(tid, resumeKey, file, fileFingerprint);
            if (this._cancelled || !this._busy || this._transferId !== tid) return;
            if (resumeOffset > 0 && resumeOffset < file.size) {
                const pct = Math.floor((resumeOffset / file.size) * 100);
                Events.fire('notify-user', `已从 ${pct}% 断点续传`);
            } else {
                resumeOffset = 0;
            }
        }

        const thumb = await this._buildImageThumbnail(file);
        if (this._cancelled || !this._busy || this._transferId !== tid) return;
        this._pendingResumeHint = 0;
        this._bytesSent = resumeOffset;
        this._lastDeliveredBytes = resumeOffset;
        this.sendJSON({
            type: 'header',
            name: file.name,
            mime: file.type,
            size: file.size,
            transferId: tid,
            resumeKey: resumeKey,
            fileFingerprint: fileFingerprint || undefined,
            batchId: qItem ? qItem.batchId : undefined,
            itemId: qItem ? qItem.itemId : undefined,
            itemIndex: qItem ? qItem.itemIndex : undefined,
            batchTotal: qItem ? qItem.batchTotal : undefined,
            resumeOffset: resumeOffset || undefined,
            thumb: thumb || undefined,
        });
        // header 发送可能因通道关闭触发复位，必须复核再进入 sending（S-05）
        if (this._cancelled || !this._busy || this._transferId !== tid) return;
        Events.fire('transfer-state', {
            peerId: this._peerId,
            state: 'sending',
            name: file.name,
            size: file.size,
            transferId: tid,
            resumeKey: resumeKey,
            fileFingerprint: fileFingerprint || undefined,
            batchId: qItem ? qItem.batchId : undefined,
            itemId: qItem ? qItem.itemId : undefined,
            itemIndex: qItem ? qItem.itemIndex : 0,
            batchTotal: qItem ? qItem.batchTotal : 1,
        });
        this._startSendMeters();
        this._startWatchdog();

        const maxMsg = this._conn && this._conn.sctp && this._conn.sctp.maxMessageSize;
        const chunkSize = maxMsg ? Math.min(32768, Math.floor(maxMsg / 2)) : 32768;
        this._chunker = new FileChunker(file,
            chunk => this._sendChunk(chunk, tid),
            offset => this._onPartitionEnd(offset),
            chunkSize,
            resumeOffset);
        await this._chunker.nextPartition();
    }

    async _sendChunk(chunk, tid) {
        if (this._cancelled || !this._busy || this._transferId !== tid) return;
        await this._waitForDrain(tid);
        if (this._cancelled || !this._busy || this._transferId !== tid) return;
        if (!this._channel || this._channel.readyState !== 'open') {
            this._resetTransfer('传输通道已关闭');
            return;
        }
        // 文字优先：发文字后短暂让行（最多 300 ms），让控制消息先出队（D1）
        if (this._textYieldUntil > Date.now()) {
            await new Promise(r => setTimeout(r, Math.min(300, this._textYieldUntil - Date.now())));
            if (this._cancelled || !this._busy || this._transferId !== tid) return;
        }
        try {
            this._channel.send(chunk);
            this._channel._hadTraffic = true;
        } catch (e) {
            this._resetTransfer('发送失败');
            return;
        }
        this._bytesSent += chunk.byteLength;
        const delivered = Math.max(0, this._bytesSent - (this._channel ? this._channel.bufferedAmount : 0));
        if (delivered > (this._lastDeliveredBytes || 0) || this._bytesSent <= this._drainHighWater()) {
            this._lastDeliveredBytes = Math.max(this._lastDeliveredBytes || 0, delivered);
            this._lastProgressAt = Date.now();
            this._stallWarned = false;
        }
        // 速率与界面刷新统一交给 500 毫秒定时器，避免逐片采样产生大量 0 增量
    }

    /**
     * 发送端速率采样：每秒记录一次「已写入字节减缓冲量」，窗口 5 秒。
     */
    _startSendMeters() {
        const bufferedBytes = () => Math.max(0,
            this._bytesSent - (this._channel ? this._channel.bufferedAmount : 0));
        this._rate.start(bufferedBytes);
        clearInterval(this._uiTimer);
        this._uiTimer = setInterval(() => this._emitSendProgress(), 500);
        this._emitSendProgress();
    }

    _emitSendProgress() {
        if (!this._busy) return;
        const delivered = Math.max(0,
            this._bytesSent - (this._channel ? this._channel.bufferedAmount : 0));
        if (delivered > (this._lastDeliveredBytes || 0)) {
            this._lastDeliveredBytes = delivered;
            this._lastProgressAt = Date.now();
            this._stallWarned = false;
        }
        const bps = this._rate.bps;
        let etaSec = null;
        if (bps >= 1024 && this._sendTotalBytes > delivered) {
            const seconds = Math.round((this._sendTotalBytes - delivered) / bps);
            if (seconds <= 86400) etaSec = seconds;
        }
        Events.fire('transfer-progress', {
            peerId: this._peerId,
            name: this._fileName,
            sent: delivered,
            total: this._sendTotalBytes,
            bps,
            etaSec,
            transferId: this._transferId,
        });
    }

    /**
     * 速率自适应背压水位（D1）：初值 64 KB；有速率后 clamp(bps*0.35, 64 KB, 1 MB)，
     * 低水位为高水位一半。水位越低，文字排在文件分片后的等待越短。
     */
    _drainHighWater() {
        const ctrlOpen = !!(this._ctrlChannel && this._ctrlChannel.readyState === 'open');
        const bps = this._rate && this._rate.bps;
        if (ctrlOpen) {
            // 控制通道独立时可放宽首窗，但严格 FIFO 兜底（多 stream 不保证跨流优先）下
            // 窗口过大会把文字排在文件分片之后；96 KB 在 164 KB/s 慢链路上仍能保证文字 <1s，
            // 动态 bps*0.5 再随吞吐长到 2 MB，兼顾高 RTT 跨网吞吐。
            if (!bps || bps < 1024) return 98304; // 96 KB
            return Math.min(2097152, Math.max(98304, Math.round(bps * 0.5)));
        }
        if (!bps || bps < 1024) return 65536;
        return Math.min(524288, Math.max(65536, Math.round(bps * 0.35)));
    }

    /**
     * 缓冲背压：超过自适应高水位时暂停写入，等降到低水位再继续。
     * 严格循环等待并设 4 MB 硬上限，防止慢网超时后继续灌入撑爆 SCTP 队列。
     */
    async _waitForDrain(tid) {
        const HARD_CAP = 4 * 1024 * 1024;
        while (true) {
            if (this._cancelled || !this._busy || (tid && this._transferId !== tid)) return;
            const channel = this._channel;
            if (!channel || channel.readyState !== 'open') return;
            const high = this._drainHighWater();
            if (channel.bufferedAmount < high && channel.bufferedAmount < HARD_CAP) return;
            await new Promise((resolve) => {
                let done = false;
                let timer = null;
                const startDelivered = Math.max(0, this._bytesSent - channel.bufferedAmount);
                const finish = () => {
                    if (done) return;
                    done = true;
                    channel.removeEventListener('bufferedamountlow', finish);
                    channel.removeEventListener('close', finish);
                    clearTimeout(timer);
                    const nowDelivered = Math.max(0, this._bytesSent - channel.bufferedAmount);
                    if (nowDelivered > startDelivered) {
                        this._lastDeliveredBytes = Math.max(this._lastDeliveredBytes || 0, nowDelivered);
                        this._lastProgressAt = Date.now();
                        this._stallWarned = false;
                    }
                    resolve();
                };
                channel.bufferedAmountLowThreshold = Math.max(32768, Math.floor(high / 2));
                channel.addEventListener('bufferedamountlow', finish);
                channel.addEventListener('close', finish);
                timer = setTimeout(finish, 3000);
            });
        }
    }

    /**
     * 分阶段建连等待：WS 探活 → 常规直连/STUN → 自动升级服务器中转。
     */
    async _waitForChannelOpenStaged(opts) {
        const cfg = opts || {};
        const totalMs = cfg.totalTimeoutMs || 35000;
        const tid = cfg.transferId || '';
        const isStillValid = () => !this._destroyed && !this._cancelled &&
            (!tid || this._transferId === tid);

        if (this._channel && this._channel.readyState === 'open') return this._channel;

        const deadline = Date.now() + totalMs;
        this._connectingStage = true;

        if (this._server && typeof this._server.probeAlive === 'function') {
            const wsOk = await this._server.probeAlive(Math.min(6000, Math.max(1500, deadline - Date.now())));
            if (!isStillValid()) { this._connectingStage = false; return null; }
            if (!wsOk && typeof this._server.waitForOpen === 'function') {
                Events.fire('notify-user', '信令重连中，请稍候…');
                await this._server.waitForOpen(Math.min(6000, Math.max(1000, deadline - Date.now())));
            }
            if (!isStillValid()) { this._connectingStage = false; return null; }
        }
        if (this._channel && this._channel.readyState === 'open') {
            this._connectingStage = false;
            return this._channel;
        }

        if (typeof this._prepareConnectionForSend === 'function') {
            this._prepareConnectionForSend();
        }

        const stage1Ms = cfg.preferRelay ? 5000 : 12000;
        let stageTimers = [];
        let escalated = false;
        let hintShown = false;

        const clearStageTimers = () => {
            for (const t of stageTimers) clearTimeout(t);
            stageTimers = [];
        };

        const triggerRelayEscalation = async () => {
            if (escalated || !isStillValid()) return;
            if (this._channel && this._channel.readyState === 'open') return;
            escalated = true;
            if (window.IceConfigManager && typeof window.IceConfigManager.fetch === 'function') {
                try { await window.IceConfigManager.fetch(); } catch (e) {}
            }
            if (!isStillValid() || (this._channel && this._channel.readyState === 'open')) return;
            const canRelay = (!this._mode || this._mode === 'auto') &&
                typeof this._hasTurnServers === 'function' && this._hasTurnServers();
            if (canRelay) {
                this._autoRelayFallback = true;
                Events.fire('notify-user', '直连较慢，正在切换服务器中转通道…');
            } else {
                Events.fire('notify-user', '正在重新建立传输通道…');
            }
            if (typeof this._rebuildConnection === 'function') {
                this._rebuildConnection({ forceOffer: true });
            }
        };

        this._onConnectFailedHook = () => {
            if (!escalated && isStillValid()) triggerRelayEscalation();
        };

        stageTimers.push(setTimeout(() => {
            if (!isStillValid() || hintShown) return;
            if (this._channel && this._channel.readyState === 'open') return;
            hintShown = true;
            Events.fire('notify-user', '正在建立加密通道，请稍候…');
        }, 4000));

        if (stage1Ms > 8000) {
            stageTimers.push(setTimeout(() => {
                if (!isStillValid() || escalated) return;
                if (this._channel && this._channel.readyState === 'open') return;
                if (this._conn && this._conn.signalingState === 'have-local-offer' && this._conn.localDescription) {
                    this._sendSignal({ sdp: this._conn.localDescription });
                }
            }, 8000));
        }

        stageTimers.push(setTimeout(() => {
            triggerRelayEscalation();
        }, stage1Ms));

        try {
            const remaining = Math.max(2000, deadline - Date.now());
            const ch = await this._waitForChannelOpen(remaining);
            if (ch && this._autoRelayFallback) {
                Events.fire('notify-user', '已切换服务器中转通道');
            }
            return ch;
        } finally {
            clearStageTimers();
            this._onConnectFailedHook = null;
            this._connectingStage = false;
        }
    }

    /**
     * 等待当前胜出通道打开；未建通道时触发一次建通道，避免死等旧实例。
     */
    _waitForChannelOpen(timeoutMs) {
        if (this._channel && this._channel.readyState === 'open') return Promise.resolve(this._channel);
        if (this._ensureSendChannel) this._ensureSendChannel();
        if (this._channel && this._channel.readyState === 'open') return Promise.resolve(this._channel);
        return new Promise((resolve, reject) => {
            this._channelWaiters = this._channelWaiters || [];
            const timer = setTimeout(() => {
                const i = this._channelWaiters.findIndex(w => w.timer === timer);
                if (i >= 0) this._channelWaiters.splice(i, 1);
                reject(new Error('CHANNEL_OPEN_TIMEOUT'));
            }, timeoutMs || 20000);
            this._channelWaiters.push({ resolve, reject, timer });
        });
    }

    _startWatchdog() {
        clearInterval(this._watchdog);
        this._watchdog = setInterval(() => {
            if (!this._busy) return;
            if (typeof document !== 'undefined' && document.hidden) return;
            if (Date.now() < (this._watchdogGraceUntil || 0)) return;
            const elapsed = Date.now() - this._lastProgressAt;
            const isLargeOrRelay = this._sendTotalBytes >= 50 * 1024 * 1024 ||
                this._autoRelayFallback || this._mode === 'relay';
            const limitMs = isLargeOrRelay ? 90000 : 60000;
            if (elapsed > 25000 && !this._stallWarned) {
                this._stallWarned = true;
                Events.fire('notify-user', '网络波动，正在等待恢复…');
            }
            if (elapsed > 40000 && !this._stallRestartTried && this._conn &&
                this._conn.iceConnectionState === 'disconnected' &&
                this._conn.signalingState === 'stable' && !this._makingOffer) {
                this._stallRestartTried = true;
                if (typeof this._makeOffer === 'function') this._makeOffer({ iceRestart: true });
            }
            if (elapsed > limitMs) {
                this._resetTransfer('传输超时，已复位');
            }
        }, 5000);
    }

    _onPartitionEnd(offset) {
        if (this._cancelled) return;
        this._sendControlJSON({ type: 'partition', offset: offset });
    }

    _onReceivedPartitionEnd(offset) {
        this._sendControlJSON({ type: 'partition-received', offset: offset });
    }

    _sendNextPartition() {
        if (!this._chunker || this._chunker.isFileEnd()) return;
        this._chunker.nextPartition();
    }

    _sendProgress(progress) {
        this._sendControlJSON({ type: 'progress', progress: progress });
    }

    _onMessage(message, sourceCh) {
        if (typeof message !== 'string') {
            this._onChunkReceived(message, sourceCh);
            return;
        }
        let data;
        try {
            data = JSON.parse(message);
        } catch (e) {
            return;
        }
        switch (data.type) {
            case 'header':
                this._onFileHeader(data, sourceCh);
                break;
            case 'resume-query':
                this._onResumeQuery(data);
                break;
            case 'transfer-control':
                if (data.action === 'pause' && this._state === 'sending' && this._activeQueueItem && this._m3Queue) {
                    this._m3Queue.pauseItem(this._peerId, this._activeQueueItem.itemId, data.reason === 'QUOTA_EXCEEDED' ? '对方磁盘空间不足已暂停' : '对方已暂停');
                    this._itemPaused = true;
                    this._resetTransfer('对方已暂停接收（断点已保留）', { retryable: true, clearQueue: false, preserveDiskResume: true, advanceNext: false, skipMarkFail: true });
                } else if (data.action === 'pause' && this._receiving && (!data.transferId || !this._transferId || data.transferId === this._transferId)) {
                /* M4_RX_PAUSE_HANDLER */
                const pausedTid = data.transferId || this._transferId || '';
                try { this._stashCurrentReceive(); } catch (_) {}
                this._receiving = false;
                this._digester = null;
                this._receiveChannel = null;
                if (this._transferId === pausedTid) this._transferId = '';
                if (typeof this._stopWatchdog === 'function') this._stopWatchdog();
                Events.fire('transfer-state', {
                    peerId: this._peerId,
                    state: 'idle',
                    reason: '对方已暂停传输，断点已保留',
                    retryable: true,
                    paused: true,
                    transferId: pausedTid
                });
            } else if (data.action === 'skip' && this._receiving) {
                    this._resetTransfer('发送端已跳过当前文件', { retryable: false, clearQueue: false });
                }
                break;
            case 'resume-ack':
                this._onResumeAck(data);
                break;
            case 'partition':
                this._onReceivedPartitionEnd(data);
                break;
            case 'partition-received':
                this._sendNextPartition();
                break;
            case 'progress':
                this._onDownloadProgress(data.progress);
                break;
            case 'transfer-complete':
                this._onTransferCompleted();
                break;
            case 'transfer-cancel':
                this._resetTransfer('对方取消了传输');
                break;
            case 'text':
                this._onTextReceived(data);
                break;
            default:
                break;
        }
    }

    _queryResumeOffset(tid, resumeKey, file, fileFingerprint) {
        if (!this._channel || this._channel.readyState !== 'open') return Promise.resolve(0);
        return new Promise((resolve) => {
            if (this._resumeWaiter) {
                clearTimeout(this._resumeWaiter.timer);
                try { this._resumeWaiter.resolve(0); } catch (e) {}
            }
            const timer = setTimeout(() => {
                if (this._resumeWaiter && this._resumeWaiter.transferId === tid) {
                    this._resumeWaiter = null;
                }
                resolve(0);
            }, 3000);
            this._resumeWaiter = { transferId: tid, resolve, timer };
            this.sendJSON({
                type: 'resume-query',
                transferId: tid,
                resumeKey: resumeKey,
                fileFingerprint: fileFingerprint || undefined,
                name: file.name,
                size: file.size,
            });
        });
    }

    _onResumeQuery(data) {
        // 断链 close 事件与重连后的 resume-query 存在竞态：查询可能先于 _resetTransfer 到达。
        // 此时当前 digester 仍持有连续前缀，现场暂存后再应答，避免 offset=0 从零重传。
        if (!this._stashedReceive && this._digester && this._receiving && this._receiveResumeKey) {
            this._stashCurrentReceive();
        }
        let offset = 0;
        const stashed = this._stashedReceive;
        if (stashed && stashed.digester &&
            stashed.resumeKey && stashed.resumeKey === data.resumeKey &&
            stashed.name === data.name && stashed.size === data.size &&
            stashed.digester.bytesReceived > 0 && stashed.digester.bytesReceived < stashed.size) {
            offset = stashed.digester.bytesReceived;
        } else {
            this._clearStashedReceive();
        }
        this._sendControlJSON({
            type: 'resume-ack',
            transferId: data.transferId || '',
            offset: offset,
        });
    }

    _onResumeAck(data) {
        const w = this._resumeWaiter;
        if (!w || (data.transferId && data.transferId !== w.transferId)) return;
        clearTimeout(w.timer);
        this._resumeWaiter = null;
        const offset = Number(data.offset) || 0;
        w.resolve(offset > 0 ? offset : 0);
    }

    _onFileHeader(header, sourceCh) {
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        this._receiveChannel = sourceCh || this._channel || null;
        this._receiveTransferId = header.transferId || '';
        this._receiveResumeKey = header.resumeKey || '';
        this._state = 'receiving';
        this._receiving = true;
        if (typeof document !== 'undefined' && document.hidden && !this._hiddenAt) {
            this._hiddenAt = Date.now();
        }
        this._recvTotalBytes = header.size || 0;
        // 缩略图严格白名单：仅接受 ≤14000 字符的 JPEG Base64（A-07）
        const thumb = (typeof header.thumb === 'string' &&
            /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,14000}$/.test(header.thumb)) ? header.thumb : '';
        const wantOffset = Number(header.resumeOffset) || 0;
        const stashed = this._stashedReceive;
        const canResume = !!(wantOffset > 0 && stashed && stashed.digester &&
            stashed.resumeKey === this._receiveResumeKey &&
            stashed.name === header.name &&
            stashed.size === header.size &&
            stashed.digester.bytesReceived === wantOffset);
        if (canResume) {
            clearTimeout(stashed.timer);
            this._stashedReceive = null;
            this._digester = stashed.digester;
            this._digester._frozen = false;
            this._receivedBytes = wantOffset;
            this._lastProgress = header.size > 0 ? (wantOffset / header.size) : 0;
        } else {
            this._clearStashedReceive();
            this._receivedBytes = 0;
            this._lastProgress = 0;
            this._digester = new FileDigester({
                name: header.name,
                mime: header.mime,
                size: header.size,
                thumb: thumb,
            }, file => this._onFileReceived(file));
        }
        this._startReceiveMeters();
        Events.fire('transfer-state', {
            peerId: this._peerId,
            state: 'receiving',
            name: header.name,
            size: header.size,
            transferId: this._receiveTransferId,
        });
    }

    /**
     * 接收端速率采样：累计收到字节，每秒采样一次，窗口 5 秒。
     */
    _startReceiveMeters() {
        this._recvLastProgressAt = Date.now();
        this._recvRate.start(() => this._receivedBytes || 0);
        clearInterval(this._recvUiTimer);
        this._recvUiTimer = setInterval(() => this._emitReceiveProgress(), 500);
        // 接收端看门狗：普通 60 秒、≥50 MB 或中转 90 秒，断链保留分片暂存支持续传
        clearInterval(this._recvWatchdog);
        this._recvWatchdog = setInterval(() => {
            if (!this._receiving) return;
            if (typeof document !== 'undefined' && document.hidden) return;
            if (Date.now() < (this._watchdogGraceUntil || 0)) return;
            const isLargeOrRelay = this._recvTotalBytes >= 50 * 1024 * 1024 ||
                this._autoRelayFallback || this._mode === 'relay';
            const limitMs = isLargeOrRelay ? 90000 : 60000;
            if (Date.now() - this._recvLastProgressAt > limitMs) {
                this._resetTransfer('接收超时，已复位');
            }
        }, 5000);
    }

    _emitReceiveProgress() {
        if (!this._receiving) return;
        const bps = this._recvRate.bps;
        let etaSec = null;
        if (bps >= 1024 && this._recvTotalBytes > this._receivedBytes) {
            const seconds = Math.round((this._recvTotalBytes - this._receivedBytes) / bps);
            if (seconds <= 86400) etaSec = seconds;
        }
        Events.fire('transfer-progress', {
            peerId: this._peerId,
            name: this._digester ? this._digester._name : '',
            sent: this._receivedBytes,
            total: this._recvTotalBytes,
            bps,
            etaSec,
            receiving: true,
            transferId: this._receiveTransferId,
        });
    }

    _onChunkReceived(chunk, sourceCh) {
        if (!chunk.byteLength) return;
        if (sourceCh && this._receiveChannel && sourceCh !== this._receiveChannel) return;
        const digester = this._digester;
        if (!digester || digester._frozen) return;
        this._receivedBytes = (this._receivedBytes || 0) + chunk.byteLength;
        this._recvLastProgressAt = Date.now();
        digester.unchunk(chunk);
        // 完成回调是同步的，可能已清空 _digester，必须重新判空（A-04 配套）
        if (!this._digester) return;
        const progress = this._digester.progress;
        this._onDownloadProgress(progress);
        if (progress - this._lastProgress < 0.02) return;
        this._lastProgress = progress;
        this._sendProgress(progress);
    }

    _onDownloadProgress(progress) {
        Events.fire('file-progress', { sender: this._peerId, progress: progress });
    }

    _onFileReceived(proxyFile) {
        Events.fire('file-progress', { sender: this._peerId, progress: 1 });
        Events.fire('file-received', proxyFile);
        this._sendControlJSON({ type: 'transfer-complete' });
        // 完成瞬间补齐 100%
        this._receivedBytes = this._recvTotalBytes;
        this._emitReceiveProgress();
        // 接收计时器无条件停止（并发互传时 _busy 为真也要停，S-03）
        clearInterval(this._recvUiTimer);
        this._recvUiTimer = null;
        clearInterval(this._recvWatchdog);
        this._recvWatchdog = null;
        this._recvRate.stop();
        this._receiving = false;
        this._digester = null;
        this._receiveResumeKey = '';
        this._receiveChannel = null;
        if (!this._busy) {
            Events.fire('transfer-state', { peerId: this._peerId, state: 'idle' });
            this._state = 'idle';
            this._hiddenAt = 0;
        } else {
            // 本端同时还在发送：恢复发送态，避免分片泵被状态守卫挡住
            this._state = 'sending';
        }
    
        if (typeof this._armIdleTimer === 'function') this._armIdleTimer();
    }

    _onTransferCompleted() {
        if (this._m3Queue && this._activeQueueItem) {
            this._m3Queue.completeItem(this._peerId, this._activeQueueItem.itemId);
            this._activeQueueItem = null;
        }
        this._onDownloadProgress(1);
        this._finishTransfer();
        Events.fire('notify-user', '文件传输完成');
    }

    _finishTransfer() {
        // 仅清理发送侧；接收进行中不得提前隐藏进度条/释放 WakeLock（A-04）
        clearInterval(this._watchdog);
        this._watchdog = null;
        clearInterval(this._uiTimer);
        this._uiTimer = null;
        this._rate.stop();
        this._busy = false;
        this._cancelled = false;
        this._chunker = null;
        this._currentFile = null;
        this._lastInterruptedFile = null;
        this._lastInterruptedMeta = null;
        this._pendingResumeHint = 0;
        if (!this._receiving) {
            this._state = 'idle';
            this._hiddenAt = 0;
            Events.fire('transfer-state', { peerId: this._peerId, state: 'idle' });
        } else {
            this._state = 'receiving';
        }
        this._dequeueFile();
    
        if (typeof this._armIdleTimer === 'function') this._armIdleTimer();
    }

    /**
     * 异常复位：通道关闭、对端离线、超时、取消都走这里，保证按钮不会卡死。
     */
    _resetTransfer(reason, opts) {
        if (this._state === 'idle' && !this._busy && !this._receiving) {
            // 已进入 idle 但仍显示重试按钮时，对端离线/离房必须清掉（S-04）
            if (opts && opts.retryable === false && this._lastInterruptedFile) {
                this._lastInterruptedFile = null;
                this._lastInterruptedMeta = null;
                Events.fire('transfer-state', {
                    peerId: this._peerId,
                    state: 'idle',
                    reason: reason,
                    retryable: false,
                });
            }
            if (opts && opts.retryable === false) this._clearStashedReceive();
            return;
        }
        // 先中止旧分片泵，防止它在新传输开始后继续灌旧分片（A-02）
        if (this._chunker) {
            try { this._chunker.abort(); } catch (e) {}
        }
        const allowRetry = !(opts && opts.retryable === false) &&
            !['已取消传输', '对方取消了传输'].includes(reason);
        if (this._resumeWaiter) {
            clearTimeout(this._resumeWaiter.timer);
            const w = this._resumeWaiter;
            this._resumeWaiter = null;
            try { w.resolve(0); } catch (e) {}
        }
        // 接收侧异常断链：暂存已收扁平 Blob 供 3 分钟内断点续传；取消/离线则立即释放
        if (this._receiving && this._digester) {
            if (allowRetry) {
                this._stashCurrentReceive();
            } else {
                this._clearStashedReceive();
                if (typeof this._digester.dispose === 'function') this._digester.dispose((opts && opts.preserveDiskResume) ? { keepFile: true, metaStatus: 'peer_offline' } : undefined);
            }
        } else if (!allowRetry) {
            this._clearStashedReceive();
        }
        // 缓存异常中断的文件供一键重试（对端离线/取消除外）
        if (this._currentFile && allowRetry) {
            this._lastInterruptedFile = this._currentFile;
            const delivered = Math.max(
                0,
                this._pendingResumeHint || 0,
                this._bytesSent - (this._channel ? this._channel.bufferedAmount : 0)
            );
            this._lastInterruptedMeta = {
                resumeKey: this._makeResumeKey(this._currentFile),
                file: this._currentFile,
                bytesSent: delivered,
                connectFailed: !!(opts && opts.connectFailed),
                at: Date.now(),
            };
        } else if (!allowRetry) {
            this._lastInterruptedFile = null;
            this._lastInterruptedMeta = null;
        }
        this._pendingResumeHint = 0;
        this._receiveChannel = null;
        this._currentFile = null;
        // 注意：不在此处清 _cancelled；取消标记由新传输的 _sendFile 清零
        const clearQueue = Boolean(opts && opts.clearQueue);
        const skipMarkFail = Boolean(opts && opts.skipMarkFail);
        const advanceNext = opts && typeof opts.advanceNext === 'boolean' ? opts.advanceNext : Boolean(this._m3Queue && !clearQueue);
        if (this._m3Queue) {
            if (clearQueue) {
                this._m3Queue.clearPeerQueue(this._peerId, reason || '已取消');
                this._filesQueue = [];
            } else if (this._activeQueueItem && !skipMarkFail) {
                this._m3Queue.failItem(this._peerId, this._activeQueueItem.itemId, reason || '传输中断');
            }
            this._activeQueueItem = null;
        } else if (clearQueue || !opts) {
            this._filesQueue = [];
        }
        clearInterval(this._watchdog);
        this._watchdog = null;
        clearInterval(this._uiTimer);
        this._uiTimer = null;
        clearInterval(this._recvUiTimer);
        this._recvUiTimer = null;
        clearInterval(this._recvWatchdog);
        this._recvWatchdog = null;
        this._rate.stop();
        this._recvRate.stop();
        this._busy = false;
        this._state = 'idle';
        this._receiving = false;
        this._hiddenAt = 0;
        this._chunker = null;
        this._digester = null;
        Events.fire('transfer-state', {
            peerId: this._peerId,
            state: 'idle',
            reason: reason,
            retryable: !!(allowRetry && this._lastInterruptedFile),
        });
        Events.fire('transfer-reset', {
            peerId: this._peerId,
            reason: reason,
            retryable: !!(allowRetry && this._lastInterruptedFile),
            itemIsolated: Boolean(this._m3Queue && !clearQueue),
        });
        if (this._m3Queue && advanceNext && !this._busy && this._m3Queue.nextQueuedItem(this._peerId)) {
            setTimeout(() => {
                if (!this._busy && this._m3Queue && this._m3Queue.nextQueuedItem(this._peerId)) {
                    this._dequeueFile();
                }
            }, 60);
        }
        Events.fire('file-progress', { sender: this._peerId, progress: 0, reset: true });
        if (reason) Events.fire('notify-user', reason);
    
        if (typeof this._armIdleTimer === 'function') this._armIdleTimer();
    }

    /**
     * 用户主动取消：先通知对端，再立即复位。
     */
    cancelTransfer() {
        if (!this._busy) return;
        const transferId = this._transferId;
        this._cancelled = true;
        // 走控制通道，避免通道未就绪时 _send 抢先复位导致「取消变失败」（R-03）
        this._sendControlJSON({ type: 'transfer-cancel', transferId: transferId });
        this._server.send({ type: 'transfer-cancel', to: this._peerId, transferId: transferId });
        this._resetTransfer('已取消传输', { retryable: false });
    }

    /**
     * 文字发送（D1）：优先走独立控制通道 ctrl-channel（negotiated id 100），
     * 冷启动时先等建连；异常只提示，绝不复位正在进行的文件传输（B-02）。
     */
    async sendText(text) {
        const unescaped = btoa(unescape(encodeURIComponent(text)));
        const payload = { type: 'text', text: unescaped };
        const ctrlOpen = this._ctrlChannel && this._ctrlChannel.readyState === 'open';
        const mainOpen = this._channel && this._channel.readyState === 'open';
        if (!ctrlOpen && !mainOpen) {
            try {
                await this._waitForChannelOpenStaged({ totalTimeoutMs: 20000 });
            } catch (e) {}
        }
        this._textYieldUntil = Date.now() + 300;
        if (this._sendControlJSON(payload)) return true;
        Events.fire('notify-user', '文字发送失败：连接尚未建立');
        return false;
    }

    /**
     * 控制类小消息：优先控制通道、降级主通道；任何异常只返回 false，
     * 绝不调用 _resetTransfer，防止掐断在途文件传输（B-02）。
     */
    _sendControlJSON(payload) {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const ch = this._ctrlChannel && this._ctrlChannel.readyState === 'open'
            ? this._ctrlChannel
            : (this._channel && this._channel.readyState === 'open' ? this._channel : null);
        if (!ch) return false;
        try {
            ch.send(text);
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * 一键重试：重发最近一次异常中断的文件（D2）。
     */
    retryLastFile() {
        const file = this._lastInterruptedFile;
        if (!file || this._busy) return false;
        this._lastInterruptedFile = null;
        this.sendFiles([file]);
        return true;
    }

    /**
     * 建连预通知：经 WebSocket 信令通道把「准备发送」与「建连失败」告知接收端。
     */
    _notifyTransfer(stage, file) {
        try {
            this._server.send({
                type: 'transfer-notify',
                to: this._peerId,
                stage: stage,
                fileName: file && file.name ? file.name : '',
                fileSize: file && file.size ? file.size : 0,
            });
        } catch (e) {}
    }

    _onTextReceived(message) {
        const escaped = decodeURIComponent(escape(atob(message.text)));
        Events.fire('text-received', { text: escaped, sender: this._peerId });
    }
}

class RTCPeer extends Peer {

    constructor(serverConnection, peerId, isCaller, opts) {
        // M7_IDLE_RECLAIM: 支持大教室延迟建壳(lazy)与 100s 空闲温和回收
        super(serverConnection, peerId);
        const cfg = opts || {};
        const globalIdle = (typeof window !== 'undefined' && Number.isFinite(Number(window.__P12_IDLE_TIMEOUT_MS)))
            ? Number(window.__P12_IDLE_TIMEOUT_MS)
            : 100000;
        this._idleTimeoutMs = Number.isFinite(Number(cfg.idleTimeoutMs)) && Number(cfg.idleTimeoutMs) > 0
            ? Number(cfg.idleTimeoutMs)
            : globalIdle;
        this._idleTimer = null;
        this._idleReleased = false;
        this._destroyed = false;
        this._isCaller = (isCaller !== false);
        if (!peerId) return;
        if (cfg.lazy && !isCaller) {
            this._idleReleased = true;
            return;
        }
        this._connect(peerId, this._isCaller);
    }

    /**
     * 建立或复用 RTCPeerConnection。被动端只挂 ondatachannel 等 offer，
     * 主动端才创建 DataChannel 并发出 offer。
     */
    _connect(peerId, isCaller) {
        if (!this._conn) {
            this._openConnection(peerId, isCaller);
            this._conn.ondatachannel = e => {
                if (e.channel && e.channel.id === 100) {
                    this._installCtrlChannel(e.channel);
                    return;
                }
                e.channel._isLocal = false;
                this._installWinningChannel(e.channel);
            };
        }
        if (isCaller) this._ensureSendChannel();
    }

    _openConnection(peerId, isCaller) {
        this._isCaller = isCaller;
        this._peerId = peerId;
        this._conn = new RTCPeerConnection(this._rtcConfig());
        this._pendingLocalIce = [];
        this._pendingRemoteIce = [];
        this._iceTimer = null;
        this._makingOffer = false;
        this._conn.onicecandidate = e => this._onIceCandidate(e);
        this._conn.onconnectionstatechange = e => this._onConnectionStateChange(e);
        this._conn.oniceconnectionstatechange = e => this._onIceConnectionStateChange(e);
        this._ensureCtrlChannel();
    }

    /**
     * 独立控制通道（D1）：negotiated + 固定 id 100，不需要 SDP 再协商，
     * 与文件通道走同一条 SCTP 关联的不同 stream，小消息可迅速出队。
     */
    _ensureCtrlChannel() {
        if (!this._conn || this._conn.signalingState === 'closed') return;
        if (this._ctrlChannel && this._ctrlChannel.readyState !== 'closed') return;
        let ch = null;
        try {
            ch = this._conn.createDataChannel('ctrl-channel', {
                negotiated: true,
                id: 100,
                ordered: true,
            });
        } catch (e) {
            this._ctrlChannel = null;
            return;
        }
        this._installCtrlChannel(ch);
    }

    _installCtrlChannel(ch) {
        if (!ch) return;
        this._ctrlChannel = ch;
        ch.binaryType = 'arraybuffer';
        ch.onmessage = e => this._onMessage(e.data, ch);
        ch.onerror = () => {};
        if (ch.readyState !== 'open') {
            ch.onopen = () => {};
        }
        ch.onclose = () => {
            if (this._ctrlChannel === ch) this._ctrlChannel = null;
        };
    }

    /**
     * RFC 8829 完美协商：双方 id 字典序小的一方为礼让方。
     */
    _isPolite() {
        const mine = String(window.__myPeerId || '');
        const theirs = String(this._peerId || '');
        if (mine && theirs) return mine < theirs;
        return !this._isCaller;
    }

    _hasTurnServers() {
        const list = (RTCPeer.config && RTCPeer.config.iceServers) || [];
        return list.some(server => {
            const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
            return urls.some(u => /^turns?:/i.test(String(u || '')));
        });
    }

    /**
     * 按连接方式生成 RTCPeerConnection 配置。
     * auto: 原配置；lan: 仅 host 候选；wan: 仅 STUN；relay: 强制中转。
     */
    _rtcConfig() {
        const base = RTCPeer.config;
        const cfg = {
            sdpSemantics: base.sdpSemantics,
            iceServers: base.iceServers || [],
            iceTransportPolicy: base.iceTransportPolicy,
        };
        const mode = this._mode || 'auto';
        if (mode === 'relay' || (mode === 'auto' && this._autoRelayFallback)) {
            cfg.iceTransportPolicy = 'relay';
        } else if (mode === 'lan') {
            cfg.iceServers = [];
            cfg.iceTransportPolicy = 'all';
        } else if (mode === 'wan') {
            cfg.iceTransportPolicy = 'all';
            cfg.iceServers = (base.iceServers || []).filter(server => {
                const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
                return urls.some(url => String(url).startsWith('stun:'));
            });
        }
        return cfg;
    }

    setMode(mode) {
        if (!['auto', 'lan', 'wan', 'relay'].includes(mode) || mode === this._mode) return;
        if (this._state === 'sending' || this._state === 'receiving') {
            try { this.cancelTransfer(); } catch (e) {}
            Events.fire('notify-user', '已切换连接方式，当前传输已取消，请重新发送');
        }
        this._server.send({ type: 'conn-mode-switch', to: this._peerId, mode });
        this._applyMode(mode);
    }

    applyRemoteMode(mode) {
        if (!['auto', 'lan', 'wan', 'relay'].includes(mode)) return;
        this._applyMode(mode);
    }

    _applyMode(mode) {
        this._autoRelayFallback = false;
        this._mode = mode;
        this._rebuildConnection();
        clearTimeout(this._modeFallbackTimer);
        if (mode !== 'auto') {
            this._modeFallbackTimer = setTimeout(() => {
                if (this._mode !== 'auto' && (!this._channel || this._channel.readyState !== 'open')) {
                    Events.fire('notify-user', '当前网络不支持所选连接方式，已自动恢复「自动」');
                    this._server.send({ type: 'conn-mode-switch', to: this._peerId, mode: 'auto' });
                    this._mode = 'auto';
                    this._rebuildConnection();
                }
            }, 8000);
        }
    }

    _rebuildConnection(opts) {
        this._idleReleased = false;
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        if (this._destroyed) return;
        clearTimeout(this._rebuildTimer);
        this._rebuildTimer = null;
        this._stopPathPolling();
        if (this._server && typeof this._server.clearPendingSignals === 'function') {
            this._server.clearPendingSignals(this._peerId);
        }
        this._detachAndCloseChannel(this._channel);
        this._channel = null;
        this._detachAndCloseChannel(this._ctrlChannel);
        this._ctrlChannel = null;
        for (const extra of (this._extraChannels || []).splice(0)) {
            this._detachAndCloseChannel(extra);
        }
        this._detachConn(this._conn);
        this._conn = null;
        this._pendingLocalIce = [];
        this._pendingRemoteIce = [];
        this._makingOffer = false;
        // 保留 _channelWaiters：重建后新通道打开时统一唤醒等待中的发送（S-04）
        this._openConnection(this._peerId, this._isCaller);
        this._conn.ondatachannel = e => {
            if (e.channel && e.channel.id === 100) {
                this._installCtrlChannel(e.channel);
                return;
            }
            e.channel._isLocal = false;
            this._installWinningChannel(e.channel);
        };
        // passive：作为礼让方被动接远端新 Offer，不主动发 Offer（A-03）
        // forceOffer：发送方主动建连/自动切中转，即使为礼让方也要发 Offer
        if (opts && opts.forceOffer) {
            this._ensureSendChannel();
        } else if (!(opts && opts.passive) && !this._isPolite()) {
            this._ensureSendChannel();
        }
    }

    _prepareConnectionForSend() {
        this._idleReleased = false;
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        if (this._channel && this._channel.readyState === 'open') return;
        const now = Date.now();
        const broken = !this._conn ||
            this._conn.signalingState === 'closed' ||
            ['failed', 'closed'].includes(this._conn.connectionState) ||
            this._conn.iceConnectionState === 'failed';
        const stuckConnecting = !!(this._channel && this._channel.readyState === 'connecting' &&
            this._channelCreatedAt && (now - this._channelCreatedAt > 6000));
        const stuckOffer = !!(this._conn && this._conn.signalingState === 'have-local-offer' &&
            this._offerSentAt && (now - this._offerSentAt > 6000));
        if (broken || stuckConnecting || stuckOffer) {
            this._rebuildConnection({ forceOffer: true });
            return;
        }
        this._ensureSendChannel();
    }

    _cleanupStuckConnection() {
        this._stopPathPolling();
        if (this._server && typeof this._server.clearPendingSignals === 'function') {
            this._server.clearPendingSignals(this._peerId);
        }
        this._detachAndCloseChannel(this._channel);
        this._channel = null;
        this._detachAndCloseChannel(this._ctrlChannel);
        this._ctrlChannel = null;
        for (const extra of (this._extraChannels || []).splice(0)) {
            this._detachAndCloseChannel(extra);
        }
        this._detachConn(this._conn);
        this._conn = null;
        this._channelCreatedAt = 0;
        this._offerSentAt = 0;
    }

    /**
     * 解绑 4 个连接回调并关闭旧 PC，避免旧连接异步事件污染新连接（A-03）。
     */
    _detachConn(conn) {
        if (!conn) return;
        clearTimeout(this._iceTimer);
        this._iceTimer = null;
        this._pendingLocalIce = [];
        try {
            conn.onconnectionstatechange = null;
            conn.oniceconnectionstatechange = null;
            conn.onicecandidate = null;
            conn.ondatachannel = null;
        } catch (e) {}
        try { conn.close(); } catch (e) {}
    }

    /**
     * 解绑并关闭通道，防止弃用通道触发误复位。
     */
    _detachAndCloseChannel(ch) {
        if (!ch) return;
        ch.onopen = ch.onmessage = ch.onclose = ch.onerror = null;
        try { ch.close(); } catch (e) {}
    }

    /**
     * 副通道保收：碰撞窗口内已 open 的非胜出通道不掐断在途字节，
     * 仅保持可读，随 RTCPeer.close() 统一释放。
     */
    _keepChannelReadableOnly(ch) {
        if (!ch) return;
        ch.binaryType = 'arraybuffer';
        ch.onopen = null;
        ch.onclose = null;
        ch.onerror = null;
        ch.onmessage = e => {
            ch._hadTraffic = true;
            this._onMessage(e.data, ch);
        };
        this._extraChannels = this._extraChannels || [];
        if (!this._extraChannels.includes(ch)) this._extraChannels.push(ch);
    }

    /**
     * 唯一胜出通道裁决：
     * 1. 同侧新建替换通道或远端替换已建立旧通道时，直接解绑并关闭旧通道，防旧通道迟到 onclose 误复位与残留分片污染；
     * 2. 本端已在本地新通道发送业务帧时，保持当前发送通道不被中途切换；
     * 3. 真正的冷启动双端同时建链冲突，按礼让方规则裁决。
     */
    _installWinningChannel(incoming) {
        const cur = this._channel;
        if (cur && cur !== incoming && (cur.readyState === 'open' || cur.readyState === 'connecting')) {
            const sameSide = !!cur._isLocal === !!incoming._isLocal;
            const localSendingActive = !!(this._busy && !this._connectingStage &&
                cur._isLocal && !incoming._isLocal && cur.readyState === 'open' && cur._hadTraffic);
            const remoteReplacingEstablished = !sameSide && !localSendingActive &&
                !incoming._isLocal && cur.readyState === 'open' &&
                (this._receiving || cur._hadTraffic || (cur._openedAt && Date.now() - cur._openedAt > 3000));
            if (sameSide || remoteReplacingEstablished) {
                this._detachAndCloseChannel(cur);
            } else if (localSendingActive) {
                this._keepChannelReadableOnly(incoming);
                return false;
            } else {
                const keepIncoming = this._isPolite() ? !incoming._isLocal : incoming._isLocal;
                if (!keepIncoming) {
                    this._keepChannelReadableOnly(incoming);
                    return false;
                }
                this._keepChannelReadableOnly(cur);
            }
        }
        this._channel = incoming;
        incoming.binaryType = 'arraybuffer';
        incoming.onmessage = e => {
            if (this._channel === incoming) {
                incoming._hadTraffic = true;
                this._onMessage(e.data, incoming);
            }
        };
        incoming.onclose = () => {
            if (this._channel === incoming) this._onChannelClosed(incoming);
        };
        incoming.onerror = e => {
            if (this._channel === incoming) this._onChannelError(e);
        };
        if (incoming.readyState === 'open') {
            incoming._openedAt = incoming._openedAt || Date.now();
            this._flushChannelWaiters();
        } else {
            incoming.onopen = () => {
                if (this._channel !== incoming) return;
                incoming._openedAt = Date.now();
                this._flushChannelWaiters();
            };
        }
        return true;
    }

    _flushChannelWaiters() {
        const waiters = (this._channelWaiters || []).splice(0);
        for (const w of waiters) {
            clearTimeout(w.timer);
            w.resolve(this._channel);
        }
        if (typeof this._onChannelReady === 'function') this._onChannelReady();
    }

    _onChannelReady() {
        this._rebuildAttempts = 0;
        clearTimeout(this._rebuildTimer);
        this._rebuildTimer = null;
        this._ensureCtrlChannel();
        clearTimeout(this._modeFallbackTimer);
        if (window.DebugHUD) window.DebugHUD.log('dc', 'open ' + String(this._peerId).slice(0, 8));
        Events.fire('peer-channel-open', { peerId: this._peerId });
        this._startPathPolling();
        this.refreshPath();
    }

    /**
     * 发送前确保本地有数据通道：没有就创建通道并主动发起 offer。
     * 通道已 open/connecting 时直接返回，严禁重复发 Offer。
     */
    _ensureSendChannel() {
        if (this._channel && (this._channel.readyState === 'open' || this._channel.readyState === 'connecting')) return;
        if (!this._conn || this._conn.signalingState === 'closed') {
            // 礼让方 failed 后连接壳被置空：重建壳再建通道，避免 15 秒死等（A-02）
            this._connect(this._peerId, false);
        }
        if (!this._conn || this._conn.signalingState === 'closed') return;
        // 协商进行中不抢建通道，等待现有 offer/answer 完成或对端 ondatachannel
        if (this._conn.signalingState !== 'stable') return;
        const channel = this._conn.createDataChannel('data-channel', { ordered: true });
        channel._isLocal = true;
        this._channelCreatedAt = Date.now();
        if (!this._installWinningChannel(channel)) return;
        // SCTP 关联已连通时，新 DataChannel 通过 DCEP 带内直接打开，无需重复发 Offer 引发撞车
        const sctpReady = !!(this._conn.sctp && this._conn.sctp.state === 'connected' &&
            this._conn.connectionState === 'connected');
        if (!sctpReady) this._makeOffer();
    }

    async _makeOffer(offerOpts) {
        if (!this._conn || this._conn.signalingState === 'closed') return;
        this._makingOffer = true;
        try {
            const offer = await this._conn.createOffer(offerOpts || undefined);
            if (!this._conn || this._conn.signalingState !== 'stable') return;
            await this._conn.setLocalDescription(offer);
            this._offerSentAt = Date.now();
            this._sendSignal({ sdp: this._conn.localDescription });
        } catch (e) {
            this._onError(e);
        } finally {
            this._makingOffer = false;
        }
    }

    /**
     * ICE 候选微批处理：120 毫秒内的候选合并成一条信令发送，
     * 把一次建连的十余条消息压缩到三到四条，避免触发消息限流。
     */
    _onIceCandidate(event) {
        if (!event.candidate) return;
        if (!this._conn) return;
        this._pendingLocalIce.push(event.candidate);
        if (this._iceTimer) return;
        const flush = () => {
            const batch = this._pendingLocalIce.splice(0, 32);
            this._iceTimer = null;
            if (batch.length) this._sendSignal({ iceBatch: batch });
            if (this._pendingLocalIce.length && this._conn) {
                this._iceTimer = setTimeout(flush, 120);
            }
        };
        this._iceTimer = setTimeout(flush, 120);
    }

    onServerMessage(message) {
        this._idleReleased = false;
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        if (!this._conn) this._connect(message.sender, false);
        if (message.sdp) {
            this._onSdp(message.sdp);
        } else if (message.ice) {
            this._addRemoteIce(message.ice);
        } else if (message.iceBatch) {
            for (const candidate of message.iceBatch) this._addRemoteIce(candidate);
        }
    }

    /**
     * 远端 ICE 到达时若本地尚未完成 setRemoteDescription，先入队，
     * 待 SDP 应用后统一冲刷，避免 InvalidStateError 静默丢候选。
     * 远端队列与本地待发队列必须分离（A-01），避免本地候选被误喂给本端。
     */
    _addRemoteIce(ice) {
        if (!this._conn) this._connect(this._peerId, false);
        if (!this._conn || !this._conn.remoteDescription) {
            this._pendingRemoteIce.push(ice);
            return;
        }
        this._conn.addIceCandidate(new RTCIceCandidate(ice)).catch(() => {});
    }

    async _flushPendingIce() {
        if (!this._pendingRemoteIce || !this._pendingRemoteIce.length) return;
        const queue = this._pendingRemoteIce.splice(0);
        for (const ice of queue) {
            try {
                await this._conn.addIceCandidate(new RTCIceCandidate(ice));
            } catch (e) {}
        }
    }

    _extractFingerprint(sdpText) {
        if (!sdpText) return '';
        const m = String(sdpText).match(/a=fingerprint:[^\r\n]+/i);
        return m ? m[0] : '';
    }

    async _onSdp(sdp) {
        if (!this._conn) return;
        try {
            if (sdp.type === 'offer') {
                // 对端换了 PC（新 DTLS 指纹）或连接已坏：先建干净 PC 再接 Offer（A-03）
                const newFp = this._extractFingerprint(sdp.sdp);
                const oldFp = this._conn.remoteDescription
                    ? this._extractFingerprint(this._conn.remoteDescription.sdp) : '';
                const fpChanged = !!(this._conn.remoteDescription && newFp && oldFp && newFp !== oldFp);
                const connBroken = !!(this._conn.remoteDescription &&
                    ['failed', 'closed'].includes(this._conn.connectionState));
                if (fpChanged || connBroken) {
                    // 仅「建连等待阶段」（尚未发 resume-query/header/分片）跳过复位，
                    // 保留 _channelWaiters，被动重建后直接唤醒续传；已泵分片或正在接收仍复位。
                    const waitingForChannelOnly = !!(this._busy && this._connectingStage &&
                        !this._receiving && !this._chunker);
                    if ((this._busy || this._receiving) && !waitingForChannelOnly) {
                        this._resetTransfer('对端连接已重建');
                    }
                    this._rebuildConnection({ passive: true });
                    if (!this._conn) return;
                }
                const offerCollision = this._makingOffer || this._conn.signalingState !== 'stable';
                if (offerCollision && !this._isPolite()) return;
                if (offerCollision) {
                    if (this._channel && this._channel._isLocal) {
                        if (this._channel.readyState === 'open') {
                            this._keepChannelReadableOnly(this._channel);
                        } else {
                            this._detachAndCloseChannel(this._channel);
                        }
                        this._channel = null;
                    }
                    await this._conn.setLocalDescription({ type: 'rollback' });
                }
                await this._conn.setRemoteDescription(new RTCSessionDescription(sdp));
                await this._flushPendingIce();
                const answer = await this._conn.createAnswer();
                await this._conn.setLocalDescription(answer);
                this._sendSignal({ sdp: this._conn.localDescription });
            } else if (sdp.type === 'answer') {
                if (this._conn.signalingState !== 'have-local-offer') return;
                await this._conn.setRemoteDescription(new RTCSessionDescription(sdp));
                await this._flushPendingIce();
            }
        } catch (e) {
            this._onError(e);
        }
    }

    _onChannelError() {
        this._resetTransfer('传输通道异常');
    }

    _onChannelClosed(ch, opts) {
        if (this._destroyed) return;
        if (ch && this._channel !== ch) return;
        const fromFailed = !!(opts && opts.fromFailed);
        if (this._connectingStage && typeof this._onConnectFailedHook === 'function') {
            this._onConnectFailedHook();
            return;
        }
        this._stopPathPolling();
        this._resetTransfer('传输通道已关闭');
        if (this._rebuildTimer) return;
        if (!fromFailed && (!this._conn || this._conn.connectionState === 'closed')) return;
        // 对称重建（A-04/S-01）：仅非礼让方侧延迟重建，最多 3 次，通道打开后清零
        this._rebuildAttempts = this._rebuildAttempts || 0;
        if (this._isPolite() || this._rebuildAttempts >= 3) return;
        this._rebuildAttempts += 1;
        this._rebuildTimer = setTimeout(() => {
            this._rebuildTimer = null;
            if (this._destroyed || this._state !== 'idle') return;
            if (this._channel && (this._channel.readyState === 'open' || this._channel.readyState === 'connecting')) return;
            if (!fromFailed && this._conn &&
                this._conn.connectionState === 'connected' &&
                this._conn.signalingState === 'stable') {
                this._ensureSendChannel();
                return;
            }
            this._rebuildConnection();
        }, 800);
    }

    _onConnectionStateChange(e) {
        if (e && e.target && e.target !== this._conn) return;
        if (!this._conn) return;
        switch (this._conn.connectionState) {
            case 'connected':
                this.refreshPath();
                break;
            case 'disconnected':
                Events.fire('connection-path', { peerId: this._peerId, mode: 'unknown', label: '连接中断' });
                break;
            case 'failed': {
                // 解绑事件、关闭全部通道后再置空，避免泄漏与重复计数（S-01/A-09）
                const conn = this._conn;
                this._detachAndCloseChannel(this._channel);
                this._channel = null;
                this._detachAndCloseChannel(this._ctrlChannel);
                this._ctrlChannel = null;
                for (const extra of (this._extraChannels || []).splice(0)) {
                    this._detachAndCloseChannel(extra);
                }
                this._detachConn(conn);
                this._conn = null;
                if (this._connectingStage && typeof this._onConnectFailedHook === 'function') {
                    this._onConnectFailedHook();
                    break;
                }
                this._onChannelClosed(null, { fromFailed: true });
                break;
            }
        }
    }

    _onIceConnectionStateChange(e) {
        if (e && e.target && e.target !== this._conn) return;
        if (!this._conn) return;
        if (this._conn.iceConnectionState === 'failed') {
            if (this._connectingStage && typeof this._onConnectFailedHook === 'function') {
                this._onConnectFailedHook();
                return;
            }
            if (this._conn.signalingState === 'stable' && !this._makingOffer &&
                (!this._isPolite() || this._busy)) {
                this._makeOffer({ iceRestart: true });
            }
        }
    }

    _onError(error) {
        console.warn('RTC 错误', error);
    }

    _send(message) {
        const ch = this._channel;
        if (!ch || ch.readyState !== 'open') {
            this._resetTransfer('传输通道未就绪');
            return;
        }
        try {
            ch.send(message);
            ch._hadTraffic = true;
        } catch (e) {
            this._resetTransfer('发送失败');
        }
    }

    _sendSignal(signal) {
        signal.type = 'signal';
        signal.to = this._peerId;
        this._server.send(signal);
    }

    
    _clearIdleTimer() {
        if (this._idleTimer) {
            clearTimeout(this._idleTimer);
            this._idleTimer = null;
        }
    }

    _hasM3PendingOrPaused() {
        const q = this._m3Queue;
        if (!q) return false;
        if (typeof q.getSnapshot === 'function') {
            try {
                const snap = q.getSnapshot();
                const items = snap && Array.isArray(snap.items) ? snap.items : [];
                return items.some(it => it && it.peerId === this._peerId
                    && (it.state === 'sending' || it.state === 'queued' || it.state === 'paused' || it.state === 'paused_quota'));
            } catch (_) {}
        }
        if (typeof q.nextQueuedItem === 'function') {
            try { return !!q.nextQueuedItem(this._peerId); } catch (_) {}
        }
        return false;
    }

    _canReleaseIdleConnection() {
        if (this._destroyed || !this._conn) return false;
        if (this._busy || this._receiving || this._connectingStage) return false;
        if (this._state && this._state !== 'idle') return false;
        if (this._filesQueue && this._filesQueue.length > 0) return false;
        if (this._activeQueueItem) return false;
        if (this._hasM3PendingOrPaused()) return false;
        if (this._lastInterruptedFile || this._stashedReceive || this._resumeWaiter) return false;
        if (this._channelWaiters && this._channelWaiters.length > 0) return false;
        return true;
    }

    _armIdleTimer() {
        this._clearIdleTimer();
        if (this._destroyed || !this._conn || !this._idleTimeoutMs || this._idleTimeoutMs <= 0) return;
        this._idleTimer = setTimeout(() => {
            this._idleTimer = null;
            this._releaseIdleConnection();
        }, this._idleTimeoutMs);
    }

    _releaseIdleConnection() {
        this._clearIdleTimer();
        if (!this._canReleaseIdleConnection()) return false;
        if (this._pathTimer) { clearInterval(this._pathTimer); this._pathTimer = null; }
        if (this._rebuildTimer) { clearTimeout(this._rebuildTimer); this._rebuildTimer = null; }
        if (this._modeFallbackTimer) { clearTimeout(this._modeFallbackTimer); this._modeFallbackTimer = null; }
        const closeCh = (ch) => {
            if (!ch) return;
            try { ch.onmessage = null; ch.onopen = null; ch.onclose = null; ch.onerror = null; } catch (_) {}
            try { ch.close(); } catch (_) {}
        };
        closeCh(this._channel);
        closeCh(this._ctrlChannel);
        if (Array.isArray(this._extraChannels)) {
            this._extraChannels.forEach(closeCh);
            this._extraChannels = [];
        }
        const conn = this._conn;
        this._conn = null;
        this._channel = null;
        this._ctrlChannel = null;
        this._channelReady = false;
        this._idleReleased = true;
        if (conn) {
            if (typeof this._detachConn === 'function') {
                try { this._detachConn(conn); } catch (_) {}
            }
            try { conn.close(); } catch (_) {}
        }
        Events.fire('connection-path', {
            peerId: this._peerId,
            mode: 'unknown',
            label: '空闲已休眠',
            idleReleased: true
        });
        return true;
    }

    refresh() {
        if (this._idleReleased || this._destroyed) return;
        if (this._isConnected() || this._isConnecting()) return;
        this._connect(this._peerId, this._isCaller);
    }

    _isConnected() {
        return this._channel && this._channel.readyState === 'open';
    }

    _isConnecting() {
        return this._channel && this._channel.readyState === 'connecting';
    }

    _startPathPolling() {
        this._stopPathPolling();
        this._pathTimer = setInterval(() => this.refreshPath(), 2000);
    }

    _stopPathPolling() {
        clearInterval(this._pathTimer);
        this._pathTimer = null;
    }

    async refreshPath() {
        const path = await window.PathUtils.detectConnectionPath(this._conn);
        if (path) Events.fire('connection-path', Object.assign({ peerId: this._peerId }, path));
    }

    /**
     * 房间差量同步移除设备时调用：停定时器、关通道与连接、清缓冲。
     */
    close() {
        if (typeof this._clearIdleTimer === 'function') this._clearIdleTimer();
        this._destroyed = true;
        this._clearStashedReceive();
        if (this._server && typeof this._server.clearPendingSignals === 'function') {
            this._server.clearPendingSignals(this._peerId);
        }
        clearTimeout(this._modeFallbackTimer);
        clearTimeout(this._rebuildTimer);
        this._rebuildTimer = null;
        clearTimeout(this._iceTimer);
        this._iceTimer = null;
        if (typeof document !== 'undefined' && this._visibilityHandler) {
            document.removeEventListener('visibilitychange', this._visibilityHandler);
            this._visibilityHandler = null;
        }
        this._stopPathPolling();
        clearInterval(this._watchdog);
        this._watchdog = null;
        clearInterval(this._uiTimer);
        this._uiTimer = null;
        clearInterval(this._recvUiTimer);
        this._recvUiTimer = null;
        clearInterval(this._recvWatchdog);
        this._recvWatchdog = null;
        this._rate.stop();
        this._recvRate.stop();
        if (this._chunker) {
            try { this._chunker.abort(); } catch (e) {}
            this._chunker = null;
        }
        this._pendingLocalIce = [];
        this._pendingRemoteIce = [];
        for (const w of (this._channelWaiters || []).splice(0)) {
            clearTimeout(w.timer);
            try { w.reject(new Error('PEER_CLOSED')); } catch (e) {}
        }
        for (const extra of (this._extraChannels || []).splice(0)) {
            this._detachAndCloseChannel(extra);
        }
        this._detachAndCloseChannel(this._channel);
        this._detachAndCloseChannel(this._ctrlChannel);
        this._channel = null;
        this._ctrlChannel = null;
        this._detachConn(this._conn);
        this._conn = null;
    }
}

class PeersManager {

    constructor(serverConnection) {
        this.peers = {};
        this._server = serverConnection;
        if (typeof window !== 'undefined') window.__peersManager = this;
        Events.on('signal', e => this._onMessage(e.detail));
        Events.on('peers', e => this._onPeers(e.detail));
        Events.on('room-peers-sync', e => this._onRoomPeersSync(e.detail));
        Events.on('files-selected', e => this._onFilesSelected(e.detail));
        Events.on('send-text', e => this._onSendText(e.detail));
        Events.on('peer-left', e => this._onPeerLeft(e.detail));
        Events.on('batch-item-action', e => {
            const d = e && e.detail;
            if (!d || !d.peerId || !d.itemId) return;
            const peer = this.peers[d.peerId];
            if (!peer) return;
            if (d.action === 'pause') peer.pauseQueueItem(d.itemId);
            else if (d.action === 'resume') peer.resumeQueueItem(d.itemId);
            else if (d.action === 'skip') peer.skipQueueItem(d.itemId);
            else if (d.action === 'remove') peer.removeQueueItem(d.itemId);
            else if (d.action === 'retry') peer.retryQueueItem(d.itemId);
        });
        Events.on('transfer-cancel', e => this._onTransferCancel(e.detail));
        Events.on('conn-mode-switch', e => this._onRemoteMode(e.detail));
        Events.on('conn-mode-change', e => this._onModeChange(e.detail));
    }

    _onRemoteMode(detail) {
        const peer = this.peers[detail.sender];
        if (peer && peer.applyRemoteMode) peer.applyRemoteMode(detail.mode);
    }

    _onModeChange(detail) {
        const peer = this.peers[detail.peerId];
        if (peer && peer.setMode) peer.setMode(detail.mode);
    }

    _onMessage(message) {
        if (!this.peers[message.sender]) {
            // 被动端按需建对象，不主动发 Offer，等待对方协商
            this._ensurePeer(message.sender, false);
        }
        this.peers[message.sender].onServerMessage(message);
    }

    _ensurePeer(peerId, isCaller, rtcSupported, opts) {
        if (this.peers[peerId]) return this.peers[peerId];
        if (window.isRtcSupported && rtcSupported !== false) {
            this.peers[peerId] = new RTCPeer(this._server, peerId, isCaller !== false, opts);
        } else {
            this.peers[peerId] = new WSPeer(this._server, peerId);
        }
        return this.peers[peerId];
    }

    _onPeers(peers) {
        const largeLazy = (Array.isArray(peers) && peers.length > 10) || Object.keys(this.peers || {}).length >= 10;
        peers.forEach(peer => {
            if (this.peers[peer.id]) {
                this.peers[peer.id].refresh();
                return;
            }
            // 入房/发现阶段只建对象与连接壳，不主动发 Offer；真正发送时才建通道
            this._ensurePeer(peer.id, false, peer.rtcSupported, largeLazy ? { lazy: true } : undefined);
        });
    }

    /**
     * 房间成员集合差量同步：保留同 ID 对象，销毁不在新列表里的旧对象，
     * 避免切房时残留幽灵设备。
     */
    _onRoomPeersSync(newPeers) {
        const nextIds = new Set(newPeers.map(p => p.id));
        for (const oldId of Object.keys(this.peers)) {
            if (!nextIds.has(oldId)) {
                const peer = this.peers[oldId];
                // 传输中切房：先复位分片泵与 UI，再销毁连接（S-04）
                if (peer && peer._resetTransfer) {
                    try { peer._resetTransfer('对方已离开房间', { retryable: false, preserveDiskResume: true, advanceNext: false }); } catch (e) {}
                }
                try { if (peer && peer.close) peer.close(); } catch (e) {}
                delete this.peers[oldId];
                Events.fire('transfer-state', {
                    peerId: oldId,
                    state: 'idle',
                    reason: '对方已离开房间',
                    retryable: false,
                });
            }
        }
        this._onPeers(newPeers);
    }

    sendTo(peerId, message) {
        if (this.peers[peerId]) this.peers[peerId].send(message);
    }

    _onFilesSelected(message) {
        const peer = this.peers[message.to] || this._ensurePeer(message.to, true);
        if (peer) peer.sendFiles(message.files);
    }

    _onSendText(message) {
        const peer = this.peers[message.to] || this._ensurePeer(message.to, true);
        if (peer) peer.sendText(message.text);
    }

    _onTransferCancel(message) {
        const peer = this.peers[message.sender];
        if (peer && peer._resetTransfer) peer._resetTransfer('对方取消了传输');
    }

    _onPeerLeft(peerId) {
        const peer = this.peers[peerId];
        delete this.peers[peerId];
        if (peer && peer._resetTransfer) peer._resetTransfer('对方已离线', { retryable: false, preserveDiskResume: true, advanceNext: false });
        // 走统一 close()，释放连接、控制通道与 visibilitychange 监听
        if (peer && peer.close) {
            try { peer.close(); } catch (e) {}
        } else if (peer && peer._conn) {
            try { peer._conn.close(); } catch (e) {}
        }
        // 无条件兜底：对端已移除，UI 必须收起重试按钮（R-03/A-04）
        Events.fire('transfer-state', {
            peerId: peerId,
            state: 'idle',
            reason: '对方已离线',
            retryable: false,
        });
    }

    /**
     * 页面关闭时主动关闭全部 RTCPeerConnection，让浏览器立即回收 TURN 中继分配。
     */
    closeAll() {
        Object.keys(this.peers).forEach(peerId => {
            const peer = this.peers[peerId];
            try {
                if (peer && peer.close) peer.close();
                else if (peer && peer._conn) peer._conn.close();
            } catch (e) {}
            delete this.peers[peerId];
        });
    }
}

class WSPeer {
    constructor(serverConnection, peerId) {
        this._server = serverConnection;
        this._peerId = peerId;
    }
    close() {}
    _send(message) {
        message.to = this._peerId;
        this._server.send(message);
    }
    sendFiles(files) {
        Events.fire('notify-user', '对方浏览器不支持点对点传输');
    }
    sendText(text) {
        Events.fire('notify-user', '对方浏览器不支持点对点传输');
    }
}

class FileChunker {

    constructor(file, onChunk, onPartitionEnd, chunkSize, startOffset) {
        this._chunkSize = chunkSize || 32768;
        this._maxPartitionSize = 2 * 1048576; // 2 MB
        this._offset = Math.max(0, Math.min(file.size, Number(startOffset) || 0));
        this._partitionSize = 0;
        this._file = file;
        this._onChunk = onChunk;
        this._onPartitionEnd = onPartitionEnd;
        this._running = false;
        this._aborted = false;
    }

    async nextPartition() {
        if (this._running || this._aborted) return;
        this._running = true;
        this._partitionSize = 0;
        try {
            while (this._offset < this._file.size) {
                if (this._aborted) break;
                const end = Math.min(this._offset + this._chunkSize, this._file.size);
                const buffer = await this._file.slice(this._offset, end).arrayBuffer();
                this._offset = end;
                if (this._aborted) break;
                await this._onChunk(buffer);
                if (this._aborted) break;
                this._partitionSize += buffer.byteLength;
                if (this._partitionSize >= this._maxPartitionSize) {
                    // 分区标记只用于进度观察，不再阻塞发送：
                    // 慢速链路上确认消息排在数据之后，等确认会让传输停摆。
                    this._onPartitionEnd(this._offset);
                    this._partitionSize = 0;
                }
            }
        } finally {
            this._running = false;
        }
    }

    /**
     * 中止分片泵：取消/超时/断链后旧泵必须停，避免污染重试文件（A-02）。
     */
    abort() {
        this._aborted = true;
    }

    isFileEnd() {
        return this._offset >= this._file.size;
    }

    get progress() {
        return this._offset / this._file.size;
    }
}

class FileDigester {

    constructor(meta, callback) {
        this._compactedBlobs = [];
        this._pendingChunks = [];
        this._pendingBytes = 0;
        this._bytesReceived = 0;
        this._size = meta.size;
        this._mime = meta.mime || 'application/octet-stream';
        this._name = meta.name;
        this._thumb = meta.thumb || '';
        this._callback = callback;
        this.progress = 0;
        // 断点续传暂存后冻结：旧通道在途分片不得继续灌入，保证 resume-ack 偏移与
        // 头部到达时的 bytesReceived 严格一致（否则会退回从零重传）。
        this._frozen = false;
    }

    get bytesReceived() {
        return this._bytesReceived;
    }

    unchunk(chunk) {
        if (this._frozen) return;
        const len = chunk.byteLength || chunk.size || 0;
        if (!len) return;
        this._pendingChunks.push(chunk);
        this._pendingBytes += len;
        // 每累计 4 MB 压实为 1 块扁平 Blob（160 MB 仅 40 块），杜绝嵌套 Blob 链导致手机 OOM
        if (this._pendingBytes >= 4 * 1024 * 1024) {
            this._compactedBlobs.push(new Blob(this._pendingChunks));
            this._pendingChunks = [];
            this._pendingBytes = 0;
        }
        this._bytesReceived += len;
        this.progress = this._size > 0 ? (this._bytesReceived / this._size) : 1;
        if (isNaN(this.progress)) this.progress = 1;

        if (this._bytesReceived < this._size) return;
        const parts = this._pendingChunks.length
            ? this._compactedBlobs.concat(this._pendingChunks)
            : this._compactedBlobs;
        const blob = new Blob(parts, { type: this._mime });
        this._compactedBlobs = [];
        this._pendingChunks = [];
        this._pendingBytes = 0;
        this._callback({
            name: this._name,
            mime: this._mime,
            size: this._size,
            blob: blob,
            thumb: this._thumb,
        });
    }

    dispose() {
        this._compactedBlobs = [];
        this._pendingChunks = [];
        this._pendingBytes = 0;
    }
}

class Events {
    static fire(type, detail) {
        window.dispatchEvent(new CustomEvent(type, { detail: detail }));
    }

    static on(type, callback) {
        return window.addEventListener(type, callback, false);
    }

    static off(type, callback) {
        return window.removeEventListener(type, callback, false);
    }
}

RTCPeer.config = {
    sdpSemantics: 'unified-plan',
    iceServers: [],
    iceTransportPolicy: new URLSearchParams(location.search).get('forceRelay') === '1' ? 'relay' : 'all',
};
