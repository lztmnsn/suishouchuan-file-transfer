# -*- coding: utf-8 -*-
"""test_m2_playwright.py —— Milestone 2 本地回环无头渲染自检（Playwright + 本机 Chrome）。

用法: python -I -X utf8 scripts/test_m2_playwright.py [--out-dir <截图落盘目录>] [--port <临时端口>]
约束:
  * 仅访问本地 http://127.0.0.1:<port>，严禁访问任何外网或 Google / AI Studio 页面（仅访问本机回环地址）。
  * 清空 HTTP(S)_PROXY 并设 NO_PROXY=127.0.0.1,localhost,::1。
  * 启动的临时 Node 测试服只按自启 PID 树精准回收（taskkill /PID <pid> /T /F，遵守 RL-11）。
  * 仓内零硬编码 Windows 绝对盘符路径，全部相对脚本位置与环境变量动态解析。
"""
import argparse
import datetime as dt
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
SERVER_DIR = REPO_ROOT / "server"
CLIENT_DIR = REPO_ROOT / "client"
STAMP = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
RESULTS = []


def add_res(id_, status, detail=""):
    RESULTS.append({"id": id_, "status": status, "detail": str(detail)[:400]})
    print(f"[{status}] {id_} :: {detail}", flush=True)


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def locate_chrome():
    candidates = []
    for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
        base = os.environ.get(env_key, "")
        if base:
            candidates.append(pathlib.Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe")
    for p in candidates:
        if p.exists():
            return str(p)
    return ""


def clean_loopback_env(extra=None):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["no_proxy"] = "127.0.0.1,localhost,::1"
    if extra:
        env.update(extra)
    return env


def wait_health(port, timeout=10.0):
    url = f"http://127.0.0.1:{port}/health"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with opener.open(url, timeout=1.5) as r:
                if r.status == 200:
                    return True
        except Exception:
            time.sleep(0.15)
    return False


def stop_pid_tree(pid):
    if not pid:
        return
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NOWIN,
    )


