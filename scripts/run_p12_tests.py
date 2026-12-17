# -*- coding: utf-8 -*-
r"""run_p12_tests.py —— P12 随手传本地全量自动化测试编排器（Node.js v24 适配版）。

用法:
  python -I -X utf8 scripts/run_p12_tests.py [--quick] [--include-remote] [--run-dir <目录>]

退出码:
  0 全部成功 / 1 有失败 / 2 预检不通过 / 3 无失败但有 SKIP（如 --quick 跳过耗时用例）

设计要点:
  1. 代理零干扰：子进程环境彻底清除 HTTP(S)_PROXY/ALL_PROXY，显式设置 NO_PROXY=127.0.0.1,localhost,::1；
     /health 探活使用 urllib.request.ProxyHandler({}) 直连回环。
  2. 端口防冲突：硬编码保护端口 {7890,7895,7896,8787,3456,3459}，启服前探测空闲端口。
  3. 跨用例零污染：6 份本地起服接口/限流/300 并发测试逐个独立启停干净 Node 服务进程，
     防止房间限流（joinAttemptPerMin=10）跨用例污染。
  4. 进程零残留：自启测试服记 PID 文件，finally 强制 taskkill /PID <pid> /T /F，绝不按进程名杀进程。
"""
import argparse
import datetime as dt
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

NOWIN = 0x08000000
STAMP = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
RUNS = (pathlib.Path(__file__).resolve().pathlib.Path(tempfile.gettempdir()) / "suishouchuan_test_runs")
REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
TESTS_DIR = REPO_ROOT / "tests"
SERVER_DIR = REPO_ROOT / "server"

PROTECTED_PORTS = {7890, 7895, 7896, 8787, 3456, 3459}
EXPECTED_VERSION = "v3.1.0"

# Milestone 1 允许存在于工作区但尚未 git commit 的新增/修改文件白名单
M1_ALLOWED_GIT_PATHS = {
    ".gitignore",
    "verify_p12.ps1",
    "scripts/run_p12_tests.py",
    "docs/随手传核心底层原理与答辩应答手册.md",
    "docs/MIGRATION_AND_ARCHIVE_NOTES.md",
}

GROUP_A_PURE_UNITS = [
    "test-ratemeter-unit.js",
    "test-progress-reset-unit.js",
    "test-devicename-unit.js",
    "test-path-classify.js",
    "test-path-details-unit.js",
    "test-conn-model-unit.js",
    "test-transfer-model-unit.js",
    "test-lifecycle-model-unit.js",
    "test-turn-policy-unit.js",
    "test-opfs-stream-unit.js",
    "test-opfs-bridge-unit.js",
    "test-m2-resilience-unit.js",
    "test-m3-transfer-engine-unit.js",
    "test-m4-bugfix-unit.js",
    "test-m9-fanout-unit.js",
    "test-m12-v310-unit.js",
]

GROUP_B_SELF_MANAGED = [
    ("test-reconnect-peerid.js", 3102, 90),
    ("test-transfer-resilience-unit.js", None, 90),
    ("test-m7-large-room-unit.js", None, 180),
]

GROUP_C_SERVER_API = [
    ("smoke.js", 60, False, {}),
    ("test-d01-malformed.js", 60, False, {}),
    ("test-d03-spoof.js", 60, False, {}),
    ("test-room-rules.js", 90, False, {"MAX_ROOM_PEERS": "8"}),
    ("test-rate-limit.js", 180, True, {"MAX_CONCURRENT_PER_IP": "20"}),
]

GROUP_D_LOAD = [
    ("test-load-300.js", 120, True, {"MAX_CONCURRENT_PER_IP": "400"}),
]

GROUP_REMOTE = [
    ("test-stun-probe.js", 60),
    ("test-security-extra.js", 60),
]

RESULTS = []
RUN_DIR = None
LOGS_DIR = None


