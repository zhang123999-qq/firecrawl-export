# 配额网关（keygw）上线改造与本地验证报告

生成时间：2026-12-21（Asia/Shanghai）
本地环境：`Windows 11 / PowerShell 5.1 / go1.27.5 windows/amd64 / Node v26.13.0`
目标环境：新加坡 SG 单机（尚未部署，线上命令标注为“未执行”）

---

## 1. 各阶段命令与实测回显

### 1.1 本地已完成（keygw 构建、单元测试与交叉编译）

- **Go 单元测试（覆盖 P1-A/B/C、P2-A/B/C/D/F、IPv6 `/64` 聚合、轮询 `30/min` 限频、任务失败退款、`503 GATEWAY_DEGRADED` fail-closed）**：
  - 命令：`Set-Location e:\firecrawl-export\services\keygw; & "C:\Program Files\Go\bin\go.exe" test -v ./...`
  - 回显摘要：
    ```text
    === RUN   TestObserveModeP1Gates
    ...（25 次 scrape 全 200 且产生 5 条 would_block；3 次 crawl 全返回 id 且产生 2 条 would_block_crawl_busy）
    --- PASS: TestObserveModeP1Gates
    === RUN   TestEnforceModeP2GatesAndRefund
    ...（501 CAPABILITY_DISABLED；IPv6 /64 21 次 RATE_1H；crawl limit=50 改写与 CRAWL_BUSY；poll failed 退款；batch urls<=10；31 次轮询 POLL_TOO_FAST）
    --- PASS: TestEnforceModeP2GatesAndRefund
    === RUN   TestGlobal5hQuotaAndUpstreamFailClosed
    ...（600 单位后触发 RATE_5H_GLOBAL；上游不可达返回 503 GATEWAY_DEGRADED）
    --- PASS: TestGlobal5hQuotaAndUpstreamFailClosed
    PASS
    ok  firecrawl-export/keygw
    ```

### 1.2 线上目标机待执行项（未部署 / 未执行）

以下需登录新加坡 SG 服务器后按顺序执行并补录真实回显：
- **P0 门禁**（`nginx -t && nginx -s reload`、`curl .../v2/crawl` 返回 200/201、`seq 11 | xargs -P11` 并发出现 503）— **未执行（本机无 nginx 与 SG 后端）**
- **P1 24 小时干跑**（`systemctl is-active keygw`、`curl 127.0.0.1:3011/healthz`、24 小时 `would_block` 占比统计）— **未执行**
- **P2 切换强管控**（`-mode enforce`、`kill -9 keygw` 验证 Nginx 返回 503 JSON 且不直连 3002、6 出口 IP 触发 `RATE_5H_GLOBAL`）— **未执行**

---

## 2. 偏差记录

