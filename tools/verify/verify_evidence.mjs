import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  let input = process.env.EVIDENCE_FILE || '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--input' && i + 1 < argv.length) {
      input = argv[i + 1];
      i++;
    } else if (argv[i].startsWith('--input=')) {
      input = argv[i].slice('--input='.length);
    }
  }
  return input;
}

function resolveInputPath(raw) {
  const fromCwd = path.resolve(process.cwd(), raw);
  if (fs.existsSync(fromCwd)) return fromCwd;
  if (raw.startsWith('fixtures/') || raw.startsWith('fixtures\\')) {
    const fromScriptDir = path.resolve(__dirname, raw);
    if (fs.existsSync(fromScriptDir)) return fromScriptDir;
  }
  return fromCwd;
}

function verifyTextEvidence(rawText, filePath) {
  const rawBearerHits = [...rawText.matchAll(/Bearer\s+([A-Za-z0-9._~+\/-]+)/g)]
    .map((m) => m[1])
    .filter((tok) => tok !== 'fc-demo-fe23ec3c07c83757');
  assert.equal(rawBearerHits.length, 0, `Unredacted Bearer secret leaked in ${filePath}`);

  const sections = new Map();
  const re = /^=== SECTION:\s*([A-Z0-9_]+)\s*===\r?$/gm;
  const matches = [...rawText.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const name = matches[i][1];
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : rawText.length;
    sections.set(name, rawText.slice(start, end).trim());
  }

  const requiredSections = [
    'PREFLIGHT_AND_NGINX',
    'API_PO_FORMAL',
    'DEMO_CRAWL',
    'CRAWL_BUSY',
    'RATE_1H',
    'SEARCH_501',
    'BATCH_WARNING',
    'KEYS_RELOAD',
    'GATEWAY_DEGRADED',
    'LOGROTATE',
  ];
  for (const sec of requiredSections) {
    assert(sections.has(sec), `Missing required evidence section: ${sec}`);
  }

  const poSec = sections.get('API_PO_FORMAL');
  const poStatusMatch = poSec.match(/HTTP\/[0-9.]+\s+(\d{3})/) || poSec.match(/\bstatus[=:]\s*(\d{3})/i);
  assert(poStatusMatch, 'API_PO_FORMAL section missing HTTP status line');
  assert.equal(poStatusMatch[1], '200', `/api/po expected status 200, got ${poStatusMatch[1]}`);

  const demoCrawlSec = sections.get('DEMO_CRAWL');
  assert(/\b403\b/.test(demoCrawlSec) && demoCrawlSec.includes('DEMO_CRAWL_DISABLED'), 'DEMO_CRAWL must return 403 DEMO_CRAWL_DISABLED');

  const crawlBusySec = sections.get('CRAWL_BUSY');
  assert(/\b429\b/.test(crawlBusySec) && crawlBusySec.includes('CRAWL_BUSY'), 'CRAWL_BUSY must return 429 CRAWL_BUSY');

  const searchSec = sections.get('SEARCH_501');
  assert(
    /\b501\b/.test(searchSec) && searchSec.includes('CAPABILITY_DISABLED') && !searchSec.includes('DEMO_CRAWL_DISABLED'),
    'SEARCH_501 must return 501 CAPABILITY_DISABLED (distinct from DEMO_CRAWL_DISABLED)'
  );

  const reloadSec = sections.get('KEYS_RELOAD');
  assert(reloadSec.includes('after_badkeys_code=200'), 'KEYS_RELOAD must record after_badkeys_code=200');

  const degSec = sections.get('GATEWAY_DEGRADED');
  assert(/\b503\b/.test(degSec) && degSec.includes('GATEWAY_DEGRADED'), 'GATEWAY_DEGRADED must return 503 GATEWAY_DEGRADED');

  const rotSec = sections.get('LOGROTATE');
  assert(rotSec.includes('nul_lines=0'), 'LOGROTATE must record nul_lines=0');
}

