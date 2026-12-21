#!/usr/bin/env bash
set -euo pipefail

# Linux 目标机原子化发布脚本：preflight -> release 目录 -> current 软链 -> nginx -t -> reload -> restart purchase-api -> post check -> curl 采样
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TARGET_BASE="/opt/firecrawl"
TUTORIAL_BASE="${TARGET_BASE}/tutorial"
RELEASE="${TUTORIAL_BASE}/releases/$(date +%Y%m%d%H%M)"
NGINX_CONF="/etc/nginx/sites-enabled/firecrawl"

export NGINX_CONF="${NGINX_CONF}"
export TUTORIAL_DIR="${REPO_ROOT}/tutorial"
export PO_DATA_FILE="${TARGET_BASE}/services/purchase-api/data/purchases.json"

bash "${SCRIPT_DIR}/preflight.sh"

# 1. 隔离任何历史 index.legacy.html
if [[ -f "${TUTORIAL_BASE}/index.legacy.html" ]]; then
  mkdir -p "${TARGET_BASE}/_backup/tutorial"
  mv "${TUTORIAL_BASE}/index.legacy.html" "${TARGET_BASE}/_backup/tutorial/"
fi

# 2. 发布新版本目录并原子切换 current 软链
mkdir -p "${RELEASE}"
rsync -a --delete --exclude 'releases/' --exclude 'current' --exclude '*.bak.*' "${REPO_ROOT}/tutorial/" "${RELEASE}/"
ln -sfn "${RELEASE}" "${TUTORIAL_BASE}/current"

# 3. 同步采购后端并加固目录属主
mkdir -p "${TARGET_BASE}/services/purchase-api/data"
rsync -a --exclude 'data/' "${REPO_ROOT}/services/purchase-api/" "${TARGET_BASE}/services/purchase-api/"
if [[ ! -f "${PO_DATA_FILE}" ]]; then
  cp "${REPO_ROOT}/services/purchase-api/data/purchases.json" "${PO_DATA_FILE}"
fi
if id -u fc-po >/dev/null 2>&1; then
  chown -R fc-po:fc-po "${TARGET_BASE}/services/purchase-api/data"
fi
chmod 700 "${TARGET_BASE}/services/purchase-api/data"
chmod 600 "${PO_DATA_FILE}"

# 4. 重载 Nginx 与采购后端，并执行后置门禁
nginx -t && nginx -s reload
systemctl restart purchase-api
bash "${SCRIPT_DIR}/preflight.sh" --post

# 5. 发布后即时 curl 采样
curl -fsS https://firecrawl.006336.xyz/ping
echo ""
curl -sS -o /dev/null -w 'legacy:%{http_code}\n' https://firecrawl.006336.xyz/index.legacy.html
curl -sS -o /dev/null -w 'api-po-demo:%{http_code}\n' -H "Authorization: Bearer fc-demo-fe23ec3c07c83757" https://firecrawl.006336.xyz/api/po
