/*
 * 随手传（Suishouchuan）设备身份鉴权模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增模块，用 HMAC-SHA256 签发设备标识 Cookie，修复基线缺陷 D-03、D-04
 */

const crypto = require('crypto');

/**
 * 计算设备标识的签名。
 * 设备标识是 36 位 UUID，签名截断为 32 位十六进制（128 比特），
 * 足以抵抗伪造，又不会让 Cookie 过长。
 */
function signPeerId(uuid, secret) {
    return crypto.createHmac('sha256', secret).update(uuid).digest('hex').slice(0, 32);
}

/**
 * 签发新的设备标识与 Cookie 值。
 */
function issueSignedPeerId(secret) {
    const uuid = crypto.randomUUID();
    const sig = signPeerId(uuid, secret);
    return { uuid, cookieValue: uuid + '.' + sig };
}

/**
 * 校验请求头中的 peerid Cookie。
 * 校验通过返回设备标识，否则返回 null。
 * 使用 timingSafeEqual 做定长时间比较，避免逐字节比较泄露签名信息。
 */
function verifyPeerCookie(cookieHeader, secret) {
    if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
    const match = cookieHeader.match(/(?:^|;\s*)peerid=([0-9a-f-]{36})\.([0-9a-f]{32})(?:;|$)/i);
    if (!match) return null;
    const uuid = match[1];
    const provided = Buffer.from(match[2], 'hex');
    const expected = Buffer.from(signPeerId(uuid, secret), 'hex');
    if (provided.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(provided, expected)) return null;
    return uuid;
}

/**
 * 生成带签名的新 Cookie 响应头。
 */
function buildPeerCookieHeader(cookieValue, maxAgeSec) {
    return 'peerid=' + cookieValue
        + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + (maxAgeSec || 86400);
}

/**
 * 解析来源地址。
 * 生产环境由 Nginx 反向代理，只有直连来源是回环地址时才信任 X-Real-IP，
 * 外部请求自带 X-Forwarded-For 一律忽略（修复 D-02 的伪造来源问题）。
 */
function extractClientIp(req) {
    const remote = (req.socket && req.socket.remoteAddress) || '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (isLoopback && typeof req.headers['x-real-ip'] === 'string') {
        const ip = req.headers['x-real-ip'].trim();
        if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) return ip;
    }
    return remote.replace(/^::ffff:/, '') || '0.0.0.0';
}

/**
 * 日志脱敏：IPv4 掩掉最后一段，IPv6 只保留前四组。
 */
function maskIp(ip) {
    if (!ip) return '-';
    if (ip.includes(':')) return ip.split(':').slice(0, 4).join(':') + '::x';
    return ip.replace(/\.\d+$/, '.x');
}

module.exports = {
    signPeerId,
    issueSignedPeerId,
    verifyPeerCookie,
    buildPeerCookieHeader,
    extractClientIp,
    maskIp,
};
