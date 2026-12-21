# 部署、加固与一键回归验收指南

本文件说明生产部署架构（Nginx + `keygw` 配额网关 + `purchase-api` 采购后端 + 静态发布门禁与观测基线）的操作与验收流程。

## 1. 配额网关 `keygw`（P0 → P3）

### 1.1 编译（纯 Go 标准库，无第三方依赖）

```bash
cd services/keygw
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o ../../dist/keygw .
```

### 1.2 配置密钥与目录权限（Linux 目标机）

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin keygw || true
sudo mkdir -p /etc/keygw /var/lib/keygw /var/log/keygw
sudo chown -R keygw:keygw /var/lib/keygw /var/log/keygw
sudo chmod 750 /etc/keygw /var/lib/keygw /var/log/keygw

# 生成正式 Key 的 sha256（切勿将明文写入任何文件或命令历史，可用 read -rs 输入）
printf '%s' "$FORMAL_KEY" | sha256sum
# 复制 deploy/keys.example.json 为 /etc/keygw/keys.json 并填入上述 sha256，权限 0640
sudo cp /opt/firecrawl/deploy/keys.example.json /etc/keygw/keys.json
sudo chown root:keygw /etc/keygw/keys.json
sudo chmod 640 /etc/keygw/keys.json
```

### 1.3 分阶段灰度启动

1. **P0（先验证 Nginx 放开与后端链路）**：确保 `nginx/firecrawl.conf` 测试阶段可先指向 `firecrawl_local` / `firecrawl_backend` 并通过 `nginx -t` 与实测采样（单机默认仅配置本机 `127.0.0.1:3002`；启用双机时请自行在 `upstream firecrawl_backend` 取消注释并将 `<PEER_NODE_HOST>:3002` 替换为对端节点地址）。
2. **P1（observe 干跑满 24 小时）**：
   ```bash
   sudo install -m 0755 dist/keygw /usr/local/bin/keygw
   sudo cp /opt/firecrawl/deploy/keygw.service /etc/systemd/system/keygw.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now keygw
   curl -fsS http://127.0.0.1:3011/healthz
   ```
   干跑满 24 小时后检查 `journalctl -u keygw` 与 `/var/log/keygw/access.ndjson` 中的 `would_block` / `would_block_crawl_busy` 占比。
3. **P2（切换 enforce 强管控）**：
   - 将 `/etc/systemd/system/keygw.service` 的 `-mode observe` 改为 `-mode enforce`，`systemctl daemon-reload && systemctl restart keygw`；
   - 确认 `nginx/firecrawl.conf` 中 `/v2/crawl`、`/v2/batch/scrape`、`/v2/` 三处 `proxy_pass` 均指向 `http://keygw` 且启用 `error_page 502 504 =503 @gw_degraded;`；
   - `sudo nginx -t && sudo nginx -s reload`；
   - 日常变更密钥时修改 `/etc/keygw/keys.json` 后执行 `sudo systemctl reload keygw`（发送 `SIGHUP` 热加载）。

---

## 2. 采购工作台后端（方案 A：最小真接口）

- **服务文件**：`services/purchase-api/server.mjs`（仅监听 `127.0.0.1:3010`）。
- **权限边界**：Nginx `location ^~ /api/po` 仅放行正式 Key，demo Key 返回 `403 DEMO_FORBIDDEN`，未鉴权 `401`；限流 `po_rpm` `60r/m`（`burst=40`）。前端无凭证展示 `#poAuthGate` 门禁，`?po_mode=demo` 仅允许只读预览。
- **数据落盘与护栏**：落盘 `services/purchase-api/data/purchases.json`（`{ "purchases": [...] }`），上限 `2000` 笔订单、单笔 `100` 行明细、请求体 `512KB`；进程内串行队列 + `fsync` + `rename` 原子写；CSV 导出防公式注入。
- **初始化与每日备份**：
  ```bash
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin fc-po || true
  sudo chown -R fc-po:fc-po /opt/firecrawl/services/purchase-api/data
  sudo chmod 700 /opt/firecrawl/services/purchase-api/data
  sudo chmod 600 /opt/firecrawl/services/purchase-api/data/purchases.json
  sudo cp /opt/firecrawl/deploy/purchase-api.service /etc/systemd/system/purchase-api.service
  sudo systemctl daemon-reload && sudo systemctl enable --now purchase-api

  # Crontab 每日 03:15 备份与 05 分钟统计更新（stats/usage.json 与 history.json 仓库内为初始空 seed，线上将被周期覆盖）
  15 3 * * * /opt/firecrawl/tools/deploy/backup-purchase-data.sh >/dev/null 2>&1
  */5 * * * * /usr/bin/python3 /opt/firecrawl/stats/update-stats.py >/dev/null 2>&1
  ```

