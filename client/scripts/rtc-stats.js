/*
 * 随手传（Suishouchuan）连接路径与速率模块
 * Modified by 网工2402第五组 on 2026-12-02
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 接入自建 ICE 配置与续期；BR-06 路径判定与连接透视元数据/中文原理解析；实时速率统计与 WakeLock
 */

/**
 * ICE 配置管理：
 * 页面启动时先向 /api/ice-config 拉取自建 STUN/TURN 与 1 小时临时凭据，
 * 在有效期 80% 时自动续期；已有连接不受续期影响，新连接使用最新凭据。
 */
const __rtcGlobal = (typeof window !== 'undefined') ? window : globalThis;
const __lastPathDetails = new WeakMap();

class IceConfigManager {
    constructor() {
        this.servers = [];
        this.expiresAt = 0;
        this.ttl = 3600;
        this._timer = null;
    }

    async fetch() {
        const response = await fetch('/api/ice-config', { credentials: 'same-origin', cache: 'no-store' });
        if (!response.ok) throw new Error('ICE 配置获取失败：' + response.status);
        const data = await response.json();
        this.servers = data.iceServers || [];
        this.ttl = data.ttl || 3600;
        this.expiresAt = data.expiresAt || (Date.now() + this.ttl * 1000);
        this.apply();
        this._scheduleRenew();
        return data;
    }

    apply() {
        if (typeof RTCPeer !== 'undefined' && RTCPeer.config) {
            // 调试开关：?turnTransport=tcp 只使用 TCP/TLS 中继，供网络受限环境验收使用
            const transport = new URLSearchParams(location.search).get('turnTransport');
            if (transport === 'tcp') {
                RTCPeer.config.iceServers = this.servers.filter(s =>
                    s.urls.startsWith('turns:') ||
                    (s.urls.startsWith('turn:') && s.urls.indexOf('transport=tcp') > -1));
            } else {
                RTCPeer.config.iceServers = this.servers;
            }
        }
    }

    _scheduleRenew() {
        clearTimeout(this._timer);
        const delay = Math.max(60 * 1000, this.ttl * 0.8 * 1000);
        this._timer = setTimeout(async () => {
            try {
                await this.fetch();
            } catch (e) {
                console.warn('ICE 配置续期失败，60 秒后重试', e);
                this._timer = setTimeout(() => this._scheduleRenew(), 60 * 1000);
            }
        }, delay);
    }
}

__rtcGlobal.IceConfigManager = new IceConfigManager();

/**
 * 判断地址是否属于私有网段或浏览器 mDNS 主机名。
 * Chrome 与 Safari 会把局域网候选地址改写成 xxxx.local，必须单独识别。
 */
function isPrivateOrLocalAddress(addr) {
    if (!addr) return false;
    if (addr.endsWith('.local')) return true;
    if (/^(10\.|192\.168\.|169\.254\.|127\.)/.test(addr)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) return true;
    if (/^(fc|fd|fe80)/i.test(addr)) return true;
    return false;
}

/**
 * 运营商 CGNAT 网段 100.64.0.0/10：手机 4G/5G 常见，绝不能当作局域网。
 */
function isCgnatIpv4(ip) {
    return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip || '');
}

/**
 * 真实局域网/私网 IPv4：排除 CGNAT，仅保留 RFC1918 与回环。
 */
function isLanPrivateIpv4(ip) {
    if (!ip || isCgnatIpv4(ip)) return false;
    return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(ip);
}

function sameSlash24(a, b) {
    const pa = String(a || '').split('.');
    const pb = String(b || '').split('.');
    return pa.length === 4 && pb.length === 4 &&
        pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2];
}

/**
 * BR-06 终版路径判定：
 * - relay：任一端 relay → 服务器中转；
 * - lan：双方 host 且（双方 .local 或私网同 /24 且非 CGNAT 且 rtt ≤ 25ms）；
 * - wan：其余（含 srflx/prflx、CGNAT、公网 IP、高延迟 10.x）。
 */
function classifyPath(local, remote, rttMs) {
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') {
        return { mode: 'relay', label: '服务器中转' };
    }
    const la = local.address || local.ip || '';
    const ra = remote.address || remote.ip || '';
    const bothHost = local.candidateType === 'host' && remote.candidateType === 'host';
    const bothMdns = la.endsWith('.local') && ra.endsWith('.local');
    const sameLanV4 = isLanPrivateIpv4(la) && isLanPrivateIpv4(ra) &&
        sameSlash24(la, ra) && (rttMs === null || rttMs <= 25);
    if (bothHost && (bothMdns || sameLanV4)) {
        return { mode: 'lan', label: '局域网直连' };
    }
    return { mode: 'wan', label: '公网直连' };
}

