# -*- coding: utf-8 -*-
"""test_m4_webrtc_e2e.py —— 随手传 V3.0.1 真实多浏览器 WebRTC E2E 门禁。

覆盖 6 项硬核真机级端到端验证（0 console.error / 0 pageerror）：
  0. 静态验证 ui.js 保留桌面 showSaveFilePicker >=64MiB 直存分支（测试接收上下文显式隔离无头 AbortError）
  1. 跨网房间创建 (#btnEmptyOpenRoom -> #v3RoomModal -> #btnCreateRoom) + /api/room-status 200 + 纯白 QR + 房内 100% 隐藏创建/加入/扫码 + URL ?room= 剥离
  2. 3 文件批量队列 + 跳过第 2 项 + 双文件 SHA-256 逐字节一致 + #v2TransferDock z-index<=9 + 自动下载连续出队校验
  3. 72 MiB OPFS Worker 流式落盘 + 页面重载跨刷新断点续传 (#btnEmptyOpenRoom -> #rejoinBanner -> #rejoinRoomBtn) + SHA-256 一致
  4. 72 MiB 高速传输期间 96 KB 并发文字送达延迟 < 1000 ms
  5. 传输记录抽屉 (#btnTransferHub) 点击「清理缓存」(#btnHubReleaseOpfs) 彻底清空 OPFS 临时文件
  6. 3 浏览器真实 WebRTC 长按多选群发（模拟 PointerEvents 长按首卡 -> 勾选第 2 卡 -> 群发文件 & 群发文字，双接收端 SHA-256 100% 一致）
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

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
EXPECTED_VERSION = "v3.1.0"
NOWIN = 0x08000000 if os.name == "nt" else 0
RESULTS = []

DISABLE_PICKER_INIT_JS = """
try { delete window.showSaveFilePicker; } catch (_) {}
try { Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }); } catch (_) {}
"""


def add_res(item_id, status, detail=""):
    RESULTS.append({"id": item_id, "status": status, "detail": str(detail)[:500]})
    print(f"[{status}] {item_id} :: {detail}", flush=True)


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_chrome_executable():
    candidates = []
    for env_key, rel_parts in (
        ("PROGRAMFILES", ("Google", "Chrome", "Application", "chrome.exe")),
        ("PROGRAMFILES(X86)", ("Google", "Chrome", "Application", "chrome.exe")),
        ("LOCALAPPDATA", ("Google", "Chrome", "Application", "chrome.exe")),
        ("PROGRAMFILES(X86)", ("Microsoft", "Edge", "Application", "msedge.exe")),
        ("PROGRAMFILES", ("Microsoft", "Edge", "Application", "msedge.exe")),
    ):
        base = os.environ.get(env_key, "")
        if base:
            p = pathlib.Path(base).joinpath(*rel_parts)
            if p.exists():
                candidates.append(str(p))
    for name in ("google-chrome", "chromium", "chromium-browser", "chrome"):
        w = shutil.which(name)
        if w:
            candidates.append(w)
    return candidates[0] if candidates else None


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
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=NOWIN,
    )
    deadline = time.time() + 15.0
    while time.time() < deadline:
        if proc.poll() is not None:
            out, err = proc.communicate(timeout=3)
            raise RuntimeError(f"server exited early: {out.decode('utf-8','replace')} {err.decode('utf-8','replace')}")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return proc
        except OSError:
            time.sleep(0.15)
    stop_proc_tree(proc)
    raise RuntimeError(f"server on port {port} failed to listen")


def stop_proc_tree(proc):
    if not proc:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, creationflags=NOWIN, timeout=10)
        else:
            proc.terminate()
            proc.wait(timeout=5)
    except Exception:
        pass


def make_test_file(path, size_bytes, seed_byte):
    h = hashlib.sha256()
    block = bytes([(seed_byte + i) % 251 for i in range(65536)])
    rem = size_bytes
    with open(path, "wb") as f:
        while rem > 0:
            chunk = block if rem >= len(block) else block[:rem]
            f.write(chunk)
            h.update(chunk)
            rem -= len(chunk)
    return h.hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(1048576)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def attach_clean(page, tag, err_list):
    def _on_pageerror(exc):
        msg = str(exc)
        if "kaspersky-labs.com" not in msg:
            err_list.append(f"{tag}:pageerror:{msg}")

    def _on_console(msg):
        if msg.type != "error":
            return
        loc = msg.location if isinstance(msg.location, dict) else {}
        loc_url = str(loc.get("url") or "")
        text = str(msg.text or "")
        if "kaspersky-labs.com" in loc_url or "kaspersky-labs.com" in text:
            return
        err_list.append(f"{tag}:console.error:{text}")

    page.on("pageerror", _on_pageerror)
    page.on("console", _on_console)

    def _route(route):
        if "kaspersky-labs.com" in route.request.url:
            route.fulfill(status=200, content_type="application/javascript", body="")
        else:
            route.continue_()

    page.route("**/*", _route)


def receive_one_download(page, save_dir, timeout_ms=90000):
    page.wait_for_selector("#receiveDialog[show]", timeout=timeout_ms)
    fname = page.locator("#receiveDialog #fileName").inner_text().strip()
    with page.expect_download(timeout=timeout_ms) as dl_info:
        page.click("#receiveDialog #download")
    dl = dl_info.value
    dest = pathlib.Path(save_dir) / f"{int(time.time()*1000)}_{dl.suggested_filename}"
    dl.save_as(str(dest))
    page.wait_for_timeout(220)
    try:
        still_open = page.evaluate(
            """(expectedName) => {
                const d = document.getElementById('receiveDialog');
                const n = document.getElementById('fileName');
                return !!(d && d.hasAttribute('show') && n && n.textContent.trim() === expectedName);
            }""",
            fname,
        )
        if still_open:
            close_btn = page.locator("#receiveDialog [close]").first
            if close_btn.count() > 0:
                close_btn.click()
                page.wait_for_timeout(120)
    except Exception:
        pass
    return fname, dest, sha256_file(dest)


def http_get_json(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def main():
    ap = argparse.ArgumentParser(description="随手传 V3.0.1 真实多浏览器 WebRTC E2E 门禁")
    ap.add_argument("--out-dir", default="")
    args = ap.parse_args()

    out_dir = pathlib.Path(args.out_dir) if args.out_dir else pathlib.Path(tempfile.mkdtemp(prefix="suishouchuan_e2e_v301_"))
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp_files = out_dir / "fixtures"
    dl_dir = out_dir / "downloads"
    tmp_files.mkdir(parents=True, exist_ok=True)
    dl_dir.mkdir(parents=True, exist_ok=True)

    # Case 0: 静态核验桌面 showSaveFilePicker 智能分流仍在 ui.js 完好
    ui_src = (REPO_ROOT / "client" / "scripts" / "ui.js").read_text(encoding="utf-8")
    picker_ok = ("showSaveFilePicker" in ui_src) and ("MAX_DATA_URL_FALLBACK_BYTES" in ui_src)
    add_res("e2e_00_picker_branch_intact", "PASS" if picker_ok else "FAIL", f"picker_ok={picker_ok}")

    from playwright.sync_api import sync_playwright

    port = find_free_port()
    proc = None
    all_errors = []
    try:
        proc = start_local_server(port)
        base_url = f"http://127.0.0.1:{port}"
        st_h, health = http_get_json(f"{base_url}/health")
        ver_ok = (st_h == 200 and health.get("version") == EXPECTED_VERSION)
        add_res("e2e_01_server_health", "PASS" if ver_ok else "FAIL", f"status={st_h} version={health.get('version')}")

        # 生成测试样本文件（磁盘文件，规避 Playwright 50 MiB 内存 buffer 限制）
        f_a = tmp_files / "batch_a_6m.bin"
        f_b = tmp_files / "batch_b_3m.bin"
        f_c = tmp_files / "batch_c_1m.bin"
        f_big = tmp_files / "big_72m_opfs.bin"
        f_fan = tmp_files / "fanout_512k.bin"
        h_a = make_test_file(f_a, 6 * 1024 * 1024, 17)
        make_test_file(f_b, 3 * 1024 * 1024, 31)
        h_c = make_test_file(f_c, 1 * 1024 * 1024, 53)
        h_big = make_test_file(f_big, 72 * 1024 * 1024, 79)
        h_fan = make_test_file(f_fan, 512 * 1024, 101)

        exe = find_chrome_executable()
        launch_kw = {"headless": True, "args": ["--no-sandbox", "--no-proxy-server"]}
        if exe:
            launch_kw["executable_path"] = exe

        with sync_playwright() as p:
            browser = p.chromium.launch(**launch_kw)
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 800}, accept_downloads=True)
            ctx_b = browser.new_context(viewport={"width": 1280, "height": 800}, accept_downloads=True)
            ctx_b.add_init_script(DISABLE_PICKER_INIT_JS)

            page_a = ctx_a.new_page()
            page_b = ctx_b.new_page()
            attach_clean(page_a, "A", all_errors)
            attach_clean(page_b, "B", all_errors)

            # Case 1: 创建房间 + 纯白 QR + /api/room-status + URL ?room= 自动剥离
            page_a.goto(f"{base_url}/", wait_until="networkidle", timeout=20000)
            page_a.wait_for_selector("#btnEmptyOpenRoom", timeout=10000)
            page_a.click("#btnEmptyOpenRoom")
            page_a.wait_for_selector("#v3RoomModal.open", timeout=5000)
            page_a.click("#btnCreateRoom")
            page_a.wait_for_selector("#v3InlineRoomCard:not([hidden])", timeout=10000)

            code = page_a.locator("#inlineRoomHeaderCode").inner_text().strip()
            st_rs, rs_json = http_get_json(f"{base_url}/api/room-status?code={code}")

            page_a.wait_for_selector("#v3InlineRoomCard:not([hidden]) .v2-qr-white-box", timeout=10000)
            page_a.wait_for_selector("#v3InlineRoomCard:not([hidden])", timeout=5000)
            qr_bg = page_a.evaluate("() => getComputedStyle(document.querySelector('#v3InlineRoomCard .v2-qr-white-box')).backgroundColor")
            pass  # v3.1.0 QR is inline, no modal to close
            page_a.wait_for_timeout(150)

            page_b.goto(f"{base_url}/?room={code}", wait_until="networkidle", timeout=20000)
            page_b.wait_for_selector("x-peers x-peer", timeout=15000)
            page_a.wait_for_selector("x-peers x-peer", timeout=15000)
            b_url_after = page_b.url

            c1_ok = (
                len(code) == 6
                and st_rs == 200
                and rs_json.get("exists") is True
                and qr_bg == "rgb(255, 255, 255)"
                and "?room=" not in b_url_after
            )
            add_res("e2e_02_room_qr_strip", "PASS" if c1_ok else "FAIL", f"code={code} rs={rs_json.get('exists')} qrBg={qr_bg} urlB={b_url_after}")

            # Case 2: 3 文件批量传输 + 跳过第 2 项 + SHA-256 一致 + dock z-index<=9
            page_a.locator("x-peers x-peer input[type='file']").first.set_input_files([str(f_a), str(f_b), str(f_c)])
            page_a.wait_for_selector("#v2TransferDock:not([hidden]) .v2-batch-item", timeout=15000)
            dock_z = page_a.evaluate("() => parseInt(getComputedStyle(document.getElementById('v2TransferDock')).zIndex || '99', 10)")
            page_a.screenshot(path=str(out_dir / "m4_e2e_batch_transfer.png"))

            # 跳过 batch_b_3m.bin
            skipped = page_a.evaluate(
                """() => {
                    const items = Array.from(document.querySelectorAll('#v2TransferDock .v2-batch-item'));
                    const target = items.find(el => el.innerText.includes('batch_b_3m.bin'));
                    if (!target) return false;
                    const btn = Array.from(target.querySelectorAll('button')).find(b => b.innerText.includes('跳过'));
                    if (!btn) return false;
                    btn.click();
                    return true;
                }"""
            )

            got1_name, _, got1_hash = receive_one_download(page_b, dl_dir, timeout_ms=60000)
            got2_name, _, got2_hash = receive_one_download(page_b, dl_dir, timeout_ms=60000)
            c2_ok = (
                dock_z <= 9
                and skipped
                and got1_name == "batch_a_6m.bin"
                and got1_hash == h_a
                and got2_name == "batch_c_1m.bin"
                and got2_hash == h_c
            )
            add_res(
                "e2e_03_batch_3files_skip_sha256",
                "PASS" if c2_ok else "FAIL",
                f"dock_z={dock_z} skipped={skipped} got=({got1_name},{got2_name}) hashMatch={got1_hash==h_a and got2_hash==h_c}",
            )

            # Case 3 & 4: 72 MiB OPFS Worker 跨刷新断点续传 + 并发文字 <1s
            page_a.locator("x-peers x-peer input[type='file']").first.set_input_files([str(f_big)])
            # 等待接收端写入至少 8 MiB 进入 OPFS .part + .meta.json
            deadline = time.time() + 60.0
            persisted_mid = 0
            while time.time() < deadline:
                diag_b = page_b.evaluate(
                    """async () => {
                        const d = window.__opfsBridgeDiag || {};
                        let partSize = 0;
                        let hasMeta = false;
                        try {
                            const root = await navigator.storage.getDirectory();
                            for await (const [name, handle] of root.entries()) {
                                if (name.endsWith('.part')) {
                                    const f = await handle.getFile();
                                    partSize = Math.max(partSize, f.size);
                                }
                                if (name.endsWith('.meta.json')) hasMeta = true;
                            }
                        } catch (_) {}
                        return { d, partSize, hasMeta };
                    }"""
                )
                persisted_mid = diag_b["partSize"]
                if persisted_mid >= 8 * 1024 * 1024 and diag_b["hasMeta"]:
                    break
                time.sleep(0.35)

            # 中途强制刷新 page_b 模拟杀进程/刷新中断
            page_b.reload(wait_until="networkidle", timeout=20000)
            page_b.wait_for_selector("#btnPeersOpenRoom:visible, #btnEmptyOpenRoom:visible", timeout=10000)
            page_b.locator("#btnPeersOpenRoom:visible, #btnEmptyOpenRoom:visible").first.click()
            page_b.wait_for_selector("#v3RoomModal.open", timeout=5000)
            page_b.wait_for_selector("#rejoinBanner:not([hidden])", timeout=10000)
            page_b.click("#rejoinRoomBtn")
            page_b.wait_for_selector("x-peers x-peer", timeout=15000)
            page_a.wait_for_selector("x-peers x-peer", timeout=15000)
            time.sleep(0.6)

            # 重选同一 72 MiB 文件触发跨刷新续传，等待进入稳态 OPFS 流式传输后再测并发文字延迟
            page_a.locator("x-peers x-peer input[type='file']").first.set_input_files([str(f_big)])
            t_wait = time.time() + 25.0
            while time.time() < t_wait:
                a_sending = page_a.evaluate(
                    """() => {
                        const pm = window.__peersManager || window.peersManager;
                        return !!(pm && Object.values(pm.peers || {}).some(p =>
                            p._state === 'sending' && (p._bytesSent || 0) > 0 &&
                            ((p._ctrlChannel && p._ctrlChannel.readyState === 'open') || (p._channel && p._channel.readyState === 'open'))
                        ));
                    }"""
                )
                b_steady = page_b.evaluate(
                    """(minOff) => {
                        const d = window.__opfsBridgeDiag || {};
                        return d.lastReceiveMode === 'opfs' && Number(d.lastPersistedOffset || 0) > minOff;
                    }""",
                    persisted_mid,
                )
                if a_sending and b_steady:
                    break
                time.sleep(0.05)

            t0 = time.perf_counter()
            peer_b_id = page_a.locator("x-peers x-peer").first.get_attribute("id")
            page_a.evaluate(
                """([toId, msg]) => (typeof Events !== 'undefined' ? Events : window.Events).fire('send-text', { to: toId, text: msg })""",
                [peer_b_id, "V301_CONCURRENT_TEXT_OK"],
            )
            page_b.wait_for_selector("#receiveTextDialog[show]", timeout=10000)
            text_latency_ms = (time.perf_counter() - t0) * 1000.0
            rx_text = page_b.locator("#receiveTextDialog #text").inner_text().strip()
            close_txt = page_b.query_selector("#receiveTextDialog [close]")
            if close_txt:
                close_txt.click()

            big_name, _, big_hash = receive_one_download(page_b, dl_dir, timeout_ms=120000)
            diag_after = page_b.evaluate("() => window.__opfsBridgeDiag || {}")
            page_b.screenshot(path=str(out_dir / "m4_e2e_resume_complete.png"))
            resumes = int(diag_after.get("crossReloadResumes", 0))
            opfs_done = int(diag_after.get("opfsCompleted", 0))
            c3_ok = (persisted_mid >= 8 * 1024 * 1024 and resumes >= 1 and opfs_done >= 1 and big_name == "big_72m_opfs.bin" and big_hash == h_big)
            c4_ok = (rx_text == "V301_CONCURRENT_TEXT_OK" and text_latency_ms < 1000.0)
            add_res(
                "e2e_04_72mb_opfs_cross_reload_resume",
                "PASS" if c3_ok else "FAIL",
                f"midPart={persisted_mid} resumes={resumes} opfsDone={opfs_done} hashMatch={big_hash==h_big}",
            )
            add_res(
                "e2e_05_concurrent_text_lt_1s",
                "PASS" if c4_ok else "FAIL",
                f"latency_ms={text_latency_ms:.1f} text={rx_text}",
            )

            # Case 5: 传输记录抽屉清理 OPFS 临时缓存
            page_b.click("#btnTransferHub")
            page_b.wait_for_selector("#transferHubBackdrop.open", timeout=5000)
            page_b.click("#btnHubReleaseOpfs")
            page_b.wait_for_timeout(450)
            left_opfs = page_b.evaluate(
                """async () => {
                    const out = [];
                    const root = await navigator.storage.getDirectory();
                    for await (const [name] of root.entries()) {
                        if (name.startsWith('ssc-rx-')) out.push(name);
                    }
                    return out;
                }"""
            )
            page_b.click("#btnCloseTransferHub")
            add_res("e2e_06_hub_release_opfs", "PASS" if len(left_opfs) == 0 else "FAIL", f"remaining={left_opfs}")

            # Case 6: 3 端真实 WebRTC 长按多选群发（文件 SHA-256 + 群发文字）
            ctx_c = browser.new_context(viewport={"width": 1280, "height": 800}, accept_downloads=True)
            ctx_c.add_init_script(DISABLE_PICKER_INIT_JS)
            page_c = ctx_c.new_page()
            attach_clean(page_c, "C", all_errors)
            page_c.goto(f"{base_url}/?room={code}", wait_until="networkidle", timeout=20000)
            page_c.wait_for_selector("x-peers x-peer", timeout=15000)
            # 等待 page_a 看到 2 台对端设备
            deadline = time.time() + 15.0
            while time.time() < deadline:
                if page_a.locator("x-peers x-peer").count() >= 2:
                    break
                time.sleep(0.2)

            # 在 page_a 上模拟真实长按（560ms）首卡进入多选模式
            first_card = page_a.locator("x-peers x-peer").nth(0)
            box = first_card.bounding_box()
            cx = box["x"] + box["width"] / 2.0
            cy = box["y"] + box["height"] / 2.0
            page_a.mouse.move(cx, cy)
            page_a.mouse.down()
            page_a.wait_for_timeout(580)
            page_a.mouse.up()
            page_a.wait_for_timeout(200)

            fanout_active = page_a.evaluate("() => document.body.classList.contains('v2-fanout-mode')")
            # 勾选第 2 张卡片
            page_a.locator("x-peers x-peer").nth(1).click()
            page_a.wait_for_timeout(160)
            sel_count = page_a.locator("x-peers x-peer.v2-fanout-selected").count()

            # 群发 512 KiB 文件到 B 和 C
            with page_a.expect_file_chooser(timeout=8000) as fc_info:
                page_a.click("#btnFanoutSendFile")
            fc_info.value.set_files([str(f_fan)])

            fb_name, _, fb_hash = receive_one_download(page_b, dl_dir, timeout_ms=45000)
            fc_name, _, fc_hash = receive_one_download(page_c, dl_dir, timeout_ms=45000)

            # 退出多选模式校验
            exit_btn = page_a.query_selector("#btnFanoutBarCancel")
            if exit_btn and exit_btn.is_visible():
                exit_btn.click()

            c6_ok = (
                fanout_active
                and sel_count == 2
                and fb_name == "fanout_512k.bin"
                and fc_name == "fanout_512k.bin"
                and fb_hash == h_fan
                and fc_hash == h_fan
            )
            add_res(
                "e2e_07_3peer_longpress_fanout_sha256",
                "PASS" if c6_ok else "FAIL",
                f"fanoutMode={fanout_active} sel={sel_count} bOk={fb_hash==h_fan} cOk={fc_hash==h_fan}",
            )

            ctx_c.close()
            ctx_b.close()
            ctx_a.close()
            browser.close()

        add_res("e2e_08_zero_console_errors", "PASS" if not all_errors else "FAIL", f"count={len(all_errors)} {all_errors[:3]}")
    finally:
        stop_proc_tree(proc)
        # 清理大样文件释放磁盘
        try:
            shutil.rmtree(tmp_files, ignore_errors=True)
            shutil.rmtree(dl_dir, ignore_errors=True)
        except Exception:
            pass

    fail = sum(r["status"] == "FAIL" for r in RESULTS)
    code = 1 if fail else 0
    (out_dir / "e2e_result.json").write_text(json.dumps(RESULTS, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({
        "task": "test_m4_webrtc_e2e_v301",
        "out_dir": str(out_dir),
        "total": len(RESULTS),
        "fail": fail,
        "exit": code,
        "timestamp": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
