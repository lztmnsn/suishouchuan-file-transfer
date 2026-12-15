/*
 * 限流测试（BR-05）：并发连接 20/IP、建房 5/分、消息 30/秒。
 * 三个阶段之间等待 61 秒，让每分钟滑动窗口清空，保证边界数字可复现。
 * 用法：node tests/test-rate-limit.js http://127.0.0.1:3100
 */
const lib = require('./lib');

const WAIT_MS = parseInt(process.env.RATE_WAIT_MS || '61000', 10);

(async () => {
    // 阶段 A：并发连接上限，25 次尝试应 20 通过、5 拒绝
    const cookies = [];
    for (let i = 0; i < 25; i++) cookies.push((await lib.getIceConfig()).cookie);
    const sockets = await Promise.all(cookies.map((c) => lib.connect(c)));
    const connAllowed = sockets.filter((ws) => ws.readyState === ws.OPEN).length;
    const connRejected = sockets.length - connAllowed;
    sockets.forEach((ws) => { try { ws.close(); } catch (e) {} });
    await lib.sleep(WAIT_MS);

    // 阶段 B：建房频率，同一连接连续建房 8 次应 5 通过、3 限流
    const ws = await lib.connect((await lib.getIceConfig()).cookie);
    await lib.waitFor(ws, (m) => m.type === 'display-name');
    for (let i = 0; i < 8; i++) {
        ws.send(JSON.stringify({ type: 'room-create' }));
        await lib.sleep(150);
    }
    await lib.sleep(800);
    const roomAllowed = ws.messages.filter((m) => m.type === 'room-joined').length;
    const roomRejected = ws.messages.filter((m) => m.type === 'error' && m.scope === 'room-create').length;

    // 阶段 C：消息频率，同一连接一秒内发 36 条应 30 通过、6 限流
    const ws2 = await lib.connect((await lib.getIceConfig()).cookie);
    await lib.waitFor(ws2, (m) => m.type === 'display-name');
    for (let i = 0; i < 36; i++) {
        ws2.send(JSON.stringify({ type: 'pong' }));
    }
    await lib.sleep(900);
    const msgRejected = ws2.messages.filter((m) => m.type === 'error' && m.scope === 'message').length;
    const msgAllowed = 36 - msgRejected;

    const summary = {
        case: 'BR-05 限流',
        conn_allowed: connAllowed,
        conn_rejected: connRejected,
        room_allowed: roomAllowed,
        room_rejected: roomRejected,
        msg_allowed: msgAllowed,
        msg_rejected: msgRejected,
        pass: connAllowed === 20 && connRejected === 5
            && roomAllowed === 5 && roomRejected === 3
            && msgAllowed === 30 && msgRejected === 6,
    };
    console.log(JSON.stringify(summary, null, 2));
    try { ws.close(); } catch (e) {}
    try { ws2.close(); } catch (e) {}
    process.exit(summary.pass ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
