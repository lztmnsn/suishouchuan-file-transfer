/*
 * 随手传冒烟测试：双端连接、房间码、信令转发、异常消息不崩溃
 * 运行：node tests/smoke.js http://127.0.0.1:3100
 */
const http = require('http');
const WebSocket = require('ws');

const BASE = process.argv[2] || 'http://127.0.0.1:3100';

function getIceConfig() {
    return new Promise((resolve, reject) => {
        const req = http.get(BASE + '/api/ice-config', (res) => {
            const cookie = (res.headers['set-cookie'] || [''])[0].split(';')[0];
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ cookie, body: JSON.parse(body) }));
        });
        req.on('error', reject);
    });
}

function connect(cookie) {
    const wsUrl = BASE.replace('http', 'ws') + '/server/webrtc';
    const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
    ws.messages = [];
    ws.on('message', (data) => ws.messages.push(JSON.parse(data.toString())));
    return new Promise((resolve, reject) => {
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
    });
}

function waitFor(ws, predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
            const found = ws.messages.find(predicate);
            if (found) {
                clearInterval(timer);
                resolve(found);
            } else if (Date.now() - started > (timeoutMs || 3000)) {
                clearInterval(timer);
                reject(new Error('timeout waiting message; got ' + JSON.stringify(ws.messages)));
            }
        }, 50);
    });
}

(async () => {
    const a = await getIceConfig();
    const b = await getIceConfig();
    console.log('cookies issued:', a.cookie.slice(0, 20), b.cookie.slice(0, 20));

    const wsA = await connect(a.cookie);
    await waitFor(wsA, (m) => m.type === 'display-name');
    const wsB = await connect(b.cookie);
    await waitFor(wsA, (m) => m.type === 'peer-joined');
    await waitFor(wsB, (m) => m.type === 'peers' && m.peers.length === 1);
    console.log('lan discovery OK');

    wsA.send(JSON.stringify({ type: 'room-create' }));
    const joinedA = await waitFor(wsA, (m) => m.type === 'room-joined');
    console.log('room code:', joinedA.code, 'members:', joinedA.memberCount);

    wsB.send(JSON.stringify({ type: 'room-join', code: joinedA.code }));
    const joinedB = await waitFor(wsB, (m) => m.type === 'room-joined');
    const peerJoinedA = await waitFor(wsA, (m) => m.type === 'peer-joined');
    console.log('room join OK, B sees', joinedB.peers.length, 'peer(s)');

    wsA.send(JSON.stringify({ type: 'signal', to: peerJoinedA.peer.id, sdp: { type: 'offer', sdp: 'v=0' } }));
    const signal = await waitFor(wsB, (m) => m.type === 'signal' && m.sdp);
    console.log('signal relay OK, sender=', signal.sender.slice(0, 8));

    wsA.send(JSON.stringify({ to: 'toString' }));
    wsA.send('{bad json');
    wsA.send(JSON.stringify([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 300));

    const health = await new Promise((resolve, reject) => {
        http.get(BASE + '/health', (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ code: res.statusCode, body }));
        }).on('error', reject);
    });
    console.log('health after malformed:', health.code, health.body.slice(0, 80));

    wsA.close();
    wsB.close();
    setTimeout(() => process.exit(health.code === 200 ? 0 : 1), 300);
})().catch((err) => {
    console.error('FAIL', err.message);
    process.exit(1);
});
