/*
 * 传输韧性单测（板块 15 / req_108）：
 * 用 vm 沙箱直接加载真实 client/scripts/network.js 与真实 server 进程，覆盖：
 *   1) 扁平 4 MB FileDigester（160 MB 不再产生嵌套 Blob 炸弹）；
 *   2) WS 信令外发队列、同目标 SDP 覆盖与半开死链探活；
 *   3) 卡死通道干净重建、礼让方 forceOffer、auto 模式自动升级 relay；
 *   4) 分片偏移断点续传拼接后 SHA-256 与原文逐字节一致；
 *   5) 服务端 3 周期双层心跳：无响应连接被踢、业务帧持续刷新存活。
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');
const { RoomManager } = require('../server/room-manager.js');

function loadNetworkModule() {
    const listeners = new Map();
    class FakeCustomEvent {
        constructor(type, opts) {
            this.type = type;
            this.detail = opts && opts.detail;
        }
    }
    const fakeWindow = {
        location: { host: 'localhost', protocol: 'http:', href: 'http://localhost/', search: '' },
        localStorage: {
            _data: new Map(),
            getItem(k) { return this._data.has(k) ? this._data.get(k) : null; },
            setItem(k, v) { this._data.set(k, String(v)); },
            removeItem(k) { this._data.delete(k); },
        },
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = listeners.get(type) || [];
            const idx = list.indexOf(fn);
            if (idx >= 0) list.splice(idx, 1);
        },
        dispatchEvent(ev) {
            for (const fn of listeners.get(ev.type) || []) {
                try { fn(ev); } catch (e) {}
            }
            return true;
        },
        IceConfigManager: {
            fetchCount: 0,
            async fetch() { this.fetchCount += 1; },
        },
    };
    fakeWindow.window = fakeWindow;
    const fakeDocument = {
        hidden: false,
        visibilityState: 'visible',
        addEventListener() {},
        removeEventListener() {},
        createElement() {
            return { getContext() { return null; }, width: 0, height: 0 };
        },
    };
    fakeWindow.document = fakeDocument;
    const timerState = { scale: 1 };
    const scaledSetTimeout = (fn, ms, ...args) => {
        const scaled = Math.max(1, Math.round((Number(ms) || 0) * timerState.scale));
        return setTimeout(fn, scaled, ...args);
    };
    const sandbox = {
        console,
        setTimeout: scaledSetTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URLSearchParams,
        Blob,
        CustomEvent: FakeCustomEvent,
        navigator: { userAgent: 'transfer-resilience-unit', onLine: true },
        location: fakeWindow.location,
        localStorage: fakeWindow.localStorage,
        document: fakeDocument,
        window: fakeWindow,
        btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
        atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const code = fs.readFileSync(
        path.join(__dirname, '..', 'client', 'scripts', 'network.js'), 'utf8');
    vm.runInContext(
        code + '\n;globalThis.__net = { ServerConnection, Peer, RTCPeer, WSPeer, ' +
        'FileChunker, FileDigester, PeersManager, Events };',
        sandbox,
        { filename: 'client/scripts/network.js' });
    assert.ok(sandbox.__net && sandbox.__net.FileDigester, '未能从真实 network.js 加载类');
    return { net: sandbox.__net, window: fakeWindow, timerState };
}

function makeFakeSocket() {
    return {
        readyState: 1,
        OPEN: 1,
        CONNECTING: 0,
        sent: [],
        closed: false,
        send(text) { this.sent.push(JSON.parse(String(text))); },
        close() { this.closed = true; this.readyState = 3; },
    };
}

function makeBareServerConnection(C) {
    const c = Object.create(C.prototype);
    c._socket = null;
    c._connecting = false;
    c._intentional = false;
    c._reconnectAttempts = 0;
    c._pendingSignals = [];
    c._wsOpenWaiters = [];
    c._probeWaiters = [];
    c._probeTimer = null;
    c._lastActivityAt = Date.now();
    return c;
}

async function runFileDigesterCase(netModule) {
    const FileDigester = netModule.FileDigester;
    const total = 8 * 1024 * 1024 + 12345;
    let finished = null;
    const digester = new FileDigester(
        { name: 'big.bin', mime: 'application/octet-stream', size: total, thumb: '' },
        (file) => { finished = file; });
    let fed = 0;
    while (fed + 4 * 1024 * 1024 <= total) {
        digester.unchunk(new Uint8Array(4 * 1024 * 1024));
        fed += 4 * 1024 * 1024;
    }
    assert.ok(digester._compactedBlobs.length <= 2,
        '压实时不应保留大量 Blob：' + digester._compactedBlobs.length);
    assert.ok(digester._pendingChunks.length <= 1,
        '压实后待处理分片应清空：' + digester._pendingChunks.length);
    while (fed < total) {
        const size = Math.min(32768, total - fed);
        digester.unchunk(new Uint8Array(size));
        fed += size;
    }
    assert.ok(finished, 'FileDigester 未在收满时回调');
    assert.strictEqual(finished.blob.size, total);
    assert.strictEqual(digester.bytesReceived, total);
    assert.strictEqual(digester._compactedBlobs.length, 0);
    assert.strictEqual(digester._pendingChunks.length, 0);
    return finished.blob.size;
}

async function runSignalQueueCase(netModule) {
    const C = netModule.ServerConnection;
    const conn = makeBareServerConnection(C);
    assert.strictEqual(conn._shouldQueueMessage({ type: 'signal' }), true);
    assert.strictEqual(conn._shouldQueueMessage({ type: 'transfer-cancel' }), true);
    assert.strictEqual(conn._shouldQueueMessage({ type: 'room-join' }), false);

    assert.strictEqual(conn.send({ type: 'signal', to: 'p1', sdp: { type: 'offer', sdp: 'v1' } }), false);
    assert.strictEqual(conn._pendingSignals.length, 1);
    conn.send({ type: 'signal', to: 'p1', sdp: { type: 'offer', sdp: 'v2' } });
    assert.strictEqual(conn._pendingSignals.length, 1, '同目标新 SDP 应覆盖旧 SDP');
    conn.send({ type: 'signal', to: 'p2', sdp: { type: 'offer', sdp: 'v3' } });
    assert.strictEqual(conn._pendingSignals.length, 2);

    const socket = makeFakeSocket();
    conn._socket = socket;
    conn._flushPendingSignals();
    assert.strictEqual(socket.sent.length, 2);
    assert.strictEqual(socket.sent[0].to, 'p1');
    assert.strictEqual(conn._pendingSignals.length, 0);

    // 半开死链：30 秒无收包 -> 发 ping，超时无 pong 时关闭旧 socket 并重连
    const probe = makeBareServerConnection(C);
    const probeSocket = makeFakeSocket();
    probe._socket = probeSocket;
    probe._lastActivityAt = Date.now() - 30000;
    let connectCalls = 0;
    probe._connect = () => { connectCalls += 1; };
    probe.waitForOpen = async () => true;
    const waitPromise = probe.probeAlive(30);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.strictEqual(probeSocket.sent.length, 1);
    assert.strictEqual(probeSocket.sent[0].type, 'ping');
    const alive = await waitPromise;
    assert.strictEqual(alive, true);
    assert.strictEqual(probeSocket.closed, true, '半开探活超时应关闭僵尸 socket');
    assert.strictEqual(connectCalls, 1, '半开探活超时应发起重连');

    // 20 秒内刚有收包：探活零延迟放行且不发 ping
    const fast = makeBareServerConnection(C);
    const fastSocket = makeFakeSocket();
    fast._socket = fastSocket;
    fast._lastActivityAt = Date.now();
    assert.strictEqual(await fast.probeAlive(20), true);
    assert.strictEqual(fastSocket.sent.length, 0);
}

async function runPeerRebuildCase(loaded) {
    const R = loaded.net.RTCPeer;
    const saved = R.config;
    R.config = {
        sdpSemantics: 'unified-plan',
        iceServers: [
            { urls: 'stun:example.invalid:3478' },
            { urls: 'turn:example.invalid:3478?transport=udp' },
        ],
        iceTransportPolicy: 'all',
    };
    const modePeer = Object.create(R.prototype);
    modePeer._mode = 'auto';
    modePeer._autoRelayFallback = false;
    assert.strictEqual(modePeer._hasTurnServers(), true);
    assert.strictEqual(modePeer._rtcConfig().iceTransportPolicy, 'all');
    modePeer._autoRelayFallback = true;
    assert.strictEqual(modePeer._rtcConfig().iceTransportPolicy, 'relay', '自动降级必须强制 relay');
    R.config = saved;

    // 卡在 connecting / have-local-offer 超过 6 秒：发送前必须干净重建
    const stuck = Object.create(R.prototype);
    const calls = [];
    stuck._channel = { readyState: 'connecting' };
    stuck._channelCreatedAt = Date.now() - 7000;
    stuck._conn = {
        signalingState: 'have-local-offer',
        connectionState: 'connecting',
        iceConnectionState: 'checking',
    };
    stuck._offerSentAt = Date.now() - 7000;
    stuck._rebuildConnection = (opts) => calls.push(opts || {});
    stuck._ensureSendChannel = () => calls.push({ ensure: true });
    stuck._prepareConnectionForSend();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].forceOffer, true, '卡死通道必须 forceOffer 重建');

    // 礼让方在 forceOffer 时必须主动发 Offer，被动重建时不得抢发
    function rebuildPeer(polite, forceOffer) {
        const peer = Object.create(R.prototype);
        peer._destroyed = false;
        peer._peerId = 'pA';
        peer._isCaller = false;
        peer._channel = { readyState: 'connecting' };
        peer._ctrlChannel = null;
        peer._extraChannels = [];
        peer._conn = {};
        peer._pendingLocalIce = [];
        peer._pendingRemoteIce = [];
        peer._makingOffer = true;
        let ensure = 0;
        let cleared = 0;
        peer._stopPathPolling = () => {};
        peer._server = { clearPendingSignals: () => { cleared += 1; } };
        peer._detachAndCloseChannel = () => {};
        peer._detachConn = () => {};
        peer._openConnection = () => { peer._conn = {}; };
        peer._isPolite = () => polite;
        peer._ensureSendChannel = () => { ensure += 1; };
        peer._rebuildConnection(forceOffer ? { forceOffer: true } : {});
        return { ensure, cleared };
    }
    assert.strictEqual(rebuildPeer(true, true).ensure, 1, '礼让方 forceOffer 必须主动发 Offer');
    assert.strictEqual(rebuildPeer(true, false).ensure, 0, '礼让方被动重建不得主动发 Offer');
    assert.strictEqual(rebuildPeer(false, false).ensure, 1, '非礼让方重建应主动发 Offer');

    // 分阶段建连：12 秒未通自动切 relay（测试压缩计时器）
    loaded.timerState.scale = 0.01;
    try {
        const staged = Object.create(R.prototype);
        staged._channel = null;
        staged._destroyed = false;
        staged._cancelled = false;
        staged._transferId = 't1';
        staged._mode = 'auto';
        staged._autoRelayFallback = false;
        staged._conn = null;
        staged._server = { probeAlive: async () => true, waitForOpen: async () => true };
        let prepared = 0;
        staged._prepareConnectionForSend = () => { prepared += 1; };
        staged._hasTurnServers = () => true;
        const escalations = [];
        staged._rebuildConnection = (opts) => escalations.push(opts || {});
        staged._waitForChannelOpen = () => new Promise((resolve) => setTimeout(() => resolve(null), 400));
        const got = await staged._waitForChannelOpenStaged({ totalTimeoutMs: 300, transferId: 't1' });
        assert.strictEqual(got, null);
        assert.strictEqual(prepared, 1);
        assert.strictEqual(staged._autoRelayFallback, true, '自动模式应切 relay');
        assert.ok(escalations.some((o) => o.forceOffer === true), '自动中转必须 forceOffer 重建');
        assert.ok(loaded.window.IceConfigManager.fetchCount >= 1, '切中转前应刷新 ICE 配置');
    } finally {
        loaded.timerState.scale = 1;
    }
}

async function runResumeCase(netModule) {
    const FileDigester = netModule.FileDigester;
    const FileChunker = netModule.FileChunker;
    const raw = crypto.randomBytes(3 * 1024 * 1024 + 777);
    const file = {
        name: 'resume.bin',
        size: raw.length,
        lastModified: 1700000000000,
        type: 'application/octet-stream',
        slice(start, end) {
            const sub = raw.subarray(start, end);
            return {
                async arrayBuffer() {
                    return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
                },
            };
        },
    };
    let finished = null;
    const digester = new FileDigester(
        { name: file.name, mime: file.type, size: file.size, thumb: '' },
        (f) => { finished = f; });
    const split = 1000000;
    let fed = 0;
    const first = new FileChunker(file, async (buf) => {
        const room = split - fed;
        if (room <= 0) { first.abort(); return; }
        const take = Math.min(buf.byteLength, room);
        digester.unchunk(new Uint8Array(buf.slice(0, take)));
        fed += take;
        if (fed >= split) first.abort();
    }, () => {}, 65536, 0);
    await first.nextPartition();
    assert.strictEqual(fed, split);
    assert.strictEqual(finished, null, '中断前不得完成');
    assert.ok(digester.bytesReceived > 0 && digester.bytesReceived < file.size);

    const partitionOffsets = [];
    const second = new FileChunker(file, async (buf) => {
        digester.unchunk(new Uint8Array(buf));
    }, (offset) => partitionOffsets.push(offset), 65536, fed);
    await second.nextPartition();
    assert.ok(finished, '续传后必须完成回调');
    assert.ok(partitionOffsets.length >= 1, '2 MB 分区标记应触发');
    const got = Buffer.from(await finished.blob.arrayBuffer());
    assert.strictEqual(got.length, raw.length, '续传拼接长度不符');
    assert.strictEqual(
        crypto.createHash('sha256').update(got).digest('hex'),
        crypto.createHash('sha256').update(raw).digest('hex'),
        '断点续传拼接后 SHA-256 必须与原文一致');
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address().port;
            srv.close(() => resolve(port));
        });
    });
}

function httpGet(port, pathname) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 800 }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
    });
}

async function waitForHealth(port) {
    for (let i = 0; i < 80; i += 1) {
        try {
            const res = await httpGet(port, '/health');
            if (res.status === 200) return;
        } catch (e) {}
        await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('服务端 120 秒内未通过 /health');
}

function loadWebSocket() {
    try { return require('ws'); } catch (e) {
        return require(path.join(__dirname, '..', 'server', 'node_modules', 'ws'));
    }
}

async function runServerHeartbeatCase() {
    const WebSocket = loadWebSocket();
    const port = await getFreePort();
    const child = spawn(process.execPath, ['server/index.js'], {
        cwd: path.join(__dirname, '..'),
        env: Object.assign({}, process.env, {
            PORT: String(port),
            HEARTBEAT_MS: '120',
            HEARTBEAT_MAX_MISS: '3',
            STATIC_ROOT: 'client',
            APP_VERSION: 'v1.1.0-rc2',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    try {
        await waitForHealth(port);
        const silent = new WebSocket('ws://127.0.0.1:' + port + '/server/webrtc', { autoPong: false });
        const pingTimes = [];
        const openedAt = Date.now();
        silent.on('message', (data) => {
            try {
                const msg = JSON.parse(String(data));
                if (msg.type === 'ping') pingTimes.push(Date.now());
            } catch (e) {}
        });
        silent.on('error', () => {});
        const closedAt = await new Promise((resolve) => {
            silent.on('close', () => resolve(Date.now()));
            setTimeout(() => resolve(0), 3000);
        });
        assert.ok(closedAt > 0, '无响应连接未被 3 周期心跳踢断 stderr=' + stderr.slice(-300));
        const lived = closedAt - openedAt;
        assert.ok(lived >= 300 && lived <= 2000, '3 周期容忍窗口异常 lived=' + lived);
        assert.ok(pingTimes.length >= 2, '应用层 ping 未下发 count=' + pingTimes.length);

        const active = new WebSocket('ws://127.0.0.1:' + port + '/server/webrtc', { autoPong: false });
        let activeClosed = false;
        active.on('close', () => { activeClosed = true; });
        active.on('error', () => {});
        const timer = setInterval(() => {
            if (active.readyState === active.OPEN) {
                active.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
            }
        }, 60);
        await new Promise((r) => setTimeout(r, 800));
        clearInterval(timer);
        assert.strictEqual(activeClosed, false, '业务帧应刷新心跳存活（8 个周期内不得被踢）');
        active.close();
    } finally {
        child.kill();
        await new Promise((resolve) => {
            child.once('exit', resolve);
            setTimeout(resolve, 1500);
        });
    }
}

function makeFakePeer(id, ip) {
    return {
        id,
        ip,
        socket: { readyState: 1 },
        lanKey: '',
        codeKey: null,
        name: { displayName: '设备' + id.slice(-2) },
        preferredName: '',
        deviceBase: '手机',
        rtcSupported: true,
    };
}

function makeRoomManager() {
    const messages = [];
    const rm = new RoomManager(
        { maxRoomPeers: 8, lanRoomMaxPeers: 64, roomTtlMs: 30 * 60 * 1000 },
        {
            send: (peer, msg) => messages.push({ to: peer.id, msg }),
            onEvent: () => {},
        });
    return { rm, messages };
}

async function runRoomGraceCases() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Case 6a：双端意外断链，宽限内不广播、空房保留、可回房
    {
        const { rm, messages } = makeRoomManager();
        const a = makeFakePeer('peer-a', '10.0.0.1');
        const b = makeFakePeer('peer-b', '10.0.0.1');
        rm.addPeer(a);
        rm.addPeer(b);
        const created = rm.createCodeRoom(a);
        assert.ok(created.ok);
        const code = created.room.code;
        assert.strictEqual(rm.joinCodeRoom(b, code).ok, true);
        messages.length = 0;
        rm.removePeer(a, { memberGraceMs: 120, emptyRoomTtlMs: 300 });
        rm.removePeer(b, { memberGraceMs: 120, emptyRoomTtlMs: 300 });
        assert.strictEqual(messages.some((m) => m.msg.type === 'peer-left'), false,
            '宽限期内不得广播 peer-left');
        assert.strictEqual(rm.rooms.has('code:' + code), true, '空口令房应保留');
        const c = makeFakePeer('peer-c', '10.0.0.2');
        rm.addPeer(c);
        assert.strictEqual(rm.joinCodeRoom(c, code).ok, true, '宽限内回房不得 ROOM_NOT_FOUND');
        rm.destroy();
    }

    // Case 6b：宽限内回房取消补发
    {
        const { rm, messages } = makeRoomManager();
        const a = makeFakePeer('peer-a2', '10.0.0.3');
        const b = makeFakePeer('peer-b2', '10.0.0.3');
        rm.addPeer(a);
        rm.addPeer(b);
        const code = rm.createCodeRoom(a).room.code;
        assert.strictEqual(rm.joinCodeRoom(b, code).ok, true);
        messages.length = 0;
        rm.removePeer(a, { memberGraceMs: 120, emptyRoomTtlMs: 300 });
        rm.addPeer(a);
        assert.strictEqual(rm.joinCodeRoom(a, code).ok, true);
        await sleep(200);
        assert.strictEqual(
            messages.some((m) => m.msg.type === 'peer-left' && m.msg.peerId === 'peer-a2'),
            false, '回房后不得补发 peer-left');
        rm.destroy();
    }

    // Case 6c：宽限超时补发 peer-left + 空房按 TTL 回收
    {
        const { rm, messages } = makeRoomManager();
        const a = makeFakePeer('peer-a3', '10.0.0.4');
        const b = makeFakePeer('peer-b3', '10.0.0.4');
        rm.addPeer(a);
        rm.addPeer(b);
        const code = rm.createCodeRoom(a).room.code;
        assert.strictEqual(rm.joinCodeRoom(b, code).ok, true);
        messages.length = 0;
        // A 意外断链，B 仍在线：80ms 宽限到期应只向 B 补发 1 次 A 的 peer-left
        rm.removePeer(a, { memberGraceMs: 80, emptyRoomTtlMs: 120 });
        await sleep(110);
        const lefts = messages.filter((m) => m.msg.type === 'peer-left' && m.msg.peerId === 'peer-a3');
        assert.strictEqual(lefts.length, 1, '宽限到期应补发 1 次 peer-left，实际 ' + lefts.length);
        assert.strictEqual(lefts[0].to, b.id, 'peer-left 应送达仍在线的 B');
        assert.strictEqual(rm._graceTimers.size, 0, '宽限定时器应清空');
        // B 随后也意外断链：房间变空后按 120ms TTL 回收
        messages.length = 0;
        rm.removePeer(b, { memberGraceMs: 80, emptyRoomTtlMs: 120 });
        assert.strictEqual(rm.rooms.has('code:' + code), true, '空房在 TTL 内应保留');
        await sleep(200);
        assert.strictEqual(rm.rooms.has('code:' + code), false, '空口令房应在 TTL 后回收');
        rm.destroy();
    }

    // Case 6d：destroy 清理全部宽限与空房定时器
    {
        const { rm } = makeRoomManager();
        const a = makeFakePeer('peer-a4', '10.0.0.5');
        rm.addPeer(a);
        rm.createCodeRoom(a);
        rm.removePeer(a, { memberGraceMs: 500, emptyRoomTtlMs: 800 });
        assert.strictEqual(rm._graceTimers.size, 1);
        assert.strictEqual(rm._emptyRoomTimers.size, 1);
        rm.destroy();
        assert.strictEqual(rm._graceTimers.size, 0);
        assert.strictEqual(rm._emptyRoomTimers.size, 0);
        await sleep(50);
    }

    // Case 7：显式离房 / 无宽限 removePeer 仍立即广播并立即删空房
    {
        const { rm, messages } = makeRoomManager();
        const a = makeFakePeer('peer-a5', '10.0.0.6');
        const b = makeFakePeer('peer-b5', '10.0.0.6');
        rm.addPeer(a);
        rm.addPeer(b);
        const code = rm.createCodeRoom(a).room.code;
        assert.strictEqual(rm.joinCodeRoom(b, code).ok, true);
        messages.length = 0;
        assert.strictEqual(rm.leaveCodeRoom(a, 'user').left, true);
        assert.ok(messages.some((m) => m.to === b.id && m.msg.type === 'peer-left' &&
            m.msg.peerId === a.id), '显式离房应立即广播 peer-left');
        assert.strictEqual(rm.rooms.has('code:' + code), true, 'B 仍在房时房间应保留');
        assert.strictEqual(rm.leaveCodeRoom(b, 'user').left, true);
        assert.strictEqual(rm.rooms.has('code:' + code), false, '最后一人显式离房应立即删除空房');

        const { rm: rm2, messages: msg2 } = makeRoomManager();
        const x = makeFakePeer('peer-x', '10.0.0.7');
        const y = makeFakePeer('peer-y', '10.0.0.7');
        rm2.addPeer(x);
        rm2.addPeer(y);
        const code2 = rm2.createCodeRoom(x).room.code;
        assert.strictEqual(rm2.joinCodeRoom(y, code2).ok, true);
        msg2.length = 0;
        rm2.removePeer(x);
        assert.ok(msg2.some((m) => m.to === y.id && m.msg.type === 'peer-left'),
            '无宽限 removePeer 应立即广播 peer-left');
        rm2.destroy();
    }

    return 2;
}

async function runTests() {
    let cases = 0;
    const loaded = loadNetworkModule();

    const digesterSize = await runFileDigesterCase(loaded.net);
    assert.strictEqual(digesterSize, 8 * 1024 * 1024 + 12345);
    cases += 1;

    await runSignalQueueCase(loaded.net);
    cases += 1;

    await runPeerRebuildCase(loaded);
    cases += 1;

    await runResumeCase(loaded.net);
    cases += 1;

    await runServerHeartbeatCase();
    cases += 1;

    cases += await runRoomGraceCases();

    console.log('TRANSFER_RESILIENCE_UNIT_PASS cases=' + cases);
}

runTests().then(() => {
    process.exit(0);
}).catch((err) => {
    console.error('TRANSFER_RESILIENCE_UNIT_FAIL: ' + (err && err.stack ? err.stack : err));
    process.exit(1);
});