def run_browser_checks(base_url, chrome_exe, out_dir):
    assert base_url.startswith("http://127.0.0.1:"), "严禁访问非回环地址"
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=chrome_exe,
            headless=True,
            args=["--no-sandbox", "--no-proxy-server"],
        )
        try:
            # 场景 1: 桌面 1280x800 浅色模式全链路交互与零技术噪音自检
            ctx = browser.new_context(viewport={"width": 1280, "height": 800}, color_scheme="light")
            page = ctx.new_page()
            console_errors = []
            page_errors = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(base_url, wait_until="networkidle", timeout=15000)
            page.wait_for_function(
                "() => Boolean(document.querySelector('#displayName') && document.querySelector('#displayName').textContent.trim().length > 0)",
                timeout=8000,
            )
            page.wait_for_timeout(150)

            page.evaluate(
                """() => {
                  Events.fire('peer-joined', {
                    id: 'peer-demo-1',
                    name: { displayName: 'MacBook Air', deviceName: 'macOS Safari', type: 'desktop' }
                  });
                  Events.fire('peer-joined', {
                    id: 'peer-demo-2',
                    name: { displayName: 'iPhone 16', deviceName: 'iOS Safari', type: 'mobile' }
                  });
                  Events.fire('connection-path', {
                    peerId: 'peer-demo-1',
                    mode: 'lan',
                    label: '局域网直连',
                    rttMs: 2
                  });
                }"""
            )
            page.wait_for_timeout(250)

            bad_selects = page.locator("x-peer select.path-mode").count()
            bad_badges = page.locator("x-peer .path-badge").count()
            peer_count = page.locator("x-peer").count()
            add_res(
                "pw_desktop_clean_cards",
                "PASS" if (peer_count == 2 and bad_selects == 0 and bad_badges == 0) else "FAIL",
                f"peers={peer_count} select.path-mode={bad_selects} .path-badge={bad_badges}",
            )

            # 验证多任务并发悬浮胶囊互不覆盖
            page.evaluate(
                """() => {
                  Events.fire('transfer-state', { peerId: 'peer-demo-1', transferId: 'pw-tx-1', state: 'sending', name: '演示稿.pptx', size: 1000000 });
                  Events.fire('transfer-state', { peerId: 'peer-demo-2', transferId: 'pw-tx-2', state: 'receiving', name: '高清图.png', size: 500000 });
                  Events.fire('transfer-progress', { peerId: 'peer-demo-1', transferId: 'pw-tx-1', sent: 420000, total: 1000000, bps: 210000 });
                  Events.fire('transfer-progress', { peerId: 'peer-demo-2', transferId: 'pw-tx-2', sent: 380000, total: 500000, bps: 180000, receiving: true });
                }"""
            )
            page.wait_for_timeout(200)
            dock_cards = page.locator("#v2TransferDock .v2-task-card").count()
            add_res(
                "pw_multi_transfer_dock",
                "PASS" if dock_cards == 2 else "FAIL",
                f"dock_cards={dock_cards}",
            )

            shot_light = out_dir / "desktop_1280x800_light.png"
            page.screenshot(path=str(shot_light), full_page=False)

            # 验证「更多」菜单展开 + 测试通知 + 连接透视抽屉 + 四态模式切换
            page.locator("#btnMoreMenu").click()
            page.wait_for_timeout(150)
            menu_visible = page.locator("#v2MoreMenu").is_visible()
            page.locator("#v2MenuNotifyTest").click()
            page.wait_for_timeout(180)
            page.locator("#btnMoreMenu").click()
            page.wait_for_timeout(120)
            page.locator("#v2MenuConnInsight").click()
            page.wait_for_timeout(260)

            insight_state = page.evaluate(
                """() => {
                  const m1 = document.getElementById('connInsightModal');
                  const m2 = document.getElementById('v2ConnInsightDrawer');
                  const vis = (el) => {
                    if (!el || el.hidden) return false;
                    const cs = getComputedStyle(el);
                    return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || '1') > 0;
                  };
                  const activeEl = vis(m1) ? m1 : (vis(m2) ? m2 : null);
                  const modeBtns = activeEl ? activeEl.querySelectorAll('[data-mode]').length : 0;
                  const relayBtn = activeEl ? activeEl.querySelector('[data-mode="relay"]') : null;
                  if (relayBtn) relayBtn.click();
                  const p1 = document.getElementById('peer-demo-1');
                  return {
                    openedId: activeEl ? activeEl.id : '',
                    modeBtns: modeBtns,
                    switchedMode: p1 && p1.dataset ? p1.dataset.pathMode : ''
                  };
                }"""
            )
            insight_ok = (
                menu_visible
                and bool(insight_state.get("openedId"))
                and insight_state.get("modeBtns", 0) >= 4
                and insight_state.get("switchedMode") == "relay"
            )
            add_res(
                "pw_more_menu_and_conn_insight",
                "PASS" if insight_ok else "FAIL",
                json.dumps(insight_state, ensure_ascii=False),
            )
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)

            # 校验 #about 弹窗内 header 未被主顶栏样式劫持
            about_pos = page.evaluate(
                """() => {
                  const h = document.querySelector('#about header.row-reverse');
                  return h ? getComputedStyle(h).position : 'none';
                }"""
            )
            add_res(
                "pw_about_header_scoped",
                "PASS" if about_pos != "sticky" else "FAIL",
                f"about_header_position={about_pos}",
            )

            # 场景 2: 建房 + 打开二维码分享弹层 + 深色模式纯白衬底校验
            page.locator("#btnCreateRoom").click()
            page.wait_for_timeout(450)
            page.evaluate("() => { document.documentElement.dataset.theme = 'dark'; }")
            page.wait_for_timeout(150)
            if page.locator("#btnShowQr").is_visible():
                page.locator("#btnShowQr").click()
                page.wait_for_timeout(350)
            qr_info = page.evaluate(
                """() => {
                  const img = document.getElementById('qrImage');
                  const box = img ? img.closest('.v2-qr-white-box') : null;
                  const bg = box ? getComputedStyle(box).backgroundColor : '';
                  const codeEl = document.getElementById('qrCodeText');
                  return {
                    srcPrefix: img ? (img.src || '').slice(0, 24) : '',
                    naturalWidth: img ? img.naturalWidth : 0,
                    whiteBg: bg,
                    codeText: codeEl ? codeEl.textContent.trim() : '',
                    hasRoomQuery: window.location.search.includes('room=')
                  };
                }"""
            )
            qr_ok = (
                qr_info.get("naturalWidth", 0) > 100
                and qr_info.get("whiteBg") == "rgb(255, 255, 255)"
                and len(qr_info.get("codeText", "")) == 6
                and not qr_info.get("hasRoomQuery", True)
            )
            add_res("pw_qr_dark_white_card", "PASS" if qr_ok else "FAIL", json.dumps(qr_info, ensure_ascii=False))

            shot_dark = out_dir / "desktop_1280x800_dark.png"
            page.screenshot(path=str(shot_dark), full_page=False)

            add_res(
                "pw_desktop_zero_errors",
                "PASS" if (len(console_errors) == 0 and len(page_errors) == 0) else "FAIL",
                f"console_errors={console_errors} page_errors={page_errors}",
            )
            ctx.close()

            # 场景 3: 移动端 390x844 竖屏渲染自检
            mctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, color_scheme="light")
            mpage = mctx.new_page()
            m_console = []
            m_page_err = []
            mpage.on("console", lambda m: m_console.append(m.text) if m.type == "error" else None)
            mpage.on("pageerror", lambda err: m_page_err.append(str(err)))
            mpage.goto(base_url, wait_until="networkidle", timeout=15000)
            mpage.wait_for_function(
                "() => Boolean(document.querySelector('#displayName') && document.querySelector('#displayName').textContent.trim().length > 0)",
                timeout=8000,
            )
            mpage.wait_for_timeout(150)
            mpage.evaluate(
                """() => {
                  Events.fire('peer-joined', {
                    id: 'peer-mobile-1',
                    name: { displayName: '实验室台式机', deviceName: 'Win Chrome', type: 'desktop' }
                  });
                }"""
            )
            mpage.wait_for_timeout(200)
            overflow_x = mpage.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            shot_mobile = out_dir / "mobile_390x844_light.png"
            mpage.screenshot(path=str(shot_mobile), full_page=False)
            m_ok = len(m_console) == 0 and len(m_page_err) == 0 and overflow_x <= 2
            add_res(
                "pw_mobile_390x844",
                "PASS" if m_ok else "FAIL",
                f"overflow_x={overflow_x} console_errors={m_console} page_errors={m_page_err}",
            )
            mctx.close()

            # === M3 离线回环专项门禁：批量队列折叠胶囊交互 + 释放缓存按钮 + OPFS/采样指纹实时探针 ===
            m3_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
            m3_page = m3_ctx.new_page()
            m3_errors = []
            m3_page.on("console", lambda msg: m3_errors.append(msg.text) if msg.type == "error" else None)
            m3_page.on("pageerror", lambda err: m3_errors.append(str(err)))
            m3_page.goto(base_url, wait_until="networkidle", timeout=20000)
            m3_page.wait_for_function(
                "() => Boolean(window.M3BatchQueue && window.M3ResumeStore && window.__uxTransferHubReady)",
                timeout=8000,
            )

            m3_probe = m3_page.evaluate(
                """async () => {
                    const hasModules = Boolean(window.M3BatchQueue && window.M3ResumeStore && window.OpfsStream && window.OpfsBridge);
                    const hasOpfs = Boolean(navigator.storage && typeof navigator.storage.getDirectory === 'function');
                    // 测试零 OOM 采样指纹在真实 Chromium 中可用
                    const fakeBlob = new Blob([new Uint8Array(1024).fill(7)], { type: 'application/octet-stream' });
                    fakeBlob.name = 'probe.bin';
                    fakeBlob.lastModified = 1700000000000;
                    const fp = await window.M3ResumeStore.computeSampledFingerprint(fakeBlob);

                    // 模拟 3 文件批量队列状态派发到 #v2TransferDock 并交互展开
                    const qm = window.M3BatchQueue.createBatchQueueManager();
                    const enq = qm.enqueueBatch('peer-demo-m3', [
                        { name: 'video-4k.mkv', size: 1024 * 1024 * 120, type: 'video/x-matroska', lastModified: 1 },
                        { name: 'slides.pdf', size: 1024 * 1024 * 15, type: 'application/pdf', lastModified: 2 },
                        { name: 'archive.zip', size: 1024 * 1024 * 40, type: 'application/zip', lastModified: 3 }
                    ]);
                    const i1 = qm.startNextItem('peer-demo-m3');
                    qm.updateItemProgress('peer-demo-m3', i1.itemId, 1024 * 1024 * 60, 1024 * 1024 * 60);
                    qm.failItem('peer-demo-m3', enq.items[1].itemId, '模拟波动');
                    Events.fire('batch-queue-updated', {
                        peerId: 'peer-demo-m3',
                        snapshot: qm.getPeerSnapshot('peer-demo-m3'),
                        reason: 'm3-pw-probe'
                    });
                    const cardTitle = document.querySelector('#v2TransferDock .v2-batch-card .v2-task-title')?.textContent || '';
                    const toggleBtn = document.querySelector('#v2TransferDock .v2-batch-toggle');
                    if (toggleBtn) toggleBtn.click();
                    const itemCount = document.querySelectorAll('#v2TransferDock .v2-batch-item').length;
                    const hasPauseBtn = Boolean(document.querySelector('#v2TransferDock .v2-item-btn[data-action="pause"]'));
                    const hasSkipBtn = Boolean(document.querySelector('#v2TransferDock .v2-item-btn[data-action="skip"]'));
                    const hasRetryBtn = Boolean(document.querySelector('#v2TransferDock .v2-item-btn[data-action="retry"]'));
                    const hasReleaseOpfsBtn = Boolean(document.getElementById('btnHubReleaseOpfs'));
                    return {
                        hasModules,
                        hasOpfs,
                        fpPrefix: fp.fingerprint.slice(0, 14),
                        cardTitle,
                        itemCount,
                        hasPauseBtn,
                        hasSkipBtn,
                        hasRetryBtn,
                        hasReleaseOpfsBtn
                    };
                }"""
            )
            m3_shot = out_dir / "m3_desktop_batch_dock.png"

            # M4_VISUAL_REGRESSION_GUARD: verify #V1 (dock z-index <= 9) and #V3 (light batch item contrast)
            _m4_v = m3_page.evaluate("""() => {
                const dock = document.getElementById('v2TransferDock');
                const item = document.querySelector('#v2TransferDock .v2-batch-item');
                return {
                    dockZ: dock ? parseInt(getComputedStyle(dock).zIndex || '99', 10) : 99,
                    itemBg: item ? getComputedStyle(item).backgroundColor : ''
                };
            }""")
            assert _m4_v['dockZ'] <= 9, f'M4 #V1 violation: dock z-index={_m4_v["dockZ"]}'
            assert '15, 23, 42, 0.86' not in _m4_v['itemBg'], f'M4 #V3 violation: dark hint-bg={_m4_v["itemBg"]}'
            m3_page.screenshot(path=str(m3_shot), full_page=False)
            m3_ctx.close()

            m3_ok = (
                m3_probe.get("hasModules")
                and m3_probe.get("hasOpfs")
                and m3_probe.get("fpPrefix") == "sha256-sample:"
                and "批量传输" in m3_probe.get("cardTitle", "")
                and m3_probe.get("itemCount") == 3
                and m3_probe.get("hasPauseBtn")
                and m3_probe.get("hasSkipBtn")
                and m3_probe.get("hasRetryBtn")
                and m3_probe.get("hasReleaseOpfsBtn")
                and len(m3_errors) == 0
            )
            add_res(
                "m3_batch_dock_and_opfs",
                "PASS" if m3_ok else "FAIL",
                json.dumps({"probe": m3_probe, "errors": m3_errors, "shot": m3_shot.name}, ensure_ascii=False),
            )
        finally:
            run_m7_large_room_checks(browser, base_url, out_dir, RESULTS)
            browser.close()




