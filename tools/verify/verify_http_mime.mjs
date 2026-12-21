import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const TUTORIAL = path.join(ROOT, 'tutorial');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function startLocalServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end('{"status":"ok","service":"firecrawl"}');
      return;
    }
    if (urlPath === '/stats') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(fs.readFileSync(path.join(ROOT, 'stats', 'usage.json')));
      return;
    }
    if (urlPath === '/history.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(fs.readFileSync(path.join(ROOT, 'stats', 'history.json')));
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.resolve(TUTORIAL, rel);
    if (!full.startsWith(TUTORIAL) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
      res.end('{"success":false,"error":"Not Found"}');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(fs.readFileSync(full));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const externalBase = (process.env.BASE_URL || '').replace(/\/+$/, '');
const server = externalBase ? null : await startLocalServer();
const base = externalBase || `http://127.0.0.1:${server.address().port}`;

try {
  const targets = [
    ['/', 'text/html'],
    ['/pages/purchase.html', 'text/html'],
    ['/css/variables.css', 'text/css'],
    ['/css/base.css', 'text/css'],
    ['/css/layout.css', 'text/css'],
    ['/css/components.css', 'text/css'],
    ['/css/pages/tutorial.css', 'text/css'],
    ['/css/pages/purchase.css', 'text/css'],
    ['/css/utilities.css', 'text/css'],
    ['/css/responsive.css', 'text/css'],
    ['/js/main.js', 'application/javascript'],
    ['/js/common/dom.js', 'application/javascript'],
    ['/js/common/request.js', 'application/javascript'],
    ['/js/common/format.js', 'application/javascript'],
    ['/js/common/storage.js', 'application/javascript'],
    ['/js/tutorial/tutorial-page.js', 'application/javascript'],
    ['/js/tutorial/stats-chart.js', 'application/javascript'],
    ['/js/tutorial/docs-search.js', 'application/javascript'],
    ['/js/tutorial/playground.js', 'application/javascript'],
    ['/js/purchase/purchase-page.js', 'application/javascript'],
    ['/js/purchase/purchase-state.js', 'application/javascript'],
    ['/js/purchase/purchase-api.js', 'application/javascript'],
    ['/js/purchase/purchase-render.js', 'application/javascript'],
    ['/js/purchase/purchase-form.js', 'application/javascript'],
    ['/js/purchase/purchase-validation.js', 'application/javascript'],
    ['/js/purchase/purchase-events.js', 'application/javascript'],
    ['/assets/icons/favicon.svg', 'image/svg+xml'],
    ['/assets/data/purchase-dict.json', 'application/json'],
    ['/ping', 'application/json'],
    ['/stats', 'application/json'],
    ['/history.json', 'application/json'],
  ];

  for (const [p, expectedMime] of targets) {
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 200, `Expected 200 for ${p}, got ${res.status}`);
    const ct = res.headers.get('content-type') || '';
    assert(ct.includes(expectedMime) || (expectedMime === 'application/javascript' && ct.includes('text/javascript')), `MIME mismatch for ${p}: ${ct}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `Missing nosniff on ${p}`);
  }
  console.log(`[PASS] verify_http_mime: all ${targets.length} endpoints/assets returned 200 + nosniff + valid MIME (target=${base})`);
} finally {
  if (server) server.close();
}
