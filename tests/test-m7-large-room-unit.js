'use strict';

/**
 * test-m7-large-room-unit.js
 * Milestone 7 (v2.1.0) 百人大教室高并发架构专项单元测试与 300 人压测门禁：
 *   M7-01: 默认容量与非负环境变量契约（100/120/150/180、ROOM_BROADCAST_DEBOUNCE_MS=0 不回退）
 *   M7-02: 300 人同口令房真实 WebSocket 并发涌入压测 + 第 301 人 ROOM_FULL + 广播防抖消峰 + RSS < 200MB
 *   M7-03: 精准防猜码限流（同 IP 100 次合法扫码 0 冷却 vs 11 次错误猜码精准触发 5 分钟冷却）
 *   M7-04: 房主身份模型（建房归属、宽限期断线重连保权、显式离房/超时自动顺延最早存活成员、房空清空）
 *   M7-05: 前端 RTCPeer 空闲温和回收、忙态/断点/暂停态保护、refresh() 防误建、>10人延迟建壳与按需重建 + 96KB 背压红线
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const vm = require('vm');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'server');
const { RoomManager } = require(path.join(SERVER_DIR, 'room-manager'));

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = addr.port;
            srv.close(() => resolve(port));
        });
    });
}

function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, res => {
            let body = '';
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, json: JSON.parse(body) });
                } catch (e) {
                    reject(new Error(`Invalid JSON (${res.statusCode}): ${body.slice(0, 200)}`));
                }
            });
        }).on('error', reject);
    });
}

async function startTempServer(extraEnv) {
    const port = await getFreePort();
    const env = Object.assign({}, process.env, {
        PORT: String(port),
        HOST: '127.0.0.1',
        STATIC_ROOT: path.join(REPO_ROOT, 'client'),
        NODE_ENV: 'test',
        ENV_FILE: path.join(REPO_ROOT, 'tests', '__nonexistent_env_file__')
    }, extraEnv || {});
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;

    const child = spawn(process.execPath, [path.join(SERVER_DIR, 'index.js')], {
        cwd: SERVER_DIR,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let logs = '';
    child.stdout.on('data', d => { logs += d.toString('utf8'); });
    child.stderr.on('data', d => { logs += d.toString('utf8'); });

    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Temp server exited early (${child.exitCode}): ${logs}`);
        }
        try {
            const r = await httpGetJson(`http://127.0.0.1:${port}/health`);
            if (r.status === 200 && r.json && r.json.status === 'ok') {
                return {
                    port,
                    baseUrl: `http://127.0.0.1:${port}`,
                    wsUrl: `ws://127.0.0.1:${port}/server/webrtc`,
                    child,
                    getLogs: () => logs,
                    stop: () => new Promise(res => {
                        if (child.exitCode !== null) return res();
                        child.once('exit', () => res());
                        child.kill('SIGTERM');
                        setTimeout(() => {
                            if (child.exitCode === null) child.kill('SIGKILL');
                            res();
                        }, 2000);
                    })
                };
            }
        } catch (_) {}
        await sleep(100);
    }
    child.kill('SIGKILL');
    throw new Error(`Temp server start timeout: ${logs}`);
}

function connectWs(wsUrl, headers) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl, { headers: headers || {} });
        const messages = [];
        const waiters = [];
        let displayNameMsg = null;

        ws.on('message', raw => {
            let msg;
            try { msg = JSON.parse(raw.toString('utf8')); } catch (_) { return; }
            messages.push(msg);
            if (msg.type === 'display-name') displayNameMsg = msg;
            for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i].pred(msg)) {
                    const w = waiters.splice(i, 1)[0];
                    clearTimeout(w.timer);
                    w.resolve(msg);
                }
            }
        });

        const client = {
            ws,
            messages,
            get peerId() { return displayNameMsg && displayNameMsg.message ? displayNameMsg.message.peerId : null; },
            sendJson(obj) { ws.send(JSON.stringify(obj)); },
            waitFor(pred, timeoutMs = 8000) {
                for (let i = 0; i < messages.length; i++) {
                    if (pred(messages[i])) return Promise.resolve(messages[i]);
                }
                return new Promise((res, rej) => {
                    const timer = setTimeout(() => {
                        const idx = waiters.findIndex(w => w.resolve === res);
                        if (idx >= 0) waiters.splice(idx, 1);
                        rej(new Error('waitFor timeout'));
                    }, timeoutMs);
                    waiters.push({ pred, resolve: res, timer });
                });
            },
            waitForNext(pred, timeoutMs = 8000) {
                return new Promise((res, rej) => {
                    const timer = setTimeout(() => {
                        const idx = waiters.findIndex(w => w.resolve === res);
                        if (idx >= 0) waiters.splice(idx, 1);
                        rej(new Error('waitForNext timeout'));
                    }, timeoutMs);
                    waiters.push({ pred, resolve: res, timer });
                });
            },
            close() {
                return new Promise(res => {
                    if (ws.readyState === WebSocket.CLOSED) return res();
                    ws.once('close', () => res());
                    ws.close();
                    setTimeout(res, 1000);
                });
            }
        };

        ws.once('open', () => {
            client.waitFor(m => m.type === 'display-name', 5000)
                .then(() => resolve(client))
                .catch(reject);
        });
        ws.once('error', reject);
    });
}

async function testM701ConfigDefaults() {
    console.log('[M7-01] 校验 server/config.js 默认容量、非负防抖环境变量与版本...');
    const configPath = path.join(SERVER_DIR, 'config.js');
    const saved = {};
    const keys = [
        'APP_VERSION', 'MAX_ROOM_PEERS', 'LAN_ROOM_MAX_PEERS',
        'MAX_CONCURRENT_PER_IP', 'ROOM_STATUS_RATE_PER_MIN',
        'JOIN_SUCCESS_RATE_PER_MIN', 'ROOM_BROADCAST_DEBOUNCE_MS', 'ENV_FILE'
    ];
    for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
    process.env.ENV_FILE = path.join(REPO_ROOT, 'tests', '__nonexistent_env_file__');

    try {
        delete require.cache[require.resolve(configPath)];
        const cfgDefault = require(configPath);
        assert.strictEqual(cfgDefault.version, 'v2.1.0', 'default version must be v2.1.0');
        assert.strictEqual(cfgDefault.maxRoomPeers, 100, 'default maxRoomPeers must be 100');
        assert.strictEqual(cfgDefault.lanRoomMaxPeers, 120, 'default lanRoomMaxPeers must be 120');
        assert.strictEqual(cfgDefault.maxConcurrentPerIp, 150, 'default maxConcurrentPerIp must be 150');
        assert.ok(cfgDefault.roomStatusRatePerMin >= 180, 'roomStatusRatePerMin must be >= 180');
        assert.strictEqual(cfgDefault.joinSuccessRatePerMin, 150, 'joinSuccessRatePerMin must be 150');
        assert.strictEqual(cfgDefault.roomBroadcastDebounceMs, 150, 'roomBroadcastDebounceMs must be 150');

        process.env.ROOM_BROADCAST_DEBOUNCE_MS = '0';
        process.env.MAX_ROOM_PEERS = '300';
        delete require.cache[require.resolve(configPath)];
        const cfgZero = require(configPath);
        assert.strictEqual(cfgZero.roomBroadcastDebounceMs, 0, 'ROOM_BROADCAST_DEBOUNCE_MS=0 must parse as 0');
        assert.strictEqual(cfgZero.maxRoomPeers, 300, 'MAX_ROOM_PEERS=300 must parse as 300');
    } finally {
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        delete require.cache[require.resolve(configPath)];
    }
    console.log('  PASS M7-01');
}

async function testM702Stress300Peers() {
    console.log('[M7-02] 300 人同口令房真实 WebSocket 并发涌入压测 + 第 301 人 ROOM_FULL + 防抖消峰...');
    const srv = await startTempServer({
        MAX_ROOM_PEERS: '300',
        LAN_ROOM_MAX_PEERS: '350',
        MAX_CONCURRENT_PER_IP: '400',
        JOIN_SUCCESS_RATE_PER_MIN: '400',
        ROOM_BROADCAST_DEBOUNCE_MS: '150'
    });
    const clients = [];
    try {
        const owner = await connectWs(srv.wsUrl);
        clients.push(owner);
        owner.sendJson({ type: 'room-create' });
        const created = await owner.waitFor(m => m.type === 'room-joined');
        const code = created.code;
        assert.strictEqual(created.maxPeers, 300, 'created room maxPeers must be 300');
        assert.ok(created.ownerPeerId, 'created room must include ownerPeerId');
        const ownerPeerId = created.ownerPeerId;

        const totalTargets = 299;
        const batchSize = 50;
        for (let offset = 0; offset < totalTargets; offset += batchSize) {
            const count = Math.min(batchSize, totalTargets - offset);
            const wave = [];
            for (let i = 0; i < count; i++) {
                wave.push((async () => {
                    const c = await connectWs(srv.wsUrl);
                    clients.push(c);
                    c.sendJson({ type: 'room-join', code });
                    const joined = await c.waitFor(m => m.type === 'room-joined', 15000);
                    assert.strictEqual(joined.code, code);
                    assert.strictEqual(joined.maxPeers, 300);
                    assert.strictEqual(joined.ownerPeerId, ownerPeerId);
                })());
            }
            await Promise.all(wave);
        }

        // Wait for debounced room-members flush
        await sleep(300);

        const statusRes = await httpGetJson(`${srv.baseUrl}/api/room-status?code=${code}`);
        assert.strictEqual(statusRes.status, 200);
        assert.strictEqual(statusRes.json.exists, true);
        assert.strictEqual(statusRes.json.peerCount, 300);
        assert.strictEqual(statusRes.json.maxPeers, 300);
        assert.strictEqual(statusRes.json.ownerPeerId, ownerPeerId);

        const extra = await connectWs(srv.wsUrl);
        clients.push(extra);
        extra.sendJson({ type: 'room-join', code });
        const fullErr = await extra.waitFor(m => m.type === 'room-error', 5000);
        assert.strictEqual(fullErr.code, 'ROOM_FULL', '301st peer must receive ROOM_FULL');

        const healthRes = await httpGetJson(`${srv.baseUrl}/health`);
        assert.strictEqual(healthRes.status, 200);
        assert.strictEqual(healthRes.json.version, 'v2.1.0');
        assert.ok(healthRes.json.onlinePeers >= 300, `onlinePeers expected >=300, got ${healthRes.json.onlinePeers}`);
        assert.ok(healthRes.json.memoryRssMB < 200, `memoryRssMB expected <200, got ${healthRes.json.memoryRssMB}`);

        const ownerMemberBroadcasts = owner.messages.filter(m => m.type === 'room-members');
        assert.ok(ownerMemberBroadcasts.length >= 1, 'owner must receive at least 1 room-members');
        assert.ok(ownerMemberBroadcasts.length < 150, `debounce must collapse room-members (got ${ownerMemberBroadcasts.length} for 299 joins)`);
        const lastMembers = ownerMemberBroadcasts[ownerMemberBroadcasts.length - 1];
        assert.strictEqual(lastMembers.memberCount, 300);
        assert.strictEqual(lastMembers.ownerPeerId, ownerPeerId);

        console.log(`  PASS M7-02 (300 peers OK, 301st ROOM_FULL, RSS=${healthRes.json.memoryRssMB}MB, room-members=${ownerMemberBroadcasts.length})`);
    } finally {
        await Promise.all(clients.map(c => c.close()));
        await srv.stop();
    }
}

async function testM703PrecisionRateLimit() {
    console.log('[M7-03] 精准防猜码限流（同 IP 100 次合法扫码 0 冷却 vs 11 次错误猜码触发 5 分钟冷却）...');
    const srv = await startTempServer({
        MAX_ROOM_PEERS: '100',
        MAX_CONCURRENT_PER_IP: '150',
        JOIN_SUCCESS_RATE_PER_MIN: '150',
        JOIN_ATTEMPT_PER_MIN: '10',
        JOIN_COOLDOWN_MS: '300000',
        ROOM_BROADCAST_DEBOUNCE_MS: '0',
        MSG_RATE_PER_SEC: '500'
    });
    const clients = [];
    try {
        // 1) Same IP 100 valid joins -> zero cooldown, zero RATE_LIMITED
        const host = await connectWs(srv.wsUrl, { 'X-Real-IP': '10.88.1.10' });
        clients.push(host);
        host.sendJson({ type: 'room-create' });
        const created = await host.waitFor(m => m.type === 'room-joined');
        const validCode = created.code;

        const student = await connectWs(srv.wsUrl, { 'X-Real-IP': '10.88.1.10' });
        clients.push(student);
        for (let i = 0; i < 100; i++) {
            const nextP = student.waitForNext(m => m.type === 'room-joined' || m.type === 'room-error', 4000);
            student.sendJson({ type: 'room-join', code: validCode });
            const resp = await nextP;
            assert.strictEqual(resp.type, 'room-joined', `valid join #${i + 1} must succeed, got ${JSON.stringify(resp)}`);
        }

        // 2) Invalid guesser IP: 10 misses -> ROOM_NOT_FOUND; 11th -> RATE_LIMITED with 5-min cooldown
        const attacker = await connectWs(srv.wsUrl, { 'X-Real-IP': '10.88.2.99' });
        clients.push(attacker);
        for (let i = 0; i < 10; i++) {
            const nextP = attacker.waitForNext(m => m.type === 'room-error', 4000);
            attacker.sendJson({ type: 'room-join', code: 'ZZZZZ2' });
            const err = await nextP;
            assert.strictEqual(err.code, 'ROOM_NOT_FOUND', `invalid guess #${i + 1} expected ROOM_NOT_FOUND, got ${err.code}`);
        }
        const p11 = attacker.waitForNext(m => m.type === 'room-error', 4000);
        attacker.sendJson({ type: 'room-join', code: 'ZZZZZ2' });
        const err11 = await p11;
        assert.strictEqual(err11.code, 'RATE_LIMITED', '11th invalid guess must trigger RATE_LIMITED');
        assert.ok(err11.retryAfter >= 280, `5-min cooldown expected retryAfter>=280, got ${err11.retryAfter}`);

        // 12th attempt even with valid code must still be blocked by active cooldown
        const p12 = attacker.waitForNext(m => m.type === 'room-error', 4000);
        attacker.sendJson({ type: 'room-join', code: validCode });
        const err12 = await p12;
        assert.strictEqual(err12.code, 'RATE_LIMITED', 'attacker in cooldown must be blocked even on valid code');

        console.log('  PASS M7-03');
    } finally {
        await Promise.all(clients.map(c => c.close()));
        await srv.stop();
    }
}

async function testM704OwnerSuccession() {
    console.log('[M7-04] 房主身份模型（建房归属、宽限重连保权、显式离开顺延、超时顺延、房空清空）...');
    const sent = [];
    const rm = new RoomManager({
        maxRoomPeers: 100,
        lanRoomMaxPeers: 120,
        roomTtlMs: 30 * 60 * 1000,
        roomBroadcastDebounceMs: 0
    }, {
        send: (peer, msg) => sent.push({ to: peer.id, msg })
    });

    function mkPeer(id, ip) {
        return {
            id,
            ip: ip || '10.0.0.1',
            rtcSupported: true,
            name: { displayName: id, deviceName: 'Chrome', model: 'PC', os: 'Win', browser: 'Chrome' },
            baseName: id,
            customName: null,
            lanKey: '',
            codeKey: null,
            send(msg) { sent.push({ to: id, msg }); }
        };
    }

    try {
        const a = mkPeer('peer-A', '10.1.1.1');
        const b = mkPeer('peer-B', '10.1.1.2');
        const c = mkPeer('peer-C', '10.1.1.3');
        rm.addPeer(a);
        rm.addPeer(b);
        rm.addPeer(c);

        const created = rm.createCodeRoom(a);
        assert.strictEqual(created.ok, true);
        const code = created.room.code;
        const room = rm.rooms.get('code:' + code);
        assert.strictEqual(room.ownerPeerId, 'peer-A');
        assert.strictEqual(rm.getRoomStatus(code).ownerPeerId, 'peer-A');

        assert.strictEqual(rm.joinCodeRoom(b, code).ok, true);
        assert.strictEqual(rm.joinCodeRoom(c, code).ok, true);
        const visB = rm.getVisiblePeers(b);
        const infoA = visB.find(p => p.id === 'peer-A');
        assert.strictEqual(infoA.isOwner, true, 'peer-A must have isOwner=true');
        assert.strictEqual(visB.find(p => p.id === 'peer-C').isOwner, false, 'peer-C must have isOwner=false');

        // Owner disconnects unexpectedly with 200ms grace and reconnects within grace -> keeps ownership
        rm.removePeer(a, { memberGraceMs: 200, emptyRoomTtlMs: 1000 });
        assert.strictEqual(room.ownerPeerId, 'peer-A', 'ownerPeerId must stay peer-A during grace');
        const a2 = mkPeer('peer-A', '10.1.1.1');
        rm.addPeer(a2);
        assert.strictEqual(rm.joinCodeRoom(a2, code).ok, true);
        await sleep(250);
        assert.strictEqual(room.ownerPeerId, 'peer-A', 'owner reconnecting in grace must keep ownership');

        // Owner explicitly leaves -> transfers immediately to earliest surviving member peer-B
        rm.leaveCodeRoom(a2, 'user');
        assert.strictEqual(room.ownerPeerId, 'peer-B', 'explicit owner leave must transfer to peer-B');
        assert.strictEqual(rm.getRoomStatus(code).ownerPeerId, 'peer-B');

        // New owner peer-B disconnects and grace expires -> transfers to peer-C
        rm.removePeer(b, { memberGraceMs: 80, emptyRoomTtlMs: 1000 });
        assert.strictEqual(room.ownerPeerId, 'peer-B', 'during grace peer-B stays owner');
        await sleep(140);
        assert.strictEqual(room.ownerPeerId, 'peer-C', 'after grace expiry ownership transfers to peer-C');

        // Last member leaves -> room deleted / empty
        rm.leaveCodeRoom(c, 'user');
        assert.strictEqual(rm.rooms.has('code:' + code), false, 'empty room after explicit leave must be deleted');
        assert.strictEqual(rm.getRoomStatus(code).ownerPeerId, null);

        console.log('  PASS M7-04');
    } finally {
        rm.destroy();
    }
}

async function testM705FrontendIdleReclaimAndBackpressure() {
    console.log('[M7-05] 前端 RTCPeer 空闲温和回收、忙态保护、>10人延迟建壳与 96KB 背压红线...');
    const netPath = path.join(REPO_ROOT, 'client', 'scripts', 'network.js');
    const netSrc = fs.readFileSync(netPath, 'utf8');
    assert.ok(netSrc.includes('return 98304;'), '96 KB concurrent text backpressure redline must stay intact');

    let pcCreated = 0;
    let pcClosed = 0;
    const firedEvents = [];

    class MockDataChannel {
        constructor(label) {
            this.label = label;
            this.readyState = 'open';
            this.bufferedAmount = 0;
            this.bufferedAmountLowThreshold = 0;
            this.binaryType = 'arraybuffer';
            this.closed = false;
        }
        send() {}
        close() {
            this.closed = true;
            this.readyState = 'closed';
        }
        addEventListener() {}
        removeEventListener() {}
    }

    class MockRTCPeerConnection {
        constructor(cfg) {
            this.cfg = cfg;
            this.connectionState = 'connected';
            this.iceConnectionState = 'connected';
            this.signalingState = 'stable';
            this.sctp = { maxMessageSize: 262144 };
            this.closed = false;
            pcCreated++;
        }
        createDataChannel(label) { return new MockDataChannel(label); }
        async createOffer() { return { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB' }; }
        async createAnswer() { return { type: 'answer', sdp: 'v=0\r\na=fingerprint:sha-256 CC:DD' }; }
        async setLocalDescription(d) { this.localDescription = d; }
        async setRemoteDescription(d) { this.remoteDescription = d; }
        async addIceCandidate() {}
        async getStats() { return new Map(); }
        close() {
            if (!this.closed) {
                this.closed = true;
                this.connectionState = 'closed';
                this.iceConnectionState = 'closed';
                pcClosed++;
            }
        }
    }

    const listeners = {};
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        Date,
        Math,
        Map,
        Set,
        Promise,
        Uint8Array,
        ArrayBuffer,
        URLSearchParams,
        Blob: typeof Blob !== 'undefined' ? Blob : function() {},
        FileReader: function() {},
        RTCPeerConnection: MockRTCPeerConnection,
        RTCSessionDescription: function(d) { return d; },
        RTCIceCandidate: function(c) { return c; },
        location: { protocol: 'https:', host: '127.0.0.1', origin: 'https://127.0.0.1', pathname: '/' },
        navigator: { userAgent: 'Chrome/158' },
        document: {
            visibilityState: 'visible',
            addEventListener: () => {},
            removeEventListener: () => {}
        },
        window: null
    };
    sandbox.window = sandbox;
    sandbox.window.isRtcSupported = true;
    sandbox.window.__P12_IDLE_TIMEOUT_MS = 60;
    sandbox.window.addEventListener = (type, fn) => {
        (listeners[type] = listeners[type] || []).push(fn);
    };
    sandbox.window.removeEventListener = () => {};
    sandbox.window.dispatchEvent = (ev) => {
        firedEvents.push(ev);
        const list = listeners[ev.type] || [];
        list.forEach(fn => fn(ev));
    };
    sandbox.CustomEvent = function(type, init) {
        this.type = type;
        this.detail = init ? init.detail : undefined;
    };
    sandbox.Event = function(type) { this.type = type; };
    sandbox.PathUtils = {
        detectConnectionPath: async () => ({ mode: 'lan', label: '局域网直连' }),
        RateMeter: class RateMeter {
            start() {}
            stop() {}
            sample() {}
            reset() {}
            getRate() { return 0; }
        }
    };

    vm.runInNewContext(
        netSrc + '\n;window.__EXPORTS = { RTCPeer, PeersManager, Events };',
        sandbox,
        { filename: 'network.js' }
    );

    const { RTCPeer, PeersManager } = sandbox.__EXPORTS;
    const mockServer = {
        send: () => {},
        isConnected: () => true,
        _peerId: 'local-self-id'
    };

    // 1) Lazy mode in large room (>10 peers) creates ZERO RTCPeerConnection
    const pm = new PeersManager(mockServer);
    const manyPeers = [];
    for (let i = 0; i < 15; i++) {
        manyPeers.push({ id: `stu-${i}`, rtcSupported: true, isOwner: i === 0 });
    }
    pm._onPeers(manyPeers);
    assert.strictEqual(pcCreated, 0, 'large room (>10 peers) initial load must create 0 RTCPeerConnections');
    assert.strictEqual(Object.keys(pm.peers).length, 15, 'all 15 peer shells must be registered');
    assert.strictEqual(pm.peers['stu-0']._idleReleased, true, 'lazy peer shell starts in idleReleased state');
    pm.peers['stu-0'].refresh();
    assert.strictEqual(pcCreated, 0, 'refresh() on idle-released peer must NOT instantiate RTCPeerConnection');

    // 2) On-demand rebuild on send or incoming signal
    pm.peers['stu-0']._prepareConnectionForSend();
    assert.strictEqual(pcCreated, 1, '_prepareConnectionForSend must rebuild RTCPeerConnection on demand');
    assert.strictEqual(pm.peers['stu-0']._idleReleased, false);

    // 3) Idle reclamation after timeout when idle
    const pActive = new RTCPeer(mockServer, 'peer-idle-test', false, { idleTimeoutMs: 60 });
    assert.strictEqual(pcCreated, 2);
    assert.ok(pActive._conn, 'non-lazy peer starts with PC');
    pActive._armIdleTimer();
    await sleep(130);
    assert.strictEqual(pActive._conn, null, 'idle timer must close and null out _conn');
    assert.strictEqual(pActive._destroyed, false, 'idle release must NOT mark peer as _destroyed');
    assert.strictEqual(pActive._idleReleased, true, 'idle release must set _idleReleased=true');
    assert.ok(pcClosed >= 1, 'pc.close() must have been called to release TURN allocation');

    // refresh() must NOT revive released PC
    const beforeRefresh = pcCreated;
    pActive.refresh();
    assert.strictEqual(pcCreated, beforeRefresh, 'refresh() must not revive idle-released PC');

    // Incoming signal revives PC seamlessly
    pActive.onServerMessage({ sender: 'peer-idle-test', sdp: { type: 'offer', sdp: 'v=0' } });
    assert.strictEqual(pcCreated, beforeRefresh + 1, 'incoming signal must revive PC on demand');
    assert.strictEqual(pActive._idleReleased, false);

    // 4) Busy / stashed / paused guard prevents premature release
    pActive._busy = true;
    pActive._armIdleTimer();
    await sleep(110);
    assert.ok(pActive._conn !== null, 'busy peer must NOT be released by idle timer');

    pActive._busy = false;
    pActive._stashedReceive = { key: 'k1', bytes: 1024 };
    pActive._armIdleTimer();
    await sleep(110);
    assert.ok(pActive._conn !== null, 'peer with stashed resume must NOT be released');

    pActive._stashedReceive = null;
    pActive._m3Queue = {
        getSnapshot: () => ({ items: [{ peerId: 'peer-idle-test', state: 'paused' }] })
    };
    pActive._armIdleTimer();
    await sleep(110);
    assert.ok(pActive._conn !== null, 'peer with paused M3 batch item must NOT be released');

    pActive.close();
    pm.closeAll();
    console.log('  PASS M7-05');
}

(async () => {
    try {
        await testM701ConfigDefaults();
        await testM702Stress300Peers();
        await testM703PrecisionRateLimit();
        await testM704OwnerSuccession();
        await testM705FrontendIdleReclaimAndBackpressure();
        console.log('ALL_M7_LARGE_ROOM_TESTS_PASS (5/5)');
        process.exit(0);
    } catch (err) {
        console.error('M7_LARGE_ROOM_TEST_FAILED:', err && err.stack ? err.stack : err);
        process.exit(1);
    }
})();
