/*
 * 随手传（Suishouchuan）服务端配置模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，集中加载环境变量与运行参数
 */

const fs = require('fs');
const path = require('path');

/**
 * 极简 KEY=VALUE 环境文件解析，供 /etc/suishouchuan/env 使用。
 * 已存在的进程环境变量优先级更高，便于测试时覆盖。
 */
function loadEnvFile(file) {
    if (!file || !fs.existsSync(file)) return;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
        const text = line.trim();
        if (!text || text.startsWith('#')) continue;
        const idx = text.indexOf('=');
        if (idx <= 0) continue;
        const key = text.slice(0, idx).trim();
        const value = text.slice(idx + 1).trim();
        if (!(key in process.env)) process.env[key] = value;
    }
}

loadEnvFile(process.env.ENV_FILE || '/etc/suishouchuan/env');

function intEnv(name, fallback) {
    const value = parseInt(process.env[name] || '', 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegIntEnv(name, fallback) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
}

module.exports = {
    port: intEnv('PORT', 3000),
    domain: process.env.DOMAIN || 'localhost',
    publicIp: process.env.PUBLIC_IP || '',
    hmacSecret: process.env.HMAC_SECRET || 'dev-hmac-secret-change-me',
    turnSecret: process.env.TURN_SECRET || 'dev-turn-secret-change-me',
    metricsToken: process.env.METRICS_TOKEN || 'dev-metrics-token',
    version: process.env.APP_VERSION || 'v2.1.0',

    // TURN 传输层策略（Phase 2B）：默认 tls-first（保留 STUN 直连，中继优先 turns:5349），
    // 可经 TURN_TRANSPORT_POLICY=all|tls-first|tcp-only|udp-only 热切换
    turnTransportPolicy: (process.env.TURN_TRANSPORT_POLICY || 'tls-first').trim().toLowerCase(),

    // 房间与连接参数（对应需求文档 FR-09 至 FR-11、BR-05）
    roomTtlMs: intEnv('ROOM_TTL_MS', 30 * 60 * 1000),
    maxRoomPeers: intEnv('MAX_ROOM_PEERS', 100),
    lanRoomMaxPeers: intEnv('LAN_ROOM_MAX_PEERS', 120),

    // 心跳：每 25 秒双层 ping（协议层 + 应用层 JSON），连续 3 周期无响应（75-100 秒）才判定离线，
    // 覆盖移动端选大文件切后台与 4G 弱网抖动；测试可用 HEARTBEAT_MS / HEARTBEAT_MAX_MISS 覆盖
    heartbeatMs: intEnv('HEARTBEAT_MS', 25000),
    heartbeatMaxMiss: intEnv('HEARTBEAT_MAX_MISS', 3),
    heartbeatTimeoutMs: intEnv('HEARTBEAT_TIMEOUT_MS', 90000),

    // 意外断链宽限（Phase 1B）：口令房成员 15 秒宽限、空口令房保留 120 秒
    peerDisconnectGraceMs: intEnv('PEER_DISCONNECT_GRACE_MS', 15000),
    emptyCodeRoomTtlMs: intEnv('EMPTY_CODE_ROOM_TTL_MS', 120000),
    emptyRoomExplicitGraceMs: Number(process.env.EMPTY_ROOM_EXPLICIT_GRACE_MS || 20000),
    roomStatusRatePerMin: Number(process.env.ROOM_STATUS_RATE_PER_MIN || 180),

    // 限流参数（对应 BR-05，可用环境变量调整）
    maxConcurrentPerIp: intEnv('MAX_CONCURRENT_PER_IP', 150),
    roomCreatePerMin: intEnv('ROOM_CREATE_PER_MIN', 5),
    msgRatePerSec: intEnv('MSG_RATE_PER_SEC', 30),
    joinAttemptPerMin: intEnv('JOIN_ATTEMPT_PER_MIN', 10),
    joinCooldownMs: intEnv('JOIN_COOLDOWN_MS', 5 * 60 * 1000),
    joinSuccessRatePerMin: intEnv('JOIN_SUCCESS_RATE_PER_MIN', 150),
    roomBroadcastDebounceMs: nonNegIntEnv('ROOM_BROADCAST_DEBOUNCE_MS', 150),

    // 运行看板统计落盘
    statsFile: process.env.STATS_FILE || '/var/lib/suishouchuan/stats.json',
    statsIntervalMs: intEnv('STATS_INTERVAL_MS', 5 * 60 * 1000),

    // 本地开发时由 Node 直接托管静态文件；生产由 Nginx 托管
    staticRoot: process.env.STATIC_ROOT || '',
    logToStdout: process.env.LOG_TO_STDOUT !== '0',
};
