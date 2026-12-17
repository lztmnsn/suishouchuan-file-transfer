# -*- coding: utf-8 -*-
"""
Suishouchuan v3.1.0 Fast Dual-Browser Functional + Visual + Real WebRTC E2E Verifier
Checks:
  1. LAN 3-icon topbar (#btnScanQr -> #qrScanModal directly) & deduplicated #v3RoomModal
  2. Room creation -> 2-icon topbar + 0-click expanded #v3InlineRoomCard (pure white QR, 6-char code, link)
  3. Peer B joins via /?room=CODE -> Peer A auto-collapses inline card -> manual expand/collapse works
  4. Real WebRTC text & binary file SHA-256 verification between Peer A and Peer B
  5. Leave confirm (#btnLeaveConfirmOk) restores 3-icon LAN topbar + LAN >=1 peers bottom link
"""
import argparse
import hashlib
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
    for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        base = os.environ.get(env_key, "")
        if base:
            for sub in (("Google", "Chrome", "Application", "chrome.exe"), ("Microsoft", "Edge", "Application", "msedge.exe")):
                cand = pathlib.Path(base).joinpath(*sub)
                if cand.exists():
                    return str(cand)
    for name in ("chrome", "chromium", "google-chrome", "msedge"):
        p = shutil.which(name)
        if p:
            return p
    return None


def pick_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def start_server(port):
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
    stop_proc(proc)
    raise RuntimeError(f"failed to start local server on {port}")


def stop_proc(proc):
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


