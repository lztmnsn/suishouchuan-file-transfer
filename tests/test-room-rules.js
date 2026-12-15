/*
 * 房间规则测试：6 位字符集、8 设备上限、无效房间码与猜码冷却
 * 用法：node tests/test-room-rules.js <baseUrl> [--guess]
 * 猜码测试会把该来源加入 5 分钟冷却，默认只在本地测试实例上执行。
 */
const lib = require('./lib');

const RUN_GUESS = process.argv.indexOf('--guess') > -1;

(async () => {
    const clients = [];
    for (let i = 0; i < 9; i++) {
        const info = await lib.getIceConfig();
        const ws = await lib.connect(info.cookie);
        await lib.waitFor(ws, (m) => m.type === 'display-name');
        clients.push(ws);
    }

    // 1. 创建房间，校验房间码字符集
    clients[0].send(JSON.stringify({ type: 'room-create' }));
    const joined = await lib.waitFor(clients[0], (m) => m.type === 'room-joined');
    const code = joined.code;
    const validFormat = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(code);

    // 2. 其余 7 台加入，凑满 8 台
    const joins = [];
    for (let i = 1; i <= 7; i++) {
        clients[i].send(JSON.stringify({ type: 'room-join', code }));
        joins.push(await lib.waitFor(clients[i], (m) => m.type === 'room-joined' || m.type === 'room-error'));
        await lib.sleep(80);
    }
    const joinedCount = joins.filter((m) => m.type === 'room-joined').length;

    // 3. 第 9 台应被拒绝
    clients[8].send(JSON.stringify({ type: 'room-join', code }));
    const ninth = await lib.waitFor(clients[8], (m) => m.type === 'room-error' || m.type === 'room-joined');
    const roomFull = ninth.type === 'room-error' && ninth.code === 'ROOM_FULL';

    // 4. 无效房间码（先清空该客户端的消息队列，避免命中前面的回复）
    clients[8].messages = [];
    clients[8].send(JSON.stringify({ type: 'room-join', code: 'AAAAA1' }));
    const invalid = await lib.waitFor(clients[8], (m) => m.type === 'room-error');

    let guess = null;
    if (RUN_GUESS) {
        // 5. 连续猜码，超过 10 次/分触发冷却
        clients[8].messages = [];
        for (let i = 0; i < 12; i++) {
            clients[8].send(JSON.stringify({ type: 'room-join', code: 'ZZZZ' + String(i).padStart(2, '0') }));
            await lib.sleep(60);
        }
        await lib.sleep(800);
        guess = {
            rate_limited: clients[8].messages.some((m) => m.type === 'room-error' && m.code === 'RATE_LIMITED'),
            total_errors: clients[8].messages.filter((m) => m.type === 'room-error').length,
        };
    }

    const summary = {
        case: '房间规则',
        code,
        valid_format: validFormat,
        total_in_room: 1 + joinedCount,
        rejected_nth: 9,
        room_full: roomFull,
        invalid_code_error: invalid.code,
        guess,
        pass: validFormat && joinedCount === 7 && roomFull && invalid.code === 'ROOM_NOT_FOUND',
    };
    console.log(JSON.stringify(summary, null, 2));
    clients.forEach((ws) => { try { ws.close(); } catch (e) {} });
    process.exit(summary.pass ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
