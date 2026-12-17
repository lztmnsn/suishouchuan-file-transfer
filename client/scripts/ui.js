/*
 * 随手传（Suishouchuan）界面交互模块
 * Modified by 网工2402第五组 on 2026-11-30
 * Based on Snapdrop (commit f88d46e, GPL-3.0 License)
 * Changes: 全量中文化；房间码栏与二维码；连接路径徽章；传输状态条与取消按钮；
 *          微信/QQ 内置浏览器引导；版本号读取；链接补协议（修复 D-14）
 */

const $ = query => document.getElementById(query);
const $$ = query => document.body.querySelector(query);
const isURL = text => /^((https?:\/\/|www)[^\s]+)/g.test(text.toLowerCase());
window.isDownloadSupported = (typeof document.createElement('a').download !== 'undefined');
window.isProductionEnvironment = !window.location.host.startsWith('localhost');
window.iOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

const PATH_LABELS = {
    lan: '局域网直连',
    wan: '公网直连',
    relay: '服务器中转',
};

// 显示本机名称
Events.on('display-name', e => {
    const me = e.detail.message;
    const $displayName = $('displayName');
    if ($displayName) {
        $displayName.textContent = me.displayName;
        $displayName.title = me.deviceName || me.displayName;
    }
});

class PeersUI {

    constructor() {
        Events.on('peer-joined', e => this._onPeerJoined(e.detail));
        Events.on('peer-left', e => this._onPeerLeft(e.detail));
        Events.on('peer-renamed', e => this._onPeerRenamed(e.detail));
        Events.on('peers', e => this._onPeers(e.detail));
        Events.on('room-peers-sync', e => this._onRoomPeersSync(e.detail));
        Events.on('transfer-notify', e => this._onTransferNotify(e.detail));
        Events.on('file-progress', e => this._onFileProgress(e.detail));
        Events.on('connection-path', e => this._onConnectionPath(e.detail));
        Events.on('paste', e => this._onPaste(e));
    
        // M7_LARGE_ROOM_UI: 超过 10 台设备自动激活大教室模式（房主置顶+搜索过滤+紧凑网格）
        this._ownerPeerId = null;
        this._searchQuery = '';
        this._largeRoomThreshold = 10;
        Events.on('room-owner-changed', e => {
            this._ownerPeerId = e.detail ? (e.detail.ownerPeerId || null) : null;
            this._syncLargeRoomUi();
        });
        Events.on('room-joined', e => {
            if (e.detail && Object.prototype.hasOwnProperty.call(e.detail, 'ownerPeerId')) {
                this._ownerPeerId = e.detail.ownerPeerId || null;
                this._syncLargeRoomUi();
            }
        });
        Events.on('room-members', e => {
            if (e.detail && Object.prototype.hasOwnProperty.call(e.detail, 'ownerPeerId')) {
                this._ownerPeerId = e.detail.ownerPeerId || null;
                this._syncLargeRoomUi();
            }
        });
        Events.on('room-left', () => {
            this._ownerPeerId = null;
            this._syncLargeRoomUi();
        });
        this._bindLargeRoomSearch();
    }

    _onPeerJoined(peer) {
        if ($(peer.id)) return;
        const peerUI = new PeerUI(peer);
        $$('x-peers').appendChild(peerUI.$el);
        // 背景波浪动画保持连续（用户 12-02：连上设备后动效不要停）
    
        if (peer && peer.isOwner) this._ownerPeerId = peer.id;
        this._syncLargeRoomUi();
    }

    _onPeers(peers) {
        this._clearPeers();
        peers.forEach(peer => this._onPeerJoined(peer));
    
        if (Array.isArray(peers)) {
            const ownerObj = peers.find(p => p && p.isOwner);
            if (ownerObj) this._ownerPeerId = ownerObj.id;
        }
        this._syncLargeRoomUi();
    }

    /**
     * 房间成员差量同步：已有的设备节点原样保留（零闪烁），
     * 新成员补渲染，不在新列表里的旧成员移除（零幽灵设备）。
     */
    _onRoomPeersSync(peers) {
        const nextIds = new Set(peers.map(p => p.id));
        document.querySelectorAll('x-peer').forEach(el => {
            if (!nextIds.has(el.id)) el.remove();
        });
        peers.forEach(peer => this._onPeerJoined(peer));
    
        if (Array.isArray(peers)) {
            const ownerObj = peers.find(p => p && p.isOwner);
            if (ownerObj) this._ownerPeerId = ownerObj.id;
        }
        this._syncLargeRoomUi();
    }

    /**
     * 建连预通知：接收端在数据通道打通前就能看到发送意图。
     */
    _onTransferNotify(data) {
        if (!data) return;
        if (data.stage === 'connecting') {
            const name = data.fileName ? '「' + data.fileName + '」' : '文件';
            const size = data.fileSize ? '（' + window.PathUtils.formatBytes(data.fileSize) + '）' : '';
            Events.fire('notify-user', '对方正在建立连接，准备发送' + name + size + '…');
        } else if (data.stage === 'failed') {
            Events.fire('notify-user', '文件连接建立失败，请确认双方网络畅通后重试');
        }
    }