/**
 * 根据 RTCPeerConnection 的实际选中候选对判定连接路径（BR-06）。
 * 返回 { mode, label, protocol, rttMs } 或 null（向后兼容既有契约）；
 * 同时在 WeakMap 中缓存脱敏后的候选对透视明细供连接透视卡读取。
 */
async function detectConnectionPath(pc) {
    if (!pc || pc.connectionState === 'closed') return null;
    let stats;
    try {
        stats = await pc.getStats();
    } catch (e) {
        return null;
    }
    let selectedPair = null;
    for (const report of stats.values()) {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
            selectedPair = stats.get(report.selectedCandidatePairId);
            if (selectedPair) break;
        }
    }
    if (!selectedPair) {
        for (const report of stats.values()) {
            if (report.type === 'candidate-pair' &&
                (report.selected || (report.nominated && report.state === 'succeeded'))) {
                selectedPair = report;
                break;
            }
        }
    }
    if (!selectedPair) return null;

    const local = stats.get(selectedPair.localCandidateId);
    const remote = stats.get(selectedPair.remoteCandidateId);
    if (!local || !remote) return null;

    const rttMs = selectedPair.currentRoundTripTime != null
        ? Math.round(selectedPair.currentRoundTripTime * 1000)
        : null;
    const cls = classifyPath(local, remote, rttMs);
    const la = local.address || local.ip || '';
    const ra = remote.address || remote.ip || '';
    const protocol = String(local.relayProtocol || local.protocol || 'udp').toUpperCase();

    if (typeof window !== 'undefined' && window.DebugHUD) {
        window.DebugHUD.log('path', [
            cls.mode,
            'L=' + local.candidateType + '/' + (la || '?'),
            'R=' + remote.candidateType + '/' + (ra || '?'),
            'rtt=' + (rttMs == null ? '?' : rttMs + 'ms'),
        ].join(' '));
    }

    // 仅缓存脱敏元数据（不含原始 IP），避免投屏演示暴露地址
    if (pc && typeof pc === 'object') {
        __lastPathDetails.set(pc, {
            mode: cls.mode,
            label: cls.label,
            protocol,
            rttMs,
            localType: String(local.candidateType || ''),
            remoteType: String(remote.candidateType || ''),
            localProtocol: String(local.protocol || 'udp').toUpperCase(),
            relayProtocol: local.relayProtocol ? String(local.relayProtocol).toUpperCase() : '',
            networkType: String(local.networkType || ''),
            isLocalMdns: la.endsWith('.local'),
            isRemoteMdns: ra.endsWith('.local'),
            isCgnat: isCgnatIpv4(la) || isCgnatIpv4(ra),
            bytesSent: typeof selectedPair.bytesSent === 'number' ? selectedPair.bytesSent : null,
            bytesReceived: typeof selectedPair.bytesReceived === 'number' ? selectedPair.bytesReceived : null,
            availableOutgoingBitrate: typeof selectedPair.availableOutgoingBitrate === 'number'
                ? Math.round(selectedPair.availableOutgoingBitrate)
                : null,
            updatedAt: Date.now(),
        });
    }

    return {
        mode: cls.mode,
        label: cls.label,
        protocol,
        rttMs,
    };
}

/**
 * 读取指定 RTCPeerConnection 最近一次探测缓存的连接透视明细（无原始 IP）。
 */
function getLastConnectionDetails(pc) {
    if (!pc || typeof pc !== 'object' || pc.connectionState === 'closed') return null;
    return __lastPathDetails.get(pc) || null;
}

/**
 * 主动刷新并获取指定 RTCPeerConnection 的完整脱敏连接透视明细。
 */
async function detectConnectionDetails(pc) {
    const base = await detectConnectionPath(pc);
    if (!base) return null;
    return getLastConnectionDetails(pc) || Object.assign({}, base, {
        localType: '',
        remoteType: '',
        localProtocol: base.protocol || '',
        relayProtocol: '',
        networkType: '',
        isLocalMdns: false,
        isRemoteMdns: false,
        isCgnat: false,
        bytesSent: null,
        bytesReceived: null,
        availableOutgoingBitrate: null,
        updatedAt: Date.now(),
    });
}

