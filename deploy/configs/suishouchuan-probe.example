#!/usr/bin/env bash
# 随手传（Suishouchuan）连续运行巡检脚本
# 网工2402第五组 2026-11-30 新增
# 每分钟健康检查，每 10 分钟 1 MB 完整传输校验，每小时证书剩余天数检查
set -u
DOMAIN="${DOMAIN:-177-201-224-153.sslip.io}"
BASE="https://${DOMAIN}"
LOG_DIR="/var/log/suishouchuan"
LOG_FILE="${LOG_DIR}/uptime-7d.csv"
CERT_LOG="${LOG_DIR}/cert-check.log"
mkdir -p "$LOG_DIR"

if [ ! -f "$LOG_FILE" ]; then
    echo "timestamp,http_code,latency_ms,uptime_sec,online_peers,rss_mb,coturn_active,transfer_ok" > "$LOG_FILE"
fi

TS=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
START_MS=$(date +%s%3N)
BODY=$(curl -sS -m 5 -w "\n%{http_code}" "${BASE}/health" 2>/dev/null || printf '\n000')
END_MS=$(date +%s%3N)
LATENCY=$((END_MS - START_MS))
HTTP_CODE=$(printf '%s' "$BODY" | tail -n1)
JSON=$(printf '%s' "$BODY" | sed '$d')
UPTIME=$(printf '%s' "$JSON" | sed -n 's/.*"uptimeSec":\([0-9]*\).*/\1/p')
PEERS=$(printf '%s' "$JSON" | sed -n 's/.*"onlinePeers":\([0-9]*\).*/\1/p')
RSS=$(printf '%s' "$JSON" | sed -n 's/.*"memoryRssMB":\([0-9.]*\).*/\1/p')
COTURN=$(systemctl is-active coturn 2>/dev/null || echo "inactive")

TRANSFER_OK=""
MINUTE=$(date -u +%M)
# FORCE_TRANSFER=1 可强制立即执行 1 MB 完整传输校验（不受整 10 分钟限制）
if [ "${FORCE_TRANSFER:-0}" = "1" ] || [ $((10#$MINUTE % 10)) -eq 0 ]; then
    TMP=$(mktemp /tmp/suishouchuan-probe.XXXXXX)
    if curl -fsS -m 20 -o "$TMP" "${BASE}/probe/1mb.bin" 2>/dev/null; then
        SIZE=$(stat -c %s "$TMP" 2>/dev/null || echo 0)
        EXPECTED_SHA=$(cut -d' ' -f1 /var/lib/suishouchuan/probe/1mb.bin.sha256 2>/dev/null)
        ACTUAL_SHA=$(sha256sum "$TMP" 2>/dev/null | cut -d' ' -f1)
        if [ "$SIZE" -eq 1048576 ] && [ -n "$EXPECTED_SHA" ] && [ "$ACTUAL_SHA" = "$EXPECTED_SHA" ]; then
            TRANSFER_OK=1
        else
            TRANSFER_OK=0
        fi
    else
        TRANSFER_OK=0
    fi
    rm -f "$TMP"
fi

echo "${TS},${HTTP_CODE},${LATENCY},${UPTIME:-0},${PEERS:-0},${RSS:-0},${COTURN},${TRANSFER_OK}" >> "$LOG_FILE"

# 每小时检查一次证书剩余有效期，少于 14 天告警（NF-13）
HOUR=$(date -u +%M)
if [ $((10#$HOUR)) -eq 0 ]; then
    END_DATE=$(echo | openssl s_client -connect "${DOMAIN}:443" -servername "${DOMAIN}" 2>/dev/null \
        | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
    if [ -n "$END_DATE" ]; then
        END_TS=$(date -d "$END_DATE" +%s 2>/dev/null || echo 0)
        NOW_TS=$(date +%s)
        DAYS_LEFT=$(( (END_TS - NOW_TS) / 86400 ))
        echo "${TS} cert_days_left=${DAYS_LEFT}" >> "$CERT_LOG"
        if [ "$DAYS_LEFT" -lt 14 ]; then
            echo "${TS} WARNING cert_days_left=${DAYS_LEFT}" >> "$CERT_LOG"
        fi
    fi
fi
