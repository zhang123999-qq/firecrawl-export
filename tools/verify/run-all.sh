#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== [1/7] Static & unit checks ==="
node "${SCRIPT_DIR}/verify_refactor.mjs"

echo "=== [2/7] HTTP 200 & MIME checks ==="
node "${SCRIPT_DIR}/verify_http_mime.mjs"

echo "=== [3/7] Security headers & exposure checks ==="
node "${SCRIPT_DIR}/verify_security_headers.mjs"

echo "=== [4/7] API contract & /api/po checks ==="
node "${SCRIPT_DIR}/verify_api_contract.mjs"

echo "=== [5/7] Headless Chromium E2E & CSP checks ==="
node "${SCRIPT_DIR}/verify_e2e.mjs"

echo "=== [6/7] Evidence verifier positive local simulation ==="
node "${SCRIPT_DIR}/verify_evidence.mjs"

echo "=== [7/7] Evidence verifier negative gate checks ==="
node "${SCRIPT_DIR}/verify_evidence_negative.mjs"

echo "ALL VERIFICATION SUITES PASSED."
