# -*- coding: utf-8 -*-
"""test_m4_webrtc_e2e.py -- P12 Suishouchuan Milestone 4 Dual-Browser Real WebRTC E2E Gate.

Verifies end-to-end over local loopback (127.0.0.1 random port, proxy stripped):
  1. Room creation, GET /api/room-status, QR white card + z-index <= 9, ?room= join & URL strip.
  2. Real WebRTC DataChannel 3-file batch queue, light-mode .v2-batch-item contrast, item skip
     without clearing queue, SHA-256 byte-exact integrity for delivered files.
  3. >= 64 MiB (72 MiB) OPFS Worker SyncAccessHandle streaming + real page reload mid-transfer +
     cross-reload fingerprint resume + SHA-256 byte-exact integrity + OPFS cache release.
  4. Concurrent text message delivery during large-file streaming (< 1000 ms latency).
  5. Zero console.error and zero pageerror across both contexts.

Exit codes: 0 PASS / 1 FAIL / 2 PREFLIGHT FAIL
"""
import argparse
import datetime as dt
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
import urllib.request

NOWIN = 0x08000000 if os.name == "nt" else 0
REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
EXPECTED_VERSION = "v2.1.0"

RESULTS = []


def record(case_id, status, detail=""):
    RESULTS.append({"id": case_id, "status": status, "detail": str(detail)[:500]})
    print(f"[{status}] {case_id} :: {detail}", flush=True)


def find_chrome_executable():
    candidates = []
    for env_key in ("CHROME_PATH", "PLAYWRIGHT_CHROME_PATH"):
        val = os.environ.get(env_key)
        if val:
            candidates.append(pathlib.Path(val))
    for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        base = os.environ.get(env_key)
        if base:
            candidates.append(pathlib.Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe")
            candidates.append(pathlib.Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
    for name in ("chrome", "google-chrome", "chromium", "msedge"):
        found = shutil.which(name)
        if found:
            candidates.append(pathlib.Path(found))
    for path in candidates:
        if path.is_file():
            return str(path)
    return ""


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def clean_local_env(extra=None):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["no_proxy"] = "127.0.0.1,localhost,::1"
    if extra:
        env.update(extra)
    return env


def start_server(port):
    env = clean_local_env({
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "STATIC_ROOT": str(REPO_ROOT / "client"),
        "NODE_PATH": str(REPO_ROOT / "server" / "node_modules"),
    })
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "server" / "index.js")],
        cwd=str(REPO_ROOT / "server"),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NOWIN,
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    health_url = f"http://127.0.0.1:{port}/health"
    deadline = time.time() + 15.0
    last_err = ""
    while time.time() < deadline:
        if proc.poll() is not None:
            out = proc.stdout.read() if proc.stdout else ""
            raise RuntimeError(f"server exited early rc={proc.returncode}: {out[:300]}")
        try:
            with opener.open(health_url, timeout=2.0) as resp:
                body = resp.read().decode("utf-8", errors="replace")
                if resp.status == 200:
                    return proc, body
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)
        time.sleep(0.2)
    stop_proc_tree(proc)
    raise RuntimeError(f"server health timeout: {last_err}")


def stop_proc_tree(proc):
    if not proc:
        return
    try:
        if proc.poll() is None:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    capture_output=True,
                    creationflags=NOWIN,
                    timeout=10,
                )
            else:
                proc.terminate()
                proc.wait(timeout=5)
    except Exception:  # noqa: BLE001
        pass