| 编号 | 原提示词假定 | 仓库真实状态 | 确认后的处理方式 |
|---|---|---|---|
| D1 | 红线 5 假定 `/api/po/**` 存在 `po_demo_rpm` 限流 | 阶段三已移除 `po_demo_rpm`，改为按 `$binary_remote_addr` 的 `po_rpm`（`60r/m`）且对 demo key 返回 `403 DEMO_FORBIDDEN` | **保持现行阶段三 `/api/po` 行为不变**，不恢复 `po_demo_rpm` |
| D2 | P0 步骤 4 假定 `/v2/crawl` 与 `/v2/batch/scrape` 指向 `firecrawl_backend` | 现行配置为使异步 `jobId` 轮询不跨节点 404，指向 `firecrawl_local`（`127.0.0.1:3002`） | 在 [firecrawl.conf](file:///e:/firecrawl-export/nginx/firecrawl.conf) 中先完成向 `http://keygw` 的目标配置（若在 SG 先跑 P0 阶段，可临时将三处改为 `firecrawl_local`/`firecrawl_backend`） |
| D3 | `/v2/extract` 与 `/v2/search` 统一由网关返回 `501 CAPABILITY_DISABLED` | 原 [index.html](file:///e:/firecrawl-export/tutorial/index.html) 提示 `/v2/extract` 返回 `404 NOT_FOUND` | 已同步更新 `index.html` 第 1/10/11/13 节及 `playground.js` 提示文案为 `501 CAPABILITY_DISABLED` 与最新配额规则 |
| D4 | 阶段三与 P0 同步推进 | 当前在 Windows 本地无 `nginx`/目标机，无法在仓库内做 24 小时实机观测 | 已在本地完成 Go 源码、单测、Nginx 配置、systemd、统计脚本及文档改造；P0→P2 线上门禁待部署到 SG 目标机后按顺序补测 |

---

## 3. 24 小时干跑统计

- **状态**：**未采集（尚未部署至 SG 目标机）**。
- 上线后统计命令（满 24h 后在 SG 服务器执行）：
  ```bash
  jq -r '.event' /var/log/keygw/access.ndjson | sort | uniq -c
  ```
  若 `(would_block + would_block_crawl_busy) / total > 30%`，立即汇报数据并评估阈值，不私自放宽配额。

---

## 4. 容量小结

- **进程内存预算**：`keygw.service` 限制 `MemoryMax=64M`、`CPUQuota=50%`、`GOMAXPROCS=1`；与既有 5 个容器上限 `10.5G` + `purchase-api` `256M` 合计约 `10.82G`，处于 Oracle Cloud 2C/11G 物理内存安全范围内。
- **状态规模控制**：内存 IP 表上限 `20000` 个（LRU 淘汰），空闲超过 `5 小时` 自动清理；每 30 秒原子写 `/var/lib/keygw/state.json`，单文件体积在千级 IP 下保持 KB~数 MB 级。

---

## 5. 变更文件清单（含备份）

| 状态 | 文件路径 | 说明 |
|---|---|---|
| 新增 | [nginx/firecrawl.conf.bak.202612211613](file:///e:/firecrawl-export/nginx/firecrawl.conf.bak.202612211613) | 本轮修改前 Nginx 配置备份 |
| 修改 | [nginx/firecrawl.conf](file:///e:/firecrawl-export/nginx/firecrawl.conf) | `demo_rpm 2r/s burst=10`、`demo_conn 8`、放开 `/v2/crawl` demo 拦截、新增 `upstream keygw`、`upstream firecrawl_direct`、`@gw_degraded` 503 fail-closed |
| 新增 | [services/keygw/go.mod](file:///e:/firecrawl-export/services/keygw/go.mod)、[main.go](file:///e:/firecrawl-export/services/keygw/main.go)、[signals_unix.go](file:///e:/firecrawl-export/services/keygw/signals_unix.go)、[signals_windows.go](file:///e:/firecrawl-export/services/keygw/signals_windows.go)、[main_test.go](file:///e:/firecrawl-export/services/keygw/main_test.go) | 纯标准库 Go 配额网关与测试 |
| 新增 | [deploy/keygw.service](file:///e:/firecrawl-export/deploy/keygw.service)、[deploy/keys.example.json](file:///e:/firecrawl-export/deploy/keys.example.json) | `keygw` systemd 单元与 SHA-256 密钥配置样例 |
| 修改 | [stats/update-stats.py](file:///e:/firecrawl-export/stats/update-stats.py)、[stats/usage.json](file:///e:/firecrawl-export/stats/usage.json) | 读取 `keygw` NDJSON 生成 `by_tier` 字段（不改变 `today`/`total` 语义） |
| 修改 | [tutorial/index.html](file:///e:/firecrawl-export/tutorial/index.html)、[tutorial/js/tutorial/playground.js](file:///e:/firecrawl-export/tutorial/js/tutorial/playground.js) | 同步 20/h、600/5h、`crawl` 50 页、501/429/503 错误码与失败文案 |
| 修改 | [tools/verify/verify_refactor.mjs](file:///e:/firecrawl-export/tools/verify/verify_refactor.mjs)、[tools/verify/verify_api_contract.mjs](file:///e:/firecrawl-export/tools/verify/verify_api_contract.mjs) | 同步 `keygw` 配置检查与 `/v2/crawl` demo 放行契约 |
| 修改 | [README.md](file:///e:/firecrawl-export/README.md)、[README-deploy.md](file:///e:/firecrawl-export/README-deploy.md) | 补全“冻结契约”与 `keygw` 构建/灰度/观测部署文档 |
| 新增 | [REPORT.md](file:///e:/firecrawl-export/REPORT.md) | 本交付报告 |

---

## 6. 一页回滚手册（三条命令以内）

1. **回滚 Nginx 配置并立即恢复直连（放弃 `keygw` 流量接管）**：
   ```bash
   sudo cp /etc/nginx/sites-enabled/firecrawl.bak.<时间戳> /etc/nginx/sites-enabled/firecrawl && sudo nginx -t && sudo nginx -s reload
   ```
2. **停止 `keygw` 服务**：
   ```bash
   sudo systemctl disable --now keygw
   ```
3. **验证恢复**：
   ```bash
   curl -fsS https://firecrawl.006336.xyz/ping
   ```
