# -*- coding: utf-8 -*-
"""
Suishouchuan v3.1.0 Playwright UI/UX/Layout/Accessibility Gate
Verifies Desktop (1280x800) & iPhone 16 (393x852) Light & Dark themes:
  - 3-icon LAN topbar (#btnScanQr -> #qrScanModal directly) & zero duplicate room entry
  - In-room 2-icon topbar + 0-click #v3InlineRoomCard (pure white QR, 6-char code, link, copy, leave)
  - Auto-collapse on peer join + in-place manual expand toggle + leave confirm (#btnLeaveConfirmOk)
  - LAN >=1 peers subtle bottom link (#btnPeersOpenRoom)
  - 2-option action sheet, Transfer Hub drawer, Rename dialog, About & triple-click hidden Diagnostics
  - Large classroom (15 peers, owner pinned + visible badge, zero backdrop-filter)
  - Mobile 393x852 overflow check & Transfer Dock footer clearance
"""
import argparse
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from playwright.sync_api import sync_playwright

EXPECTED_VERSION = "v3.1.0"
REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
NOWIN = 0x08000000 if os.name == "nt" else 0


def find_chrome():
    candidates = []
    pf = os.environ.get("PROGRAMFILES", "")
    pfx86 = os.environ.get("PROGRAMFILES(X86)", "")
    la = os.environ.get("LOCALAPPDATA", "")
    for base in (pf, pfx86, la):
        if base:
            candidates.append(pathlib.Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe")
            candidates.append(pathlib.Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
    for c in candidates:
        if c.exists():
            return str(c)
    for name in ("chrome", "chromium", "google-chrome", "msedge"):
        p = shutil.which(name)
        if p:
            return p
    return None


def pick_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_local_server(port):
    env = os.environ.copy()
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["PORT"] = str(port)
    env["STATIC_ROOT"] = str(REPO_ROOT / "client")
    env["NODE_PATH"] = str(REPO_ROOT / "server" / "node_modules")
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "server" / "index.js")],
        cwd=str(REPO_ROOT / "server"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=NOWIN,
    )
    deadline = time.time() + 12
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return proc
        except OSError:
            time.sleep(0.15)
    stop_proc_tree(proc)
    raise RuntimeError(f"local server failed to bind port {port}")


def stop_proc_tree(proc):
    if not proc or proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=NOWIN)
    else:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def is_ignored_error(msg):
    low = (msg or "").lower()
    return "kaspersky-labs.com" in low or "favicon.ico" in low


def attach_error_collectors(page, errors):
    def _on_console(m):
        if m.type != "error":
            return
        loc = m.location if isinstance(m.location, dict) else {}
        loc_url = str(loc.get("url") or "")
        if "kaspersky-labs.com" in loc_url.lower() or is_ignored_error(m.text):
            return
        errors.append(f"console.{m.type}: {m.text}")

    page.on("console", _on_console)
    page.on("pageerror", lambda e: errors.append(f"pageerror: {e}")
            if not is_ignored_error(str(e)) else None)

    def _route(route):
        if "kaspersky-labs.com" in route.request.url:
            route.fulfill(status=200, content_type="application/javascript", body="")
        else:
            route.continue_()

    page.route("**/*", _route)


def set_theme(page, mode):
    page.evaluate(f"""() => {{
        document.documentElement.setAttribute('data-theme', '{mode}');
        try {{ localStorage.setItem('suishouchuan_theme', '{mode}'); }} catch (_) {{}}
    }}""")
    page.wait_for_timeout(160)