    _onPeerLeft(peerId) {
        const $peer = $(peerId);
        if (!$peer) return;
        $peer.remove();
    
        this._syncLargeRoomUi();
    }

    /**
     * 同房设备改名：只用 textContent 即时刷新，防止名称注入 HTML。
     */
    _onPeerRenamed(data) {
        if (!data || !data.peerId || !data.name) return;
        const $peer = $(data.peerId);
        if (!$peer) return;
        const nameEl = $peer.querySelector('.name');
        if (nameEl) nameEl.textContent = data.name.displayName || '';
        // 同步内存对象，避免后续重渲染回退到旧名
        if ($peer.ui && $peer.ui._peer && $peer.ui._peer.name) {
            $peer.ui._peer.name.displayName = data.name.displayName || '';
            if (data.name.deviceName) $peer.ui._peer.name.deviceName = data.name.deviceName;
        }
    
        this._syncLargeRoomUi();
    }

    _onFileProgress(progress) {
        const peerId = progress.sender || progress.recipient;
        const $peer = $(peerId);
        if (!$peer) return;
        $peer.ui.setProgress(progress.progress, { reset: !!progress.reset });
    }

    _onConnectionPath(detail) {
        const $peer = $(detail.peerId);
        if (!$peer || !$peer.ui) return;
        $peer.ui.setPath(detail);
    }

    _clearPeers() {
        $$('x-peers').innerHTML = '';
    }

    _onPaste(e) {
        const files = e.clipboardData.files || e.clipboardData.items
            .filter(i => i.type.indexOf('image') > -1)
            .map(i => i.getAsFile());
        const peers = document.querySelectorAll('x-peer');
        if (files.length > 0 && peers.length === 1) {
            Events.fire('files-selected', {
                files: files,
                to: $$('x-peer').id,
            });
        } else if (files.length > 0 && peers.length > 1) {
            Events.fire('notify-user', '当前有多台设备，请先点选要发送到的设备');
        }
    }

    _bindLargeRoomSearch() {
        const input = document.getElementById('v2PeerSearchInput');
        const clearBtn = document.getElementById('v2PeerSearchClear');
        if (input && !input._m7Bound) {
            input._m7Bound = true;
            input.addEventListener('input', () => {
                this._searchQuery = String(input.value || '').trim().toLowerCase();
                this._syncLargeRoomUi();
            });
        }
        if (clearBtn && !clearBtn._m7Bound) {
            clearBtn._m7Bound = true;
            clearBtn.addEventListener('click', () => {
                this._searchQuery = '';
                if (input) {
                    input.value = '';
                    input.focus();
                }
                this._syncLargeRoomUi();
            });
        }
    }

    _syncLargeRoomUi() {
        const container = $$('x-peers');
        if (!container) return;
        const nodes = Array.from(container.querySelectorAll('x-peer'));
        const total = nodes.length;
        const isLarge = total > this._largeRoomThreshold;
        document.body.classList.toggle('v2-large-room', isLarge);

        const searchBar = document.getElementById('v2RoomSearchBar');
        const input = document.getElementById('v2PeerSearchInput');
        const countEl = document.getElementById('v2PeerSearchCount');
        const clearBtn = document.getElementById('v2PeerSearchClear');

        if (searchBar) searchBar.hidden = !isLarge;
        if (!isLarge && this._searchQuery) {
            this._searchQuery = '';
            if (input) input.value = '';
        }

        let ownerNode = null;
        let matched = 0;
        const q = isLarge ? this._searchQuery : '';

        nodes.forEach(el => {
            const isOwner = Boolean(this._ownerPeerId && el.id === this._ownerPeerId);
            el.dataset.isOwner = isOwner ? 'true' : 'false';
            el.classList.toggle('v2-peer-owner', isOwner);
            if (isOwner) ownerNode = el;

            if (!q) {
                el.classList.remove('v2-peer-filtered-out');
                matched++;
            } else {
                const nameEl = el.querySelector('.name');
                const devEl = el.querySelector('.device-name');
                const hay = (
                    (nameEl ? nameEl.textContent : '') + ' ' +
                    (devEl ? devEl.textContent : '') + ' ' +
                    ((el.dataset && el.dataset.deviceName) ? el.dataset.deviceName : '') + ' ' +
                    (el.id || '')
                ).toLowerCase();
                const hit = hay.indexOf(q) !== -1;
                el.classList.toggle('v2-peer-filtered-out', !hit);
                if (hit) matched++;
            }
        });

        if (ownerNode && container.firstElementChild !== ownerNode) {
            container.insertBefore(ownerNode, container.firstElementChild);
        }

        if (countEl) {
            if (!q) countEl.textContent = '共 ' + total + ' 台设备';
            else if (matched === 0) countEl.textContent = '未找到匹配设备 (0 / ' + total + ')';
            else countEl.textContent = '匹配 ' + matched + ' / ' + total + ' 台';
        }
        if (clearBtn) clearBtn.hidden = !q;
    }
}

