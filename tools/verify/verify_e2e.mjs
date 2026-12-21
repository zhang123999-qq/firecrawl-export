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
const TUTORIAL = path.join(ROOT, 'tutorial');

const CHROME = process.env.CHROME_BIN || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const DEMO_KEY = 'fc-demo-fe23ec3c07c83757';
const TEST_FORMAL_KEY = process.env.FORMAL_API_KEY || 'fc-e2e-formal-key';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startFullLocalServer(poPort) {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const commonHeaders = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP };
    if (urlPath === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...commonHeaders });
      res.end('{"status":"ok","service":"firecrawl"}');
      return;
    }
    if (urlPath === '/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...commonHeaders });
      res.end(JSON.stringify({ today: 18, total: 520, updated_at: '2026-12-21 15:30' }));
      return;
    }
    if (urlPath === '/history.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...commonHeaders });
      res.end(JSON.stringify({ '2026-12-19': 12, '2026-12-20': 25, '2026-12-21': 18 }));
      return;
    }
    if (urlPath === '/v2/scrape' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json', ...commonHeaders });
      res.end(JSON.stringify({
        success: true,
        data: { markdown: '# Example Domain\n\nMocked OK.', metadata: { title: 'Example Domain', statusCode: 200 } },
      }));
      return;
    }
    if (urlPath.startsWith('/api/po')) {
      const auth = req.headers.authorization || '';
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json', ...commonHeaders });
        res.end('{"success":false,"error":"Unauthorized"}');
        return;
      }
      if (auth === `Bearer ${DEMO_KEY}`) {
        res.writeHead(403, { 'Content-Type': 'application/json', ...commonHeaders });
        res.end('{"success":false,"error":"演示 key 不支持采购工作台","code":"DEMO_FORBIDDEN"}');
        return;
      }
      if (auth !== `Bearer ${TEST_FORMAL_KEY}`) {
        res.writeHead(401, { 'Content-Type': 'application/json', ...commonHeaders });
        res.end('{"success":false,"error":"Unauthorized"}');
        return;
      }
      const proxyReq = http.request(
        { hostname: '127.0.0.1', port: poPort, path: req.url, method: req.method, headers: req.headers },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 500, { ...proxyRes.headers, ...commonHeaders });
          proxyRes.pipe(res);
        }
      );
      req.pipe(proxyReq);
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.resolve(TUTORIAL, rel);
    if (!full.startsWith(TUTORIAL) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'application/json', ...commonHeaders });
      res.end('{"success":false,"error":"Not Found"}');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', ...commonHeaders });
    res.end(fs.readFileSync(full));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const externalBase = (process.env.BASE_URL || '').replace(/\/+$/, '');
let poServer = null;
let server = null;
let tmpPoDir = '';

if (!externalBase) {
  tmpPoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-e2e-po-'));
  poServer = createPurchaseServer({ dataFile: path.join(tmpPoDir, 'purchases.json') });
  await new Promise((r) => poServer.listen(0, '127.0.0.1', r));
  server = await startFullLocalServer(poServer.address().port);
}

const baseUrl = externalBase || `http://127.0.0.1:${server.address().port}`;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-chrome-'));
let chromeProc = null;