function describeCandidateType(candidateType) {
    switch (String(candidateType || '').toLowerCase()) {
        case 'host':
            return '本机直连地址 (host)';
        case 'srflx':
            return 'NAT 公网映射 (srflx)';
        case 'prflx':
            return '对端反射地址 (prflx)';
        case 'relay':
            return 'TURN 中继地址 (relay)';
        default:
            return '待协商';
    }
}

function classifyRttQuality(rttMs) {
    if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) {
        return { level: 'unknown', label: '测量中' };
    }
    if (rttMs <= 25) return { level: 'excellent', label: '极佳' };
    if (rttMs <= 80) return { level: 'good', label: '良好' };
    if (rttMs <= 200) return { level: 'fair', label: '一般' };
    return { level: 'poor', label: '偏高' };
}

/**
 * 将路径探测结果转为面向用户与答辩展示的中文原理说明（纯函数）。
 */
function describeConnectionPath(info) {
    const mode = (info && info.mode) || 'unknown';
    const rttMs = (info && typeof info.rttMs === 'number' && Number.isFinite(info.rttMs))
        ? Math.round(info.rttMs)
        : null;
    const rttQuality = classifyRttQuality(rttMs);
    const protocol = (info && info.protocol) ? String(info.protocol).toUpperCase() : '';
    const localProtocol = (info && info.localProtocol) ? String(info.localProtocol).toUpperCase() : '';
    const relayProtocol = (info && info.relayProtocol) ? String(info.relayProtocol).toUpperCase() : '';
    const localType = (info && info.localType) ? String(info.localType).toLowerCase() : '';
    const remoteType = (info && info.remoteType) ? String(info.remoteType).toLowerCase() : '';

    let title = '等待建立数据通道';
    let summary = '发送文件或文字时会自动建立 WebRTC 点对点通道，并在此实时显示路径与延迟。';
    let serverBypass = null;

    if (mode === 'lan') {
        title = '局域网直连';
        summary = info && info.isLocalMdns && info.isRemoteMdns
            ? '双方处于同一局域网（mDNS 隐私保护直连），文件与文字直接点对点互通，不经过服务器。'
            : '双方处于同一局域网网段且延迟极低，文件与文字直接点对点互通，不经过服务器。';
        serverBypass = true;
    } else if (mode === 'wan') {
        title = '公网点对点直连';
        summary = info && info.isCgnat
            ? '检测到运营商级 NAT（CGNAT），双方已完成穿透并建立端对端直连，文件内容不经服务器转发。'
            : '双方通过 STUN 穿透 NAT 后建立端对端直连，文件内容不经中转服务器，传输全程 DTLS 加密。';
        serverBypass = true;
    } else if (mode === 'relay') {
        title = '服务器中转';
        summary = '当前跨网环境存在严格防火墙或对称型 NAT，已自动经自建 TURN 服务器中继；数据全程端对端加密，服务器不落盘。';
        serverBypass = false;
    }

    const candidatePairText = (localType || remoteType)
        ? (describeCandidateType(localType) + ' ↔ ' + describeCandidateType(remoteType))
        : '尚未选中候选对';
    const protocolText = protocol
        ? (relayProtocol && localProtocol && relayProtocol !== localProtocol
            ? (localProtocol + ' / 中继 ' + relayProtocol)
            : (relayProtocol ? (relayProtocol + ' 中继') : protocol))
        : '待协商';
    const rttText = rttMs !== null ? (rttMs + ' ms') : '测量中';

    return {
        mode,
        title,
        summary,
        serverBypass,
        candidatePairText,
        protocolText,
        rttMs,
        rttText,
        rttQuality,
    };
}

/**
 * 统计当前 ICE 服务器配置就绪状态（仅检查协议前缀，绝不读取或返回鉴权字段）。
 */
function getIceRelayStatus(servers) {
    const list = Array.isArray(servers)
        ? servers
        : ((__rtcGlobal.IceConfigManager && Array.isArray(__rtcGlobal.IceConfigManager.servers))
            ? __rtcGlobal.IceConfigManager.servers
            : []);
    let stunCount = 0;
    let turnCount = 0;
    let turnsCount = 0;
    let hasTcpTurn = false;
    for (const item of list) {
        if (!item || !item.urls) continue;
        const urls = Array.isArray(item.urls) ? item.urls : [item.urls];
        for (const raw of urls) {
            const u = String(raw || '').trim().toLowerCase();
            if (u.startsWith('stun:')) {
                stunCount += 1;
            } else if (u.startsWith('turns:')) {
                turnsCount += 1;
                hasTcpTurn = true;
            } else if (u.startsWith('turn:')) {
                turnCount += 1;
                if (u.indexOf('transport=tcp') > -1) hasTcpTurn = true;
            }
        }
    }
    return {
        stunCount,
        turnCount,
        turnsCount,
        hasTcpTurn,
        ready: (turnCount + turnsCount) > 0,
    };
}

