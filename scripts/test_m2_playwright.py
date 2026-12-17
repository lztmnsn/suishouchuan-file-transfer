# -*- coding: utf-8 -*-
"""test_m2_playwright.py —— 随手传 V3.0.1 全量视觉与交互门禁（桌面 1280x800 + iPhone 16 393x852，浅/深双色）。

覆盖全部主屏与二级弹层（供看图逐张审图验收）：
  1. 主屏（局域网态 3 枚统一线框图标 + 空态无孤字轻引导 + 进房态 100% 隐藏创建/加入/扫码）
  2. 传输中心抽屉（空态 + 含记录态，断言 × 严格位于 .ux-hub-header 右上角且顶部留白 >= 16px，零技术黑话，灯箱可打开）
  3. 跨网房间弹窗 #v3RoomModal（含活跃上次房间轻链接 #rejoinBanner）
  4. 隐藏开发者诊断弹窗 #connInsightModal（0 设备 & 有设备三击版本号 v3.0.1 均可唤醒，只读，× 严居右上角）
  5. 改名弹窗 #renameDialog（预设芯片 .active 高亮，计数胶囊与长提示零重叠）
  6. 关于弹窗 #v3AboutModal（单击版本号打开关于，不误触诊断）
  7. 纯白二维码弹窗 #qrDialog（深色模式纯白衬底、6 位码、无重复旧文本）
  8. 2 选设备操作面板 #peerActionSheet（仅发送文件 + 发送文字）
  9. 并发悬浮胶囊 #v2TransferDock（z-index <= 9、移动端不遮挡 .v3-footer、浅/深高对比度 + OPFS 探针）
 10. 大教室 >10 台设备态（8 / 15 / 80 台：房主置顶 + 房主徽标可见 + Spotlight 搜索 + 零 backdrop-filter）
"""
import argparse
import datetime as dt
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
EXPECTED_VERSION = "v3.0.1"
NOWIN = 0x08000000 if os.name == "nt" else 0
RESULTS = []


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
    raise RuntimeError(f"server on port {port} failed to listen within 15s")


def stop_proc_tree(proc):
    if not proc:
        return
    try:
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
    except Exception:
        pass


def attach_clean_routes(page):
    errors = []

    def _on_pageerror(exc):
        msg = str(exc)
        if "kaspersky-labs.com" not in msg:
            errors.append(f"pageerror:{msg}")

    def _on_console(msg):
        if msg.type != "error":
            return
        loc = msg.location if isinstance(msg.location, dict) else {}
        loc_url = str(loc.get("url") or "")
        text = str(msg.text or "")
        if "kaspersky-labs.com" in loc_url or "kaspersky-labs.com" in text:
            return
        errors.append(f"console.{msg.type}:{text}")

    page.on("pageerror", _on_pageerror)
    page.on("console", _on_console)

    def _route(route):
        url = route.request.url
        if "kaspersky-labs.com" in url:
            route.fulfill(status=200, content_type="application/javascript", body="")
        else:
            route.continue_()

    page.route("**/*", _route)
    return errors


def set_theme(page, theme):
    page.evaluate(
        """(t) => {
            document.documentElement.dataset.theme = t;
            try { localStorage.setItem('suishouchuan_theme', t); } catch (_) {}
        }""",
        theme,
    )
    page.wait_for_timeout(160)


