/* M2_VIRTUAL_PATH_PROXY */
function __v2QueryPathMode(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  var real = root.querySelector('.path-mode');
  if (real) return real;
  var peerEl = root.tagName === 'X-PEER' ? root : (root.closest ? root.closest('x-peer') : null);
  if (!peerEl) return null;
  var peerId = peerEl.id;
  return {
    get value() {
      if (peerEl.dataset && peerEl.dataset.pathMode) return peerEl.dataset.pathMode;
      var pm = window.peersManager && window.peersManager.peers;
      if (pm && peerId && pm[peerId] && pm[peerId]._mode) return pm[peerId]._mode;
      return 'auto';
    },
    set value(v) {
      var m = String(v || 'auto');
      if (peerEl.dataset) peerEl.dataset.pathMode = m;
      this._pendingMode = m;
    },
    dispatchEvent: function (ev) {
      if (ev && ev.type === 'change') {
        var m = this._pendingMode || this.value || 'auto';
        if (peerEl.dataset) peerEl.dataset.pathMode = m;
        if (typeof Events !== 'undefined' && typeof Events.fire === 'function' && peerId) {
          Events.fire('conn-mode-change', { peerId: peerId, mode: m });
        }
      }
      return true;
    }
  };
}
function __v2QueryPathBadge(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  var real = root.querySelector('.path-badge');
  if (real) return real;
  var peerEl = root.tagName === 'X-PEER' ? root : (root.closest ? root.closest('x-peer') : null);
  if (!peerEl) return null;
  var txt = (peerEl.dataset && peerEl.dataset.pathText) ? peerEl.dataset.pathText : '';
  return {
    textContent: txt,
    hidden: !txt,
    className: 'path-badge path-' + ((peerEl.dataset && peerEl.dataset.pathType) || 'unknown')
  };
}

/*
 * 随手传（Suishouchuan）OPT-2B-2B 连接透视卡、房间分享卡与设备命名打磨控制器
 * 职责：
 *   1. 连接透视卡（#connInsightModal）：响应 .path-badge 与 #btnSheetConnDetail（ux-open-conn-card），
 *      基于 UxConnModel.buildConnCardViewModel 渲染中文原理/RTT/候选类型/四态/零 IP 脱敏自检，
 *      支持主动探测路径与 1500ms 轮询同步 network.js 8 秒静默回退（零改 network.js）；
 *   2. 高颜值房间分享卡（增强 #qrDialog）：分格房间码、成员数/临期倒计时、一键复制房号/链接/邀请语，
 *      100% 兼容 UI-053 / UI-058 与 ?demo=1 投影模式；
 *   3. 设备命名弹窗打磨（增强 #renameDialog）：20 码点实时计数、截断预警、快捷标签，
 *      并统一按 Unicode 码点落盘（修复 room.js UTF-16 slice 劈断 emoji 代理对，兼容 RC5_UI054）。
 */
