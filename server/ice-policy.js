/*
 * 随手传（Suishouchuan）TURN 传输层筛选策略模块
 * 用途：在保留 STUN 直连候选的前提下，控制 /api/ice-config 下发的 TURN 传输协议顺序与过滤，
 *       默认 tls-first（优先 turns:5349?transport=tcp），规避公网 UDP 3478 高丢包与中继端口翻倍占用。
 */

'use strict';

const VALID_POLICIES = new Set(['tls-first', 'tcp-only', 'udp-only', 'all']);

function normalizeTurnPolicy(raw, fallback) {
    const fb = VALID_POLICIES.has(fallback) ? fallback : 'tls-first';
    if (typeof raw !== 'string') return fb;
    const norm = raw.trim().toLowerCase();
    return VALID_POLICIES.has(norm) ? norm : fb;
}

function classifyIceUrl(url) {
    const lower = String(url || '').trim().toLowerCase();
    if (lower.startsWith('stun:') || lower.startsWith('stuns:')) return 'stun';
    if (lower.startsWith('turns:')) return 'turn-tls';
    if (lower.startsWith('turn:')) {
        return /[?&]transport=tcp(?:&|$)/.test(lower) ? 'turn-tcp' : 'turn-udp';
    }
    return 'other';
}

function expandIceServers(servers) {
    const flat = [];
    for (const entry of (Array.isArray(servers) ? servers : [])) {
        if (!entry || typeof entry !== 'object') continue;
        const urls = Array.isArray(entry.urls) ? entry.urls : (entry.urls ? [entry.urls] : []);
        for (const rawUrl of urls) {
            const url = String(rawUrl || '').trim();
            if (!url) continue;
            const cloned = Object.assign({}, entry, { urls: url });
            flat.push({ kind: classifyIceUrl(url), entry: cloned });
        }
    }
    return flat;
}

function applyIceTransportPolicy(payload, opts) {
    const cfg = opts || {};
    const policy = normalizeTurnPolicy(cfg.policy, cfg.defaultPolicy || 'tls-first');
    const base = (payload && typeof payload === 'object') ? payload : {};
    const flat = expandIceServers(base.iceServers);

    const stuns = [];
    const turnTls = [];
    const turnTcp = [];
    const turnUdp = [];
    const others = [];

    for (const item of flat) {
        if (item.kind === 'stun') stuns.push(item.entry);
        else if (item.kind === 'turn-tls') turnTls.push(item.entry);
        else if (item.kind === 'turn-tcp') turnTcp.push(item.entry);
        else if (item.kind === 'turn-udp') turnUdp.push(item.entry);
        else others.push(item.entry);
    }

    let chosenTurns = [];
    if (policy === 'all') {
        chosenTurns = turnTls.concat(turnTcp, turnUdp);
    } else if (policy === 'udp-only') {
        chosenTurns = turnUdp.length ? turnUdp : turnTls.concat(turnTcp);
    } else if (policy === 'tcp-only') {
        const tcpGroup = turnTcp.concat(turnTls);
        chosenTurns = tcpGroup.length ? tcpGroup : turnUdp;
    } else {
        // tls-first：优先 turns:5349；若未配置 turns 则退化到 turn:tcp，仍无则保留 turn:udp 防空集
        if (turnTls.length) chosenTurns = turnTls;
        else if (turnTcp.length) chosenTurns = turnTcp;
        else chosenTurns = turnUdp;
    }

    return Object.assign({}, base, {
        iceServers: stuns.concat(chosenTurns, others),
        turnPolicy: policy,
    });
}

module.exports = {
    VALID_POLICIES,
    normalizeTurnPolicy,
    classifyIceUrl,
    applyIceTransportPolicy,
};
