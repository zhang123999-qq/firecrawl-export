# keygw 上线执行手册（Channel B 执行包）

> 适用条件：本地 Windows 工作区已完成静态构建与单测，需在新加坡 SG Linux 目标机上完成实际部署、P0→P2 实测门禁与 24 小时 `observe` 干跑。

---

## 0. 前置条件与安全要求

1. 拥有 SG Linux 目标机 SSH `sudo` 权限，且本地编译好的 `keygw-linux-amd64` 已传至目标机（或在目标机 Go 1.27+ 环境编译）：
   ```bash
   cd services/keygw
   CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o ../../dist/keygw-linux-amd64 .
   ```
2. 准备好正式 API Key，**全程禁止明文写入仓库或命令行历史**。

---

## 1. 实机部署初始化（P1 准备）

```bash
# 1) 创建隔离用户与权限目录
sudo useradd --system --no-create-home --shell /usr/sbin/nologin keygw || true
sudo mkdir -p /etc/keygw /var/lib/keygw /var/log/keygw
sudo chown -R keygw:keygw /var/lib/keygw /var/log/keygw
sudo chmod 700 /var/lib/keygw
sudo chmod 750 /etc/keygw /var/log/keygw

# 2) 安装二进制并校验 SHA-256
sudo install -o root -g root -m 0755 dist/keygw-linux-amd64 /usr/local/bin/keygw
sha256sum /usr/local/bin/keygw

# 3) 生成正式 Key 的 sha256 并写入 /etc/keygw/keys.json（demo 保持 crawl_jobs: 0）
read -rsp "输入正式 API Key: " FORMAL_KEY; echo
printf '%s' "$FORMAL_KEY" | sha256sum | cut -d' ' -f1
sudo cp /opt/firecrawl/deploy/keys.example.json /etc/keygw/keys.json
# 编辑 /etc/keygw/keys.json 将 <SHA256_HEX_OF_YOUR_FORMAL_KEY> 替换为上述 hex
sudo chown keygw:keygw /etc/keygw/keys.json
sudo chmod 600 /etc/keygw/keys.json

# 4) 安装 systemd 与 logrotate
sudo cp /opt/firecrawl/deploy/keygw.service /etc/systemd/system/keygw.service
sudo cp /opt/firecrawl/deploy/logrotate-keygw /etc/logrotate.d/keygw
sudo systemctl daemon-reload
sudo systemctl enable --now keygw
```

---

## 2. 必测项目与取证流程

### 2.1 一键采集证据（先 `--dry-run`，确认后带安全环境文件执行）

```bash
# 1) 写入仅 root 可读的临时凭据文件（避免进入 shell history 与进程 argv）
install -m 600 /dev/null /root/.keygw-evidence.env
read -rsp "输入正式 API Key: " _FK; echo
printf 'FORMAL_KEY=%s\n' "$_FK" > /root/.keygw-evidence.env
unset _FK

# 2) 先干跑核对命令，再正式执行（含停机取证需显式传 --i-know-this-is-disruptive）
bash tools/deploy/collect-evidence.sh --dry-run
sudo bash tools/deploy/collect-evidence.sh --env-file /root/.keygw-evidence.env --i-know-this-is-disruptive
node tools/verify/verify_evidence.mjs --input /tmp/firecrawl-evidence-<时间戳>/evidence.json
rm -f /root/.keygw-evidence.env
```

### 2.2 P0-1：crawl 单槽三组必测（采用方案 A：`demo crawl_jobs=0`）

1. **公开占用测试**：使用 demo key 提交 `POST /v2/crawl`，确认直接返回 `403 DEMO_CRAWL_DISABLED`（在 `observe` 与 `enforce` 下均强制拦截，公开用户最坏占用槽时长 = **0 秒**）。
2. **真实耗时测定**：使用正式 key 提交一次 50 页 `crawl`，记录 `submit → completed` 墙钟耗时；使用 `-job-ttl` 参数按实测 `P95 × 1.5`（且不小于 `5m`）调整并发锁兜底 TTL（默认 `30m`，演练可用 `-job-ttl 60s`）。
3. **并发上限穿透验证**：在任务 `scraping` 期间观察 `docker stats` 与 `api` 容器日志，确认不会并行超过 `MAX_CONCURRENT_JOBS=6`；最坏情况下 formal key 放弃轮询时槽最大占用 `-job-ttl` 时长。

