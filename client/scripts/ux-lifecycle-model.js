/*
 * 随手传（Suishouchuan）OPT-4A 生命周期自愈、扫码权限降级与 SW 新版刷新胶囊纯状态机模型
 * 职责：
 *   1. pagehide / pageshow（区分 bfcache persisted）生命周期处置决策（禁止使用 unload 触发权限策略告警）；
 *   2. online / offline 及 WS 瞬断后的指数退避重连与 30 分钟有效期内自动回房状态机；
 *   3. 扫码摄像头权限/安全上下文/硬件冲突降级分类器与安全二维码房号提取（零 XSS / 零危险协议跳转）；
 *   4. 传输感知 Service Worker 新版刷新胶囊状态机（传输中自动暂缓、防首访误刷、防重复刷新环）；
 *   5. server/config.js、client/index.html、client/service-worker.js 三处版本一致性纯校验工具。
 */
(function (globalScope) {
    'use strict';

    const VERSION_RE = /^v\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?$/i;
    const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;

    const DEFAULT_CONFIG = Object.freeze({
        roomCodeLength: 6,
        lastRoomTtlMs: 30 * 60 * 1000,
        reconnectDelaysMs: Object.freeze([600, 1500, 3000, 5000]),
        maxReconnectAttempts: 4,
    });

    function toNonNegativeInt(val, fallback) {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0) return fallback;
        return Math.floor(n);
    }

    function mergeConfig(custom) {
        const src = custom && typeof custom === 'object' ? custom : {};
        const delays = Array.isArray(src.reconnectDelaysMs) && src.reconnectDelaysMs.length > 0
            ? src.reconnectDelaysMs.map(v => toNonNegativeInt(v, 1000))
            : DEFAULT_CONFIG.reconnectDelaysMs.slice();
        const maxReconnectAttempts = Math.max(
            1,
            toNonNegativeInt(src.maxReconnectAttempts, DEFAULT_CONFIG.maxReconnectAttempts)
        );
        return {
            roomCodeLength: DEFAULT_CONFIG.roomCodeLength,
            lastRoomTtlMs: Math.max(1000, toNonNegativeInt(src.lastRoomTtlMs, DEFAULT_CONFIG.lastRoomTtlMs)),
            reconnectDelaysMs: Object.freeze(delays),
            maxReconnectAttempts,
        };
    }

    function normalizeRoomCode(raw) {
        const cleaned = String(raw || '').replace(/\s+/g, '').toUpperCase();
        return ROOM_CODE_RE.test(cleaned) ? cleaned : '';
    }

    function sanitizeVersionLabel(raw) {
        const s = String(raw || '').trim();
        return VERSION_RE.test(s) ? s : '';
    }

    function extractRoomCodeFromQrPayload(raw) {
        const text = String(raw || '').trim();
        if (!text) {
            return { ok: false, code: '', source: '', reason: 'empty' };
        }

        const direct = normalizeRoomCode(text);
        if (direct) {
            return { ok: true, code: direct, source: 'direct', reason: '' };
        }

        // 含协议冒号时仅放行 http/https，严禁 javascript:/data:/file: 等危险协议
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
            if (!/^https?:\/\//i.test(text)) {
                return { ok: false, code: '', source: '', reason: 'unsafe_scheme' };
            }
            try {
                const parsed = new URL(text);
                const fromQuery = normalizeRoomCode(parsed.searchParams.get('room'));
                if (fromQuery) {
                    return { ok: true, code: fromQuery, source: 'query', reason: '' };
                }
                const hashMatch = String(parsed.hash || '').match(/(?:^|[#?&])room=([A-Za-z0-9]{6})(?:&|$)/i);
                if (hashMatch) {
                    const fromHash = normalizeRoomCode(hashMatch[1]);
                    if (fromHash) {
                        return { ok: true, code: fromHash, source: 'hash', reason: '' };
                    }
                }
                return { ok: false, code: '', source: '', reason: 'invalid_format' };
            } catch (_) {
                return { ok: false, code: '', source: '', reason: 'invalid_format' };
            }
        }

        // 兼容不带协议头的相对查询串或片段（如 ?room=ABC234 / #room=ABC234）
        const relQuery = text.match(/(?:^|[?&])room=([A-Za-z0-9]{6})(?:&|$)/i);
        if (relQuery) {
            const code = normalizeRoomCode(relQuery[1]);
            if (code) return { ok: true, code, source: 'query', reason: '' };
        }
        const relHash = text.match(/(?:^|[#?&])room=([A-Za-z0-9]{6})(?:&|$)/i);
        if (relHash) {
            const code = normalizeRoomCode(relHash[1]);
            if (code) return { ok: true, code, source: 'hash', reason: '' };
        }

        return { ok: false, code: '', source: '', reason: 'invalid_format' };
    }

    function classifyPageHide(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const persisted = Boolean(cfg.persisted);
        const hasActiveTransfer = Boolean(cfg.hasActiveTransfer);
        const cameraActive = Boolean(cfg.cameraActive);

        if (persisted) {
            // bfcache 挂起：保留内存队列与 ObjectURL 以便瞬间恢复，但必须停掉硬件摄像头与非关键轮询
            return {
                mode: 'bfcache_freeze',
                shouldReleaseTransientUrls: false,
                shouldDisconnectSignaling: false,
                shouldStopCamera: cameraActive,
                shouldFlushPendingTimers: true,
                preserveSessionState: true,
                transferInterruptedRisk: hasActiveTransfer,
            };
        }

        return {
            mode: 'unload_teardown',
            shouldReleaseTransientUrls: true,
            shouldDisconnectSignaling: true,
            shouldStopCamera: cameraActive,
            shouldFlushPendingTimers: true,
            preserveSessionState: false,
            transferInterruptedRisk: hasActiveTransfer,
        };
    }

    function classifyPageShow(opts) {
        const cfg = opts && typeof opts === 'object' ? opts : {};
        const persisted = Boolean(cfg.persisted);
        if (!persisted) {
            return {
                mode: 'initial_load',
                shouldReconnect: false,
                shouldRejoinRoom: false,
                targetRoomCode: '',
                shouldCheckSwUpdate: false,
            };
        }

        const isOnline = cfg.isOnline !== false;
        const wsReadyState = typeof cfg.wsReadyState === 'number' ? cfg.wsReadyState : -1;
        const wsHealthyOrConnecting = wsReadyState === 1 || wsReadyState === 0;
        const roomCode = normalizeRoomCode(cfg.activeRoomCode);
        const shouldReconnect = isOnline && !wsHealthyOrConnecting;

        return {
            mode: 'bfcache_restore',
            shouldReconnect,
            shouldRejoinRoom: Boolean(isOnline && roomCode),
            targetRoomCode: roomCode,
            shouldCheckSwUpdate: isOnline,
        };
    }

    function classifyQrCameraFailure(input) {
        const cfg = input && typeof input === 'object' ? input : {};
        const isSecureContext = cfg.isSecureContext !== false;
        const hasMediaDevices = cfg.hasMediaDevices !== false;
        const hasGetUserMedia = cfg.hasGetUserMedia !== false;
        const relaxedTried = Boolean(cfg.relaxedTried);
        const rawName = String(cfg.errorName || '').trim();
        const rawMsg = String(cfg.errorMessage || '').toLowerCase();

        if (!isSecureContext) {
            return {
                code: 'insecure_context',
                title: '当前为非 HTTPS 页面，无法开启摄像头',
                hint: '浏览器仅在 HTTPS 安全连接下开放扫码摄像头。请直接点击下方“从相册选择图片”识别二维码，或手动输入 6 位房间码。',
                canRetryCamera: false,
                canRetryRelaxed: false,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        if (!hasMediaDevices || !hasGetUserMedia) {
            return {
                code: 'unsupported_api',
                title: '当前浏览器不支持摄像头扫码',
                hint: '请点击下方“从相册选择图片”上传对方二维码截图，或改用“手动输入房间码”加入。',
                canRetryCamera: false,
                canRetryRelaxed: false,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        if (
            rawName === 'NotAllowedError'
            || rawName === 'PermissionDeniedError'
            || rawName === 'SecurityError'
            || rawMsg.indexOf('permission') >= 0
            || rawMsg.indexOf('denied') >= 0
        ) {
            return {
                code: 'permission_denied',
                title: '未获得摄像头权限',
                hint: '请在浏览器地址栏或系统权限设置中允许本页面使用相机后重试；也可以直接“从相册选择图片”或“手动输入房间码”。',
                canRetryCamera: true,
                canRetryRelaxed: false,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        if (
            rawName === 'NotFoundError'
            || rawName === 'DevicesNotFoundError'
            || rawMsg.indexOf('requested device not found') >= 0
        ) {
            return {
                code: 'no_camera',
                title: '未检测到可用摄像头',
                hint: '当前设备未发现可用相机，请点击“从相册选择图片”识别二维码，或直接“手动输入房间码”。',
                canRetryCamera: false,
                canRetryRelaxed: false,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        if (
            rawName === 'NotReadableError'
            || rawName === 'TrackStartError'
            || rawName === 'AbortError'
        ) {
            return {
                code: 'camera_busy',
                title: '摄像头正被其他应用占用',
                hint: '请关闭正在使用相机的其他应用后点击重试，或直接“从相册选择图片”/“手动输入房间码”。',
                canRetryCamera: true,
                canRetryRelaxed: false,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        if (
            rawName === 'OverconstrainedError'
            || rawName === 'ConstraintNotSatisfiedError'
        ) {
            return {
                code: 'constraint_error',
                title: relaxedTried ? '摄像头参数不兼容' : '正在切换兼容摄像头模式',
                hint: relaxedTried
                    ? '未能匹配兼容的摄像头分辨率，请改用“从相册选择图片”或“手动输入房间码”。'
                    : '后置摄像头参数受限，将自动切换默认摄像头重新尝试。',
                canRetryCamera: true,
                canRetryRelaxed: !relaxedTried,
                recommendAlbum: true,
                recommendManualCode: true,
            };
        }

        return {
            code: 'unknown',
            title: '摄像头启动失败',
            hint: '请点击重试开启相机，或直接使用“从相册选择图片”/“手动输入房间码”快速加入房间。',
            canRetryCamera: true,
            canRetryRelaxed: !relaxedTried,
            recommendAlbum: true,
            recommendManualCode: true,
        };
    }

    function createNetworkRecoveryStore(options) {
        const opts = options && typeof options === 'object' ? options : {};
        const cfg = mergeConfig(opts.config);
        const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();

        let online = opts.initialOnline !== false;
        let phase = online ? 'online' : 'offline';
        let wsReadyState = typeof opts.initialWsReadyState === 'number' ? opts.initialWsReadyState : (online ? 1 : 3);
        let activeRoomCode = '';
        let roomSavedAt = 0;
        let explicitlyLeftRoom = false;
        let attempt = 0;
        let nextDelayMs = null;
        let lastOfflineAt = online ? null : nowFn();
        let lastOnlineAt = online ? nowFn() : null;
        let lastRecoveredAt = null;
        let lastNotice = online ? '' : '网络已断开，恢复后将自动重连';

        function getEligibleRoomCode() {
            if (!activeRoomCode || explicitlyLeftRoom) return '';
            const age = nowFn() - roomSavedAt;
            if (age < 0 || age > cfg.lastRoomTtlMs) return '';
            return activeRoomCode;
        }

        function getBannerViewModel() {
            if (phase === 'offline') {
                return {
                    visible: true,
                    tone: 'offline',
                    text: lastNotice || '网络已断开，恢复后将自动重连',
                    showRetryBtn: false,
                    roomCode: getEligibleRoomCode(),
                    attempt,
                    maxAttempts: cfg.maxReconnectAttempts,
                };
            }
            if (phase === 'reconnecting') {
                const target = getEligibleRoomCode();
                const fallbackText = target
                    ? ('网络已恢复，正在重连并返回房间 ' + target + '（第 ' + attempt + '/' + cfg.maxReconnectAttempts + ' 次）…')
                    : ('网络已恢复，正在自动重连（第 ' + attempt + '/' + cfg.maxReconnectAttempts + ' 次）…');
                return {
                    visible: true,
                    tone: 'reconnecting',
                    text: lastNotice || fallbackText,
                    showRetryBtn: true,
                    roomCode: target,
                    attempt,
                    maxAttempts: cfg.maxReconnectAttempts,
                };
            }
            if (phase === 'degraded') {
                return {
                    visible: true,
                    tone: 'degraded',
                    text: lastNotice || '自动重连未成功，请点击手动重连或检查网络',
                    showRetryBtn: true,
                    roomCode: getEligibleRoomCode(),
                    attempt,
                    maxAttempts: cfg.maxReconnectAttempts,
                };
            }
            return {
                visible: false,
                tone: 'none',
                text: '',
                showRetryBtn: false,
                roomCode: activeRoomCode,
                attempt: 0,
                maxAttempts: cfg.maxReconnectAttempts,
            };
        }

        function getSnapshot() {
            return {
                online,
                phase,
                wsReadyState,
                activeRoomCode,
                eligibleRoomCode: getEligibleRoomCode(),
                explicitlyLeftRoom,
                attempt,
                maxReconnectAttempts: cfg.maxReconnectAttempts,
                nextDelayMs,
                lastOfflineAt,
                lastOnlineAt,
                lastRecoveredAt,
                lastNotice,
                banner: getBannerViewModel(),
            };
        }

        function setRoomContext(ctx) {
            const src = ctx && typeof ctx === 'object' ? ctx : {};
            if (src.explicitlyLeft === true) {
                activeRoomCode = '';
                roomSavedAt = 0;
                explicitlyLeftRoom = true;
                return getSnapshot();
            }
            const code = normalizeRoomCode(src.code);
            if (code) {
                activeRoomCode = code;
                roomSavedAt = typeof src.savedAt === 'number' && Number.isFinite(src.savedAt) ? src.savedAt : nowFn();
                explicitlyLeftRoom = false;
            } else {
                activeRoomCode = '';
                roomSavedAt = 0;
                explicitlyLeftRoom = false;
            }
            return getSnapshot();
        }

        function setWsState(readyState) {
            wsReadyState = toNonNegativeInt(readyState, 3);
            if (wsReadyState === 1) {
                const wasRecovering = phase === 'reconnecting' || phase === 'degraded' || phase === 'offline';
                online = true;
                phase = 'online';
                attempt = 0;
                nextDelayMs = null;
                if (wasRecovering) {
                    lastRecoveredAt = nowFn();
                    const target = getEligibleRoomCode();
                    if (target) {
                        lastNotice = '连接已恢复，正在回到房间 ' + target;
                        return { action: 'rejoin_room', code: target, recovered: true, snapshot: getSnapshot() };
                    }
                    lastNotice = '连接已恢复';
                    return { action: 'none', code: '', recovered: true, snapshot: getSnapshot() };
                }
            }
            return { action: 'none', code: '', recovered: false, snapshot: getSnapshot() };
        }

        function onOffline() {
            online = false;
            phase = 'offline';
            attempt = 0;
            nextDelayMs = null;
            lastOfflineAt = nowFn();
            const target = getEligibleRoomCode();
            lastNotice = target
                ? ('网络已断开，恢复后将自动重连房间 ' + target)
                : '网络已断开，恢复后将自动重连';
            return getSnapshot();
        }

        function startReconnectCycle(triggerNoticePrefix) {
            attempt = 1;
            phase = 'reconnecting';
            nextDelayMs = cfg.reconnectDelaysMs[0];
            const target = getEligibleRoomCode();
            lastNotice = target
                ? (triggerNoticePrefix + '，正在重连并返回房间 ' + target + '…')
                : (triggerNoticePrefix + '，正在自动重连…');
            return {
                action: 'schedule_reconnect',
                delayMs: nextDelayMs,
                attempt,
                targetRoomCode: target,
                snapshot: getSnapshot(),
            };
        }

        function onOnline() {
            online = true;
            lastOnlineAt = nowFn();
            if (wsReadyState === 1) {
                phase = 'online';
                attempt = 0;
                nextDelayMs = null;
                lastNotice = '';
                return {
                    action: 'none',
                    delayMs: 0,
                    attempt: 0,
                    targetRoomCode: '',
                    snapshot: getSnapshot(),
                };
            }
            return startReconnectCycle('网络已恢复');
        }

        function onWsDisconnected() {
            wsReadyState = 3;
            if (!online || phase === 'offline') {
                return {
                    action: 'wait_online',
                    delayMs: null,
                    attempt,
                    targetRoomCode: getEligibleRoomCode(),
                    snapshot: getSnapshot(),
                };
            }
            if (phase === 'reconnecting') {
                return onReconnectAttemptFailed();
            }
            return startReconnectCycle('信令连接已断开');
        }

        function onReconnectAttemptFailed() {
            wsReadyState = 3;
            if (!online) {
                phase = 'offline';
                nextDelayMs = null;
                return {
                    action: 'wait_online',
                    delayMs: null,
                    attempt,
                    targetRoomCode: getEligibleRoomCode(),
                    snapshot: getSnapshot(),
                };
            }
            if (attempt >= cfg.maxReconnectAttempts) {
                phase = 'degraded';
                nextDelayMs = null;
                lastNotice = '自动重连未成功，请点击手动重连或检查网络';
                return {
                    action: 'give_up',
                    delayMs: null,
                    attempt,
                    targetRoomCode: getEligibleRoomCode(),
                    snapshot: getSnapshot(),
                };
            }
            attempt += 1;
            phase = 'reconnecting';
            const idx = Math.min(attempt - 1, cfg.reconnectDelaysMs.length - 1);
            nextDelayMs = cfg.reconnectDelaysMs[idx];
            const target = getEligibleRoomCode();
            lastNotice = target
                ? ('正在重试连接房间 ' + target + '（第 ' + attempt + '/' + cfg.maxReconnectAttempts + ' 次）…')
                : ('正在重试连接（第 ' + attempt + '/' + cfg.maxReconnectAttempts + ' 次）…');
            return {
                action: 'schedule_reconnect',
                delayMs: nextDelayMs,
                attempt,
                targetRoomCode: target,
                snapshot: getSnapshot(),
            };
        }

        function onRoomRejoined(code) {
            const norm = normalizeRoomCode(code) || activeRoomCode;
            if (norm) {
                activeRoomCode = norm;
                roomSavedAt = nowFn();
                explicitlyLeftRoom = false;
            }
            online = true;
            wsReadyState = 1;
            phase = 'online';
            attempt = 0;
            nextDelayMs = null;
            lastRecoveredAt = nowFn();
            lastNotice = norm ? ('已重新回到房间 ' + norm) : '连接已恢复';
            return getSnapshot();
        }

        function onRoomNotFound() {
            activeRoomCode = '';
            roomSavedAt = 0;
            explicitlyLeftRoom = true;
            if (online && wsReadyState === 1) {
                phase = 'online';
                attempt = 0;
                nextDelayMs = null;
            }
            lastNotice = '原房间已失效，已切回局域网发现模式';
            return getSnapshot();
        }

        function requestManualRetry(optsRetry) {
            const force = !!(optsRetry && optsRetry.force);
            if (!online && !force) {
                return {
                    action: 'wait_online',
                    delayMs: null,
                    attempt: 0,
                    targetRoomCode: getEligibleRoomCode(),
                    snapshot: getSnapshot(),
                };
            }
            if (force) online = true;
            attempt = 1;
            phase = 'reconnecting';
            nextDelayMs = 0;
            const target = getEligibleRoomCode();
            lastNotice = target ? ('正在手动重连房间 ' + target + '…') : '正在手动重连…';
            return {
                action: 'reconnect_now',
                delayMs: 0,
                attempt,
                targetRoomCode: target,
                snapshot: getSnapshot(),
            };
        }

        return {
            config: cfg,
            setRoomContext,
            setWsState,
            onOffline,
            onOnline,
            onWsDisconnected,
            onReconnectAttemptFailed,
            onRoomRejoined,
            onRoomNotFound,
            requestManualRetry,
            getBannerViewModel,
            getSnapshot,
        };
    }

    function createSwUpdateStore(options) {
        const opts = options && typeof options === 'object' ? options : {};
        const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();

        let state = 'idle';
        let hasWaitingWorker = false;
        let hasActiveTransfer = Boolean(opts.initialActiveTransfer);
        let dismissed = false;
        let reloadedOnce = false;
        let pendingVersion = '';
        let detectedAt = null;
        let notice = '';

        function getCapsuleViewModel() {
            const visible = hasWaitingWorker && !dismissed && state !== 'reloading';
            let text = '';
            let buttonText = '立即刷新';
            let canApplyNow = false;

            if (state === 'applying') {
                text = '正在切换到新版本…';
                buttonText = '刷新中…';
                canApplyNow = false;
            } else if (state === 'deferred_busy' || (hasWaitingWorker && hasActiveTransfer)) {
                text = pendingVersion
                    ? ('发现新版本 ' + pendingVersion + '，当前传输完成后可刷新')
                    : '发现新版本，当前传输完成后可刷新';
                buttonText = '传输中暂缓';
                canApplyNow = false;
            } else if (hasWaitingWorker) {
                text = pendingVersion
                    ? ('发现新版本 ' + pendingVersion + '，点击刷新生效')
                    : '发现新版本，点击刷新立即生效';
                buttonText = '立即刷新';
                canApplyNow = true;
            }

            return {
                visible,
                state,
                busy: hasActiveTransfer,
                canApplyNow,
                text,
                buttonText,
                version: pendingVersion,
            };
        }

        function getSnapshot() {
            return {
                state,
                hasWaitingWorker,
                hasActiveTransfer,
                dismissed,
                reloadedOnce,
                pendingVersion,
                detectedAt,
                notice,
                capsule: getCapsuleViewModel(),
            };
        }

        function onWaitingWorkerFound(detail) {
            const d = detail && typeof detail === 'object' ? detail : {};
            const ver = sanitizeVersionLabel(d.version);
            if (ver) pendingVersion = ver;
            hasWaitingWorker = true;
            dismissed = false;
            detectedAt = nowFn();

            if (reloadedOnce) {
                state = 'reloading';
                return getSnapshot();
            }
            if (hasActiveTransfer) {
                state = 'deferred_busy';
                notice = '发现新版本，已为您暂缓至传输完成后刷新';
            } else {
                state = 'update_ready';
                notice = '发现新版本，点击刷新立即生效';
            }
            return getSnapshot();
        }

        function onTransferActivityChange(isActive) {
            hasActiveTransfer = Boolean(isActive);
            if (!hasWaitingWorker || reloadedOnce || state === 'applying') {
                return getSnapshot();
            }
            if (hasActiveTransfer) {
                state = 'deferred_busy';
                notice = '当前正在传输文件，新版本刷新已暂缓';
            } else {
                state = 'update_ready';
                notice = '传输已完成，现在可以刷新到新版本';
            }
            return getSnapshot();
        }

        function requestApplyUpdate(applyOpts) {
            const force = !!(applyOpts && applyOpts.force);
            if (!hasWaitingWorker || reloadedOnce) {
                return { ok: false, action: 'noop', reason: 'no_update', message: '', snapshot: getSnapshot() };
            }
            if (state === 'applying') {
                return { ok: false, action: 'noop', reason: 'already_applying', message: '', snapshot: getSnapshot() };
            }
            if (hasActiveTransfer && !force) {
                state = 'deferred_busy';
                notice = '当前有文件正在传输，请待传输完成后再刷新更新';
                return {
                    ok: false,
                    action: 'defer_busy',
                    reason: 'active_transfer',
                    message: notice,
                    snapshot: getSnapshot(),
                };
            }
            state = 'applying';
            notice = '正在应用新版本…';
            return {
                ok: true,
                action: 'post_skip_waiting',
                reason: force ? 'forced_by_user' : 'user_confirmed',
                message: 'SKIP_WAITING',
                snapshot: getSnapshot(),
            };
        }

        function onControllerChange(ccOpts) {
            const cfg = ccOpts && typeof ccOpts === 'object' ? ccOpts : {};
            const hadControllerBefore = cfg.hadControllerBefore !== false;

            if (reloadedOnce) {
                return { shouldReload: false, reason: 'already_reloaded', snapshot: getSnapshot() };
            }
            if (!hadControllerBefore && state === 'idle') {
                return { shouldReload: false, reason: 'initial_claim', snapshot: getSnapshot() };
            }
            if (state === 'applying') {
                reloadedOnce = true;
                state = 'reloading';
                notice = '新版本已就绪，正在刷新页面';
                return { shouldReload: true, reason: 'user_applied_update', snapshot: getSnapshot() };
            }
            if (hasActiveTransfer) {
                hasWaitingWorker = true;
                state = 'deferred_busy';
                notice = '后台已更新缓存，待当前传输完成后可刷新页面';
                return { shouldReload: false, reason: 'deferred_active_transfer', snapshot: getSnapshot() };
            }
            // 未经用户点击的主动 controllerchange（如旧版 SW skipWaiting）：展示提示胶囊而非强刷打断
            hasWaitingWorker = true;
            state = 'update_ready';
            notice = '发现新版本，点击刷新立即生效';
            return { shouldReload: false, reason: 'unsolicited_controller_change', snapshot: getSnapshot() };
        }

        function dismiss() {
            dismissed = true;
            return getSnapshot();
        }

        return {
            onWaitingWorkerFound,
            onTransferActivityChange,
            requestApplyUpdate,
            onControllerChange,
            dismiss,
            getCapsuleViewModel,
            getSnapshot,
        };
    }

    function extractConfigVersion(configJs) {
        const lines = String(configJs || '').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
            const trimmed = lines[i].trim();
            if (!trimmed || trimmed.indexOf('//') === 0 || trimmed.indexOf('*') === 0) continue;
            if (/\bversion\s*:/.test(trimmed)) {
                const m = trimmed.match(/['"](v\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?)['"]/i);
                if (m) return m[1];
            }
        }
        return '';
    }

    function extractHtmlVersion(indexHtml) {
        const m = String(indexHtml || '').match(/id=["']appVersion["'][^>]*>([^<]+)</i);
        if (!m) return '';
        const vm = m[1].match(/(v\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?)/i);
        return vm ? vm[1] : '';
    }

    function extractSwVersion(serviceWorkerJs) {
        const m = String(serviceWorkerJs || '').match(/CACHE_NAME\s*=\s*['"]suishouchuan-(v\d+\.\d+\.\d+(?:-[a-z0-9][a-z0-9.-]*)?)['"]/i);
        return m ? m[1] : '';
    }

    function checkVersionTriad(sources) {
        const src = sources && typeof sources === 'object' ? sources : {};
        const configVersion = extractConfigVersion(src.configJs);
        const htmlVersion = extractHtmlVersion(src.indexHtml);
        const swVersion = extractSwVersion(src.serviceWorkerJs);
        const mismatches = [];

        if (!configVersion) mismatches.push('MISSING_CONFIG_VERSION');
        if (!htmlVersion) mismatches.push('MISSING_HTML_VERSION');
        if (!swVersion) mismatches.push('MISSING_SW_VERSION');

        if (configVersion && htmlVersion && configVersion !== htmlVersion) {
            mismatches.push('CONFIG_HTML_MISMATCH:' + configVersion + '!=' + htmlVersion);
        }
        if (configVersion && swVersion && configVersion !== swVersion) {
            mismatches.push('CONFIG_SW_MISMATCH:' + configVersion + '!=' + swVersion);
        }
        if (htmlVersion && swVersion && htmlVersion !== swVersion) {
            mismatches.push('HTML_SW_MISMATCH:' + htmlVersion + '!=' + swVersion);
        }

        const ok = mismatches.length === 0 && Boolean(configVersion);
        return {
            ok,
            version: ok ? configVersion : '',
            configVersion,
            htmlVersion,
            swVersion,
            mismatches,
        };
    }

    const api = {
        DEFAULT_CONFIG,
        normalizeRoomCode,
        extractRoomCodeFromQrPayload,
        classifyPageHide,
        classifyPageShow,
        classifyQrCameraFailure,
        createNetworkRecoveryStore,
        createSwUpdateStore,
        checkVersionTriad,
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (globalScope) {
        globalScope.UxLifecycleModel = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
