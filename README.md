# firecrawl.006336.xyz 网页源码与配置导出

导出时间：2026-12-21（Asia/Shanghai）
来源：新加坡 SG 服务器实地只读复制，已完成模块化前端拆分、采购工作台、配额网关 `keygw` 与生产安全加固。

## 文件清单

| 文件 / 目录 | 说明 |
|---|---|
| `tutorial/index.html`、`tutorial/css/`、`tutorial/js/`、`tutorial/pages/purchase.html` | 拆分为分层 CSS + 原生 ES Modules 的教程页与采购工作台（含 `robots.txt`、`favicon.svg`） |
| `nginx/firecrawl.conf` | Nginx 网关配置（单 `server` 块监听 80/443、Cloudflare `realip`、CSP/安全头、分层缓存、`/api/po` 与 `/v2/` 反代 `keygw`） |
| `services/keygw/` | 纯 Go 标准库配额网关（`127.0.0.1:3011 -> 127.0.0.1:3002`，双滚动窗口配额、并发/任务信号量、请求体改写、NDJSON 日志） |
| `services/purchase-api/` | 采购工作台最小后端（`127.0.0.1:3010`，原子 JSON 落盘、CSV 防注入、幂等与乐观锁 `409`） |
| `stats/update-stats.py`、`stats/usage.json`、`stats/history.json` | 幂等日志统计脚本；`usage.json`/`history.json` 为入库初始空 seed（`0`/`{}`），线上由定时任务周期性覆盖 |
| `deploy/docker-compose.yaml`、`deploy/.env.example`、`deploy/keygw.service`、`deploy/keys.example.json`、`deploy/purchase-api.service`、`deploy/logrotate-firecrawl` | 容器编排、systemd 服务单元与日志轮转配置 |
| `tools/deploy/`、`tools/verify/` | 上线硬门禁 `preflight.sh`、原子发布、备份脚本及自动化验收套件 |
| `_backup/tutorial/index.legacy.html` | 拆分前旧单文件归档备份（已移出公开根目录） |
| `README-deploy.md`、`REPORT.md` | 生产部署指南与配额网关改造交付报告 |

## 冻结契约

- **鉴权与双层限流**：
  - **正式 Key**：`/v2/` 配额不受限，`<YOUR_FORMAL_API_KEY>` 仅在部署时写入服务器 Nginx `map` 及 `/etc/keygw/keys.json`（`sha256` 形式）。
    - **公开演示 Key**（`fc-demo-****`）：
      - 单 IP 小时配额：**20** 计费单位 / 滚动 60 分钟（IPv6 按 `/64` 聚合）；
      - 全站 5 小时配额：**600** 计费单位 / 滚动 300 分钟；
      - 计费单位：`POST /v2/scrape = 1`、`POST /v2/map = 1`、`POST /v2/batch/scrape = 3`（`urls > 10` 截断并显式返回 `warning` 与 `X-GW-Warning`）、`POST /v2/crawl`（仅正式 Key 可用，体验 Key 返回 `403 DEMO_CRAWL_DISABLED`，`crawl ≤ 50 页，消耗 5 单位`、`maxDiscoveryDepth <= 3`、`maxConcurrency <= 3`、`ignoreQueryParameters = true`，`-job-ttl` 默认 `30m`）；
      - 同步并发：单 IP `6`、全局 `6`；异步在跑任务：`crawl` 全局 `1`、`batch/scrape` 全局 `1`；状态轮询限 `30 次/分钟/IP`；任务 `failed`/`cancelled` 自动退还单位；
      - 未启用能力：`POST /v2/search`（未配置 `SEARXNG_URL`）与 `POST /v2/extract`（未配置 `OPENAI_API_KEY`）直接返回 `501 CAPABILITY_DISABLED`，消耗 `0` 单位（`403`/`501` 能力门在 `observe` 与 `enforce` 模式下均强制拦截）；
      - 故障语义分离：`keygw` 失联由 Nginx 返回 `503 GATEWAY_DEGRADED` JSON（fail-closed，绝不直连 `3002`）；`keygw` 存活但后端 `3002` 异常返回 `502 UPSTREAM_ERROR`（含 `requestId`）；
      - Nginx 侧仅做 `2r/s burst=10` 防洪与 `demo_conn 8` 并发兜底（不构成额度），显式设置 `proxy_next_upstream off` 与 `proxy_intercept_errors off`。
- **路由与内网隔离**：
  - `/v1/` 已下线：未鉴权返回 `401`，已鉴权返回 `404`；
  - `/api/po` 反代 `127.0.0.1:3010`，仅正式 Key 可用（demo Key 返回 `403 DEMO_FORBIDDEN`，按真实 IP `po_rpm 60r/m` 限流）；
  - Firecrawl API 仅监听 `127.0.0.1:3002`，数据库密码经 `deploy/.env` 的 `POSTGRES_PASSWORD` 注入；
  - `/index.legacy.html` 与 `/components/` 精确返回 `404`，`/pages/` 附带 `X-Robots-Tag: noindex, nofollow`。

## 仓库与脱敏说明

- **提交作者说明**：本仓库初始提交作者为发布机器人 `firecrawl-release <0+firecrawl-release@users.noreply.github.com>`（非个人账号，GitHub 不做个人归属；如需归属个人 GitHub 账号，请在首次推送前重写历史作者）。
- 仓库内不含正式 API Key 明文（配置为 `<YOUR_FORMAL_API_KEY>` 或 `<SHA256_HEX_OF_YOUR_FORMAL_KEY>`）、TLS 私钥、服务器真实 `.env` 及线上统计数据。
- 详细部署、门禁、备份与回滚命令见 [README-deploy.md](file:///e:/firecrawl-export/README-deploy.md) 与 [REPORT.md](file:///e:/firecrawl-export/REPORT.md)。
