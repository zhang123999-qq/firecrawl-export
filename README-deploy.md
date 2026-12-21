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
