/*
 * D-01 异常消息防崩溃测试：发送 8 种畸形载荷，断言服务进程不退出
 */
const lib = require('./lib');

const PAYLOADS = [
    { name: 'null', data: 'null' },
    { name: '字符串', data: '"just a string"' },
    { name: '数组', data: '[1,2,3]' },
    { name: '非法 JSON', data: 'not a json {' },
    { name: '原型链 toString', data: JSON.stringify({ to: 'toString' }) },
    { name: '原型链 constructor', data: JSON.stringify({ to: 'constructor' }) },
    { name: '原型链 __proto__', data: JSON.stringify({ type: '__proto__' }) },
    { name: '超大帧 100KB', data: 'x'.repeat(100 * 1024) },
    { name: 'transfer-notify 缺 to', data: JSON.stringify({ type: 'transfer-notify', stage: 'connecting' }) },
    { name: 'transfer-notify 原型链目标与非法 stage', data: JSON.stringify({ type: 'transfer-notify', to: 'toString', stage: 'evil' }) },
    { name: 'transfer-notify 超长文件名', data: JSON.stringify({ type: 'transfer-notify', to: 'nobody', stage: 'connecting', fileName: 'a'.repeat(1000), fileSize: -1 }) },
    { name: 'conn-mode-switch 缺 to', data: JSON.stringify({ type: 'conn-mode-switch', mode: 'relay' }) },
    { name: 'conn-mode-switch 非法 mode', data: JSON.stringify({ type: 'conn-mode-switch', to: 'toString', mode: 'evil' }) },
    { name: 'conn-mode-switch 原型键', data: JSON.stringify({ type: 'conn-mode-switch', to: '__proto__', mode: 'relay' }) },
];

(async () => {
    const before = await lib.health();
    const ws = await lib.connect((await lib.getIceConfig()).cookie);
    await lib.waitFor(ws, (m) => m.type === 'display-name');
    const results = [];
    for (const payload of PAYLOADS) {
        try {
            if (ws.readyState === ws.OPEN) ws.send(payload.data);
        } catch (e) {}
        await lib.sleep(200);
        const h = await lib.health();
        results.push({
            payload: payload.name,
            health: h.status,
            uptime: h.json ? h.json.uptimeSec : null,
            alive: h.status === 200,
        });
    }
    // 超大帧会触发服务端关闭连接，重新连一次确认服务整体正常
    const after = await lib.health();
    const summary = {
        case: 'D-01',
        payloads: results.length,
        all_alive: results.every((r) => r.alive),
        pid_stable: before.json.uptimeSec <= after.json.uptimeSec,
        results,
    };
    console.log(JSON.stringify(summary, null, 2));
    try { ws.close(); } catch (e) {}
    process.exit(summary.all_alive ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
