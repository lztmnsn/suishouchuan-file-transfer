#!/usr/bin/env bash
# 随手传回滚脚本：切回上一版本并探活
set -euo pipefail
ROOT=/opt/suishouchuan
PREV="$(cat "$ROOT/.prev_release" 2>/dev/null || true)"

if [ -z "$PREV" ] || [ ! -d "$PREV" ]; then
    echo "没有可回滚的上一版本"
    exit 1
fi

CURRENT="$(readlink -f "$ROOT/current" || true)"
ln -sfn "$PREV" "$ROOT/current"
systemctl restart suishouchuan

for i in $(seq 1 10); do
    sleep 1
    if curl -fsS --max-time 2 http://127.0.0.1:3000/health > /dev/null 2>&1; then
        echo "$PREV" > "$ROOT/.prev_release"
        echo "回滚成功: $PREV"
        exit 0
    fi
done

echo "回滚后探活失败，尝试恢复到 $CURRENT"
if [ -n "$CURRENT" ]; then
    ln -sfn "$CURRENT" "$ROOT/current"
    systemctl restart suishouchuan
fi
exit 1
