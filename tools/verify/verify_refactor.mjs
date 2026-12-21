import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TUTORIAL = path.join(ROOT, 'tutorial');

function walkJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

const jsFiles = [
  ...walkJs(path.join(TUTORIAL, 'js')),
  path.join(ROOT, 'services', 'purchase-api', 'server.mjs'),
];
for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
}
console.log(`[PASS] node --check passed for all ${jsFiles.length} JS/MJS modules`);

const expectedCssTutorial = [
  './css/variables.css',
  './css/base.css',
  './css/layout.css',
  './css/components.css',
  './css/pages/tutorial.css',
  './css/utilities.css',
  './css/responsive.css',
];
const expectedCssPurchase = [
  '../css/variables.css',
  '../css/base.css',
  '../css/layout.css',
  '../css/components.css',
  '../css/pages/purchase.css',
  '../css/utilities.css',
  '../css/responsive.css',
];

function auditHtml(relPath, expectedCss, expectedModule) {
  const full = path.join(TUTORIAL, relPath);
  const html = fs.readFileSync(full, 'utf8');
  assert(!/<style[\s>]/i.test(html), `${relPath} must not contain <style>`);
  assert(!/\sstyle="/i.test(html), `${relPath} must not contain inline style="..."`);
  assert(!/\son(click|input|keydown|change|submit)=/i.test(html), `${relPath} must not contain inline event attributes`);

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1, `${relPath} must have exactly 1 <script> module entry`);
  assert(scriptTags[0][1].includes('type="module"'), `${relPath} script must be type="module"`);
  assert(scriptTags[0][1].includes(`src="${expectedModule}"`), `${relPath} script src mismatch`);
  assert.equal(scriptTags[0][2].trim(), '', `${relPath} must not contain inline script body`);

  const cssHrefs = [...html.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)">/gi)].map((m) => m[1]);
  assert.deepEqual(cssHrefs, expectedCss, `${relPath} CSS load order mismatch`);

  const baseDir = path.dirname(full);
  for (const ref of [...cssHrefs, expectedModule]) {
    assert(fs.existsSync(path.resolve(baseDir, ref)), `Missing referenced file ${ref} in ${relPath}`);
  }
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of html.matchAll(/\bhref="#([^"]+)"/g)) {
    assert(ids.has(m[1]), `Broken anchor #${m[1]} in ${relPath}`);
  }
}

auditHtml('index.html', expectedCssTutorial, './js/main.js');
auditHtml('pages/purchase.html', expectedCssPurchase, '../js/main.js');

// P1 与 P1-E 隔离及 robots.txt 检查（_backup/ 位于 .gitignore，仅在存在本地备份目录时核验）
assert(!fs.existsSync(path.join(TUTORIAL, 'index.legacy.html')), 'index.legacy.html must not remain in tutorial/');
if (fs.existsSync(path.join(ROOT, '_backup'))) {
  assert(fs.existsSync(path.join(ROOT, '_backup', 'tutorial', 'index.legacy.html')), 'Missing _backup/tutorial/index.legacy.html');
}
const robots = fs.readFileSync(path.join(TUTORIAL, 'robots.txt'), 'utf8');
assert(robots.includes('Disallow: /pages/') && robots.includes('Disallow: /api/'), 'robots.txt missing /pages/ or /api/ disallow');

// P0-A 采购前端零硬编码凭证检查（含 common/）
for (const dir of [path.join(TUTORIAL, 'js', 'purchase'), path.join(TUTORIAL, 'js', 'common')]) {
  for (const file of walkJs(dir)) {
    const src = fs.readFileSync(file, 'utf8');
    assert(!/DEMO_KEY|fc-demo-fe23ec3c07c83757/.test(src), `Hardcoded demo credential found in ${file}`);
  }
}

// Nginx 与 systemd 配置静态检查（适配 Stage-4 生产 nginx 与 Docker 化 purchase-api，同时兼容 keygw 模式）
const nginxConf = fs.readFileSync(path.join(ROOT, 'nginx', 'firecrawl.conf'), 'utf8');
for (const token of [
  'location = /index.legacy.html',
  'location ^~ /components/',
  'location ^~ /assets/data/',
  'location ^~ /pages/',
  'X-Robots-Tag "noindex, nofollow"',
  'root /opt/firecrawl/tutorial/current;',
  'zone=po_rpm:10m',
  'upstream purchase_backend',
  'gzip on;',
  'Content-Security-Policy',
  'Permissions-Policy',
  'location ^~ /api/po',
]) {
  assert(nginxConf.includes(token), `nginx/firecrawl.conf missing ${token}`);
}
const hasKeygwMode = nginxConf.includes('upstream keygw') && nginxConf.includes('location @gw_degraded');
const hasStage4DualBackend =
  nginxConf.includes('upstream firecrawl_backend') &&
  nginxConf.includes('upstream firecrawl_local') &&
  nginxConf.includes('HTTPS_REQUIRED');