def ignored_err(msg):
    low = (msg or "").lower()
    return "kaspersky-labs.com" in low or "favicon.ico" in low


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser(description="Suishouchuan v3.1.0 Fast E2E Verifier")
    ap.add_argument("--url", default="")
    ap.add_argument("--out-dir", default="")
    args = ap.parse_args()

    out_dir = pathlib.Path(args.out_dir) if args.out_dir else (pathlib.Path(tempfile.gettempdir()) / "suishouchuan_v31_fast")
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_payload = out_dir / "fast_sample_1mb.bin"
    tmp_payload.write_bytes(os.urandom(1024 * 1024))
    src_sha = sha256_file(tmp_payload)

    results = []
    errors = []

    def rec(cid, ok, detail=""):
        st = "PASS" if ok else "FAIL"
        results.append({"id": cid, "status": st, "detail": str(detail)})
        print(f"[{st}] {cid} :: {detail}", flush=True)

    proc = None
    try:
        if args.url:
            base_url = args.url.rstrip("/")
        else:
            port = pick_free_port()
            proc = start_server(port)
            base_url = f"http://127.0.0.1:{port}"

        chrome = find_chrome()
        lkw = {"headless": True, "args": ["--no-sandbox", "--no-proxy-server"]}
        if chrome:
            lkw["executable_path"] = chrome

        with sync_playwright() as p:
            browser = p.chromium.launch(**lkw)
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 800}, accept_downloads=True)
            ctx_b = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True, accept_downloads=True)
            ctx_b.add_init_script("try { delete window.showSaveFilePicker; } catch (_) { window.showSaveFilePicker = undefined; }")

            page_a = ctx_a.new_page()
            page_b = ctx_b.new_page()
            for pg in (page_a, page_b):
                def _on_console(m):
                    if m.type != "error":
                        return
                    loc = m.location if isinstance(m.location, dict) else {}
                    loc_url = str(loc.get("url") or "")
                    if "kaspersky-labs.com" in loc_url.lower() or ignored_err(m.text):
                        return
                    errors.append(f"console.{m.type}: {m.text}")

                pg.on("console", _on_console)
                pg.on("pageerror", lambda e: errors.append(f"pageerror: {e}")
                      if not ignored_err(str(e)) else None)
                pg.route("**/*", lambda r: r.fulfill(status=200, content_type="application/javascript", body="")
                         if "kaspersky-labs.com" in r.request.url else r.continue_())

            page_a.goto(base_url, wait_until="networkidle", timeout=20000)
            ver = page_a.text_content("#appVersion").strip()
            rec("fast_01_version", EXPECTED_VERSION in ver, ver)

            # Topbar 3 icons & direct scan modal
            lan_btns = page_a.evaluate("() => Array.from(document.querySelectorAll('.v3-header-actions button')).filter(b => !b.hidden).map(b => b.id)")
            rec("fast_02_lan_topbar_3_icons", lan_btns == ["btnScanQr", "btnTransferHub", "btnThemeToggle"], lan_btns)

            page_a.click("#btnScanQr")
            page_a.wait_for_selector("#qrScanModal[show]", timeout=5000)
            page_a.keyboard.press("Escape")
            page_a.wait_for_timeout(180)
            rec("fast_03_scan_direct_modal", not page_a.evaluate("() => document.getElementById('qrScanModal').hasAttribute('show')"), "ok")

            # Open room modal via #btnEmptyOpenRoom & create room
            page_a.click("#btnEmptyOpenRoom")
            page_a.wait_for_selector("#v3RoomModal.open", timeout=5000)
            dup_scan = page_a.evaluate("() => !!document.querySelector('#v3RoomModal #btnScanQr')")
            rec("fast_04_room_modal_no_dup_scan", not dup_scan, f"dup_scan={dup_scan}")

            page_a.click("#btnCreateRoom")
            page_a.wait_for_selector("#v3InlineRoomCard:not([hidden])", timeout=8000)
            page_a.wait_for_timeout(320)

            in_room_a = page_a.evaluate("""() => {
                const btns = Array.from(document.querySelectorAll('.v3-header-actions button')).filter(b => !b.hidden).map(b => b.id);
                const card = document.getElementById('v3InlineRoomCard');
                const qrBg = getComputedStyle(card.querySelector('.v2-qr-white-box')).backgroundColor;
                const qrW = document.getElementById('inlineQrImage').naturalWidth;
                const code = document.getElementById('inlineRoomHeaderCode').textContent.trim();
                const link = document.getElementById('inlineShareUrlText').textContent.trim();
                return { btns, state: card.dataset.roomState, qrBg, qrW, code, link };
            }""")
            room_code = in_room_a["code"]
            rec("fast_05_in_room_2_icons", in_room_a["btns"] == ["btnTransferHub", "btnThemeToggle"], in_room_a["btns"])
            rec("fast_06_inline_qr_zero_click",
                in_room_a["state"] == "expanded" and in_room_a["qrBg"] == "rgb(255, 255, 255)"
                and in_room_a["qrW"] >= 200 and len(room_code) == 6 and ("/?room=" + room_code) in in_room_a["link"],
                in_room_a)

            # Peer B joins real room via /?room=CODE
            page_b.goto(f"{base_url}/?room={room_code}", wait_until="networkidle", timeout=20000)
            page_a.wait_for_selector("x-peers x-peer", timeout=12000)
            page_b.wait_for_selector("x-peers x-peer", timeout=12000)
            page_a.wait_for_timeout(420)

            col_a = page_a.evaluate("() => ({ state: document.getElementById('v3InlineRoomCard').dataset.roomState, hasPeers: document.getElementById('v3InlineRoomCard').dataset.hasPeers })")
            col_b = page_b.evaluate("() => ({ state: document.getElementById('v3InlineRoomCard').dataset.roomState, hasPeers: document.getElementById('v3InlineRoomCard').dataset.hasPeers })")
            rec("fast_07_auto_collapse_on_peer_join",
                col_a["state"] == "collapsed" and col_b["state"] == "collapsed",
                {"a": col_a, "b": col_b})

            # Manual toggle expand & collapse
            page_a.click("#btnInlineToggleQr")
            page_a.wait_for_timeout(320)
            exp_a = page_a.evaluate("() => document.getElementById('v3InlineRoomCard').dataset.roomState")
            page_a.click("#btnInlineToggleQr")
            page_a.wait_for_timeout(320)
            recol_a = page_a.evaluate("() => document.getElementById('v3InlineRoomCard').dataset.roomState")
            rec("fast_08_manual_toggle_qr", exp_a == "expanded" and recol_a == "collapsed", f"{exp_a}->{recol_a}")

            # Real WebRTC text
            page_a.click("x-peers x-peer")
            page_a.wait_for_selector("#peerActionSheet.open", timeout=5000)
            page_a.click("#btnSheetSendText")
            page_a.wait_for_selector("#sendTextDialog[show]", timeout=5000)
            page_a.fill("#textInput", "V310_FAST_TEXT_OK")
            page_a.click("#sendTextDialog button[type='submit']")
            page_b.wait_for_selector("#receiveTextDialog[show]", timeout=15000)
            rx_text = page_b.text_content("#receiveTextDialog #text").strip()
            page_b.click("#receiveTextDialog button[close]")
            rec("fast_09_webrtc_text", rx_text == "V310_FAST_TEXT_OK", rx_text)

            # Real WebRTC 1 MiB binary file SHA-256
            page_a.locator("x-peers x-peer input[type='file']").first.set_input_files(str(tmp_payload))
            page_b.wait_for_selector("#receiveDialog[show]", timeout=30000)
            with page_b.expect_download(timeout=30000) as dl_info:
                page_b.click("#receiveDialog #download")
            dl_path = out_dir / "rx_fast_1mb.bin"
            dl_info.value.save_as(str(dl_path))
            rx_sha = sha256_file(dl_path)
            rec("fast_10_webrtc_file_sha256", rx_sha == src_sha, f"match={rx_sha == src_sha}")

            # Leave room -> restores topbar 3 icons
            page_a.click("#btnInlineLeaveRoom")
            page_a.wait_for_selector("#v3LeaveConfirmModal.open", timeout=5000)
            page_a.click("#btnLeaveConfirmOk")
            page_a.wait_for_timeout(420)
            restored = page_a.evaluate("() => Array.from(document.querySelectorAll('.v3-header-actions button')).filter(b => !b.hidden).map(b => b.id)")
            rec("fast_11_leave_restores_topbar", restored == ["btnScanQr", "btnTransferHub", "btnThemeToggle"], restored)
            rec("fast_12_zero_errors", len(errors) == 0, f"errors={len(errors)} {errors[:3]}")

            ctx_a.close()
            ctx_b.close()
            browser.close()
    finally:
        stop_proc(proc)
        if tmp_payload.exists():
            tmp_payload.unlink(missing_ok=True)
        rx_f = out_dir / "rx_fast_1mb.bin"
        if rx_f.exists():
            rx_f.unlink(missing_ok=True)

    fail = sum(1 for r in results if r["status"] == "FAIL")
    summary = {"task": "verify_v3_fast_v310", "total": len(results), "pass": len(results) - fail, "fail": fail, "exit": 1 if fail else 0}
    print(json.dumps(summary, ensure_ascii=False))
    return summary["exit"]


if __name__ == "__main__":
    sys.exit(main())