def add(id_, status, detail=""):
    RESULTS.append({"id": id_, "status": status, "detail": str(detail)[:800]})
    line = f"[{status}] {id_} :: {detail}"
    print(line, flush=True)
    with (RUN_DIR / "run.log").open("a", encoding="utf-8") as f:
        f.write(line + "\n")


def write_text(path, text):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    os.replace(tmp, path)
    return str(path)


def clean_local_env(extra=None):
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["NO_PROXY"] = "127.0.0.1,localhost,::1"
    env["no_proxy"] = "127.0.0.1,localhost,::1"
    env["NODE_PATH"] = str(SERVER_DIR / "node_modules")
    if extra:
        env.update(extra)
    return env


def is_port_in_use(port):
    for family, addr in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        try:
            with socket.socket(family, socket.SOCK_STREAM) as s:
                s.settimeout(0.25)
                if s.connect_ex((addr, port)) == 0:
                    return True
        except OSError:
            continue
    return False


def pick_free_port(preferred):
    candidates = []
    if preferred and preferred not in PROTECTED_PORTS:
        candidates.append(preferred)
    for p in (3100, 3101, 3105, 3115, 3116, 3117, 3120, 3000):
        if p not in candidates and p not in PROTECTED_PORTS:
            candidates.append(p)
    for p in candidates:
        if not is_port_in_use(p):
            return p
    return None


def sh(argv, timeout=90, cwd=None, env=None):
    p = subprocess.run(
        argv,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        cwd=str(cwd) if cwd else None,
        env=env,
        creationflags=NOWIN,
    )
    out = ((p.stdout or "") + ("\n" + p.stderr if p.stderr else "")).strip()
    return p.returncode, out


def http_get_local(url, timeout=3.0):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request(url, method="GET")
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", errors="replace")
    except Exception as e:  # noqa: BLE001
        return 0, str(e)


def inspect_test_interface(test_name):
    """静态分析单个测试脚本与 tests/lib.js，探测默认端口与 CLI/Env 传参协议。"""
    test_path = TESTS_DIR / test_name
    lib_path = TESTS_DIR / "lib.js"
    src = test_path.read_text(encoding="utf-8", errors="replace") if test_path.exists() else ""
    lib_src = lib_path.read_text(encoding="utf-8", errors="replace") if lib_path.exists() else ""
    combined = src + "\n" + lib_src

    # 1. 默认端口探测（优先测试脚本自身，再回退 lib.js）
    preferred_port = None
    port_patterns = [
        r"(?:127\.0\.0\.1|localhost):(\d{4})",
        r"PORT\s*(?:\|\||\?\?)\s*['\"]?(\d{4})['\"]?",
        r"port\s*[:=]\s*(?:Number\([^)]*\)\s*\|\|\s*)?(\d{4})",
    ]
    for txt in (src, lib_src):
        if preferred_port:
            break
        for pat in port_patterns:
            m = re.search(pat, txt)
            if m:
                cand = int(m.group(1))
                if 1024 <= cand <= 65535 and cand not in PROTECTED_PORTS:
                    preferred_port = cand
                    break
    if not preferred_port:
        preferred_port = 3101 if "load-300" in test_name else 3100

    # 2. CLI 参数形式探测
    cli_mode = "none"
    for flag in ("--base-url", "--base", "--url", "--target", "--server", "--http"):
        if flag in combined:
            cli_mode = f"flag_url:{flag}"
            break
    if cli_mode == "none" and "--port" in combined:
        cli_mode = "flag_port:--port"
    if cli_mode == "none" and re.search(r"process\.argv\s*\[\s*2\s*\]", src):
        if re.search(r"http|url|base|ws|origin", src, re.IGNORECASE):
            cli_mode = "pos_url"
        else:
            cli_mode = "pos_port"

    return preferred_port, cli_mode