assert(
  hasKeygwMode || hasStage4DualBackend,
  'nginx/firecrawl.conf must define either keygw gateway mode or Stage-4 dual-backend + HTTPS_REQUIRED'
);
assert(!nginxConf.includes('location = /healthz'), 'keygw /healthz must not be exposed through Nginx');
assert(!nginxConf.includes('po_demo_rpm'), 'Stale po_demo_rpm must be removed from nginx/firecrawl.conf');
assert(!nginxConf.includes('Access-Control-Allow-Origin'), 'CORS headers must not be present in nginx/firecrawl.conf');

const unit = fs.readFileSync(path.join(ROOT, 'deploy', 'purchase-api.service'), 'utf8');
for (const token of ['NoNewPrivileges=true', 'ProtectSystem=strict', 'PrivateTmp=true', 'MemoryMax=', 'ReadWritePaths=']) {
  assert(unit.includes(token), `purchase-api.service missing ${token}`);
}
const composePath = path.join(ROOT, 'deploy', 'purchase-api', 'docker-compose.yml');
if (fs.existsSync(composePath)) {
  const compose = fs.readFileSync(composePath, 'utf8');
  for (const token of ['read_only: true', 'no-new-privileges:true', '127.0.0.1:3010:3010']) {
    assert(compose.includes(token), `docker-compose.yml missing ${token}`);
  }
}

const keygwUnit = fs.readFileSync(path.join(ROOT, 'deploy', 'keygw.service'), 'utf8');
for (const token of ['User=keygw', 'GOMAXPROCS=1', 'MemoryMax=64M', 'CPUQuota=50%']) {
  assert(keygwUnit.includes(token), `keygw.service missing ${token}`);
}
const keysSample = JSON.parse(fs.readFileSync(path.join(ROOT, 'deploy', 'keys.example.json'), 'utf8'));
assert(Array.isArray(keysSample) && keysSample.length >= 2 && keysSample[0].sha256.length === 64 && keysSample[0].crawl_jobs === 0, 'keys.example.json invalid (demo crawl_jobs must be 0)');

const sampleSeedJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'services', 'purchase-api', 'data', 'purchases.sample.json'), 'utf8'));
assert(sampleSeedJson && Array.isArray(sampleSeedJson.purchases), 'purchases.sample.json must contain { purchases: [...] }');
const localSeedPath = path.join(ROOT, 'services', 'purchase-api', 'data', 'purchases.json');
if (fs.existsSync(localSeedPath)) {
  const seedJson = JSON.parse(fs.readFileSync(localSeedPath, 'utf8'));
  assert(seedJson && Array.isArray(seedJson.purchases), 'purchases.json must contain { purchases: [...] }');
}

const baseCss = fs.readFileSync(path.join(TUTORIAL, 'css/base.css'), 'utf8');
assert(!/^\s*(table|th|td)\b/m.test(baseCss), 'base.css must not style bare table/th/td');
for (const file of walkJs(path.join(TUTORIAL, 'js'))) {
  const src = fs.readFileSync(file, 'utf8');
  assert(!/window\.(DEFAULT_ENDPOINT|DEMO_KEY|copyCode|switchTab|tryScrape|filterDocs)\s*=/.test(src), `Global pollution in ${file}`);
}

// requestJSON & 校验单元测试
globalThis.window = { location: { protocol: 'https:', hostname: 'firecrawl.006336.xyz', origin: 'https://firecrawl.006336.xyz' } };
const { requestJSON, RequestError } = await import(pathToFileURL(path.join(TUTORIAL, 'js/common/request.js')).href);
const { validatePurchaseForm } = await import(pathToFileURL(path.join(TUTORIAL, 'js/purchase/purchase-validation.js')).href);
const { sanitizeCsvCell } = await import(pathToFileURL(path.join(ROOT, 'services/purchase-api/server.mjs')).href);

globalThis.fetch = async () => new Response('<html>502</html>', { status: 502 });
await assert.rejects(() => requestJSON('/v2/scrape'), (e) => e instanceof RequestError && e.status === 502);

globalThis.fetch = async () => new Response('bad-json', { status: 200 });
await assert.rejects(() => requestJSON('/stats'), (e) => e instanceof RequestError && e.code === 'INVALID_JSON');

globalThis.fetch = (_u, { signal }) =>
  new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))));
await assert.rejects(() => requestJSON('/v2/scrape', { timeoutMs: 20 }), (e) => e instanceof RequestError && e.code === 'TIMEOUT');

assert.equal(validatePurchaseForm({ code: 'BAD', supplier: '', expectedDate: '2026-02-31', items: [] }).valid, false);
assert.equal(
  validatePurchaseForm({
    code: 'PO-202612-099',
    supplier: '云图算力供应链',
    expectedDate: '2026-12-30',
    items: [{ materialName: 'SSD', qty: 2, unitPrice: 500, taxRate: 13 }],
  }).valid,
  true
);
assert.equal(sanitizeCsvCell("=cmd|' /C calc'!A0"), `"'=cmd|' /C calc'!A0"`);

console.log('[PASS] verify_refactor: all static, zero-demo-fallback, Nginx/systemd, CSV sanitization, and validation checks passed');
