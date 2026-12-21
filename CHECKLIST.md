# 上线核验清单（SG 目标机执行签核）

## 阶段 A：部署前门禁
- [ ] `nginx/firecrawl.conf` 已替换真实正式 Key（无 `<YOUR_FORMAL_API_KEY>`）
- [ ] `/etc/keygw/keys.json` 已填入真实正式 Key SHA-256（无 `<SHA256_HEX_OF_YOUR_FORMAL_KEY>`），权限 `0600` 属主 `keygw:keygw`
- [ ] `demo` 档位 `crawl_jobs: 0`，`formal` 档位 `crawl_jobs: 1`
- [ ] `bash tools/deploy/preflight.sh` 退出码 `0`
- [ ] `nginx -T` 确认 `/v2/` 全部设置 `proxy_next_upstream off` 与 `proxy_intercept_errors off`，且 `/healthz` 未经 Nginx 暴露

## 阶段 B：P0 实机安全与可用性实测
- [ ] `demo` 提交 `/v2/crawl` 返回 `403 DEMO_CRAWL_DISABLED`（`observe`/`enforce` 下均拦截，公开最坏占槽 0 秒）
- [ ] 实测 50 页正式 `crawl` 墙钟耗时并记录；第 2 个并发 `crawl` 返回 `429 CRAWL_BUSY`
- [ ] `systemctl stop keygw` → `/v2/scrape` 返回 `503 GATEWAY_DEGRADED` + `Retry-After`；拉起后 5 秒内恢复 `200`
- [ ] `docker stop` Firecrawl 后端 → `/v2/scrape` 返回 `502 UPSTREAM_ERROR` + `requestId`（未混成 `GATEWAY_DEGRADED`）
- [ ] `/v2/search` 返回 `501 CAPABILITY_DISABLED` 且 `X-GW-Units-Consumed: 0`
- [ ] `/v2/batch/scrape` 传入 >10 条 URL 返回 `X-GW-Warning` 与 JSON `warning`
- [ ] 直连 `127.0.0.1:3011` 不带 `X-Real-IP` 返回 `400`；非 JSON / 缺 `url` 返回 `400`
- [ ] 坏 `keys.json` 执行 `kill -HUP` 后旧 Key 仍 `200`；删 Key 后立即 `401`
- [ ] `@direct` 回滚链路实测可用并已还原；`systemctl restart keygw` 窗口秒数已记录

## 阶段 C：P1 24 小时观察期门禁
- [ ] `keygw` 以 `-mode observe` 连续运行 `>= 24 小时` 且样本 `>= 500` 次 `/v2/` 请求
- [ ] `would_block` 占比 `< 1%`，无单 IP 小时超 5 次 `RATE_1H`，`RATE_5H_GLOBAL < 3 次/日`

## 阶段 D：P2 切换与观测闭环
- [ ] 切换 `-mode enforce` 后执行 `kill -9 "$(systemctl show -p MainPID --value keygw)"` 验证 `503` 与自动拉起恢复耗时
- [ ] `logrotate -f /etc/logrotate.d/keygw` 后 `keygw` 仍持续写入 NDJSON（无 NUL 空洞，已知 `copy→truncate` 毫秒窗口可能丢几行），且 `update-stats.py` 统计 `by_tier` 不含 `would_block`
- [ ] `tools/deploy/probe-health.sh` 已配置 5 分钟 cron 并记录一次真实运行输出
- [ ] `node tools/verify/verify_evidence.mjs --input ...` 全部通过并回填 `REPORT.md`