def create_deterministic_file(path, size_bytes, seed_byte):
    h = hashlib.sha256()
    chunk_size = 1024 * 1024
    base = bytearray(chunk_size)
    for i in range(0, chunk_size, 4):
        v = (seed_byte + (i >> 2) * 31) & 0xFF
        base[i] = v
        base[i + 1] = (v ^ 0x5A) & 0xFF
        base[i + 2] = ((v + 17) & 0xFF)
        base[i + 3] = (seed_byte ^ (i & 0xFF)) & 0xFF
    block = bytes(base)
    remaining = size_bytes
    idx = 0
    with open(path, "wb") as f:
        while remaining > 0:
            take = min(remaining, chunk_size)
            # Mix block index into first 8 bytes so every MiB differs cleanly
            prefix = idx.to_bytes(4, "little") + (size_bytes & 0xFFFFFFFF).to_bytes(4, "little")
            piece = prefix + block[8:take] if take >= 8 else prefix[:take]
            f.write(piece)
            h.update(piece)
            remaining -= take
            idx += 1
    return h.hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            buf = f.read(1024 * 1024)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def wait_for_peer_cards(page, expected_count=1, timeout_sec=15.0):
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        cnt = page.locator("x-peers x-peer").count()
        if cnt >= expected_count:
            return cnt
        time.sleep(0.15)
    return page.locator("x-peers x-peer").count()


def receive_one_download(page_b, save_dir, timeout_ms=45000):
    page_b.wait_for_selector("#receiveDialog[show] x-paper", state="visible", timeout=timeout_ms)
    fname = page_b.locator("#receiveDialog #fileName").inner_text().strip()
    with page_b.expect_download(timeout=timeout_ms) as dl_info:
        page_b.locator("#receiveDialog #download").click()
    dl = dl_info.value
    dest = pathlib.Path(save_dir) / (dl.suggested_filename or fname or "download.bin")
    dl.save_as(str(dest))
    # Ensure dialog closes cleanly if not auto-closed
    time.sleep(0.25)
    try:
        still_open = page_b.evaluate(
            """(expectedName) => {
                const d = document.getElementById('receiveDialog');
                const n = document.getElementById('fileName');
                return !!(d && d.hasAttribute('show') && n && n.textContent.trim() === expectedName);
            }""",
            fname,
        )
        if still_open:
            close_btn = page_b.locator("#receiveDialog [close]").first
            if close_btn.count() > 0:
                close_btn.click()
    except Exception:  # noqa: BLE001
        pass
    return fname, dest


