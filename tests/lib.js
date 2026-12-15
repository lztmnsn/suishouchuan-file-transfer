/*
 * 随手传测试公共库：HTTP 请求、Cookie、WebSocket 客户端与等待工具
 */
const http = require('http');
const https = require('https');
const path = require('path');
let WebSocket;
try {
    WebSocket = require('ws');
} catch (e) {
    // 依赖只安装在 server/node_modules；测试在任意目录直接运行时回退加载
    WebSocket = require(path.join(__dirname, '..', 'server', 'node_modules', 'ws'));
}

function baseUrl() {
    const arg = process.argv[2] || process.env.BASE_URL || '';
    return arg.startsWith('http') ? arg.replace(/\/$/, '') : 'http://127.0.0.1:3100';
}

function request(url, options) {
    const client = url.startsWith('https') ? https : http;
    return new Promise((resolve, reject) => {
        const req = client.request(url, options || {}, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

async function getJson(path, headers) {
    const res = await request(baseUrl() + path, { headers: headers || {} });
    let json = null;
    try { json = JSON.parse(res.body); } catch (e) { json = null; }
    return { status: res.status, headers: res.headers, json, body: res.body };
}

async function getIceConfig() {
    const res = await getJson('/api/ice-config');
    const setCookie = res.headers['set-cookie'] || [];
    const cookie = setCookie.length ? setCookie[0].split(';')[0] : '';
    return { cookie, peerId: cookie.replace('peerid=', '').split('.')[0], body: res.json };
}

function connect(cookie, wsPath, extraHeaders) {
    const wsBase = baseUrl().replace(/^http/, 'ws');
    const headers = Object.assign({}, extraHeaders || {});
    if (cookie) headers.Cookie = cookie;
    const ws = new WebSocket(wsBase + (wsPath || '/server/webrtc'), { headers });
    ws.messages = [];
    ws.errors = [];
    ws.on('message', (data) => {
        try { ws.messages.push(JSON.parse(data.toString())); } catch (e) { ws.messages.push(data.toString()); }
    });
    ws.on('error', (err) => ws.errors.push(err.message));
    return new Promise((resolve) => {
        ws.on('open', () => resolve(ws));
        // 连接被拒时也要返回，便于限流测试统计
        ws.on('unexpected-response', (req, res) => {
            ws.statusCode = res.statusCode;
            resolve(ws);
        });
        ws.on('error', () => resolve(ws));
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
            } else if (Date.now() - started > (timeoutMs || 5000)) {
                clearInterval(timer);
                reject(new Error('等待消息超时，已收到：' + JSON.stringify(ws.messages.slice(-3))));
            }
        }, 40);
    });
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function health() {
    return getJson('/health');
}

module.exports = { baseUrl, request, getJson, getIceConfig, connect, waitFor, sleep, health };