class PeerUI {

    html() {
        return `
            <span class="v3-peer-check" aria-hidden="true">
                <svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>
            </span>
            <label class="column center" title="点击发送文件或文字">
                <input type="file" multiple>
                <div class="v2-peer-avatar">
                    <x-icon shadow="1">
                        <svg class="icon"><use xlink:href="#"/></svg>
                    </x-icon>
                    <div class="progress">
                      <div class="circle"></div>
                      <div class="circle right"></div>
                    </div>
                </div>
                <div class="v2-peer-name-row">
                    <div class="name font-subheading"></div><span class="v2-owner-badge" aria-label="房主">房主</span>
                </div>
            </label>`;
    }

    constructor(peer) {
        this._peer = peer;
        this._initDom();
        this._bindListeners(this.$el);
    }

    _initDom() {
        const el = document.createElement('x-peer');
        el.id = this._peer.id;
        el.innerHTML = this.html();
        el.ui = this;
        el.querySelector('svg use').setAttribute('xlink:href', this._icon());
        el.querySelector('.name').textContent = this._displayName();
        if (!el.dataset) el.dataset = {};
        el.dataset.deviceName = this._deviceName() || '';
        el.dataset.peerStatus = this._sourceLabel() || '';
        el.dataset.pathMode = 'auto';
        this.$el = el;
        this.$progress = el.querySelector('.progress');
        this.$path = null;
    }

    _bindListeners(el) {
        el.querySelector('input').addEventListener('change', e => this._onFilesSelected(e));
        const pathModeEl = el.querySelector('.path-mode');
        if (pathModeEl) {
            pathModeEl.addEventListener('change', e => {
                el.dataset.pathMode = e.target.value;
                Events.fire('conn-mode-change', { peerId: this._peer.id, mode: e.target.value });
            });
        }
        el.addEventListener('drop', e => this._onDrop(e));
        el.addEventListener('dragend', e => this._onDragEnd(e));
        el.addEventListener('dragleave', e => this._onDragEnd(e));
        el.addEventListener('dragover', e => this._onDragOver(e));
        // send text on desktop right click (long-press reserved for V3 multi-select)
        el.addEventListener('contextmenu', e => this._onRightClick(e));
        Events.on('dragover', e => e.preventDefault());
        Events.on('drop', e => e.preventDefault());
    }

    _displayName() {
        return this._peer.name.displayName;
    }

    _deviceName() {
        return this._peer.name.deviceName;
    }

    _sourceLabel() {
        return this._peer.source === 'code' ? '来自房间码' : '';
    }

    _icon() {
        const device = this._peer.name.device || this._peer.name;
        if (device.type === 'mobile') return '#phone-iphone';
        if (device.type === 'tablet') return '#tablet-mac';
        return '#desktop-mac';
    }

    _onFilesSelected(e) {
        const $input = e.target;
        const files = $input.files;
        Events.fire('files-selected', {
            files: files,
            to: this._peer.id,
        });
        $input.value = null;
    }

    beginTransferVisual() {
        this._txGen = (this._txGen || 0) + 1;
        this._txDoneGen = -1;
        this.$el.removeAttribute('transfer');
        this._applyRingProgress(0);
    }

    _applyRingProgress(progress) {
        if (progress > 0.5) {
            this.$progress.classList.add('over50');
        } else {
            this.$progress.classList.remove('over50');
        }
        this.$progress.style.setProperty('--progress', `rotate(${360 * progress}deg)`);
    }

    setProgress(progress, opts = {}) {
        const curGen = this._txGen || 0;
        if (opts.reset || progress >= 1) {
            this._txDoneGen = curGen;
            this.$el.removeAttribute('transfer');
            this._applyRingProgress(0);
            return;
        }
        if (this._txDoneGen === curGen) return;
        if (progress > 0 && !this.$el.hasAttribute('transfer')) {
            this.$el.setAttribute('transfer', '1');
        }
        this._applyRingProgress(progress);
    }

    /**
     * 更新连接路径徽章：颜色区分局域网直连、公网直连、服务器中转。
     */
    setPath(detail) {
        if (detail && detail.idleReleased) {
            this.$el.dataset.pathType = 'unknown';
            this.$el.dataset.pathText = '';
            this.$el.dataset.pathMode = 'unknown';
            const dot = this.$el.querySelector('.v2-status-dot');
            if (dot) dot.dataset.mode = 'unknown';
            return;
        }
        if (!detail || !detail.mode || detail.mode === 'unknown') {
            this.$el.dataset.pathType = 'unknown';
            this.$el.dataset.pathText = '';
            return;
        }
        const label = detail.label || PATH_LABELS[detail.mode] || '已连接';
        const text = label + (detail.rttMs != null ? ' · ' + detail.rttMs + ' ms' : '')
            + (detail.protocol ? ' · ' + detail.protocol : '');
        this._pathDetail = detail;
        this.$el.dataset.pathType = detail.mode;
        this.$el.dataset.pathText = text;
        if (!this._pathNotified) {
            this._pathNotified = true;
        }
    }