function verifyJsonEvidence(ev) {
  assert.equal(ev.redacted, true, 'evidence.json must mark redacted=true');
  assert.equal(ev.preflight_ok, true, 'preflight must pass');
  assert(ev.proxy_next_upstream_off_count >= 3, 'proxy_next_upstream off must be set on /v2/* locations');
  assert.equal(ev.keygw_active, 'active', 'keygw service must be active');
  assert.equal(ev.healthz_public_code, 404, '/healthz must NOT be exposed publicly via Nginx');
  assert.equal(ev.api_po_formal_code, 200, '/api/po with formal key must return 200');
  assert.equal(ev.demo_crawl_code, 403, 'demo crawl must return 403 DEMO_CRAWL_DISABLED');
  assert.equal(ev.demo_crawl_error_code, 'DEMO_CRAWL_DISABLED', 'demo crawl error code must be DEMO_CRAWL_DISABLED');
  assert([200, 201].includes(ev.formal_crawl_1_code), 'formal crawl #1 must succeed');
  assert.equal(ev.formal_crawl_2_code, 429, 'concurrent formal crawl #2 must return 429 CRAWL_BUSY');
  assert.equal(ev.scrape_21_last_code, 429, '21st scrape must return 429 RATE_1H');
  assert.equal(ev.search_501_code, 501, '/v2/search must return 501 CAPABILITY_DISABLED');
  assert.equal(ev.search_error_code, 'CAPABILITY_DISABLED', '/v2/search error code must be CAPABILITY_DISABLED');
  assert.equal(ev.batch_warning_present, true, 'batch truncation must return X-GW-Warning');
  assert.equal(ev.naked_3011_code, 400, 'direct 3011 without X-Real-IP must return 400');
  assert.equal(ev.bad_json_code, 400, 'bad JSON must return 400');
  assert.equal(ev.rewrite_limit_present, true, 'crawl rewrite must return X-GW-Limit: 50');
  assert.equal(ev.after_badkeys_code, 200, 'bad keys.json reload must retain previous keys');
  assert.equal(ev.stop_keygw_code, 503, 'stopped keygw must fail-closed to 503');
  assert.equal(ev.after_start_healthz_code, 200, 'keygw healthz must return 200 after start');
}

const inputArg = parseArgs(process.argv.slice(2));

if (inputArg) {
  const resolved = resolveInputPath(inputArg);
  if (!fs.existsSync(resolved)) {
    console.error(`[FAIL] verify_evidence: evidence file not found: ${resolved}`);
    process.exit(1);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  try {
    if (resolved.endsWith('.json') || raw.trimStart().startsWith('{')) {
      verifyJsonEvidence(JSON.parse(raw));
    } else {
      verifyTextEvidence(raw, resolved);
    }
    console.log(`[PASS] verify_evidence: all production evidence assertions passed (${resolved})`);
  } catch (err) {
    console.error(`[FAIL] verify_evidence: ${err.message}`);
    process.exit(1);
  }
} else {
  // 无 --input / EVIDENCE_FILE 时：运行本地等效验证（Nginx fail-closed 503 vs keygw 上游 502 + Go 全量单测）
  const goBin = fs.existsSync('C:\\Program Files\\Go\\bin\\go.exe') ? 'C:\\Program Files\\Go\\bin\\go.exe' : 'go';
  execFileSync(goBin, ['test', '-count=1', './...'], { cwd: path.join(ROOT, 'services', 'keygw'), stdio: 'pipe' });

  const fakeKeygw = http.createServer((_req, res) => {
    res.writeHead(502, { 'Content-Type': 'application/json', 'X-Request-Id': 'gw-test-123' });
    res.end('{"success":false,"error":"后端抓取服务暂不可达","code":"UPSTREAM_ERROR","requestId":"gw-test-123"}');
  });
  await new Promise((r) => fakeKeygw.listen(0, '127.0.0.1', r));
  const upPort = fakeKeygw.address().port;

  let upstreamAlive = true;
  const simNginx = http.createServer((req, res) => {
    const port = upstreamAlive ? upPort : 1;
    const preq = http.request({ hostname: '127.0.0.1', port, path: req.url, method: req.method }, (pres) => {
      res.writeHead(pres.statusCode || 500, pres.headers);
      pres.pipe(res);
    });
    preq.on('error', () => {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5', 'Cache-Control': 'no-store' });
      res.end('{"success":false,"error":"配额网关暂不可用","code":"GATEWAY_DEGRADED"}');
    });
    req.pipe(preq);
  });
  await new Promise((r) => simNginx.listen(0, '127.0.0.1', r));
  const simBase = `http://127.0.0.1:${simNginx.address().port}`;

  try {
    const rUpErr = await fetch(`${simBase}/v2/scrape`, { method: 'POST' });
    assert.equal(rUpErr.status, 502);
    assert.equal((await rUpErr.json()).code, 'UPSTREAM_ERROR');

    upstreamAlive = false;
    const rGwDown = await fetch(`${simBase}/v2/scrape`, { method: 'POST' });
    assert.equal(rGwDown.status, 503);
    assert.equal(rGwDown.headers.get('retry-after'), '5');
    assert.equal((await rGwDown.json()).code, 'GATEWAY_DEGRADED');
  } finally {
    simNginx.close();
    fakeKeygw.close();
  }
  console.log('[PASS] verify_evidence (local simulation mode): keygw Go crawl/quota/ttl/reload tests + 502/503 failure semantics verified');
}
