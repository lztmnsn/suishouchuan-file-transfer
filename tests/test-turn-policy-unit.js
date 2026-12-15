'use strict';

const assert = require('assert');
const config = require('../server/config');
const {
    normalizeTurnPolicy,
    classifyIceUrl,
    applyIceTransportPolicy,
} = require('../server/ice-policy');

const BASE_PAYLOAD = {
    ttl: 600,
    iceServers: [
        { urls: 'stun:example.sslip.io:3478' },
        {
            urls: 'turn:example.sslip.io:3478?transport=udp',
            username: '1700000000:peerA',
            credential: 'unit_test_placeholder',
        },
        {
            urls: 'turns:example.sslip.io:5349?transport=tcp',
            username: '1700000000:peerA',
            credential: 'unit_test_placeholder',
        },
    ],
};

// Case 1: 默认配置为 tls-first
assert.strictEqual(config.turnTransportPolicy, 'tls-first');
assert.strictEqual(classifyIceUrl('stun:a:3478'), 'stun');
assert.strictEqual(classifyIceUrl('turn:a:3478?transport=udp'), 'turn-udp');
assert.strictEqual(classifyIceUrl('turn:a:3478?transport=tcp'), 'turn-tcp');
assert.strictEqual(classifyIceUrl('turns:a:5349?transport=tcp'), 'turn-tls');

// Case 2: tls-first 保留 STUN + turns:5349，移除高丢包 UDP 3478
const rTls = applyIceTransportPolicy(BASE_PAYLOAD, { policy: 'tls-first' });
assert.strictEqual(rTls.turnPolicy, 'tls-first');
assert.strictEqual(rTls.ttl, 600);
assert.strictEqual(rTls.iceServers.length, 2);
assert.strictEqual(rTls.iceServers[0].urls, 'stun:example.sslip.io:3478');
assert.strictEqual(rTls.iceServers[1].urls, 'turns:example.sslip.io:5349?transport=tcp');
assert.strictEqual(rTls.iceServers[1].username, '1700000000:peerA');

// Case 3: 数组形态 urls 拆分后保留 turns:5349 并维持凭据字段
const arrayPayload = {
    iceServers: [
        {
            urls: [
                'turn:example.sslip.io:3478?transport=udp',
                'turns:example.sslip.io:5349?transport=tcp',
            ],
            username: '1700000000:peerB',
            credential: 'unit_test_placeholder',
        },
    ],
};
const rArr = applyIceTransportPolicy(arrayPayload, { policy: 'tls-first' });
assert.strictEqual(rArr.iceServers.length, 1);
assert.strictEqual(rArr.iceServers[0].urls, 'turns:example.sslip.io:5349?transport=tcp');
assert.strictEqual(rArr.iceServers[0].username, '1700000000:peerB');

// Case 4: 仅配置 UDP TURN 的环境不得返回空 TURN 集（自动兜底保留）
const udpOnlyDeploy = {
    iceServers: [
        { urls: 'stun:example.sslip.io:3478' },
        { urls: 'turn:example.sslip.io:3478?transport=udp', username: 'u', credential: 'unit_test_placeholder' },
    ],
};
const rFallback = applyIceTransportPolicy(udpOnlyDeploy, { policy: 'tls-first' });
assert.strictEqual(rFallback.iceServers.length, 2);
assert.strictEqual(rFallback.iceServers[1].urls, 'turn:example.sslip.io:3478?transport=udp');

// Case 5: all 策略保留全量且 turns 排在 UDP 之前
const rAll = applyIceTransportPolicy(BASE_PAYLOAD, { policy: 'all' });
assert.strictEqual(rAll.turnPolicy, 'all');
assert.strictEqual(rAll.iceServers.length, 3);
assert.strictEqual(rAll.iceServers[0].urls, 'stun:example.sslip.io:3478');
assert.strictEqual(rAll.iceServers[1].urls, 'turns:example.sslip.io:5349?transport=tcp');
assert.strictEqual(rAll.iceServers[2].urls, 'turn:example.sslip.io:3478?transport=udp');

// Case 6: tcp-only 与 udp-only 策略精确过滤
const rTcp = applyIceTransportPolicy(BASE_PAYLOAD, { policy: 'tcp-only' });
assert.strictEqual(rTcp.iceServers.length, 2);
assert.strictEqual(rTcp.iceServers[1].urls, 'turns:example.sslip.io:5349?transport=tcp');
const rUdp = applyIceTransportPolicy(BASE_PAYLOAD, { policy: 'udp-only' });
assert.strictEqual(rUdp.iceServers.length, 2);
assert.strictEqual(rUdp.iceServers[1].urls, 'turn:example.sslip.io:3478?transport=udp');

// Case 7: 非法策略参数按白名单回落默认 tls-first
assert.strictEqual(normalizeTurnPolicy('bad-value', 'tls-first'), 'tls-first');
const rInvalid = applyIceTransportPolicy(BASE_PAYLOAD, { policy: '../evil' });
assert.strictEqual(rInvalid.turnPolicy, 'tls-first');
assert.strictEqual(rInvalid.iceServers.length, 2);

// Case 8: 输入对象不可变
assert.strictEqual(BASE_PAYLOAD.iceServers.length, 3);
assert.strictEqual(BASE_PAYLOAD.iceServers[1].urls, 'turn:example.sslip.io:3478?transport=udp');

console.log('TURN_POLICY_UNIT_PASS cases=8');
