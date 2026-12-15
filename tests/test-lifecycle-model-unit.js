#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const repoDir = path.resolve(__dirname, '..');
const lifecycleSrcPath = path.join(repoDir, 'client', 'scripts', 'ux-lifecycle-model.js');
const transferSrcPath = path.join(repoDir, 'client', 'scripts', 'ux-transfer-model.js');

function loadRealBrowserModules() {
    const sandbox = {
        console,
        Date,
        Math,
        Set,
        Map,
        URL,
        Array,
        Object,
        Number,
        String,
        Boolean,
        RegExp,
        Error,
        TypeError,
        Uint8Array,
        ArrayBuffer,
        Promise,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    vm.runInContext(fs.readFileSync(transferSrcPath, 'utf8'), sandbox, {
        filename: 'ux-transfer-model.js',
    });
    vm.runInContext(fs.readFileSync(lifecycleSrcPath, 'utf8'), sandbox, {
        filename: 'ux-lifecycle-model.js',
    });

    assert.ok(sandbox.UxTransferModel, 'UxTransferModel must attach to window');
    assert.ok(sandbox.UxLifecycleModel, 'UxLifecycleModel must attach to window');
    return {
        TransferModel: sandbox.UxTransferModel,
        LifecycleModel: sandbox.UxLifecycleModel,
    };
}

function run() {
    const { TransferModel, LifecycleModel } = loadRealBrowserModules();
    let passed = 0;

    // Case 1: pagehide (bfcache vs teardown) & pageshow (restore vs initial)
    {
        const frozen = LifecycleModel.classifyPageHide({
            persisted: true,
            hasActiveTransfer: true,
            cameraActive: true,
        });
        assert.strictEqual(frozen.mode, 'bfcache_freeze');
        assert.strictEqual(frozen.shouldReleaseTransientUrls, false);
        assert.strictEqual(frozen.shouldDisconnectSignaling, false);
        assert.strictEqual(frozen.shouldStopCamera, true);
        assert.strictEqual(frozen.preserveSessionState, true);
        assert.strictEqual(frozen.transferInterruptedRisk, true);

        const teardown = LifecycleModel.classifyPageHide({
            persisted: false,
            hasActiveTransfer: false,
            cameraActive: true,
        });
        assert.strictEqual(teardown.mode, 'unload_teardown');
        assert.strictEqual(teardown.shouldReleaseTransientUrls, true);
        assert.strictEqual(teardown.shouldDisconnectSignaling, true);
        assert.strictEqual(teardown.shouldStopCamera, true);
        assert.strictEqual(teardown.preserveSessionState, false);

        const initShow = LifecycleModel.classifyPageShow({
            persisted: false,
            isOnline: true,
            wsReadyState: 3,
            activeRoomCode: 'ABC234',
        });
        assert.strictEqual(initShow.mode, 'initial_load');
        assert.strictEqual(initShow.shouldReconnect, false);

        const restored = LifecycleModel.classifyPageShow({
            persisted: true,
            isOnline: true,
            wsReadyState: 3,
            activeRoomCode: 'abc234',
        });
        assert.strictEqual(restored.mode, 'bfcache_restore');
        assert.strictEqual(restored.shouldReconnect, true);
        assert.strictEqual(restored.shouldRejoinRoom, true);
        assert.strictEqual(restored.targetRoomCode, 'ABC234');
        assert.strictEqual(restored.shouldCheckSwUpdate, true);
        passed += 1;
    }

    // Case 2: online/offline backoff schedule, degraded fallback, manual retry and auto-rejoin
    {
        let clock = 1000;
        const net = LifecycleModel.createNetworkRecoveryStore({
            now: () => clock,
            initialOnline: true,
            initialWsReadyState: 1,
        });
        net.setRoomContext({ code: 'ab23cd', savedAt: clock });

        clock += 2000;
        net.setWsState(3);
        const offSnap = net.onOffline();
        assert.strictEqual(offSnap.phase, 'offline');
        assert.strictEqual(offSnap.banner.visible, true);
        assert.strictEqual(offSnap.banner.tone, 'offline');
        assert.strictEqual(offSnap.banner.showRetryBtn, false);

        clock += 3000;
        const r1 = net.onOnline();
        assert.strictEqual(r1.action, 'schedule_reconnect');
        assert.strictEqual(r1.delayMs, 600);
        assert.strictEqual(r1.attempt, 1);
        assert.strictEqual(r1.targetRoomCode, 'AB23CD');

        const r2 = net.onReconnectAttemptFailed();
        assert.strictEqual(r2.action, 'schedule_reconnect');
        assert.strictEqual(r2.delayMs, 1500);
        assert.strictEqual(r2.attempt, 2);

        const r3 = net.onReconnectAttemptFailed();
        assert.strictEqual(r3.delayMs, 3000);
        assert.strictEqual(r3.attempt, 3);

        const r4 = net.onReconnectAttemptFailed();
        assert.strictEqual(r4.delayMs, 5000);
        assert.strictEqual(r4.attempt, 4);

        const r5 = net.onReconnectAttemptFailed();
        assert.strictEqual(r5.action, 'give_up');
        assert.strictEqual(r5.snapshot.phase, 'degraded');
        assert.strictEqual(r5.snapshot.banner.showRetryBtn, true);

        const manual = net.requestManualRetry();
        assert.strictEqual(manual.action, 'reconnect_now');
        assert.strictEqual(manual.delayMs, 0);
        assert.strictEqual(manual.targetRoomCode, 'AB23CD');

        clock += 500;
        const openRes = net.setWsState(1);
        assert.strictEqual(openRes.action, 'rejoin_room');
        assert.strictEqual(openRes.code, 'AB23CD');
        assert.strictEqual(openRes.recovered, true);

        const joined = net.onRoomRejoined('AB23CD');
        assert.strictEqual(joined.phase, 'online');
        assert.strictEqual(joined.banner.visible, false);
        passed += 1;
    }

    // Case 3: explicit leave, 30-min TTL expiry, ROOM_NOT_FOUND, and healthy-WS online no-op
    {
        let clock = 5000;
        const net = LifecycleModel.createNetworkRecoveryStore({
            now: () => clock,
            initialOnline: true,
            initialWsReadyState: 1,
        });
        net.setRoomContext({ code: 'XY98ZW', savedAt: clock });

        const noop = net.onOnline();
        assert.strictEqual(noop.action, 'none');

        net.setRoomContext({ explicitlyLeft: true });
        net.setWsState(3);
        net.onOffline();
        const afterLeave = net.onOnline();
        assert.strictEqual(afterLeave.action, 'schedule_reconnect');
        assert.strictEqual(afterLeave.targetRoomCode, '');

        net.setWsState(1);
        net.setRoomContext({ code: 'TTL123', savedAt: clock });
        clock += 31 * 60 * 1000;
        net.setWsState(3);
        const wsDrop = net.onWsDisconnected();
        assert.strictEqual(wsDrop.action, 'schedule_reconnect');
        assert.strictEqual(wsDrop.targetRoomCode, '');

        net.setWsState(1);
        net.setRoomContext({ code: 'GONE99', savedAt: clock });
        const notFound = net.onRoomNotFound();
        assert.strictEqual(notFound.activeRoomCode, '');
        assert.strictEqual(notFound.explicitlyLeftRoom, true);
        assert.ok(notFound.lastNotice.includes('局域网'));
        passed += 1;
    }

    // Case 4: QR camera failure classifier across all 7 categories
    {
        const c1 = LifecycleModel.classifyQrCameraFailure({ isSecureContext: false });
        assert.strictEqual(c1.code, 'insecure_context');
        assert.strictEqual(c1.canRetryCamera, false);
        assert.strictEqual(c1.recommendAlbum, true);

        const c2 = LifecycleModel.classifyQrCameraFailure({ isSecureContext: true, hasMediaDevices: false });
        assert.strictEqual(c2.code, 'unsupported_api');
        assert.strictEqual(c2.recommendManualCode, true);

        const c3 = LifecycleModel.classifyQrCameraFailure({ errorName: 'NotAllowedError' });
        assert.strictEqual(c3.code, 'permission_denied');
        assert.strictEqual(c3.canRetryCamera, true);
        assert.strictEqual(c3.recommendAlbum, true);

        const c4 = LifecycleModel.classifyQrCameraFailure({ errorName: 'NotFoundError' });
        assert.strictEqual(c4.code, 'no_camera');
        assert.strictEqual(c4.canRetryCamera, false);

        const c5 = LifecycleModel.classifyQrCameraFailure({ errorName: 'NotReadableError' });
        assert.strictEqual(c5.code, 'camera_busy');
        assert.strictEqual(c5.canRetryCamera, true);

        const c6a = LifecycleModel.classifyQrCameraFailure({ errorName: 'OverconstrainedError', relaxedTried: false });
        assert.strictEqual(c6a.code, 'constraint_error');
        assert.strictEqual(c6a.canRetryRelaxed, true);

        const c6b = LifecycleModel.classifyQrCameraFailure({ errorName: 'OverconstrainedError', relaxedTried: true });
        assert.strictEqual(c6b.code, 'constraint_error');
        assert.strictEqual(c6b.canRetryRelaxed, false);

        const c7 = LifecycleModel.classifyQrCameraFailure({ errorName: 'WeirdBrowserError' });
        assert.strictEqual(c7.code, 'unknown');
        assert.strictEqual(c7.recommendAlbum, true);
        passed += 1;
    }

    // Case 5: QR room code extraction + unsafe scheme blocking
    {
        // Node vm 沙箱跨 realm 对象的原型与主 realm 不同，deepStrictEqual 会误判；改为逐字段严格比较
        const direct = LifecycleModel.extractRoomCodeFromQrPayload('abc234');
        assert.strictEqual(direct.ok, true);
        assert.strictEqual(direct.code, 'ABC234');
        assert.strictEqual(direct.source, 'direct');
        assert.strictEqual(direct.reason, '');
        const fromQuery = LifecycleModel.extractRoomCodeFromQrPayload('https://177-201-224-153.sslip.io/?room=k9m2p4');
        assert.strictEqual(fromQuery.ok, true);
        assert.strictEqual(fromQuery.code, 'K9M2P4');
        assert.strictEqual(fromQuery.source, 'query');
        assert.strictEqual(fromQuery.reason, '');
        const fromHash = LifecycleModel.extractRoomCodeFromQrPayload('https://example.test/#room=Z8X7C6');
        assert.strictEqual(fromHash.ok, true);
        assert.strictEqual(fromHash.code, 'Z8X7C6');
        assert.strictEqual(fromHash.source, 'hash');
        assert.strictEqual(fromHash.reason, '');
        const xss = LifecycleModel.extractRoomCodeFromQrPayload('javascript:alert(1)?room=ABC234');
        assert.strictEqual(xss.ok, false);
        assert.strictEqual(xss.reason, 'unsafe_scheme');

        const dataUrl = LifecycleModel.extractRoomCodeFromQrPayload('data:text/html,<script>alert(1)</script>');
        assert.strictEqual(dataUrl.ok, false);
        assert.strictEqual(dataUrl.reason, 'unsafe_scheme');

        const bad = LifecycleModel.extractRoomCodeFromQrPayload('https://example.test/?room=TOO_LONG_99');
        assert.strictEqual(bad.ok, false);
        assert.strictEqual(bad.reason, 'invalid_format');
        passed += 1;
    }

    // Case 6: SW update capsule happy path + single-reload latch
    {
        const sw = LifecycleModel.createSwUpdateStore();
        const found = sw.onWaitingWorkerFound({ version: 'v1.0.6-rc6' });
        assert.strictEqual(found.state, 'update_ready');
        assert.strictEqual(found.capsule.visible, true);
        assert.strictEqual(found.capsule.canApplyNow, true);

        const apply = sw.requestApplyUpdate();
        assert.strictEqual(apply.ok, true);
        assert.strictEqual(apply.action, 'post_skip_waiting');
        assert.strictEqual(apply.message, 'SKIP_WAITING');

        const cc1 = sw.onControllerChange({ hadControllerBefore: true });
        assert.strictEqual(cc1.shouldReload, true);
        assert.strictEqual(cc1.reason, 'user_applied_update');

        const cc2 = sw.onControllerChange({ hadControllerBefore: true });
        assert.strictEqual(cc2.shouldReload, false);
        assert.strictEqual(cc2.reason, 'already_reloaded');
        passed += 1;
    }

    // Case 7: SW initial first-visit claim must NOT reload page
    {
        const sw = LifecycleModel.createSwUpdateStore();
        const cc = sw.onControllerChange({ hadControllerBefore: false });
        assert.strictEqual(cc.shouldReload, false);
        assert.strictEqual(cc.reason, 'initial_claim');
        assert.strictEqual(sw.getSnapshot().capsule.visible, false);
        passed += 1;
    }

    // Case 8: SW update deferred during active transfer, auto-promoted on completion
    {
        const sw = LifecycleModel.createSwUpdateStore({ initialActiveTransfer: true });
        const s1 = sw.onWaitingWorkerFound({ version: 'v1.1.0-rc1' });
        assert.strictEqual(s1.state, 'deferred_busy');
        assert.strictEqual(s1.capsule.visible, true);
        assert.strictEqual(s1.capsule.canApplyNow, false);
        assert.strictEqual(s1.capsule.busy, true);

        const blocked = sw.requestApplyUpdate();
        assert.strictEqual(blocked.ok, false);
        assert.strictEqual(blocked.action, 'defer_busy');

        const unsolicited = sw.onControllerChange({ hadControllerBefore: true });
        assert.strictEqual(unsolicited.shouldReload, false);
        assert.strictEqual(unsolicited.reason, 'deferred_active_transfer');

        const s2 = sw.onTransferActivityChange(false);
        assert.strictEqual(s2.state, 'update_ready');
        assert.strictEqual(s2.capsule.canApplyNow, true);

        const okApply = sw.requestApplyUpdate();
        assert.strictEqual(okApply.ok, true);
        assert.strictEqual(okApply.action, 'post_skip_waiting');
        passed += 1;
    }

    // Case 9: SW dismiss/snooze & explicit force override
    {
        const sw = LifecycleModel.createSwUpdateStore({ initialActiveTransfer: true });
        sw.onWaitingWorkerFound({ version: 'v1.0.6-rc6' });
        sw.dismiss();
        assert.strictEqual(sw.getCapsuleViewModel().visible, false);

        const forced = sw.requestApplyUpdate({ force: true });
        assert.strictEqual(forced.ok, true);
        assert.strictEqual(forced.reason, 'forced_by_user');
        passed += 1;
    }

    // Case 10: Real-repo version triad check + drift detection
    let detectedVersion = '';
    {
        const configJs = fs.readFileSync(path.join(repoDir, 'server', 'config.js'), 'utf8');
        const indexHtml = fs.readFileSync(path.join(repoDir, 'client', 'index.html'), 'utf8');
        const swJs = fs.readFileSync(path.join(repoDir, 'client', 'service-worker.js'), 'utf8');

        const triad = LifecycleModel.checkVersionTriad({ configJs, indexHtml, serviceWorkerJs: swJs });
        assert.strictEqual(triad.ok, true, 'Real repo version triad must match: ' + JSON.stringify(triad));
        assert.ok(triad.version.startsWith('v'));
        detectedVersion = triad.version;

        const drifted = LifecycleModel.checkVersionTriad({
            configJs: "module.exports = { version: process.env.APP_VERSION || 'v1.1.0-rc1' };",
            indexHtml: '<div id="appVersion">版本 v1.0.6-rc5</div>',
            serviceWorkerJs: "const CACHE_NAME = 'suishouchuan-v1.0.6-rc5';",
        });
        assert.strictEqual(drifted.ok, false);
        assert.ok(drifted.mismatches.some(m => m.startsWith('CONFIG_HTML_MISMATCH:')));
        assert.ok(drifted.mismatches.some(m => m.startsWith('CONFIG_SW_MISMATCH:')));
        passed += 1;
    }

    // Case 11: P0-1 warm-DC sync transfer-state('sending') before enqueueSendBatch reconciliation
    {
        let clock = 10000;
        const store = TransferModel.createTransferStore({ now: () => clock });
        const f1 = { name: 'report.txt', size: 1024, type: 'text/plain' };
        const f2 = { name: 'slides.pdf', size: 2048, type: 'application/pdf' };

        store.onTransferState({
            peerId: 'peer_warm',
            peerName: '手机 1',
            state: 'sending',
            name: 'report.txt',
            size: 1024,
            transferId: 'warm_tx_1',
        });
        store.enqueueSendBatch({
            peerId: 'peer_warm',
            peerName: '手机 1',
            files: [f1, f2],
        });

        const mid = store.getSnapshot();
        assert.strictEqual(mid.counts.total, 2, 'Must merge orphan active instead of creating ghost queued');
        assert.strictEqual(mid.counts.active, 1);
        assert.strictEqual(mid.counts.queued, 1);

        store.onTransferState({
            peerId: 'peer_warm',
            state: 'idle',
            reason: '通道断开',
            retryable: true,
        });
        const dropped = store.getSnapshot();
        assert.strictEqual(dropped.counts.retryableSend, 2);
        assert.strictEqual(dropped.hasActive, false);

        const plans = store.takeRetryFiles();
        assert.strictEqual(plans.length, 1);
        assert.strictEqual(plans[0].files.length, 2);
        store.enqueueSendBatch({ peerId: 'peer_warm', files: plans[0].files });
        store.onTransferState({ peerId: 'peer_warm', state: 'sending', name: 'report.txt', size: 1024, transferId: 'warm_tx_2' });
        store.onTransferState({ peerId: 'peer_warm', state: 'idle' });
        store.onTransferState({ peerId: 'peer_warm', state: 'sending', name: 'slides.pdf', size: 2048, transferId: 'warm_tx_3' });
        store.onTransferState({ peerId: 'peer_warm', state: 'idle' });

        const doneSnap = store.getSnapshot();
        assert.strictEqual(doneSnap.counts.total, 2);
        assert.strictEqual(doneSnap.counts.done, 2);
        assert.strictEqual(doneSnap.counts.queued, 0);
        assert.strictEqual(doneSnap.hasActive, false);
        passed += 1;
    }

    // Case 12: Cross-model integration (TransferStore.hasActive <-> SwUpdateStore deferral)
    {
        const store = TransferModel.createTransferStore();
        const sw = LifecycleModel.createSwUpdateStore();
        const f1 = { name: 'chunk.bin', size: 4096, type: 'application/octet-stream' };

        store.onTransferState({ peerId: 'p2', state: 'sending', name: 'chunk.bin', size: 4096, transferId: 't_sw_1' });
        store.enqueueSendBatch({ peerId: 'p2', files: [f1] });
        sw.onTransferActivityChange(store.getSnapshot().hasActive);
        sw.onWaitingWorkerFound({ version: 'v1.1.0-rc1' });

        assert.strictEqual(sw.getSnapshot().state, 'deferred_busy');
        assert.strictEqual(sw.requestApplyUpdate().action, 'defer_busy');

        store.onTransferState({ peerId: 'p2', state: 'idle' });
        assert.strictEqual(store.getSnapshot().hasActive, false);
        sw.onTransferActivityChange(store.getSnapshot().hasActive);
        assert.strictEqual(sw.getSnapshot().state, 'update_ready');
        assert.strictEqual(sw.requestApplyUpdate().action, 'post_skip_waiting');
        passed += 1;
    }

    assert.strictEqual(passed, 12);
    console.log('LIFECYCLE_MODEL_UNIT_PASS cases=' + passed + ' version=' + detectedVersion);
}

run();