    _onDrop(e) {
        e.preventDefault();
        const files = e.dataTransfer.files;
        Events.fire('files-selected', {
            files: files,
            to: this._peer.id,
        });
        this._onDragEnd();
    }

    _onDragOver() {
        this.$el.setAttribute('drop', 1);
    }

    _onDragEnd() {
        this.$el.removeAttribute('drop');
    }

    _onRightClick(e) {
        e.preventDefault();
        Events.fire('text-recipient', this._peer.id);
    }

    _onTouchStart(e) {
        this._touchStart = Date.now();
        this._touchTimer = setTimeout(_ => this._onTouchEnd(), 610);
    }

    _onTouchEnd(e) {
        if (Date.now() - this._touchStart < 500) {
            clearTimeout(this._touchTimer);
        } else {
            if (e) e.preventDefault();
            Events.fire('text-recipient', this._peer.id);
        }
    }
}

class TransferBar {
    /* M2_TRANSFERBAR_MULTI */
    constructor() {
        this.$bar = $('transferBar');
        this.$name = $('transferName');
        this.$rate = $('transferRate');
        this.$fill = $('transferProgressFill');
        this.$cancel = $('btnCancelTransfer');
        this.$retry = $('btnRetryTransfer');
        this.$foregroundHint = $('transferForegroundHint');
        this._peerId = null;
        this._retryPeerId = null;
        this._activePeers = new Set();
        this.$cancel.addEventListener('click', () => {
            const peer = window.peersManager && window.peersManager.peers[this._peerId];
            if (peer && peer.cancelTransfer) peer.cancelTransfer();
        });
        this.$retry.addEventListener('click', () => {
            const peerId = this._retryPeerId;
            if (!peerId || this.$retry.disabled) return;
            const peer = window.peersManager && window.peersManager.peers[peerId];
            if (!peer || typeof peer.retryLastFile !== 'function') return;
            this.$retry.disabled = true;
            this.$retry.textContent = '重连重发中…';
            if (!peer.retryLastFile()) {
                this.$retry.disabled = false;
                this.$retry.textContent = '重试';
            }
        });
        Events.on('transfer-state', e => this._onState(e.detail));
        Events.on('transfer-progress', e => this._onProgress(e.detail));
        Events.on('transfer-reset', e => this._onReset(e.detail));
        Events.on('peer-left', e => {
            if (e.detail) {
                this._activePeers.delete(e.detail);
                if (this.$foregroundHint && this._activePeers.size === 0) this.$foregroundHint.hidden = true;
            }
        });
    }

    _useV2Dock() {
        return Boolean(document.getElementById('v2TransferDock'));
    }

    _onState(detail) {
        if (!detail) return;
        if (detail.state === 'sending' || detail.state === 'receiving') {
            const $peer = $(detail.peerId);
            if ($peer && $peer.ui) $peer.ui.beginTransferVisual();
            this._activePeers.add(detail.peerId);
            this._peerId = detail.peerId;
            this._retryPeerId = null;
            if (this.$foregroundHint) this.$foregroundHint.hidden = false;
            if (this._useV2Dock()) {
                this.$bar.hidden = true;
                return;
            }
            this.$bar.hidden = false;
            this.$name.textContent = (detail.state === 'sending' ? '正在发送 ' : '正在接收 ') + (detail.name || '');
            this.$fill.style.width = '0%';
            this.$cancel.hidden = detail.state !== 'sending';
            this.$retry.hidden = true;
            this.$retry.disabled = false;
            this.$retry.textContent = '重试';
        } else if (detail.state === 'idle') {
            this._activePeers.delete(detail.peerId);
            if (this.$foregroundHint && this._activePeers.size === 0) this.$foregroundHint.hidden = true;
            if (this._useV2Dock()) {
                this.$bar.hidden = true;
                return;
            }
            if (detail.retryable && detail.peerId) {
                this._retryPeerId = detail.peerId;
                this.$name.textContent = '传输已中断';
                this.$rate.textContent = detail.reason || '';
                this.$fill.style.width = '0%';
                this.$cancel.hidden = true;
                this.$retry.hidden = false;
                this.$retry.disabled = false;
                this.$retry.textContent = '重试';
                this.$bar.hidden = false;
            } else if (this._activePeers.size === 0) {
                this.$retry.hidden = true;
                this.$bar.hidden = true;
            }
        }
    }

    _onProgress(detail) {
        if (this._useV2Dock()) return;
        if (detail.peerId !== this._peerId) return;
        const percent = detail.total ? Math.min(100, detail.sent / detail.total * 100) : 0;
        this.$fill.style.width = percent.toFixed(1) + '%';
        const rate = detail.bps >= 1024 ? window.PathUtils.formatRate(detail.bps) : '计算中…';
        const eta = detail.etaSec ? ' · 约 ' + detail.etaSec + ' 秒' : '';
        this.$rate.textContent = window.PathUtils.formatBytes(detail.sent) + ' / '
            + window.PathUtils.formatBytes(detail.total) + ' · ' + rate + eta;
    }

