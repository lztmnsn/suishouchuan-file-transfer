/* test-m2-resilience-unit.js — Milestone 2 专项回归与单元测试（本地隔离端口，零外网依赖） */
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'server');
const CLIENT_DIR = path.join(REPO_ROOT, 'client');
const WebSocket = require(path.join(SERVER_DIR, 'node_modules', 'ws'));

const { RoomManager } = require(path.join(SERVER_DIR, 'room-manager'));
const { RoomRejoinScheduler } = require(path.join(CLIENT_DIR, 'scripts', 'room-rejoin-scheduler'));
const { MultiTransferTracker } = require(path.join(CLIENT_DIR, 'scripts', 'v2-ui-adapter'));

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('[PASS] ' + name);
  } catch (err) {
    failed += 1;
    console.error('[FAIL] ' + name + ' :: ' + (err && err.stack ? err.stack : err));
  }
}

function httpGetJson(port, urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body || '{}') });
        } catch (_) {
          resolve({ status: res.statusCode, raw: body });
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/server/webrtc');
    const queue = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => !w.pred || w.pred(msg));
        if (idx >= 0) {
          const w = waiters.splice(idx, 1)[0];
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      queue.push(msg);
    });
    ws.waitMsg = (pred, timeoutMs = 4000) => {
      const idx = queue.findIndex((m) => !pred || pred(m));
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const wi = waiters.findIndex((w) => w.resolve === res);
          if (wi >= 0) waiters.splice(wi, 1);
          rej(new Error('WS waitMsg timeout'));
        }, timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function startTempServer(port, extraEnv) {
  return new Promise((resolve, reject) => {
    const env = Object.assign({}, process.env, {
      PORT: String(port),
      STATIC_ROOT: CLIENT_DIR,
      NODE_ENV: 'test',
      EMPTY_ROOM_EXPLICIT_GRACE_MS: '600',
      ROOM_TTL_MS: '60000',
      ROOM_STATUS_RATE_PER_MIN: '40',
    }, extraEnv || {});
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    env.NO_PROXY = '127.0.0.1,localhost,::1';

    const child = spawn(process.execPath, [path.join(SERVER_DIR, 'index.js')], {
      cwd: SERVER_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let settled = false;
    const deadline = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        reject(new Error('Temp server start timeout'));
      }
    }, 8000);

    const poll = setInterval(async () => {
      try {
        const r = await httpGetJson(port, '/health');
        if (r.status === 200 && !settled) {
          settled = true;
          clearInterval(poll);
          clearTimeout(deadline);
          resolve(child);
        }
      } catch (_) {}
    }, 120);

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearInterval(poll);
        clearTimeout(deadline);
        reject(new Error('Temp server exited early with code ' + code));
      }
    });
  });
}

function makeFakePeer(id, ip) {
  const sent = [];
  return {
    id,
    ip: ip || '127.0.0.1',
    lanKey: '',
    codeKey: null,
    rtcSupported: true,
    preferredName: '',
    deviceBase: 'Desktop',
    name: { displayName: 'Dev-' + id, deviceName: 'Win Chrome', os: 'Windows', browser: 'Chrome', type: 'desktop' },
    sent,
    send(msg) { sent.push(msg); },
  };
}

