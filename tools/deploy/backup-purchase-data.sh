#!/usr/bin/env bash
set -euo pipefail

# 每日备份 purchases.json，保留最近 14 份，权限收口 0600
SRC="${PO_DATA_FILE:-/opt/firecrawl/services/purchase-api/data/purchases.json}"
BACKUP_DIR="${BACKUP_DIR:-/opt/firecrawl/_backup/purchase-data}"
TODAY="$(date +%Y%m%d)"
DEST="${BACKUP_DIR}/${TODAY}.json"

[[ -f "${SRC}" ]] || { echo "Missing source data file: ${SRC}" >&2; exit 1; }
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

cp -f "${SRC}" "${DEST}.tmp"
chmod 600 "${DEST}.tmp"
mv -f "${DEST}.tmp" "${DEST}"

# 仅保留最近 14 份按文件名排序的备份
ls -1t "${BACKUP_DIR}"/*.json 2>/dev/null | tail -n +15 | xargs -r rm -f
echo "[OK] Backed up ${SRC} -> ${DEST}"
