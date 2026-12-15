#!/usr/bin/env bash
# 随手传原子发布脚本：切换软链 -> 重启服务 -> 10 秒探活 -> 失败自动回滚
set -euo pipefail
VERSION="${1:?用法: deploy.sh <版本号>}"
ROOT=/opt/suishouchuan
NEW="$ROOT/releases/$VERSION"

if [ ! -d "$NEW" ]; then
    echo "发布目录不存在: $NEW"
    exit 1
fi

PREV="$(readlink -f "$ROOT/current" || true)"
NEW_REAL="$(readlink -f "$NEW" || echo "$NEW")"
# 仅跨版本升级时刷新回滚点，防止同版本热覆写把回滚指针冲成自身
if [ -n "$PREV" ] && [ "$PREV" != "$NEW_REAL" ]; then
    echo "$PREV" > "$ROOT/.prev_release"
fi
ln -sfn "$NEW" "$ROOT/current"

systemctl restart suishouchuan

for i in $(seq 1 10); do
    sleep 1
    if curl -fsS --max-time 2 http://127.0.0.1:3000/health > /dev/null 2>&1; then
        echo "发布成功: $VERSION"
        curl -sS http://127.0.0.1:3000/health
        exit 0
    fi
done

echo "探活失败，自动回滚到 $PREV"
if [ -n "$PREV" ]; then
    ln -sfn "$PREV" "$ROOT/current"
    systemctl restart suishouchuan
fi
exit 1