def run_m7_large_room_checks(browser, base_url, out_dir, results):
    """M7 大教室 UI 门禁：8台(<=10原样) / 15台(>10激活+房主置顶) / 80台(桌面+手机搜索过滤+无backdrop-filter+可滚动) / 退回5台。"""
    def make_peers_script(count, owner_idx):
        return f"""(() => {{
            const peers = [];
            for (let i = 0; i < {count}; i++) {{
                const isOwner = (i === {owner_idx});
                peers.push({{
                    id: isOwner ? 'teacher-owner-01' : ('student-' + String(i + 1).padStart(3, '0')),
                    name: {{
                        displayName: isOwner ? '林老师电脑' : ('同学手机-' + String(i + 1).padStart(2, '0')),
                        deviceName: isOwner ? 'Windows Edge' : 'Android Chrome',
                        model: isOwner ? 'PC' : 'Phone',
                        os: isOwner ? 'Windows' : 'Android',
                        browser: 'Chrome'
                    }},
                    rtcSupported: true,
                    source: 'code',
                    isOwner
                }});
            }}
            window.dispatchEvent(new CustomEvent('room-joined', {{
                detail: {{
                    code: 'CLASS7',
                    memberCount: peers.length + 1,
                    maxPeers: 100,
                    ownerPeerId: 'teacher-owner-01',
                    expiresAt: null,
                    serverNow: Date.now()
                }}
            }}));
            window.dispatchEvent(new CustomEvent('room-peers-sync', {{ detail: peers }}));
            return peers.length;
        }})()"""

    for tag, vp, shot_name in [
        ("desktop", {"width": 1280, "height": 800}, "m7_desktop_80peers.png"),
        ("mobile", {"width": 390, "height": 844}, "m7_mobile_80peers.png"),
    ]:
        ctx = browser.new_context(viewport=vp)
        page = ctx.new_page()
        errs = []
        page.on("console", lambda m: errs.append(f"console.{m.type}: {m.text}") if m.type == "error" else None)
        page.on("pageerror", lambda e: errs.append(f"pageerror: {e}"))
        try:
            page.goto(base_url, wait_until="domcontentloaded", timeout=15000)
            page.wait_for_function("() => Boolean(window.roomController && document.getElementById('v2RoomSearchBar'))", timeout=10000)

            # 1) 8 peers (<=10) -> standard v2.0.0 mode, search bar hidden
            page.evaluate(make_peers_script(8, 3))
            page.wait_for_timeout(150)
            st8 = page.evaluate("""() => ({
                large: document.body.classList.contains('v2-large-room'),
                searchHidden: document.getElementById('v2RoomSearchBar').hidden,
                count: document.querySelectorAll('x-peer').length
            })""")
            assert st8["count"] == 8 and (not st8["large"]) and st8["searchHidden"], f"{tag} 8-peer state bad: {st8}"

            # 2) 15 peers (>10, owner at index 10) -> large room active, owner pinned first with badge
            page.evaluate(make_peers_script(15, 10))
            page.wait_for_timeout(150)
            st15 = page.evaluate("""() => {
                const container = document.querySelector('x-peers');
                const first = container.firstElementChild;
                const badge = first ? first.querySelector('.v2-owner-badge') : null;
                const badgeDisp = badge ? getComputedStyle(badge).display : 'none';
                const label = first ? first.querySelector('label') : null;
                const bfCard = first ? (getComputedStyle(first).backdropFilter || 'none') : 'none';
                const bfLabel = label ? (getComputedStyle(label).backdropFilter || 'none') : 'none';
                const roomText = (document.getElementById('roomStatus') || {}).textContent || '';
                return {
                    large: document.body.classList.contains('v2-large-room'),
                    searchHidden: document.getElementById('v2RoomSearchBar').hidden,
                    firstId: first ? first.id : '',
                    badgeDisp,
                    badgeText: badge ? badge.textContent.trim() : '',
                    bfCard,
                    bfLabel,
                    roomText
                };
            }""")
            assert st15["large"] and (not st15["searchHidden"]), f"{tag} 15-peer large mode failed: {st15}"
            assert st15["firstId"] == "teacher-owner-01", f"{tag} owner not pinned first: {st15}"
            assert st15["badgeDisp"] != "none" and st15["badgeText"] == "房主", f"{tag} owner badge bad: {st15}"
            assert st15["bfCard"] == "none" and st15["bfLabel"] == "none", f"{tag} GPU backdrop-filter leak: {st15}"
            assert "/100" in st15["roomText"], f"{tag} room capacity /100 missing: {st15}"

            # 3) 80 peers -> scrollability, search filter, clear, screenshot
            page.evaluate(make_peers_script(80, 42))
            page.wait_for_timeout(200)
            page.screenshot(path=str(out_dir / shot_name), full_page=False)

            st80 = page.evaluate("""() => ({
                total: document.querySelectorAll('x-peer').length,
                overflowY: getComputedStyle(document.body).overflowY,
                scrollHeight: document.documentElement.scrollHeight,
                innerHeight: window.innerHeight,
                firstId: document.querySelector('x-peers').firstElementChild.id
            })""")
            assert st80["total"] == 80 and st80["firstId"] == "teacher-owner-01", f"{tag} 80-peer bad: {st80}"
            assert st80["overflowY"] != "hidden" and st80["scrollHeight"] > st80["innerHeight"], f"{tag} 80-peer not scrollable: {st80}"

            # Search filter -> match '林老师'
            page.fill("#v2PeerSearchInput", "林老师")
            page.wait_for_timeout(120)
            st_flt = page.evaluate("""() => {
                const visible = Array.from(document.querySelectorAll('x-peer'))
                    .filter(el => getComputedStyle(el).display !== 'none');
                return {
                    visibleIds: visible.map(e => e.id),
                    countText: document.getElementById('v2PeerSearchCount').textContent.trim(),
                    clearHidden: document.getElementById('v2PeerSearchClear').hidden
                };
            }""")
            assert st_flt["visibleIds"] == ["teacher-owner-01"], f"{tag} search filter bad: {st_flt}"
            assert "1 / 80" in st_flt["countText"] and (not st_flt["clearHidden"]), f"{tag} search count bad: {st_flt}"

            # Click clear -> all 80 restored
            page.click("#v2PeerSearchClear")
            page.wait_for_timeout(120)
            vis_after_clear = page.evaluate("""() => Array.from(document.querySelectorAll('x-peer'))
                .filter(el => getComputedStyle(el).display !== 'none').length""")
            assert vis_after_clear == 80, f"{tag} clear failed, visible={vis_after_clear}"

            # 4) Drop back to 5 peers (<=10) -> smoothly exits large-room mode
            page.evaluate(make_peers_script(5, 0))
            page.wait_for_timeout(120)
            st5 = page.evaluate("""() => ({
                large: document.body.classList.contains('v2-large-room'),
                searchHidden: document.getElementById('v2RoomSearchBar').hidden,
                count: document.querySelectorAll('x-peer').length
            })""")
            assert st5["count"] == 5 and (not st5["large"]) and st5["searchHidden"], f"{tag} return to <=10 failed: {st5}"
            assert len(errs) == 0, f"{tag} console/page errors: {errs}"

            results.append({"id": f"m7_large_room_ui_{tag}", "status": "PASS", "detail": f"8/15/80/5 OK, shot={shot_name}"})
        except Exception as exc:  # noqa: BLE001
            results.append({"id": f"m7_large_room_ui_{tag}", "status": "FAIL", "detail": str(exc)})
        finally:
            ctx.close()


