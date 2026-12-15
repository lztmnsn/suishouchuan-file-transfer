/*
 * 容量压测：300 个 WebSocket 连接同时在线 60 秒，采样内存与响应耗时。
 * 生产配置限制每 IP 20 条连接（BR-05），压测实例需设置 MAX_CONCURRENT_PER_IP=400。
 * 用法：node tests/test-load-300.js http://127.0.0.1:3101
 */
const lib = require('./lib');

const COUNT = parseInt(process.env.LOAD_COUNT || '300', 10);
const HOLD_MS = parseInt(process.env.LOAD_HOLD_MS || '60000', 10);

(async () => {
    const before = await lib.health();
    const started = Date.now();
    const cookies = [];
    for (let i = 0; i < COUNT; i++) cookies.push((await lib.getIceConfig()).cookie);
    const tCookie = Date.now();

    const sockets = [];
    for (let i = 0; i < COUNT; i += 50) {
        const batch = cookies.slice(i, i + 50).map((c) => lib.connect(c));
        const opened = await Promise.all(batch);
        sockets.push(...opened);
    }
    const tConnect = Date.now();
    const connected = sockets.filter((ws) => ws.readyState === ws.OPEN).length;

    const mid = await lib.health();
    await lib.sleep(HOLD_MS);
    const after = await lib.health();

    const summary = {
        case: '容量压测',
        target: lib.baseUrl(),
        requested: COUNT,
        connected,
        cookie_ms: tCookie - started,
        connect_ms: tConnect - tCookie,
        hold_sec: HOLD_MS / 1000,
        health: {
            before: before.json,
            mid: mid.json,
            after: after.json,
        },
        pass: connected >= COUNT && after.status === 200,
    };
    console.log(JSON.stringify(summary, null, 2));
    sockets.forEach((ws) => { try { ws.close(); } catch (e) {} });
    process.exit(summary.pass ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