    _onReset(detail) {
        if (!detail) return;
        const $peer = $(detail.peerId);
        if ($peer && $peer.ui) $peer.ui.setProgress(0, { reset: true });
        this._activePeers.delete(detail.peerId);
        if (this.$foregroundHint && this._activePeers.size === 0) this.$foregroundHint.hidden = true;
        if (this._useV2Dock()) {
            this.$bar.hidden = true;
            return;
        }
        if (detail.peerId === this._peerId && !detail.retryable && this._activePeers.size === 0) {
            this.$retry.hidden = true;
            this.$bar.hidden = true;
            this._peerId = null;
        }
    }
}

class Dialog {
    constructor(id) {
        this.$el = $(id);
        this.$el.querySelectorAll('[close]').forEach(el => el.addEventListener('click', e => this.hide()));
        this.$autoFocus = this.$el.querySelector('[autofocus]');
    }

    show() {
        this.$el.setAttribute('show', 1);
        if (this.$autoFocus) this.$autoFocus.focus();
    }

    hide() {
        this.$el.removeAttribute('show');
        document.activeElement.blur();
        window.blur();
    }
}

/**
 * MIME 推断（D3）：优先信任非 SVG 的 image/*，否则按扩展名映射；
 * SVG 一律排除在可预览范围外，避免脚本注入。
 */
function inferMime(name, mime) {
    const m = String(mime || '').split(';')[0].trim().toLowerCase();
    if (m && m.split('/')[0] === 'image' && m !== 'image/svg+xml') return m;
    const match = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    const map = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
        webp: 'image/webp', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif',
    };
    if (match && map[match[1]]) return map[match[1]];
    return m || 'application/octet-stream';
}
window.inferMime = inferMime;

class ReceiveDialog extends Dialog {

    constructor() {
        super('receiveDialog');
        Events.on('file-received', e => {
            this._nextFile(e.detail);
            window.blop.play();
        });
        this._filesQueue = [];
        this._objectUrl = null;
        this._previewSeq = 0;
    }

    _nextFile(nextFile) {
        if (nextFile) this._filesQueue.push(nextFile);
        this._syncQueueBadge();
        if (this._busy) return;
        this._busy = true;
        const file = this._filesQueue.shift();
        this._syncQueueBadge();
        this._displayFile(file);
    }

    _syncQueueBadge() {
        const qCount = this._filesQueue ? this._filesQueue.length : 0;
        let qBadge = this.$el.querySelector('.v2-rx-queue-badge');
        if (qCount > 0) {
            if (!qBadge) {
                qBadge = document.createElement('div');
                qBadge.className = 'v2-rx-queue-badge';
                const paper = this.$el.querySelector('x-paper') || this.$el;
                paper.insertBefore(qBadge, paper.firstChild);
            }
            qBadge.textContent = '队列中还有 ' + qCount + ' 个并发文件待处理';
            qBadge.hidden = false;
        } else if (qBadge) {
            qBadge.hidden = true;
        }
    }

    _dequeueFile() {
        if (!this._filesQueue.length) {
            this._busy = false;
            return;
        }
        setTimeout(_ => {
            this._busy = false;
            this._nextFile();
        }, 300);
    }

    /**
     * 仅在弹窗关闭或下一次文件到达时释放 ObjectURL，保证打开期间 #download 始终可用（A-07）。
     */
    _releaseObjectUrl(isLargeOrOpfs) {
        const url = this._objectUrl;
        this._objectUrl = null;
        if (!url) return;
        // M3: 大文件/OPFS 磁盘快照由浏览器异步流式拷贝，延长 ObjectURL 存活时间避免下载截断
        const delayMs = isLargeOrOpfs ? 60000 : 1000;
        setTimeout(() => {
            try { URL.revokeObjectURL(url); } catch (e) {}
        }, delayMs);
    }