def main():
    ap = argparse.ArgumentParser(description="Milestone 2 Playwright 无头渲染自检")
    ap.add_argument("--out-dir", default="")
    ap.add_argument("--port", type=int, default=0)
    args = ap.parse_args()

    chrome_exe = locate_chrome()
    if not chrome_exe:
        add_res("preflight_chrome", "FAIL", "未找到本机 Chrome 可执行文件")
        print(json.dumps({"exit": 2}))
        return 2

    try:
        import playwright.sync_api  # noqa: F401
    except Exception as exc:
        add_res("preflight_playwright", "FAIL", f"playwright 导入失败: {exc}")
        print(json.dumps({"exit": 2}))
        return 2

    if args.out_dir:
        out_dir = pathlib.Path(args.out_dir)
    else:
        out_dir = pathlib.Path(tempfile.gettempdir()) / f"p12_m2_pw_{STAMP}"
    out_dir.mkdir(parents=True, exist_ok=True)

    port = args.port if args.port > 0 else find_free_port()
    env = clean_loopback_env(
        {
            "PORT": str(port),
            "STATIC_ROOT": str(CLIENT_DIR),
            "NODE_ENV": "test",
        }
    )
    proc = subprocess.Popen(
        ["node", str(SERVER_DIR / "index.js")],
        cwd=str(SERVER_DIR),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=NOWIN,
    )
    try:
        if not wait_health(port, timeout=10.0):
            add_res("start_temp_server", "FAIL", f"127.0.0.1:{port} 健康检查超时")
            return 1
        add_res("start_temp_server", "PASS", f"pid={proc.pid} port={port}")
        run_browser_checks(f"http://127.0.0.1:{port}/", chrome_exe, out_dir)
    finally:
        stop_pid_tree(proc.pid)

    fail = sum(1 for r in RESULTS if r["status"] == "FAIL")
    skip = sum(1 for r in RESULTS if r["status"] == "SKIP")
    code = 1 if fail else (3 if skip else 0)
    (out_dir / "result.json").write_text(json.dumps(RESULTS, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        json.dumps(
            {
                "task": "test_m2_playwright",
                "out_dir": str(out_dir),
                "total": len(RESULTS),
                "fail": fail,
                "skip": skip,
                "exit": code,
            },
            ensure_ascii=False,
        )
    )
    return code


if __name__ == "__main__":
    sys.exit(main())
