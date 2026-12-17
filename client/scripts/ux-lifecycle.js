/*
 * 随手传（Suishouchuan）OPT-4B 生命周期自愈、扫码权限降级与 SW 新版刷新胶囊挂载控制器
 * 依赖：scripts/ux-lifecycle-model.js（UxLifecycleModel）
 * 契约：
 *   1. 零修改 network.js / ui.js / room.js / qr-scanner.js / ux-motion.js / ux-lifecycle-model.js；
 *   2. 严格遵循 UI-090：pagehide 绝不调用 serverConnection._disconnect()，仅释放摄像头与重连定时器；
 *   3. pageshow(persisted=true) 复位 serverConnection._intentional = false 并执行断链自愈与房号恢复；
 *   4. ws-open 回房按 serverConnection._roomCode 去重，杜绝双重 room-join；
 *   5. 包装 QrScanner：安全协议拦截 + 0/O/1/I/L 提示 + getUserMedia 关窗竞态轨道释放 + 7 类失败降级面板；
 *   6. 传输感知 SW 刷新胶囊：传输中暂缓、空闲解锁、无 waiting Worker 时直刷不卡死、首访不误刷。
 */
(function () {
    'use strict';

    const Model = window.UxLifecycleModel;
    if (!Model) {
        console.warn('[OPT-4B] UxLifecycleModel 未加载，跳过生命周期增强挂载');
        return;
    }

    const ROOM_ALPHABET_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
    const QR_SCAN_SIZE = 320;
    const hadControllerAtBoot = Boolean(
        typeof navigator !== 'undefined'
        && navigator.serviceWorker
        && navigator.serviceWorker.controller
    );

    const activeTransferPeers = new Set();
    let reconnectTimer = null;
    let swReloadTimer = null;
    let layoutRaf = 0;
    let swRegistration = null;
    let waitingWorker = null;
    let swUpdateBound = false;
    let lastPageHideDecision = null;
    let lastPageShowDecision = null;
    let lastQrClassification = null;

    function notifyUser(msg) {
        if (!msg) return;
        if (typeof Events !== 'undefined' && typeof Events.fire === 'function') {
            Events.fire('notify-user', msg);
        }
    }

    function getServerConnection() {
        return window.serverConnection || null;
    }

    function getCurrentWsReadyState() {
        const sc = getServerConnection();
        if (!sc || !sc._socket) return 3;
        return typeof sc._socket.readyState === 'number' ? sc._socket.readyState : 3;
    }

    function isTransferActive() {
        if (activeTransferPeers.size > 0) return true;
        const sc = getServerConnection();
        if (sc && typeof sc._hasActiveTransfer === 'function') {
            try {
                if (sc._hasActiveTransfer()) return true;
            } catch (_) {}
        }
        try {
            const hub = window.__uxTransferHub;
            if (hub && typeof hub.getSnapshot === 'function') {
                const snap = hub.getSnapshot();
                if (snap && snap.hasActive) return true;
            }
        } catch (_) {}
        return false;
    }

    const networkStore = Model.createNetworkRecoveryStore({
        initialOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
        initialWsReadyState: getCurrentWsReadyState(),
    });

    const swStore = Model.createSwUpdateStore({
        initialActiveTransfer: isTransferActive(),
    });

    /* ===== 1. DOM 引用与兜底挂载 ===== */

    function ensureNetBannerEl() {
        let el = document.getElementById('uxNetRecoveryBanner');
        if (el) return el;
        el = document.createElement('div');
        el.id = 'uxNetRecoveryBanner';
        el.className = 'ux-net-banner';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.hidden = true;
        el.innerHTML = ''
            + '<span class="ux-net-dot" aria-hidden="true"></span>'
            + '<span id="uxNetRecoveryText" class="ux-net-text"></span>'
            + '<button type="button" id="btnNetManualRetry" class="ux-net-retry-btn" hidden>立即重连</button>';
        document.body.appendChild(el);
        return el;
    }

    function ensureSwCapsuleEl() {
        let el = document.getElementById('uxSwUpdateCapsule');
        if (el) return el;
        el = document.createElement('div');
        el.id = 'uxSwUpdateCapsule';
        el.className = 'ux-sw-capsule';
        el.setAttribute('role', 'status');
        el.setAttribute('aria-live', 'polite');
        el.hidden = true;
        el.innerHTML = ''
            + '<span class="ux-sw-dot" aria-hidden="true"></span>'
            + '<span id="uxSwUpdateText" class="ux-sw-text"></span>'
            + '<button type="button" id="btnSwApplyUpdate" class="ux-sw-apply-btn">立即刷新</button>'
            + '<button type="button" id="btnSwDismiss" class="ux-sw-dismiss-btn" aria-label="暂不刷新">×</button>';
        document.body.appendChild(el);
        return el;
    }

    function ensureQrFallbackEl() {
        let card = document.getElementById('uxQrFallbackCard');
        if (card) return card;
        const modal = document.getElementById('qrScanModal');
        const paper = modal && modal.querySelector('x-paper');
        if (!paper) return null;
        card = document.createElement('div');
        card.id = 'uxQrFallbackCard';
        card.className = 'ux-qr-fallback';
        card.hidden = true;
        card.innerHTML = ''
            + '<div id="uxQrFallbackTitle" class="ux-qr-fallback-title"></div>'
            + '<div id="uxQrFallbackHint" class="ux-qr-fallback-hint"></div>'
            + '<div class="ux-qr-fallback-actions">'
            + '<button type="button" id="btnQrRetryCamera" class="ux-qr-action-btn primary">重试摄像头</button>'
            + '<button type="button" id="btnQrPickAlbum" class="ux-qr-action-btn">从相册选择图片</button>'
            + '<button type="button" id="btnQrManualCode" class="ux-qr-action-btn">手动输入房间码</button>'
            + '</div>';
        const video = paper.querySelector('#scanVideo');
        if (video && video.parentNode) {
            video.parentNode.insertBefore(card, video.nextSibling);
        } else {
            paper.appendChild(card);
        }
        return card;
    }

    /* ===== 2. 三视口防重叠几何布局引擎 ===== */

    function visibleRect(el) {
        if (!el || el.hidden) return null;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return r;
    }

    function verticalOverlap(topA, heightA, rectB, margin) {
        if (!rectB) return false;
        const m = typeof margin === 'number' ? margin : 8;
        const bottomA = topA + heightA;
        return !(bottomA <= rectB.top - m || topA >= rectB.bottom + m);
    }

    function positionFloatingBars() {
        const vh = window.innerHeight || 640;
        const roomRect = visibleRect(document.getElementById('roomBar'));
        const rejoinRect = visibleRect(document.getElementById('rejoinBanner'));
        const browserHintRect = visibleRect(document.getElementById('browserHint'));
        const headerRect = visibleRect(document.querySelector('header.v3-header') || document.querySelector('body > header'));
        let topSafeBottom = 16;
        [roomRect, rejoinRect, browserHintRect].forEach((r) => {
            if (r) topSafeBottom = Math.max(topSafeBottom, r.bottom);
        });
        if (!roomRect && headerRect) {
            topSafeBottom = Math.max(topSafeBottom, headerRect.bottom);
        }

        const netBanner = document.getElementById('uxNetRecoveryBanner');
        let netRect = null;
        if (netBanner && !netBanner.hidden) {
            const netTop = Math.ceil(topSafeBottom + 8);
            netBanner.style.top = netTop + 'px';
            netRect = visibleRect(netBanner);
        }

        const swCapsule = document.getElementById('uxSwUpdateCapsule');
        if (!swCapsule || swCapsule.hidden) return;

        const barRect = visibleRect(document.getElementById('transferBar'));
        const hintRect = visibleRect(document.getElementById('transferForegroundHint'));
        const capsuleRect = swCapsule.getBoundingClientRect();
        const capsuleH = Math.max(36, Math.ceil(capsuleRect.height || 42));
        const minTop = Math.ceil((netRect ? netRect.bottom : topSafeBottom) + 8);
        const maxBottom = barRect ? Math.floor(barRect.top - 10) : (vh - 16);
        const maxTop = Math.max(8, maxBottom - capsuleH);

        // 优先候选：紧贴 #transferBar 上方（无传输条时贴底边）
        let chosenTop = maxTop;
        const collidesHint = verticalOverlap(chosenTop, capsuleH, hintRect, 8);
        if (collidesHint || chosenTop < minTop) {
            // 候选 2：置于 #transferForegroundHint 上方安全带
            const aboveHintTop = hintRect ? Math.floor(hintRect.top - capsuleH - 10) : maxTop;
            if (hintRect && aboveHintTop >= minTop && !verticalOverlap(aboveHintTop, capsuleH, barRect, 8)) {
                chosenTop = aboveHintTop;
            } else if (minTop + capsuleH <= maxBottom && !verticalOverlap(minTop, capsuleH, hintRect, 8)) {
                // 候选 3：置于顶部安全带正下方
                chosenTop = minTop;
            } else {
                // 极端超短屏兜底：夹紧在可视区域内
                chosenTop = Math.min(Math.max(8, vh - capsuleH - 8), Math.max(minTop, maxTop));
            }
        }

        swCapsule.style.top = Math.round(chosenTop) + 'px';
        swCapsule.style.bottom = 'auto';
    }

    function scheduleFloatingLayout() {
        if (layoutRaf) cancelAnimationFrame(layoutRaf);
        layoutRaf = requestAnimationFrame(() => {
            layoutRaf = 0;
            positionFloatingBars();
        });
    }

    /* ===== 3. 断网 / 重连 / 自动回房自愈渲染与驱动 ===== */

    function clearReconnectTimers() {
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        const sc = getServerConnection();
        if (sc && sc._reconnectTimer) {
            clearTimeout(sc._reconnectTimer);
            sc._reconnectTimer = null;
        }
    }

    function renderNetBanner() {
        const banner = ensureNetBannerEl();
        const textEl = document.getElementById('uxNetRecoveryText');
        const retryBtn = document.getElementById('btnNetManualRetry');
        const vm = networkStore.getBannerViewModel();
        if (!vm.visible) {
            banner.hidden = true;
            banner.dataset.tone = 'none';
            scheduleFloatingLayout();
            return;
        }
        banner.dataset.tone = vm.tone;
        if (textEl) textEl.textContent = vm.text;
        if (retryBtn) {
            retryBtn.hidden = !vm.showRetryBtn;
            retryBtn.textContent = vm.tone === 'degraded' ? '立即重连' : '马上重试';
        }
        banner.hidden = false;
        scheduleFloatingLayout();
    }

    function executeReconnectAttempt() {
        clearReconnectTimers();
        const sc = getServerConnection();
        if (!sc) return;
        if (typeof sc._isConnected === 'function' && sc._isConnected()) {
            handleWsOpen();
            return;
        }
        // P0-1 防线：恢复或重连前显式清零 _intentional，避免卸载标永久锁死重连
        sc._intentional = false;
        if (typeof sc._connect === 'function') {
            sc._connect();
        }
    }

    function scheduleReconnect(delayMs) {
        clearReconnectTimers();
        const wait = Math.max(0, Number(delayMs) || 0);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            executeReconnectAttempt();
        }, wait);
    }

    function handleWsOpen() {
        clearReconnectTimers();
        const res = networkStore.setWsState(1);
        renderNetBanner();
        if (res.action === 'rejoin_room' && res.code) {
            const sc = getServerConnection();
            // P0-4 防线：network.js ws.onopen 在 fire('ws-open') 后会自发 room-join（当 _roomCode 存在时），此处按 _roomCode 去重
            if (sc && sc._roomCode !== res.code && typeof sc.sendRoomJoin === 'function') {
                (window.RoomRejoinScheduler && window.RoomRejoinScheduler.shared ? window.RoomRejoinScheduler.shared.scheduleJoin(res.code, 'lifecycle', (c) => sc.sendRoomJoin(c)) : sc.sendRoomJoin(res.code)) /* M2_LIFECYCLE_DEDUP */;
            }
        }
    }

    function handleWsClose() {
        const sc = getServerConnection();
        if (sc && sc._reconnectTimer) {
            clearTimeout(sc._reconnectTimer);
            sc._reconnectTimer = null;
        }
        const res = networkStore.onWsDisconnected();
        renderNetBanner();
        if (res.action === 'schedule_reconnect') {
            scheduleReconnect(res.delayMs);
        }
    }

    function handleOffline() {
        clearReconnectTimers();
        networkStore.onOffline();
        renderNetBanner();
    }

    function handleOnline() {
        const rs = getCurrentWsReadyState();
        if (rs !== 1) {
            networkStore.setWsState(rs);
        }
        const res = networkStore.onOnline();
        renderNetBanner();
        if (res.action === 'schedule_reconnect') {
            scheduleReconnect(res.delayMs);
        }
    }

    function handleManualRetryClick() {
        const isOnlineNow = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
        const res = networkStore.requestManualRetry({ force: isOnlineNow });
        renderNetBanner();
        if (res.action === 'reconnect_now') {
            executeReconnectAttempt();
        } else if (res.action === 'wait_online') {
            notifyUser('当前网络仍处于断开状态，请先恢复网络连接');
        }
    }

    /* ===== 4. pagehide / pageshow 生命周期处理（遵循 UI-090） ===== */

    function handlePageHide(e) {
        const scanner = window.qrScanner;
        const cameraActive = Boolean(scanner && (scanner._stream || scanner._active));
        const decision = Model.classifyPageHide({
            persisted: Boolean(e && e.persisted),
            hasActiveTransfer: isTransferActive(),
            cameraActive,
        });
        lastPageHideDecision = decision;

        if (decision.shouldFlushPendingTimers) {
            clearReconnectTimers();
            if (swReloadTimer) {
                clearTimeout(swReloadTimer);
                swReloadTimer = null;
            }
        }
        if (decision.shouldStopCamera && scanner && typeof scanner.stopCamera === 'function') {
            try { scanner.stopCamera(); } catch (_) {}
        }
        // P0-1 / UI-090 防线：不在 pagehide 调用 serverConnection._disconnect()，避免打断切后台传输或永久置位 _intentional
    }

    function handlePageShow(e) {
        const rc = window.roomController;
        const snap = networkStore.getSnapshot();
        const activeRoomCode = (rc && rc._code) || snap.eligibleRoomCode || '';
        const decision = Model.classifyPageShow({
            persisted: Boolean(e && e.persisted),
            isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
            wsReadyState: getCurrentWsReadyState(),
            activeRoomCode,
        });
        lastPageShowDecision = decision;

        if (decision.mode !== 'bfcache_restore') return;

        const sc = getServerConnection();
        if (sc) sc._intentional = false;
        if (decision.targetRoomCode) {
            networkStore.setRoomContext({ code: decision.targetRoomCode, savedAt: Date.now() });
        }
        if (decision.shouldReconnect) {
            const retry = networkStore.requestManualRetry({ force: true });
            renderNetBanner();
            if (retry.action === 'reconnect_now') {
                executeReconnectAttempt();
            }
        } else if (decision.shouldRejoinRoom && decision.targetRoomCode) {
            if (sc && typeof sc._isConnected === 'function' && sc._isConnected() && sc._roomCode !== decision.targetRoomCode) {
                sc.sendRoomJoin(decision.targetRoomCode);
            }
        }
        if (decision.shouldCheckSwUpdate) {
            checkForSwUpdate();
        }
    }

    /* ===== 5. 扫码权限降级与安全二维码解析增强（零改 qr-scanner.js） ===== */

    function hideQrFallback() {
        const card = document.getElementById('uxQrFallbackCard');
        const video = document.getElementById('scanVideo');
        if (card) card.hidden = true;
        if (video) video.classList.remove('ux-qr-video-hidden');
    }

    function renderQrFallback(classification) {
        lastQrClassification = classification;
        const card = ensureQrFallbackEl();
        const video = document.getElementById('scanVideo');
        const hintEl = document.getElementById('qrScanHint');
        if (video) video.classList.add('ux-qr-video-hidden');
        if (hintEl) hintEl.textContent = classification.title;
        if (!card) return;

        const titleEl = document.getElementById('uxQrFallbackTitle');
        const descEl = (document.getElementById('uxQrFallbackHint') || document.getElementById('uxQrFallbackDesc'));
        const retryBtn = document.getElementById('btnQrRetryCamera');
        const albumBtn = document.getElementById('btnQrPickAlbum');
        const manualBtn = document.getElementById('btnQrManualCode');

        if (titleEl) titleEl.textContent = classification.title;
        if (descEl) descEl.textContent = classification.hint;
        if (retryBtn) retryBtn.hidden = !classification.canRetryCamera;
        if (albumBtn) albumBtn.hidden = !classification.recommendAlbum;
        if (manualBtn) manualBtn.hidden = !classification.recommendManualCode;

        card.dataset.qrErrorCode = classification.code || 'unknown';
        card.hidden = false;
    }

    function safeExtractRoomCode(text) {
        const raw = String(text || '').trim();
        if (!raw) {
            return { ok: false, message: '二维码内容为空' };
        }
        const parsed = Model.extractRoomCodeFromQrPayload(raw);
        if (!parsed.ok) {
            if (parsed.reason === 'unsafe_scheme') {
                return { ok: false, message: '二维码包含非安全链接协议，已拦截，请扫描随手传房间二维码' };
            }
            const candidate = raw.toUpperCase().replace(/[^0-9A-Z]/g, '');
            if (candidate.length > 0 && candidate.length <= 6 && /[01OIL]/.test(candidate)) {
                return { ok: false, message: '房间码不含 0/O/1/I/L，请核对后重试' };
            }
            return { ok: false, message: '未识别到有效的 6 位房间码，请重试或手动输入' };
        }
        // P0-3 防线：二次校验 ROOM_ALPHABET，与 room.js joinByCode 完全对齐
        if (/[01OIL]/.test(parsed.code) || !ROOM_ALPHABET_RE.test(parsed.code)) {
            return { ok: false, message: '房间码不含 0/O/1/I/L，请核对后重试' };
        }
        return { ok: true, code: parsed.code };
    }

    function openManualJoinFromScan() {
        if (window.qrScanner && typeof window.qrScanner.close === 'function') {
            window.qrScanner.close();
        } else {
            const modal = document.getElementById('qrScanModal');
            if (modal) modal.removeAttribute('show');
        }
        if (window.roomController && typeof window.roomController.openRoomModal === 'function') {
            setTimeout(() => window.roomController.openRoomModal(true), 60);
        }
    }

    function patchQrScanner() {
        const QS = window.QrScanner;
        if (!QS || QS.__opt4Patched) return;
        QS.__opt4Patched = true;

        QS.extractRoomCode = safeExtractRoomCode;

        const origOpen = QS.prototype.open;
        const origClose = QS.prototype.close;

        QS.prototype.open = function () {
            this._imageTried = false;
            this._relaxedTried = false;
            lastQrClassification = null;
            hideQrFallback();
            return origOpen.call(this);
        };

        QS.prototype.close = function () {
            this._cameraAttemptGen = (this._cameraAttemptGen || 0) + 1;
            hideQrFallback();
            return origClose.call(this);
        };

        QS.prototype._startCamera = async function (useRelaxed) {
            this._video = document.getElementById('scanVideo');
            if (!this._video) return;
            const gen = (this._cameraAttemptGen || 0) + 1;
            this._cameraAttemptGen = gen;

            const isSecure = typeof window.isSecureContext === 'boolean' ? window.isSecureContext : true;
            const hasMediaDevices = Boolean(navigator.mediaDevices);
            const hasGetUserMedia = Boolean(hasMediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');

            if (!isSecure || !hasMediaDevices || !hasGetUserMedia) {
                const info = Model.classifyQrCameraFailure({
                    isSecureContext: isSecure,
                    hasMediaDevices,
                    hasGetUserMedia,
                    relaxedTried: Boolean(useRelaxed),
                });
                renderQrFallback(info);
                return;
            }

            const constraints = useRelaxed
                ? { video: true, audio: false }
                : { video: { facingMode: { ideal: 'environment' } }, audio: false };

            try {
                const stream = await navigator.mediaDevices.getUserMedia(constraints);
                // 关窗/切页竞态防护：异步授权迟到时立即释放硬件摄像头轨道
                if (!this._active || gen !== this._cameraAttemptGen) {
                    if (stream && typeof stream.getTracks === 'function') {
                        stream.getTracks().forEach((t) => {
                            try { t.stop(); } catch (_) {}
                        });
                    }
                    return;
                }
                hideQrFallback();
                this._stream = stream;
                this._video.srcObject = stream;
                await this._video.play();
                if (!this._active || gen !== this._cameraAttemptGen) {
                    this.stopCamera();
                    return;
                }
                this._canvas = document.createElement('canvas');
                this._canvas.width = QR_SCAN_SIZE;
                this._canvas.height = QR_SCAN_SIZE;
                this._ctx = this._canvas.getContext('2d', { willReadFrequently: true });
                clearInterval(this._timer);
                this._timer = setInterval(() => this._scanFrame(), 200);
            } catch (err) {
                if (!this._active || gen !== this._cameraAttemptGen) return;
                const info = Model.classifyQrCameraFailure({
                    isSecureContext: isSecure,
                    hasMediaDevices: true,
                    hasGetUserMedia: true,
                    relaxedTried: Boolean(useRelaxed || this._relaxedTried),
                    errorName: err && err.name ? err.name : '',
                    errorMessage: err && err.message ? err.message : '',
                });
                if (info.canRetryRelaxed && !useRelaxed && !this._relaxedTried) {
                    this._relaxedTried = true;
                    this._hint(info.hint);
                    return this._startCamera(true);
                }
                renderQrFallback(info);
            }
        };
    }

    /* ===== 6. 传输感知 Service Worker 新版刷新胶囊 ===== */

    function performReload() {
        if (typeof window.__uxLifecycleReloadOverride === 'function') {
            window.__uxLifecycleReloadOverride();
            return;
        }
        window.location.reload();
    }

    function renderSwCapsule() {
        const capsule = ensureSwCapsuleEl();
        const textEl = document.getElementById('uxSwUpdateText');
        const applyBtn = document.getElementById('btnSwApplyUpdate');
        const vm = swStore.getCapsuleViewModel();
        if (!vm.visible) {
            capsule.hidden = true;
            capsule.dataset.swState = vm.state || 'idle';
            scheduleFloatingLayout();
            return;
        }
        capsule.dataset.swState = vm.state;
        if (textEl) textEl.textContent = vm.text;
        if (applyBtn) {
            applyBtn.textContent = vm.buttonText;
            applyBtn.disabled = !vm.canApplyNow;
        }
        capsule.hidden = false;
        scheduleFloatingLayout();
    }

    function syncSwTransferActivity() {
        swStore.onTransferActivityChange(isTransferActive());
        renderSwCapsule();
    }

    function handleWaitingWorker(worker, version) {
        if (worker) waitingWorker = worker;
        swStore.onWaitingWorkerFound({ version: version || '' });
        renderSwCapsule();
    }

    function handleControllerChangeEvent(customOpts) {
        const hadPrev = customOpts && typeof customOpts.hadControllerBefore === 'boolean'
            ? customOpts.hadControllerBefore
            : hadControllerAtBoot;
        const res = swStore.onControllerChange({ hadControllerBefore: hadPrev });
        if (res.shouldReload) {
            if (swReloadTimer) {
                clearTimeout(swReloadTimer);
                swReloadTimer = null;
            }
            renderSwCapsule();
            performReload();
            return res;
        }
        // 新 SW 已接管（无未激活 waiting），清空旧引用以免后续点击误判
        waitingWorker = null;
        renderSwCapsule();
        return res;
    }

    function handleSwApplyClick() {
        const res = swStore.requestApplyUpdate();
        renderSwCapsule();
        if (!res.ok) {
            if (res.action === 'defer_busy' && res.message) {
                notifyUser(res.message);
            }
            return;
        }
        if (res.action !== 'post_skip_waiting') return;

        const target = waitingWorker || (swRegistration && swRegistration.waiting) || null;
        if (target && target.state !== 'activated' && typeof target.postMessage === 'function') {
            try {
                target.postMessage(res.message);
            } catch (_) {
                const cc = swStore.onControllerChange({ hadControllerBefore: true });
                if (cc.shouldReload) performReload();
                return;
            }
            if (swReloadTimer) clearTimeout(swReloadTimer);
            swReloadTimer = setTimeout(() => {
                swReloadTimer = null;
                if (swStore.getSnapshot().state === 'applying') {
                    const cc = swStore.onControllerChange({ hadControllerBefore: true });
                    if (cc.shouldReload) performReload();
                }
            }, 3000);
        } else {
            // P0-2 防线：非主动 controllerchange（例如从 rc5 旧 SW 升级）时无 waiting Worker，直接推进并刷新
            const cc = swStore.onControllerChange({ hadControllerBefore: true });
            if (cc.shouldReload) performReload();
        }
    }

    function bindRegistration(reg) {
        if (!reg || swUpdateBound) return;
        swUpdateBound = true;
        swRegistration = reg;

        if (reg.waiting && navigator.serviceWorker && navigator.serviceWorker.controller) {
            handleWaitingWorker(reg.waiting, '');
        }
        if (typeof reg.addEventListener === 'function') {
            reg.addEventListener('updatefound', () => {
                const installing = reg.installing;
                if (!installing || typeof installing.addEventListener !== 'function') return;
                installing.addEventListener('statechange', () => {
                    if (
                        installing.state === 'installed'
                        && navigator.serviceWorker
                        && navigator.serviceWorker.controller
                    ) {
                        handleWaitingWorker(reg.waiting || installing, '');
                    }
                });
            });
        }
    }

    function checkForSwUpdate() {
        if (swRegistration && typeof swRegistration.update === 'function') {
            try { swRegistration.update().catch(() => {}); } catch (_) {}
        }
    }

    function initServiceWorkerBridge() {
        if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !navigator.serviceWorker) {
            return;
        }
        const swContainer = navigator.serviceWorker;
        if (typeof swContainer.addEventListener === 'function') {
            swContainer.addEventListener('controllerchange', () => {
                handleControllerChangeEvent();
            });
        }
        if (window.serviceWorker) {
            bindRegistration(window.serviceWorker);
        }
        if (typeof swContainer.getRegistration === 'function') {
            swContainer.getRegistration().then((reg) => {
                if (reg) bindRegistration(reg);
            }).catch(() => {});
        }
    }

    /* ===== 7. 事件总线与 DOM 绑定 ===== */

    function bindDomActions() {
        ensureNetBannerEl();
        ensureSwCapsuleEl();
        ensureQrFallbackEl();

        const retryNetBtn = document.getElementById('btnNetManualRetry');
        if (retryNetBtn) retryNetBtn.addEventListener('click', handleManualRetryClick);

        const applySwBtn = document.getElementById('btnSwApplyUpdate');
        if (applySwBtn) applySwBtn.addEventListener('click', handleSwApplyClick);

        const dismissSwBtn = document.getElementById('btnSwDismiss');
        if (dismissSwBtn) {
            dismissSwBtn.addEventListener('click', () => {
                swStore.dismiss();
                renderSwCapsule();
            });
        }

        const retryCamBtn = document.getElementById('btnQrRetryCamera');
        if (retryCamBtn) {
            retryCamBtn.addEventListener('click', () => {
                if (window.qrScanner) {
                    window.qrScanner._relaxedTried = false;
                    hideQrFallback();
                    window.qrScanner._startCamera(false);
                }
            });
        }

        const pickAlbumBtn = document.getElementById('btnQrPickAlbum');
        if (pickAlbumBtn) {
            pickAlbumBtn.addEventListener('click', () => {
                const fileInput = document.getElementById('qrFileInput');
                if (fileInput) fileInput.click();
            });
        }

        const manualCodeBtn = document.getElementById('btnQrManualCode');
        if (manualCodeBtn) {
            manualCodeBtn.addEventListener('click', openManualJoinFromScan);
        }

        const scanManualJoinBtn = document.getElementById('btnScanManualJoin');
        if (scanManualJoinBtn) {
            scanManualJoinBtn.addEventListener('click', openManualJoinFromScan);
        }
    }

    function bindAppEvents() {
        if (typeof Events !== 'undefined' && typeof Events.on === 'function') {
            Events.on('ws-open', () => handleWsOpen());
            Events.on('ws-close', () => handleWsClose());
            Events.on('room-joined', (e) => {
                const d = e && e.detail;
                if (d && d.code) {
                    networkStore.setRoomContext({ code: d.code, savedAt: Date.now() });
                    if (networkStore.getSnapshot().phase !== 'online') {
                        networkStore.onRoomRejoined(d.code);
                    }
                    renderNetBanner();
                }
            });
            Events.on('room-left', () => {
                networkStore.setRoomContext({ explicitlyLeft: true });
                renderNetBanner();
            });
            Events.on('room-error', (e) => {
                const d = e && e.detail;
                if (d && d.code === 'ROOM_NOT_FOUND') {
                    networkStore.onRoomNotFound();
                    renderNetBanner();
                }
            });
            Events.on('transfer-state', (e) => {
                const d = (e && e.detail) || {};
                const key = d.peerId || '__default__';
                if (d.state === 'sending' || d.state === 'receiving') {
                    activeTransferPeers.add(key);
                } else if (d.state === 'idle') {
                    activeTransferPeers.delete(key);
                }
                syncSwTransferActivity();
                setTimeout(scheduleFloatingLayout, 140);
            });
            Events.on('transfer-reset', (e) => {
                const d = (e && e.detail) || {};
                activeTransferPeers.delete(d.peerId || '__default__');
                syncSwTransferActivity();
            });
            Events.on('file-received', () => {
                setTimeout(syncSwTransferActivity, 0);
            });
            Events.on('peer-left', (e) => {
                if (e && e.detail) activeTransferPeers.delete(e.detail);
                syncSwTransferActivity();
            });
        }

        window.addEventListener('offline', handleOffline);
        window.addEventListener('online', handleOnline);
        window.addEventListener('pagehide', handlePageHide);
        window.addEventListener('pageshow', handlePageShow);
        window.addEventListener('resize', scheduleFloatingLayout);
        window.addEventListener('orientationchange', () => setTimeout(scheduleFloatingLayout, 150));

        if (typeof MutationObserver !== 'undefined') {
            const mo = new MutationObserver(() => scheduleFloatingLayout());
            ['roomBar', 'rejoinBanner', 'browserHint', 'transferBar', 'transferForegroundHint'].forEach((id) => {
                const el = document.getElementById(id);
                if (el) mo.observe(el, { attributes: true, attributeFilter: ['hidden', 'style'], childList: true, subtree: true });
            });
        }
    }

    // 解析阶段即刻补丁 QrScanner，确保 load 阶段 new QrScanner() 立即生效
    patchQrScanner();

    window.__uxLifecycle = {
        getState() {
            return {
                network: networkStore.getSnapshot(),
                sw: swStore.getSnapshot(),
                transferActive: isTransferActive(),
                hadControllerAtBoot,
                lastPageHide: lastPageHideDecision,
                lastPageShow: lastPageShowDecision,
                lastQrError: lastQrClassification,
            };
        },
        notifySwWaiting(detail) {
            const d = detail && typeof detail === 'object' ? detail : {};
            if ('worker' in d) {
                waitingWorker = d.worker || null;
            }
            swStore.onWaitingWorkerFound({ version: d.version || '' });
            renderSwCapsule();
            return swStore.getSnapshot();
        },
        simulateControllerChange(opts) {
            return handleControllerChangeEvent(opts || {});
        },
        reposition() {
            positionFloatingBars();
        },
    };

    function boot() {
        patchQrScanner();
        bindDomActions();
        bindAppEvents();
        initServiceWorkerBridge();
        renderNetBanner();
        renderSwCapsule();
        scheduleFloatingLayout();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }

    window.addEventListener('load', () => {
        if (window.serviceWorker) bindRegistration(window.serviceWorker);
        if (window.roomController && window.roomController._code) {
            networkStore.setRoomContext({ code: window.roomController._code, savedAt: Date.now() });
        }
        scheduleFloatingLayout();
    });
})();
