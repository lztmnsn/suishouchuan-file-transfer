# -*- coding: utf-8 -*-
"""verify_v3_fast.py —— P12 随手传 V3.0 快速视觉与真实 WebRTC E2E 门禁（支持本地与公网）。

用法:
  python -I -X utf8 scripts/verify_v3_fast.py --local
  python -I -X utf8 scripts/verify_v3_fast.py --url https://177-201-224-153.sslip.io
退出码: 0 全过 / 1 有失败 / 2 预检失败
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

NOWIN = 0x08000000
REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
RESULTS = []
RUN_DIR = None


def add(id_, status, detail=""):
    RESULTS.append({"id": id_, "status": status, "detail": str(detail)[:400]})
    line = f"[{status}] {id_} :: {detail}"
    print(line, flush=True)
    if RUN_DIR:
        with (RUN_DIR / "run.log").open("a", encoding="utf-8") as f:
            f.write(line + "\n")


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_chrome():
    candidates = [
        pathlib.Path(os.environ.get("PROGRAMFILES", "")) / "Google" / "Chrome" / "Application" / "chrome.exe",
        pathlib.Path(os.environ.get("PROGRAMFILES(X86)", "")) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
    ]
    for p in candidates:
        if p.exists():
            return str(p)
    return None


def start_local_server():
    port = find_free_port()
    env = os.environ.copy()
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["PORT"] = str(port)
    env["STATIC_ROOT"] = str(REPO_ROOT / "client")
    env["ROOM_BROADCAST_DEBOUNCE_MS"] = "0"
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "server" / "index.js")],
        cwd=str(REPO_ROOT / "server"),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=NOWIN,
    )
    base_url = f"http://127.0.0.1:{port}"
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base_url + "/health", timeout=2) as r:
                if r.status == 200:
                    return proc, base_url
        except Exception:
            time.sleep(0.25)
    stop_proc_tree(proc.pid)
    raise RuntimeError("Local Node server failed to start within 10s")


def stop_proc_tree(pid):
    if not pid:
        return
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=NOWIN,
    )


def assert_cond(id_, cond, detail):
    add(id_, "PASS" if cond else "FAIL", detail)
    return bool(cond)


def main():
    global RUN_DIR
    ap = argparse.ArgumentParser(description="V3.0 快速视觉与真实 WebRTC 门禁")
    ap.add_argument("--local", action="store_true", help="自动启动本地临时 Node 服务验证")
    ap.add_argument("--url", default="", help="指定线上或外部待测 URL")
    ap.add_argument("--out-dir", default="", help="截图与日志输出目录")
    args = ap.parse_args()

    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    tag = "v3_prod" if args.url else "v3_local"
    if args.out_dir:
        RUN_DIR = pathlib.Path(args.out_dir)
    else:
        RUN_DIR = pathlib.Path(tempfile.gettempdir()) / f"{tag}-{stamp}"
    RUN_DIR.mkdir(parents=True, exist_ok=True)

    chrome_exe = find_chrome()
    if not chrome_exe:
        add("preflight_chrome", "FAIL", "未找到 Chrome/Edge 可执行文件")
        print(json.dumps({"exit": 2}))
        return 2

    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        add("preflight_playwright", "FAIL", str(e))
        print(json.dumps({"exit": 2}))
        return 2

    proc = None
    base_url = args.url.rstrip("/")
    errors_a = []
    errors_b = []

    try:
        if not base_url:
            proc, base_url = start_local_server()
            add("local_server", "PASS", f"started {base_url} pid={proc.pid}")
        else:
            add("target_url", "PASS", base_url)

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=chrome_exe,
                headless=True,
                args=["--no-sandbox", "--no-proxy-server"],
            )
            ctx_a = browser.new_context(viewport={"width": 1280, "height": 800}, accept_downloads=True)
            ctx_b = browser.new_context(viewport={"width": 393, "height": 852}, is_mobile=True, has_touch=True, accept_downloads=True)
            page_a = ctx_a.new_page()
            page_b = ctx_b.new_page()

            def _on_console_err(bucket):
                def handler(m):
                    if m.type != "error":
                        return
                    loc = m.location if isinstance(m.location, dict) else {}
                    loc_url = str(loc.get("url") or "")
                    if "kaspersky-labs.com" in loc_url:
                        return
                    bucket.append(f"{m.text} ({loc_url})" if loc_url else m.text)
                return handler

            page_a.on("console", _on_console_err(errors_a))
            page_a.on("pageerror", lambda e: errors_a.append(str(e)))
            page_b.on("console", _on_console_err(errors_b))
            page_b.on("pageerror", lambda e: errors_b.append(str(e)))

            # 1. 双端打开首页（桌面 1280x800 + iPhone 16 393x852）
            page_a.goto(base_url + "/", wait_until="load", timeout=25000)
            page_b.goto(base_url + "/", wait_until="load", timeout=25000)
            page_a.wait_for_selector("header.v3-header", timeout=10000)
            page_b.wait_for_selector("header.v3-header", timeout=10000)
            page_a.wait_for_function("() => { const d = document.getElementById('displayName'); return d && d.textContent.trim() && d.textContent.trim() !== '加载中…'; }", timeout=12000)
            page_b.wait_for_function("() => { const d = document.getElementById('displayName'); return d && d.textContent.trim() && d.textContent.trim() !== '加载中…'; }", timeout=12000)
            page_a.wait_for_timeout(1200)

            # 校验唯一单行顶栏 & 零旧冗余元素
            header_a = page_a.eval_on_selector("header.v3-header", "el => { const r = el.getBoundingClientRect(); return { y: r.y, h: r.height }; }")
            assert_cond("desktop_single_header", header_a["y"] <= 2 and header_a["h"] <= 64, f"header={header_a}")
            no_legacy = page_a.evaluate("() => !document.getElementById('roomBar') && !document.getElementById('v2FanoutEntryBar') && !document.getElementById('btnMoreMenu')")
            assert_cond("no_legacy_clutter", no_legacy, "无 #roomBar / #v2FanoutEntryBar / #btnMoreMenu")
            assert_cond("brand_visible", page_a.locator(".v3-brand-name", has_text="随手传").is_visible(), "顶栏品牌 随手传 可见")

            # 截图 1 & 2：局域网态（桌面浅色 + iPhone 16 浅色）
            page_a.screenshot(path=str(RUN_DIR / "01_desktop_1280x800_lan_light.png"))
            page_b.screenshot(path=str(RUN_DIR / "02_iphone16_393x852_lan_light.png"))

            # 校验手机端无水平溢出
            overflow_b = page_b.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1")
            assert_cond("iphone16_no_overflow", overflow_b, "iPhone 16 393x852 零横向溢出")

            # 2. A 创建跨网房间 -> B 扫码/链接加入
            page_a.click("#btnOpenRoomModal")
            page_a.wait_for_selector("#v3RoomModal.open", timeout=5000)
            page_a.click("#btnCreateRoom")
            page_a.wait_for_function("() => { const el = document.getElementById('roomCodeValue'); return el && el.textContent.trim().length === 6; }", timeout=10000)
            room_code = page_a.locator("#roomCodeValue").inner_text().strip()
            assert_cond("room_created", len(room_code) == 6, f"room_code={room_code}")

            # 核心铁律断言：在房内 100% 隐藏创建/加入/扫码/跨网房间入口
            in_room_hidden_a = page_a.evaluate("""() => {
                const vis = id => {
                    const el = document.getElementById(id);
                    if (!el) return false;
                    const s = getComputedStyle(el);
                    return !el.hidden && s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
                };
                return {
                    openModal: vis('btnOpenRoomModal'),
                    createBtn: vis('btnCreateRoom'),
                    joinBtn: vis('btnJoinConfirm'),
                    scanBtn: vis('btnScanQr')
                };
            }""")
            assert_cond("in_room_hide_scan_create_join", not any(in_room_hidden_a.values()), f"visible_flags={in_room_hidden_a}")

            # 点击房间胶囊打开纯白二维码弹窗（深色模式截图检查）
            page_a.click("#btnThemeToggle")
            page_a.wait_for_timeout(200)
            page_a.click("#btnRoomPill")
            page_a.wait_for_selector("#qrDialog[show]", timeout=5000)
            qr_bg = page_a.eval_on_selector(".v2-qr-white-box", "el => getComputedStyle(el).backgroundColor")
            qr_btns = page_a.locator("#qrDialog .v3-dialog-actions-even button").count()
            assert_cond("qr_pure_white_and_2btns", qr_bg == "rgb(255, 255, 255)" and qr_btns == 2, f"bg={qr_bg} btns={qr_btns}")
            page_a.screenshot(path=str(RUN_DIR / "03_desktop_1280x800_room_qr_dark.png"))
            page_a.click("#btnCloseQrDialog")
            page_a.click("#btnThemeToggle")  # 切回浅色

            # B 通过 ?room=CODE 入房（验证剥离 ?room= & 房内隐藏扫码）
            page_b.goto(f"{base_url}/?room={room_code}", wait_until="load", timeout=25000)
            page_b.wait_for_function("() => { const el = document.getElementById('roomCodeValue'); return el && el.textContent.trim().length === 6; }", timeout=12000)
            page_a.wait_for_selector("x-peers x-peer", timeout=10000)
            page_b.wait_for_selector("x-peers x-peer", timeout=10000)
            assert_cond("url_room_stripped", "?room=" not in page_b.url, f"url={page_b.url}")

            in_room_hidden_b = page_b.evaluate("""() => {
                const vis = id => {
                    const el = document.getElementById(id);
                    if (!el) return false;
                    return !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
                };
                return !vis('btnOpenRoomModal') && !vis('btnScanQr') && !vis('btnCreateRoom');
            }""")
            assert_cond("iphone16_in_room_hide_scan", in_room_hidden_b, "手机进房后 100% 隐藏跨网/创建/扫码")
            page_b.screenshot(path=str(RUN_DIR / "04_iphone16_393x852_room_light.png"))

            # 3. 手机点击设备卡 -> 验证极简 2 选面板（仅发送文件 + 发送文字）
            page_b.locator("x-peers x-peer").first.click()
            page_b.wait_for_selector("#peerActionSheet.open", timeout=5000)
            sheet_rows = page_b.locator("#peerActionSheet .v3-sheet-row").count()
            no_mode_pills = page_b.locator("#peerActionSheet .ux-mode-pill").count() == 0
            assert_cond("peer_sheet_exact_2_options", sheet_rows == 2 and no_mode_pills, f"rows={sheet_rows} no_mode_pills={no_mode_pills}")
            page_b.screenshot(path=str(RUN_DIR / "05_iphone16_peer_2option_sheet.png"))
            page_b.click("#btnCloseActionSheet")
            page_b.wait_for_timeout(220)

            # 4. 手机长按设备卡 ~500ms -> 微信/iOS 风格进入多选模式
            box = page_b.locator("x-peers x-peer").first.bounding_box()
            page_b.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page_b.mouse.down()
            page_b.wait_for_timeout(520)
            page_b.mouse.up()
            page_b.wait_for_timeout(200)
            in_multi = page_b.evaluate("() => document.body.classList.contains('v2-fanout-mode') && !document.getElementById('v2FanoutBar').hidden")
            assert_cond("long_press_multiselect", in_multi, "长按 450ms 平滑进入多选模式")
            page_b.screenshot(path=str(RUN_DIR / "06_iphone16_longpress_multiselect.png"))
            page_b.click("#btnFanoutBarCancel")
            page_b.wait_for_timeout(150)

            # 5. 手机深色模式截图
            page_b.click("#btnThemeToggle")
            page_b.wait_for_timeout(200)
            page_b.screenshot(path=str(RUN_DIR / "07_iphone16_393x852_room_dark.png"))
            page_b.click("#btnThemeToggle")

            # 6. 真实双端 WebRTC 文字 + 文件收发（校验 2 按钮收件弹窗 + SHA-256 一致）
            page_a.locator("x-peers x-peer").first.click()
            page_a.wait_for_selector("#peerActionSheet.open", timeout=5000)
            page_a.click("#btnSheetSendText")
            page_a.wait_for_selector("#sendTextDialog[show]", timeout=5000)
            page_a.locator("#textInput").fill("V3_APPLE_WEBRTC_TEXT_OK")
            page_a.locator("#sendTextDialog button[type='submit']").click()
            page_b.wait_for_selector("#receiveTextDialog[show]", timeout=15000)
            rx_text = page_b.locator("#receiveTextDialog #text").inner_text().strip()
            assert_cond("webrtc_text_e2e", rx_text == "V3_APPLE_WEBRTC_TEXT_OK", f"rx={rx_text}")
            page_b.locator("#receiveTextDialog button[close]").click()

            # 真实文件传输（256 KiB）
            sample_bytes = os.urandom(256 * 1024)
            expected_sha = hashlib.sha256(sample_bytes).hexdigest()
            sample_path = RUN_DIR / "v3_sample_256k.bin"
            sample_path.write_bytes(sample_bytes)
            page_a.locator("x-peers x-peer input[type='file']").first.set_input_files(str(sample_path))
            page_b.wait_for_selector("#receiveDialog[show]", timeout=20000)
            rx_btns = page_b.locator("#receiveDialog .v3-dialog-actions-even > *").count()
            assert_cond("receive_dialog_exact_2_btns", rx_btns == 2, f"receive_btns={rx_btns} (仅忽略+保存)")
            page_b.screenshot(path=str(RUN_DIR / "08_iphone16_receive_2btn.png"))

            with page_b.expect_download(timeout=15000) as dl_info:
                page_b.click("#receiveDialog #download")
            dl = dl_info.value
            saved_path = RUN_DIR / "downloaded_sample.bin"
            dl.save_as(str(saved_path))
            actual_sha = hashlib.sha256(saved_path.read_bytes()).hexdigest()
            assert_cond("webrtc_file_sha256", actual_sha == expected_sha, f"sha256={actual_sha[:16]}")

            # 7. 隐藏诊断暗门（连点 3 次 v3.0.0）
            ver_btn = page_a.locator("#appVersion")
            ver_btn.click()
            ver_btn.click()
            ver_btn.click()
            page_a.wait_for_selector("#connInsightModal.open", timeout=5000)
            diag_open = page_a.locator("#connInsightModal.open").is_visible()
            assert_cond("hidden_debug_triple_click", diag_open, "三击版本号成功唤醒隐藏诊断面板")

            # 8. 零 console.error / pageerror
            assert_cond("zero_runtime_errors", len(errors_a) == 0 and len(errors_b) == 0, f"errA={errors_a} errB={errors_b}")

            browser.close()
    except Exception as e:
        add("fatal_exception", "FAIL", f"{type(e).__name__}: {e}")
    finally:
        if proc:
            stop_proc_tree(proc.pid)

    fail = sum(1 for r in RESULTS if r["status"] == "FAIL")
    code = 1 if fail else 0
    (RUN_DIR / "result.json").write_text(json.dumps(RESULTS, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "task": tag,
        "url": base_url,
        "run_dir": str(RUN_DIR),
        "total": len(RESULTS),
        "fail": fail,
        "exit": code,
    }, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