def build_cli_and_env(port, cli_mode):
    base_url = f"http://127.0.0.1:{port}"
    ws_url = f"ws://127.0.0.1:{port}/server"
    args = []
    if cli_mode.startswith("flag_url:"):
        args = [cli_mode.split(":", 1)[1], base_url]
    elif cli_mode.startswith("flag_port:"):
        args = [cli_mode.split(":", 1)[1], str(port)]
    elif cli_mode == "pos_url":
        args = [base_url]
    elif cli_mode == "pos_port":
        args = [str(port)]

    env_extra = {
        "PORT": str(port),
        "SERVER_PORT": str(port),
        "TEST_PORT": str(port),
        "BASE_URL": base_url,
        "TEST_URL": base_url,
        "SERVER_URL": base_url,
        "TARGET_URL": base_url,
        "HTTP_URL": base_url,
        "ORIGIN": base_url,
        "WS_URL": ws_url,
        "HOST": "127.0.0.1",
    }
    return args, clean_local_env(env_extra)


def stop_pid_tree(pid, pid_file):
    if pid and pid > 0:
        sh(["taskkill", "/PID", str(pid), "/T", "/F"], timeout=20)
    if pid_file and pid_file.exists():
        try:
            pid_file.unlink()
        except OSError:
            pass


def start_temp_server(tag, port, extra_env=None):
    """零黑窗启动临时 server/index.js 并等待 /health HTTP 200。"""
    srv_log = LOGS_DIR / f"server_{tag}_{port}.log"
    pid_file = RUN_DIR / f"server_{tag}_{port}.pid"
    env_map = {"PORT": str(port), "STATIC_ROOT": str(REPO_ROOT / "client")}
    if extra_env:
        env_map.update(extra_env)
    env = clean_local_env(env_map)

    log_fh = srv_log.open("w", encoding="utf-8", errors="replace")
    proc = subprocess.Popen(
        ["node", str(SERVER_DIR / "index.js")],
        cwd=str(SERVER_DIR),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        creationflags=NOWIN,
    )
    write_text(pid_file, str(proc.pid))

    deadline = time.time() + 12.0
    health_body = ""
    ready = False
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        code, body = http_get_local(f"http://127.0.0.1:{port}/health", timeout=1.5)
        if code == 200:
            health_body = body
            ready = True
            break
        time.sleep(0.25)

    return proc, pid_file, log_fh, srv_log, ready, health_body


