import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const verifyScript = path.join(__dirname, 'verify_evidence.mjs');

const cases = [
  {
    name: 'missing CRAWL_BUSY section',
    input: path.join(__dirname, 'fixtures', 'broken.evidence.txt'),
    expectedStderr: 'CRAWL_BUSY',
  },
  {
    name: '/api/po expected 200 got 401',
    input: path.join(__dirname, 'fixtures', 'broken-po-401.evidence.txt'),
    expectedStderr: '/api/po expected status 200, got 401',
  },
];

for (const c of cases) {
  const res = spawnSync(process.execPath, [verifyScript, '--input', c.input], {
    encoding: 'utf8',
  });
  assert.notEqual(res.status, 0, `Negative fixture (${c.name}) MUST fail with non-zero exit code`);
  assert(
    (res.stderr || '').includes(c.expectedStderr),
    `Negative fixture (${c.name}) stderr should mention ${JSON.stringify(c.expectedStderr)}, got: ${res.stderr}`
  );
  console.log(`[PASS] verify_evidence negative check (${c.name}): exited ${res.status} -> ${(res.stderr || '').trim()}`);
}