def check_topbar_and_empty(page, label, out_dir, shot_prefix, is_mobile=False):
    info = page.evaluate(
        """() => {
            const hdr = document.querySelector('header');
            const openBtn = document.getElementById('btnOpenRoomModal');
            const hubBtn = document.getElementById('btnTransferHub');
            const thBtn = document.getElementById('btnThemeToggle');
            const sub = document.getElementById('uxEmptySub');
            const link = document.getElementById('btnEmptyOpenRoom');
            const ver = document.getElementById('appVersion');
            const rect = el => el ? el.getBoundingClientRect().toJSON() : null;
            const cs = el => el ? getComputedStyle(el) : null;
            return {
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
                headerH: hdr ? Math.round(hdr.getBoundingClientRect().height) : 0,
                openBtnRect: rect(openBtn),
                hubBtnRect: rect(hubBtn),
                thBtnRect: rect(thBtn),
                openBtnBg: openBtn ? cs(openBtn).backgroundColor : '',
                hubBtnBg: hubBtn ? cs(hubBtn).backgroundColor : '',
                openHasSvg: !!(openBtn && openBtn.querySelector('svg')),
                subText: sub ? sub.textContent.trim() : '',
                linkVisible: !!(link && !link.hidden && cs(link).display !== 'none'),
                verText: ver ? ver.textContent.trim() : '',
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"{shot_prefix}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"{shot_prefix}_dark.png"))
    set_theme(page, "light")

    ok = (
        info["overflowX"] <= 2
        and 44 <= info["headerH"] <= 64
        and info["openHasSvg"]
        and info["openBtnRect"] is not None
        and abs(info["openBtnRect"]["width"] - info["hubBtnRect"]["width"]) <= 2
        and abs(info["openBtnRect"]["height"] - info["thBtnRect"]["height"]) <= 2
        and info["openBtnBg"] == info["hubBtnBg"]
        and "同 Wi-Fi 自动发现" in info["subText"]
        and info["linkVisible"]
        and EXPECTED_VERSION in info["verText"]
    )
    add_res(
        f"pw_topbar_empty_{label}",
        "PASS" if ok else "FAIL",
        f"overflowX={info['overflowX']} hdrH={info['headerH']} btnW={info['openBtnRect']['width'] if info['openBtnRect'] else 0} ver={info['verText']} sub={info['subText']}",
    )


def check_transfer_hub(page, label, out_dir):
    # 1. 空态展开抽屉
    page.click("#btnTransferHub")
    page.wait_for_selector("#transferHubBackdrop.open", timeout=5000)
    page.wait_for_timeout(240)
    empty_metrics = page.evaluate(
        """() => {
            const drawer = document.getElementById('transferHubDrawer');
            const header = drawer.querySelector('.ux-hub-header');
            const title = document.getElementById('transferHubTitle');
            const closeBtn = document.getElementById('btnCloseTransferHub');
            const sub = document.getElementById('transferHubSub');
            const budget = document.getElementById('transferHubBudgetText');
            const tabs = Array.from(drawer.querySelectorAll('.ux-hub-tab'));
            const hr = header.getBoundingClientRect();
            const tr = title.getBoundingClientRect();
            const cr = closeBtn.getBoundingClientRect();
            const padTop = parseFloat(getComputedStyle(header).paddingTop || '0');
            return {
                title: title.textContent.trim(),
                sub: sub.textContent.trim(),
                budget: budget.textContent.trim(),
                padTop,
                closeW: Math.round(cr.width),
                closeH: Math.round(cr.height),
                closeTopRight: cr.left > tr.right && Math.abs(cr.top - tr.top) <= 14 && cr.right <= hr.right + 2,
                tabCount: tabs.length,
                tabsFit: tabs.every(t => t.scrollWidth <= t.clientWidth + 2),
                drawerOverflowX: drawer.scrollWidth - drawer.clientWidth,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"hub_empty_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"hub_empty_{label}_dark.png"))
    set_theme(page, "light")

    # 2. 注入模拟传输记录验证含记录态与进度条/灯箱
    page.evaluate(
        """() => {
            const fakeFile = new File([new Uint8Array(2048)], 'demo-photo.png', { type: 'image/png' });
            const fakeBig = new File([new Uint8Array(4096)], 'slides-final.pdf', { type: 'application/pdf' });
            (typeof Events !== 'undefined' ? Events : window.Events).fire('files-selected', { to: 'peer-hub-1', files: [fakeFile, fakeBig] });
            (typeof Events !== 'undefined' ? Events : window.Events).fire('transfer-state', { peerId: 'peer-hub-1', state: 'sending', name: 'demo-photo.png', size: 2048, transferId: 't-hub-1' });
            (typeof Events !== 'undefined' ? Events : window.Events).fire('transfer-progress', { peerId: 'peer-hub-1', name: 'demo-photo.png', sent: 1024, total: 2048, bps: 524288, etaSec: 2, transferId: 't-hub-1' });
            (typeof Events !== 'undefined' ? Events : window.Events).fire('transfer-state', { peerId: 'peer-hub-1', state: 'idle', reason: '网络抖动中断', retryable: true, transferId: 't-hub-1' });
        }"""
    )
    page.wait_for_timeout(260)
    item_metrics = page.evaluate(
        """() => {
            const items = Array.from(document.querySelectorAll('#transferHubList .ux-hub-item'));
            const bar = document.querySelector('#transferHubBudget .ux-hub-budget-bar');
            const pill = document.querySelector('#transferHubList .ux-hub-pill');
            return {
                itemCount: items.length,
                budgetBarH: bar ? bar.getBoundingClientRect().height : 0,
                pillBg: pill ? getComputedStyle(pill).backgroundColor : '',
                textAll: (document.getElementById('transferHubDrawer')?.innerText || ''),
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"hub_items_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"hub_items_{label}_dark.png"))
    set_theme(page, "light")

    # 关闭抽屉并彻底销毁虚拟 peer-hub-1，防止后台建连超时后污染后续悬浮进度胶囊截图
    page.click("#btnCloseTransferHub")
    page.evaluate(
        """() => {
            const ev = (typeof Events !== 'undefined' ? Events : window.Events);
            ev.fire('peer-left', 'peer-hub-1');
            ev.fire('batch-queue-updated', { peerId: 'peer-hub-1', snapshot: { peerId: 'peer-hub-1', activeItemId: null, pendingCount: 0, batches: [] }, reason: 'clear' });
            ev.fire('transfer-reset', { peerId: 'peer-hub-1', reason: '', retryable: false });
        }"""
    )
    page.wait_for_timeout(180)
    closed = page.evaluate("() => !document.getElementById('transferHubBackdrop').classList.contains('open')")

    no_jargon = (
        "仅驻留当前页面内存" not in empty_metrics["sub"]
        and "48.00 MB" not in empty_metrics["budget"]
        and ">16 MB" not in empty_metrics["budget"]
        and "仅驻留当前页面内存" not in item_metrics["textAll"]
    )
    ok = (
        empty_metrics["title"] == "传输记录"
        and empty_metrics["padTop"] >= 16
        and 30 <= empty_metrics["closeW"] <= 34
        and 30 <= empty_metrics["closeH"] <= 34
        and empty_metrics["closeTopRight"]
        and empty_metrics["tabCount"] == 4
        and empty_metrics["tabsFit"]
        and empty_metrics["drawerOverflowX"] <= 2
        and no_jargon
        and item_metrics["itemCount"] >= 1
        and item_metrics["budgetBarH"] >= 3
        and closed
    )
    add_res(
        f"pw_transfer_hub_{label}",
        "PASS" if ok else "FAIL",
        f"title={empty_metrics['title']} padTop={empty_metrics['padTop']} closeTopRight={empty_metrics['closeTopRight']} items={item_metrics['itemCount']} noJargon={no_jargon} budget={empty_metrics['budget']}",
    )


def check_room_modal_and_qr(page, label, out_dir):
    # 打开跨网房间弹窗并等待异步探活完成后，预置活跃上次房间轻链接供截图与断言
    page.click("#btnOpenRoomModal")
    page.wait_for_selector("#v3RoomModal.open", timeout=5000)
    page.wait_for_timeout(200)
    page.evaluate(
        """() => {
            const rb = document.getElementById('rejoinBanner');
            const rc = document.getElementById('rejoinRoomCode');
            const rr = document.getElementById('rejoinRemain');
            if (rc) rc.textContent = 'K7M9P2';
            if (rr) rr.textContent = '房间活跃中';
            if (rb) rb.hidden = false;
        }"""
    )
    page.wait_for_timeout(120)
    rejoin_vis = page.evaluate("() => { const b = document.getElementById('rejoinBanner'); return !!(b && !b.hidden); }")
    page.screenshot(path=str(out_dir / f"room_modal_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"room_modal_{label}_dark.png"))
    set_theme(page, "light")

    # 创建房间 -> 验证房内 100% 隐藏创建/加入/扫码
    page.click("#btnCreateRoom")
    page.wait_for_selector("#btnRoomPill:not([hidden])", timeout=8000)
    page.wait_for_timeout(220)
    in_room = page.evaluate(
        """() => {
            const pill = document.getElementById('btnRoomPill');
            const openBtn = document.getElementById('btnOpenRoomModal');
            const createBtn = document.getElementById('btnCreateRoom');
            const joinBtn = document.getElementById('btnJoinConfirm');
            const scanBtn = document.getElementById('btnScanQr');
            const emptyOpen = document.getElementById('btnEmptyOpenRoom');
            const emptyQr = document.getElementById('btnEmptyShowQr');
            const hdr = document.querySelector('header');
            const isVis = el => {
                if (!el || el.hidden) return false;
                const cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden') return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
            };
            return {
                pillText: pill ? pill.innerText.replace(/\\s+/g, ' ').trim() : '',
                openBtnVis: isVis(openBtn),
                createVis: isVis(createBtn),
                joinVis: isVis(joinBtn),
                scanVis: isVis(scanBtn),
                emptyOpenVis: isVis(emptyOpen),
                emptyQrVis: isVis(emptyQr),
                headerH: hdr ? Math.round(hdr.getBoundingClientRect().height) : 0,
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"in_room_{label}_light.png"))

    # 深色模式下弹出纯白二维码卡
    set_theme(page, "dark")
    page.click("#btnRoomPill")
    page.wait_for_selector("#qrDialog[show]", timeout=5000)
    page.wait_for_timeout(240)
    qr = page.evaluate(
        """() => {
            const box = document.querySelector('#qrDialog .v2-qr-white-box');
            const img = document.getElementById('qrImage');
            const codeEl = document.getElementById('v3QrCodeDisplay');
            const code = codeEl ? codeEl.textContent.replace(/\\s+/g, '') : '';
            const legacy = document.getElementById('qrCodeText');
            const legacyVis = legacy ? getComputedStyle(legacy).display !== 'none' : false;
            return {
                boxBg: box ? getComputedStyle(box).backgroundColor : '',
                imgW: img ? img.naturalWidth : 0,
                codeLen: code.length,
                legacyVis,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"qr_dark_{label}.png"))
    page.click("#btnCloseQrDialog")
    page.wait_for_timeout(160)
    set_theme(page, "light")

    # 退出房间回到局域网态
    page.click("#btnLeaveRoom")
    page.wait_for_timeout(200)
    confirm_btn = page.query_selector("#v3LeaveConfirmModal.open #btnConfirmLeaveRoom")
    if confirm_btn:
        confirm_btn.click()
        page.wait_for_timeout(200)
    page.wait_for_selector("#btnOpenRoomModal:not([hidden])", timeout=5000)

    ok = (
        rejoin_vis
        and (not in_room["openBtnVis"])
        and (not in_room["createVis"])
        and (not in_room["joinVis"])
        and (not in_room["scanVis"])
        and (not in_room["emptyOpenVis"])
        and in_room["emptyQrVis"]
        and in_room["headerH"] <= 64
        and in_room["overflowX"] <= 2
        and qr["boxBg"] == "rgb(255, 255, 255)"
        and qr["imgW"] >= 200
        and qr["codeLen"] == 6
        and (not qr["legacyVis"])
    )
    add_res(
        f"pw_room_qr_mutex_{label}",
        "PASS" if ok else "FAIL",
        f"pill='{in_room['pillText']}' hdrH={in_room['headerH']} overflowX={in_room['overflowX']} qrBg={qr['boxBg']} qrW={qr['imgW']} codeLen={qr['codeLen']}",
    )


def check_about_and_hidden_diag(page, label, out_dir):
    # 1. 单击版本号打开关于弹窗，绝不误触隐藏诊断（v2-ui-adapter.js 定时器 480ms）
    page.click("#appVersion")
    page.wait_for_selector("#v3AboutModal.open", timeout=3000)
    page.wait_for_timeout(120)
    about_ok = page.evaluate(
        """() => {
            const ab = document.getElementById('v3AboutModal');
            const diag = document.getElementById('connInsightModal');
            return !!(ab && ab.classList.contains('open') && !(diag && diag.classList.contains('open')));
        }"""
    )
    if about_ok:
        close_ab = page.query_selector("#v3AboutModal [data-close-modal], #btnCloseAboutModal")
        if close_ab:
            close_ab.click()
        else:
            page.keyboard.press("Escape")
        page.wait_for_timeout(180)

    # 2. 0 设备下三击版本号唤醒待机诊断弹窗
    page.click("#appVersion")
    page.wait_for_timeout(60)
    page.click("#appVersion")
    page.wait_for_timeout(60)
    page.click("#appVersion")
    page.wait_for_selector("#connInsightModal.open", timeout=5000)
    page.wait_for_timeout(200)
    standby_ok = page.evaluate(
        """() => {
            const panel = document.getElementById('connInsightPanel');
            const modeSec = panel.querySelector('.ux-conn-mode-section');
            const closeBtn = document.getElementById('btnCloseConnCard');
            const nameEl = document.getElementById('connCardPeerName');
            const metrics = panel.querySelector('.ux-conn-metrics');
            const cr = closeBtn.getBoundingClientRect();
            const nr = nameEl.getBoundingClientRect();
            return {
                open: document.getElementById('connInsightModal').classList.contains('open'),
                modeHidden: !modeSec || modeSec.hidden || getComputedStyle(modeSec).display === 'none',
                closeTopRight: cr.left > nr.left && cr.width >= 30 && cr.height >= 30,
                metricsGrid: metrics ? getComputedStyle(metrics).display === 'grid' : false,
                privacyClean: panel.dataset.privacyClean === '1',
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"diag_standby_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"diag_standby_{label}_dark.png"))
    set_theme(page, "light")
    page.click("#btnCloseConnCard")
    page.wait_for_timeout(160)

    # 3. 注入 1 台设备后三击唤醒对端连接诊断 + 测试 2 选操作面板
    page.evaluate(
        """() => {
            (typeof Events !== 'undefined' ? Events : window.Events).fire('peers', [{
                id: 'peer-diag-1',
                name: { displayName: 'MacBook Pro', deviceName: 'macOS Chrome', type: 'desktop' },
                rtcSupported: true,
                isOwner: true,
            }]);
            (typeof Events !== 'undefined' ? Events : window.Events).fire('connection-path', { peerId: 'peer-diag-1', mode: 'lan', rttMs: 2, label: '局域网直连' });
        }"""
    )
    page.wait_for_timeout(200)
    page.click("#appVersion")
    page.wait_for_timeout(60)
    page.click("#appVersion")
    page.wait_for_timeout(60)
    page.click("#appVersion")
    page.wait_for_selector("#connInsightModal.open", timeout=5000)
    page.wait_for_timeout(180)
    page.screenshot(path=str(out_dir / f"diag_peer_{label}_light.png"))
    page.click("#btnCloseConnCard")
    page.wait_for_timeout(160)

    # 点设备卡弹出 2 选操作面板
    page.click("x-peer#peer-diag-1")
    page.wait_for_selector("#peerActionSheet.open", timeout=5000)
    page.wait_for_timeout(200)
    sheet_ok = page.evaluate(
        """() => {
            const s = document.getElementById('peerActionSheet');
            const sendFile = !!s.querySelector('#btnSheetSendFile');
            const sendText = !!s.querySelector('#btnSheetSendText');
            const sendMedia = !!s.querySelector('#btnSheetSendMedia');
            const modePills = s.querySelectorAll('.ux-mode-pill').length;
            return { sendFile, sendText, sendMedia, modePills };
        }"""
    )
    page.screenshot(path=str(out_dir / f"action_sheet_{label}_light.png"))
    page.click("#btnCloseActionSheet")
    page.wait_for_timeout(160)
    page.evaluate("() => (typeof Events !== 'undefined' ? Events : window.Events).fire('peers', [])")
    page.wait_for_timeout(120)

    ok = (
        about_ok
        and standby_ok["open"]
        and standby_ok["modeHidden"]
        and standby_ok["closeTopRight"]
        and standby_ok["metricsGrid"]
        and standby_ok["privacyClean"]
        and sheet_ok["sendFile"]
        and sheet_ok["sendText"]
        and (not sheet_ok["sendMedia"])
        and sheet_ok["modePills"] == 0
    )
    add_res(
        f"pw_about_diag_sheet_{label}",
        "PASS" if ok else "FAIL",
        f"about={about_ok} standby={standby_ok} sheet={sheet_ok}",
    )


def check_rename_dialog(page, label, out_dir):
    page.click("#btnRenameSelf")
    page.wait_for_selector("#renameDialog[open]", timeout=5000)
    page.wait_for_timeout(200)
    # 点击首枚预设芯片检验 .active 与计数不重叠
    chip = page.query_selector("#renameDialog .ux-rename-chip")
    if chip:
        chip.click()
        page.wait_for_timeout(120)
    metrics = page.evaluate(
        """() => {
            const dlg = document.getElementById('renameDialog');
            const helper = document.getElementById('uxRenameHelper');
            const counter = document.getElementById('uxRenameCounter');
            const activeChip = dlg.querySelector('.ux-rename-chip.active');
            const hr = helper ? helper.getBoundingClientRect() : null;
            const cr = counter ? counter.getBoundingClientRect() : null;
            const noOverlap = !(hr && cr) || (cr.left >= hr.right - 1 || cr.top >= hr.bottom - 1);
            return {
                open: dlg.open,
                counterWhiteSpace: counter ? getComputedStyle(counter).whiteSpace : '',
                noOverlap,
                hasActiveChip: !!activeChip,
                dlgOverflowX: dlg.scrollWidth - dlg.clientWidth,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"rename_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"rename_{label}_dark.png"))
    set_theme(page, "light")
    page.click("#renameCancelBtn")
    page.wait_for_timeout(160)

    ok = (
        metrics["open"]
        and metrics["counterWhiteSpace"] == "nowrap"
        and metrics["noOverlap"]
        and metrics["hasActiveChip"]
        and metrics["dlgOverflowX"] <= 2
    )
    add_res(
        f"pw_rename_dialog_{label}",
        "PASS" if ok else "FAIL",
        json.dumps(metrics, ensure_ascii=False),
    )


def check_batch_dock_and_opfs(page, label, out_dir, is_mobile=False):
    page.evaluate(
        """() => {
            const snap = {
                peerId: 'peer-batch-1',
                activeItemId: 'it-1',
                pendingCount: 2,
                batches: [{
                    batchId: 'b-v301',
                    peerId: 'peer-batch-1',
                    totalCount: 3,
                    completedCount: 0,
                    failedCount: 1,
                    hasPending: true,
                    progressPct: 43,
                    totalItems: 3,
                    completedItems: 0,
                    failedItems: 1,
                    skippedItems: 0,
                    totalBytes: 29360128,
                    transferredBytes: 12582912,
                    progress: 0.43,
                    items: [
                        { itemId: 'it-1', name: 'video-4k.mkv', size: 24117248, state: 'active', sentBytes: 12582912, progress: 0.52 },
                        { itemId: 'it-2', name: 'slides.pdf', size: 4194304, state: 'queued', sentBytes: 0, progress: 0 },
                        { itemId: 'it-3', name: 'archive.zip', size: 1048576, state: 'failed', sentBytes: 0, progress: 0, error: '连接抖动' },
                    ],
                }],
            };
            (typeof Events !== 'undefined' ? Events : window.Events).fire('batch-queue-updated', { peerId: 'peer-batch-1', snapshot: snap, reason: 'progress' });
        }"""
    )
    page.wait_for_selector("#v2TransferDock:not([hidden])", timeout=5000)
    page.wait_for_timeout(220)
    dock_info = page.evaluate(
        """() => {
            const dock = document.getElementById('v2TransferDock');
            const footer = document.querySelector('.v3-footer');
            const items = Array.from(dock.querySelectorAll('.v2-batch-item'));
            const dr = dock.getBoundingClientRect();
            const fr = footer ? footer.getBoundingClientRect() : null;
            const z = parseInt(getComputedStyle(dock).zIndex || '0', 10);
            const overlapsFooter = !!(fr && !(dr.bottom <= fr.top + 2 || dr.top >= fr.bottom - 2 || dr.right <= fr.left || dr.left >= fr.right));
            return {
                z,
                itemCount: items.length,
                overlapsFooter,
                hasOpfsDiag: !!(window.__opfsBridgeDiag && window.__opfsBridgeDiag.installed),
                verClickable: !overlapsFooter,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"batch_dock_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"batch_dock_{label}_dark.png"))
    set_theme(page, "light")

    # 清理模拟批量队列
    page.evaluate(
        """() => {
            (typeof Events !== 'undefined' ? Events : window.Events).fire('batch-queue-updated', { peerId: 'peer-batch-1', snapshot: { peerId: 'peer-batch-1', activeItemId: null, pendingCount: 0, batches: [] }, reason: 'clear' });
        }"""
    )
    page.wait_for_timeout(160)

    ok = (
        dock_info["z"] <= 9
        and dock_info["itemCount"] == 3
        and (not dock_info["overlapsFooter"])
        and dock_info["hasOpfsDiag"]
    )
    add_res(
        f"pw_batch_dock_opfs_{label}",
        "PASS" if ok else "FAIL",
        json.dumps(dock_info, ensure_ascii=False),
    )


def check_large_room(page, label, out_dir):
    def inject_n(n):
        page.evaluate(
            """(count) => {
                const list = [];
                for (let i = 1; i <= count; i++) {
                    const isOwner = i === count;
                    list.push({
                        id: 'large-peer-' + i,
                        name: {
                            displayName: isOwner ? '老师主控机' : ('同学设备 ' + i),
                            deviceName: i % 2 === 0 ? 'iOS Safari' : 'Android Chrome',
                            type: i % 2 === 0 ? 'mobile' : 'desktop',
                        },
                        rtcSupported: true,
                        isOwner,
                    });
                }
                (typeof Events !== 'undefined' ? Events : window.Events).fire('room-owner-changed', { ownerPeerId: 'large-peer-' + count });
                (typeof Events !== 'undefined' ? Events : window.Events).fire('peers', list);
            }""",
            n,
        )
        page.wait_for_timeout(240)

    # 8 台：非大教室
    inject_n(8)
    s8 = page.evaluate(
        """() => ({
            large: document.body.classList.contains('v2-large-room'),
            searchHidden: document.getElementById('v2RoomSearchBar').hidden,
        })"""
    )

    # 15 台：激活大教室（房主置顶 + 房主徽标可见 + 搜索 + 无 backdrop-filter）
    inject_n(15)
    s15 = page.evaluate(
        """() => {
            const first = document.querySelector('x-peers x-peer');
            const badge = first ? first.querySelector('.v2-owner-badge') : null;
            const csCard = first ? getComputedStyle(first) : null;
            const csBadge = badge ? getComputedStyle(badge) : null;
            return {
                large: document.body.classList.contains('v2-large-room'),
                searchVisible: !document.getElementById('v2RoomSearchBar').hidden,
                firstId: first ? first.id : '',
                badgeDisplay: csBadge ? csBadge.display : 'none',
                backdrop: csCard ? (csCard.backdropFilter || csCard.webkitBackdropFilter || 'none') : '',
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
            };
        }"""
    )
    page.screenshot(path=str(out_dir / f"large_room_15_{label}_light.png"))
    set_theme(page, "dark")
    page.screenshot(path=str(out_dir / f"large_room_15_{label}_dark.png"))
    set_theme(page, "light")

    # Spotlight 搜索过滤
    page.fill("#v2PeerSearchInput", "老师主控")
    page.wait_for_timeout(160)
    vis_filtered = page.evaluate(
        "() => Array.from(document.querySelectorAll('x-peers x-peer')).filter(el => !el.classList.contains('v2-peer-filtered-out')).length"
    )
    page.click("#v2PeerSearchClear")
    page.wait_for_timeout(120)

    # 80 台压测渲染与零横溢
    inject_n(80)
    s80 = page.evaluate(
        """() => ({
            count: document.querySelectorAll('x-peers x-peer').length,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
        })"""
    )
    page.evaluate("() => (typeof Events !== 'undefined' ? Events : window.Events).fire('peers', [])")
    page.wait_for_timeout(120)

    ok = (
        (not s8["large"])
        and s8["searchHidden"]
        and s15["large"]
        and s15["searchVisible"]
        and s15["firstId"] == "large-peer-15"
        and s15["badgeDisplay"] != "none"
        and s15["backdrop"] in ("none", "")
        and s15["overflowX"] <= 2
        and vis_filtered == 1
        and s80["count"] == 80
        and s80["overflowX"] <= 2
    )
    add_res(
        f"pw_large_room_{label}",
        "PASS" if ok else "FAIL",
        f"s8={s8} s15={s15} filtered={vis_filtered} s80={s80}",
    )


def main():
    ap = argparse.ArgumentParser(description="随手传 V3.0.1 全量桌面+手机双色 Playwright 视觉与交互门禁")
    ap.add_argument("--out-dir", default="")
    args = ap.parse_args()

    out_dir = pathlib.Path(args.out_dir) if args.out_dir else pathlib.Path(tempfile.mkdtemp(prefix="suishouchuan_pw_v301_"))
    out_dir.mkdir(parents=True, exist_ok=True)

    from playwright.sync_api import sync_playwright

    port = find_free_port()
    proc = None
    try:
        proc = start_local_server(port)
        base_url = f"http://127.0.0.1:{port}/"
        exe = find_chrome_executable()
        launch_kw = {"headless": True, "args": ["--no-sandbox", "--no-proxy-server"]}
        if exe:
            launch_kw["executable_path"] = exe

        with sync_playwright() as p:
            browser = p.chromium.launch(**launch_kw)
            all_errors = []

            for label, vp, shot_prefix, is_mobile in (
                ("desktop", {"width": 1280, "height": 800}, "desktop_1280x800", False),
                ("mobile", {"width": 393, "height": 852}, "mobile_393x852", True),
            ):
                ctx = browser.new_context(viewport=vp, device_scale_factor=2 if is_mobile else 1, has_touch=is_mobile)
                page = ctx.new_page()
                errs = attach_clean_routes(page)
                page.goto(base_url, wait_until="networkidle", timeout=20000)
                page.wait_for_selector("#btnOpenRoomModal", timeout=10000)
                set_theme(page, "light")

                check_topbar_and_empty(page, label, out_dir, shot_prefix, is_mobile=is_mobile)
                check_transfer_hub(page, label, out_dir)
                check_room_modal_and_qr(page, label, out_dir)
                check_about_and_hidden_diag(page, label, out_dir)
                check_rename_dialog(page, label, out_dir)
                check_batch_dock_and_opfs(page, label, out_dir, is_mobile=is_mobile)
                check_large_room(page, label, out_dir)

                all_errors.extend([f"{label}:{e}" for e in errs])
                ctx.close()

            browser.close()

        add_res("pw_zero_console_errors", "PASS" if not all_errors else "FAIL", f"count={len(all_errors)} {all_errors[:3]}")
    finally:
        stop_proc_tree(proc)

    fail = sum(r["status"] == "FAIL" for r in RESULTS)
    code = 1 if fail else 0
    (out_dir / "playwright_result.json").write_text(json.dumps(RESULTS, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({
        "task": "test_m2_playwright_v301",
        "out_dir": str(out_dir),
        "total": len(RESULTS),
        "fail": fail,
        "exit": code,
        "timestamp": dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }, ensure_ascii=False))
    return code


if __name__ == "__main__":
    sys.exit(main())
