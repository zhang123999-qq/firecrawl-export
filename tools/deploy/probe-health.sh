#!/usr/bin/env bash
set -euo pipefail

# P0-2 健康与告警探针：每 5 分钟由 cron 调用
# 启用外部告警通知（一行开启）：
#   ALERT_WEBHOOK_URL="https://your-webhook.example/hook" bash /opt/firecrawl/tools/deploy/probe-health.sh
# 所需环境变量：ALERT_WEBHOOK_URL（可选；未设置时仅打印告警提示并退出非 0）

FAILS=()

if ! curl -fsS --max-time 3 http://127.0.0.1:3011/healthz >/dev/null 2>&1; then
  FAILS+=("keygw_healthz_down")
fi

if ! curl -fsS --max-time 3 http://127.0.0.1:3010/api/po/health >/dev/null 2>&1; then
  FAILS+=("purchase_api_health_down")
fi

for svc in keygw purchase-api nginx; do
  if ! systemctl is-active --quiet "$svc" 2>/dev/null; then
    FAILS+=("systemd_${svc}_inactive")
  fi
done

if [[ ${#FAILS[@]} -eq 0 ]]; then
  echo "[OK] $(date -u +%Y-%m-%dT%H:%M:%SZ) keygw + purchase-api + nginx healthy"
  exit 0
fi

MSG="ALERT firecrawl-sg unhealthy: ${FAILS[*]} at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "$MSG" >&2
logger -t firecrawl-probe "$MSG" 2>/dev/null || true

if [[ -n "${ALERT_WEBHOOK_URL:-}" ]]; then
  curl -fsS --max-time 5 -X POST -H 'Content-Type: application/json' \
    -d "{\"text\":\"${MSG}\"}" "${ALERT_WEBHOOK_URL}" >/dev/null || echo "[WARN] alert webhook delivery failed" >&2
else
  echo "[ALERT_UNCONFIGURED] 未接入外部告警通道；开启方式：设置环境变量 ALERT_WEBHOOK_URL" >&2
fi

exit 1
