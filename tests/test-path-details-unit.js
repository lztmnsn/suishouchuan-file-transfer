/*
 * 随手传（Suishouchuan）连接透视元数据与中文原理解析单元测试
 * 加载真实 client/scripts/rtc-stats.js，验证向后兼容、IP/凭据脱敏与中文描述
 */

const assert = require('assert');
const rtcStats = require('../client/scripts/rtc-stats.js');

function createMockPc({ local, remote, pair, state = 'connected' }) {
    const entries = new Map();
    entries.set('t1', { type: 'transport', selectedCandidatePairId: 'p1' });
    entries.set('p1', Object.assign({
        type: 'candidate-pair',
        selected: true,
        nominated: true,
        state: 'succeeded',
        localCandidateId: 'l1',
        remoteCandidateId: 'r1',
    }, pair));
    entries.set('l1', Object.assign({ type: 'local-candidate' }, local));
    entries.set('r1', Object.assign({ type: 'remote-candidate' }, remote));

    return {
        connectionState: state,
        async getStats() {
            return entries;
        },
    };
}

async function run() {
    // 1. LAN mDNS：保持 detectConnectionPath 既有 4 字段，缓存明细不含原始 IP
    const lanPc = createMockPc({
        local: { candidateType: 'host', address: 'aaa111.local', protocol: 'udp', networkType: 'wifi' },
        remote: { candidateType: 'host', address: 'bbb222.local', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.006, bytesSent: 4096, bytesReceived: 2048, availableOutgoingBitrate: 50000000 },
    });
    const baseLan = await rtcStats.detectConnectionPath(lanPc);
    assert.deepStrictEqual(Object.keys(baseLan).sort(), ['label', 'mode', 'protocol', 'rttMs']);
    assert.deepStrictEqual(baseLan, { mode: 'lan', label: '局域网直连', protocol: 'UDP', rttMs: 6 });

    const lanDetail = rtcStats.getLastConnectionDetails(lanPc);
    assert.ok(lanDetail);
    assert.strictEqual(lanDetail.localType, 'host');
    assert.strictEqual(lanDetail.remoteType, 'host');
    assert.strictEqual(lanDetail.isLocalMdns, true);
    assert.strictEqual(lanDetail.isRemoteMdns, true);
    assert.strictEqual(lanDetail.bytesSent, 4096);
    assert.strictEqual(JSON.stringify(lanDetail).includes('aaa111.local'), false);

    const lanDesc = rtcStats.describeConnectionPath(lanDetail);
    assert.strictEqual(lanDesc.title, '局域网直连');
    assert.strictEqual(lanDesc.serverBypass, true);
    assert.strictEqual(lanDesc.rttText, '6 ms');
    assert.strictEqual(lanDesc.rttQuality.level, 'excellent');
    assert.ok(lanDesc.summary.includes('mDNS'));

    // 2. WAN CGNAT srflx：不误判局域网，且绝不暴露 CGNAT / 公网 IP
    const wanPc = createMockPc({
        local: { candidateType: 'srflx', address: '100.64.12.34', protocol: 'udp' },
        remote: { candidateType: 'srflx', address: '203.0.113.5', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.048, bytesSent: 8192, bytesReceived: 1024 },
    });
    const wanDetail = await rtcStats.detectConnectionDetails(wanPc);
    assert.strictEqual(wanDetail.mode, 'wan');
    assert.strictEqual(wanDetail.isCgnat, true);
    assert.strictEqual(JSON.stringify(wanDetail).includes('100.64.12.34'), false);
    assert.strictEqual(JSON.stringify(wanDetail).includes('203.0.113.5'), false);

    const wanDesc = rtcStats.describeConnectionPath(wanDetail);
    assert.strictEqual(wanDesc.title, '公网点对点直连');
    assert.strictEqual(wanDesc.serverBypass, true);
    assert.strictEqual(wanDesc.rttQuality.level, 'good');
    assert.ok(wanDesc.summary.includes('CGNAT'));
    assert.ok(wanDesc.candidatePairText.includes('srflx'));

    // 3. TURN TLS relay over TCP
    const relayPc = createMockPc({
        local: { candidateType: 'relay', address: '198.51.100.10', protocol: 'tcp', relayProtocol: 'tls' },
        remote: { candidateType: 'prflx', address: '198.51.100.20', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.135, bytesSent: 120000, bytesReceived: 64000 },
    });
    const relayBase = await rtcStats.detectConnectionPath(relayPc);
    assert.deepStrictEqual(relayBase, { mode: 'relay', label: '服务器中转', protocol: 'TLS', rttMs: 135 });
    const relayDetail = rtcStats.getLastConnectionDetails(relayPc);
    const relayDesc = rtcStats.describeConnectionPath(relayDetail);
    assert.strictEqual(relayDesc.title, '服务器中转');
    assert.strictEqual(relayDesc.serverBypass, false);
    assert.strictEqual(relayDesc.protocolText, 'TCP / 中继 TLS');
    assert.strictEqual(relayDesc.rttQuality.level, 'fair');
    assert.ok(relayDesc.summary.includes('不落盘'));

    // 4. closed 连接不返回陈旧缓存
    relayPc.connectionState = 'closed';
    assert.strictEqual(rtcStats.getLastConnectionDetails(relayPc), null);
    assert.strictEqual(await rtcStats.detectConnectionDetails(relayPc), null);

    // 5. 空/未知路径兜底说明
    const emptyDesc = rtcStats.describeConnectionPath(null);
    assert.strictEqual(emptyDesc.mode, 'unknown');
    assert.strictEqual(emptyDesc.serverBypass, null);
    assert.strictEqual(emptyDesc.rttText, '测量中');
    assert.strictEqual(emptyDesc.rttQuality.level, 'unknown');

    // 6. ICE 中继就绪态统计不泄露鉴权字段
    const iceSummary = rtcStats.getIceRelayStatus([
        { urls: 'stun:example.test:3478' },
        { urls: ['turn:example.test:3478?transport=udp', 'turn:example.test:3478?transport=tcp'], username: 'u-demo', credential: 'c-demo' },
        { urls: 'turns:example.test:5349?transport=tcp', username: 'u-demo', credential: 'c-demo' },
    ]);
    assert.deepStrictEqual(iceSummary, {
        stunCount: 1,
        turnCount: 2,
        turnsCount: 1,
        hasTcpTurn: true,
        ready: true,
    });
    assert.strictEqual(JSON.stringify(iceSummary).includes('u-demo'), false);
    assert.strictEqual(JSON.stringify(iceSummary).includes('c-demo'), false);

    const emptyIce = rtcStats.getIceRelayStatus([]);
    assert.strictEqual(emptyIce.ready, false);
    assert.strictEqual(emptyIce.stunCount, 0);

    console.log('PATH_DETAILS_UNIT_PASS cases=6');
}

run().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
