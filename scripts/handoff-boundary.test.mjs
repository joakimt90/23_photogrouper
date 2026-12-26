import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-handoff-boundary-'));
const intake = path.join(parent, 'intake');
process.env.PG_HANDOFF_INTAKE_DIR = intake;
process.env.PG_FCL_BASE = 'http://127.0.0.1:1';
process.env.PG_FRAMECROP_BASE = 'http://127.0.0.1:1';
delete process.env.PG_HANDOFF_ENABLED;

const { GET, POST } = await import('../app/api/handoff/route.ts');
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A request whose body fails the test if the route reads it. */
function guardedPost(url, headers = {}) {
  const state = { read: false };
  const body = new ReadableStream({ pull(controller) { state.read = true; controller.enqueue(new TextEncoder().encode(JSON.stringify({ target: 'uploadqueue', imageData: PNG }))); controller.close(); } }, { highWaterMark: 0 });
  return { state, request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, duplex: 'half' }) };
}
async function expectRejected(label, url, headers, status) {
  const { state, request } = guardedPost(url, headers);
  const response = await POST(request);
  assert.equal(response.status, status, label);
  assert.equal((await response.json()).ok, false, label);
  assert.equal(state.read, false, `${label}: the request body was never read`);
  assert.equal(fs.existsSync(intake), false, `${label}: nothing was written`);
}

// Disabled by default, for reads and writes, without probing companion apps.
let status = await (await GET(new Request('http://127.0.0.1:3000/api/handoff'))).json();
assert.deepEqual(status, { ok: true, enabled: false });
await expectRejected('disabled POST', 'http://127.0.0.1:3000/api/handoff', { origin: 'http://127.0.0.1:3000' }, 404);

process.env.PG_HANDOFF_ENABLED = '1';
process.env.PG_HANDOFF_INTAKE_DIR = intake;
await expectRejected('cross-origin POST', 'http://127.0.0.1:3000/api/handoff', { origin: 'https://evil.example' }, 403);
await expectRejected('opaque origin POST', 'http://127.0.0.1:3000/api/handoff', { origin: 'null' }, 403);
await expectRejected('cross-site fetch metadata', 'http://127.0.0.1:3000/api/handoff', { 'sec-fetch-site': 'cross-site' }, 403);
await expectRejected('non-loopback host', 'http://192.168.1.20:3000/api/handoff', { origin: 'http://192.168.1.20:3000' }, 403);
await expectRejected('non-loopback forwarded client', 'http://127.0.0.1:3000/api/handoff', { 'x-forwarded-for': '203.0.113.9' }, 403);
await expectRejected('non-loopback real IP', 'http://localhost:3000/api/handoff', { 'x-real-ip': '10.0.0.7' }, 403);
const crossSiteStatus = await GET(new Request('http://127.0.0.1:3000/api/handoff', { headers: { origin: 'https://evil.example' } }));
assert.equal(crossSiteStatus.status, 403, 'status probes are same-origin only');

// A same-origin loopback request still works and writes only to the configured intake.
const allowed = await POST(new Request('http://127.0.0.1:3000/api/handoff', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ target: 'uploadqueue', imageData: PNG, fileName: 'ok.png' }) }));
assert.equal(allowed.status, 200);
assert.equal((await allowed.json()).ok, true);
assert.ok(fs.existsSync(path.join(intake, 'ok.png')));
status = await (await GET(new Request('http://localhost:3000/api/handoff'))).json();
assert.equal(status.enabled, true);
assert.equal(status.framecrop.online, false);

// The launcher must bind to loopback whenever it turns handoff on.
const plist = process.env.PG_LAUNCHER_PLIST ? fs.readFileSync(process.env.PG_LAUNCHER_PLIST, 'utf8') : '';
if (/<key>PG_HANDOFF_ENABLED<\/key>\s*<string>1<\/string>/.test(plist)) {
  assert.match(plist, /<string>--hostname<\/string>\s*<string>127\.0\.0\.1<\/string>/, 'handoff requires a loopback-only listener');
}
fs.rmSync(parent, { recursive: true, force: true });
console.log('Handoff stays off by default and rejects cross-origin and non-loopback requests before reading or writing.');
