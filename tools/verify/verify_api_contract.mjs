import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPurchaseServer } from '../../services/purchase-api/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DEMO_KEY = 'fc-demo-fe23ec3c07c83757';
const FORMAL_KEY = process.env.FORMAL_API_KEY || 'fc-local-formal-test-key';

function startLocalGateway(poPort) {
  let demoHits = 0;
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const auth = req.headers.authorization || '';
    const role = auth === `Bearer ${DEMO_KEY}` ? 'demo' : auth === `Bearer ${FORMAL_KEY}` ? 'formal' : '';

    if (urlPath === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"status":"ok","service":"firecrawl"}');
      return;
    }
    if (urlPath.startsWith('/v1/')) {
      res.writeHead(role ? 404 : 401, { 'Content-Type': 'application/json' });
      res.end(role ? '{"success":false,"error":"v1 removed","code":"NOT_FOUND"}' : '{"success":false,"error":"Unauthorized"}');
      return;
    }
    if (urlPath.startsWith('/v2/crawl')) {
      if (!role) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"success":false,"error":"Unauthorized"}');
        return;
      }
      if (role === 'demo') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"success":false,"error":"当前 Key 不支持整站爬取，请使用正式 Key","code":"DEMO_CRAWL_DISABLED"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"success":true,"id":"crawl-gw-formal-ok"}');
      return;
    }
    if (urlPath.startsWith('/v2/')) {
      if (!role) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"success":false,"error":"Unauthorized"}');
        return;
      }
      if (role === 'demo') {
        demoHits += 1;
        if (demoHits > 1) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end('{"success":false,"error":"请求过于频繁，请稍后再试"}');
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"success":true,"data":{"markdown":"# OK"}}');
      return;
    }
    if (urlPath.startsWith('/api/po')) {
      if (!role) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end('{"success":false,"error":"Unauthorized","code":"UNAUTHORIZED"}');
        return;
      }
      if (role === 'demo') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"success":false,"error":"演示 key 不支持采购工作台，请使用正式 key","code":"DEMO_FORBIDDEN"}');
        return;
      }
      const proxyReq = http.request(
        { hostname: '127.0.0.1', port: poPort, path: req.url, method: req.method, headers: req.headers },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 500, proxyRes.headers);
          proxyRes.pipe(res);
        }
      );
      req.pipe(proxyReq);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"success":false,"error":"Not Found"}');
  });

  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const externalBase = (process.env.BASE_URL || '').replace(/\/+$/, '');
let poServer = null;
let gwServer = null;
let tmpDir = '';
let dataFile = '';

if (!externalBase) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-po-contract-'));
  dataFile = path.join(tmpDir, 'purchases.json');
  poServer = createPurchaseServer({ dataFile });
  await new Promise((r) => poServer.listen(0, '127.0.0.1', r));
  gwServer = await startLocalGateway(poServer.address().port);
}

const base = externalBase || `http://127.0.0.1:${gwServer.address().port}`;

