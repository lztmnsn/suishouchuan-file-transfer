/*
 * 随手传（Suishouchuan）信令服务入口
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 重构为 HTTP + WebSocket 合并服务；新增 /health、/api/ice-config、
 *          /api/metrics；加入异常消息五层防护、身份签名、三级限流与心跳踢除
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const UAParser = require('ua-parser-js');

const config = require('./config');
const auth = require('./auth');
const { RoomManager } = require('./room-manager');
const { sanitizeDisplayName, classifyDeviceBase, resolveUniqueDisplayName } = require('./device-name');
const { SlidingWindowLimiter } = require('./rate-limiter');
const { buildIceConfig } = require('./turn-auth');
const { applyIceTransportPolicy } = require('./ice-policy');
const { Metrics } = require('./metrics');

const METRICS = new Metrics(config);

// 允许的客户端消息类型白名单（对应 FR-27 的异常消息防护）
const ALLOWED_TYPES = new Set([
    'disconnect',
    'ping',
    'pong',
    'signal',
    'room-create',
    'room-join',
    'room-leave',
    'transfer-cancel',
    'transfer-notify',
    'conn-mode-switch',
    'request-ice-config',
    'set-display-name',
]);

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.webmanifest': 'application/manifest+json',
};

class Peer {
    constructor(socket, request, peerId, ip) {
        this.socket = socket;
        this.id = peerId;
        this.ip = ip;
        this.rtcSupported = (request.url || '').indexOf('webrtc') > -1;
        this.lanKey = '';
        this.codeKey = null;
        this.isAlive = true;
        this.missedBeats = 0;
        this.lastBeat = Date.now();
        // 设备名源状态：客户端持久化的自定义名 + 按 UA 分类的设备大类
        let preferredName = '';
        try {
            preferredName = new URL(request.url || '/', 'http://localhost').searchParams.get('preferredName') || '';
        } catch (e) {
            preferredName = '';
        }
        this.preferredName = sanitizeDisplayName(preferredName);
        this.deviceBase = classifyDeviceBase(request.headers['user-agent'] || '');
        this.name = this._buildName(request);
    }

    _buildName(request, usedNames) {
        const ua = new UAParser(request.headers['user-agent'] || '').getResult();
        let deviceName = '';
        if (ua.os && ua.os.name) {
            deviceName = ua.os.name.replace('Mac OS', 'Mac') + ' ';
        }
        if (ua.device.model) {
            deviceName += ua.device.model;
        } else if (ua.browser && ua.browser.name) {
            deviceName += ua.browser.name;
        }
        if (!deviceName) deviceName = '未知设备';

        const displayName = resolveUniqueDisplayName({
            preferredName: this.preferredName,
            deviceBase: this.deviceBase,
            usedNames: usedNames || [],
        });
        return {
            model: ua.device.model,
            os: ua.os.name,
            browser: ua.browser.name,
            type: ua.device.type,
            deviceName,
            displayName,
        };
    }

    getInfo() {
        return {
            id: this.id,
            name: this.name,
            rtcSupported: this.rtcSupported,
        };
    }
}

class SuishouchuanServer {
    constructor() {
        this._peerById = new Map();
        this._peerCountByIp = new Map();
        this._connLimiter = new SlidingWindowLimiter(config.maxConcurrentPerIp, 60 * 1000);
        this._roomCreateLimiter = new SlidingWindowLimiter(config.roomCreatePerMin, 60 * 1000);
        this._joinLimiter = new SlidingWindowLimiter(config.joinAttemptPerMin, 60 * 1000);
        this._validJoinLimiter = new SlidingWindowLimiter(config.joinSuccessRatePerMin || 150, 60 * 1000);
        this._roomStatusLimiter = new SlidingWindowLimiter(config.roomStatusRatePerMin || 180, 60 * 1000);
        this._joinCooldown = new Map(); // ip -> until ts
        this._msgLimiter = new SlidingWindowLimiter(config.msgRatePerSec, 1000);

        this._rooms = new RoomManager({ ...config, roomBroadcastDebounceMs: config.roomBroadcastDebounceMs }, {
            send: (peer, message) => this._send(peer, message),
            onEvent: (name) => {
                if (name === 'room-created') METRICS.inc('roomsCreated');
                if (name === 'room-joined') METRICS.inc('roomJoins');
                if (name === 'room-expired') METRICS.log('info', 'room-expired', {});
            },
        });

        this._httpServer = http.createServer((req, res) => this._onHttp(req, res));
        this._wss = new WebSocket.Server({
            noServer: true,
            maxPayload: 64 * 1024,
        });
        this._wss.on('connection', (socket, request) => this._onConnection(socket, request));
        this._httpServer.on('upgrade', (req, socket, head) => this._onUpgrade(req, socket, head));

        this._heartbeat = setInterval(() => this._beat(), config.heartbeatMs);
        this._gc = setInterval(() => {
            this._connLimiter.gc();
            this._roomCreateLimiter.gc();
            this._joinLimiter.gc();
            this._validJoinLimiter.gc();
            this._roomStatusLimiter.gc();
            this._msgLimiter.gc();
            this._joinCooldown.forEach((until, ip) => {
                if (Date.now() > until) this._joinCooldown.delete(ip);
            });
        }, 5 * 60 * 1000);

        process.on('uncaughtException', (err) => {
            METRICS.log('error', 'uncaught-exception', { message: String(err && err.message).slice(0, 200) });
        });
        process.on('unhandledRejection', (err) => {
            METRICS.log('error', 'unhandled-rejection', { message: String(err && err.message).slice(0, 200) });
        });

        this._httpServer.listen(config.port, () => {
            METRICS.log('info', 'server-start', { port: config.port, version: config.version });
        });
    }

    // ---------- HTTP ----------

    _onHttp(req, res) {
        const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
        const pathname = url.pathname;

        if (pathname === '/health') {
            const stats = this._rooms.stats();
            return sendJson(res, 200, {
                status: 'ok',
                version: config.version,
                uptimeSec: Math.floor(process.uptime()),
                onlinePeers: stats.onlinePeers,
                activeCodeRooms: stats.codeRooms,
                memoryRssMB: Metrics.rssMB(),
                timestamp: new Date().toISOString(),
            });
        }

        if (req.method === 'GET' && pathname === '/api/room-status') {
            const ip = auth.extractClientIp(req);
            const limit = this._roomStatusLimiter.allow(ip);
            if (!limit.ok) {
                METRICS.inc('blockedRateLimit');
                return sendJson(res, 429, { error: 'TOO_MANY_REQUESTS', exists: false, retryAfter: limit.retryAfterSec });
            }
            const code = url.searchParams.get('code') || '';
            return sendJson(res, 200, this._rooms.getRoomStatus(code));
        }

        if (pathname === '/api/ice-config') {
            return this._handleIceConfig(req, res, url);
        }

        if (pathname === '/api/metrics') {
            return this._handleMetrics(req, res, url);
        }

        if (config.staticRoot) {
            return this._serveStatic(pathname, res);
        }

        sendJson(res, 404, { error: 'not_found' });
    }

    _handleIceConfig(req, res, url) {
        let peerId = auth.verifyPeerCookie(req.headers.cookie, config.hmacSecret);
        let cookieHeader = null;
        if (!peerId) {
            const issued = auth.issueSignedPeerId(config.hmacSecret);
            peerId = issued.uuid;
            cookieHeader = auth.buildPeerCookieHeader(issued.cookieValue);
            METRICS.inc('blockedAuthSpoof');
            METRICS.log('warn', 'auth-reissued', { ip: auth.maskIp(auth.extractClientIp(req)) });
        }
        METRICS.inc('iceConfigIssued');
        const reqPolicy = url ? (url.searchParams.get('turnTransport') || '') : '';
        const payload = applyIceTransportPolicy(buildIceConfig(peerId, config), {
            policy: reqPolicy || config.turnTransportPolicy,
            defaultPolicy: config.turnTransportPolicy,
        });
        res.writeHead(200, Object.assign({
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
        }, cookieHeader ? { 'Set-Cookie': cookieHeader } : {}));
        res.end(JSON.stringify(payload));
    }

    _handleMetrics(req, res, url) {
        const token = req.headers['x-metrics-token'] || url.searchParams.get('token') || '';
        if (token !== config.metricsToken) {
            METRICS.inc('blockedRateLimit');
            return sendJson(res, 401, { error: 'unauthorized' });
        }
        const data = METRICS.snapshot();
        const stats = this._rooms.stats();
        data.realtime.onlinePeers = stats.onlinePeers;
        data.realtime.lanRooms = stats.lanRooms;
        data.realtime.codeRooms = stats.codeRooms;
        data.realtime.trackedIpCount = this._peerCountByIp.size;
        sendJson(res, 200, data);
    }

    _serveStatic(pathname, res) {
        const root = path.resolve(config.staticRoot);
        let rel = decodeURIComponent(pathname);
        if (rel === '/') rel = '/index.html';
        const file = path.resolve(root, '.' + rel);
        if (!file.startsWith(root)) {
            return sendJson(res, 403, { error: 'forbidden' });
        }
        fs.readFile(file, (err, data) => {
            if (err) return sendJson(res, 404, { error: 'not_found' });
            const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
            res.end(data);
        });
    }

    // ---------- WebSocket ----------

    _onUpgrade(req, socket, head) {
        const pathname = (req.url || '').split('?')[0];
        if (!pathname.startsWith('/server/')) {
            socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
            return socket.destroy();
        }
        const ip = auth.extractClientIp(req);
        const concurrent = this._peerCountByIp.get(ip) || 0;
        if (concurrent >= config.maxConcurrentPerIp) {
            METRICS.inc('blockedRateLimit');
            METRICS.log('warn', 'blocked-connection-limit', { ip: auth.maskIp(ip) });
            socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
            return socket.destroy();
        }
        const conn = this._connLimiter.allow(ip);
        if (!conn.ok) {
            METRICS.inc('blockedRateLimit');
            socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
            return socket.destroy();
        }

        let peerId = auth.verifyPeerCookie(req.headers.cookie, config.hmacSecret);
        if (!peerId) {
            peerId = require('crypto').randomUUID();
            METRICS.inc('blockedAuthSpoof');
            METRICS.log('warn', 'ws-auth-invalid', { ip: auth.maskIp(ip) });
        }
        req._suishouchuan = { peerId, ip };

        this._wss.handleUpgrade(req, socket, head, (ws) => {
            this._wss.emit('connection', ws, req);
        });
    }

    _onConnection(socket, request) {
        const meta = request._suishouchuan || {};
        const peer = new Peer(socket, request, meta.peerId, meta.ip || '0.0.0.0');
        // 同 peerId 重连（移动端切后台回前台）：静默替换旧对象，
        // 旧连接随后关闭时不得删掉新连接或广播 peer-left（A-03）
        const old = this._peerById.get(peer.id);
        if (old && old.socket !== socket) {
            old._replaced = true;
            this._rooms.detachPeer(old, { graceMs: 5000, newIp: peer.ip });
            this._releaseIpCount(old);
            try { old.socket.terminate(); } catch (e) {}
        }
        this._peerById.set(peer.id, peer);
        this._peerCountByIp.set(peer.ip, (this._peerCountByIp.get(peer.ip) || 0) + 1);
        METRICS.inc('wsConnections');
        METRICS.log('info', 'ws-connect', { ip: auth.maskIp(peer.ip), peer: peer.id.slice(0, 8) });

        socket.on('message', (data, isBinary) => this._onMessage(peer, data, isBinary));
        socket.on('pong', () => {
            peer.isAlive = true;
            peer.missedBeats = 0;
            peer.lastBeat = Date.now();
        });
        socket.on('error', () => {});
        socket.on('close', (code) => this._onClose(peer, code));

        this._sendDisplayName(peer);
        const joined = this._rooms.addPeer(peer);
        if (joined && joined.nameChanged) this._sendDisplayName(peer);
    }

    /**
     * 释放某个连接的 IP 计数（幂等）：每个连接只减一次。
     * 同 peerId 重连替换时在 _onConnection 里立即释放旧连接，避免高频重连短时叠加。
     */
    _releaseIpCount(peer) {
        if (!peer || peer._closed) return false;
        peer._closed = true;
        const count = (this._peerCountByIp.get(peer.ip) || 1) - 1;
        if (count <= 0) this._peerCountByIp.delete(peer.ip);
        else this._peerCountByIp.set(peer.ip, count);
        return true;
    }

    _onClose(peer, code) {
        // 幂等：同一条连接只处理一次关闭
        if (!this._releaseIpCount(peer)) return;
        const isExplicit = !!peer._explicitDisconnect || code === 1000;
        // 仅当映射里仍是自己时才删表/移房，旧连接不得反杀新连接（A-03）
        if (this._peerById.get(peer.id) === peer) {
            this._peerById.delete(peer.id);
            if (isExplicit) {
                const explicitEmptyGrace = Number(config.emptyRoomExplicitGraceMs) || 0;
                if (explicitEmptyGrace > 0) {
                    this._rooms.removePeer(peer, { memberGraceMs: 0, emptyRoomTtlMs: explicitEmptyGrace });
                } else {
                    this._rooms.removePeer(peer);
                }
            } else {
                this._rooms.removePeer(peer, {
                    memberGraceMs: config.peerDisconnectGraceMs || 15000,
                    emptyRoomTtlMs: config.emptyCodeRoomTtlMs || 120000,
                });
            }
        }
        METRICS.log('info', 'ws-close', {
            peer: peer.id.slice(0, 8),
            code: code || 0,
            explicit: isExplicit,
        });
    }

    /**
     * 异常消息五层防护（修复 D-01）：
     * 1. maxPayload 限制帧大小；2. 只接受文本帧并 try/catch 解析；
     * 3. 类型与动作白名单；4. 收件人只从房间表查；5. 发送前检查连接状态。
     */
    _onMessage(peer, raw, isBinary) {
        if (isBinary || (typeof raw !== 'string' && !Buffer.isBuffer(raw))) {
            METRICS.inc('blockedMalformedMsg');
            return;
        }
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        let msg;
        try {
            msg = JSON.parse(text);
        } catch (e) {
            METRICS.inc('blockedMalformedMsg');
            METRICS.log('warn', 'blocked-malformed', { reason: 'json', peer: peer.id.slice(0, 8) });
            return;
        }
        if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
            METRICS.inc('blockedMalformedMsg');
            return;
        }
        if (typeof msg.type !== 'string' || msg.type.length > 32 || !ALLOWED_TYPES.has(msg.type)) {
            METRICS.inc('blockedMalformedMsg');
            METRICS.log('warn', 'blocked-malformed', { reason: 'type', peer: peer.id.slice(0, 8) });
            return;
        }
        // 任何合法业务帧均证明信令链存活，避免弱网下丢单次 pong 误杀活跃连接
        peer.isAlive = true;
        peer.missedBeats = 0;
        peer.lastBeat = Date.now();
        const rate = this._msgLimiter.allow(peer.id);
        if (!rate.ok) {
            METRICS.inc('blockedRateLimit');
            this._send(peer, { type: 'error', code: 'RATE_LIMITED', scope: 'message', retryAfter: rate.retryAfterSec });
            return;
        }

        switch (msg.type) {
            case 'disconnect':
                peer._explicitDisconnect = true;
                this._onClose(peer, 1000);
                try { peer.socket.close(1000, 'disconnect'); } catch (e) {}
                break;
            case 'ping':
                this._send(peer, { type: 'pong', ts: Number(msg.ts) || Date.now() });
                break;
            case 'pong':
                break;
            case 'signal':
                this._relaySignal(peer, msg);
                break;
            case 'transfer-cancel':
                this._relayCancel(peer, msg);
                break;
            case 'transfer-notify':
                this._relayTransferNotify(peer, msg);
                break;
            case 'conn-mode-switch': {
                const mode = ['auto', 'lan', 'wan', 'relay'].includes(msg.mode) ? msg.mode : null;
                if (!mode || typeof msg.to !== 'string') return;
                const recipient = this._rooms.findRecipient(peer, msg.to);
                if (!recipient) return;
                this._send(recipient, { type: 'conn-mode-switch', sender: peer.id, mode });
                return;
            }
            case 'room-create':
                this._createRoom(peer);
                break;
            case 'room-join':
                this._joinRoom(peer, msg.code);
                break;
            case 'room-leave': {
                const left = this._rooms.leaveCodeRoom(peer, 'user');
                if (left && left.nameChanged) this._sendDisplayName(peer);
                break;
            }
            case 'set-display-name':
                this._setDisplayName(peer, msg.name);
                break;
            case 'request-ice-config': {
                const reqPolicy = typeof msg.turnTransport === 'string' ? msg.turnTransport : '';
                const icePayload = applyIceTransportPolicy(buildIceConfig(peer.id, config), {
                    policy: reqPolicy || config.turnTransportPolicy,
                    defaultPolicy: config.turnTransportPolicy,
                });
                this._send(peer, Object.assign({ type: 'ice-config' }, icePayload));
                break;
            }
            default:
                break;
        }
    }

    _relaySignal(peer, msg) {
        if (typeof msg.to !== 'string') return;
        const recipient = this._rooms.findRecipient(peer, msg.to);
        if (!recipient) return;
        const out = { type: 'signal', sender: peer.id };
        if (msg.sdp && typeof msg.sdp === 'object') out.sdp = msg.sdp;
        if (msg.ice && typeof msg.ice === 'object') out.ice = msg.ice;
        if (Array.isArray(msg.iceBatch)) out.iceBatch = msg.iceBatch.slice(0, 32);
        if (msg.sdp || msg.ice || (out.iceBatch && out.iceBatch.length)) {
            this._send(recipient, out);
        }
    }

    _relayCancel(peer, msg) {
        if (typeof msg.to !== 'string') return;
        const recipient = this._rooms.findRecipient(peer, msg.to);
        if (!recipient) return;
        this._send(recipient, {
            type: 'transfer-cancel',
            sender: peer.id,
            transferId: typeof msg.transferId === 'string' ? msg.transferId.slice(0, 64) : '',
        });
        METRICS.inc('transfersCancelled');
    }

    /**
     * 建连预通知：只转发给同房合法收件人，字段做类型与长度收敛。
     * 该消息与其它客户端消息共用 _msgLimiter 限流。
     */
    _relayTransferNotify(peer, msg) {
        if (typeof msg.to !== 'string') return;
        const stage = msg.stage === 'connecting' || msg.stage === 'failed' ? msg.stage : '';
        if (!stage) return;
        const recipient = this._rooms.findRecipient(peer, msg.to);
        if (!recipient) return;
        this._send(recipient, {
            type: 'transfer-notify',
            sender: peer.id,
            stage,
            fileName: String(msg.fileName || '').slice(0, 120),
            fileSize: Number(msg.fileSize) || 0,
        });
    }

    _sendDisplayName(peer) {
        this._send(peer, {
            type: 'display-name',
            peerId: peer.id,
            message: {
                displayName: peer.name.displayName,
                deviceName: peer.name.deviceName,
            },
        });
    }

    /**
     * 在线改名：更新 preferredName 源状态，按本机所在全部房间重算显示名，
     * 回发本机 display-name 并向同房广播 peer-renamed。
     */
    _setDisplayName(peer, rawName) {
        peer.preferredName = sanitizeDisplayName(rawName);
        const result = this._rooms.reassignDisplayName(peer);
        this._sendDisplayName(peer);
        if (result.changed) this._rooms.broadcastRename(peer);
        METRICS.log('info', 'display-name-set', { peer: peer.id.slice(0, 8), changed: result.changed });
    }

    _createRoom(peer) {
        const limit = this._roomCreateLimiter.allow(peer.ip);
        if (!limit.ok) {
            METRICS.inc('blockedRateLimit');
            this._send(peer, { type: 'error', code: 'RATE_LIMITED', scope: 'room-create', retryAfter: limit.retryAfterSec });
            return;
        }
        const result = this._rooms.createCodeRoom(peer);
        if (!result.ok) {
            this._send(peer, { type: 'room-error', code: result.error });
            return;
        }
        if (result.nameChanged) this._sendDisplayName(peer);
        METRICS.log('info', 'room-created', { code: result.room.code.slice(0, 2) + '****' });
    }

    _joinRoom(peer, code) {
        // M7_PRECISION_JOIN_LIMITER: 合法存在房间走宽松频控，仅不存在房号(ROOM_NOT_FOUND)计入防猜码 5 分钟冷却
        const now = Date.now();
        const cooldownUntil = this._joinCooldown.get(peer.ip);
        if (cooldownUntil && cooldownUntil > now) {
            const retryAfter = Math.ceil((cooldownUntil - now) / 1000);
            this._send(peer, { type: 'room-error', code: 'RATE_LIMITED', retryAfter });
            return;
        }
        if (cooldownUntil && cooldownUntil <= now) {
            this._joinCooldown.delete(peer.ip);
        }

        const roomExists = typeof this._rooms.hasActiveCodeRoom === 'function'
            && this._rooms.hasActiveCodeRoom(code);

        if (roomExists) {
            const vr = this._validJoinLimiter.allow(peer.ip, now);
            if (!vr.ok) {
                METRICS.inc('blockedRateLimit');
                this._send(peer, { type: 'room-error', code: 'RATE_LIMITED', retryAfter: vr.retryAfterSec });
                return;
            }
            const res = this._rooms.joinCodeRoom(peer, code);
            if (!res.ok) {
                this._send(peer, { type: 'room-error', code: res.error });
                METRICS.log('warn', 'room-join-failed', { code: res.error });
            } else if (res.nameChanged) {
                this._sendDisplayName(peer);
            }
            return;
        }

        const failCheck = this._joinLimiter.allow(peer.ip, now);
        if (!failCheck.ok) {
            const until = now + config.joinCooldownMs;
            this._joinCooldown.set(peer.ip, until);
            METRICS.inc('blockedRateLimit');
            const retryAfter = Math.ceil(config.joinCooldownMs / 1000);
            this._send(peer, { type: 'room-error', code: 'RATE_LIMITED', retryAfter });
            return;
        }
        const res = this._rooms.joinCodeRoom(peer, code);
        if (!res.ok) {
            this._send(peer, { type: 'room-error', code: res.error });
            METRICS.log('warn', 'room-join-failed', { code: res.error });
        } else if (res.nameChanged) {
            this._sendDisplayName(peer);
        }
    }

    /**
     * 发送前检查连接状态，发送失败只记录不抛出（修复 D-01 的发送侧）。
     */
    _send(peer, message) {
        if (!peer || !peer.socket) return;
        if (peer.socket.readyState !== WebSocket.OPEN) return;
        let payload;
        try {
            payload = JSON.stringify(message);
        } catch (e) {
            return;
        }
        try {
            peer.socket.send(payload, (err) => {
                if (err) METRICS.log('warn', 'send-failed', { peer: peer.id.slice(0, 8) });
            });
        } catch (e) {
            METRICS.log('warn', 'send-threw', { peer: peer.id.slice(0, 8) });
        }
    }

    /**
     * 双层心跳：协议层 ping + 应用层 JSON ping；连续 heartbeatMaxMiss 个周期
     * 无任何 pong/业务帧才判定离线，避免移动弱网/切后台选文件误杀信令。
     */
    _beat() {
        const maxMiss = Math.max(1, config.heartbeatMaxMiss || 3);
        for (const peer of this._peerById.values()) {
            if (!peer.isAlive) {
                peer.missedBeats = (peer.missedBeats || 0) + 1;
                if (peer.missedBeats >= maxMiss) {
                    METRICS.log('warn', 'ws-heartbeat-timeout', {
                        peer: peer.id.slice(0, 8),
                        missed: peer.missedBeats,
                    });
                    try { peer.socket.terminate(); } catch (e) {}
                    continue;
                }
            } else {
                peer.missedBeats = 0;
            }
            peer.isAlive = false;
            try { peer.socket.ping(); } catch (e) {}
            this._send(peer, { type: 'ping', ts: Date.now() });
        }
    }

    shutdown() {
        clearInterval(this._heartbeat);
        clearInterval(this._gc);
        this._rooms.destroy();
        try { this._wss.close(); } catch (e) {}
        try { this._httpServer.close(); } catch (e) {}
    }
}

function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

const server = new SuishouchuanServer();

process.on('SIGINT', () => {
    METRICS.log('info', 'sigint', {});
    server.shutdown();
    process.exit(0);
});
process.on('SIGTERM', () => {
    METRICS.log('info', 'sigterm', {});
    server.shutdown();
    process.exit(0);
});