/**
 * 滑动窗口速率统计。
 * 每秒采样一次，窗口 5 秒；发送端传入「已写入字节减缓冲量」的单调值，
 * 接收端传入累计收到字节。构造时可注入 nowFn 虚拟时钟供单元测试使用。
 */
class RateMeter {
    constructor(options) {
        const opts = options || {};
        this._sampleMs = opts.sampleMs || 1000;
        this._windowMs = opts.windowMs || 5000;
        this._nowFn = opts.nowFn || (() => Date.now());
        this._getBytes = null;
        this._samples = [];
        this._timer = null;
    }

    record(bytes) {
        const now = this._nowFn();
        const value = Math.max(0, Number(bytes) || 0);
        this._samples.push({ ts: now, bytes: value });
        const cutoff = now - this._windowMs;
        while (this._samples.length && this._samples[0].ts < cutoff) this._samples.shift();
        return this.bps;
    }

    /**
     * 采样一次，返回速率与预计剩余时间；速率低于 1 KB/s 或超过 24 小时时 etaSec 为 null。
     */
    sample(bytes, totalBytes) {
        const speedBps = this.record(bytes);
        let etaSec = null;
        if (speedBps >= 1024 && totalBytes > bytes) {
            const seconds = Math.round((totalBytes - bytes) / speedBps);
            if (seconds <= 86400) etaSec = seconds;
        }
        return { speedBps, etaSec };
    }

    start(getBytes) {
        this.stop();
        this._getBytes = getBytes;
        this._samples = [];
        this.record(this._getBytes());
        this._timer = setInterval(() => this.record(this._getBytes()), this._sampleMs);
    }

    get bps() {
        if (this._samples.length < 2) return 0;
        const first = this._samples[0];
        const last = this._samples[this._samples.length - 1];
        const seconds = (last.ts - first.ts) / 1000;
        // 窗口不足 1.5 秒时不报速率，界面显示「计算中…」，避免首秒突发虚高
        if (seconds < 1.5) return 0;
        return Math.max(0, (last.bytes - first.bytes) / seconds);
    }

    stop() {
        clearInterval(this._timer);
        this._timer = null;
        this._getBytes = null;
    }
}

/**
 * 传输期间保持屏幕常亮（Screen Wake Lock API），防止真机息屏断传；不支持时静默降级。
 */
class TransferWakeLock {
    constructor() {
        this._sentinel = null;
        this._wanted = false;
        this._pending = null;
    }

    async request() {
        this._wanted = true;
        // 并发 request 复用同一 Promise，避免第二个哨兵覆盖第一个（R-05）
        if (this._pending) return this._pending;
        if (typeof navigator === 'undefined' || !navigator.wakeLock ||
            typeof navigator.wakeLock.request !== 'function' ||
            (this._sentinel && !this._sentinel.released)) return;
        this._pending = (async () => {
            try {
                const sentinel = (await navigator.wakeLock.request('screen')) || null;
                if (!this._wanted) {
                    // request 挂起期间已被 release：立即归还屏幕锁（S-12）
                    if (sentinel && typeof sentinel.release === 'function') {
                        try { await sentinel.release(); } catch (e) {}
                    }
                    this._sentinel = null;
                    return;
                }
                this._sentinel = sentinel;
                if (sentinel && typeof sentinel.addEventListener === 'function') {
                    sentinel.addEventListener('release', () => {
                        if (this._sentinel === sentinel) this._sentinel = null;
                    });
                }
            } catch (e) {
                this._sentinel = null;
            }
        })();
        try {
            await this._pending;
        } finally {
            this._pending = null;
        }
    }

    async release() {
        this._wanted = false;
        const sentinel = this._sentinel;
        this._sentinel = null;
        if (sentinel && typeof sentinel.release === 'function') {
            try {
                await sentinel.release();
            } catch (e) {}
        }
    }
}