---

## 3. 原子化发布、门禁与观测

1. 执行 `sudo bash tools/deploy/deploy-release.sh`（自动执行 `preflight.sh` → `releases/<ts>` → 切换 `current` 软链 → `nginx -t && reload` → 重启 `purchase-api` → `preflight.sh --post`）。
2. 日志轮转：`sudo cp /opt/firecrawl/deploy/logrotate-firecrawl /etc/logrotate.d/firecrawl`；`keygw` 与 `purchase-api` 均走 `journald`（建议定期 `sudo journalctl --vacuum-time=14d`）。
3. 传输面与 Cloudflare：建议 Cloudflare SSL 升级为 **Full (Strict)** + Origin CA 证书后再启用 HSTS；每次发版后确认 Cloudflare 边缘缓存已刷新（必要时执行 Purge）。

---

## 4. 一键回归验收

```bash
# 本地自包含回归
bash tools/verify/run-all.sh

# 生产域名回归
BASE_URL="https://firecrawl.006336.xyz" FORMAL_API_KEY="<YOUR_FORMAL_API_KEY>" bash tools/verify/run-all.sh
```

## 阶段四生产实况（2026-12-21 全量上线）

生产与本仓库一致要点：

- **Cloudflare**：zone `006336.xyz` 保持 Flexible（其他子域名按回源 80 设计）；仅 `firecrawl.006336.xyz` 用 Configuration Rule（http_config_settings）单主机覆盖 SSL 为 Full (Strict)。另有仅 `/js/`、`/css/` 的 Cache Rule（browser_ttl override 0 + edge bypass），保证源站 `no-cache` 不被边缘改写。回滚 CF 前必须先恢复 80 全站块，否则全站 403。
- **源站证书**：Cloudflare Origin CA（至 2041-12-17），私钥只在源站生成；旧自签证书已备份。
- **Nginx**：80/443 独立双块。80 块仅 `location = /ping` 明文放行、其余 403 `HTTPS_REQUIRED`（不做 301）；不信任 `X-Forwarded-Proto` 等客户端可伪造头判定明文。顺序不可颠倒：先 CF 单主机 Strict 并验证回源 443，再收敛 80。`/js/`、`/css/` 为 `no-cache, must-revalidate`。
- **后端**：双后端 least_conn（本机 + 对端 3002）；`/v2/crawl`、`/v2/batch/scrape` 固定本机。`/v1/`、`/v2/` 冻结契约不变。
- **采购凭证**：独立 `po` key（与正式 key 分离，爆炸半径隔离），只存源站 `/root/firecrawl-po-api-key.txt`（600），仓库内一律占位符 `<YOUR_API_KEY>`；demo key 为公开演示 key，仓库以 `fc-demo-<PUBLIC_DEMO_KEY>` 占位注明。`/api/po` 三态：空 401 / demo 403 / po 200。
- **purchase-api**：Docker 化（`deploy/purchase-api/Dockerfile` + `docker-compose.yml`，node:22-alpine 固定 digest，非 root、只读根、仅绑 127.0.0.1:3010），systemd 托管（`deploy/purchase-api.service`）。生产空库 `{"purchases":[]}`，样例另存 `purchases.sample.json`；每日 03:10 备份保留 14 份，恢复演练已通过。
- **tutorial 发布**：release 结构 `/opt/firecrawl/tutorial/releases/<ts>` + `current` 软链，保留最近 5 个。
- **HSTS**：未启用，等观测周期稳定后再议（启用后回滚需等 max-age 到期）。