async function main() {
  // 1. RoomManager 单元测试：双人退单人恢复 expiresAt + serverNow + 既有兼容语义
  await runCase('M2-01 RoomManager 双人退回单人恢复 expiresAt 且携带 serverNow 并保持 leaveCodeRoom/removePeer 兼容', async () => {
    const rm = new RoomManager(
      { roomTtlMs: 30000, maxRoomPeers: 8, lanRoomMaxPeers: 64, emptyCodeRoomTtlMs: 120000 },
      { send: (peer, msg) => peer.send(msg) }
    );
    try {
      const a = makeFakePeer('p-a', '10.0.0.1');
      const b = makeFakePeer('p-b', '10.0.0.2');
      rm.addPeer(a);
      rm.addPeer(b);
      const created = rm.createCodeRoom(a);
      assert.strictEqual(created.ok, true);
      const code = created.room.code;

      const joinMsgA = a.sent.find((m) => m.type === 'room-joined');
      assert(joinMsgA && typeof joinMsgA.expiresAt === 'number', 'createCodeRoom 须返回 expiresAt');
      assert(typeof joinMsgA.serverNow === 'number', 'createCodeRoom 须返回 serverNow');

      const joinedB = rm.joinCodeRoom(b, code);
      assert.strictEqual(joinedB.ok, true);
      const st2 = rm.getRoomStatus(code);
      assert.strictEqual(st2.exists, true);
      assert.strictEqual(st2.peerCount, 2);
      assert.strictEqual(st2.expiresAt, null, '双人在房时 expiresAt 应为 null');

      // B 离开，人数由 2 降至 1，必须恢复有效 expiresAt
      rm.leaveCodeRoom(b, 'user');
      const st1 = rm.getRoomStatus(code);
      assert.strictEqual(st1.exists, true);
      assert.strictEqual(st1.peerCount, 1);
      assert(typeof st1.expiresAt === 'number' && st1.expiresAt > st1.serverNow, '退回单人必须恢复有效 expiresAt');

      const lastMembersA = a.sent.filter((m) => m.type === 'room-members').pop();
      assert(lastMembersA && typeof lastMembersA.expiresAt === 'number' && typeof lastMembersA.serverNow === 'number',
        'room-members 广播必须附带 expiresAt 与 serverNow');

      // A 主动退出，最后一人 leaveCodeRoom 必须立刻删除空房（兼容 test-transfer-resilience-unit.js Case 7）
      rm.leaveCodeRoom(a, 'user');
      assert.strictEqual(rm.rooms.has('code:' + code), false, 'leaveCodeRoom 离开最后一人必须立刻删房');
      assert.strictEqual(rm.getRoomStatus(code).exists, false);

      // 不传 opts 的 removePeer 必须立刻删房并广播 peer-left
      const c = makeFakePeer('p-c', '10.0.0.3');
      const d = makeFakePeer('p-d', '10.0.0.3');
      rm.addPeer(c);
      rm.addPeer(d);
      const c2 = rm.createCodeRoom(c);
      rm.removePeer(c);
      assert.strictEqual(rm.rooms.has('code:' + c2.room.code), false);
      assert(d.sent.some((m) => m.type === 'peer-left' && m.peerId === 'p-c'), '无参 removePeer 必须立即广播 peer-left');
    } finally {
      rm.destroy();
    }
  });

  // 2. RoomManager 显式短宽限不改写 room.expiresAt，重连后保持 30s TTL
  await runCase('M2-02 RoomManager 显式空房宽限走 emptyRetentionUntil 且不破坏重连 TTL', async () => {
    const rm = new RoomManager(
      { roomTtlMs: 30000, maxRoomPeers: 8, lanRoomMaxPeers: 64, emptyCodeRoomTtlMs: 120000 },
      { send: (peer, msg) => peer.send(msg) }
    );
    try {
      const a = makeFakePeer('p-e1', '10.0.1.1');
      const b = makeFakePeer('p-e2', '10.0.1.2');
      rm.addPeer(a);
      rm.addPeer(b);
      const created = rm.createCodeRoom(a);
      const code = created.room.code;
      rm.joinCodeRoom(b, code);
      rm.leaveCodeRoom(b, 'user');

      // A 显式刷新断连（传 memberGraceMs: 0, emptyRoomTtlMs: 400）
      rm.removePeer(a, { memberGraceMs: 0, emptyRoomTtlMs: 400 });
      const roomObj = rm.rooms.get('code:' + code);
      assert(roomObj, '显式宽限期内空房应保留');
      assert(roomObj.emptyRetentionUntil > Date.now(), '应设置 emptyRetentionUntil');
      assert(roomObj.expiresAt > Date.now() + 20000, '显式空房短宽限不得把 room.expiresAt 压短到 400ms');

      // 宽限期内新连接重入，应恢复正常 30s 房态
      const a2 = makeFakePeer('p-e1-new', '10.0.1.1');
      rm.addPeer(a2);
      const rejoined = rm.joinCodeRoom(a2, code);
      assert.strictEqual(rejoined.ok, true);
      assert.strictEqual(roomObj.emptyRetentionUntil, 0);
      assert(roomObj.expiresAt > Date.now() + 20000);
    } finally {
      rm.destroy();
    }
  });

  // 3. HTTP /api/room-status + 限流隔离 + 显式断连短宽限实盘集成测试
  const testPort = 3129;
  const serverProc = await startTempServer(testPort);
  try {
    await runCase('M2-03 GET /api/room-status 存在/不存在/不扣 joinAttemptPerMin 限流', async () => {
      const ws1 = await connectWs(testPort);
      await ws1.waitMsg((m) => m.type === 'display-name');
      ws1.sendJson({ type: 'room-create' });
      const created = await ws1.waitMsg((m) => m.type === 'room-joined');
      assert(created.code && typeof created.serverNow === 'number' && typeof created.expiresAt === 'number');

      for (let i = 0; i < 15; i++) {
        const res = await httpGetJson(testPort, '/api/room-status?code=' + created.code);
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.json.exists, true);
        assert.strictEqual(res.json.code, created.code);
        assert.strictEqual(res.json.peerCount, 1);
        assert(typeof res.json.serverNow === 'number');
      }

      const miss = await httpGetJson(testPort, '/api/room-status?code=ZZZZZZ');
      assert.strictEqual(miss.status, 200);
      assert.strictEqual(miss.json.exists, false);

      const ws2 = await connectWs(testPort);
      await ws2.waitMsg((m) => m.type === 'display-name');
      ws2.sendJson({ type: 'room-join', code: created.code });
      const joined2 = await ws2.waitMsg((m) => m.type === 'room-joined' || m.type === 'room-error');
      assert.strictEqual(joined2.type, 'room-joined', '15 次 room-status 后入房不得触发 RATE_LIMITED');

      ws1.close();
      ws2.close();
    });

    await runCase('M2-04 显式断连空房短宽限（EMPTY_ROOM_EXPLICIT_GRACE_MS=600ms）内可查、超时销毁', async () => {
      const wsA = await connectWs(testPort);
      await wsA.waitMsg((m) => m.type === 'display-name');
      wsA.sendJson({ type: 'room-create' });
      const created = await wsA.waitMsg((m) => m.type === 'room-joined');
      const code = created.code;

      wsA.sendJson({ type: 'disconnect' });
      wsA.close(1000);
      await new Promise((r) => setTimeout(r, 120));

      const during = await httpGetJson(testPort, '/api/room-status?code=' + code);
      assert.strictEqual(during.json.exists, true, '显式刷新宽限期内房间应短暂保留');

      await new Promise((r) => setTimeout(r, 750));
      const after = await httpGetJson(testPort, '/api/room-status?code=' + code);
      assert.strictEqual(after.json.exists, false, '超过显式宽限期后房间应自动销毁');
    });
  } finally {
    serverProc.kill();
    await new Promise((r) => setTimeout(r, 200));
  }

  // 4. RoomRejoinScheduler 去重与 ROOM_NOT_FOUND 止损单元测试
  await runCase('M2-05 RoomRejoinScheduler 三源并发去重 + ROOM_NOT_FOUND 立即止损', async () => {
    let t = 10000;
    const cleared = [];
    const sent = [];
    const sched = new RoomRejoinScheduler({
      dedupMs: 2500,
      now: () => t,
      onClearStorage: (code, reason) => cleared.push({ code, reason }),
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ exists: false, code: 'ABC234', peerCount: 0, expiresAt: null, serverNow: t + 500 }),
      }),
    });

    const r1 = sched.scheduleJoin('ABC234', 'ws-open', (c) => sent.push(c));
    const r2 = sched.scheduleJoin('ABC234', 'room', (c) => sent.push(c));
    const r3 = sched.scheduleJoin('ABC234', 'lifecycle', (c) => sent.push(c));
    assert.strictEqual(r1.dispatched, true);
    assert.strictEqual(r2.dispatched, false);
    assert.strictEqual(r3.dispatched, false);
    assert.strictEqual(sent.length, 1);

    sched.onRoomError('ROOM_NOT_FOUND', 'ABC234');
    assert.strictEqual(cleared.length, 1);
    t += 5000;
    const r4 = sched.scheduleJoin('ABC234', 'ws-open', (c) => sent.push(c));
    assert.strictEqual(r4.dispatched, false);
    assert.strictEqual(r4.reason, 'disposed_code');

    const probe = await sched.probeRoomStatus('ABC234');
    assert.strictEqual(probe.exists, false);
    assert.strictEqual(sched.getClockOffsetMs(), 500);
  });

  // 5. MultiTransferTracker 多对端并发互不覆盖 + M3 字段预留
  await runCase('M2-06 MultiTransferTracker 多任务并发进度独立刷新且预留 M3 字段', async () => {
    const tracker = new MultiTransferTracker();
    const tA = tracker.upsertState({
      peerId: 'peer-A',
      transferId: 'tx-A1',
      state: 'sending',
      name: 'deck.pptx',
      size: 1000,
      batchId: 'batch-1',
      itemIndex: 0,
      batchTotal: 2,
    });
    const tB = tracker.upsertState({
      peerId: 'peer-B',
      transferId: 'tx-B1',
      state: 'receiving',
      name: 'video.mp4',
      size: 2000,
    });
    assert.strictEqual(tracker.getActiveCount(), 2);
    assert.strictEqual(tA.batchId, 'batch-1');
    assert(tA.resumeMeta && Object.prototype.hasOwnProperty.call(tA.resumeMeta, 'opfsTempName'), '须预留 M3 resumeMeta 字段');

    tracker.updateProgress({ peerId: 'peer-A', transferId: 'tx-A1', sent: 400, total: 1000, bps: 200 });
    tracker.updateProgress({ peerId: 'peer-B', transferId: 'tx-B1', sent: 1500, total: 2000, bps: 500, receiving: true });

    const tasks = tracker.listTasks();
    const mA = tasks.find((x) => x.transferId === 'tx-A1');
    const mB = tasks.find((x) => x.transferId === 'tx-B1');
    assert(Math.abs(mA.progress - 0.4) < 1e-6);
    assert(Math.abs(mB.progress - 0.75) < 1e-6);

    tracker.resetPeer('peer-A', '对方已离网', false);
    assert.strictEqual(tracker.getActiveCount(), 1);
    const mB2 = tracker.listTasks().find((x) => x.transferId === 'tx-B1');
    assert.strictEqual(mB2.state, 'active');
    assert(Math.abs(mB2.progress - 0.75) < 1e-6);
    assert.strictEqual(tB.transferId, 'tx-B1');
  });

  // 6. 静态与 PWA 契约验收
  await runCase('M2-07 静态与 PWA 契约（QR 32px 静区 / SW notificationclick / standalone / CSS 作用域）', async () => {
    const roomJs = fs.readFileSync(path.join(CLIENT_DIR, 'scripts', 'room.js'), 'utf8');
    assert(roomJs.includes('createDataURL(8, 32)'), 'room.js 必须修复为 qr.createDataURL(8, 32)');

    const swJs = fs.readFileSync(path.join(CLIENT_DIR, 'service-worker.js'), 'utf8');
    assert(swJs.includes("addEventListener('notificationclick'") || swJs.includes('addEventListener("notificationclick"'),
      'service-worker.js 必须监听 notificationclick');
    assert(swJs.includes('includeUncontrolled: true'), 'notificationclick 必须含 includeUncontrolled: true');
    for (const rel of ['styles/ux-v2-airdrop.css', 'scripts/room-rejoin-scheduler.js', 'scripts/v2-ui-adapter.js']) {
      assert(swJs.includes(rel), 'urlsToCache 缺少新增资源: ' + rel);
      assert(fs.existsSync(path.join(CLIENT_DIR, rel)), '预缓存资源磁盘不存在: ' + rel);
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(CLIENT_DIR, 'manifest.json'), 'utf8'));
    assert.strictEqual(manifest.display, 'standalone', 'manifest.json display 必须为 standalone');

    const indexHtml = fs.readFileSync(path.join(CLIENT_DIR, 'index.html'), 'utf8');
    assert(indexHtml.includes('name="apple-mobile-web-app-capable" content="yes"'),
      'index.html 必须开启 apple-mobile-web-app-capable=yes');

    const uiJs = fs.readFileSync(path.join(CLIENT_DIR, 'scripts', 'ui.js'), 'utf8');
    assert(!uiJs.includes('<select class="path-mode"'), 'PeerUI 首屏不得再渲染裸露的 <select class="path-mode">');

    const v2Css = fs.readFileSync(path.join(CLIENT_DIR, 'styles', 'ux-v2-airdrop.css'), 'utf8');
    assert(v2Css.includes('body > header.row-reverse'), 'CSS 顶栏必须限定为 body > header.row-reverse 防误伤 #about');
  });

  console.log(JSON.stringify({ suite: 'test-m2-resilience-unit', passed, failed }));
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
