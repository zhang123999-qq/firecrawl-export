#!/usr/bin/env bash
set -euo pipefail

# P1-B1：Linux 隔离容器演练脚本（仅监听 127.0.0.1:18080，绝不修改线上 /etc/nginx/sites-enabled 与 80/443）
# 验证项：L1 (502 UPSTREAM_ERROR vs 503 GATEWAY_DEGRADED)、L2 (@direct 演练切换与还原)、
#        L3 (logrotate copytruncate 无 NUL 空洞且继续写入)、L4 (stop/start & kill -9 窗口)、
#        L5 (systemd 加固属性核对)、L6 (/healthz 不经 Nginx 外露)
#
# 用法：
#   bash tools/deploy/run-linux-lab-18080.sh --dry-run
#   FORMAL_KEY_FILE=/root/.keygw-evidence.env bash tools/deploy/run-linux-lab-18080.sh

DRY_RUN=0
LAB_DIR="${LAB_DIR:-/tmp/keygw-lab}"
LAB_PORT="${LAB_PORT:-18080}"
KEYGW_BIN="${KEYGW_BIN:-dist/keygw-linux-amd64}"
NGINX_CONTAINER="${NGINX_CONTAINER:-nginx-lab}"

if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=1
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  cat <<EOF
[DRY-RUN] P1-B1 隔离演练计划（不影响线上 80/443 与 /etc/nginx/sites-enabled）：
  1. 初始化 ${LAB_DIR}/{nginx,keys,state,log}，启动 Node 假上游 127.0.0.1:13002（写 ${LAB_DIR}/upstream.log，支持 /admin/500 开关）
  2. 生成演练用 ${LAB_DIR}/keys/keys.json（demo crawl_jobs=0 + 临时 formal 测试 key SHA-256），权限 0600
  3. 启动隔离 keygw (-listen 0.0.0.0:13011 -upstream http://127.0.0.1:13002 -mode observe -job-ttl 60s)
  4. 生成 ${LAB_DIR}/nginx.conf（upstream keygw -> host.docker.internal:13011 / docker0，server_name localhost，无 /healthz，含 @direct 注释块）
  5. 运行独立容器: docker run -d --name ${NGINX_CONTAINER} --add-host=host.docker.internal:host-gateway -p 127.0.0.1:${LAB_PORT}:80 -v ${LAB_DIR}/nginx.conf:/etc/nginx/nginx.conf:ro nginx:stable
  6. 执行 L1 (502 vs 503)、L2 (@direct 演练配置切换并还原)、L3 (logrotate -f + grep -c nul=0 + 增量写)、L6 (/healthz=404)，并输出 L4/L5 systemd 命令结果
  7. trap EXIT 自动 docker rm -f ${NGINX_CONTAINER} 并停止演练进程
EOF
  exit 0
fi

command -v docker >/dev/null 2>&1 || { echo "[BLOCKED] 当前主机未安装 docker，无法运行 P1-B1 隔离容器演练" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "[BLOCKED] 缺少 node，无法运行演练假上游" >&2; exit 1; }
[[ -x "$KEYGW_BIN" ]] || { echo "[BLOCKED] 缺少 Linux keygw 二进制: ${KEYGW_BIN}" >&2; exit 1; }

umask 077
mkdir -p "${LAB_DIR}"/{keys,state,log}
UPSTREAM_PID=""
KEYGW_PID=""

cleanup() {
  docker rm -f "$NGINX_CONTAINER" >/dev/null 2>&1 || true
  [[ -n "$KEYGW_PID" ]] && kill "$KEYGW_PID" 2>/dev/null || true
  [[ -n "$UPSTREAM_PID" ]] && kill "$UPSTREAM_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

DEMO_KEY="fc-demo-fe23ec3c07c83757"
TEST_FORMAL_KEY="fc-lab-b1-$(openssl rand -hex 12 2>/dev/null || date +%s%N)"
DEMO_SHA="$(printf '%s' "$DEMO_KEY" | sha256sum | awk '{print $1}')"
FORMAL_SHA="$(printf '%s' "$TEST_FORMAL_KEY" | sha256sum | awk '{print $1}')"

cat > "${LAB_DIR}/keys/keys.json" <<EOF
[
  {"name":"demo","sha256":"${DEMO_SHA}","tier":"demo","per_hour":20,"per_5h":600,"sync_conc":6,"crawl_jobs":0,"status":"active"},
  {"name":"lab-formal","sha256":"${FORMAL_SHA}","tier":"formal","per_hour":0,"per_5h":0,"sync_conc":6,"crawl_jobs":1,"status":"active"}
]
EOF
chmod 600 "${LAB_DIR}/keys/keys.json"

cat > "${LAB_DIR}/fake-upstream.mjs" <<'EOF'
import fs from 'node:fs';
import http from 'node:http';
let force500 = false;
const logFile = process.argv[2];
http.createServer((req, res) => {
  if (req.url === '/admin/500?on=1') { force500 = true; res.end('500-on'); return; }
  if (req.url === '/admin/500?on=0') { force500 = false; res.end('500-off'); return; }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${req.method} ${req.url} ${Buffer.concat(chunks).toString()}\n`);
    if (force500) {
      res.writeHead(500, {'Content-Type':'application/json'});
      res.end('{"success":false,"error":"lab upstream 500"}');
      return;
    }
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end('{"success":true,"data":{"markdown":"# lab-ok"}}');
  });
}).listen(13002, '0.0.0.0');
EOF

node "${LAB_DIR}/fake-upstream.mjs" "${LAB_DIR}/upstream.log" &
UPSTREAM_PID=$!

"$KEYGW_BIN" -listen 0.0.0.0:13011 -upstream http://127.0.0.1:13002 \
  -keys "${LAB_DIR}/keys/keys.json" -state "${LAB_DIR}/state/state.json" \
  -access-log "${LAB_DIR}/log/access.ndjson" -mode observe -job-ttl 60s \
  > "${LAB_DIR}/keygw.stdout.log" 2>&1 &
KEYGW_PID=$!
sleep 1

cat > "${LAB_DIR}/nginx.conf" <<'EOF'
worker_processes 1;
events { worker_connections 256; }
http {
  map $http_authorization $api_key_role {
    default "";
    "Bearer fc-demo-fe23ec3c07c83757" "demo";
  }
  upstream keygw {
    server host.docker.internal:13011 max_fails=3 fail_timeout=10s;
  }
  upstream firecrawl_direct {
    server host.docker.internal:13002;
  }
  server {
    listen 80;
    server_name localhost;
    location = / { return 200 "lab-home\n"; }
    location @gw_degraded {
      default_type application/json;
      add_header Retry-After "5" always;
      return 503 '{"success":false,"error":"配额网关暂不可用","code":"GATEWAY_DEGRADED"}';
    }
    location ^~ /v2/ {
      proxy_set_header Host $host;
      proxy_set_header X-Real-IP $remote_addr;
      proxy_set_header X-Request-Id $request_id;
      proxy_next_upstream off;
      proxy_intercept_errors off;
      error_page 502 504 =503 @gw_degraded;
      proxy_pass http://keygw;
    }
    location / { return 404 '{"code":"NOT_FOUND"}'; }
  }
}
EOF

docker rm -f "$NGINX_CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$NGINX_CONTAINER" --add-host=host.docker.internal:host-gateway \
  -p "127.0.0.1:${LAB_PORT}:80" -v "${LAB_DIR}/nginx.conf:/etc/nginx/nginx.conf:ro" nginx:stable >/dev/null
sleep 1

CFG="${LAB_DIR}/.formal.curl"
printf 'header = "Authorization: Bearer %s"\n' "$TEST_FORMAL_KEY" > "$CFG"
chmod 600 "$CFG"

echo "=== L6 /healthz public exposure ==="
curl -sS -o /dev/null -w 'healthz-public:%{http_code}\n' "http://127.0.0.1:${LAB_PORT}/healthz"

echo "=== L1: upstream 500 -> 502 UPSTREAM_ERROR vs stopped keygw -> 503 GATEWAY_DEGRADED ==="
curl -sS http://127.0.0.1:13002/admin/500?on=1 >/dev/null
curl -sS -i -K "$CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "http://127.0.0.1:${LAB_PORT}/v2/scrape" | sed -n '1,12p'
curl -sS http://127.0.0.1:13002/admin/500?on=0 >/dev/null

kill "$KEYGW_PID" 2>/dev/null || true
wait "$KEYGW_PID" 2>/dev/null || true
KEYGW_PID=""
curl -sS -i -K "$CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "http://127.0.0.1:${LAB_PORT}/v2/scrape" | sed -n '1,12p'

"$KEYGW_BIN" -listen 0.0.0.0:13011 -upstream http://127.0.0.1:13002 \
  -keys "${LAB_DIR}/keys/keys.json" -state "${LAB_DIR}/state/state.json" \
  -access-log "${LAB_DIR}/log/access.ndjson" -mode observe -job-ttl 60s \
  >> "${LAB_DIR}/keygw.stdout.log" 2>&1 &
KEYGW_PID=$!
sleep 1

echo "=== L2: @direct toggle inside isolated lab nginx.conf ==="
sed 's|proxy_pass http://keygw;|proxy_pass http://firecrawl_direct;|' "${LAB_DIR}/nginx.conf" > "${LAB_DIR}/nginx.conf.tmp" && cat "${LAB_DIR}/nginx.conf.tmp" > "${LAB_DIR}/nginx.conf" && rm -f "${LAB_DIR}/nginx.conf.tmp"
docker exec "$NGINX_CONTAINER" nginx -t && docker exec "$NGINX_CONTAINER" nginx -s reload
curl -sS -o /dev/null -w 'direct-mode:%{http_code}\n' -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "http://127.0.0.1:${LAB_PORT}/v2/scrape"
sed 's|proxy_pass http://firecrawl_direct;|proxy_pass http://keygw;|' "${LAB_DIR}/nginx.conf" > "${LAB_DIR}/nginx.conf.tmp" && cat "${LAB_DIR}/nginx.conf.tmp" > "${LAB_DIR}/nginx.conf" && rm -f "${LAB_DIR}/nginx.conf.tmp"
docker exec "$NGINX_CONTAINER" nginx -t && docker exec "$NGINX_CONTAINER" nginx -s reload
curl -sS -o /dev/null -w 'restored-keygw:%{http_code}\n' -K "$CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "http://127.0.0.1:${LAB_PORT}/v2/scrape"

echo "=== L3: logrotate copytruncate ==="
cat > "${LAB_DIR}/logrotate-keygw" <<EOF
${LAB_DIR}/log/access.ndjson {
    size 1
    rotate 3
    missingok
    copytruncate
}
EOF
chmod 644 "${LAB_DIR}/logrotate-keygw"
wc -l "${LAB_DIR}/log/access.ndjson"
if command -v logrotate >/dev/null 2>&1; then
  logrotate -f -s "${LAB_DIR}/logrotate.status" "${LAB_DIR}/logrotate-keygw"
  sleep 1
  curl -sS -o /dev/null -K "$CFG" -H 'Content-Type: application/json' -d '{"url":"https://example.com"}' "http://127.0.0.1:${LAB_PORT}/v2/scrape"
  wc -l "${LAB_DIR}/log/access.ndjson"
  echo "nul_lines=$(grep -c $'\0' "${LAB_DIR}/log/access.ndjson" || true)"
else
  echo "[SKIP] logrotate 未安装"
fi

echo "=== L4/L5: systemd hardening properties (if keygw.service installed) ==="
if systemctl cat keygw >/dev/null 2>&1; then
  systemctl show -p ProtectSystem -p ReadWritePaths -p MemoryMax -p NoNewPrivileges keygw
else
  echo "[INFO] 本隔离主机尚未安装 /etc/systemd/system/keygw.service"
fi