### 2.3 P0-2：fail-closed 与上游故障语义分离 + 探针

1. `sudo systemctl stop keygw` → 调 `/v2/scrape` 必须返回 **503** JSON `GATEWAY_DEGRADED` + `Retry-After: 5`；`sudo systemctl start keygw` 后 5 秒内恢复 200。
2. `docker stop firecrawl-api-1`（保持 `keygw` 运行）→ 调 `/v2/scrape` 必须返回 **502** JSON `UPSTREAM_ERROR` + `requestId`，不得被 Nginx 改写成 `GATEWAY_DEGRADED`。
3. 配置 5 分钟探针 cron（如需 Webhook 通知则设置 `ALERT_WEBHOOK_URL`）：
   ```cron
   */5 * * * * ALERT_WEBHOOK_URL="" /opt/firecrawl/tools/deploy/probe-health.sh >/dev/null 2>&1
   ```

### 2.4 P0-5：回滚路径实测

1. **测试 `@direct` 应急直连**：在 staging 临时取消 `nginx/firecrawl.conf` 中 `@direct` 注释并将 `/v2/` 指向 `http://firecrawl_direct`，执行 `nginx -t && nginx -s reload` 验证 `/v2/scrape` 返回 200，随后立即还原并重载。
2. **量化 `-mode observe` 切换窗口**：执行 `time sudo systemctl restart keygw` 并记录服务不可用秒数（预期 1–2 秒，窗口内 `/v2/` 返回 503 `GATEWAY_DEGRADED`）。若需零中断切换，可启动备用端口 `3012` 实例并在 Nginx `upstream keygw` 切权重后再摘除旧实例。

---

## 3. 24 小时观察期判定规则（P1 → P2 门禁）

- **最小样本门槛**：连续运行 `>= 24 小时` **且** `/v2/` 请求总量 `>= 500 次`；样本不足时延长观察，**禁止提前切换 `enforce`**。
- **通过阈值**：
  - `(would_block + would_block_crawl_busy) / total < 1%`；
  - 无单一 IP 在 1 小时内触发超过 5 次 `RATE_1H`；
  - `RATE_5H_GLOBAL` 触发 `< 3 次/日`。
- **切入 `enforce`**：编辑 `/etc/systemd/system/keygw.service` 将 `-mode observe` 改为 `-mode enforce`，执行 `sudo systemctl daemon-reload && sudo systemctl restart keygw`，随后立即用 `kill -9 "$(systemctl show -p MainPID --value keygw)"` 实测 fail-closed `503` 与 systemd 自动拉起耗时。
- **关于 `logrotate` `copytruncate` 的已知权衡**：`keygw` 以 `O_APPEND` 打开 `access.ndjson`，`copytruncate` 不会产生偏移 NUL 空洞，但在 `copy` 到 `truncate` 的毫秒窗口之间极少数正在写入的日志行可能丢失，该风险对配额观测日志可接受（如未来需零丢失须改为重命名 + `USR1`/重启写句柄）。

---

## 4. 三命令紧急回滚矩阵

| 场景 | 紧急回滚命令（<=3 条） |
|---|---|
| **Nginx 配置回退** | `sudo cp /etc/nginx/sites-enabled/firecrawl.bak.<时间戳> /etc/nginx/sites-enabled/firecrawl && sudo nginx -t && sudo nginx -s reload` |
| **停用 keygw 切回 `@direct`** | 将 `/v2/` `proxy_pass` 改为 `http://firecrawl_direct` 后 `sudo nginx -t && sudo nginx -s reload && sudo systemctl disable --now keygw` |
| **降级回 `-mode observe`** | `sudo sed -i 's/-mode enforce/-mode observe/' /etc/systemd/system/keygw.service && sudo systemctl daemon-reload && sudo systemctl restart keygw` |
| **恢复 `state.json` / `keys.json`** | `sudo systemctl stop keygw && sudo cp /opt/firecrawl/_backup/keygw/state.json /var/lib/keygw/state.json && sudo systemctl start keygw` |
