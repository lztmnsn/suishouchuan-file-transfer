/*
 * 随手传（Suishouchuan）连接透视卡、房间分享卡与设备命名视图模型单元测试
 * 加载真实 client/scripts/rtc-stats.js 与 client/scripts/ux-conn-model.js 验证全部口径与脱敏边界
 */

const assert = require('assert');
const rtcStats = require('../client/scripts/rtc-stats.js');
const connModel = require('../client/scripts/ux-conn-model.js');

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
    const fixedNow = 1764680000000;

    // 1. LAN mDNS 场景：完整中文透视模型 + 独立控制通道就绪 + 零敏感信息泄露
    const lanPc = createMockPc({
        local: { candidateType: 'host', address: 'host-a1.local', protocol: 'udp', networkType: 'wifi' },
        remote: { candidateType: 'host', address: 'host-b2.local', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.006, bytesSent: 4096, bytesReceived: 2048, availableOutgoingBitrate: 50000000 },
    });
    const lanDetails = await rtcStats.detectConnectionDetails(lanPc);
    lanDetails.updatedAt = fixedNow - 1000;
    const lanVm = connModel.buildConnCardViewModel({
        peerId: 'peer-lan-1',
        peerName: '演示手机 A',
        requestedMode: 'auto',
        connectionState: 'connected',
        iceConnectionState: 'connected',
        channelState: 'open',
        ctrlChannelState: 'open',
        details: lanDetails,
        iceStatus: rtcStats.getIceRelayStatus([{ urls: 'stun:example.test:3478' }]),
        now: fixedNow,
    });
    assert.strictEqual(lanVm.stage, 'connected');
    assert.strictEqual(lanVm.tone, 'lan');
    assert.strictEqual(lanVm.headline, '局域网直连');
    assert.strictEqual(lanVm.privacyPill.kind, 'direct');
    assert.strictEqual(lanVm.metrics.rttText, '6 ms');
    assert.strictEqual(lanVm.metrics.rttQuality.level, 'excellent');
    assert.strictEqual(lanVm.metrics.bitrateText, '50.0 Mbps');
    assert.strictEqual(lanVm.metrics.networkTypeText, 'Wi-Fi');
    assert.strictEqual(lanVm.channelStatus.mainOpen, true);
    assert.strictEqual(lanVm.channelStatus.ctrlOpen, true);
    assert.strictEqual(lanVm.updatedAgoText, '刚刚更新');
    assert.strictEqual(lanVm.canProbe, false);
    assert.deepStrictEqual(connModel.containsSensitiveNetworkInfo(lanVm), { clean: true, findings: [] });

    // 2. WAN CGNAT 场景：请求 lan 但实际走 wan 时给出模式差异提示，且零 IP 泄露
    const wanPc = createMockPc({
        local: { candidateType: 'srflx', address: '100.64.20.11', protocol: 'udp', networkType: 'cellular' },
        remote: { candidateType: 'srflx', address: '203.0.113.42', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.045, bytesSent: 1500000, bytesReceived: 250000, availableOutgoingBitrate: 12500000 },
    });
    const wanDetails = await rtcStats.detectConnectionDetails(wanPc);
    wanDetails.updatedAt = fixedNow - 8000;
    const wanVm = connModel.buildConnCardViewModel({
        peerId: 'peer-wan-1',
        peerName: '手机 2',
        requestedMode: 'lan',
        connectionState: 'connected',
        iceConnectionState: 'completed',
        channelState: 'open',
        ctrlChannelState: 'open',
        details: wanDetails,
        now: fixedNow,
    });
    assert.strictEqual(wanVm.tone, 'wan');
    assert.strictEqual(wanVm.privacyPill.kind, 'direct');
    assert.strictEqual(wanVm.metrics.networkTypeText, '移动蜂窝');
    assert.strictEqual(wanVm.updatedAgoText, '8 秒前更新');
    assert.ok(wanVm.modeNotice.includes('仅局域网'));
    assert.ok(wanVm.modeNotice.includes('公网点对点直连'));
    assert.strictEqual(JSON.stringify(wanVm).includes('100.64.20.11'), false);
    assert.strictEqual(JSON.stringify(wanVm).includes('203.0.113.42'), false);
    assert.strictEqual(connModel.containsSensitiveNetworkInfo(wanVm).clean, true);

    // 3. TURN TLS 中转场景：不落盘声明 + ICE 凭据零泄露
    const relayPc = createMockPc({
        local: { candidateType: 'relay', address: '198.51.100.9', protocol: 'tcp', relayProtocol: 'tls' },
        remote: { candidateType: 'prflx', address: '198.51.100.18', protocol: 'udp' },
        pair: { currentRoundTripTime: 0.14, bytesSent: 20000000, bytesReceived: 512000, availableOutgoingBitrate: 850000 },
    });
    const relayDetails = await rtcStats.detectConnectionDetails(relayPc);
    const iceSummaryRaw = rtcStats.getIceRelayStatus([
        { urls: 'stun:example.test:3478' },
        { urls: 'turn:example.test:3478?transport=udp', username: 'u-demo', credential: 'c-demo' },
        { urls: 'turns:example.test:5349?transport=tcp', username: 'u-demo', credential: 'c-demo' },
    ]);
    const relayVm = connModel.buildConnCardViewModel({
        peerId: 'peer-relay-1',
        peerName: '双 4G 手机',
        requestedMode: 'relay',
        connectionState: 'connected',
        iceConnectionState: 'connected',
        channelState: 'open',
        ctrlChannelState: 'open',
        details: relayDetails,
        iceStatus: iceSummaryRaw,
        now: fixedNow,
    });
    assert.strictEqual(relayVm.tone, 'relay');
    assert.strictEqual(relayVm.privacyPill.kind, 'relay');
    assert.ok(relayVm.privacyPill.text.includes('不落盘'));
    assert.strictEqual(relayVm.metrics.protocolText, 'TCP / 中继 TLS');
    assert.strictEqual(relayVm.metrics.bitrateText, '850 Kbps');
    assert.strictEqual(relayVm.iceSummary.ready, true);
    assert.ok(relayVm.iceSummary.text.includes('TLS/TCP'));
    assert.strictEqual(relayVm.modeOptions.find(m => m.value === 'relay').active, true);
    assert.strictEqual(JSON.stringify(relayVm).includes('u-demo'), false);
    assert.strictEqual(JSON.stringify(relayVm).includes('c-demo'), false);
    assert.strictEqual(connModel.containsSensitiveNetworkInfo(relayVm).clean, true);

    // 4. 冷启动待建连 / 建连中 / 断链 / 失败兜底态
    const idleVm = connModel.buildConnCardViewModel({
        peerId: 'peer-idle',
        peerName: '电脑 1',
        requestedMode: 'auto',
        details: null,
        now: fixedNow,
    });
    assert.strictEqual(idleVm.stage, 'idle');
    assert.strictEqual(idleVm.canProbe, true);
    assert.strictEqual(idleVm.updatedAgoText, '尚未采样');
    assert.strictEqual(idleVm.metrics.bytesSentText, '—');

    const connectingVm = connModel.buildConnCardViewModel({
        peerId: 'peer-conn',
        peerName: '电脑 1',
        requestedMode: 'relay',
        connectionState: 'connecting',
        channelState: 'connecting',
        details: null,
    });
    assert.strictEqual(connectingVm.stage, 'connecting');
    assert.strictEqual(connectingVm.tone, 'pending');
    assert.ok(connectingVm.modeNotice.includes('8 秒'));

    const disconnectedVm = connModel.buildConnCardViewModel({
        peerId: 'peer-disc',
        connectionState: 'disconnected',
        details: lanDetails,
    });
    assert.strictEqual(disconnectedVm.stage, 'disconnected');
    assert.strictEqual(disconnectedVm.tone, 'warn');

    const failedVm = connModel.buildConnCardViewModel({
        peerId: 'peer-fail',
        connectionState: 'failed',
        details: null,
    });
    assert.strictEqual(failedVm.stage, 'failed');
    assert.ok(failedVm.modeNotice.includes('强制中转'));

    // 5. 敏感信息自检器防假绿自证：故意注入 IP / .local / 凭据键必须全部检出
    const dirtyCheck = connModel.containsSensitiveNetworkInfo({
        a: '192.168.1.25',
        b: 'abc123.local',
        credential: 'c-demo',
    });
    assert.strictEqual(dirtyCheck.clean, false);
    assert.deepStrictEqual(dirtyCheck.findings.sort(), ['CREDENTIAL_FIELD', 'RAW_IPV4', 'RAW_MDNS_HOST']);

    // 6. 房间分享卡模型：正常 / 临期 / 过期 / 满员
    const roomOk = connModel.buildRoomShareViewModel({
        code: 'a2b3c4',
        origin: 'https://example.test/',
        memberCount: 2,
        maxPeers: 8,
        expiresAt: fixedNow + 12 * 60 * 1000 + 5000,
        now: fixedNow,
    });
    assert.strictEqual(roomOk.active, true);
    assert.strictEqual(roomOk.code, 'A2B3C4');
    assert.deepStrictEqual(roomOk.codeChars, ['A', '2', 'B', '3', 'C', '4']);
    assert.strictEqual(roomOk.shareUrl, 'https://example.test/?room=A2B3C4');
    assert.ok(roomOk.inviteText.includes('【A2B3C4】'));
    assert.strictEqual(roomOk.remainingText, '12:05');
    assert.strictEqual(roomOk.urgency, 'normal');
    assert.strictEqual(roomOk.memberFull, false);

    const roomSoon = connModel.buildRoomShareViewModel({
        code: 'K7M8N9',
        origin: 'https://example.test',
        memberCount: 8,
        maxPeers: 8,
        expiresAt: fixedNow + 180 * 1000,
        now: fixedNow,
    });
    assert.strictEqual(roomSoon.urgency, 'soon');
    assert.strictEqual(roomSoon.memberFull, true);
    assert.strictEqual(roomSoon.memberBadgeText, '已满员 8/8');

    const roomExpired = connModel.buildRoomShareViewModel({
        code: 'K7M8N9',
        expiresAt: fixedNow - 1000,
        now: fixedNow,
    });
    assert.strictEqual(roomExpired.remainingText, '00:00');
    assert.strictEqual(roomExpired.urgency, 'expired');

    // 7. 房间分享卡非法房号防御（含易混淆字符 0/O/1/I/L 或长度错误）
    for (const bad of ['', 'ABC12', 'O01IL2', 'A2B3C47', 'a2-3c4']) {
        const res = connModel.buildRoomShareViewModel({ code: bad, origin: 'https://example.test' });
        assert.strictEqual(res.active, false, 'bad room code should be rejected: ' + bad);
        assert.strictEqual(res.shareUrl, '');
    }

    // 8. 设备命名打磨：按 20 个 Unicode 码点截断，不劈开 emoji 代理对，过滤控制字符与多余空格
    const trickyInput = '1234567890123456789\uD83C\uDF89x';
    const clippedEmoji = connModel.sanitizePreferredName(trickyInput);
    assert.strictEqual(clippedEmoji.truncated, true);
    assert.strictEqual(clippedEmoji.codePoints, 20);
    assert.strictEqual(clippedEmoji.value, '1234567890123456789\uD83C\uDF89');
    assert.strictEqual(Buffer.from(clippedEmoji.value, 'utf8').toString('utf8'), clippedEmoji.value);
    assert.strictEqual(clippedEmoji.value.includes('\uFFFD'), false);

    const cleanedEval = connModel.evaluateRenameInput('  \u0007演示   手机\u200B  ', '旧设备', '手机 1');
    assert.strictEqual(cleanedEval.value, '演示 手机');
    assert.strictEqual(cleanedEval.codePoints, 5);
    assert.strictEqual(cleanedEval.remaining, 15);
    assert.strictEqual(cleanedEval.isChanged, true);
    assert.strictEqual(cleanedEval.actionLabel, '保存设备名');

    const resetEval = connModel.evaluateRenameInput('   ', '旧设备', '旧设备');
    assert.strictEqual(resetEval.isEmpty, true);
    assert.strictEqual(resetEval.isChanged, true);
    assert.strictEqual(resetEval.actionLabel, '恢复默认名');
    assert.ok(resetEval.helperText.includes('恢复默认设备名'));

    const sameEval = connModel.evaluateRenameInput('我的手机', '我的手机', '我的手机');
    assert.strictEqual(sameEval.isChanged, false);
    assert.ok(sameEval.helperText.includes('相同'));

    // 9. RTCPeer / WSPeer / null 运行态快照安全提取
    const snapNull = connModel.extractPeerRuntimeSnapshot(null);
    assert.strictEqual(snapNull.requestedMode, 'auto');
    assert.strictEqual(snapNull.hasRtcConn, false);

    const snapPeer = connModel.extractPeerRuntimeSnapshot({
        _mode: 'wan',
        _conn: { connectionState: 'connected', iceConnectionState: 'completed' },
        _channel: { readyState: 'open' },
        _ctrlChannel: { readyState: 'open' },
    });
    assert.deepStrictEqual(snapPeer, {
        requestedMode: 'wan',
        connectionState: 'connected',
        iceConnectionState: 'completed',
        channelState: 'open',
        ctrlChannelState: 'open',
        hasRtcConn: true,
    });

    console.log('CONN_MODEL_UNIT_PASS cases=9');
}

run().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