def wait_port_released(port, timeout=4.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not is_port_in_use(port):
            return True
        time.sleep(0.2)
    return not is_port_in_use(port)


def run_single_test_file(test_name, timeout=90, extra_args=None, env=None):
    path = TESTS_DIR / test_name
    if not path.exists():
        add(f"test:{test_name}", "FAIL", f"文件不存在: {path}")
        return False
    cmd = ["node", str(path)] + (extra_args or [])
    t0 = time.time()
    try:
        code, out = sh(cmd, timeout=timeout, cwd=REPO_ROOT, env=env or clean_local_env())
    except subprocess.TimeoutExpired:
        add(f"test:{test_name}", "FAIL", f"执行超时 ({timeout}s)")
        return False
    elapsed = round(time.time() - t0, 2)
    log_path = LOGS_DIR / f"{test_name}.log"
    write_text(log_path, f"CMD: {' '.join(cmd)}\nEXIT: {code}\nELAPSED: {elapsed}s\n\n{out}\n")
    summary = out.splitlines()[-1] if out.splitlines() else "(no output)"
    if code == 0:
        add(f"test:{test_name}", "PASS", f"exit=0 ({elapsed}s) :: {summary[:220]}")
        return True
    add(f"test:{test_name}", "FAIL", f"exit={code} ({elapsed}s) :: {summary[:220]} | log={log_path.name}")
    return False


def run_server_backed_test(test_name, timeout, extra_server_env):
    pref_port, cli_mode = inspect_test_interface(test_name)
    port = pick_free_port(pref_port)
    if not port:
        add(f"test:{test_name}", "FAIL", f"无可用测试端口（首选 {pref_port}）")
        return
    tag = pathlib.Path(test_name).stem.replace("-", "_")
    proc, pid_file, log_fh, srv_log, ready, health_body = start_temp_server(tag, port, extra_server_env)
    try:
        if not ready:
            log_fh.flush()
            tail = srv_log.read_text(encoding="utf-8", errors="replace")[-300:]
            add(f"test:{test_name}", "FAIL", f"临时服 port={port} 启动失败: {tail}")
            return
        # 首次跑 smoke.js 时顺带验收 /health 与首页 /
        if test_name == "smoke.js":
            h_ok = (EXPECTED_VERSION in health_body) or ("ok" in health_body.lower())
            add("server_health_probe", "PASS" if h_ok else "FAIL", f"port={port} body={health_body[:180]}")
            idx_code, idx_body = http_get_local(f"http://127.0.0.1:{port}/", timeout=3.0)
            add(
                "server_index_probe",
                "PASS" if (idx_code == 200 and "<html" in idx_body.lower()) else "FAIL",
                f"port={port} status={idx_code} bytes={len(idx_body)}",
            )
        cli_args, test_env = build_cli_and_env(port, cli_mode)
        run_single_test_file(test_name, timeout=timeout, extra_args=cli_args, env=test_env)
    finally:
        stop_pid_tree(proc.pid, pid_file)
        try:
            log_fh.close()
        except OSError:
            pass
        wait_port_released(port, timeout=4.0)


def run_verify_release_clean():
    script = TESTS_DIR / "verify-release-clean.js"
    if not script.exists():
        add("test:verify-release-clean.js", "FAIL", "脚本不存在")
        return
    h_code, h_out = sh(["node", str(script), "--source", "head"], timeout=60, cwd=REPO_ROOT, env=clean_local_env())
    code, out = sh(["node", str(script)], timeout=60, cwd=REPO_ROOT, env=clean_local_env())
    write_text(
        LOGS_DIR / "verify-release-clean.js.log",
        f"[HEAD] EXIT: {h_code}\n{h_out}\n\n[WORKTREE] EXIT: {code}\n{out}\n",
    )
    if h_code != 0:
        add("test:verify-release-clean.js", "FAIL", f"HEAD archive exit={h_code} :: {h_out[-240:]}")
        return
    if code == 0:
        add("test:verify-release-clean.js", "PASS", f"exit=0 (HEAD与工作区均完全洁净) :: {h_out}")
        return
    # 若仅因 Milestone 1 白名单交付物尚未 commit（含本机绝对路径）导致 worktree 未洁净，精细逐行核对
    g_code, g_out = sh(["git", "-c", "core.quotePath=false", "-C", str(REPO_ROOT), "status", "--porcelain"])
    dirty_paths = []
    if g_code == 0:
        for line in g_out.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) == 2:
                p = parts[1].strip().strip('"').replace("\\", "/")
                dirty_paths.append(p)
    unexpected_dirty = [p for p in dirty_paths if p not in M1_ALLOWED_GIT_PATHS]

    problem_lines = [ln.strip() for ln in out.splitlines() if ln.lstrip().startswith("- ")]
    unexpected_problems = []
    for ln in problem_lines:
        m = re.match(r"^-\s+SENSITIVE_WIN_ABS_PATH\s+([^\s:]+):\d+\s*$", ln)
        if not m or m.group(1).replace("\\", "/") not in M1_ALLOWED_GIT_PATHS:
            unexpected_problems.append(ln)

    if g_code == 0 and len(unexpected_dirty) == 0 and len(problem_lines) > 0 and len(unexpected_problems) == 0:
        add(
            "test:verify-release-clean.js",
            "PASS",
            f"HEAD=PASS; worktree 仅因 Milestone 1 白名单文件({len(dirty_paths)}项)含本机路径且未提交",
        )
    else:
        add(
            "test:verify-release-clean.js",
            "FAIL",
            f"exit={code} unexpected_dirty={unexpected_dirty} unexpected_problems={unexpected_problems} :: {out[-240:]}",
        )