    _setupDirectSaveButton(file) {
        // V3.0 零选择哲学：合并为唯一「保存」按钮，>=64 MiB 大文件桌面自动流式直存硬盘，<64 MiB 一键标准下载
        const $a = this.$el.querySelector('#download');
        if (!$a) return;
        const LARGE_PICKER_THRESHOLD = 64 * 1024 * 1024;
        const isLarge = !!(file && file.size >= LARGE_PICKER_THRESHOLD);
        const canDirect = isLarge && typeof window.showSaveFilePicker === 'function' && window.isSecureContext !== false && file && file.blob;
        $a.textContent = '保存';
        if ($a.dataset) $a.dataset.saving = '0';

        $a.onclick = (ev) => {
            if ($a.dataset && $a.dataset.saving === '1') {
                ev.preventDefault();
                return;
            }
            if (!canDirect) {
                this._releaseObjectUrl(isLarge || !!(file && file.opfsTempName));
                setTimeout(() => {
                    if (this.$el && this.$el.hasAttribute('show')) this.hide();
                }, 0);
                return;
            }
            ev.preventDefault();
            if ($a.dataset) $a.dataset.saving = '1';
            $a.textContent = '正在保存…';
            // 同步首步触发 showSaveFilePicker 以保住 Transient User Activation
            const pickerPromise = window.showSaveFilePicker({ suggestedName: file.name || 'download.bin' });
            pickerPromise.then(async (handle) => {
                const writable = await handle.createWritable();
                if (file.blob && typeof file.blob.stream === 'function') {
                    await file.blob.stream().pipeTo(writable);
                } else {
                    await writable.write(file.blob);
                    await writable.close();
                }
                if (typeof file.releaseTempFile === 'function') {
                    await file.releaseTempFile();
                }
                Events.fire('notify-user', `已保存：${file.name}`);
                if ($a.dataset) $a.dataset.saving = '0';
                $a.textContent = '保存';
                this.hide();
            }).catch((err) => {
                if ($a.dataset) $a.dataset.saving = '0';
                $a.textContent = '保存';
                if (err && err.name === 'AbortError') return;
                // 降级为标准浏览器下载（如无头或权限受限环境）
                $a.onclick = null;
                this._releaseObjectUrl(true);
                $a.click();
                setTimeout(() => {
                    if (this.$el && this.$el.hasAttribute('show')) this.hide();
                }, 0);
            });
        };
    }

    _displayFile(file) {
        const $a = this.$el.querySelector('#download');
        const rawMime = String(file.mime || '').split(';')[0].trim().toLowerCase();
        const isSvg = rawMime === 'image/svg+xml' || /\.svg$/i.test(String(file.name || ''));
        const isLargeOrOpfs = !!(file && (file.size >= 64 * 1024 * 1024 || file.opfsTempName));
        this._releaseObjectUrl(isLargeOrOpfs);
        // SVG 下载 Blob 强制降级为 application/octet-stream，禁止浏览器内联执行脚本（B-03）
        const downloadBlob = isSvg ? new Blob([file.blob], { type: 'application/octet-stream' }) : file.blob;
        this._objectUrl = URL.createObjectURL(downloadBlob);
        $a.href = this._objectUrl;
        $a.download = file.name;
        $a.onclick = null;

        if (this._autoDownload()) {
            /* M4_AUTODOWNLOAD_DEQUEUE */
            $a.click();
            this._releaseObjectUrl(isLargeOrOpfs);
            if (this._filesQueue && this._filesQueue.length > 0) {
                setTimeout(() => {
                    try { this._dequeueFile(); } catch (_) {}
                }, 260);
            } else {
                this._busy = false;
            }
            return;
        }

        const mime = inferMime(file.name, file.mime);
        const isImage = mime.split('/')[0] === 'image' && !isSvg;
        const $preview = this.$el.querySelector('.preview');
        const $img = this.$el.querySelector('#img-preview');
        const $fallback = this.$el.querySelector('#preview-fallback');
        const seq = ++this._previewSeq;
        $img.onload = null;
        $img.onerror = null;
        if (isImage) {
            $preview.style.visibility = 'inherit';
            $fallback.hidden = true;
            $img.hidden = false;
            // 接收端二次校验缩略图，防直接注入（A-07）
            const thumb = (typeof file.thumb === 'string' &&
                /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1,14000}$/.test(file.thumb)) ? file.thumb : '';
            $img.src = thumb || this._objectUrl;
            const fail = () => {
                if (seq !== this._previewSeq) return;
                $img.hidden = true;
                $fallback.hidden = false;
                $fallback.textContent = '暂不支持预览此图片格式（' + mime + '），请点击「保存」查看';
            };
            $img.onerror = fail;
            if (typeof $img.decode === 'function') {
                $img.decode().catch(fail);
            }
        } else {
            $preview.style.visibility = 'hidden';
            $img.removeAttribute('src');
        }

        this.$el.querySelector('#fileName').textContent = file.name;
        this.$el.querySelector('#fileSize').textContent = this._formatFileSize(file.size);
        this.show();

        // V3.0 智能单钮保存（<64 MiB 一键下载 / >=64 MiB 桌面自动流式直存硬盘）
        this._setupDirectSaveButton(file);

        if (window.isDownloadSupported) return;
        // M3: 严禁对大文件调用 FileReader.readAsDataURL() 引发移动端 OOM（上限 16 MiB）
        const MAX_DATA_URL_FALLBACK_BYTES = 16 * 1024 * 1024;
        $a.target = '_blank';
        if ((file.size || (file.blob && file.blob.size) || 0) <= MAX_DATA_URL_FALLBACK_BYTES) {
            const reader = new FileReader();
            reader.onload = e => $a.href = reader.result;
            reader.readAsDataURL(file.blob);
        } else {
            Events.fire('notify-user', '大文件已通过安全流链接就绪，请点击保存按钮下载');
        }
    }

    _formatFileSize(bytes) {
        return window.PathUtils.formatBytes(bytes);
    }

    hide() {
        this.$el.querySelector('.preview').style.visibility = 'hidden';
        this.$el.querySelector('#img-preview').removeAttribute('src');
        this.$el.querySelector('#preview-fallback').hidden = true;
        this._releaseObjectUrl();
        super.hide();
        this._dequeueFile();
    }

    _autoDownload() {
        return !this.$el.querySelector('#autoDownload').checked;
    }
}

