/*
 * 随手传（Suishouchuan）纯 Node.js RFC 5766/8656 TURN 单分配探针
 * Modified by 网工2402第五组 on 2026-11-30（GPL-3.0）
 * 用途：替代 turnutils_uclient，一次测试只建 1 个 LIFETIME=30 的分配，
 *       验证 CreatePermission(127.0.0.1) 返回 403 后立即 Refresh(0) 释放，
 *       再用过期凭据验证 401，全程不残留僵尸分配。
 */
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');

/**
 * 自动选择物理网卡 IPv4：
 * 仅当系统存在 Clash 虚拟段（198.18./198.19.）时才做定向绑定，否则返回 0.0.0.0
 * 交由系统默认路由；筛选时排除常见虚拟网卡接口名。
 */
function pickPhysicalIpv4() {
    const ifaces = os.networkInterfaces();
    let hasClash = false;
    const candidates = [];
    const virtualName = /VMware|VirtualBox|vEthernet|Hyper-V|WSL|Docker|Clash|Meta|Loopback|veth|Tailscale|ZeroTier|OpenVPN|WireGuard|VPN|\btun\d|\bwg\d|\bTAP\b/i;
    for (const name of Object.keys(ifaces)) {
        for (const info of ifaces[name] || []) {
            const family = typeof info.family === 'string' ? info.family : String(info.family);
            if (family !== 'IPv4' && family !== '4') continue;
            if (info.internal) continue;
            const addr = info.address;
            if (addr.startsWith('198.18.') || addr.startsWith('198.19.')) hasClash = true;
            if (virtualName.test(name)) continue;
            if (addr.startsWith('169.254.') || addr.startsWith('198.18.') || addr.startsWith('198.19.')) continue;
            candidates.push(addr);
        }
    }
    if (!hasClash) return '0.0.0.0';
    return candidates[0] || '0.0.0.0';
}

const MAGIC = 0x2112a442;
const ATTR = {
    USERNAME: 0x0006,
    MESSAGE_INTEGRITY: 0x0008,
    ERROR_CODE: 0x0009,
    LIFETIME: 0x000d,
    XOR_PEER_ADDRESS: 0x0012,
    REALM: 0x0014,
    NONCE: 0x0015,
    REQUESTED_TRANSPORT: 0x0019,
};
const TYPE = {
    ALLOCATE_REQ: 0x0003,
    ALLOCATE_OK: 0x0103,
    ALLOCATE_ERR: 0x0113,
    REFRESH_REQ: 0x0004,
    REFRESH_OK: 0x0104,
    REFRESH_ERR: 0x0114,
    CREATE_PERMISSION_REQ: 0x0008,
    CREATE_PERMISSION_OK: 0x0108,
    CREATE_PERMISSION_ERR: 0x0118,
};

function packAttr(type, value) {
    const pad = (4 - (value.length % 4)) % 4;
    const out = Buffer.alloc(4 + value.length + pad);
    out.writeUInt16BE(type, 0);
    out.writeUInt16BE(value.length, 2);
    value.copy(out, 4);
    return out;
}

function buildMessage(type, attrs, auth) {
    const txn = crypto.randomBytes(12);
    const body = Buffer.concat(attrs);
    const hdr = Buffer.alloc(20);
    hdr.writeUInt16BE(type, 0);
    hdr.writeUInt16BE(body.length + (auth ? 24 : 0), 2);
    hdr.writeUInt32BE(MAGIC >>> 0, 4);
    txn.copy(hdr, 8);
    let msg = Buffer.concat([hdr, body]);
    if (auth) {
        const key = crypto.createHash('md5')
            .update(auth.username + ':' + auth.realm + ':' + auth.password)
            .digest();
        const hmac = crypto.createHmac('sha1', key).update(msg).digest();
        msg = Buffer.concat([msg, packAttr(ATTR.MESSAGE_INTEGRITY, hmac)]);
    }
    return { msg, txn };
}

function parseMessage(buf) {
    const res = { type: buf.readUInt16BE(0), errorCode: null, realm: null, nonce: null };
    const len = buf.readUInt16BE(2);
    for (let off = 20; off + 4 <= 20 + len; ) {
        const t = buf.readUInt16BE(off);
        const l = buf.readUInt16BE(off + 2);
        const v = buf.subarray(off + 4, off + 4 + l);
        if (t === ATTR.ERROR_CODE && l >= 4) res.errorCode = (v[2] & 0x07) * 100 + v[3];
        if (t === ATTR.REALM) res.realm = v.toString('utf8');
        if (t === ATTR.NONCE) res.nonce = v.toString('utf8');
        off += 4 + l + ((4 - (l % 4)) % 4);
    }
    return res;
}

function xorPeerAddress(ip, port) {
    const b = Buffer.alloc(8);
    b[1] = 0x01;
    b.writeUInt16BE((port ^ 0x2112) & 0xffff, 2);
    const ipInt = ip.split('.').reduce((a, o) => ((a << 8) | Number(o)) >>> 0, 0);
    b.writeUInt32BE((ipInt ^ MAGIC) >>> 0, 4);
    return b;
}

function udpExchange(socket, host, port, msg, timeoutMs) {    return new Promise((resolve) => {
        const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs || 2000);
        const onMessage = (data) => {
            if (data.length < 20) return;
            if (data.readUInt32BE(4) !== (MAGIC >>> 0)) return;
            if (!data.subarray(8, 20).equals(msg.subarray(8, 20))) return;
            cleanup();
            resolve(parseMessage(data));
        };
        function cleanup() {
            clearTimeout(timer);
            socket.removeListener('message', onMessage);
        }
        socket.on('message', onMessage);
        socket.send(msg, port, host);
    });
}

