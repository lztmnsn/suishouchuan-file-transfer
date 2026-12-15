/*
 * 设备名分配纯逻辑单测（UI-054）
 * 加载真实 server/device-name.js 与 server/room-manager.js，不使用手写替身。
 */
'use strict';

const assert = require('assert');
const {
    sanitizeDisplayName,
    classifyDeviceBase,
    allocateSmallestIndexedName,
    resolveUniqueDisplayName,
} = require('../server/device-name');
const { RoomManager } = require('../server/room-manager');

// 1. 清洗与截断（含中文/emoji 不撕裂、去 HTML 与控制字符）
assert.strictEqual(sanitizeDisplayName('  <script>张三\x00</script>  '), 'script张三/script');
assert.strictEqual(sanitizeDisplayName('   \t\n  '), '');
const longName = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸超长';
assert.strictEqual(Array.from(sanitizeDisplayName(longName)).length, 20);
// emoji 按码点截断，不产生半个代理对
assert.strictEqual(Array.from(sanitizeDisplayName('😀'.repeat(25))).length, 20);

// 2. UA 分类
assert.strictEqual(classifyDeviceBase('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), '手机');
assert.strictEqual(classifyDeviceBase('Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile'), '手机');
assert.strictEqual(classifyDeviceBase('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), '电脑');

// 3. 最小空闲序号（空洞复用）
assert.strictEqual(allocateSmallestIndexedName('手机', ['手机 1', '手机 3']), '手机 2');
assert.strictEqual(allocateSmallestIndexedName('手机', ['手机 2', '手机 3']), '手机 1');
assert.strictEqual(allocateSmallestIndexedName('电脑', ['手机 1', '手机 2']), '电脑 1');

// 4. 自定义名无冲突直接使用、冲突从 2 起最小空闲顺延
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: '答辩主力机', deviceBase: '手机', usedNames: ['手机 1'] }),
    '答辩主力机'
);
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: '答辩主力机', deviceBase: '手机', usedNames: ['答辩主力机', '答辩主力机 3'] }),
    '答辩主力机 2'
);
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: 'Alice', deviceBase: '电脑', usedNames: ['alice'] }),
    'Alice 2'
);

// 5. 跨房同名顺延与离房恢复
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: '', deviceBase: '手机', usedNames: ['手机 1'] }),
    '手机 2'
);
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: '答辩主力机', deviceBase: '手机', usedNames: ['手机 1'] }),
    '答辩主力机'
);

// 6. 空偏好名回退默认序号
assert.strictEqual(
    resolveUniqueDisplayName({ preferredName: '   ', deviceBase: '电脑', usedNames: ['电脑 1'] }),
    '电脑 2'
);

// 7. 真实 room-manager.js：入房最小空闲序号、跨房同名顺延、退房恢复
const roomManager = new RoomManager(
    { maxRoomPeers: 8, lanRoomMaxPeers: 64, roomTtlMs: 30 * 60 * 1000 },
    { send: () => {}, onEvent: () => {} }
);

function makePeer(id, ip, preferredName, deviceBase) {
    return {
        id,
        ip,
        preferredName,
        deviceBase,
        lanKey: '',
        codeKey: null,
        rtcSupported: true,
        // 与真实 Peer 构造一致：先按空房间算一个初始名，入房后再按成员集合重算
        name: {
            displayName: resolveUniqueDisplayName({ preferredName, deviceBase }),
            deviceName: '测试设备',
        },
    };
}

try {
    // 同一出口地址的两台电脑：电脑 1 / 电脑 2
    const peerA = makePeer('peer-a', '10.0.0.9', '', '电脑');
    const peerB = makePeer('peer-b', '10.0.0.9', '', '电脑');
    const joinedA = roomManager.addPeer(peerA);
    assert.strictEqual(peerA.name.displayName, '电脑 1');
    assert.strictEqual(joinedA.nameChanged, false);
    const joinedB = roomManager.addPeer(peerB);
    assert.strictEqual(peerB.name.displayName, '电脑 2');
    assert.strictEqual(joinedB.nameChanged, true);

    // 另一出口地址的设备建立口令房，自己先占用「电脑 1」
    const peerC = makePeer('peer-c', '10.0.0.10', '', '电脑');
    roomManager.addPeer(peerC);
    assert.strictEqual(peerC.name.displayName, '电脑 1');
    const createdC = roomManager.createCodeRoom(peerC);
    assert.strictEqual(createdC.ok, true);
    assert.strictEqual(peerC.name.displayName, '电脑 1');

    // peerA 跨房加入：同网房已占「电脑 2」、口令房已占「电脑 1」，顺延为「电脑 3」
    const joinA = roomManager.joinCodeRoom(peerA, createdC.room.code);
    assert.strictEqual(joinA.ok, true);
    assert.strictEqual(joinA.nameChanged, true);
    assert.strictEqual(peerA.name.displayName, '电脑 3');

    // 退出回到同网房：只剩 peerB 的「电脑 2」，恢复最小空闲「电脑 1」
    const leftA = roomManager.leaveCodeRoom(peerA, 'user');
    assert.strictEqual(leftA.left, true);
    assert.strictEqual(leftA.nameChanged, true);
    assert.strictEqual(peerA.name.displayName, '电脑 1');

    // 在线改名：自定义名无冲突直接生效
    peerB.preferredName = '答辩主力机';
    const renamedB = roomManager.reassignDisplayName(peerB);
    assert.strictEqual(renamedB.changed, true);
    assert.strictEqual(peerB.name.displayName, '答辩主力机');
} finally {
    roomManager.destroy();
}

console.log('DEVICENAME_UNIT_PASS (real device-name.js loaded and room-manager.js exercised)');