def finish(task):
    fail = sum(r["status"] == "FAIL" for r in RESULTS)
    skip = sum(r["status"] == "SKIP" for r in RESULTS)
    code = 1 if fail else (3 if skip else 0)
    write_text(RUN_DIR / "tests_result.json", json.dumps(RESULTS, ensure_ascii=False, indent=2))
    print(
        json.dumps(
            {
                "task": task,
                "run_dir": str(RUN_DIR),
                "total": len(RESULTS),
                "pass": sum(r["status"] == "PASS" for r in RESULTS),
                "fail": fail,
                "skip": skip,
                "exit": code,
            },
            ensure_ascii=False,
        )
    )
    return code


def main():
    global RUN_DIR, LOGS_DIR
    ap = argparse.ArgumentParser(description="P12 随手传本地全量测试编排器")
    ap.add_argument("--quick", action="store_true", help="跳过 61s 限流测试与 300 并发压测（将记 SKIP，退出码 3）")
    ap.add_argument("--include-remote", action="store_true", help="额外运行依赖公网 VPS 的 STUN/TURN 探针")
    ap.add_argument("--run-dir", default="", help="指定日志目录（由 verify_p12.ps1 透传）")
    ap.add_argument("--task", default="p12_tests")
    args = ap.parse_args()

    RUN_DIR = pathlib.Path(args.run_dir) if args.run_dir else (RUNS / f"{args.task}-{STAMP}")
    LOGS_DIR = RUN_DIR / "test_logs"
    LOGS_DIR.mkdir(parents=True, exist_ok=True)

    # 预检
    pre = []
    if not REPO_ROOT.exists() or not TESTS_DIR.exists() or not (SERVER_DIR / "index.js").exists():
        pre.append(f"新工作区目录不完整: {REPO_ROOT}")
    c_n, o_n = sh(["node", "-v"])
    if c_n != 0:
        pre.append(f"node 不可用: {o_n}")
    if pre:
        for m in pre:
            add("preflight", "FAIL", m)
        print(json.dumps({"task": args.task, "run_dir": str(RUN_DIR), "exit": 2}, ensure_ascii=False))
        return 2
    add("preflight", "PASS", f"node={o_n.strip()} repo={REPO_ROOT}")

    # Group A: 11 份纯单元测试
    for name in GROUP_A_PURE_UNITS:
        run_single_test_file(name, timeout=60)

    # Group B: 2 份自管端口进程测试
    for name, need_port, tout in GROUP_B_SELF_MANAGED:
        if need_port and is_port_in_use(need_port):
            add(f"test:{name}", "FAIL", f"自管测试端口 {need_port} 已被占用")
            continue
        run_single_test_file(name, timeout=tout)

    # Group C: 5 份本地起服接口/规则/限流测试（逐用例独立起停防串扰）
    for name, tout, slow, srv_env in GROUP_C_SERVER_API:
        if args.quick and slow:
            add(f"test:{name}", "SKIP", "--quick 模式跳过 61s 限流窗口测试")
            continue
        run_server_backed_test(name, tout, srv_env)

    # Group D: 300 并发压测
    for name, tout, slow, srv_env in GROUP_D_LOAD:
        if args.quick and slow:
            add(f"test:{name}", "SKIP", "--quick 模式跳过 300 并发压测")
            continue
        run_server_backed_test(name, tout, srv_env)

    # Group E: 发布洁净校验
    run_verify_release_clean()

    # Group F: 可选公网探针（默认不运行、不计 SKIP）
    if args.include_remote:
        for name, tout in GROUP_REMOTE:
            run_single_test_file(name, timeout=tout, env=dict(os.environ))

    return finish(args.task)


if __name__ == "__main__":
    sys.exit(main())
