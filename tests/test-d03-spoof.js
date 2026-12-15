/*
 * D-03 身份冒用防护测试：伪造他人 Cookie 连接，断言服务端重新签发标识
 */
const lib = require('./lib');

(async () => {
    const victim = await lib.getIceConfig();
    const victimWs = await lib.connect(victim.cookie);
    await lib.waitFor(victimWs, (m) => m.type === 'display-name');

    // 伪造：签名全 0 的 Cookie
    const forgedSigned = 'peerid=' + victim.peerId + '.' + '0'.repeat(32);
    const attacker1 = await lib.connect(forgedSigned);
    await lib.waitFor(attacker1, (m) => m.type === 'display-name');

    // 伪造：不带签名的明文 Cookie
    const attacker2 = await lib.connect('peerid=' + victim.peerId);
    await lib.waitFor(attacker2, (m) => m.type === 'display-name');

    // 第三个正常客户端观察同网设备列表
    const observer = await lib.getIceConfig();
    const observerWs = await lib.connect(observer.cookie);
    const peersMsg = await lib.waitFor(observerWs, (m) => m.type === 'peers');
    const ids = peersMsg.peers.map((p) => p.id);
    const uniqueIds = Array.from(new Set(ids));

    const summary = {
        case: 'D-03',
        victim_id: victim.peerId,
        victim_id_occurrences: ids.filter((id) => id === victim.peerId).length,
        total_peers: ids.length,
        unique_peers: uniqueIds.length,
        spoof_reissued: ids.filter((id) => id === victim.peerId).length === 1,
        results: {
            forged_signed_connected: attacker1.readyState === attacker1.OPEN,
            plain_cookie_connected: attacker2.readyState === attacker2.OPEN,
        },
    };
    console.log(JSON.stringify(summary, null, 2));

    [victimWs, attacker1, attacker2, observerWs].forEach((ws) => { try { ws.close(); } catch (e) {} });
    process.exit(summary.spoof_reissued ? 0 : 1);
})().catch((err) => {
    console.error('测试失败', err);
    process.exit(1);
});
