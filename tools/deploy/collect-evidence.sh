#!/usr/bin/env bash
set -euo pipefail

# SG Linux 目标机 / 等效 Linux 演练环境实测取证脚本（安全加固版）
# 安全特性：
#   1. --dry-run 只打印计划命令，不执行任何写入/重载/停机
#   2. 涉及 systemctl stop 等中断性操作必须显式传 --i-know-this-is-disruptive（否则阻断执行）
#   3. FORMAL_KEY 从 chmod 600 env 文件或 read -rsp 读入，并通过 0600 curl header 临时文件注入，绝不进入 argv / ps / history
#   4. keys.json 损坏热加载测试使用 cp -a 备份 + keys.json.badtest 原子替换 + trap EXIT INT TERM 强制还原并 SIGHUP
#   5. 使用 systemctl show -p MainPID --value keygw 获取 PID，禁用 pidof
#   6. 所有输出与证据文件经过 Bearer 脱敏过滤，头部记录主机/时间/版本/执行者/模式/脱敏声明
#
# 安全用法：
#   bash tools/deploy/collect-evidence.sh --dry-run
#   sudo bash tools/deploy/collect-evidence.sh --env-file /root/.keygw-evidence.env --i-know-this-is-disruptive

DRY_RUN=0
DISRUPTIVE_ACK=0
SKIP_DISRUPTIVE=0
ENV_FILE="${KEYGW_ENV_FILE:-/root/.keygw-evidence.env}"
BASE_URL="${BASE_URL:-https://firecrawl.006336.xyz}"
DEMO_KEY="${DEMO_KEY:-fc-demo-fe23ec3c07c83757}"
KEYS_FILE="${KEYS_FILE:-/etc/keygw/keys.json}"
STATE_FILE="${STATE_FILE:-/var/lib/keygw/state.json}"
ACCESS_LOG="${ACCESS_LOG:-/var/log/keygw/access.ndjson}"
LOGROTATE_CONF="${LOGROTATE_CONF:-/etc/logrotate.d/keygw}"
KEYGW_BIN="${KEYGW_BIN:-/usr/local/bin/keygw}"
KEYGW_LOCAL_URL="${KEYGW_LOCAL_URL:-http://127.0.0.1:3011}"
GW_MODE="${GW_MODE:-observe}"
OUT_DIR="${OUT_DIR:-/tmp/firecrawl-evidence-$(date +%Y%m%d%H%M)}"

usage() {
  cat <<'EOF'
用法:
  bash tools/deploy/collect-evidence.sh --dry-run
  sudo bash tools/deploy/collect-evidence.sh [--env-file /root/.keygw-evidence.env] --i-know-this-is-disruptive
  sudo bash tools/deploy/collect-evidence.sh [--env-file /root/.keygw-evidence.env] --skip-disruptive

选项:
  --dry-run                     仅打印将执行的检查与命令，不产生任何修改或请求
  --i-know-this-is-disruptive   明确确认允许执行会造成短时 503 窗口的步骤（systemctl stop keygw）
  --skip-disruptive             跳过中断性停机测试（注意：产出的 JSON 停机字段为 null）
  --env-file <path>             从仅属主可读(600/400)的 env 文件读取 FORMAL_KEY
  -h, --help                    显示帮助
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --i-know-this-is-disruptive)
      DISRUPTIVE_ACK=1
      shift
      ;;
    --skip-disruptive)
      SKIP_DISRUPTIVE=1
      shift
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "[ERROR] --env-file 缺少路径参数" >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[ERROR] 未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