def run_e2e(out_dir, big_mb):
    from playwright.sync_api import sync_playwright

    chrome_path = find_chrome_executable()
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    work_tmp = pathlib.Path(tempfile.mkdtemp(prefix="p12_m4_e2e_"))
    recv_dir = work_tmp / "received"
    recv_dir.mkdir(parents=True, exist_ok=True)
    if out_dir:
        out_path = pathlib.Path(out_dir)
        out_path.mkdir(parents=True, exist_ok=True)
    else:
        out_path = work_tmp / "shots"
        out_path.mkdir(parents=True, exist_ok=True)

    proc = None
    errors_a = []
    errors_b = []
    try:
        proc, health_body = start_server(port)
        if EXPECTED_VERSION not in health_body:
            record("server_health_version", "FAIL", f"expected {EXPECTED_VERSION} in {health_body}")
        else:
            record("server_health_version", "PASS", health_body.strip()[:160])

        # Prepare deterministic files on disk (avoids Playwright 50 MiB memory buffer cap)
        f_a = work_tmp / "batch_a_24m.bin"
        f_b = work_tmp / "batch_b_4m.bin"
        f_c = work_tmp / "batch_c_1m.bin"
        f_big = work_tmp / f"big_{big_mb}m.bin"
        sha_a = create_deterministic_file(f_a, 24 * 1024 * 1024, 0x11)
        sha_b = create_deterministic_file(f_b, 4 * 1024 * 1024, 0x22)
        sha_c = create_deterministic_file(f_c, 1 * 1024 * 1024, 0x33)
        big_bytes = big_mb * 1024 * 1024
        sha_big = create_deterministic_file(f_big, big_bytes, 0x77)
        record("prepare_fixtures", "PASS", f"batch(24/4/1 MiB) + big({big_mb} MiB sha16={sha_big[:16]})")

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=chrome_path,
                headless=True,
                args=["--no-sandbox", "--no-proxy-server"],
            )
            ctx_a = browser.new_context(
                viewport={"width": 1280, "height": 800},
                color_scheme="light",
                accept_downloads=True,
            )
            ctx_b = browser.new_context(
                viewport={"width": 1280, "height": 800},
                color_scheme="light",
                accept_downloads=True,
            )
            page_a = ctx_a.new_page()
            page_b = ctx_b.new_page()

            page_a.on("console", lambda m: errors_a.append(m.text) if m.type == "error" else None)
            page_a.on("pageerror", lambda e: errors_a.append(str(e)))
            page_b.on("console", lambda m: errors_b.append(m.text) if m.type == "error" else None)
            page_b.on("pageerror", lambda e: errors_b.append(str(e)))
            page_a.on("dialog", lambda d: d.accept())
            page_b.on("dialog", lambda d: d.accept())

            # ---------------- Case 1: Room Creation + /api/room-status + QR + ?room= Join
            page_a.goto(base_url, wait_until="networkidle", timeout=20000)
            page_a.wait_for_selector("#btnCreateRoom", state="visible", timeout=10000)
            page_a.click("#btnCreateRoom")
            page_a.wait_for_selector("#btnShowQr:not([hidden])", state="visible", timeout=10000)
            room_code = page_a.evaluate("() => (window.roomController && window.roomController._code) || ''")
            if not room_code or len(room_code) != 6:
                raise RuntimeError(f"invalid room_code={room_code!r}")

            with opener.open(f"{base_url}/api/room-status?code={room_code}", timeout=5.0) as r:
                rs = json.loads(r.read().decode("utf-8"))
            if not (rs.get("exists") is True and rs.get("code") == room_code and rs.get("peerCount") == 1):
                record("e2e_room_status_api", "FAIL", json.dumps(rs, ensure_ascii=False))
            else:
                record("e2e_room_status_api", "PASS", f"code={room_code} peerCount=1 expiresAt={rs.get('expiresAt')}")

            page_a.click("#btnShowQr")
            page_a.wait_for_selector("#qrDialog[show] x-paper", state="visible", timeout=10000)
            qr_info = page_a.evaluate("""() => {
                const box = document.querySelector('.v2-qr-white-box');
                const img = document.getElementById('qrImage');
                const dock = document.getElementById('v2TransferDock');
                return {
                    boxBg: box ? getComputedStyle(box).backgroundColor : '',
                    natW: img ? img.naturalWidth : 0,
                    dockZ: dock ? parseInt(getComputedStyle(dock).zIndex || '0', 10) : 0
                };
            }""")
            if qr_info["boxBg"] == "rgb(255, 255, 255)" and qr_info["natW"] >= 200 and qr_info["dockZ"] <= 9:
                record("e2e_qr_and_zindex", "PASS", json.dumps(qr_info))
            else:
                record("e2e_qr_and_zindex", "FAIL", json.dumps(qr_info))
            page_a.locator("#qrDialog [close], #qrDialog .row-reverse button").first.click()
            time.sleep(0.2)

            page_b.goto(f"{base_url}/?room={room_code}", wait_until="networkidle", timeout=20000)
            peers_a = wait_for_peer_cards(page_a, 1, 15.0)
            peers_b = wait_for_peer_cards(page_b, 1, 15.0)
            url_b = page_b.evaluate("() => window.location.href")
            if peers_a >= 1 and peers_b >= 1 and "?room=" not in url_b:
                record("e2e_room_join_and_strip", "PASS", f"peersA={peers_a} peersB={peers_b} urlB={url_b}")
            else:
                record("e2e_room_join_and_strip", "FAIL", f"peersA={peers_a} peersB={peers_b} urlB={url_b}")

            # ---------------- Case 2: 3-File Batch Transfer + Expand + Contrast Check + Skip Item 2
            file_input_a = page_a.locator('x-peers x-peer input[type="file"]').first
            file_input_a.set_input_files([str(f_a), str(f_b), str(f_c)])

            page_a.wait_for_selector("#v2TransferDock .v2-batch-card", state="visible", timeout=15000)
            # Expand batch items if collapsed
            toggle = page_a.locator("#v2TransferDock .v2-batch-toggle, #v2TransferDock .v2-batch-header").first
            if page_a.locator("#v2TransferDock .v2-batch-item").count() == 0 or not page_a.locator("#v2TransferDock .v2-batch-item").first.is_visible():
                toggle.click()
            page_a.wait_for_selector("#v2TransferDock .v2-batch-item", state="visible", timeout=10000)

            item_style = page_a.evaluate("""() => {
                const it = document.querySelector('#v2TransferDock .v2-batch-item');
                if (!it) return null;
                const cs = getComputedStyle(it);
                return { bg: cs.backgroundColor, color: cs.color, count: document.querySelectorAll('#v2TransferDock .v2-batch-item').length };
            }""")
            if item_style and "15, 23, 42, 0.86" not in item_style["bg"] and item_style["count"] >= 3:
                record("e2e_batch_ui_contrast", "PASS", json.dumps(item_style))
            else:
                record("e2e_batch_ui_contrast", "FAIL", json.dumps(item_style))

            page_a.screenshot(path=str(out_path / "m4_e2e_batch_transfer.png"))

            # Click skip button on batch_b_4m.bin
            skipped_ok = page_a.evaluate("""() => {
                const items = Array.from(document.querySelectorAll('#v2TransferDock .v2-batch-item'));
                for (const it of items) {
                    if ((it.textContent || '').includes('batch_b_4m.bin')) {
                        const btn = it.querySelector('[data-action="skip"]') ||
                                    Array.from(it.querySelectorAll('button')).find(b => (b.textContent || '').includes('跳过'));
                        if (btn) { btn.click(); return true; }
                    }
                }
                return false;
            }""")

            got_files = {}
            for _ in range(2):
                name_got, dest_path = receive_one_download(page_b, recv_dir, timeout_ms=45000)
                got_files[name_got] = (dest_path.stat().st_size, sha256_file(dest_path))

            # Wait briefly to confirm skipped file does NOT show up
            time.sleep(1.0)
            extra_open = page_b.evaluate("() => !!document.querySelector('#receiveDialog[show]')")
            batch_ok = (
                skipped_ok
                and "batch_a_24m.bin" in got_files
                and "batch_c_1m.bin" in got_files
                and "batch_b_4m.bin" not in got_files
                and got_files["batch_a_24m.bin"][1] == sha_a
                and got_files["batch_c_1m.bin"][1] == sha_c
                and not extra_open
            )
            if batch_ok:
                record("e2e_batch_skip_and_sha256", "PASS", f"delivered={list(got_files.keys())} sha_exact=True skipped=batch_b_4m.bin")
            else:
                record("e2e_batch_skip_and_sha256", "FAIL", f"skipped_ok={skipped_ok} got={list(got_files.keys())} extra_open={extra_open}")

            # ---------------- Case 3: >= 64 MiB OPFS Worker Streaming + Real Reload + Cross-Reload Resume + Concurrent Text
            file_input_a.set_input_files(str(f_big))

            # Poll Peer B OPFS state at 20 ms intervals to catch mid-transfer persistedOffset >= 4 MiB
            mid_state = None
            deadline = time.time() + 30.0
            while time.time() < deadline:
                mid_state = page_b.evaluate("""async () => {
                    const diag = window.__opfsBridgeDiag || {};
                    const root = await navigator.storage.getDirectory();
                    const files = [];
                    let metaObj = null;
                    for await (const [name, handle] of root.entries()) {
                        const f = await handle.getFile();
                        files.push({ name, size: f.size });
                        if (name.endsWith('.meta.json')) {
                            try { metaObj = JSON.parse(await f.text()); } catch (_) {}
                        }
                    }
                    return {
                        mode: diag.lastStorageMode || '',
                        files,
                        meta: metaObj
                    };
                }""")
                meta = mid_state.get("meta") if mid_state else None
                if meta and meta.get("persistedOffset", 0) >= 4 * 1024 * 1024 and meta.get("persistedOffset", 0) < big_bytes:
                    break
                time.sleep(0.02)

            meta_before = (mid_state or {}).get("meta") or {}
            offset_before = int(meta_before.get("persistedOffset") or 0)
            if mid_state and mid_state.get("mode") == "worker" and 0 < offset_before < big_bytes:
                record("e2e_opfs_mid_transfer", "PASS", f"mode=worker persistedOffset={offset_before} fp={str(meta_before.get('fileFingerprint', ''))[:24]}")
            else:
                record("e2e_opfs_mid_transfer", "FAIL", json.dumps(mid_state, ensure_ascii=False)[:300])

            # Real reload of Peer B mid-transfer!
            page_b.reload(wait_until="networkidle", timeout=20000)
            page_b.wait_for_selector("#rejoinBanner:not([hidden])", state="visible", timeout=10000)
            page_b.click("#rejoinRoomBtn")

            peers_a2 = wait_for_peer_cards(page_a, 1, 15.0)
            peers_b2 = wait_for_peer_cards(page_b, 1, 15.0)
            cleanup_info = page_b.evaluate("() => (window.__opfsBridgeDiag && window.__opfsBridgeDiag.orphanCleanup) || {}")
            if peers_a2 >= 1 and peers_b2 >= 1 and cleanup_info.get("skipped", 0) >= 1 and cleanup_info.get("removed", 0) == 0:
                record("e2e_reload_rejoin_protect", "PASS", f"peersA={peers_a2} peersB={peers_b2} cleanup={json.dumps(cleanup_info)}")
            else:
                record("e2e_reload_rejoin_protect", "FAIL", f"peersA={peers_a2} peersB={peers_b2} cleanup={json.dumps(cleanup_info)}")

            # Re-select same big file on Peer A to trigger cross-reload resume
            # Wait briefly for Peer A previous transfer state to settle idle
            time.sleep(0.6)
            file_input_a2 = page_a.locator('x-peers x-peer input[type="file"]').first
            file_input_a2.set_input_files(str(f_big))

            # ---------------- Case 4: Concurrent text message during resumed large-file streaming (< 1000 ms)
            peer_id_b = page_a.locator("x-peers x-peer").first.get_attribute("id")
            # Wait for steady-state OPFS resumed streaming (beyond startup PendingOpfsDigester handoff)
            t_wait = time.time() + 20.0
            while time.time() < t_wait:
                a_sending = page_a.evaluate("""() => !!(window.peersManager && Object.values(window.peersManager.peers || {}).some(p =>
                    p._state === 'sending' && (p._bytesSent || 0) > 0 &&
                    ((p._ctrlChannel && p._ctrlChannel.readyState === 'open') || (p._channel && p._channel.readyState === 'open'))
                ))""")
                b_steady = page_b.evaluate("""(minOff) => {
                    const d = window.__opfsBridgeDiag || {};
                    return d.lastReceiveMode === 'opfs' && Number(d.lastPersistedOffset || 0) > minOff;
                }""", offset_before)
                if a_sending and b_steady:
                    break
                time.sleep(0.03)

            page_a.evaluate("(pid) => { if (typeof Events !== 'undefined') Events.fire('text-recipient', pid); }", peer_id_b)
            page_a.wait_for_selector("#sendTextDialog[show] x-paper", state="visible", timeout=5000)
            page_a.fill("#sendTextDialog #textInput", "M4_CONCURRENT_TEXT_OK")
            t0 = time.perf_counter()
            page_a.locator('#sendTextDialog button[type="submit"]').click()
            page_b.wait_for_selector("#receiveTextDialog[show] x-paper", state="visible", timeout=5000)
            rx_text = page_b.locator("#receiveTextDialog #text").inner_text().strip()
            latency_ms = (time.perf_counter() - t0) * 1000.0
            if rx_text == "M4_CONCURRENT_TEXT_OK" and latency_ms < 1000.0:
                record("e2e_concurrent_text_latency", "PASS", f"latency_ms={latency_ms:.1f} text={rx_text}")
            else:
                record("e2e_concurrent_text_latency", "FAIL", f"latency_ms={latency_ms:.1f} text={rx_text!r}")
            page_b.locator("#receiveTextDialog [close]").last.click()

            # Wait for big file resume completion & download verification
            big_name, big_dest = receive_one_download(page_b, recv_dir, timeout_ms=90000)
            big_sha_actual = sha256_file(big_dest)
            big_size_actual = big_dest.stat().st_size
            diag_after = page_b.evaluate("() => window.__opfsBridgeDiag || {}")
            resume_ok = (
                big_size_actual == big_bytes
                and big_sha_actual == sha_big
                and int(diag_after.get("crossReloadResumes") or 0) >= 1
                and int(diag_after.get("writeErrors") or 0) == 0
            )
            if resume_ok:
                record(
                    "e2e_opfs_cross_reload_resume",
                    "PASS",
                    f"name={big_name} bytes={big_size_actual} sha_exact=True crossReloadResumes={diag_after.get('crossReloadResumes')} opfsCompleted={diag_after.get('opfsCompleted')}",
                )
            else:
                record(
                    "e2e_opfs_cross_reload_resume",
                    "FAIL",
                    f"size={big_size_actual}/{big_bytes} sha_match={big_sha_actual == sha_big} crossReloadResumes={diag_after.get('crossReloadResumes')} writeErrors={diag_after.get('writeErrors')}",
                )

            page_b.screenshot(path=str(out_path / "m4_e2e_resume_complete.png"))

            # Release OPFS temporary cache via Transfer Hub button
            page_b.click("#btnTransferHub")
            page_b.wait_for_selector("#btnHubReleaseOpfs", state="visible", timeout=5000)
            page_b.click("#btnHubReleaseOpfs")
            deadline_rel = time.time() + 8.0
            left_files = []
            while time.time() < deadline_rel:
                left_files = page_b.evaluate("""async () => {
                    const root = await navigator.storage.getDirectory();
                    const names = [];
                    for await (const [name] of root.entries()) names.push(name);
                    return names;
                }""")
                if len(left_files) == 0:
                    break
                time.sleep(0.15)
            if len(left_files) == 0:
                record("e2e_opfs_cache_release", "PASS", "opfs_root_entries=0")
            else:
                record("e2e_opfs_cache_release", "FAIL", f"remaining={left_files}")

            ctx_a.close()
            ctx_b.close()
            browser.close()

        # ---------------- Case 5: Zero Console / Page Errors
        if len(errors_a) == 0 and len(errors_b) == 0:
            record("e2e_zero_runtime_errors", "PASS", "peerA_errors=0 peerB_errors=0")
        else:
            record("e2e_zero_runtime_errors", "FAIL", f"A={errors_a[:3]} B={errors_b[:3]}")

    finally:
        stop_proc_tree(proc)
        shutil.rmtree(work_tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description="P12 Milestone 4 Dual-Browser Real WebRTC E2E Gate")
    ap.add_argument("--out-dir", default="", help="Directory to save E2E screenshots")
    ap.add_argument("--big-mb", type=int, default=72, help="Large file size in MiB (>= 64, default 72)")
    args = ap.parse_args()

    # Preflight
    pre = []
    if args.big_mb < 64:
        pre.append(f"--big-mb must be >= 64, got {args.big_mb}")
    if not shutil.which("node"):
        pre.append("node not found in PATH")
    if not (REPO_ROOT / "server" / "index.js").is_file():
        pre.append("server/index.js missing")
    chrome_path = find_chrome_executable()
    if not chrome_path:
        pre.append("Chrome/Edge executable not found")
    try:
        import playwright.sync_api  # noqa: F401
    except Exception as exc:  # noqa: BLE001
        pre.append(f"playwright.sync_api unavailable: {exc}")

    if pre:
        for item in pre:
            record("preflight", "FAIL", item)
        print(json.dumps({"task": "test_m4_webrtc_e2e", "fail": len(pre), "exit": 2}, ensure_ascii=False))
        return 2

    try:
        run_e2e(args.out_dir, args.big_mb)
    except Exception as exc:  # noqa: BLE001
        record("e2e_unhandled", "FAIL", f"{type(exc).__name__}: {exc}")

    fail_cnt = sum(1 for r in RESULTS if r["status"] == "FAIL")
    code = 1 if fail_cnt > 0 else 0
    summary = {
        "task": "test_m4_webrtc_e2e",
        "timestamp": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "total": len(RESULTS),
        "fail": fail_cnt,
        "exit": code,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
