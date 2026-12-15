/*
 * 随手传安全与防滥用测试（双模式）
 * http 模式：在能访问公网的机器运行，经 Nginx 测 /api/metrics 鉴权与 X-Forwarded-For 伪造
 *   node tests/test-security-extra.js --mode http --base https://<域名>
 * turn 模式：在服务器上运行（需要 turnutils_uclient 与 TURN_SECRET 环境变量）
 *   set -a; . /etc/suishouchuan/env; set +a
 *   node tests/test-security-extra.js --mode turn --turn-host 177.201.224.153
 */
const crypto = require('crypto');
const WebSocket = require('ws');
const lib = require('./lib');
const turnProbe = require('./lib-turn-probe');

function arg(name, fallback) {
    const idx = process.argv.indexOf('--' + name);
    return idx > -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const MODE = arg('mode', 'http');
const BASE = arg('base', 'https://177-201-224-153.sslip.io');
const TURN_HOST = arg('turn-host', process.env.PUBLIC_IP || '177.201.224.153');
const TOKEN = process.env.METRICS_TOKEN || '';
const TURN_SECRET = process.env.TURN_SECRET || '';

function connectRaw(url, cookie, extraHeaders) {
    const ws = new WebSocket(url, { headers: Object.assign({ Cookie: cookie }, extraHeaders || {}) });
    ws.messages = [];
    ws.on('message', (data) => ws.messages.push(JSON.parse(data.toString())));
    return new Promise((resolve, reject) => {
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
    });
}

function waitMsg(ws, predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const timer = setInterval(() => {
            const found = ws.messages.find(predicate);
            if (found) {
                clearInterval(timer);
                resolve(found);
            } else if (Date.now() - started > (timeoutMs || 5000)) {
                clearInterval(timer);
                reject(new Error('等待消息超时'));
            }
        }, 40);
    });
}

async function getIceConfig() {
    const res = await lib.request(BASE + '/api/ice-config');
    const setCookie = res.headers['set-cookie'] || [];
    const cookie = setCookie.length ? setCookie[0].split(';')[0] : '';
    return { cookie, peerId: cookie.replace('peerid=', '').split('.')[0] };
}

async function modeHttp() {
    const results = {};
    const noToken = await lib.request(BASE + '/api/metrics');
    results.metrics_no_token_401 = noToken.status === 401;

    if (TOKEN) {
        const withToken = await lib.request(BASE + '/api/metrics', { headers: { 'X-Metrics-Token': TOKEN } });
        results.metrics_with_token_200 = withToken.status === 200;
    } else {
        results.metrics_with_token_200 = null;
        results.note_token = '未提供 METRICS_TOKEN，跳过带令牌用例';
    }

    const wsBase = BASE.replace(/^http/, 'ws') + '/server/webrtc';
    const a = await getIceConfig();
    const wsA = await connectRaw(wsBase, a.cookie);
    await waitMsg(wsA, (m) => m.type === 'display-name');
    await new Promise((r) => setTimeout(r, 400));
    const b = await getIceConfig();
    const wsB = await connectRaw(wsBase, b.cookie, { 'X-Forwarded-For': '8.8.8.8' });
    const peersForB = await waitMsg(wsB, (m) => m.type === 'peers' || m.type === 'peer-joined');
    let seenA = peersForB.type === 'peers'
        ? peersForB.peers.some((p) => p.id === a.peerId)
        : (peersForB.peer && peersForB.peer.id === a.peerId);
    if (!seenA) {
        try {
            const joined = await waitMsg(wsB, (m) => m.type === 'peer-joined', 2000);
            seenA = joined.peer && joined.peer.id === a.peerId;
        } catch (e) {}
    }
    results.xff_not_trusted = seenA;
    results.xff_observed_room_peer = peersForB.type === 'peers' ? peersForB.peers.length : 1;
    wsA.close();
    wsB.close();
    return results;
}

async function modeTurn() {
    const r = await turnProbe.runProbe(TURN_HOST, TURN_SECRET);
    const results = {
        turn_positive_control: r.positive,
        turn_internal_denied: r.internal_denied,
        turn_expired_rejected: r.expired_rejected,
        turn_released_cleanly: r.released_cleanly,
    };
    if (r.errors && r.errors.length) {
        results.probe_errors = r.errors.join('; ');
        console.error('TURN 探针错误：' + results.probe_errors);
    }
    return results;
}

(async () => {
    const results = MODE === 'turn' ? await modeTurn() : await modeHttp();
    const keys = Object.keys(results).filter((k) => k !== 'note_token' && k !== 'xff_observed_room_peer' && k !== 'probe_errors');
    const pass = keys.every((k) => results[k] === true || results[k] === null);
    const summary = Object.assign({ case: 'security-extra', mode: MODE }, results, { pass });
    console.log(JSON.stringify(summary, null, 2));
    process.exit(pass ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