class SendTextDialog extends Dialog {
    constructor() {
        super('sendTextDialog');
        Events.on('text-recipient', e => this._onRecipient(e.detail));
        this.$text = this.$el.querySelector('#textInput');
        const button = this.$el.querySelector('form');
        button.addEventListener('submit', e => this._send(e));
    }

    _onRecipient(recipient) {
        this._recipient = recipient;
        this._handleShareTargetText();
        this.show();

        const range = document.createRange();
        const sel = window.getSelection();
        range.selectNodeContents(this.$text);
        sel.removeAllRanges();
        sel.addRange(range);
    }

    _handleShareTargetText() {
        if (!window.shareTargetText) return;
        this.$text.textContent = window.shareTargetText;
        window.shareTargetText = '';
    }

    _send(e) {
        e.preventDefault();
        Events.fire('send-text', {
            to: this._recipient,
            text: this.$text.innerText,
        });
    }
}

class ReceiveTextDialog extends Dialog {
    constructor() {
        super('receiveTextDialog');
        Events.on('text-received', e => this._onText(e.detail));
        this.$text = this.$el.querySelector('#text');
        const $copy = this.$el.querySelector('#copy');
        $copy.addEventListener('click', _ => this._onCopy());
    }

    _onText(e) {
        this.$text.innerHTML = '';
        const text = e.text;
        if (isURL(text)) {
            const $a = document.createElement('a');
            const href = text.toLowerCase().startsWith('www') ? 'https://' + text : text;
            $a.href = href;
            $a.target = '_blank';
            $a.textContent = text;
            this.$text.appendChild($a);
        } else {
            this.$text.textContent = text;
        }
        this.show();
        window.blop.play();
    }

    async _onCopy() {
        try {
            await navigator.clipboard.writeText(this.$text.textContent);
            Events.fire('notify-user', '已复制到剪贴板');
        } catch (e) {
            Events.fire('notify-user', '复制失败，请手动选择文字');
        }
    }
}

class Toast extends Dialog {
    constructor() {
        super('toast');
        Events.on('notify-user', e => this._onNotify(e.detail));
    }

    _onNotify(message) {
        this.$el.textContent = message;
        this.show();
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(_ => this.hide(), 3000);
    }
}

class Notifications {
    /* M2_NOTIFICATIONS_V2 */
    constructor() {
        this.$button = $('notification');
        if (this.$button) {
            this.$button.addEventListener('click', (e) => {
                e.preventDefault();
                this._requestPermission();
            });
            if (('Notification' in window) && Notification.permission !== 'granted') {
                this.$button.removeAttribute('hidden');
            }
        }
        Events.on('text-received', (e) => this._messageNotification(e.detail.text));
        Events.on('file-received', (e) => this._downloadNotification(e.detail.name));
    }

    _center() {
        return window.v2NotificationCenter || null;
    }

    async _requestPermission() {
        const c = this._center();
        if (c) {
            const perm = await c.requestPermission();
            if (perm === 'granted' && this.$button) this.$button.setAttribute('hidden', '');
            return perm;
        }
        return 'unsupported';
    }

    _notify(message, body, opts) {
        const c = this._center();
        if (c) {
            return c.notify(message, body || '', opts || {});
        }
        Events.fire('notify-user', body ? (message + ' · ' + body) : message);
        return Promise.resolve({ delivered: 'toast' });
    }

    _messageNotification(message) {
        if (document.visibilityState !== 'visible') {
            if (typeof isURL === 'function' && isURL(message)) {
                this._notify('收到链接', message, { tag: 'suishouchuan-text' });
            } else {
                this._notify('收到文字消息', String(message || '').slice(0, 80), { tag: 'suishouchuan-text' });
            }
        }
    }

    _downloadNotification(fileName) {
        if (document.visibilityState !== 'visible') {
            this._notify('收到文件', fileName || '新文件', { tag: 'suishouchuan-file' });
        }
    }
}

class NetworkStatusUI {

    constructor() {
        window.addEventListener('offline', e => this._showOfflineMessage(), false);
        window.addEventListener('online', e => this._showOnlineMessage(), false);
        if (!navigator.onLine) this._showOfflineMessage();
    }

    _showOfflineMessage() {
        Events.fire('notify-user', '网络已断开');
    }

    _showOnlineMessage() {
        Events.fire('notify-user', '网络已恢复');
    }
}

/**
 * 微信、QQ 内置浏览器与不支持点对点传输的环境提示。
 */
class BrowserHint {

    constructor() {
        const ua = navigator.userAgent;
        if (/MicroMessenger/i.test(ua) || /QQ\//i.test(ua)) {
            this._show('当前处于微信或 QQ 内置浏览器，文件可能无法下载。请点击右上角菜单，选择「在浏览器打开」。');
        } else if (typeof RTCPeerConnection === 'undefined') {
            this._show('当前浏览器不支持点对点传输，请升级到新版 Chrome、Edge、Safari 或 Firefox。');
        }
    }