/**
 * ?record=1 时启用真机传输记录器：传输过程中只在内存维护当前会话上下文，
 * 传输结束（idle）时写入 1 条汇总行；页面右下角出现导出按钮，默认页面零变化。
 */
class TransferRecorder {
    constructor(options) {
        const opts = options || {};
        this.enabled = opts.enabled !== undefined ? !!opts.enabled : (
            typeof location !== 'undefined' &&
            new URLSearchParams(location.search).get('record') === '1');
        this._nowFn = opts.nowFn || (() => Date.now());
        this.rows = [];
        this._sessions = new Map();
        if (this.enabled && typeof window !== 'undefined') {
            window.addEventListener('transfer-progress', e => this.record(e.detail));
            window.addEventListener('transfer-state', e => this._onState(e.detail));
            this._addButton();
        }
    }

    /**
     * 按 peerId 维护并发传输会话（S-07）：sending/receiving 即建会话，
     * 不依赖 500ms 后才出现的 progress 事件。
     */
    _ensureSession(detail) {
        const peerId = (detail && detail.peerId) || '';
        if (!peerId) return null;
        const total = detail.total || detail.size || 0;
        const receiving = detail.receiving !== undefined ? !!detail.receiving : detail.state === 'receiving';
        let s = this._sessions.get(peerId);
        if (!s || (detail.transferId && s.transferId && detail.transferId !== s.transferId)) {
            s = {
                peerId: peerId,
                transferId: detail.transferId || '',
                name: detail.name || '',
                startedAt: this._nowFn(),
                lastAt: this._nowFn(),
                total: total,
                maxSent: 0,
                receiving: receiving,
            };
            this._sessions.set(peerId, s);
        } else {
            // sending/receiving 事件可能先于 progress 到达：补齐缺失字段（R-04）
            if (!s.transferId && detail.transferId) s.transferId = detail.transferId;
            if (!s.name && detail.name) s.name = detail.name;
            if (!s.total && total) s.total = total;
            if (detail.receiving !== undefined) s.receiving = !!detail.receiving;
            else if (detail.state === 'receiving') s.receiving = true;
        }
        return s;
    }

    record(detail) {
        if (!this.enabled || !detail) return;
        const s = this._ensureSession(detail);
        if (!s) return;
        s.lastAt = this._nowFn();
        s.total = detail.total || s.total;
        s.maxSent = Math.max(s.maxSent, detail.sent || 0);
        s.receiving = !!detail.receiving;
    }

    _onState(detail) {
        if (!this.enabled || !detail) return;
        if (detail.state === 'sending' || detail.state === 'receiving') {
            this._ensureSession(detail);
            return;
        }
        if (detail.state !== 'idle') return;
        const peerId = detail.peerId || '';
        const c = this._sessions.get(peerId);
        if (!c) return;
        this._sessions.delete(peerId);
        const cancelled = /取消/.test(detail.reason || '');
        const failed = !cancelled && !!detail.reason;
        const status = cancelled ? 'cancelled' : (failed ? 'failed' : 'ok');
        const bytes = status === 'ok' ? (c.total || c.maxSent) : c.maxSent;
        const endAt = Math.max(c.lastAt, this._nowFn());
        const elapsedMs = Math.max(1, endAt - c.startedAt);
        const avgKbps = bytes ? Math.round((bytes / 1024) / (elapsedMs / 1000) * 10) / 10 : 0;
        this.rows.push({
            ts: new Date().toISOString(),
            peerId: c.peerId,
            name: c.name,
            bytes: bytes,
            totalBytes: c.total,
            elapsedMs: elapsedMs,
            avgKbps: avgKbps,
            status: status,
        });
    }