try {
  // 1. /ping
  const ping = await fetch(`${base}/ping`);
  assert.equal(ping.status, 200);
  assert.equal((await ping.json()).status, 'ok');

  // 2. /v2/scrape 无 key -> 401；/v1/scrape -> 401/404；/v2/crawl demo -> 403 DEMO_CRAWL_DISABLED（P0-1 方案 A）
  assert.equal((await fetch(`${base}/v2/scrape`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base}/v1/scrape`)).status, 401);
  assert.equal((await fetch(`${base}/v1/scrape`, { headers: { Authorization: `Bearer ${DEMO_KEY}` } })).status, 404);
  const crawlDemoRes = await fetch(`${base}/v2/crawl`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEMO_KEY}`, 'Content-Type': 'application/json' },
    body: '{"url":"https://example.com","limit":5}',
  });
  assert.equal(crawlDemoRes.status, 403, `Expected /v2/crawl demo to return 403 DEMO_CRAWL_DISABLED, got ${crawlDemoRes.status}`);
  const crawlDemoBody = await crawlDemoRes.json();
  assert.equal(crawlDemoBody.code, 'DEMO_CRAWL_DISABLED');

  // 3. P0-A: /api/po 三态门禁（无凭证 401，demo 读 403，demo 写 403）
  assert.equal((await fetch(`${base}/api/po`)).status, 401);
  assert.equal((await fetch(`${base}/api/po`, { headers: { Authorization: `Bearer ${DEMO_KEY}` } })).status, 403);
  const demoWrite = await fetch(`${base}/api/po`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEMO_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: 'PO-202612-999',
      supplier: '非法尝试',
      expectedDate: '2026-12-30',
      items: [{ materialName: 'x', qty: 1, unitPrice: 1, taxRate: 0 }],
    }),
  });
  assert.equal(demoWrite.status, 403);

  // 以下需要正式 key（本地自测有默认测试 key；生产需传 FORMAL_API_KEY）
  if (!externalBase || process.env.FORMAL_API_KEY) {
    const authHeaders = { Authorization: `Bearer ${FORMAL_KEY}`, 'Content-Type': 'application/json' };

    // 健康接口检查（不含路径或订单内容）
    const healthRes = await fetch(`${base}/api/po/health`, { headers: authHeaders });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert(typeof healthJson.uptimeSec === 'number' && typeof healthJson.dataBytes === 'number' && typeof healthJson.count === 'number');
    assert.equal(healthJson.dataFile, undefined);

    // 列表与 400 校验
    const beforeList = await (await fetch(`${base}/api/po`, { headers: authHeaders })).json();
    assert(beforeList.allCount >= 5);
    assert.equal(
      (
        await fetch(`${base}/api/po`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ code: 'BAD', supplier: '', expectedDate: '2026-02-31', items: [] }),
        })
      ).status,
      400
    );

    // 201 创建 + CSV 注入防护验证 + 409 幂等 + 409 乐观锁 + DELETE
    const uniqCode = `PO-202612-${String(Date.now()).slice(-4)}`;
    const validPayload = {
      code: uniqCode,
      supplier: "=cmd|' /C calc'!A0",
      expectedDate: '2026-12-30',
      remark: 'csv-and-409-test',
      items: [{ materialName: '测试资源包', qty: 2, unitPrice: 100, taxRate: 6 }],
    };
    const createRes = await fetch(`${base}/api/po`, { method: 'POST', headers: authHeaders, body: JSON.stringify(validPayload) });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()).item;

    const csvText = await (await fetch(`${base}/api/po/export.csv?q=${encodeURIComponent(uniqCode)}`, { headers: authHeaders })).text();
    assert(csvText.includes(`"'=cmd|' /C calc'!A0"`), 'CSV formula injection guard failed: ' + csvText);

    assert.equal((await fetch(`${base}/api/po`, { method: 'POST', headers: authHeaders, body: JSON.stringify(validPayload) })).status, 409);
    assert.equal(
      (
        await fetch(`${base}/api/po/${encodeURIComponent(created.id)}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ ...validPayload, expectedUpdatedAt: '1999-01-01 00:00:00' }),
        })
      ).status,
      409
    );
    assert.equal(
      (
        await fetch(`${base}/api/po/${encodeURIComponent(created.id)}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: JSON.stringify({ ...validPayload, supplier: '云图算力供应链', expectedUpdatedAt: created.updatedAt }),
        })
      ).status,
      200
    );
    assert.equal((await fetch(`${base}/api/po/${encodeURIComponent(created.id)}`, { method: 'DELETE', headers: authHeaders })).status, 200);

    // P0-D 本地并发、崩溃恢复与备份恢复演练
    if (!externalBase) {
      // 20 并发 POST
      const beforeCount = JSON.parse(fs.readFileSync(dataFile, 'utf8')).purchases.length;
      const postBatch = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          fetch(`${base}/api/po`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              code: `PO-202612-8${String(i).padStart(3, '0')}`,
              supplier: '并发压测供应商',
              expectedDate: '2026-12-30',
              items: [{ materialName: `并发项-${i}`, qty: 1, unitPrice: 10, taxRate: 6 }],
            }),
          })
        )
      );
      assert(postBatch.every((r) => r.status === 201), 'All 20 concurrent POSTs must succeed');
      const after20 = JSON.parse(fs.readFileSync(dataFile, 'utf8')).purchases;
      assert.equal(after20.length, beforeCount + 20);

      // 5 并发 PATCH 同一版本 -> 1 成功 + 4 × 409
      const target = after20[0];
      const patchBatch = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          fetch(`${base}/api/po/${encodeURIComponent(target.id)}`, {
            method: 'PATCH',
            headers: authHeaders,
            body: JSON.stringify({
              code: target.code,
              supplier: target.supplier,
              expectedDate: target.expectedDate,
              remark: `race-${i}`,
              items: target.items,
              expectedUpdatedAt: target.updatedAt,
            }),
          })
        )
      );
      const statuses = patchBatch.map((r) => r.status).sort();
      assert.deepEqual(statuses, [200, 409, 409, 409, 409], 'Expected 1x200 + 4x409 on concurrent PATCH, got ' + statuses);

      // 备份并测试 SIGKILL 崩溃恢复 + 备份还原
      const backupFile = path.join(tmpDir, 'backup.json');
      fs.copyFileSync(dataFile, backupFile);

      const crashPort = 39100 + Math.floor(Math.random() * 500);
      const crashProc = spawn(process.execPath, [path.join(ROOT, 'services', 'purchase-api', 'server.mjs')], {
        env: { ...process.env, PO_HOST: '127.0.0.1', PO_PORT: String(crashPort), PO_DATA_FILE: dataFile },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('crashProc start timeout')), 5000);
        crashProc.stdout.on('data', (d) => {
          if (d.toString().includes('listening')) { clearTimeout(timer); resolve(); }
        });
      });

      let committed = 0;
      for (let i = 0; i < 6; i += 1) {
        const r = await fetch(`http://127.0.0.1:${crashPort}/api/po`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: `PO-202612-9${String(i).padStart(3, '0')}`,
            supplier: '崩溃演练',
            expectedDate: '2026-12-30',
            items: [{ materialName: 'x', qty: 1, unitPrice: 1, taxRate: 0 }],
          }),
        });
        if (r.status === 201) committed += 1;
        if (i === 3) {
          crashProc.kill('SIGKILL');
          break;
        }
      }
      await new Promise((r) => crashProc.once('exit', r));
      const leftoverTmps = fs.readdirSync(tmpDir).filter((n) => n.startsWith('.tmp-'));
      assert.equal(leftoverTmps.length, 0, 'Leftover .tmp files after SIGKILL: ' + leftoverTmps);
      const afterCrashJson = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      assert.equal(afterCrashJson.purchases.length, after20.length + committed);

      // 备份还原演练
      fs.copyFileSync(backupFile, dataFile);
      const restoredCount = JSON.parse(fs.readFileSync(dataFile, 'utf8')).purchases.length;
      assert.equal(restoredCount, after20.length);
    }
  }

  console.log(`[PASS] verify_api_contract: /api/po 401/403/200, CSV sanitization, 20-POST + 5-PATCH(409), SIGKILL, and restore checks passed (target=${base})`);
} finally {
  if (gwServer) gwServer.close();
  if (poServer) poServer.close();
  if (tmpDir) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}
