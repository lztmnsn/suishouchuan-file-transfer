/*
 * 同 peerId 重连回归（A-03 / step_48 B-05 / step_49 S-06）
 *   用例 1：跨网房间同 Cookie、同 IP 重叠重连，旧连接关闭不得反杀新连接；
 *   用例 2：同一 IP 10 次重叠重连（共 11 条 ≤20/分钟），计数精确归零；
 *   用例 3：同 Cookie 重连但不再 room-join → 5 秒宽限后补发 peer-left 与 room-members；
 *   用例 4：回房取消失效宽限（6 秒内仅 1 次 peer-left）+ 跨 IP 重连旧 LAN 收到 peer-left。
 * 运行：node tests/test-reconnect-peerid.js（未设 BASE_URL 时自管 3102，退出即释放）
 */
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const lib = require('./lib');
const { metricsToken } = require('../server/config');

const PORT = parseInt(process.env.TEST_PORT || '3102', 10);
let BASE = process.env.BASE_URL || '';
let child = null;

process.on('exit', stopServer);
process.on('SIGINT', () => { stopServer(); process.exit(130); });
process.on('SIGTERM', () => { stopServer(); process.exit(143); });

function assert(cond, msg) {
    if (!cond) throw new Error('断言失败：' + msg);
}

function httpJson(urlPath, headers) {
    return new Promise((resolve, reject) => {
        const req = http.get(BASE + urlPath, { headers: headers || {} }, (res) => {
            let body = '';
            res.on('data', c => (body += c));
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(body); } catch (e) {}
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
    });
}

async function health() {
    try { return (await httpJson('/health')).json; } catch (e) { return null; }
}

async function startServer() {
    if (BASE) {
        assert(await health(), 'BASE_URL 服务不可用：' + BASE);
        console.log('SERVER_REUSE ' + BASE);
        return;
    }
    BASE = 'http://127.0.0.1:' + PORT;
    assert(!(await health()), '端口 ' + PORT + ' 已被占用，请先清理残留测试进程');
    child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
        env: Object.assign({}, process.env, {
            PORT: String(PORT),
            STATIC_ROOT: path.join(__dirname, '..', 'client'),
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.on('data', d => process.stderr.write(d));
    for (let i = 0; i < 50; i++) {
        if (await health()) {
            process.env.BASE_URL = BASE;
            return;
        }
        await lib.sleep(200);
    }
    throw new Error('SERVER_START_TIMEOUT');
}

function stopServer() {
    if (child) {
        try { child.kill(); } catch (e) {}
        child = null;
    }
}

async function openWithCookie(label, cookie, ip) {
    const ws = await lib.connect(cookie, '/server/webrtc', { 'X-Real-IP': ip });
    assert(ws.readyState === 1, label + ' WebSocket 未打开（statusCode=' + ws.statusCode + '）');
    assert(ws.statusCode !== 429, label + ' 连接被 429 拒绝');
    await lib.waitFor(ws, m => m.type === 'display-name', 5000);
    return ws;
}

async function joinRoom(label, ws, code) {
    ws.send(JSON.stringify({ type: 'room-join', code }));
    await lib.waitFor(ws, m => m.type === 'room-joined' && m.code === code, 5000);
}

(async () => {
    try {
        await startServer();
        const health0 = await health();
        console.log('SERVER_VERSION ' + (health0 && health0.version));

        // ---------- 用例 1：跨网房间同 peerId 重连 ----------
        const bCfg = await lib.getIceConfig();
        const b = await openWithCookie('case1-B', bCfg.cookie, '10.88.0.2');
        const bHello = await lib.waitFor(b, m => m.type === 'display-name', 5000);
        const bPeerId = bHello.peerId;
        b.send(JSON.stringify({ type: 'room-create' }));
        const room = await lib.waitFor(b, m => m.type === 'room-joined', 5000);
        const code = room.code;

        const xCfg = await lib.getIceConfig();
        const xPeerId = xCfg.peerId;
        const ws1 = await openWithCookie('case1-ws1', xCfg.cookie, '10.88.0.1');
        await joinRoom('case1-ws1', ws1, code);
        const ws2 = await openWithCookie('case1-ws2', xCfg.cookie, '10.88.0.1');
        await joinRoom('case1-ws2', ws2, code);
        ws1.close();
        await lib.sleep(300);
        assert(ws2.readyState === 1, 'case1: ws2 被旧连接关闭连带断开');
        const left1 = b.messages.filter(m => m.type === 'peer-left' && m.peerId === xPeerId);
        assert(left1.length === 0, 'case1: 对端收到 peer-left（' + left1.length + '）');
        ws2.send(JSON.stringify({ type: 'signal', to: bPeerId, sdp: { type: 'offer', sdp: 'v=0\r\n' } }));
        await lib.waitFor(b, m => m.type === 'signal' && m.sender === xPeerId, 5000);
        b.send(JSON.stringify({ type: 'signal', to: xPeerId, sdp: { type: 'answer', sdp: 'v=0\r\n' } }));
        await lib.waitFor(ws2, m => m.type === 'signal' && m.sender === bPeerId, 5000);
        console.log('CASE1_OK 双向信令通，无 peer-left');
        ws2.close();
        b.close();
        await lib.sleep(300);

        // ---------- 用例 2：同 IP 10 次重叠重连 ----------
        const yCfg = await lib.getIceConfig();
        let prev = await openWithCookie('case2-00', yCfg.cookie, '10.88.0.3');
        for (let i = 1; i <= 10; i++) {
            const next = await openWithCookie('case2-' + String(i).padStart(2, '0'), yCfg.cookie, '10.88.0.3');
            prev.close();
            prev = next;
            await lib.sleep(30);
        }
        prev.close();
        await lib.sleep(500);
        console.log('CASE2_OK 11 条重叠重连全部成功');

        // ---------- 用例 3：重连但不再 room-join 的 5 秒宽限清理 ----------
        const b2Cfg = await lib.getIceConfig();
        const b2 = await openWithCookie('case3-B', b2Cfg.cookie, '10.88.0.5');
        b2.send(JSON.stringify({ type: 'room-create' }));
        const room3 = await lib.waitFor(b2, m => m.type === 'room-joined', 5000);
        const zCfg = await lib.getIceConfig();
        const zId = zCfg.peerId;
        const z1 = await openWithCookie('case3-z1', zCfg.cookie, '10.88.0.4');
        await joinRoom('case3-z1', z1, room3.code);
        // snap 提前到 z2 建连之前，替换瞬间若误发 peer-left 也能抓到（S-06）
        const snap = b2.messages.length;
        const z2 = await openWithCookie('case3-z2', zCfg.cookie, '10.88.0.4');
        // z2 故意不发 room-join，模拟页面刷新后未回房
        z1.close();
        await lib.sleep(500);
        const early = b2.messages.slice(snap).filter(m => m.type === 'peer-left' && m.peerId === zId);
        assert(early.length === 0, 'case3: 宽限期内误报 peer-left');
        await lib.sleep(5300);
        const later = b2.messages.slice(snap);
        const left3 = later.filter(m => m.type === 'peer-left' && m.peerId === zId);
        assert(left3.length === 1, 'case3: 宽限期后补发 peer-left 次数异常（' + left3.length + '）');
        const members = later.filter(m => m.type === 'room-members' && m.code === room3.code).pop();
        assert(members && members.memberCount === 1, 'case3: room-members 未收敛为 1');
        console.log('CASE3_OK 宽限后补发 peer-left，memberCount=1');
        z2.close();
        b2.close();
        await lib.sleep(300);

        // ---------- 用例 4a：回房取消失效宽限，6 秒内仅 1 次 peer-left ----------
        const b4Cfg = await lib.getIceConfig();
        const b4 = await openWithCookie('case4-B', b4Cfg.cookie, '10.88.0.6');
        b4.send(JSON.stringify({ type: 'room-create' }));
        const room4 = await lib.waitFor(b4, m => m.type === 'room-joined', 5000);
        const rCfg = await lib.getIceConfig();
        const rId = rCfg.peerId;
        const r1 = await openWithCookie('case4-r1', rCfg.cookie, '10.88.0.9');
        await joinRoom('case4-r1', r1, room4.code);
        const r2 = await openWithCookie('case4-r2', rCfg.cookie, '10.88.0.9');
        await joinRoom('case4-r2', r2, room4.code);
        r1.close();
        await lib.sleep(300);
        r2.send(JSON.stringify({ type: 'room-leave' }));
        await lib.sleep(300);
        const countAt3s = b4.messages.filter(m => m.type === 'peer-left' && m.peerId === rId).length;
        await lib.sleep(6000);
        const countAt6s = b4.messages.filter(m => m.type === 'peer-left' && m.peerId === rId).length;
        assert(countAt3s === 1 && countAt6s === 1,
            'case4a: peer-left 未恰好 1 次（3s=' + countAt3s + ', 6s=' + countAt6s + '）');
        console.log('CASE4A_OK 回房取消宽限，6 秒内仅 1 次 peer-left');
        r2.close();
        b4.close();
        await lib.sleep(300);

        // ---------- 用例 4b：跨 IP 重连，旧 LAN 收到 peer-left ----------
        const wCfg = await lib.getIceConfig();
        const w = await openWithCookie('case4b-w', wCfg.cookie, '10.88.0.7');
        const pCfg = await lib.getIceConfig();
        const pId = pCfg.peerId;
        const p1 = await openWithCookie('case4b-p1', pCfg.cookie, '10.88.0.7');
        const p2 = await openWithCookie('case4b-p2', pCfg.cookie, '10.88.0.8');
        await lib.sleep(400);
        assert(p2.readyState === 1, 'case4b: p2 未保持在线');
        const ghostLeft = w.messages.filter(m => m.type === 'peer-left' && m.peerId === pId);
        assert(ghostLeft.length === 1,
            'case4b: 旧 LAN 未收到恰好 1 次 peer-left（' + ghostLeft.length + '）');
        console.log('CASE4B_OK 跨 IP 重连旧 LAN 收到 peer-left');
        p2.close();
        p1.close();
        w.close();
        await lib.sleep(500);

        // ---------- 用例 4c：RoomManager.graceUntil 保护 cleanup()（直调单测，T-05） ----------
        const { RoomManager } = require('../server/room-manager');
        const rm = new RoomManager(
            { roomTtlMs: 60000, maxRoomPeers: 8, lanRoomMaxPeers: 64 },
            { send: () => {}, onEvent: () => {} });
        const fake = { id: 'grace-peer', name: {}, rtcSupported: true, lanKey: '', codeKey: null };
        const created = rm.createCodeRoom(fake);
        assert(created && created.ok, 'case4c: 建房失败');
        const codeKey = 'code:' + created.room.code;
        rm.detachPeer(fake, { graceMs: 300 });
        rm.cleanup();
        assert(rm.rooms.get(codeKey), 'case4c: 宽限期内 cleanup 误删房间');
        await lib.sleep(450);
        rm.cleanup();
        assert(!rm.rooms.get(codeKey), 'case4c: 宽限期后房间未清除');
        assert(rm._graceTimers.size === 0, 'case4c: _graceTimers 未清零');
        rm.destroy();
        console.log('CASE4C_OK graceUntil 保护 cleanup，定时器清零');

        const h = await health();
        assert(h && h.onlinePeers === 0, '/health onlinePeers 未归零：' + JSON.stringify(h));
        const metrics = await httpJson('/api/metrics', { 'x-metrics-token': metricsToken });
        assert(metrics.json.realtime.trackedIpCount === 0,
            'trackedIpCount 未归零：' + metrics.json.realtime.trackedIpCount);
        assert(metrics.json.totals.blockedRateLimit === 0,
            '出现非预期限流拒绝：blockedRateLimit=' + metrics.json.totals.blockedRateLimit);
        console.log('RECONNECT_PEERID_OK');
        process.exitCode = 0;
    } catch (err) {
        console.error('RECONNECT_PEERID_FAIL ' + (err && err.message));
        process.exitCode = 1;
    } finally {
        stopServer();
    }
})();
