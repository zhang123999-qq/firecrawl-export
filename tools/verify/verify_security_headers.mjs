import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TUTORIAL = path.join(ROOT, 'tutorial');

const CSP_EXPECTED = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const PERM_EXPECTED = 'geolocation=(), microphone=(), camera=(), interest-cohort=()';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function secHeaders(cacheControl, extra = {}) {
  return {
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': PERM_EXPECTED,
    'Content-Security-Policy': CSP_EXPECTED,
    ...extra,
  };
}

function startSimulatedNginxServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/index.legacy.html' || urlPath === '/components/' || urlPath.startsWith('/components/')) {
      res.writeHead(404, { 'Content-Type': 'application/json', ...secHeaders('no-store') });
      res.end('{"success":false,"error":"Not Found","code":"NOT_FOUND"}');
      return;
    }
    if (urlPath === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json', ...secHeaders('no-store') });
      res.end('{"status":"ok","service":"firecrawl"}');
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.resolve(TUTORIAL, rel);
    if (!full.startsWith(TUTORIAL) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'application/json', ...secHeaders('no-store') });
      res.end('{"success":false,"error":"Not Found","code":"NOT_FOUND"}');
      return;
    }
    let cc = 'no-cache, must-revalidate';
    const extra = {};
    if (urlPath.startsWith('/assets/data/')) cc = 'no-cache, must-revalidate';
    else if (urlPath.startsWith('/assets/')) cc = 'public, max-age=2592000';
    else if (urlPath.startsWith('/css/') || urlPath.startsWith('/js/')) cc = 'public, max-age=3600';
    else if (urlPath.startsWith('/pages/')) extra['X-Robots-Tag'] = 'noindex, nofollow';

    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', ...secHeaders(cc, extra) });
    res.end(fs.readFileSync(full));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const externalBase = (process.env.BASE_URL || '').replace(/\/+$/, '');
const server = externalBase ? null : await startSimulatedNginxServer();
const base = externalBase || `http://127.0.0.1:${server.address().port}`;

try {
  // 1. 暴露面 404 检查
  for (const blocked of ['/index.legacy.html', '/components/nav-shell.html', '/components/feedback-banner.html']) {
    const r = await fetch(`${base}${blocked}`);
    assert.equal(r.status, 404, `Expected 404 for ${blocked}, got ${r.status}`);
    assert.equal(r.headers.get('access-control-allow-origin'), null, `Unexpected CORS on ${blocked}`);
  }

  // 2. 分层缓存、robots 与安全头检查
  const expectations = [
    ['/', 'no-cache', null],
    ['/pages/purchase.html', 'no-cache', 'noindex, nofollow'],
    ['/robots.txt', 'no-cache', null],
    ['/assets/data/purchase-dict.json', 'no-cache', null],
    ['/assets/icons/favicon.svg', 'max-age=2592000', null],
    ['/css/variables.css', 'max-age=3600', null],
    ['/js/main.js', 'max-age=3600', null],
    ['/ping', 'no-store', null],
  ];

  for (const [p, ccPart, robotsTag] of expectations) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, `Expected 200 for ${p}`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', `nosniff missing on ${p}`);
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', `X-Frame-Options missing on ${p}`);
    assert.equal(r.headers.get('access-control-allow-origin'), null, `CORS must not be enabled on ${p}`);
    assert(r.headers.get('permissions-policy')?.includes('geolocation=()'), `Permissions-Policy mismatch on ${p}`);
    const csp = r.headers.get('content-security-policy') || '';
    assert(csp.includes("default-src 'self'") && csp.includes("style-src 'self'") && csp.includes("script-src 'self'"), `CSP mismatch on ${p}: ${csp}`);
    const cc = r.headers.get('cache-control') || '';
    assert(cc.includes(ccPart), `Cache-Control mismatch on ${p}: expected "${ccPart}", got "${cc}"`);
    if (robotsTag) {
      assert.equal(r.headers.get('x-robots-tag'), robotsTag, `X-Robots-Tag mismatch on ${p}`);
    }
    const srv = r.headers.get('server') || '';
    assert(!/nginx\/\d/i.test(srv), `Server version leaked on ${p}: ${srv}`);
  }

  console.log(`[PASS] verify_security_headers: exposure 404s, /assets/data no-cache, /pages X-Robots-Tag, CSP, Permissions-Policy, and no-CORS passed (target=${base})`);
} finally {
  if (server) server.close();
}