(function (globalScope) {
    'use strict';

    const PREFERRED_NAME_KEY = 'suishouchuan_preferred_name';
    const CONN_POLL_MS = 1500;
    const SHARE_TICK_MS = 1000;

    function getModel() {
        return globalScope.UxConnModel || null;
    }

    function getPathUtils() {
        return globalScope.PathUtils || null;
    }

    function getPeersManager() {
        return globalScope.__peersManager || globalScope.peersManager || null;
    }

    function getRoomController() {
        return globalScope.roomController || null;
    }

    function getPeerInstance(peerId) {
        if (!peerId) return null;
        const pm = getPeersManager();
        return (pm && pm.peers && pm.peers[peerId]) ? pm.peers[peerId] : null;
    }

    function notifyUser(msg) {
        if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
            Events.fire('notify-user', msg);
        }
    }

    async function copyTextSafe(text) {
        if (!text) return false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return true;
            } catch (_) {}
        }
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return !!ok;
        } catch (_) {
            return false;
        }
    }

    function flashCopiedButton(btn, doneText) {
        if (!btn) return;
        if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
        btn.classList.add('copied');
        btn.textContent = doneText || '已复制 ✓';
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
            btn.classList.remove('copied');
            btn.textContent = btn.dataset.origLabel || btn.textContent;
        }, 1400);
    }

    function patchRoomRenameSave() {
        const RC = globalScope.RoomController;
        if (!RC || !RC.prototype || RC.prototype.__uxOpt2b2RenamePatched) return;
        RC.prototype.__uxOpt2b2RenamePatched = true;
        RC.prototype._applyRename = function (rawName) {
            const model = getModel();
            const clean = (model && typeof model.sanitizePreferredName === 'function')
                ? model.sanitizePreferredName(rawName).value
                : Array.from(String(rawName || '').replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 20).join('').trim();
            try {
                if (clean) globalScope.localStorage.setItem(PREFERRED_NAME_KEY, clean);
                else globalScope.localStorage.removeItem(PREFERRED_NAME_KEY);
            } catch (_) {}
            if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
                Events.fire('set-display-name', { name: clean });
            }
            if (typeof this._closeRenameDialog === 'function') this._closeRenameDialog();
            notifyUser(clean ? '设备名已改为：' + clean : '已恢复默认设备名');
        };
    }

    function createConnInsightController() {
        const model = getModel();
        if (!model) return null;

        let activePeerId = null;
        let pollTimer = null;
        let renderSeq = 0;
        let lastViewModel = null;
        let lastFocused = null;
        const fallbackPathByPeer = new Map();

        const backdrop = document.createElement('div');
        backdrop.id = 'connInsightModal';
        backdrop.className = 'ux-conn-backdrop';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-labelledby', 'connCardPeerName');
        backdrop.hidden = true;
        backdrop.innerHTML = [
            '<div id="connInsightPanel" class="ux-conn-panel">',
            '  <div class="ux-conn-header">',
            '    <div class="ux-conn-title-group">',
            '      <div class="ux-conn-peer-row">',
            '        <span id="connCardPeerName" class="ux-conn-peer-name">对端设备</span>',
            '        <span id="connCardStageBadge" class="ux-conn-stage-badge">待建立数据通道</span>',
            '      </div>',
            '      <div id="connCardUpdatedAgo" class="ux-conn-updated">尚未采样</div>',
            '    </div>',
            '    <button type="button" id="btnCloseConnCard" class="ux-sheet-close" aria-label="关闭连接透视卡">×</button>',
            '  </div>',
            '  <div class="ux-conn-hero">',
            '    <div class="ux-conn-hero-top">',
            '      <span id="connCardHeadline" class="ux-conn-headline">等待建立数据通道</span>',
            '      <span id="connCardPrivacyPill" class="ux-conn-privacy-pill">全程 DTLS 加密</span>',
            '    </div>',
            '    <p id="connCardPrinciple" class="ux-conn-principle"></p>',
            '    <div id="connCardModeNotice" class="ux-conn-notice" hidden></div>',
            '  </div>',
            '  <div class="ux-conn-metrics">',
            '    <div class="ux-metric-box">',
            '      <span class="ux-metric-label">往返延迟 (RTT)</span>',
            '      <span class="ux-metric-val"><span id="connCardRtt">测量中</span><span id="connCardRttQuality" class="ux-rtt-pill">测量中</span></span>',
            '    </div>',
            '    <div class="ux-metric-box">',
            '      <span class="ux-metric-label">协议与网络</span>',
            '      <span id="connCardProtocol" class="ux-metric-val">待协商</span>',
            '    </div>',
            '    <div class="ux-metric-box span-2">',
            '      <span class="ux-metric-label">ICE 候选对（脱敏展示）</span>',
            '      <span id="connCardCandidates" class="ux-metric-val">尚未选中候选对</span>',
            '    </div>',
            '    <div class="ux-metric-box">',
            '      <span class="ux-metric-label">通道流量 / 可用带宽</span>',
            '      <span id="connCardTraffic" class="ux-metric-val">—</span>',
            '    </div>',
            '    <div class="ux-metric-box">',
            '      <span class="ux-metric-label">数据 / 文字控制通道</span>',
            '      <span id="connCardChannels" class="ux-metric-val">未建立</span>',
            '    </div>',
            '    <div class="ux-metric-box span-2">',
            '      <span class="ux-metric-label">跨网 ICE 兜底能力</span>',
            '      <span id="connCardIce" class="ux-metric-val">—</span>',
            '    </div>',
            '  </div>',
            '  <div class="ux-conn-mode-section">',
            '    <div class="ux-conn-mode-title">连接方式（可随时切换）</div>',
            '    <div class="ux-conn-modes" role="radiogroup" aria-label="连接透视卡模式切换">',
            '      <button type="button" class="ux-conn-mode-btn" data-mode="auto">自动</button>',
            '      <button type="button" class="ux-conn-mode-btn" data-mode="lan">局域网</button>',
            '      <button type="button" class="ux-conn-mode-btn" data-mode="wan">公网</button>',
            '      <button type="button" class="ux-conn-mode-btn" data-mode="relay">中转</button>',
            '    </div>',
            '    <div id="connCardModeHint" class="ux-conn-mode-hint"></div>',
            '  </div>',
            '  <div class="ux-conn-footer">',
            '    <button type="button" id="btnConnProbe" class="ux-conn-btn primary">立即探测路径</button>',
            '    <button type="button" id="btnConnRefresh" class="ux-conn-btn">刷新指标</button>',
            '  </div>',
            '</div>',
        ].join('\n');
        document.body.appendChild(backdrop);

        const panel = backdrop.querySelector('#connInsightPanel');
        const elPeerName = backdrop.querySelector('#connCardPeerName');
        const elStageBadge = backdrop.querySelector('#connCardStageBadge');
        const elUpdatedAgo = backdrop.querySelector('#connCardUpdatedAgo');
        const elHeadline = backdrop.querySelector('#connCardHeadline');
        const elPrivacyPill = backdrop.querySelector('#connCardPrivacyPill');
        const elPrinciple = backdrop.querySelector('#connCardPrinciple');
        const elModeNotice = backdrop.querySelector('#connCardModeNotice');
        const elRtt = backdrop.querySelector('#connCardRtt');
        const elRttQuality = backdrop.querySelector('#connCardRttQuality');
        const elProtocol = backdrop.querySelector('#connCardProtocol');
        const elCandidates = backdrop.querySelector('#connCardCandidates');
        const elTraffic = backdrop.querySelector('#connCardTraffic');
        const elChannels = backdrop.querySelector('#connCardChannels');
        const elIce = backdrop.querySelector('#connCardIce');
        const elModeHint = backdrop.querySelector('#connCardModeHint');
        const btnClose = backdrop.querySelector('#btnCloseConnCard');
        const btnProbe = backdrop.querySelector('#btnConnProbe');
        const btnRefresh = backdrop.querySelector('#btnConnRefresh');
        const modeBtns = Array.from(backdrop.querySelectorAll('.ux-conn-mode-btn'));
        const modeSection = backdrop.querySelector('.ux-conn-mode-section');
        const modeBar = backdrop.querySelector('.ux-conn-modes');
        // V3.0 零选择哲学：开发者诊断面板只读展示，隐藏手动连接模式选择器
        if (modeSection) modeSection.hidden = true;
        if (modeBar) modeBar.hidden = true;

        function syncPeerCardSelect(peerId, requestedMode) {
            const peerEl = peerId ? document.getElementById(peerId) : null;
            const selectEl = peerEl ? __v2QueryPathMode(peerEl) : null;
            if (selectEl && selectEl.value !== requestedMode) {
                selectEl.value = requestedMode;
            }
        }

        function applyViewModel(vm) {
            lastViewModel = vm;
            const audit = model.containsSensitiveNetworkInfo(vm);
            panel.dataset.privacyClean = audit.clean ? '1' : '0';
            panel.dataset.stage = vm.stage;
            panel.dataset.tone = vm.tone;

            elPeerName.textContent = vm.peerName;
            elStageBadge.textContent = vm.stageLabel;
            elStageBadge.className = 'ux-conn-stage-badge tone-' + vm.tone;
            elUpdatedAgo.textContent = vm.updatedAgoText;

            elHeadline.textContent = vm.headline;
            elPrivacyPill.textContent = vm.privacyPill.text;
            elPrivacyPill.className = 'ux-conn-privacy-pill kind-' + vm.privacyPill.kind;
            elPrinciple.textContent = vm.principleText;

            if (vm.modeNotice) {
                elModeNotice.textContent = vm.modeNotice;
                elModeNotice.hidden = false;
            } else {
                elModeNotice.textContent = '';
                elModeNotice.hidden = true;
            }

            elRtt.textContent = vm.metrics.rttText;
            elRttQuality.textContent = vm.metrics.rttQuality.label;
            elRttQuality.className = 'ux-rtt-pill level-' + vm.metrics.rttQuality.level;
            elProtocol.textContent = vm.metrics.networkTypeText && vm.metrics.networkTypeText !== '未上报'
                ? (vm.metrics.protocolText + ' · ' + vm.metrics.networkTypeText)
                : vm.metrics.protocolText;
            elCandidates.textContent = vm.metrics.candidatePairText;
            elTraffic.textContent = '发 ' + vm.metrics.bytesSentText + ' / 收 ' + vm.metrics.bytesReceivedText
                + ' · ' + vm.metrics.bitrateText;
            elChannels.textContent = '主通道：' + vm.channelStatus.mainText + ' · 控制：' + vm.channelStatus.ctrlText;
            elIce.textContent = vm.iceSummary.badge + ' · ' + vm.iceSummary.text;

            let activeHint = '';
            modeBtns.forEach(btn => {
                const opt = vm.modeOptions.find(item => item.value === btn.dataset.mode);
                const isActive = !!(opt && opt.active);
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
                if (isActive && opt) activeHint = opt.hint;
            });
            elModeHint.textContent = activeHint;

            btnProbe.hidden = !vm.canProbe;
            btnRefresh.disabled = !vm.canRefresh;
            syncPeerCardSelect(vm.peerId, vm.requestedMode);
        }

        function buildCurrentVm(peerId, details) {
            const peerEl = document.getElementById(peerId);
            const peerName = (peerEl && peerEl.querySelector('.name') && peerEl.querySelector('.name').textContent || '').trim() || '对端设备';
            const peer = getPeerInstance(peerId);
            const snap = model.extractPeerRuntimeSnapshot(peer);
            const pathUtils = getPathUtils();
            const resolvedDetails = details ||
                (peer && peer._conn && pathUtils && typeof pathUtils.getLastConnectionDetails === 'function'
                    ? pathUtils.getLastConnectionDetails(peer._conn)
                    : null) ||
                fallbackPathByPeer.get(peerId) || null;
            const iceStatus = (pathUtils && typeof pathUtils.getIceRelayStatus === 'function')
                ? pathUtils.getIceRelayStatus()
                : null;
            const resolvedMode = peer ? snap.requestedMode : model.normalizeMode(peerEl && peerEl.dataset && peerEl.dataset.pathMode);
            return model.buildConnCardViewModel({
                peerId: peerId,
                peerName: peerName,
                requestedMode: resolvedMode,
                connectionState: snap.connectionState,
                iceConnectionState: snap.iceConnectionState,
                channelState: snap.channelState,
                ctrlChannelState: snap.ctrlChannelState,
                details: resolvedDetails,
                iceStatus: iceStatus,
            }, { pathUtils: pathUtils });
        }

        async function refreshConnCard(probeStats) {
            if (!activePeerId || backdrop.hidden) return;
            const peerId = activePeerId;
            if (!document.getElementById(peerId)) {
                closeConnCard();
                notifyUser('目标设备已离线');
                return;
            }
            const seq = ++renderSeq;
            applyViewModel(buildCurrentVm(peerId, null));

            if (!probeStats) return;
            const peer = getPeerInstance(peerId);
            const pathUtils = getPathUtils();
            if (peer && peer._conn && peer._conn.connectionState !== 'closed' &&
                pathUtils && typeof pathUtils.detectConnectionDetails === 'function') {
                try {
                    const fresh = await pathUtils.detectConnectionDetails(peer._conn);
                    if (seq !== renderSeq || backdrop.hidden || activePeerId !== peerId) return;
                    if (fresh) applyViewModel(buildCurrentVm(peerId, fresh));
                } catch (_) {}
            }
        }

        function startPolling() {
            clearInterval(pollTimer);
            pollTimer = setInterval(() => {
                refreshConnCard(true);
            }, CONN_POLL_MS);
        }

        function stopPolling() {
            clearInterval(pollTimer);
            pollTimer = null;
        }

        function openConnCard(peerId) {
            /* V301_STANDBY_DIAG */
            if (!peerId || !document.getElementById(peerId)) {
                stopPolling();
                lastFocused = document.activeElement;
                activePeerId = null;
                const setTxt = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = v; };
                setTxt('connCardPeerName', '本机网络与信令诊断');
                const badge = document.getElementById('connCardStageBadge');
                if (badge) { badge.textContent = '待机就绪'; badge.className = 'ux-conn-stage-badge tone-idle'; }
                setTxt('connCardUpdatedAgo', '刚刚采样');
                setTxt('connCardHeadline', '当前附近暂无对端设备');
                const pp = document.getElementById('connCardPrivacyPill');
                if (pp) { pp.textContent = '全程 DTLS 加密'; pp.className = 'ux-conn-privacy-pill kind-pending'; }
                setTxt('connCardPrinciple', '信令连接与跨网 ICE 服务已就绪；当同 Wi-Fi 或跨网房间发现对端设备后，可查看实时 RTT、NAT 候选对与通道流量。');
                const notice = document.getElementById('connCardModeNotice');
                if (notice) { notice.hidden = true; notice.textContent = ''; }
                setTxt('connCardRtt', '—');
                const rq = document.getElementById('connCardRttQuality');
                if (rq) { rq.textContent = '等待对端'; rq.className = 'ux-rtt-pill level-unknown'; }
                setTxt('connCardProtocol', window.isSecureContext ? 'HTTPS 安全上下文' : '本地上下文');
                setTxt('connCardCandidates', '等待发现设备并建立数据通道');
                setTxt('connCardTraffic', '—');
                setTxt('connCardChannels', '待建立（独立控制通道就绪）');
                let iceDesc = '跨网 ICE 配置加载中';
                try {
                    const cfg = window.IceConfigManager && window.IceConfigManager.getCached ? window.IceConfigManager.getCached() : null;
                    if (cfg && Array.isArray(cfg.iceServers)) {
                        const urls = cfg.iceServers.reduce((a, s) => a.concat(Array.isArray(s.urls) ? s.urls : (s.urls ? [s.urls] : [])), []);
                        const stunN = urls.filter(u => /^stun:/i.test(u)).length;
                        const turnN = urls.filter(u => /^turns?:/i.test(u)).length;
                        iceDesc = '跨网兜底就绪 · ' + stunN + ' 个 STUN · ' + turnN + ' 个 TURN';
                    }
                } catch (_) {}
                setTxt('connCardIce', iceDesc);
                if (panel) {
                    panel.dataset.stage = 'idle';
                    panel.dataset.tone = 'idle';
                    panel.dataset.privacyClean = '1';
                }
                if (btnProbe) btnProbe.disabled = true;
                if (btnRefresh) btnRefresh.disabled = true;
                backdrop.hidden = false;
                requestAnimationFrame(() => backdrop.classList.add('open'));
                if (btnClose && typeof btnClose.focus === 'function') {
                    btnClose.focus({ preventScroll: true });
                }
                return;
            }
            if (btnProbe) btnProbe.disabled = false;
            if (btnRefresh) btnRefresh.disabled = false;
            lastFocused = document.activeElement;
            activePeerId = peerId;
            backdrop.hidden = false;
            requestAnimationFrame(() => backdrop.classList.add('open'));
            refreshConnCard(true);
            startPolling();
            if (btnClose && typeof btnClose.focus === 'function') {
                btnClose.focus({ preventScroll: true });
            }
        }

        function closeConnCard() {
            if (backdrop.hidden) return;
            stopPolling();
            backdrop.classList.remove('open');
            backdrop.hidden = true;
            activePeerId = null;
            if (lastFocused && lastFocused.isConnected && typeof lastFocused.focus === 'function') {
                lastFocused.focus({ preventScroll: true });
            }
            lastFocused = null;
        }

        backdrop.addEventListener('click', e => {
            if (e.target === backdrop) closeConnCard();
        });
        btnClose.addEventListener('click', closeConnCard);
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && !backdrop.hidden) {
                e.preventDefault();
                closeConnCard();
            }
        });
        window.addEventListener('dragenter', () => {
            if (!backdrop.hidden) closeConnCard();
        });

        modeBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                if (!activePeerId) return;
                const targetMode = model.normalizeMode(btn.dataset.mode);
                const peer = getPeerInstance(activePeerId);
                const activePeerEl = document.getElementById(activePeerId);
                const currentMode = model.normalizeMode(peer ? peer._mode : (activePeerEl && activePeerEl.dataset && activePeerEl.dataset.pathMode));
                syncPeerCardSelect(activePeerId, targetMode);
                if (currentMode === targetMode) {
                    refreshConnCard(false);
                    return;
                }
                if (typeof Events !== 'undefined' && Events && typeof Events.fire === 'function') {
                    Events.fire('conn-mode-change', { peerId: activePeerId, mode: targetMode });
                }
                refreshConnCard(false);
            });
        });

        btnProbe.addEventListener('click', () => {
            if (!activePeerId) return;
            const pm = getPeersManager();
            let peer = getPeerInstance(activePeerId);
            if (!peer && pm && typeof pm._ensurePeer === 'function') {
                peer = pm._ensurePeer(activePeerId, true);
            }
            if (peer && typeof peer._ensureSendChannel === 'function') {
                peer._ensureSendChannel();
                notifyUser('已发起路径探测，请稍候…');
                refreshConnCard(false);
            } else {
                notifyUser('当前设备不支持 WebRTC 路径探测');
            }
        });

        btnRefresh.addEventListener('click', () => {
            const peer = getPeerInstance(activePeerId);
            if (peer && typeof peer.refreshPath === 'function') {
                peer.refreshPath();
            }
            refreshConnCard(true);
        });

        if (typeof Events !== 'undefined' && Events && typeof Events.on === 'function') {
            Events.on('ux-open-conn-card', e => {
                const peerId = e && e.detail && e.detail.peerId;
                if (peerId || (e && e.detail && e.detail.debugMode)) {
                    openConnCard(peerId || null);
                }
            });
            Events.on('connection-path', e => {
                const detail = e && e.detail;
                if (!detail || !detail.peerId) return;
                fallbackPathByPeer.set(detail.peerId, Object.assign({}, detail, { updatedAt: Date.now() }));
                if (activePeerId === detail.peerId && !backdrop.hidden) {
                    refreshConnCard(false);
                }
            });
            Events.on('peer-channel-open', e => {
                const peerId = e && e.detail && e.detail.peerId;
                if (peerId && activePeerId === peerId && !backdrop.hidden) {
                    refreshConnCard(true);
                }
            });
            Events.on('peer-renamed', e => {
                const peerId = e && e.detail && e.detail.peerId;
                if (peerId && activePeerId === peerId && !backdrop.hidden) {
                    setTimeout(() => refreshConnCard(false), 0);
                }
            });
            Events.on('conn-mode-switch', e => {
                const sender = e && e.detail && e.detail.sender;
                if (sender && activePeerId === sender && !backdrop.hidden) {
                    setTimeout(() => refreshConnCard(false), 0);
                }
            });
            Events.on('peer-left', e => {
                const peerId = e && e.detail;
                if (peerId) fallbackPathByPeer.delete(peerId);
                if (peerId && activePeerId === peerId) closeConnCard();
            });
            ['peers', 'room-peers-sync'].forEach(evName => {
                Events.on(evName, () => {
                    setTimeout(() => {
                        if (activePeerId && !document.getElementById(activePeerId)) {
                            closeConnCard();
                        }
                    }, 0);
                });
            });
        }

        return {
            open: openConnCard,
            close: closeConnCard,
            refresh: () => refreshConnCard(true),
            get isOpen() { return !backdrop.hidden; },
            get activePeerId() { return activePeerId; },
            get lastViewModel() { return lastViewModel; },
        };
    }

    function initRoomShareCard() {
        const model = getModel();
        const qrDialog = document.getElementById('qrDialog');
        if (!qrDialog || document.getElementById('v3QrCard')) {
            return { getModel: () => null };
        }
        const qrPaper = qrDialog ? qrDialog.querySelector('x-paper') : null;
        const qrImage = document.getElementById('qrImage');
        const qrBg = qrDialog ? qrDialog.querySelector('x-background') : null;
        if (!model || !qrDialog || !qrPaper || !qrImage) {
            return { getModel: () => null };
        }

        qrPaper.classList.add('ux-share-card');

        const metaBar = document.createElement('div');
        metaBar.id = 'uxShareMetaBar';
        metaBar.className = 'ux-share-meta';
        metaBar.innerHTML = [
            '<span id="uxShareMembers" class="ux-share-pill">成员 1/8</span>',
            '<span id="uxShareCountdown" class="ux-share-pill" hidden></span>',
        ].join('');

        const slotsWrap = document.createElement('div');
        slotsWrap.id = 'uxShareCodeSlots';
        slotsWrap.className = 'ux-share-slots';
        slotsWrap.title = '点击复制房间码';

        const qrFrame = document.createElement('div');
        qrFrame.className = 'ux-share-qr-frame';
        qrImage.parentNode.insertBefore(qrFrame, qrImage);
        qrFrame.appendChild(qrImage);

        const actionsBar = document.createElement('div');
        actionsBar.id = 'uxShareActions';
        actionsBar.className = 'ux-share-actions';
        actionsBar.innerHTML = [
            '<button type="button" id="btnShareCopyCode" class="ux-share-btn primary">复制房号</button>',
            '<button type="button" id="btnShareCopyLink" class="ux-share-btn">复制链接</button>',
            '<button type="button" id="btnShareCopyInvite" class="ux-share-btn">复制邀请语</button>',
        ].join('');

        const heading = qrPaper.querySelector('h3');
        if (heading && heading.nextSibling) {
            qrPaper.insertBefore(metaBar, heading.nextSibling);
        } else {
            qrPaper.insertBefore(metaBar, qrPaper.firstChild);
        }
        qrPaper.insertBefore(slotsWrap, qrFrame);
        qrFrame.insertAdjacentElement('afterend', actionsBar);

        const elMembers = document.getElementById('uxShareMembers');
        const elCountdown = document.getElementById('uxShareCountdown');
        const btnCopyCode = document.getElementById('btnShareCopyCode');
        const btnCopyLink = document.getElementById('btnShareCopyLink');
        const btnCopyInvite = document.getElementById('btnShareCopyInvite');

        let tickTimer = null;
        let lastShareVm = null;

        function computeShareVm() {
            const rc = getRoomController();
            const qrCodeText = document.getElementById('qrCodeText');
            const code = (rc && rc._code) || (qrCodeText ? qrCodeText.textContent.trim() : '');
            return model.buildRoomShareViewModel({
                code: code,
                origin: globalScope.location ? globalScope.location.origin : '',
                memberCount: rc ? rc._memberCount : 1,
                maxPeers: rc ? rc._maxPeers : 100,
                expiresAt: rc ? rc._expiresAt : null,
            });
        }

        function renderShareCard() {
            const vm = computeShareVm();
            lastShareVm = vm;
            if (!vm.active) {
                slotsWrap.innerHTML = '';
                elMembers.textContent = vm.memberBadgeText;
                elCountdown.hidden = true;
                return;
            }
            elMembers.textContent = vm.memberBadgeText;
            elMembers.classList.toggle('is-full', vm.memberFull);
            if (vm.remainingText) {
                elCountdown.textContent = '剩余 ' + vm.remainingText;
                elCountdown.dataset.urgency = vm.urgency;
                elCountdown.hidden = false;
            } else {
                elCountdown.hidden = true;
            }
            if (slotsWrap.dataset.code !== vm.code) {
                slotsWrap.dataset.code = vm.code;
                slotsWrap.innerHTML = '';
                vm.codeChars.forEach(ch => {
                    const span = document.createElement('span');
                    span.className = 'ux-share-slot';
                    span.textContent = ch;
                    slotsWrap.appendChild(span);
                });
            }
        }

        function syncShareTimer() {
            const isOpen = qrDialog.hasAttribute('show');
            clearInterval(tickTimer);
            tickTimer = null;
            if (isOpen) {
                renderShareCard();
                tickTimer = setInterval(renderShareCard, SHARE_TICK_MS);
            }
        }

        async function doCopy(kind, triggerBtn) {
            const vm = computeShareVm();
            if (!vm.active) return;
            const payload = kind === 'code' ? vm.code : (kind === 'link' ? vm.shareUrl : vm.inviteText);
            const ok = await copyTextSafe(payload);
            if (ok) {
                flashCopiedButton(triggerBtn, '已复制 ✓');
                notifyUser(kind === 'code' ? ('已复制房间码：' + vm.code) : (kind === 'link' ? '加入链接已复制' : '房间邀请语已复制'));
            } else {
                notifyUser('复制失败，请手动复制房间码：' + vm.code);
            }
        }

        btnCopyCode.addEventListener('click', () => doCopy('code', btnCopyCode));
        btnCopyLink.addEventListener('click', () => doCopy('link', btnCopyLink));
        btnCopyInvite.addEventListener('click', () => doCopy('invite', btnCopyInvite));
        slotsWrap.addEventListener('click', () => doCopy('code', btnCopyCode));

        if (qrBg) {
            qrBg.addEventListener('click', e => {
                if (e.target === qrBg) qrDialog.removeAttribute('show');
            });
        }
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && qrDialog.hasAttribute('show')) {
                e.preventDefault();
                qrDialog.removeAttribute('show');
            }
        });

        if (typeof MutationObserver !== 'undefined') {
            const obs = new MutationObserver(syncShareTimer);
            obs.observe(qrDialog, { attributes: true, attributeFilter: ['show'] });
        }
        if (typeof Events !== 'undefined' && Events && typeof Events.on === 'function') {
            ['room-joined', 'room-members', 'room-left'].forEach(evName => {
                Events.on(evName, () => {
                    if (qrDialog.hasAttribute('show')) setTimeout(renderShareCard, 0);
                });
            });
        }
        syncShareTimer();

        return {
            getModel: () => lastShareVm || computeShareVm(),
            refresh: renderShareCard,
        };
    }

    function initRenamePolish() {
        const model = getModel();
        const dialog = document.getElementById('renameDialog');
        const form = document.getElementById('renameForm');
        const input = document.getElementById('renameInput');
        const confirmBtn = document.getElementById('renameConfirmBtn');
        if (!model || !dialog || !form || !input) {
            return { getModel: () => null };
        }

        dialog.classList.add('ux-rename-dialog');
        input.setAttribute('maxlength', '40');

        let metaRow = form.querySelector('.ux-rename-meta');
        if (!metaRow) {
            metaRow = document.createElement('div');
            metaRow.className = 'ux-rename-meta';
            metaRow.innerHTML = [
                '<span id="uxRenameHelper" class="ux-rename-helper"></span>',
                '<span id="uxRenameCounter" class="ux-rename-counter">0/20</span>',
            ].join('');
            input.insertAdjacentElement('afterend', metaRow);
        }

        let presetsWrap = document.getElementById('uxRenamePresets');
        if (!presetsWrap) {
            presetsWrap = document.createElement('div');
            presetsWrap.id = 'uxRenamePresets';
            presetsWrap.className = 'ux-rename-presets';
            metaRow.insertAdjacentElement('afterend', presetsWrap);
        } else {
            presetsWrap.innerHTML = '';
        }

        const helperEl = document.getElementById('uxRenameHelper');
        const counterEl = document.getElementById('uxRenameCounter');
        let currentAssignedName = '';
        let lastRenameVm = null;

        function readSavedName() {
            try {
                return globalScope.localStorage.getItem(PREFERRED_NAME_KEY) || '';
            } catch (_) {
                return '';
            }
        }

        const presetBtns = model.RENAME_PRESETS.map(label => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ux-rename-chip ux-rename-preset';
            btn.textContent = label;
            btn.dataset.preset = label;
            btn.addEventListener('click', () => {
                input.value = label;
                refreshRenameState();
                input.focus();
            });
            presetsWrap.appendChild(btn);
            return btn;
        });

        function refreshRenameState() {
            const vm = model.evaluateRenameInput(input.value, readSavedName(), currentAssignedName);
            lastRenameVm = vm;
            helperEl.textContent = vm.helperText;
            helperEl.classList.toggle('is-warn', vm.truncated);
            counterEl.textContent = vm.codePoints + '/' + vm.maxCodePoints;
            counterEl.classList.toggle('is-warn', vm.truncated);
            if (confirmBtn) confirmBtn.textContent = vm.actionLabel;
            presetBtns.forEach(btn => {
                btn.classList.toggle('active', vm.value === btn.dataset.preset);
            });
        }

        input.addEventListener('input', refreshRenameState);
        dialog.addEventListener('click', e => {
            if (e.target !== dialog) return;
            const r = dialog.getBoundingClientRect();
            const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
            if (outside && typeof dialog.close === 'function') dialog.close();
        });

        if (typeof MutationObserver !== 'undefined') {
            const obs = new MutationObserver(() => {
                if (dialog.hasAttribute('open')) {
                    setTimeout(refreshRenameState, 0);
                }
            });
            obs.observe(dialog, { attributes: true, attributeFilter: ['open'] });
        }

        if (typeof Events !== 'undefined' && Events && typeof Events.on === 'function') {
            Events.on('display-name', e => {
                const msg = e && e.detail && e.detail.message;
                if (msg && msg.displayName) currentAssignedName = msg.displayName;
                if (dialog.hasAttribute('open')) refreshRenameState();
            });
        }

        refreshRenameState();
        return {
            getModel: () => lastRenameVm,
            refresh: refreshRenameState,
        };
    }

    function boot() {
        patchRoomRenameSave();
        const connCtrl = createConnInsightController();
        const shareCtrl = initRoomShareCard();
        const renameCtrl = initRenamePolish();

        globalScope.__uxConnCardReady = !!connCtrl;
        globalScope.__uxConnCard = {
            open: peerId => connCtrl && connCtrl.open(peerId),
            close: () => connCtrl && connCtrl.close(),
            refresh: () => connCtrl && connCtrl.refresh(),
            get isOpen() { return !!(connCtrl && connCtrl.isOpen); },
            get activePeerId() { return connCtrl ? connCtrl.activePeerId : null; },
            get lastViewModel() { return connCtrl ? connCtrl.lastViewModel : null; },
            get roomShareModel() { return shareCtrl ? shareCtrl.getModel() : null; },
            get renameModel() { return renameCtrl ? renameCtrl.getModel() : null; },
        };
    }

    patchRoomRenameSave();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})(typeof window !== 'undefined' ? window : globalThis);