def main():
    ap = argparse.ArgumentParser(description="Suishouchuan v3.1.0 Playwright UI/UX Gate")
    ap.add_argument("--out-dir", "--shots-dir", "--run-dir", dest="out_dir", default="")
    ap.add_argument("--url", default="")
    ap.add_argument("--port", type=int, default=0)
    args = ap.parse_args()

    out_dir = pathlib.Path(args.out_dir) if args.out_dir else (pathlib.Path(tempfile.gettempdir()) / "suishouchuan_m2_pw")
    out_dir.mkdir(parents=True, exist_ok=True)

    results = []
    errors = []

    def rec(check_id, ok, detail=""):
        status = "PASS" if ok else "FAIL"
        results.append({"id": check_id, "status": status, "detail": str(detail)})
        print(f"[{status}] {check_id} :: {detail}", flush=True)

    proc = None
    try:
        if args.url:
            base_url = args.url.rstrip("/")
        else:
            port = args.port or pick_free_port()
            proc = start_local_server(port)
            base_url = f"http://127.0.0.1:{port}"

        chrome_path = find_chrome()
        launch_kw = {"headless": True, "args": ["--no-sandbox", "--no-proxy-server"]}
        if chrome_path:
            launch_kw["executable_path"] = chrome_path

        with sync_playwright() as p:
            browser = p.chromium.launch(**launch_kw)

            # ================= DESKTOP 1280x800 =================
            ctx = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=2)
            page = ctx.new_page()
            attach_error_collectors(page, errors)
            page.goto(base_url, wait_until="networkidle", timeout=20000)
            set_theme(page, "light")
            page.wait_for_timeout(250)

            # 1. Topbar LAN 3 icons & Porcelain canvas
            top_info = page.evaluate("""() => {
                const btns = Array.from(document.querySelectorAll('.v3-header-actions button')).filter(b => !b.hidden && getComputedStyle(b).display !== 'none');
                return {
                    ids: btns.map(b => b.id),
                    sizes: btns.map(b => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }),
                    legacyExists: !!(document.getElementById('btnOpenRoomModal') || document.getElementById('btnRoomPill') || document.getElementById('btnLeaveRoom')),
                    bodyBg: getComputedStyle(document.body).backgroundColor,
                    version: (document.getElementById('appVersion') || {}).textContent || ''
                };
            }""")
            ok1 = (
                top_info["ids"] == ["btnScanQr", "btnTransferHub", "btnThemeToggle"]
                and not top_info["legacyExists"]
                and top_info["bodyBg"] == "rgb(246, 247, 250)"
                and EXPECTED_VERSION in top_info["version"]
            )
            rec("pw_v31_topbar_lan", ok1, top_info)
            page.screenshot(path=str(out_dir / "desktop_1280x800_light.png"))

            # 2. Scan button directly opens #qrScanModal (not #v3RoomModal)
            page.click("#btnScanQr")
            page.wait_for_selector("#qrScanModal[show]", timeout=5000)
            room_modal_open = page.evaluate("() => document.getElementById('v3RoomModal').classList.contains('open')")
            page.keyboard.press("Escape")
            page.wait_for_timeout(220)
            scan_closed = page.evaluate("() => !document.getElementById('qrScanModal').hasAttribute('show')")
            rec("pw_v31_scan_direct", (not room_modal_open) and scan_closed,
                f"room_modal_open={room_modal_open}, scan_closed={scan_closed}")

            # 3. Empty CTA opens deduplicated #v3RoomModal (no #btnScanQr inside)
            page.click("#btnEmptyOpenRoom")
            page.wait_for_selector("#v3RoomModal.open", timeout=5000)
            modal_info = page.evaluate("""() => {
                const m = document.getElementById('v3RoomModal');
                return {
                    hasCreate: !!m.querySelector('#btnCreateRoom'),
                    hasInput: !!m.querySelector('#roomCodeInput'),
                    hasJoin: !!m.querySelector('#btnJoinConfirm'),
                    hasDupScan: !!m.querySelector('#btnScanQr')
                };
            }""")
            rec("pw_v31_room_modal_dedup",
                modal_info["hasCreate"] and modal_info["hasInput"] and modal_info["hasJoin"] and not modal_info["hasDupScan"],
                modal_info)

            # 4. Create room -> 2-icon topbar + 0-click expanded #v3InlineRoomCard
            page.click("#btnCreateRoom")
            page.wait_for_selector("#v3InlineRoomCard:not([hidden])", timeout=8000)
            page.wait_for_timeout(380)
            room_light = page.evaluate("""() => {
                const hdrBtns = Array.from(document.querySelectorAll('.v3-header-actions button')).filter(b => !b.hidden && getComputedStyle(b).display !== 'none').map(b => b.id);
                const card = document.getElementById('v3InlineRoomCard');
                const box = card.querySelector('.v2-qr-white-box');
                const img = document.getElementById('inlineQrImage');
                const code = (document.getElementById('inlineRoomHeaderCode') || {}).textContent.trim();
                const url = (document.getElementById('inlineShareUrlText') || {}).textContent.trim();
                const emptyVis = getComputedStyle(document.getElementById('emptyStateCard')).display !== 'none';
                return {
                    hdrBtns,
                    state: card.dataset.roomState,
                    hasPeers: card.dataset.hasPeers,
                    qrBg: getComputedStyle(box).backgroundColor,
                    qrNatW: img ? img.naturalWidth : 0,
                    codeLen: code.length,
                    urlHasRoom: url.includes('/?room=' + code),
                    emptyVis
                };
            }""")
            ok4 = (
                room_light["hdrBtns"] == ["btnTransferHub", "btnThemeToggle"]
                and room_light["state"] == "expanded"
                and room_light["hasPeers"] == "0"
                and room_light["qrBg"] == "rgb(255, 255, 255)"
                and room_light["qrNatW"] >= 200
                and room_light["codeLen"] == 6
                and room_light["urlHasRoom"]
                and not room_light["emptyVis"]
            )
            rec("pw_v31_inline_room_expanded_light", ok4, room_light)

            # 5. Dark mode Obsidian canvas + pure white QR isolation
            set_theme(page, "dark")
            page.wait_for_timeout(240)
            room_dark = page.evaluate("""() => ({
                bodyBg: getComputedStyle(document.body).backgroundColor,
                qrBg: getComputedStyle(document.querySelector('#v3InlineRoomCard .v2-qr-white-box')).backgroundColor,
                themeColor: document.querySelector('meta[name="theme-color"]').getAttribute('content')
            })""")
            ok5 = (
                room_dark["bodyBg"] == "rgb(9, 11, 16)"
                and room_dark["qrBg"] == "rgb(255, 255, 255)"
                and room_dark["themeColor"] == "#090B10"
            )
            rec("pw_v31_inline_room_dark_qr", ok5, room_dark)
            page.screenshot(path=str(out_dir / "desktop_1280x800_dark.png"))

            # 6. Auto-collapse when peer joins + manual toggle re-expand
            page.evaluate("""() => {
                Events.fire('room-peers-sync', [{ id: 'peer-demo-1', name: { displayName: 'iPhone 16 Pro', deviceName: 'iOS Safari', type: 'mobile' }, rtcSupported: true }]);
                Events.fire('room-members', { memberCount: 2, maxPeers: 100 });
            }""")
            page.wait_for_timeout(360)
            st_auto = page.evaluate("() => ({ state: document.getElementById('v3InlineRoomCard').dataset.roomState, hasPeers: document.getElementById('v3InlineRoomCard').dataset.hasPeers, lbl: document.getElementById('inlineToggleLabel').textContent.trim() })")
            page.click("#btnInlineToggleQr")
            page.wait_for_timeout(360)
            st_manual_exp = page.evaluate("() => ({ state: document.getElementById('v3InlineRoomCard').dataset.roomState, lbl: document.getElementById('inlineToggleLabel').textContent.trim() })")
            # Heartbeat must NOT collapse manually expanded card
            page.evaluate("() => Events.fire('room-members', { memberCount: 2, maxPeers: 100 })")
            page.wait_for_timeout(120)
            st_after_hb = page.evaluate("() => document.getElementById('v3InlineRoomCard').dataset.roomState")
            page.click("#btnInlineToggleQr")
            page.wait_for_timeout(320)
            st_re_col = page.evaluate("() => document.getElementById('v3InlineRoomCard').dataset.roomState")
            ok6 = (
                st_auto["state"] == "collapsed" and st_auto["hasPeers"] == "1"
                and st_manual_exp["state"] == "expanded" and st_manual_exp["lbl"] == "收起邀请码"
                and st_after_hb == "expanded"
                and st_re_col == "collapsed"
            )
            rec("pw_v31_inline_room_collapse_toggle", ok6, {"auto": st_auto, "exp": st_manual_exp, "hb": st_after_hb, "recol": st_re_col})

            # 7. Peer action sheet (2 options only)
            page.click("x-peer#peer-demo-1")
            page.wait_for_selector("#peerActionSheet.open", timeout=4000)
            sheet_info = page.evaluate("""() => ({
                rows: document.querySelectorAll('#peerActionSheet .v3-sheet-row').length,
                hasFile: !!document.getElementById('btnSheetSendFile'),
                hasText: !!document.getElementById('btnSheetSendText')
            })""")
            page.click("#btnCloseActionSheet")
            page.wait_for_timeout(180)
            rec("pw_v31_peer_action_sheet", sheet_info["rows"] == 2 and sheet_info["hasFile"] and sheet_info["hasText"], sheet_info)

            # 8. Hidden diagnostic modal (triple-click #appVersion) & About modal (single-click)
            page.click("#appVersion")
            page.wait_for_selector("#v3AboutModal.open", timeout=4000)
            about_ver = page.text_content("#v3AboutVersion").strip()
            page.click("#btnCloseAboutModal")
            page.wait_for_timeout(200)
            page.evaluate("""() => {
                const el = document.getElementById('appVersion');
                el.click(); el.click(); el.click();
            }""")
            page.wait_for_selector("#connInsightModal.open", timeout=4000)
            page.wait_for_timeout(260)
            diag_info = page.evaluate("""() => {
                const hdr = document.querySelector('.ux-conn-header').getBoundingClientRect();
                const btn = document.getElementById('btnCloseConnCard').getBoundingClientRect();
                return {
                    aboutVer: document.getElementById('v3AboutVersion').textContent.trim(),
                    closeInHeaderRight: btn.right <= hdr.right + 2 && btn.left > hdr.left + hdr.width * 0.5,
                    metricsCount: document.querySelectorAll('.ux-conn-metrics .ux-metric-box').length
                };
            }""")
            page.screenshot(path=str(out_dir / "desktop_1280x800_diag_dark.png"))
            page.click("#btnCloseConnCard")
            page.wait_for_timeout(200)
            rec("pw_v31_about_and_hidden_diag",
                about_ver == EXPECTED_VERSION and diag_info["closeInHeaderRight"] and diag_info["metricsCount"] >= 5,
                diag_info)

            # 9. Large classroom 15 peers: owner pinned + visible badge + zero backdrop-filter
            set_theme(page, "light")
            page.evaluate("""() => {
                const list = [];
                for (let i = 1; i <= 15; i++) {
                    list.push({
                        id: 'cls-' + i,
                        name: { displayName: i === 7 ? '讲台老师主机' : ('同学 ' + i), deviceName: 'Chrome', type: 'desktop' },
                        rtcSupported: true,
                        isOwner: i === 7
                    });
                }
                Events.fire('room-owner-changed', { ownerPeerId: 'cls-7' });
                Events.fire('room-peers-sync', list);
                Events.fire('room-members', { memberCount: 16, maxPeers: 100, ownerPeerId: 'cls-7' });
            }""")
            page.wait_for_timeout(320)
            lr_info = page.evaluate("""() => {
                const peers = Array.from(document.querySelectorAll('x-peers x-peer'));
                const first = peers[0];
                const badge = first ? first.querySelector('.v2-owner-badge') : null;
                const badBlur = peers.filter(el => {
                    const bf = getComputedStyle(el).backdropFilter || 'none';
                    return bf !== 'none';
                }).length;
                return {
                    largeClass: document.body.classList.contains('v2-large-room'),
                    searchVis: !document.getElementById('v2RoomSearchBar').hidden,
                    count: peers.length,
                    firstId: first ? first.id : '',
                    badgeDisp: badge ? getComputedStyle(badge).display : 'none',
                    badBlur
                };
            }""")
            page.screenshot(path=str(out_dir / "desktop_1280x800_large_room_light.png"))
            rec("pw_v31_large_classroom_15",
                lr_info["largeClass"] and lr_info["searchVis"] and lr_info["count"] == 15
                and lr_info["firstId"] == "cls-7" and lr_info["badgeDisp"] != "none" and lr_info["badBlur"] == 0,
                lr_info)

            # 10. Leave confirm (#btnLeaveConfirmOk) -> returns to LAN & restores #btnScanQr
            page.click("#btnInlineLeaveRoom")
            page.wait_for_selector("#v3LeaveConfirmModal.open", timeout=4000)
            page.click("#btnLeaveConfirmOk")
            page.wait_for_timeout(420)
            after_leave = page.evaluate("""() => ({
                inRoomBody: document.body.classList.contains('v3-in-room'),
                scanHidden: document.getElementById('btnScanQr').hidden,
                inlineHidden: document.getElementById('v3InlineRoomCard').hidden
            })""")
            rec("pw_v31_leave_confirm_ok",
                (not after_leave["inRoomBody"]) and (not after_leave["scanHidden"]) and after_leave["inlineHidden"],
                after_leave)

            # 11. LAN >=1 peers subtle bottom link
            page.evaluate("""() => {
                Events.fire('room-peers-sync', [
                    { id: 'lan-p1', name: { displayName: 'MacBook Pro', deviceName: 'macOS Chrome', type: 'desktop' }, rtcSupported: true },
                    { id: 'lan-p2', name: { displayName: 'iPad Air', deviceName: 'iPadOS Safari', type: 'tablet' }, rtcSupported: true }
                ]);
            }""")
            page.wait_for_timeout(280)
            lan_peers = page.evaluate("""() => ({
                wrapDisp: getComputedStyle(document.getElementById('v3LanPeersRoomWrap')).display,
                emptyDisp: getComputedStyle(document.getElementById('emptyStateCard')).display
            })""")
            page.screenshot(path=str(out_dir / "desktop_1280x800_lan_peers_light.png"))
            page.click("#btnPeersOpenRoom")
            page.wait_for_selector("#v3RoomModal.open", timeout=4000)
            page.click("#btnCloseRoomModal")
            page.wait_for_timeout(160)
            rec("pw_v31_lan_peers_bottom_link",
                lan_peers["wrapDisp"] != "none" and lan_peers["emptyDisp"] == "none", lan_peers)

            # 12. Batch dock z-index <= 9
            page.evaluate("""() => {
                Events.fire('batch-queue-updated', {
                    peerId: 'lan-p1',
                    reason: 'progress',
                    snapshot: {
                        peerId: 'lan-p1',
                        activeItemId: 'i1',
                        pendingCount: 2,
                        batches: [{
                            batchId: 'b1',
                            peerId: 'lan-p1',
                            totalCount: 2,
                            completedCount: 0,
                            hasPending: true,
                            totalBytes: 2048,
                            transferredBytes: 1024,
                            sentBytes: 1024,
                            items: [
                                { id: 'i1', name: 'slides.pdf', size: 1024, state: 'active', sentBytes: 512 },
                                { id: 'i2', name: 'demo.mp4', size: 1024, state: 'queued', sentBytes: 0 }
                            ]
                        }]
                    }
                });
            }""")
            page.wait_for_timeout(220)
            dock_z = page.evaluate("""() => {
                const d = document.getElementById('v2TransferDock');
                return { hidden: d ? d.hidden : true, z: d ? parseInt(getComputedStyle(d).zIndex || '99', 10) : 99 };
            }""")
            rec("pw_v31_batch_dock_zindex", (not dock_z["hidden"]) and dock_z["z"] <= 9, dock_z)
            ctx.close()

            # ================= MOBILE IPHONE 16 393x852 =================
            mctx = browser.new_context(viewport={"width": 393, "height": 852}, device_scale_factor=2, is_mobile=True, has_touch=True)
            mpage = mctx.new_page()
            attach_error_collectors(mpage, errors)
            mpage.goto(base_url, wait_until="networkidle", timeout=20000)
            set_theme(mpage, "light")
            mpage.wait_for_timeout(260)

            mob_empty = mpage.evaluate("() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })")
            mpage.screenshot(path=str(out_dir / "mobile_393x852_light.png"))

            # Mobile scan modal
            mpage.click("#btnScanQr")
            mpage.wait_for_selector("#qrScanModal[show]", timeout=5000)
            mpage.wait_for_timeout(280)
            mpage.screenshot(path=str(out_dir / "mobile_393x852_scan_light.png"))
            mpage.click("#btnScanQrClose")
            mpage.wait_for_timeout(220)

            # Mobile room modal
            mpage.click("#btnEmptyOpenRoom")
            mpage.wait_for_selector("#v3RoomModal.open", timeout=5000)
            mpage.wait_for_timeout(280)
            mpage.screenshot(path=str(out_dir / "mobile_393x852_room_modal_light.png"))

            # Mobile create room -> expanded dark inline card
            mpage.click("#btnCreateRoom")
            mpage.wait_for_selector("#v3InlineRoomCard:not([hidden])", timeout=8000)
            set_theme(mpage, "dark")
            mpage.wait_for_timeout(340)
            mob_room_rect = mpage.evaluate("""() => {
                const r = document.getElementById('v3InlineRoomCard').getBoundingClientRect();
                return { top: Math.round(r.top), bottom: Math.round(r.bottom), width: Math.round(r.width), sw: document.documentElement.scrollWidth };
            }""")
            mpage.screenshot(path=str(out_dir / "mobile_393x852_dark.png"))

            # Mobile collapsed inline card with peers
            set_theme(mpage, "light")
            mpage.evaluate("""() => {
                Events.fire('room-peers-sync', [
                    { id: 'm-p1', name: { displayName: '教室讲台电脑', deviceName: 'Windows Chrome', type: 'desktop' }, rtcSupported: true }
                ]);
                Events.fire('room-members', { memberCount: 2, maxPeers: 100 });
            }""")
            mpage.wait_for_timeout(360)
            mob_col_sw = mpage.evaluate("() => document.documentElement.scrollWidth")
            mpage.screenshot(path=str(out_dir / "mobile_393x852_inline_collapsed_light.png"))

            # 13. Mobile Transfer Hub drawer geometry
            mpage.click("#btnTransferHub")
            mpage.wait_for_selector("#transferHubBackdrop.open", timeout=4000)
            mpage.wait_for_timeout(360)
            hub_geo = mpage.evaluate("""() => {
                const hdr = document.querySelector('.ux-hub-header').getBoundingClientRect();
                const cs = getComputedStyle(document.querySelector('.ux-hub-header'));
                const btn = document.getElementById('btnCloseTransferHub').getBoundingClientRect();
                return {
                    padTop: parseFloat(cs.paddingTop),
                    closeTopRight: btn.right <= hdr.right + 2 && btn.left > hdr.left + hdr.width * 0.5 && btn.top >= hdr.top - 2
                };
            }""")
            mpage.screenshot(path=str(out_dir / "mobile_393x852_hub_light.png"))
            mpage.click("#btnCloseTransferHub")
            mpage.wait_for_timeout(240)
            rec("pw_v31_transfer_hub_drawer", hub_geo["padTop"] >= 14 and hub_geo["closeTopRight"], hub_geo)

            # 14. Mobile Rename dialog meta non-overlap
            mpage.click("#btnRenameSelf")
            mpage.wait_for_selector("dialog#renameDialog[open]", timeout=4000)
            mpage.wait_for_timeout(280)
            ren_geo = mpage.evaluate("""() => {
                const h = document.getElementById('uxRenameHelper').getBoundingClientRect();
                const c = document.getElementById('uxRenameCounter').getBoundingClientRect();
                return { helperRight: Math.round(h.right), counterLeft: Math.round(c.left), noOverlap: h.right <= c.left + 2 };
            }""")
            mpage.screenshot(path=str(out_dir / "mobile_393x852_rename_light.png"))
            mpage.click("#renameCancelBtn")
            mpage.wait_for_timeout(200)
            rec("pw_v31_rename_dialog", ren_geo["noOverlap"], ren_geo)

            # 15. Mobile overflow & Transfer Dock footer clearance
            mpage.evaluate("""() => {
                Events.fire('transfer-state', { peerId: 'm-p1', state: 'sending', name: 'report.pdf', size: 102400, transferId: 't-mob-1' });
            }""")
            mpage.wait_for_timeout(240)
            mob_dock_clear = mpage.evaluate("""() => {
                const dock = document.getElementById('v2TransferDock').getBoundingClientRect();
                const ver = document.getElementById('appVersion').getBoundingClientRect();
                return { dockBottom: Math.round(dock.bottom), verTop: Math.round(ver.top), clear: dock.bottom <= ver.top + 4 };
            }""")
            ok15 = (
                mob_empty["sw"] <= 395
                and mob_room_rect["sw"] <= 395
                and mob_room_rect["bottom"] <= 852
                and mob_col_sw <= 395
                and mob_dock_clear["clear"]
            )
            rec("pw_v31_mobile_393x852_light_dark", ok15,
                {"empty": mob_empty, "room": mob_room_rect, "colSw": mob_col_sw, "dockClear": mob_dock_clear})

            mctx.close()
            browser.close()

        # 16. Zero console/page errors
        rec("pw_v31_zero_console_errors", len(errors) == 0, f"errors={len(errors)} {errors[:3]}")

    finally:
        stop_proc_tree(proc)

    fail = sum(1 for r in results if r["status"] == "FAIL")
    summary = {
        "task": "test_m2_playwright_v310",
        "out_dir": str(out_dir),
        "total": len(results),
        "pass": len(results) - fail,
        "fail": fail,
        "exit": 1 if fail else 0,
    }
    (out_dir / "report.json").write_text(json.dumps({"summary": summary, "results": results}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))
    return summary["exit"]


if __name__ == "__main__":
    sys.exit(main())
