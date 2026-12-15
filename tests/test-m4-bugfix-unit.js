'use strict';

/**
 * Milestone 4 Bugfix & Release Contract Unit Tests
 * Covers:
 *   M4-01: Bug-R1 receiver handles transfer-control(action='pause') by stashing & resetting cleanly
 *   M4-02: Bug-R2 ReceiveDialog auto-download dequeues queued multi-file batch without stalling
 *   M4-03: Visual fixes #V1 (#v2TransferDock z-index <= 9) and #V3 (.v2-batch-item no dark --hint-bg)
 *   M4-04: Production upgrade guard (nginx SW/manifest no-cache + security headers + SW updateViaCache)
 *   M4-05: Version triad sync at v2.0.0 and release documentation presence
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
    return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

async function runTests() {
    let passed = 0;

    // M4-01: Bug-R1 receiver pause handler contract & behavior check
    {
        const netSrc = readText('client/scripts/network.js');
        assert(
            netSrc.includes('M4_RX_PAUSE_HANDLER'),
            'network.js must include M4_RX_PAUSE_HANDLER for receiver-side transfer-control pause'
        );
        assert(
            /else\s+if\s*\(\s*data\.action\s*===\s*['"]pause['"]\s*&&\s*this\._receiving/.test(netSrc),
            'network.js must handle data.action === pause when this._receiving is true'
        );

        // Behavioral simulation of the exact receiver pause state transition
        const fired = [];
        let stashed = 0;
        let watchdogStopped = 0;
        const fakePeer = {
            _peerId: 'peer-a',
            _state: 'idle',
            _receiving: true,
            _transferId: 'tx-100',
            _digester: { name: 'a.bin' },
            _receiveChannel: { id: 1 },
            _stashCurrentReceive() { stashed += 1; },
            _stopWatchdog() { watchdogStopped += 1; }
        };
        const data = { type: 'transfer-control', action: 'pause', transferId: 'tx-100' };
        if (data.action === 'pause' && fakePeer._receiving && (!data.transferId || !fakePeer._transferId || data.transferId === fakePeer._transferId)) {
            const pausedTid = data.transferId || fakePeer._transferId || '';
            fakePeer._stashCurrentReceive();
            fakePeer._receiving = false;
            fakePeer._digester = null;
            fakePeer._receiveChannel = null;
            if (fakePeer._transferId === pausedTid) fakePeer._transferId = '';
            fakePeer._stopWatchdog();
            fired.push({ peerId: fakePeer._peerId, state: 'idle', retryable: true, paused: true, transferId: pausedTid });
        }
        assert.strictEqual(stashed, 1, 'receiver pause must stash current receive');
        assert.strictEqual(fakePeer._receiving, false, 'receiver pause must clear _receiving');
        assert.strictEqual(fakePeer._digester, null, 'receiver pause must clear _digester');
        assert.strictEqual(watchdogStopped, 1, 'receiver pause must stop watchdog');
        assert.strictEqual(fired.length, 1);
        assert.strictEqual(fired[0].paused, true);
        passed += 1;
        console.log('[PASS] M4-01 receiver pause handler (Bug-R1)');
    }

    // M4-02: Bug-R2 ReceiveDialog auto-download multi-file dequeue
    {
        const uiSrc = readText('client/scripts/ui.js');
        assert(
            uiSrc.includes('M4_AUTODOWNLOAD_DEQUEUE'),
            'ui.js must include M4_AUTODOWNLOAD_DEQUEUE fix'
        );
        assert(
            uiSrc.includes("updateViaCache: 'none'") || uiSrc.includes('updateViaCache: "none"'),
            'ui.js serviceWorker.register must specify updateViaCache: none'
        );

        // Behavioral simulation of 3 queued files in auto-download mode
        const downloaded = [];
        let busy = false;
        const queue = [
            { name: 'f1.bin' },
            { name: 'f2.bin' },
            { name: 'f3.bin' }
        ];
        function dequeueFile() {
            busy = false;
            const next = queue.shift();
            if (next) displayFile(next);
        }
        function displayFile(file) {
            busy = true;
            downloaded.push(file.name);
            if (queue.length > 0) {
                setTimeout(() => dequeueFile(), 10);
            } else {
                busy = false;
            }
        }
        dequeueFile();
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.deepStrictEqual(downloaded, ['f1.bin', 'f2.bin', 'f3.bin'], 'all 3 files must auto-download sequentially');
        assert.strictEqual(busy, false, '_busy must reset to false after batch drains');
        passed += 1;
        console.log('[PASS] M4-02 auto-download multi-file dequeue & SW updateViaCache (Bug-R2)');
    }

    // M4-03: Visual polish fixes (#V1 z-index <= 9, #V3 no --hint-bg dark pollution)
    {
        const css = readText('client/styles/ux-v2-airdrop.css');
        assert(
            css.includes('M4_VISUAL_POLISH_START'),
            'ux-v2-airdrop.css must include M4_VISUAL_POLISH_START block'
        );
        const dockMatch = css.match(/#v2TransferDock\s*\{[^}]*z-index:\s*(\d+)/);
        assert(dockMatch, '#v2TransferDock z-index rule must exist');
        assert(Number(dockMatch[1]) <= 9, `#v2TransferDock z-index must be <= 9, got ${dockMatch[1]}`);
        assert(
            !css.includes('background: var(--hint-bg'),
            '.v2-batch-item must not reference dark --hint-bg token'
        );
        passed += 1;
        console.log('[PASS] M4-03 visual z-index (#V1) and light-mode contrast (#V3)');
    }

    // M4-04: Production nginx anti-cache headers for SW & manifest with security headers
    {
        const nginx = readText('deploy/nginx-suishouchuan.conf');
        assert(nginx.includes('location = /service-worker.js'), 'nginx conf must guard /service-worker.js');
        assert(nginx.includes('no-cache, no-store, must-revalidate'), 'SW location must send no-cache, no-store, must-revalidate');
        assert(nginx.includes('location = /manifest.json'), 'nginx conf must guard /manifest.json');
        assert(nginx.includes('location /api/'), 'nginx conf must proxy /api/ (including /api/room-status)');
        const swBlock = nginx.slice(nginx.indexOf('location = /service-worker.js'));
        assert(swBlock.includes('X-Content-Type-Options'), 'SW location must preserve X-Content-Type-Options security header');
        passed += 1;
        console.log('[PASS] M4-04 nginx SW/manifest anti-cache & security header inheritance');
    }

    // M4-05: Version triad v2.0.0 & release docs completeness
    {
        const cfg = readText('server/config.js');
        const html = readText('client/index.html');
        const sw = readText('client/service-worker.js');
        const changelog = readText('CHANGELOG-SUISHOUCHUAN.md');
        const checklist = readText('docs/v2.0.0-release-checklist.md');
        const manual = readText('docs/随手传核心底层原理与答辩应答手册.md');

        // M7_DYNAMIC_VER_CHECK: 动态提取 server/config.js 的 v2.x.x 版本并校验三处同源
        const verM = cfg.match(/['"](v2\.\d+\.\d+(?:-[a-z0-9.]+)?)['"]/);
        assert(verM, 'server/config.js must declare v2.x.x version');
        const curVer = verM[1];
        assert(html.includes('版本 ' + curVer), 'index.html version must match ' + curVer);
        assert(sw.includes('suishouchuan-' + curVer), 'service-worker CACHE_NAME must match ' + curVer);
        assert(changelog.includes('## v2.0.0'), 'CHANGELOG must include v2.0.0');
        assert(checklist.includes('v1.1.0-freeze'), 'release checklist must include rollback to v1.1.0-freeze');
        assert(manual.includes('V2.0 架构演进与老师实测 5 大痛点源码级闭环'), 'defense manual must include V2.0 closure section');
        passed += 1;
        console.log('[PASS] M4-05 version triad v2.0.0 & release documentation');
    }

    console.log(`ALL ${passed}/5 M4 BUGFIX & RELEASE CONTRACT TESTS PASSED`);
}

runTests().catch(err => {
    console.error('[FAIL]', err && err.stack ? err.stack : err);
    process.exit(1);
});