function authAttrs(username, realm, nonce) {
    return [
        packAttr(ATTR.USERNAME, Buffer.from(username, 'utf8')),
        packAttr(ATTR.REALM, Buffer.from(realm, 'utf8')),
        packAttr(ATTR.NONCE, Buffer.from(nonce, 'utf8')),
    ];
}

function transportUdp() {
    const b = Buffer.alloc(4);
    b[0] = 17;
    return packAttr(ATTR.REQUESTED_TRANSPORT, b);
}

function lifetime(sec) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(sec, 0);
    return packAttr(ATTR.LIFETIME, b);
}

function credential(secret, username) {
    return crypto.createHmac('sha1', secret).update(username).digest('base64');
}

async function challenge(socket, host, port) {
    const { msg, txn } = buildMessage(TYPE.ALLOCATE_REQ, [transportUdp()], null);
    const res = await udpExchange(socket, host, port, msg, 2000);
    return { res, txn };
}

function makeSocket(bindAddr) {
    return new Promise((resolve) => {
        if (!bindAddr) return resolve(dgram.createSocket('udp4'));
        const s = dgram.createSocket('udp4');
        const fallback = () => {
            console.warn('绑定 ' + bindAddr + ' 失败，降级 0.0.0.0');
            try { s.close(); } catch (e) {}
            resolve(dgram.createSocket('udp4'));
        };
        s.once('error', fallback);
        s.bind(0, bindAddr, () => {
            s.removeListener('error', fallback);
            resolve(s);
        });
    });
}

/**
 * 执行一次完整的 TURN 安全探针。
 * 返回 { positive, internal_denied, expired_rejected, released_cleanly, errors }
 */
async function runProbe(host, secret, options) {
    const port = (options && options.port) || 3478;
    const bindAddr = (options && options.bind) || process.env.TURN_BIND || process.env.STUN_BIND || pickPhysicalIpv4();
    const result = { positive: false, internal_denied: false, expired_rejected: false, released_cleanly: false, errors: [] };
    const socket = await makeSocket(bindAddr);
    try {
        const first = await challenge(socket, host, port);
        if (!first.res || !first.res.realm || !first.res.nonce) {
            result.errors.push('未取得 401 挑战（realm/nonce）');
            return result;
        }
        const realm = first.res.realm;
        const nonce = first.res.nonce;
        const username = Math.floor(Date.now() / 1000) + 3600 + ':probe';
        const password = credential(secret, username);
        const auth = { username, realm, password };

        // 1) 正对照：单分配，LIFETIME=30
        let { msg } = buildMessage(TYPE.ALLOCATE_REQ, [
            transportUdp(), lifetime(30), ...authAttrs(username, realm, nonce),
        ], auth);
        let res = await udpExchange(socket, host, port, msg, 2000);
        result.positive = !!(res && res.type === TYPE.ALLOCATE_OK);

        if (result.positive) {
            // 2) CreatePermission 到 127.0.0.1，应为 403
            ({ msg } = buildMessage(TYPE.CREATE_PERMISSION_REQ, [
                packAttr(ATTR.XOR_PEER_ADDRESS, xorPeerAddress('127.0.0.1', 80)),
                ...authAttrs(username, realm, nonce),
            ], auth));
            res = await udpExchange(socket, host, port, msg, 2000);
            result.internal_denied = !!(res && res.errorCode === 403);

            // 3) Refresh(LIFETIME=0) 立即释放
            ({ msg } = buildMessage(TYPE.REFRESH_REQ, [
                lifetime(0), ...authAttrs(username, realm, nonce),
            ], auth));
            res = await udpExchange(socket, host, port, msg, 2000);
            result.released_cleanly = !!(res && (res.type === TYPE.REFRESH_OK || res.type === TYPE.REFRESH_ERR));
        }
    } catch (e) {
        result.errors.push(String(e.message || e));
    } finally {
        try { socket.close(); } catch (e) {}
        result.positive = result.positive === true;
        result.internal_denied = result.internal_denied === true;
        result.released_cleanly = result.released_cleanly === true;
    }

    // 4) 过期凭据：新 socket，过期时间戳应返回 401
    const socket2 = await makeSocket(bindAddr);
    try {
        const first = await challenge(socket2, host, port);
        if (first.res && first.res.realm && first.res.nonce) {
            const expiredUser = Math.floor(Date.now() / 1000) - 60 + ':probe';
            const expiredPass = credential(secret, expiredUser);
            const expiredAuth = { username: expiredUser, realm: first.res.realm, password: expiredPass };
            const { msg } = buildMessage(TYPE.ALLOCATE_REQ, [
                transportUdp(), lifetime(30),
                ...authAttrs(expiredUser, first.res.realm, first.res.nonce),
            ], expiredAuth);
            const res = await udpExchange(socket2, host, port, msg, 2000);
            result.expired_rejected = !!(res && res.errorCode === 401);
        }
    } catch (e) {
        result.errors.push(String(e.message || e));
    } finally {
        try { socket2.close(); } catch (e) {}
    }

    result.expired_rejected = result.expired_rejected === true;
    return result;
}

module.exports = { runProbe, credential, pickPhysicalIpv4 };
