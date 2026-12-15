/*
 * 随手传（Suishouchuan）TURN 临时凭据模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，按 coturn REST API 规范签发 1 小时临时凭据（FR-12 至 FR-15）
 */

const crypto = require('crypto');

/**
 * 生成客户端 ICE 配置。
 * 用户名格式为「过期时间戳:设备标识」，密码是 HMAC-SHA1(用户名) 的 Base64，
 * 与 coturn 的 use-auth-secret / static-auth-secret 机制对应。
 * 授权默认 1 小时有效，客户端在 48 分钟时续期。
 */
function buildIceConfig(peerId, config, ttlSec) {
    const ttl = ttlSec || 3600;
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = expiry + ':' + peerId;
    const credential = crypto
        .createHmac('sha1', config.turnSecret)
        .update(username)
        .digest('base64');

    const host = config.domain;
    return {
        ttl,
        expiresAt: expiry * 1000,
        iceServers: [
            { urls: 'stun:' + host + ':3478' },
            { urls: 'turn:' + host + ':3478?transport=udp', username, credential },
            { urls: 'turns:' + host + ':5349?transport=tcp', username, credential },
        ],
    };
}

module.exports = { buildIceConfig };
