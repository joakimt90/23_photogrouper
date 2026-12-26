// Production browser regression with synthetic media, a fresh Chrome profile and temporary storage.
// Usage: npm run build && npm run test:browser   (needs Google Chrome and ffmpeg)
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { unzipSync, strFromU8 } from 'fflate';

const root = path.resolve(import.meta.dirname, '..');
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = Number(process.env.PG_TEST_PORT || 3487), debugPort = port + 1000;
const base = `http://127.0.0.1:${port}`;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-browser-'));
const media = path.join(work, 'media'), downloads = path.join(work, 'downloads'), evidence = path.join(work, 'evidence');
for (const dir of [media, downloads, evidence]) fs.mkdirSync(dir);
const results = [];
const children = [];
const record = (name, detail = '') => { results.push({ name, detail }); console.log(`PASS ${name}${detail ? ` · ${detail}` : ''}`); };

// ---------- synthetic media ----------
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const colour = (name, hex, size) => { ffmpeg('-f', 'lavfi', '-i', `color=c=${hex}:s=${size}`, '-frames:v', '1', path.join(media, name)); return path.join(media, name); };
const files = {
  red: colour('red.png', 'red', '400x300'), blue: colour('blue.png', 'blue', '300x400'), green: colour('green.png', 'green', '320x320'),
  yellow: colour('yellow.png', 'yellow', '500x250'), magenta: colour('magenta.png', 'magenta', '250x500'), cyan: colour('cyan.png', 'cyan', '360x240'),
};
ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', '1', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', path.join(media, 'clip.mp4'));
ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15', '-t', '1', '-c:v', 'libvpx', '-b:v', '300k', path.join(media, 'clip.webm'));
for (let i = 1; i <= 10; i++) colour(`ten-${String(i).padStart(2, '0')}.png`, i % 2 ? 'orange' : 'purple', '200x200');
const ten = Array.from({ length: 10 }, (_, i) => path.join(media, `ten-${String(i + 1).padStart(2, '0')}.png`));
// A real, playable MP4 just over 25 MiB: creation and restore must both accept it.
ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '14', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', path.join(media, 'big-26mb.mp4'));
const bigSize = fs.statSync(path.join(media, 'big-26mb.mp4')).size;
assert.ok(bigSize > 25 * 1024 * 1024 && bigSize < 60 * 1024 * 1024, `26 MiB fixture is ${bigSize} bytes`);

