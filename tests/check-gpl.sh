#!/usr/bin/env bash
# 随手传 GPL-3.0 合规自动审计（只读）
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAIL=0

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAIL=1; }

# 1. 许可证文件
if [ -f "$ROOT/LICENSE" ] && grep -q "GNU GENERAL PUBLIC LICENSE" "$ROOT/LICENSE"; then
    pass "LICENSE 存在且为 GPL 全文"
else
    fail "LICENSE 缺失或不是 GPL 全文"
fi

# 2. 修改过的源文件必须有修改说明
FILES=(
    "server/index.js" "server/config.js" "server/auth.js" "server/room-manager.js"
    "server/rate-limiter.js" "server/turn-auth.js" "server/metrics.js"
    "client/index.html" "client/styles.css" "client/scripts/network.js"
    "client/scripts/rtc-stats.js" "client/scripts/room.js" "client/scripts/ui.js"
    "client/scripts/qr-scanner.js" "client/service-worker.js" "deploy/probe-suishouchuan.sh"
)
for f in "${FILES[@]}"; do
    if [ -f "$ROOT/$f" ] && grep -q "网工2402第五组" "$ROOT/$f"; then
        pass "$f 含修改说明"
    else
        fail "$f 缺少修改说明"
    fi
done

# 3. 关于页声明
if grep -q "GPL-3.0" "$ROOT/client/index.html" && grep -q "Snapdrop" "$ROOT/client/index.html"; then
    pass "关于页含来源与许可证声明"
else
    fail "关于页缺少来源或许可证声明"
fi

# 4. 第三方二维码库许可
if grep -q "MIT license" "$ROOT/client/scripts/qrcode.min.js" && grep -q "Copyright" "$ROOT/client/scripts/qrcode.min.js"; then
    pass "qrcode.min.js 为 MIT 且保留版权头"
else
    fail "qrcode.min.js 许可头缺失"
fi

# 4b. 第三方扫码解码库许可（Apache-2.0，与 GPL-3.0 兼容）
if grep -q "Apache License, Version 2.0" "$ROOT/client/scripts/jsQR.min.js" && [ -f "$ROOT/client/scripts/LICENSE-jsQR.txt" ]; then
    pass "jsQR.min.js 为 Apache-2.0 且附许可证原文"
else
    fail "jsQR.min.js 许可头或 LICENSE-jsQR.txt 缺失"
fi

# 5. 基线仓库证据
echo "--- git 证据 ---"
echo "ROOT=$ROOT"
if (cd "$ROOT" && git rev-parse --is-inside-work-tree > /dev/null 2>&1); then
    (cd "$ROOT" && git remote -v 2>&1 | head -2)
    (cd "$ROOT" && git log -n 3 --oneline 2>&1)
    (cd "$ROOT" && git describe --tags 2>&1 || true)
else
    echo "未找到 git 工作区"
    FAIL=1
fi

echo "---"
if [ "$FAIL" -eq 0 ]; then
    echo "GPL_AUDIT_PASS"
    exit 0
else
    echo "GPL_AUDIT_FAIL"
    exit 1
fi