    exportCsv() {
        const head = 'timestamp,peerId,name,bytes,totalBytes,elapsedMs,avgKbps,status';
        const lines = this.rows.map(r => [
            r.ts, r.peerId, '"' + String(r.name).replace(/"/g, '""') + '"',
            r.bytes, r.totalBytes, r.elapsedMs, r.avgKbps, r.status,
        ].join(','));
        const blob = new Blob([head + '\n' + lines.join('\n')], { type: 'text/csv' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'suishouchuan-transfer-' + Date.now() + '.csv';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    _addButton() {
        const add = () => {
            if (document.getElementById('btnExportRecord')) return;
            const btn = document.createElement('button');
            btn.id = 'btnExportRecord';
            btn.textContent = '导出传输记录';
            btn.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;padding:8px 14px;' +
                'border:0;border-radius:20px;background:#3b82f6;color:#fff;font-size:14px;cursor:pointer;';
            btn.addEventListener('click', () => this.exportCsv());
            document.body.appendChild(btn);
        };
        if (document.body) add();
        else document.addEventListener('DOMContentLoaded', add);
    }
}

/**
 * 字节数格式化，用于界面显示。
 */
function formatBytes(bytes) {
    if (bytes >= 1e9) return (Math.round(bytes / 1e8) / 10) + ' GB';
    if (bytes >= 1e6) return (Math.round(bytes / 1e5) / 10) + ' MB';
    if (bytes >= 1000) return Math.round(bytes / 1000) + ' KB';
    return bytes + ' 字节';
}

function formatRate(bps) {
    if (!bps || bps < 1) return '0 KB/s';
    return formatBytes(Math.round(bps)) + '/s';
}

__rtcGlobal.PathUtils = {
    detectConnectionPath,
    detectConnectionDetails,
    getLastConnectionDetails,
    classifyPath,
    describeCandidateType,
    classifyRttQuality,
    describeConnectionPath,
    getIceRelayStatus,
    isPrivateOrLocalAddress,
    isLanPrivateIpv4,
    isCgnatIpv4,
    RateMeter,
    formatBytes,
    formatRate,
};
__rtcGlobal.TransferWakeLock = new TransferWakeLock();
__rtcGlobal.TransferRecorder = new TransferRecorder();

// 传输开始时申请屏幕常亮，结束（idle）时释放；多对端用 Set 管理，全部结束才释放；
// 回到前台且仍有活跃传输时自动重锁（D2/A-08）
if (typeof window !== 'undefined') {
    const activeTransferPeers = new Set();
    window.addEventListener('transfer-state', e => {
        const state = e.detail && e.detail.state;
        const peerId = (e.detail && e.detail.peerId) || '';
        if (state === 'sending' || state === 'receiving') {
            if (peerId) activeTransferPeers.add(peerId);
            window.TransferWakeLock.request();
        } else if (state === 'idle') {
            if (peerId) activeTransferPeers.delete(peerId);
            if (activeTransferPeers.size === 0) window.TransferWakeLock.release();
        }
    });
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            if (activeTransferPeers.size > 0 && window.TransferWakeLock &&
                typeof window.TransferWakeLock.request === 'function') {
                window.TransferWakeLock.request();
            }
        });
    }
}

// 仅在 Node 环境导出，浏览器加载时不会触发（避免 module is not defined）
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        IceConfigManager,
        RateMeter,
        TransferWakeLock,
        TransferRecorder,
        detectConnectionPath,
        detectConnectionDetails,
        getLastConnectionDetails,
        classifyPath,
        describeCandidateType,
        classifyRttQuality,
        describeConnectionPath,
        getIceRelayStatus,
        isPrivateOrLocalAddress,
        isLanPrivateIpv4,
        isCgnatIpv4,
        sameSlash24,
        formatBytes,
        formatRate,
    };
}

/**
 * ?debug=1 手机端隐藏诊断浮窗：保留最近 20 条带毫秒时间戳的状态，
 * 普通页面零 DOM、零开销，真机异常时截屏即可定位。
 */
if (typeof window !== 'undefined') window.DebugHUD = {
    enabled: typeof location !== 'undefined' && new URLSearchParams(location.search).get('debug') === '1',
    lines: [],
    log(tag, msg) {
        if (!this.enabled || typeof document === 'undefined') return;
        const ts = new Date().toISOString().slice(11, 23);
        this.lines.push(ts + ' [' + tag + '] ' + msg);
        if (this.lines.length > 20) this.lines.shift();
        let el = document.getElementById('sscDebugHud');
        if (!el) {
            el = document.createElement('pre');
            el.id = 'sscDebugHud';
            el.style.cssText = 'position:fixed;left:4px;right:4px;bottom:4px;max-height:140px;overflow:auto;background:rgba(15,23,42,.88);color:#38bdf8;font:11px/1.3 monospace;padding:6px;margin:0;z-index:9999;pointer-events:none;border-radius:6px';
            document.body.appendChild(el);
        }
        el.textContent = this.lines.join('\n');
    }
};
if (typeof window !== 'undefined' && window.DebugHUD.enabled && typeof document !== 'undefined') {
    window.DebugHUD.log('boot', 'debug hud ready');
}