redact_streams() {
  sed -E 's/(Bearer )[A-Za-z0-9._~+\/-]+/\1<REDACTED>/g'
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  cat <<EOF
[DRY-RUN] 模式已启用：不会写入 ${KEYS_FILE}、不会发送 SIGHUP、不会停止 systemd 服务。
[DRY-RUN] 计划执行清单：
  1. 校验秘密环境文件权限 (chmod 600/400): ${ENV_FILE} 或 read -rsp 交互输入 FORMAL_KEY（写入 0600 临时 header 文件供 curl -K 读取，绝不进入 argv）
  2. 执行门禁: bash tools/deploy/preflight.sh && nginx -t && nginx -T 检索 proxy_next_upstream off
  3. 验证 /api/po 正式 Key 返回 200；demo /v2/crawl 返回 403 DEMO_CRAWL_DISABLED；formal 并发 2 次返回 429 CRAWL_BUSY
  4. 验证 21 次 demo /v2/scrape 返回 429 RATE_1H；/v2/search 返回 501 CAPABILITY_DISABLED；batch 12 条返回 X-GW-Warning；crawl limit=1000 返回 X-GW-Limit: 50
  5. 验证直连 3011 无 X-Real-IP 返回 400；bad JSON 返回 400
  6. 使用 cp -a 备份 ${KEYS_FILE}，原子写入 ${KEYS_FILE}.badtest 后 mv -f 替换，使用 KEYGW_PID="\$(systemctl show -p MainPID --value keygw)" 发送 SIGHUP；trap EXIT/INT/TERM 强制还原并重载
  7. [中断性确认] 影响面：停止 keygw 期间，${BASE_URL}/v2/* 将在约 2-5 秒内返回 503 GATEWAY_DEGRADED（需 --i-know-this-is-disruptive）
  8. 探测 ${KEYGW_LOCAL_URL}/healthz、logrotate -f ${LOGROTATE_CONF}、产出脱敏 evidence.txt / evidence.log / evidence.json
EOF
  exit 0
fi

if [[ "$DISRUPTIVE_ACK" -ne 1 && "$SKIP_DISRUPTIVE" -ne 1 ]]; then
  echo "[BLOCKED] 本脚本包含停机取证步骤（systemctl stop keygw）。" >&2
  echo "影响面：/v2/ 将在约 2-5 秒窗口内返回 503 GATEWAY_DEGRADED（仅 /v2/* 受影响，/ping 与教程页正常）。" >&2
  echo "请先运行 --dry-run 核对命令，再显式传入 --i-know-this-is-disruptive（或 --skip-disruptive 跳过停机步骤）。" >&2
  exit 2
fi

if [[ -z "${FORMAL_KEY:-}" ]]; then
  if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
    ENV_PERM="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo unknown)"
    if [[ "$ENV_PERM" != "600" && "$ENV_PERM" != "400" ]]; then
      echo "[BLOCKED] ${ENV_FILE} 权限 (${ENV_PERM}) 过高，必须先执行 chmod 600 ${ENV_FILE}" >&2
      exit 1
    fi
    set -a
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    set +a
  elif [[ -t 0 ]]; then
    read -rsp "输入正式 API Key (不会回显): " FORMAL_KEY
    echo
  fi
fi

if [[ -z "${FORMAL_KEY:-}" ]]; then
  echo "[BLOCKED] 未提供 FORMAL_KEY。请使用 chmod 600 ${ENV_FILE} 或交互输入。" >&2
  exit 1
fi

umask 077
mkdir -p "$OUT_DIR"
LOG_FILE="${OUT_DIR}/evidence.log"
TXT_FILE="${OUT_DIR}/evidence.txt"
JSON_FILE="${OUT_DIR}/evidence.json"
TMP_DIR="$(mktemp -d "${OUT_DIR}/.secrets.XXXXXX")"
chmod 700 "$TMP_DIR"
FORMAL_CURL_CFG="${TMP_DIR}/formal.curl"
DEMO_CURL_CFG="${TMP_DIR}/demo.curl"
KEYS_BAK="${OUT_DIR}/keys.json.bak"
KEYS_TEST_ACTIVE=0
KEYGW_PID=""

cat > "$FORMAL_CURL_CFG" <<EOF
header = "Authorization: Bearer ${FORMAL_KEY}"
EOF
cat > "$DEMO_CURL_CFG" <<EOF
header = "Authorization: Bearer ${DEMO_KEY}"
EOF
chmod 600 "$FORMAL_CURL_CFG" "$DEMO_CURL_CFG"
unset FORMAL_KEY

restore_and_cleanup() {
  local rc=$?
  if [[ "$KEYS_TEST_ACTIVE" -eq 1 && -f "$KEYS_BAK" ]]; then
    local restore_tmp="${KEYS_FILE}.restore.$$"
    cp -a "$KEYS_BAK" "$restore_tmp"
    chmod 600 "$restore_tmp"
    mv -f "$restore_tmp" "$KEYS_FILE"
    if [[ -n "$KEYGW_PID" && "$KEYGW_PID" != "0" ]]; then
      kill -HUP "$KEYGW_PID" 2>/dev/null || true
    fi
    rm -f "${KEYS_FILE}.badtest"
    KEYS_TEST_ACTIVE=0
    echo "[TRAP] Restored ${KEYS_FILE} and sent SIGHUP to ${KEYGW_PID:-unknown}" >&2
  fi
  rm -rf "$TMP_DIR"
  return $rc
}
trap restore_and_cleanup EXIT INT TERM

append_section() {
  local name="$1"
  local body="$2"
  {
    echo ""
    echo "=== SECTION: ${name} ==="
    printf '%s\n' "$body" | redact_streams
  } >> "$TXT_FILE"
}

exec > >(redact_streams | tee -a "$LOG_FILE") 2>&1

NGINX_VER="$(nginx -v 2>&1 || echo unknown)"
NODE_VER="$(node -v 2>/dev/null || echo unknown)"
KEYGW_SHA256="$(sha256sum "$KEYGW_BIN" 2>/dev/null | awk '{print $1}' || echo unknown)"
ACTOR_USER="$(whoami 2>/dev/null || echo unknown)"
DETECTED_MODE="$(curl -sS --max-time 3 "${KEYGW_LOCAL_URL}/healthz" | jq -r '.mode // empty' 2>/dev/null || true)"
GW_MODE="${DETECTED_MODE:-$GW_MODE}"
COLLECTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

cat > "$TXT_FILE" <<EOF
# Firecrawl / keygw 实测脱敏证据文件
host: $(hostname)
collected_at: ${COLLECTED_AT}
actor: ${ACTOR_USER}
base_url: ${BASE_URL}
gateway_mode: ${GW_MODE}
nginx_version: ${NGINX_VER}
node_version: ${NODE_VER}
keygw_sha256: ${KEYGW_SHA256}
notice: 本文件已脱敏（Bearer 凭证已替换为 <REDACTED>；X-Real-IP 与主机信息按内部排障规范保留）
EOF

echo "=== Collecting evidence at ${COLLECTED_AT} host=$(hostname) base=${BASE_URL} mode=${GW_MODE} ==="

# 0. 门禁与 Nginx 实效配置
bash tools/deploy/preflight.sh
PREFLIGHT_OK=true
nginx -t
NGINX_T_OUTPUT="$(nginx -T 2>/dev/null | grep -nE 'proxy_next_upstream|upstream keygw|gw_degraded' || true)"
PROXY_NEXT_OFF="$(echo "$NGINX_T_OUTPUT" | grep -c 'proxy_next_upstream off' || true)"
KEYGW_ACTIVE="$(systemctl is-active keygw || true)"
HEALTHZ_PUBLIC_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/healthz")"
KEYGW_PID="$(systemctl show -p MainPID --value keygw 2>/dev/null || true)"
[[ -n "$KEYGW_PID" && "$KEYGW_PID" != "0" ]] || { echo "[ERROR] 无法通过 systemctl show -p MainPID --value keygw 获取有效 PID" >&2; exit 1; }
append_section "PREFLIGHT_AND_NGINX" "preflight_ok=${PREFLIGHT_OK} proxy_next_upstream_off=${PROXY_NEXT_OFF} keygw_active=${KEYGW_ACTIVE} healthz_public=${HEALTHZ_PUBLIC_CODE} main_pid=${KEYGW_PID}"

# 0.5 /api/po 正式 Key 与 demo 拒绝检查
PO_FORMAL_RESP="$(curl -sS -i -K "$FORMAL_CURL_CFG" "${BASE_URL}/api/po")"
PO_FORMAL_CODE="$(echo "$PO_FORMAL_RESP" | awk 'NR==1{print $2}')"
append_section "API_PO_FORMAL" "$PO_FORMAL_RESP"

# 1. P0-1 crawl 单槽（demo 403 DEMO_CRAWL_DISABLED；formal 并发第 2 次 429 CRAWL_BUSY）
DEMO_CRAWL_RESP="$(curl -sS -i -K "$DEMO_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"url":"https://example.com","limit":50}' "${BASE_URL}/v2/crawl")"
DEMO_CRAWL_CODE="$(echo "$DEMO_CRAWL_RESP" | awk 'NR==1{print $2}')"
DEMO_CRAWL_ERR_CODE="$(echo "$DEMO_CRAWL_RESP" | awk 'BEGIN{body=0} /^\r?$/{body=1;next} body{print}' | jq -r '.code // empty' 2>/dev/null || true)"
append_section "DEMO_CRAWL" "$DEMO_CRAWL_RESP"

FORMAL_CRAWL_1="$(curl -sS -i -K "$FORMAL_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"url":"https://example.com","limit":5}' "${BASE_URL}/v2/crawl")"
FORMAL_CRAWL_1_CODE="$(echo "$FORMAL_CRAWL_1" | awk 'NR==1{print $2}')"
FORMAL_CRAWL_2="$(curl -sS -i -K "$FORMAL_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"url":"https://example.com","limit":5}' "${BASE_URL}/v2/crawl")"
FORMAL_CRAWL_2_CODE="$(echo "$FORMAL_CRAWL_2" | awk 'NR==1{print $2}')"
append_section "CRAWL_BUSY" "$FORMAL_CRAWL_2"

JOB_ID="$(echo "$FORMAL_CRAWL_1" | awk 'BEGIN{body=0} /^\r?$/{body=1;next} body{print}' | jq -r '.id // empty' 2>/dev/null || true)"
CRAWL_DURATION_SEC=0
if [[ -n "$JOB_ID" ]]; then
  T0=$(date +%s)
  for _ in $(seq 1 60); do
    ST="$(curl -sS -K "$FORMAL_CURL_CFG" "${BASE_URL}/v2/crawl/${JOB_ID}" | jq -r '.status // empty' 2>/dev/null || true)"
    if [[ "$ST" == "completed" || "$ST" == "failed" || "$ST" == "cancelled" ]]; then
      break
    fi
    sleep 2
  done
  T1=$(date +%s)
  CRAWL_DURATION_SEC=$((T1 - T0))
fi

# 2. P0-3 额度、501 CAPABILITY_DISABLED 与 batch 截断显式告警
SCRAPE_21_CODES=""
for _ in $(seq 1 21); do
  c="$(curl -sS -o /dev/null -w '%{http_code}' -K "$DEMO_CURL_CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "${BASE_URL}/v2/scrape")"
  SCRAPE_21_CODES="${SCRAPE_21_CODES}${c} "
done
SCRAPE_21_LAST="$(echo "$SCRAPE_21_CODES" | awk '{print $NF}')"
append_section "RATE_1H" "codes=${SCRAPE_21_CODES}"

SEARCH_RESP="$(curl -sS -i -K "$DEMO_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"query":"x"}' "${BASE_URL}/v2/search")"
SEARCH_CODE="$(echo "$SEARCH_RESP" | awk 'NR==1{print $2}')"
SEARCH_ERR_CODE="$(echo "$SEARCH_RESP" | awk 'BEGIN{body=0} /^\r?$/{body=1;next} body{print}' | jq -r '.code // empty' 2>/dev/null || true)"
append_section "SEARCH_501" "$SEARCH_RESP"

BATCH_12="$(curl -sS -i -K "$FORMAL_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"urls":["https://example.com/1","https://example.com/2","https://example.com/3","https://example.com/4","https://example.com/5","https://example.com/6","https://example.com/7","https://example.com/8","https://example.com/9","https://example.com/10","https://example.com/11","https://example.com/12"]}' "${BASE_URL}/v2/batch/scrape")"
BATCH_WARN_HDR="$(echo "$BATCH_12" | grep -i '^X-GW-Warning:' || true)"
append_section "BATCH_WARNING" "$BATCH_12"

# 3. P0-4 直连 3011 无 X-Real-IP、改写、bad-json 与原子坏 keys.json 热加载
NAKED_3011_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "${KEYGW_LOCAL_URL}/v2/scrape" -d '{"url":"https://example.com"}')"
BAD_JSON_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -K "$FORMAL_CURL_CFG" -X POST -H 'Content-Type: application/json' -d 'not-json' "${BASE_URL}/v2/crawl")"
REWRITE_HDRS="$(curl -sS -D - -o /dev/null -K "$FORMAL_CURL_CFG" -X POST -H 'Content-Type: application/json' -d '{"url":"https://example.com","limit":1000,"maxDiscoveryDepth":9,"maxConcurrency":9}' "${BASE_URL}/v2/crawl" | grep -i '^X-GW-Limit:' || true)"

cp -a "$KEYS_FILE" "$KEYS_BAK"
KEYS_TEST_ACTIVE=1
printf '{' > "${KEYS_FILE}.badtest"
chmod 600 "${KEYS_FILE}.badtest"
chown --reference="$KEYS_BAK" "${KEYS_FILE}.badtest" 2>/dev/null || true
mv -f "${KEYS_FILE}.badtest" "$KEYS_FILE"
kill -HUP "$KEYGW_PID"
sleep 1
AFTER_BADKEYS_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -K "$FORMAL_CURL_CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "${BASE_URL}/v2/scrape")"
RESTORE_TMP="${KEYS_FILE}.restore.$$"
cp -a "$KEYS_BAK" "$RESTORE_TMP"
chmod 600 "$RESTORE_TMP"
mv -f "$RESTORE_TMP" "$KEYS_FILE"
kill -HUP "$KEYGW_PID"
KEYS_TEST_ACTIVE=0
append_section "KEYS_RELOAD" "after_badkeys_code=${AFTER_BADKEYS_CODE} main_pid=${KEYGW_PID}"

# 4. P0-2 fail-closed（停 keygw -> 503 GATEWAY_DEGRADED）
STOP_KEYGW_CODE="null"
AFTER_START_CODE="null"
RESTART_WINDOW_MS="null"
if [[ "$DISRUPTIVE_ACK" -eq 1 ]]; then
  echo "[DISRUPTIVE] 影响面：${BASE_URL}/v2/* 将在约 2-5 秒窗口内返回 503 GATEWAY_DEGRADED"
  T_RESTART_0=$(date +%s%3N)
  systemctl stop keygw
  STOP_KEYGW_RESP="$(curl -sS -i -K "$FORMAL_CURL_CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "${BASE_URL}/v2/scrape")"
  STOP_KEYGW_CODE="$(echo "$STOP_KEYGW_RESP" | awk 'NR==1{print $2}')"
  systemctl start keygw
  sleep 2
  T_RESTART_1=$(date +%s%3N)
  RESTART_WINDOW_MS=$((T_RESTART_1 - T_RESTART_0))
  AFTER_START_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${KEYGW_LOCAL_URL}/healthz")"
  append_section "GATEWAY_DEGRADED" "$STOP_KEYGW_RESP"
else
  append_section "GATEWAY_DEGRADED" "SKIPPED (--skip-disruptive)"
fi

# P2 探针与 logrotate 检查
bash tools/deploy/probe-health.sh || true
logrotate -f "$LOGROTATE_CONF" || true
STATE_IPS_COUNT="$(jq '.ips | length' "$STATE_FILE" 2>/dev/null || echo 0)"
NUL_COUNT="$(grep -c $'\0' "$ACCESS_LOG" 2>/dev/null || true)"
append_section "LOGROTATE" "access_log=${ACCESS_LOG} nul_lines=${NUL_COUNT:-0} note=copytruncate_acceptable_ms_window_loss"

cat > "$JSON_FILE" <<EOF
{
  "host": "$(hostname)",
  "collected_at": "${COLLECTED_AT}",
  "actor": "${ACTOR_USER}",
  "gateway_mode": "${GW_MODE}",
  "redacted": true,
  "preflight_ok": ${PREFLIGHT_OK},
  "proxy_next_upstream_off_count": ${PROXY_NEXT_OFF},
  "keygw_active": "${KEYGW_ACTIVE}",
  "healthz_public_code": ${HEALTHZ_PUBLIC_CODE},
  "api_po_formal_code": ${PO_FORMAL_CODE},
  "demo_crawl_code": ${DEMO_CRAWL_CODE},
  "demo_crawl_error_code": "${DEMO_CRAWL_ERR_CODE}",
  "formal_crawl_1_code": ${FORMAL_CRAWL_1_CODE},
  "formal_crawl_2_code": ${FORMAL_CRAWL_2_CODE},
  "crawl_duration_sec": ${CRAWL_DURATION_SEC},
  "scrape_21_last_code": ${SCRAPE_21_LAST},
  "search_501_code": ${SEARCH_CODE},
  "search_error_code": "${SEARCH_ERR_CODE}",
  "batch_warning_present": $([[ -n "$BATCH_WARN_HDR" ]] && echo true || echo false),
  "naked_3011_code": ${NAKED_3011_CODE},
  "bad_json_code": ${BAD_JSON_CODE},
  "rewrite_limit_present": $([[ -n "$REWRITE_HDRS" ]] && echo true || echo false),
  "after_badkeys_code": ${AFTER_BADKEYS_CODE},
  "stop_keygw_code": ${STOP_KEYGW_CODE},
  "after_start_healthz_code": ${AFTER_START_CODE},
  "restart_window_ms": ${RESTART_WINDOW_MS},
  "state_ips_count": ${STATE_IPS_COUNT}
}
EOF

echo "=== Evidence written to ${JSON_FILE}, ${TXT_FILE} and ${LOG_FILE} (redacted) ==="