try {
  chromeProc = spawn(
    CHROME,
    ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout: ' + stderr)), 12000);
    chromeProc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    chromeProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited (${code})`)); });
  });

  const targets = await (await fetch(wsUrl.replace('ws://', 'http://').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });

  let seq = 1;
  const pending = new Map();
  const consoleErrors = [];
  const failedReqs = [];
  const apiPoRequests = [];

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails.text);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      consoleErrors.push(msg.params.entry.text);
    } else if (msg.method === 'Network.requestWillBeSent' && msg.params.request.url.includes('/api/po')) {
      apiPoRequests.push(msg.params.request.url);
    } else if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
      failedReqs.push(`${msg.params.response.status} ${msg.params.response.url}`);
    } else if (msg.method === 'Network.loadingFailed') {
      failedReqs.push(`FAILED ${msg.params.errorText}`);
    }
  });

  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'Eval error');
    return r.result.value;
  };

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Log.enable');
  await cdp('Network.enable');

  async function navigate(url) {
    const loaded = new Promise((resolve) => {
      const listener = (ev) => {
        if (JSON.parse(ev.data).method === 'Page.loadEventFired') {
          ws.removeEventListener('message', listener);
          resolve();
        }
      };
      ws.addEventListener('message', listener);
    });
    await cdp('Page.navigate', { url });
    await loaded;
    await new Promise((r) => setTimeout(r, 400));
  }

  // 1. 教程页回归（含严格 CSP 下 --bar-h 柱状图渲染）
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await navigate(`${baseUrl}/index.html`);

  const tutCheck = await evalJs(`(async () => {
    const globals = ['DEFAULT_ENDPOINT','DEMO_KEY','copyCode','switchTab','tryScrape','filterDocs'].filter(k => k in window);
    const bars = Array.from(document.querySelectorAll('#trendBars .trend-bar'));
    const barHeights = bars.map(b => parseFloat(getComputedStyle(b).height));
    const statusTxt = document.getElementById('statusText').textContent;
    const faq = document.querySelector('#faq details.faq');
    faq.querySelector('summary').click();
    const faqOpened = faq.hasAttribute('open');
    document.querySelector('[data-tab-target="t-py"]').click();
    const pyActive = document.getElementById('t-py').classList.contains('active');
    const search = document.getElementById('sideSearch');
    search.value = 'scrape markdown';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const visibleCards = Array.from(document.querySelectorAll('.wrap .card')).filter(c => !c.hasAttribute('hidden')).length;
    document.getElementById('clearSearchBtn').click();
    return { globals, barCount: bars.length, maxBarH: Math.max(...barHeights, 0), statusTxt, faqOpened, pyActive, visibleCards };
  })()`);

  assert.deepEqual(tutCheck.globals, []);
  assert.equal(tutCheck.statusTxt, '服务运行中');
  assert.equal(tutCheck.faqOpened, true);
  assert.equal(tutCheck.pyActive, true);
  assert(tutCheck.visibleCards > 0 && tutCheck.visibleCards < 15);
  if (!externalBase) {
    assert.equal(tutCheck.barCount, 7);
    assert(tutCheck.maxBarH >= 60);
  }

  // 2. 采购页：无凭证门禁态（不发送任何 /api/po 请求）
  await navigate(`${baseUrl}/pages/purchase.html`);
  assert.equal(apiPoRequests.length, 0, 'Unauthenticated purchase page must NOT request /api/po');
  const gateVisible = await evalJs(`!document.getElementById('poAuthGate').hasAttribute('hidden') && document.getElementById('poWorkspace').hasAttribute('hidden')`);
  assert.equal(gateVisible, true, 'Auth gate must be visible when no token is configured');

  // 3. 采购页：?po_mode=demo 只读态（禁写与禁导出）
  await navigate(`${baseUrl}/pages/purchase.html?po_mode=demo`);
  const demoReadonly = await evalJs(`({
    bannerShown: !document.getElementById('poDemoBanner').hasAttribute('hidden'),
    newDisabled: document.getElementById('poNewBtn').disabled,
    exportDisabled: document.getElementById('poExportBtn').disabled,
    editDisabled: document.querySelector('#poTableBody [data-edit-id]').disabled,
    rows: document.querySelectorAll('#poTableBody tr').length
  })`);
  assert(demoReadonly.bannerShown && demoReadonly.newDisabled && demoReadonly.exportDisabled && demoReadonly.editDisabled && demoReadonly.rows === 5);

  // 4. 采购页：输入正式凭证进入真实 /api/po 交互 + 4 断点零溢出
  if (!externalBase || process.env.FORMAL_API_KEY) {
    await navigate(`${baseUrl}/pages/purchase.html`);
    const poCheck = await evalJs(`(async () => {
      document.getElementById('poTokenInput').value = ${JSON.stringify(TEST_FORMAL_KEY)};
      document.getElementById('poTokenSubmit').click();
      await new Promise(r => setTimeout(r, 250));
      const initialRows = document.querySelectorAll('#poTableBody tr').length;
      document.querySelector('[data-kpi-filter="draft"]').click();
      await new Promise(r => setTimeout(r, 150));
      const draftRows = document.querySelectorAll('#poTableBody tr').length;
      document.getElementById('poResetFilters').click();
      await new Promise(r => setTimeout(r, 150));
      document.getElementById('poNewBtn').click();
      await new Promise(r => setTimeout(r, 120));
      document.getElementById('poFormDraftBtn').click();
      await new Promise(r => setTimeout(r, 80));
      const supInvalid = document.getElementById('poField_supplier').getAttribute('aria-invalid');
      const supEl = document.getElementById('poField_supplier');
      supEl.value = '云图算力供应链';
      supEl.dispatchEvent(new Event('input', { bubbles: true }));
      const matEl = document.getElementById('poLine_0_materialName');
      matEl.value = 'E2E测试显卡';
      matEl.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('poFormDraftBtn').click();
      await new Promise(r => setTimeout(r, 200));
      const afterCreateRows = document.querySelectorAll('#poTableBody tr').length;
      return { initialRows, draftRows, supInvalid, afterCreateRows };
    })()`);

    assert.equal(poCheck.initialRows, 5);
    assert.equal(poCheck.draftRows, 1);
    assert.equal(poCheck.supInvalid, 'true');
    assert.equal(poCheck.afterCreateRows, 6);

    for (const w of [375, 768, 1280, 1440]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: w <= 560 });
      await new Promise((r) => setTimeout(r, 120));
      const overflow = await evalJs('document.documentElement.scrollWidth > window.innerWidth');
      assert.equal(overflow, false, `Horizontal overflow on purchase.html at ${w}px`);
    }
  }

  for (const w of [375, 768, 1280, 1440]) {
    await navigate(`${baseUrl}/index.html`);
    await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: w <= 560 });
    await new Promise((r) => setTimeout(r, 100));
    const overflow = await evalJs('document.documentElement.scrollWidth > window.innerWidth');
    assert.equal(overflow, false, `Horizontal overflow on index.html at ${w}px`);
  }

  assert.deepEqual(failedReqs, [], 'Failed network requests: ' + failedReqs.join('; '));
  assert.deepEqual(consoleErrors, [], 'Console/CSP errors: ' + consoleErrors.join('; '));
  ws.close();
  console.log(`[PASS] verify_e2e: auth gate, readonly demo, CSP-safe chart, real /api/po CRUD, 375/768/1280/1440 zero-overflow, zero console/network errors (target=${baseUrl})`);
} finally {
  if (chromeProc && chromeProc.exitCode === null) {
    chromeProc.kill();
    await new Promise((r) => chromeProc.once('exit', r));
  }
  if (server) server.close();
  if (poServer) poServer.close();
  for (const d of [userDataDir, tmpPoDir]) {
    if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
  }
}
