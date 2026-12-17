'use strict';
/**
 * Milestone 12 (v3.1.0) Pure Unit Test Suite
 * Validates:
 *   1. Version triad v3.1.0 + #v3AboutVersion sync.
 *   2. Zero-duplication header (3 icons in LAN, #btnScanQr direct scan, zero #btnOpenRoomModal/#btnRoomPill/#btnLeaveRoom).
 *   3. #v3RoomModal deduplication (no #btnScanQr inside modal).
 *   4. #v3InlineRoomCard placement & strict <x-peers> + <x-no-peers> adjacency + #v3LanPeersRoomWrap.
 *   5. Porcelain & Obsidian CSS tokens, 60fps spring curves, Grid 0fr collapse, #v2TransferDock z-index <= 9, a11y queries.
 *   6. v31-inline-room.js pure state-machine behavior across all 5 states.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'client', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'client', 'styles', 'v3-apple.css'), 'utf8');
const swJs = fs.readFileSync(path.join(ROOT, 'client', 'service-worker.js'), 'utf8');
const configJs = fs.readFileSync(path.join(ROOT, 'server', 'config.js'), 'utf8');
const roomJs = fs.readFileSync(path.join(ROOT, 'client', 'scripts', 'room.js'), 'utf8');
const roomGuideJs = fs.readFileSync(path.join(ROOT, 'client', 'scripts', 'ux-room-guide.js'), 'utf8');
const inlineRoomJs = fs.readFileSync(path.join(ROOT, 'client', 'scripts', 'v31-inline-room.js'), 'utf8');
const { computeLayoutState, formatCountdown } = require(path.join(ROOT, 'client', 'scripts', 'v31-inline-room.js'));

let passed = 0;
function test(name, fn) {
    fn();
    passed += 1;
    console.log('  PASS:', name);
}

console.log('[M12 v3.1.0 Unit Suite]');

test('1. Version triad synced to v3.1.0 across config.js, index.html, service-worker.js', () => {
    assert.ok(configJs.includes("'v3.1.0'"), 'server/config.js missing v3.1.0');
    assert.ok(/id="appVersion"[^>]*>v3\.1\.0</.test(indexHtml), 'index.html #appVersion missing v3.1.0');
    assert.ok(/id="v3AboutVersion"[^>]*>v3\.1\.0</.test(indexHtml), 'index.html #v3AboutVersion missing v3.1.0');
    assert.ok(swJs.includes("CACHE_NAME = 'suishouchuan-v3.1.0'"), 'service-worker.js missing suishouchuan-v3.1.0');
    assert.ok(swJs.includes("'scripts/v31-inline-room.js'"), 'service-worker.js urlsToCache missing v31-inline-room.js');
});

test('2. Header zero-duplication: #btnScanQr + #btnTransferHub + #btnThemeToggle only', () => {
    const headerMatch = indexHtml.match(/<header class="v3-header">[\s\S]*?<\/header>/);
    assert.ok(headerMatch, 'missing <header class="v3-header">');
    const hdr = headerMatch[0];
    assert.ok(hdr.includes('id="btnScanQr"'), 'header missing #btnScanQr');
    assert.ok(hdr.includes('id="btnTransferHub"'), 'header missing #btnTransferHub');
    assert.ok(hdr.includes('id="btnThemeToggle"'), 'header missing #btnThemeToggle');
    assert.ok(!hdr.includes('id="btnOpenRoomModal"'), 'header must not contain legacy #btnOpenRoomModal');
    assert.ok(!hdr.includes('id="btnRoomPill"'), 'header must not contain #btnRoomPill');
    assert.ok(!hdr.includes('id="btnLeaveRoom"'), 'header must not contain #btnLeaveRoom');
});

test('3. #v3RoomModal deduplicated (zero #btnScanQr inside room modal; unique #btnScanQr globally)', () => {
    const scanIdMatches = indexHtml.match(/id="btnScanQr"/g) || [];
    assert.strictEqual(scanIdMatches.length, 1, 'id="btnScanQr" must appear exactly once (in header)');
    const modalMatch = indexHtml.match(/<div id="v3RoomModal"[\s\S]*?<div id="v3LeaveConfirmModal"/);
    assert.ok(modalMatch, 'missing #v3RoomModal block');
    assert.ok(!modalMatch[0].includes('id="btnScanQr"'), '#v3RoomModal must not contain duplicate #btnScanQr');
    assert.ok(modalMatch[0].includes('id="btnCreateRoom"'), '#v3RoomModal missing #btnCreateRoom');
    assert.ok(modalMatch[0].includes('id="roomCodeInput"'), '#v3RoomModal missing #roomCodeInput');
    assert.ok(modalMatch[0].includes('id="rejoinBanner"'), '#v3RoomModal missing #rejoinBanner');
});

test('4. Main stage DOM order preserves <x-peers> + <x-no-peers> adjacency and inline room card', () => {
    const idxInline = indexHtml.indexOf('id="v3InlineRoomCard"');
    const idxSearch = indexHtml.indexOf('id="v2RoomSearchBar"');
    const idxPeers = indexHtml.indexOf('<x-peers class="center"></x-peers>');
    const idxLanWrap = indexHtml.indexOf('id="v3LanPeersRoomWrap"');
    assert.ok(idxInline > 0 && idxSearch > idxInline && idxPeers > idxSearch && idxLanWrap > idxPeers,
        'stage element order must be inlineRoom -> searchBar -> x-peers -> x-no-peers -> lanPeersRoomWrap');
    assert.ok(/<x-peers class="center"><\/x-peers>\r?\n\s{4,8}<x-no-peers/.test(indexHtml),
        '<x-peers> and <x-no-peers> must stay strictly adjacent');
    assert.ok(indexHtml.includes('id="inlineQrImage"'), 'missing #inlineQrImage');
    assert.ok(indexHtml.includes('id="inlineRoomCodeSlots"'), 'missing #inlineRoomCodeSlots');
    assert.ok(indexHtml.includes('id="inlineShareUrlText"'), 'missing #inlineShareUrlText');
    assert.ok(indexHtml.includes('id="btnInlineToggleQr"'), 'missing #btnInlineToggleQr');
    assert.ok(indexHtml.includes('id="btnPeersOpenRoom"'), 'missing #btnPeersOpenRoom');
    assert.ok(indexHtml.includes('scripts/v31-inline-room.js'), 'index.html missing v31-inline-room.js script');
});

test('5. Flagship Porcelain & Obsidian CSS tokens, motion curves, Grid collapse, z-index & a11y', () => {
    assert.ok(css.includes('#F6F7FA'), 'missing Porcelain light canvas #F6F7FA');
    assert.ok(css.includes('#090B10'), 'missing Obsidian dark canvas #090B10');
    assert.ok(css.includes('#14171F'), 'missing light primary ink #14171F');
    assert.ok(css.includes('#F4F6FA'), 'missing dark primary ivory #F4F6FA');
    assert.ok(css.includes('--ease-spring:'), 'missing --ease-spring');
    assert.ok(css.includes('--ease-sheet:'), 'missing --ease-sheet');
    assert.ok(css.includes('--ease-pop:'), 'missing --ease-pop');
    assert.ok(css.includes('.v3-inline-room'), 'missing .v3-inline-room');
    assert.ok(css.includes('grid-template-rows: 0fr'), 'missing CSS Grid 0fr collapse');
    assert.ok(css.includes('min-height: 0'), 'missing min-height: 0 for zero-jitter Grid collapse');
    assert.ok(css.includes('.v3-header'), 'missing .v3-header');
    assert.ok(css.includes('.v2-fanout-bar') && css.includes('.v3-peer-check'), 'missing fanout classes');
    const dockMatch = css.match(/#v2TransferDock\s*\{[^}]*z-index:\s*(\d+)/);
    assert.ok(dockMatch && Number(dockMatch[1]) <= 9, '#v2TransferDock z-index must be <= 9');
    assert.ok(!css.includes('background: var(--hint-bg'), 'forbidden --hint-bg token found');
    assert.ok(css.includes('backdrop-filter: none !important'), 'missing large-room zero backdrop-filter guardrail');
    assert.ok(css.includes('data-is-owner="true"'), 'missing data-is-owner="true" owner badge rule');
    assert.ok(css.includes('prefers-reduced-motion: reduce'), 'missing reduced-motion a11y');
    assert.ok(css.includes('prefers-reduced-transparency: reduce'), 'missing reduced-transparency a11y');
    assert.ok(css.includes('prefers-contrast: more'), 'missing high-contrast a11y');
});

test('6. QR 4-module quiet zone preserved & ux-room-guide decoupled from #btnOpenRoomModal', () => {
    assert.ok(roomJs.includes('createDataURL(8, 32)'), 'room.js must retain createDataURL(8, 32)');
    assert.ok(inlineRoomJs.includes('createDataURL(8, 32)'), 'v31-inline-room.js must use createDataURL(8, 32)');
    assert.ok(!roomGuideJs.includes('btnOpenRoomModal'), 'ux-room-guide.js must not reference removed #btnOpenRoomModal');
});

test('7. Inline room 5-state machine behavior (LAN0 / LAN1+ / Room0 / Room1+Auto / Room1+Manual)', () => {
    const sLan0 = computeLayoutState({ inRoom: false, code: '', memberCount: 1, domPeerCount: 0, manualExpanded: null });
    assert.strictEqual(sLan0.showHeaderScan, true);
    assert.strictEqual(sLan0.showInlineCard, false);
    assert.strictEqual(sLan0.showEmptyCard, true);
    assert.strictEqual(sLan0.showLanBottomLink, false);

    const sLan1 = computeLayoutState({ inRoom: false, code: '', memberCount: 1, domPeerCount: 2, manualExpanded: null });
    assert.strictEqual(sLan1.showHeaderScan, true);
    assert.strictEqual(sLan1.showInlineCard, false);
    assert.strictEqual(sLan1.showEmptyCard, false);
    assert.strictEqual(sLan1.showLanBottomLink, true);

    const sRoom0 = computeLayoutState({ inRoom: true, code: 'K7M9P2', memberCount: 1, domPeerCount: 0, manualExpanded: null });
    assert.strictEqual(sRoom0.showHeaderScan, false);
    assert.strictEqual(sRoom0.showInlineCard, true);
    assert.strictEqual(sRoom0.expanded, true);
    assert.strictEqual(sRoom0.showEmptyCard, false);
    assert.strictEqual(sRoom0.showLanBottomLink, false);

    const sRoomAutoCollapse = computeLayoutState({ inRoom: true, code: 'K7M9P2', memberCount: 2, domPeerCount: 1, manualExpanded: null });
    assert.strictEqual(sRoomAutoCollapse.showHeaderScan, false);
    assert.strictEqual(sRoomAutoCollapse.hasPeers, true);
    assert.strictEqual(sRoomAutoCollapse.expanded, false);

    const sRoomManualExpand = computeLayoutState({ inRoom: true, code: 'K7M9P2', memberCount: 3, domPeerCount: 2, manualExpanded: true });
    assert.strictEqual(sRoomManualExpand.expanded, true);
    assert.strictEqual(formatCountdown(125000), '02:05');
});

console.log(`ALL M12 v3.1.0 UNIT TESTS PASSED (${passed}/7)`);
