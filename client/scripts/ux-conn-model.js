/*
 * 随手传（Suishouchuan）连接透视卡、房间分享卡与设备命名视图模型
 * Modified by 网工2402第五组 on 2026-12-02
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 新增无 DOM 强耦合的纯视图模型与脱敏自检，供连接透视卡、房间分享卡与设备命名弹窗复用
 */
(function (globalScope) {
    'use strict';

    const ROOM_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
    const ROOM_CODE_STRICT_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
    const MAX_NAME_CODEPOINTS = 20;
    const VALID_MODES = ['auto', 'lan', 'wan', 'relay'];

    const MODE_CATALOG = [
        {
            value: 'auto',
            label: '自动优选',
            shortLabel: '自动',
            hint: '优先局域网或公网直连，跨网受限时自动切换 TURN 中转',
        },
        {
            value: 'lan',
            label: '仅局域网',
            shortLabel: '局域网',
            hint: '仅尝试同局域网本机候选地址，适合同 Wi-Fi 高速传输',
        },
        {
            value: 'wan',
            label: '公网直连',
            shortLabel: '公网',
            hint: '经 STUN 尝试跨网 NAT 穿透直连，不经中转服务器',
        },
        {
            value: 'relay',
            label: '强制中转',
            shortLabel: '中转',
            hint: '经自建 TURN 服务器加密中继，适合双 4G 或严格防火墙环境',
        },
    ];

    const MODE_CATALOG_MAP = {};
    for (let i = 0; i < MODE_CATALOG.length; i += 1) {
        MODE_CATALOG_MAP[MODE_CATALOG[i].value] = MODE_CATALOG[i];
    }

    const RENAME_PRESETS = [
        '我的手机',
        '我的电脑',
        '演示手机 A',
        '演示手机 B',
        '答辩电脑',
    ];

    const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/;
    const MDNS_RE = /\b[a-z0-9][a-z0-9-]{0,62}\.local\b/i;
    const CREDENTIAL_FIELD_RE = /"(?:username|credential|password|secret|token)"\s*:/i;

    function resolvePathUtils(customUtils) {
        if (customUtils && typeof customUtils.describeConnectionPath === 'function') {
            return customUtils;
        }
        if (globalScope && globalScope.PathUtils && typeof globalScope.PathUtils.describeConnectionPath === 'function') {
            return globalScope.PathUtils;
        }
        if (typeof require === 'function') {
            try {
                const mod = require('./rtc-stats.js');
                if (mod && typeof mod.describeConnectionPath === 'function') return mod;
            } catch (_) {}
        }
        return null;
    }

    function normalizeMode(mode) {
        const clean = String(mode || '').trim().toLowerCase();
        return VALID_MODES.indexOf(clean) >= 0 ? clean : 'auto';
    }

    function formatFallbackBytes(bytes) {
        if (bytes >= 1e9) return (Math.round(bytes / 1e8) / 10) + ' GB';
        if (bytes >= 1e6) return (Math.round(bytes / 1e5) / 10) + ' MB';
        if (bytes >= 1000) return Math.round(bytes / 1000) + ' KB';
        return bytes + ' 字节';
    }

    function formatSafeBytes(bytes, pathUtils) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—';
        if (pathUtils && typeof pathUtils.formatBytes === 'function') {
            return pathUtils.formatBytes(bytes);
        }
        return formatFallbackBytes(bytes);
    }

    function formatBitrate(bps) {
        if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) return '测量中';
        if (bps >= 1e8) return Math.round(bps / 1e6) + ' Mbps';
        if (bps >= 1e6) return (bps / 1e6).toFixed(1) + ' Mbps';
        if (bps >= 1e3) return Math.round(bps / 1e3) + ' Kbps';
        return Math.round(bps) + ' bps';
    }

    function formatNetworkType(networkType) {
        switch (String(networkType || '').trim().toLowerCase()) {
            case 'wifi':
                return 'Wi-Fi';
            case 'ethernet':
                return '有线网络';
            case 'cellular':
                return '移动蜂窝';
            case 'vpn':
                return 'VPN';
            case 'bluetooth':
                return '蓝牙';
            default:
                return '未上报';
        }
    }

    function formatChannelState(state, isCtrl) {
        switch (String(state || '').trim().toLowerCase()) {
            case 'open':
                return isCtrl ? '独立通道已就绪（文字优先）' : '已就绪';
            case 'connecting':
                return '协商中';
            case 'closing':
            case 'closed':
                return '已关闭';
            default:
                return isCtrl ? '待建立' : '未建立';
        }
    }

    function formatIceSummary(iceStatus) {
        const st = iceStatus || {};
        const stunCount = Number(st.stunCount) || 0;
        const turnCount = Number(st.turnCount) || 0;
        const turnsCount = Number(st.turnsCount) || 0;
        const hasTcpTurn = Boolean(st.hasTcpTurn);
        const totalTurn = turnCount + turnsCount;
        const ready = Boolean(st.ready || totalTurn > 0);

        if (stunCount === 0 && totalTurn === 0) {
            return {
                ready: false,
                badge: '仅局域网',
                text: '未加载 ICE 跨网配置',
            };
        }
        if (ready) {
            const fallbackNote = turnsCount > 0
                ? '（含 TLS/TCP 兜底）'
                : (hasTcpTurn ? '（含 TCP 兜底）' : '');
            return {
                ready: true,
                badge: '跨网兜底就绪',
                text: stunCount + ' 个 STUN · ' + totalTurn + ' 个 TURN' + fallbackNote,
            };
        }
        return {
            ready: false,
            badge: '仅直连穿透',
            text: stunCount + ' 个 STUN（无中继兜底）',
        };
    }

    function formatUpdatedAgo(updatedAt, nowMs) {
        if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
            return '尚未采样';
        }
        const now = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
        const sec = Math.max(0, Math.round((now - updatedAt) / 1000));
        if (sec <= 2) return '刚刚更新';
        if (sec < 60) return sec + ' 秒前更新';
        return Math.floor(sec / 60) + ' 分钟前更新';
    }

    /**
     * 安全脱敏自检：确保对外渲染的透视模型不包含原始 IPv4、.local 主机名或鉴权字段。
     */
    function containsSensitiveNetworkInfo(payload) {
        let serialized = '';
        try {
            serialized = JSON.stringify(payload || {});
        } catch (_) {
            return { clean: false, findings: ['SERIALIZE_ERROR'] };
        }
        const findings = [];
        if (IPV4_RE.test(serialized)) findings.push('RAW_IPV4');
        if (MDNS_RE.test(serialized)) findings.push('RAW_MDNS_HOST');
        if (CREDENTIAL_FIELD_RE.test(serialized)) findings.push('CREDENTIAL_FIELD');
        return {
            clean: findings.length === 0,
            findings: findings,
        };
    }

    /**
     * 从 RTCPeer / WSPeer 实例只读提取连接运行态，不触发副作用。
     */
    function extractPeerRuntimeSnapshot(peer) {
        if (!peer || typeof peer !== 'object') {
            return {
                requestedMode: 'auto',
                connectionState: '',
                iceConnectionState: '',
                channelState: '',
                ctrlChannelState: '',
                hasRtcConn: false,
            };
        }
        const conn = peer._conn || null;
        const ch = peer._channel || null;
        const ctrl = peer._ctrlChannel || null;
        return {
            requestedMode: normalizeMode(peer._mode),
            connectionState: conn && typeof conn.connectionState === 'string' ? conn.connectionState : '',
            iceConnectionState: conn && typeof conn.iceConnectionState === 'string' ? conn.iceConnectionState : '',
            channelState: ch && typeof ch.readyState === 'string' ? ch.readyState : '',
            ctrlChannelState: ctrl && typeof ctrl.readyState === 'string' ? ctrl.readyState : '',
            hasRtcConn: Boolean(conn),
        };
    }

    /**
     * 构造连接透视卡的完整中文视图模型。
     */
    function buildConnCardViewModel(input, deps) {
        const src = input || {};
        const pathUtils = resolvePathUtils(deps && deps.pathUtils);
        const peerId = String(src.peerId || '').trim();
        const peerName = String(src.peerName || '').trim() || '对端设备';
        const requestedMode = normalizeMode(src.requestedMode);
        const connState = String(src.connectionState || '').trim().toLowerCase();
        const iceConnState = String(src.iceConnectionState || '').trim().toLowerCase();
        const channelState = String(src.channelState || '').trim().toLowerCase();
        const ctrlChannelState = String(src.ctrlChannelState || '').trim().toLowerCase();
        const details = (src.details && typeof src.details === 'object') ? src.details : null;

        const desc = (pathUtils && typeof pathUtils.describeConnectionPath === 'function')
            ? pathUtils.describeConnectionPath(details)
            : {
                mode: 'unknown',
                title: '等待建立数据通道',
                summary: '发送文件或文字时会自动建立 WebRTC 点对点通道，并在此实时显示路径与延迟。',
                serverBypass: null,
                candidatePairText: '尚未选中候选对',
                protocolText: '待协商',
                rttMs: null,
                rttText: '测量中',
                rttQuality: { level: 'unknown', label: '测量中' },
            };

        const iceStatus = src.iceStatus ||
            ((pathUtils && typeof pathUtils.getIceRelayStatus === 'function')
                ? pathUtils.getIceRelayStatus()
                : null);

        let stage = 'idle';
        let stageLabel = '待建立数据通道';
        let tone = 'idle';

        if (connState === 'failed' || iceConnState === 'failed') {
            stage = 'failed';
            stageLabel = '连接失败';
            tone = 'warn';
        } else if (connState === 'disconnected' || iceConnState === 'disconnected') {
            stage = 'disconnected';
            stageLabel = '连接中断';
            tone = 'warn';
        } else if ((desc.mode === 'lan' || desc.mode === 'wan' || desc.mode === 'relay') && connState !== 'closed') {
            stage = 'connected';
            stageLabel = desc.title;
            tone = desc.mode;
        } else if (connState === 'connecting' || iceConnState === 'checking' || channelState === 'connecting') {
            stage = 'connecting';
            stageLabel = '正在建立通道…';
            tone = 'pending';
        }

        let privacyPill = {
            kind: 'pending',
            text: '发送文件或文字时自动建连 · 全程 DTLS 加密',
        };
        if (desc.serverBypass === true) {
            privacyPill = {
                kind: 'direct',
                text: '点对点直连 · 文件不经过服务器',
            };
        } else if (desc.serverBypass === false) {
            privacyPill = {
                kind: 'relay',
                text: 'TURN 加密中继 · 服务器不落盘',
            };
        }

        let modeNotice = '';
        const reqMeta = MODE_CATALOG_MAP[requestedMode] || MODE_CATALOG_MAP.auto;
        if (requestedMode !== 'auto' && stage === 'connected' && desc.mode !== requestedMode) {
            modeNotice = '已请求「' + reqMeta.label + '」，当前实际路径为「' + desc.title + '」';
        } else if (requestedMode !== 'auto' && (stage === 'connecting' || stage === 'idle')) {
            modeNotice = '已指定「' + reqMeta.label + '」，若 8 秒内无法建连将自动回退「自动优选」';
        } else if (stage === 'failed') {
            modeNotice = '当前直连或候选对不可达，可切换「强制中转」或「自动优选」重试';
        }

        const modeOptions = MODE_CATALOG.map(function (item) {
            return {
                value: item.value,
                label: item.label,
                shortLabel: item.shortLabel,
                hint: item.hint,
                active: item.value === requestedMode,
            };
        });

        return {
            peerId: peerId,
            peerName: peerName,
            requestedMode: requestedMode,
            actualMode: desc.mode,
            stage: stage,
            stageLabel: stageLabel,
            tone: tone,
            headline: stage === 'failed'
                ? '连接建立受阻'
                : (stage === 'disconnected' ? '连接暂时中断' : desc.title),
            principleText: desc.summary,
            privacyPill: privacyPill,
            modeNotice: modeNotice,
            updatedAgoText: formatUpdatedAgo(details && details.updatedAt, src.now),
            metrics: {
                rttMs: desc.rttMs,
                rttText: desc.rttText,
                rttQuality: desc.rttQuality,
                protocolText: desc.protocolText,
                candidatePairText: desc.candidatePairText,
                bytesSentText: formatSafeBytes(details && details.bytesSent, pathUtils),
                bytesReceivedText: formatSafeBytes(details && details.bytesReceived, pathUtils),
                bitrateText: formatBitrate(details && details.availableOutgoingBitrate),
                networkTypeText: formatNetworkType(details && details.networkType),
            },
            channelStatus: {
                mainState: channelState || 'none',
                mainOpen: channelState === 'open',
                mainText: formatChannelState(channelState, false),
                ctrlState: ctrlChannelState || 'none',
                ctrlOpen: ctrlChannelState === 'open',
                ctrlText: formatChannelState(ctrlChannelState, true),
            },
            iceSummary: formatIceSummary(iceStatus),
            modeOptions: modeOptions,
            canProbe: Boolean(peerId) && stage !== 'connected',
            canRefresh: Boolean(peerId),
        };
    }

    /**
     * 构造高颜值房间分享卡视图模型。
     */
    function buildRoomShareViewModel(input) {
        const src = input || {};
        const cleanCode = String(src.code || '').trim().toUpperCase();
        const maxPeers = (typeof src.maxPeers === 'number' && Number.isFinite(src.maxPeers) && src.maxPeers > 0)
            ? Math.floor(src.maxPeers)
            : 100;

        if (!ROOM_CODE_STRICT_RE.test(cleanCode)) {
            return {
                active: false,
                code: '',
                codeChars: [],
                shareUrl: '',
                inviteText: '',
                memberCount: 0,
                maxPeers: maxPeers,
                memberBadgeText: '未在跨网房间内',
                memberFull: false,
                remainingSec: null,
                remainingText: '',
                urgency: 'inactive',
            };
        }

        const safeOrigin = String(src.origin || '').trim().replace(/\/+$/, '');
        const shareUrl = safeOrigin ? (safeOrigin + '/?room=' + cleanCode) : ('/?room=' + cleanCode);
        const memberCount = (typeof src.memberCount === 'number' && Number.isFinite(src.memberCount) && src.memberCount >= 1)
            ? Math.min(maxPeers, Math.floor(src.memberCount))
            : 1;
        const memberFull = memberCount >= maxPeers;
        const memberBadgeText = memberFull
            ? ('已满员 ' + memberCount + '/' + maxPeers)
            : ('成员 ' + memberCount + '/' + maxPeers);

        let remainingSec = null;
        let remainingText = '';
        let urgency = 'normal';
        if (typeof src.expiresAt === 'number' && Number.isFinite(src.expiresAt)) {
            const nowMs = (typeof src.now === 'number' && Number.isFinite(src.now)) ? src.now : Date.now();
            remainingSec = Math.max(0, Math.floor((src.expiresAt - nowMs) / 1000));
            const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
            const ss = String(remainingSec % 60).padStart(2, '0');
            remainingText = mm + ':' + ss;
            if (remainingSec === 0) urgency = 'expired';
            else if (remainingSec <= 300) urgency = 'soon';
        }

        return {
            active: true,
            code: cleanCode,
            codeChars: cleanCode.split(''),
            shareUrl: shareUrl,
            inviteText: '打开随手传加入跨网房间【' + cleanCode + '】，点击直达：' + shareUrl,
            memberCount: memberCount,
            maxPeers: maxPeers,
            memberBadgeText: memberBadgeText,
            memberFull: memberFull,
            remainingSec: remainingSec,
            remainingText: remainingText,
            urgency: urgency,
        };
    }

    /**
     * 按真实 Unicode 码点清洗并截断自定义设备名，杜绝截断代理对与控制字符注入。
     */
    function sanitizePreferredName(rawName, maxCodePoints) {
        const limit = (typeof maxCodePoints === 'number' && maxCodePoints > 0)
            ? Math.floor(maxCodePoints)
            : MAX_NAME_CODEPOINTS;
        const stripped = String(rawName == null ? '' : rawName)
            .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
        const chars = Array.from(stripped);
        const truncated = chars.length > limit;
        const clipped = truncated ? chars.slice(0, limit).join('').trim() : stripped;
        const finalCount = Array.from(clipped).length;
        return {
            value: clipped,
            codePoints: finalCount,
            maxCodePoints: limit,
            remaining: Math.max(0, limit - finalCount),
            truncated: truncated,
        };
    }

    /**
     * 评估设备命名弹窗输入态，输出计数、提示语与主按钮文案。
     */
    function evaluateRenameInput(rawInput, currentSavedName, currentAssignedName) {
        const next = sanitizePreferredName(rawInput, MAX_NAME_CODEPOINTS);
        const prev = sanitizePreferredName(currentSavedName, MAX_NAME_CODEPOINTS);
        const assigned = sanitizePreferredName(currentAssignedName, 40).value;
        const isEmpty = next.value.length === 0;
        const isChanged = next.value !== prev.value;

        let helperText = '';
        if (next.truncated) {
            helperText = '已超过 ' + MAX_NAME_CODEPOINTS + ' 字上限，将自动截断为「' + next.value + '」';
        } else if (isEmpty && prev.value) {
            helperText = '留空保存将恢复默认设备名（按设备类型自动编号）';
        } else if (isEmpty) {
            helperText = '输入自定义名称或点下方快捷标签' + (assigned ? ('（当前：' + assigned + '）') : '');
        } else if (!isChanged) {
            helperText = '与当前已保存的自定义设备名相同';
        } else {
            helperText = '同房间出现同名设备时会自动顺延编号（例如 ' + next.value + ' 2）';
        }

        return {
            value: next.value,
            codePoints: next.codePoints,
            maxCodePoints: next.maxCodePoints,
            remaining: next.remaining,
            truncated: next.truncated,
            isEmpty: isEmpty,
            isChanged: isChanged,
            helperText: helperText,
            actionLabel: isEmpty ? '恢复默认名' : '保存设备名',
            presets: RENAME_PRESETS.slice(),
        };
    }

    const api = {
        ROOM_ALPHABET: ROOM_ALPHABET,
        MAX_NAME_CODEPOINTS: MAX_NAME_CODEPOINTS,
        MODE_CATALOG: MODE_CATALOG,
        RENAME_PRESETS: RENAME_PRESETS,
        normalizeMode: normalizeMode,
        formatBitrate: formatBitrate,
        formatNetworkType: formatNetworkType,
        formatIceSummary: formatIceSummary,
        containsSensitiveNetworkInfo: containsSensitiveNetworkInfo,
        extractPeerRuntimeSnapshot: extractPeerRuntimeSnapshot,
        buildConnCardViewModel: buildConnCardViewModel,
        buildRoomShareViewModel: buildRoomShareViewModel,
        sanitizePreferredName: sanitizePreferredName,
        evaluateRenameInput: evaluateRenameInput,
    };

    if (globalScope) {
        globalScope.UxConnModel = api;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
