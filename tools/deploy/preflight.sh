#!/usr/bin/env bash
set -euo pipefail

# 上线门禁脚本：任一高危项未收口即 exit 1 阻断发布
# 用法：
#   bash tools/deploy/preflight.sh          # 部署前门禁（含 nginx -t）
#   bash tools/deploy/preflight.sh --post   # 部署后检查（含 systemctl 与健康接口）

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
NGINX_CONF="${NGINX_CONF:-/etc/nginx/sites-enabled/firecrawl}"
TUTORIAL_DIR="${TUTORIAL_DIR:-${REPO_ROOT}/tutorial}"
PO_DATA_FILE="${PO_DATA_FILE:-/opt/firecrawl/services/purchase-api/data/purchases.json}"
POST_MODE="${1:-}"

fail() {
  echo "[BLOCKED] $1" >&2
  exit 1
}

KEYGW_KEYS="${KEYGW_KEYS:-/etc/keygw/keys.json}"

# 1. 阻断未替换正式 key 占位符（Nginx 与 keygw keys.json）
[[ -f "${NGINX_CONF}" ]] || fail "Nginx 配置文件不存在: ${NGINX_CONF}"
if grep -q '<YOUR_FORMAL_API_KEY>' "${NGINX_CONF}"; then
  fail "检测到未替换的 <YOUR_FORMAL_API_KEY> 占位符: ${NGINX_CONF}"
fi
if [[ -f "${KEYGW_KEYS}" ]] && grep -q '<SHA256_HEX_OF_YOUR_FORMAL_KEY>' "${KEYGW_KEYS}"; then
  fail "检测到未替换的 <SHA256_HEX_OF_YOUR_FORMAL_KEY> 占位符: ${KEYGW_KEYS}"
fi

# 2. 阻断采购前端存在演示凭证常量或硬编码
if grep -rnE 'DEMO_KEY|fc-demo-fe23ec3c07c83757' "${TUTORIAL_DIR}/js/purchase/"; then
  fail "采购前端 js/purchase/ 存在禁止的硬编码凭证"
fi

# 3. 阻断旧版单文件残留在公开根目录
if [[ -e "${TUTORIAL_DIR}/index.legacy.html" ]]; then
  fail "公开根目录仍存在旧单文件: ${TUTORIAL_DIR}/index.legacy.html"
fi

# 4. 校验采购持久化 JSON 合法性
DATA_CHECK_TARGET="${PO_DATA_FILE}"
if [[ ! -f "${DATA_CHECK_TARGET}" ]]; then
  DATA_CHECK_TARGET="${REPO_ROOT}/services/purchase-api/data/purchases.json"
fi
[[ -f "${DATA_CHECK_TARGET}" ]] || fail "采购数据文件不存在: ${DATA_CHECK_TARGET}"
if command -v jq >/dev/null 2>&1; then
  jq -e '.purchases | type == "array"' "${DATA_CHECK_TARGET}" >/dev/null || fail "purchases.json 结构非法: ${DATA_CHECK_TARGET}"
else
  node -e "const d=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));if(!d||!Array.isArray(d.purchases))process.exit(1)" "${DATA_CHECK_TARGET}" || fail "purchases.json 解析失败: ${DATA_CHECK_TARGET}"
fi

# 5. 校验 Nginx 配置语法
if ! command -v nginx >/dev/null 2>&1; then
  fail "当前主机未安装 nginx，禁止跳过 nginx -t"
fi
nginx -t || fail "nginx -t 语法检查失败"

# 6. 部署后检查：确认 keygw、purchase-api、nginx 存活与内网健康接口 200
if [[ "${POST_MODE}" == "--post" ]]; then
  [[ -f "${KEYGW_KEYS}" ]] || fail "keygw 密钥文件不存在: ${KEYGW_KEYS}"
  systemctl is-active --quiet keygw || fail "systemd 服务 keygw 未处于 active 状态"
  systemctl is-active --quiet purchase-api || fail "systemd 服务 purchase-api 未处于 active 状态"
  systemctl is-active --quiet nginx || fail "systemd 服务 nginx 未处于 active 状态"
  curl -fsS http://127.0.0.1:3011/healthz >/dev/null || fail "http://127.0.0.1:3011/healthz 健康探测失败"
  curl -fsS http://127.0.0.1:3010/api/po/health >/dev/null || fail "http://127.0.0.1:3010/api/po/health 健康探测失败"
fi

echo "[PASS] preflight gate passed (${POST_MODE:-pre})"