    _show(text) {
        const $hint = document.getElementById('browserHint');
        if (!$hint) return;
        $hint.textContent = text;
        $hint.hidden = false;
    }
}

class WebShareTargetUI {
    constructor() {
        const parsedUrl = new URL(window.location);
        const title = parsedUrl.searchParams.get('title');
        const text = parsedUrl.searchParams.get('text');
        const url = parsedUrl.searchParams.get('url');

        let shareTargetText = title ? title : '';
        shareTargetText += text ? (shareTargetText ? ' ' + text : text) : '';
        if (url) shareTargetText = url;

        if (!shareTargetText) return;
        window.shareTargetText = shareTargetText;
        history.pushState({}, 'URL Rewrite', '/');
        console.log('共享目标文字已接收');
    }
}

class Snapdrop {
    constructor() {
        const server = new ServerConnection();
        window.serverConnection = server;
        const peers = new PeersManager(server);
        window.peersManager = peers;
        const peersUI = new PeersUI();
        window.peersUI = peersUI;
        Events.on('load', e => {
            const receiveDialog = new ReceiveDialog();
            const sendTextDialog = new SendTextDialog();
            const receiveTextDialog = new ReceiveTextDialog();
            const toast = new Toast();
            const notifications = new Notifications();
            const networkStatusUI = new NetworkStatusUI();
            const webShareTargetUI = new WebShareTargetUI();
            const browserHint = new BrowserHint();
            const transferBar = new TransferBar();
            window.roomController = new RoomController();
            window.qrScanner = new QrScanner();
            fetch('/health').then(r => r.json()).then(data => {
                const $v = document.getElementById('appVersion');
                if ($v && data && data.version) $v.textContent = data.version;
                const $aboutVer = document.getElementById('v3AboutVersion');
                if ($aboutVer && data && data.version) $aboutVer.textContent = data.version;
            }).catch(() => {});
        });
    }
}

const snapdrop = new Snapdrop();

if ('serviceWorker' in navigator && navigator.serviceWorker &&
    typeof navigator.serviceWorker.register === 'function') {
    navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' })
        .then(registration => {
            if (!registration || typeof registration.addEventListener !== 'function') return;
            window.serviceWorker = registration;
            registration.addEventListener('updatefound', () => {
                const worker = registration.installing;
                if (!worker || typeof worker.addEventListener !== 'function') return;
                worker.addEventListener('statechange', () => {
                    if (worker.state === 'installed' && navigator.serviceWorker && navigator.serviceWorker.controller) {
                        Events.fire('notify-user', '有新版本，刷新页面后生效');
                    }
                });
            });
        })
        .catch(() => {
            // 隐私模式或企业策略禁用 Service Worker 时静默降级，不影响主业务
        });
}

// 「安装到桌面」入口已按用户要求移除（UI-091）：不再注册浏览器安装提示事件，也不显示站内安装按钮；
// manifest.json 保留，浏览器原生的 PWA 安装能力不受影响。

// 背景动画
Events.on('load', () => {
    const c = document.createElement('canvas');
    document.body.appendChild(c);
    const style = c.style;
    style.width = '100%';
    style.position = 'absolute';
    style.zIndex = -1;
    style.top = 0;
    style.left = 0;
    const ctx = c.getContext('2d');
    let x0, y0, w, h, dw, step = 0, loading = true;

    function init() {
        w = window.innerWidth;
        h = window.innerHeight;
        c.width = w;
        c.height = h;
        let offset = h > 380 ? 100 : 65;
        offset = h > 800 ? 116 : offset;
        x0 = w / 2;
        y0 = h - offset;
        dw = Math.max(w, h, 1000) / 13;
        drawCircles();
    }
    window.onresize = init;

    function drawCircle(radius) {
        ctx.beginPath();
        const color = Math.round(197 * (1 - radius / Math.max(w, h)));
        ctx.strokeStyle = 'rgba(' + color + ',' + color + ',' + color + ',0.1)';
        ctx.arc(x0, y0, radius, 0, 2 * Math.PI);
        ctx.stroke();
        ctx.lineWidth = 2;
    }

    function drawCircles() {
        ctx.clearRect(0, 0, w, h);
        for (let i = 0; i < 8; i++) {
            drawCircle(dw * i + step % dw);
        }
        step += 1;
    }

    function animate() {
        if (loading || step % dw < dw - 5) {
            requestAnimationFrame(function () {
                drawCircles();
                animate();
            });
        }
    }
    window.animateBackground = function (l) {
        loading = l;
        animate();
    };
    init();
    animate();
});

Notifications.PERMISSION_ERROR = `
通知权限已被浏览器阻止。
可以在地址栏左侧的锁形图标中重新开启。`;

document.body.onclick = e => {
    document.body.onclick = null;
    if (!(/.*Version.*Safari.*/.test(navigator.userAgent))) return;
    blop.play();
};