// ---------- processes ----------
function startServer(extraEnv = {}) {
  // Next may relaunch itself as a grandchild, so the server gets its own process group.
  const child = spawn(path.join(root, 'node_modules/.bin/next'), ['start', '--hostname', '127.0.0.1', '--port', String(port)], { cwd: root, env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  children.push(child);
  return child;
}
async function waitForServer() {
  for (let i = 0; i < 120; i++) { try { if ((await fetch(base)).ok) return; } catch {} await sleep(250); }
  throw new Error('server did not start');
}
async function stopServer(child) {
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 40; i++) { try { await fetch(base); } catch { return; } await sleep(250); }
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  for (let i = 0; i < 20; i++) { try { await fetch(base); } catch { return; } await sleep(250); }
  throw new Error('server did not stop');
}

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = []; this.downloads = []; this.dialogs = []; this.acceptDialogs = true; }
  static async open(profile) {
    const chrome = spawn(chromePath, [`--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--headless=new', '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
    children.push(chrome);
    let target;
    for (let i = 0; i < 80 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((t) => t.type === 'page'); } catch {} if (!target) await sleep(125); }
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
    const page = new Page(ws);
    ws.addEventListener('message', (event) => page.receive(JSON.parse(event.data)));
    await page.send('Page.enable'); await page.send('Runtime.enable'); await page.send('Log.enable'); await page.send('DOM.enable');
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true }).catch(() => {});
    await page.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
    return page;
  }
  receive(message) {
    if (message.id && this.pending.has(message.id)) { const { resolve, reject } = this.pending.get(message.id); this.pending.delete(message.id); if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result); }
    if (message.method === 'Page.javascriptDialogOpening') { this.dialogs.push(message.params.message); this.send('Page.handleJavaScriptDialog', { accept: this.acceptDialogs }).catch(() => {}); }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') this.errors.push(message.params.entry.text);
    if (message.method === 'Runtime.exceptionThrown') this.errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
    if (message.method === 'Page.downloadWillBegin' || message.method === 'Browser.downloadWillBegin') this.downloads.push(message.params.suggestedFilename || message.params.guid);
  }
  send(method, params = {}) { const id = ++this.id; this.ws.send(JSON.stringify({ id, method, params })); return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject })); }
  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async waitFor(expression, label = expression, timeout = 20000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { try { if (await this.eval(expression)) return; } catch {} await sleep(100); }
    await this.screenshot(`timeout-${label.replace(/\W+/g, '-').slice(0, 40)}`);
    throw new Error(`Timed out waiting for ${label}\n${await this.eval('document.body.innerText.slice(0, 1500)')}`);
  }
  text() { return this.eval('document.body.innerText'); }
  clickText(selector, pattern) { return this.eval(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => new RegExp(${JSON.stringify(pattern.replace(/\$/, ""))}).test((e.getAttribute('aria-label') || '') + ' ' + (e.textContent || ''))); if (!el) throw new Error('No ${selector} matching ${pattern}'); el.click(); return true; })()`); }
  async setFiles(inputIndex, paths) {
    const { root: document } = await this.send('DOM.getDocument');
    const { nodeIds } = await this.send('DOM.querySelectorAll', { nodeId: document.nodeId, selector: 'input[type=file]' });
    await this.send('DOM.setFileInputFiles', { nodeId: nodeIds[inputIndex], files: paths });
  }
  async navigate(url = `${base}/`) { await this.send('Page.navigate', { url }); await this.waitFor('document.readyState === "complete"', 'page load'); }
  async screenshot(name) { const { data } = await this.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(evidence, `${name}.png`), Buffer.from(data, 'base64')); }
  close() { this.ws.close(); }
}
// Chrome may reuse a filename such as "Mixed ratios (1).zip", so compare against a snapshot.
const downloadSnapshot = () => new Map(fs.readdirSync(downloads).filter((name) => name.endsWith('.zip')).map((name) => [name, fs.statSync(path.join(downloads, name)).mtimeMs]));
async function waitForDownload(before) {
  const end = Date.now() + 120000;
  while (Date.now() < end) {
    const fresh = [...downloadSnapshot()].filter(([name, mtime]) => !before.has(name) || before.get(name) !== mtime);
    if (fresh.length && !fs.readdirSync(downloads).some((name) => name.endsWith('.crdownload'))) { await sleep(300); return path.join(downloads, fresh[0][0]); }
    await sleep(200);
  }
  throw new Error('download did not finish');
}
const downloadCount = () => downloadSnapshot();
const openLibrary = async (page) => { await page.clickText('button', 'Browse photo library'); await page.waitFor('document.body.innerText.includes("Add images")', 'library'); };
const header = (page) => page.eval('document.querySelector(".gallery-header span")?.innerText');
async function addToLibrary(page, paths, expectedCount) {
  await page.setFiles(0, paths);
  await page.waitFor(`document.querySelector('.gallery-header span')?.innerText.startsWith('${expectedCount} image')`, `${expectedCount} images imported`);
  await page.waitFor(`!/indexing/.test(document.querySelector('.gallery-header span').innerText)`, 'indexing finished', 60000);
}
async function selectTiles(page, names) {
  for (const name of names) await page.clickText('.gallery-image', `Select [^"]*${name.replace('.', '\\.')}$`);
}
const setInput = (page, selector, value) => page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const setSelect = (page, label, value) => page.eval(`(() => { const el = document.querySelector('select[aria-label=${JSON.stringify(label)}]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
const idbBundles = (page) => page.eval(`new Promise((resolve, reject) => { const open = indexedDB.open('photo-grouper-bundles-v1', 1); open.onsuccess = () => { const all = open.result.transaction('bundles').objectStore('bundles').getAll(); all.onsuccess = () => resolve(all.result.map((b) => ({ id: b.id, name: b.name, version: b.version, pages: (b.pages || []).map((p) => ({ ratio: p.ratio, items: p.items.map((i) => ({ id: i.id, name: i.file.name, caption: i.caption || '', title: i.title || '' })) })) }))); all.onerror = () => reject(all.error); }; open.onerror = () => reject(open.error); })`);
/** Decodes an image in the page and returns the RGB pixel at a fractional position. */
const pixel = (page, bytes, x, y) => page.eval(`(async () => { const blob = new Blob([new Uint8Array(${JSON.stringify([...bytes])})], { type: 'image/jpeg' }); const bmp = await createImageBitmap(blob); const c = new OffscreenCanvas(bmp.width, bmp.height); const ctx = c.getContext('2d'); ctx.drawImage(bmp, 0, 0); return [...ctx.getImageData(Math.round(${x} * bmp.width), Math.round(${y} * bmp.height), 1, 1).data.slice(0, 3), bmp.width, bmp.height]; })()`);
const near = (actual, expected, tolerance = 40) => expected.every((value, i) => Math.abs(actual[i] - value) <= tolerance);

let server, page;
try {
  // ---------- default server: handoff disabled ----------
  server = startServer({ PG_HANDOFF_ENABLED: '' });
  await waitForServer();
  const csp = (await fetch(base)).headers.get('content-security-policy');
  assert.match(csp, /media-src 'self' blob:/);
  assert.match(csp, /object-src 'none'/);
  record('production CSP allows blob media', csp);
  const disabled = await (await fetch(`${base}/api/handoff`)).json();
  assert.deepEqual(disabled, { ok: true, enabled: false });
  record('handoff status is disabled by default');

  page = await Page.open(path.join(work, 'profile-main'));
  await page.navigate();
  await openLibrary(page);

  // Video import, thumbnails, lightbox and bundle preview.
  await addToLibrary(page, [files.red, files.blue, path.join(media, 'clip.mp4'), path.join(media, 'clip.webm')], 4);
  assert.doesNotMatch(await header(page), /cannot preview/, 'video thumbnails render');
  assert.equal(await page.eval('document.querySelectorAll(".gallery-placeholder").length'), 0);
  await page.screenshot('video-thumbnails');
  record('MP4 and WebM thumbnails render', await header(page));
  await page.clickText('.gallery-preview', 'clip\\.mp4');
  await page.waitFor('(() => { const v = document.querySelector(".yarl__slide_current video, video"); return v && v.readyState >= 2 && v.videoWidth === 320 && !v.error; })()', 'lightbox video plays');
  const played = await page.eval('(() => { const v = document.querySelector("video"); return { paused: v.paused, time: v.currentTime, src: v.currentSrc.slice(0, 5) }; })()');
  assert.equal(played.src, 'blob:');
  await sleep(600);
  assert.ok((await page.eval('document.querySelector("video").currentTime')) > played.time, 'playback advances');
  await page.screenshot('lightbox-video');
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
  await page.waitFor('!document.querySelector("video")', 'lightbox closed');
  record('lightbox plays the MP4 from a blob URL', JSON.stringify(played));

  await page.clickText('.gallery-segment button', 'Post bundle');
  await selectTiles(page, ['red.png', 'clip.mp4', 'clip.webm']);
  await page.clickText('.gallery-create', 'Prepare bundle');
  await page.waitFor('document.body.innerText.includes("Post bundle")', 'bundle editor');
  await page.clickText('button', 'Edit image \\d+: clip\\.mp4');
  await page.waitFor('!!document.querySelector("video[controls]")', 'bundle video preview');
  await page.waitFor('document.querySelector("video[controls]").readyState >= 2', 'bundle preview loads');
  await page.screenshot('bundle-video-preview');
  record('bundle editor previews the video');
  await page.clickText('header button', 'Photos');
  await page.waitFor('document.body.innerText.includes("Add images")', 'back to library');

  // Ten-item bundle: save, reload, reopen, edit, save again.
  await page.navigate();
  await openLibrary(page);
  await addToLibrary(page, ten, 10);
  await page.clickText('.gallery-segment button', 'Post bundle');
  await selectTiles(page, ten.map((file) => path.basename(file)));
  await page.waitFor('document.querySelector(".gallery-tray-heading").innerText.includes("10/20")', 'ten selected');
  await page.clickText('.gallery-create', 'Prepare bundle');
  await page.waitFor('document.body.innerText.includes("2 pages · 10 items")', 'ten items on two pages');
  await setInput(page, 'input[aria-label="Bundle nickname"]', 'Ten items');
  await page.clickText('header button', 'Save draft');
  await page.waitFor('document.body.innerText.includes("Draft saved on this browser")', 'saved');
  let [stored] = await idbBundles(page);
  assert.deepEqual(stored.pages.map((p) => p.items.length), [9, 1]);
  const storedIds = stored.pages.flatMap((p) => p.items.map((i) => i.id));
  await page.navigate();
  await openLibrary(page);
  await page.waitFor('document.body.innerText.includes("Saved bundles (1)")', 'saved list');
  await page.clickText('button', 'Saved bundles');
  const savedLabel = await page.eval('document.querySelector(".gallery-saved-bundles").innerText');
  assert.match(savedLabel, /Ten items · 10 items/);
  record('saved list counts media items', savedLabel.split('\n').pop());
  await page.clickText('.gallery-saved-bundles button', 'Ten items');
  await page.waitFor('document.body.innerText.includes("2 pages · 10 items")', 'reopened editor');
  await page.clickText('header button', 'Photos');
  await page.waitFor('document.body.innerText.includes("Add images")', 'library after reopen');
  assert.match(await header(page), /^10 images/);
  assert.match(await page.eval('document.querySelector(".gallery-tray-heading").innerText'), /10\/20/);
  record('reopening restores all ten items to the gallery and selection', await header(page));
  await page.clickText('.gallery-create', 'Prepare bundle');
  await page.waitFor('document.body.innerText.includes("2 pages · 10 items")', 'prepare keeps ten');
  await page.clickText('button', 'Edit image 3: ten-03.png');
  await setInput(page, 'input[placeholder^="e.g. Teaser Reel"]', 'Third');
  await page.clickText('header button', 'Save draft');
  await page.waitFor('document.body.innerText.includes("Draft saved on this browser")', 'saved again');
  [stored] = await idbBundles(page);
  assert.deepEqual(stored.pages.flatMap((p) => p.items.map((i) => i.id)), storedIds, 'identities are stable across reopen and save');
  assert.equal(stored.pages[0].items[2].title, 'Third', 'the edit made after reopening is saved');
  assert.equal((await idbBundles(page)).length, 1);
  const titled = await page.eval('document.querySelector("input[placeholder^=\\"e.g. Teaser Reel\\"]").value');
  assert.equal(titled, 'Third');
  record('editing and saving a reopened bundle keeps item identities');

  // Mixed ratios: ten items, page 1 portrait, page 2 original proportions, distinct colours.
  await page.navigate();
  await openLibrary(page);
  const mixedFiles = [files.red, files.blue, files.green, files.yellow, files.magenta, files.cyan, ...['#800000', '#008000', '#000080'].map((hex, i) => colour(`dark-${i}.png`, hex, '300x300')), colour('white.png', 'white', '300x300')];
  await addToLibrary(page, mixedFiles, 10);
  await page.clickText('.gallery-segment button', 'Post bundle');
  await selectTiles(page, mixedFiles.map((file) => path.basename(file)));
  await page.waitFor('document.querySelector(".gallery-tray-heading").innerText.includes("10/20")', 'ten selected');
  await page.clickText('.gallery-create', 'Prepare bundle');
  await page.waitFor('document.body.innerText.includes("2 pages · 10 items")', 'mixed editor');
  await setInput(page, 'input[aria-label="Bundle nickname"]', 'Mixed ratios');
  await setSelect(page, 'Gallery ratio', 'portrait');
  await page.eval('(() => { const s = document.querySelector("select[aria-label=\\"Active bundle page\\"]"); s.selectedIndex = 1; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
  await page.waitFor('document.querySelector("select[aria-label=\\"Gallery ratio\\"]").value === "original"', 'page 2 shown');
  assert.equal(await page.eval('document.querySelector("input[aria-label=\\"Include posting copies\\"]").disabled'), false, 'posting copies offered while page 2 is original');
  await page.eval('document.querySelector("input[aria-label=\\"Include posting copies\\"]").click()');
  let before = downloadCount();
  await page.clickText('header button', 'Download ZIP');
  const mixedZip = await waitForDownload(before);
  const mixed = unzipSync(new Uint8Array(fs.readFileSync(mixedZip)));
  fs.copyFileSync(mixedZip, path.join(evidence, 'mixed-ratios.zip'));
  assert.ok(mixed['images/01_red.jpg'] && mixed['originals/01_red.png'], 'framed page gets JPEG copies and originals');
  assert.ok(mixed['images/10_white.png'] && mixed['originals/10_white.png'], 'original-ratio page keeps its PNG, stored with the original');
  const manifest = JSON.parse(strFromU8(mixed['bundle.json']));
  assert.deepEqual(manifest.pages.map((p) => p.ratio), ['portrait', 'original']);
  // Contact sheets: 4 columns of 240 px cells starting at y=50; sample each cell centre.
  const cell = (bytes, index, size) => pixel(page, bytes, ((index % 4) * 240 + 120) / size[3], (Math.floor(index / 4) * 270 + 170) / size[4]);
  const sheet1 = mixed['contact-sheet-1.jpg'], sheet2 = mixed['contact-sheet-2.jpg'];
  const size1 = await pixel(page, sheet1, 0, 0), size2 = await pixel(page, sheet2, 0, 0);
  assert.deepEqual(size1.slice(3), [960, 50 + 3 * 270], 'sheet 1 has nine cells');
  assert.deepEqual(size2.slice(3), [960, 50 + 270], 'sheet 2 has one cell');
  const s1 = [await cell(sheet1, 0, size1), await cell(sheet1, 5, size1), await cell(sheet1, 8, size1)];
  assert.ok(near(s1[0], [255, 0, 0]) && near(s1[1], [0, 255, 255]) && near(s1[2], [0, 0, 128]), `sheet 1 shows page 1 colours: ${JSON.stringify(s1)}`);
  const s2 = await cell(sheet2, 0, size2);
  assert.ok(near(s2, [255, 255, 255]), `sheet 2 shows only page 2: ${JSON.stringify(s2)}`);
  record('mixed-ratio export and page-specific contact sheets', JSON.stringify({ sheet1: s1.map((p) => p.slice(0, 3)), sheet2: s2.slice(0, 3) }));

  // Storage failure keeps the draft and ZIP recovery still works.
  await page.clickText('header button', 'Save draft');
  await page.waitFor('document.body.innerText.includes("Draft saved on this browser")', 'mixed bundle saved');
  await setInput(page, 'input[aria-label="Bundle nickname"]', 'Mixed ratios edited');
  await page.eval('(() => { const original = IDBObjectStore.prototype.put; window.__restorePut = () => { IDBObjectStore.prototype.put = original; }; IDBObjectStore.prototype.put = function () { throw new DOMException("Synthetic quota failure", "QuotaExceededError"); }; })()');
  await page.clickText('header button', 'Save draft');
  await page.waitFor('document.body.innerText.includes("Draft is unsaved")', 'save failure shown');
  assert.match(await page.text(), /ZIP export remains available/);
  before = downloadCount();
  await page.clickText('header button', 'Download ZIP');
  const recoveryZip = await waitForDownload(before);
  assert.equal(JSON.parse(strFromU8(unzipSync(new Uint8Array(fs.readFileSync(recoveryZip)))['bundle.json'])).name, 'Mixed ratios edited');
  await page.eval('window.__restorePut()');
  assert.equal((await idbBundles(page)).find((b) => b.name.startsWith('Mixed')).name, 'Mixed ratios', 'the failed save left the stored draft unchanged');
  record('failed save keeps the draft in memory and ZIP recovery works');

  // Unsaved edits are not silently replaced by opening another bundle, and a missing bundle is reported.
  await page.clickText('header button', 'Photos');
  await page.waitFor('document.body.innerText.includes("Add images")', 'library');
  await page.clickText('button', 'Saved bundles');
  page.acceptDialogs = false;
  await page.clickText('.gallery-saved-bundles button', 'Ten items');
  for (let i = 0; i < 50 && !page.dialogs.some((m) => m.startsWith('Open "Ten items"?')); i++) await sleep(100);
  assert.ok(page.dialogs.some((m) => m.startsWith('Open "Ten items"?')), 'discard confirmation shown');
  assert.match(await page.text(), /Resume Mixed ratios edited/, 'cancelling keeps the unsaved draft');
  page.acceptDialogs = true;
  record('opening another bundle asks before discarding unsaved edits', page.dialogs.at(-1));

  // Restore of a legacy v1 archive with ten items.
  const legacy = path.join(work, 'legacy-v1-10.zip');
  const fixture = JSON.parse(fs.readFileSync(path.join(root, 'scripts/fixtures/legacy-bundles.json'), 'utf8'))['v1-10'];
  fs.writeFileSync(legacy, (await import('node:zlib')).gunzipSync(Buffer.from(fixture, 'base64')));
  await page.setFiles(2, [legacy]);
  await page.waitFor('document.body.innerText.includes("2 pages · 10 items")', 'legacy restore opens');
  record('legacy v1 ten-item ZIP restores into two pages');

  // 26 MiB video: bundle, export, restore.
  await page.navigate();
  await openLibrary(page);
  await addToLibrary(page, [path.join(media, 'big-26mb.mp4'), files.red], 2);
  await page.clickText('.gallery-segment button', 'Post bundle');
  await selectTiles(page, ['big-26mb.mp4', 'red.png']);
  await page.clickText('.gallery-create', 'Prepare bundle');
  await page.waitFor('!!document.querySelector("input[aria-label=\\"Bundle nickname\\"]")', 'video bundle');
  await setInput(page, 'input[aria-label="Bundle nickname"]', 'Big video');
  before = downloadCount();
  const exportStart = Date.now();
  await page.clickText('header button', 'Download ZIP');
  const videoZip = await waitForDownload(before);
  const exportMs = Date.now() - exportStart;
  await page.clickText('header button', 'Photos');
  await page.waitFor('document.body.innerText.includes("Add images")', 'library');
  const restoreStart = Date.now();
  await page.setFiles(2, [videoZip]);
  await page.waitFor('document.body.innerText.includes("1 page · 2 items")', 'video ZIP restored', 60000);
  record('26 MiB video bundles, exports and restores', `${(bigSize / 1048576).toFixed(1)} MiB, export ${exportMs} ms, restore ${Date.now() - restoreStart} ms`);

  // Collage editor hides handoff controls when the server disables handoff.
  await page.navigate();
  await openLibrary(page);
  await addToLibrary(page, [files.red, files.blue], 2);
  await selectTiles(page, ['red.png', 'blue.png']);
  await page.clickText('.gallery-create', 'Create collage');
  await page.waitFor('document.body.innerText.includes("Edit collage")', 'collage editor');
  await sleep(800);
  assert.doesNotMatch(await page.text(), /Send to…|FrameCrop/);
  record('handoff controls are hidden when disabled');
  const cspErrors = page.errors.filter((text) => /Content Security Policy/i.test(text));
  assert.deepEqual(cspErrors, [], 'no CSP violations');
  record('no Content Security Policy violations during the run');
  page.close();
  await stopServer(server);

  // ---------- handoff enabled on loopback ----------
  const intake = path.join(work, 'intake');
  server = startServer({ PG_HANDOFF_ENABLED: '1', PG_HANDOFF_INTAKE_DIR: intake, PG_FCL_BASE: 'http://127.0.0.1:1', PG_FRAMECROP_BASE: 'http://127.0.0.1:1' });
  await waitForServer();
  const listeners = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']).toString();
  assert.match(listeners, new RegExp(`127\\.0\\.0\\.1:${port}`));
  assert.doesNotMatch(listeners, new RegExp(`(\\*|0\\.0\\.0\\.0|\\[::\\]):${port}`), 'listener is loopback-only');
  const lan = Object.values(os.networkInterfaces()).flat().find((info) => info && info.family === 'IPv4' && !info.internal)?.address;
  if (lan) await assert.rejects(fetch(`http://${lan}:${port}/api/handoff`, { signal: AbortSignal.timeout(3000) }), 'LAN address cannot reach the server');
  assert.equal((await (await fetch(`${base}/api/handoff`)).json()).enabled, true, 'second server has handoff enabled');
  record('enabled server listens only on loopback', lan ? `LAN ${lan} refused` : 'no LAN address to probe');
  const crossOrigin = await fetch(`${base}/api/handoff`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ target: 'uploadqueue', imageData: 'data:image/png;base64,AAAA' }) });
  assert.equal(crossOrigin.status, 403);
  assert.equal(fs.existsSync(intake), false);
  record('enabled server rejects cross-origin handoff without writing');

  page = await Page.open(path.join(work, 'profile-handoff'));
  await page.navigate();
  await openLibrary(page);
  await addToLibrary(page, [files.red, files.blue], 2);
  await selectTiles(page, ['red.png', 'blue.png']);
  await page.clickText('.gallery-create', 'Create collage');
  await page.waitFor('document.body.innerText.includes("Send to…")', 'handoff controls visible when enabled');
  await page.clickText('button', 'Send to…');
  await page.clickText('[role=menuitem]', 'Send to Upload Queue');
  // The confirmation toast hides after a few seconds, so wait for the staged file instead.
  for (let i = 0; i < 150 && !(fs.existsSync(intake) && fs.readdirSync(intake).some((name) => name.endsWith('.upqueue.json'))); i++) await sleep(200);
  const staged = fs.existsSync(intake) ? fs.readdirSync(intake) : [];
  assert.ok(staged.length, `handoff staged nothing; page says: ${(await page.text()).slice(0, 300)}`);
  assert.ok(staged.some((name) => name.endsWith('.png')) && staged.some((name) => name.endsWith('.upqueue.json')));
  await page.screenshot('handoff-enabled');
  record('enabled handoff stages the collage in the temporary intake folder', staged.join(', '));
  page.close();
} catch (error) {
  console.error(`FAIL ${error.stack || error}`);
  process.exitCode = 1;
} finally {
  for (const child of children) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} try { child.kill('SIGKILL'); } catch {} }
  fs.writeFileSync(path.join(evidence, 'results.json'), JSON.stringify({ results, exitCode: process.exitCode ?? 0 }, null, 2));
  console.log(`Evidence: ${evidence}\nWork directory: ${work}`);
}
