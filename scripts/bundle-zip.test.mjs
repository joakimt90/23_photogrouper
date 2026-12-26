import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import {
  MAX_ARCHIVE_BYTES, MAX_ZIP_ENTRIES, bundleItems, createBundle, encodeBundleArchive, flattenBundle, validateBundle,
  listBundles, loadBundle, restoreBundleZip, saveBundle,
} from '../utils/bundles.ts';
import { installMemoryIndexedDB } from './helpers/memory-indexeddb.mjs';

const MIB = 1024 * 1024;
const sheet = new Blob(['contact sheet'], { type: 'image/jpeg' });
const photo = (n, bytes = `photo ${n}`) => new File([bytes], `photo ${n}.jpg`, { type: 'image/jpeg', lastModified: 1000 + n });
const photos = (count) => Array.from({ length: count }, (_, i) => photo(i + 1));
const archive = async (draft, posting, sheets) => encodeBundleArchive(draft, posting, sheets ?? draft.pages.map(() => sheet));
const zipFile = (blob) => new File([blob], 'bundle.zip');
const contents = async (blob) => unzipSync(new Uint8Array(await blob.arrayBuffer()));
const manifestOf = (files) => JSON.parse(strFromU8(files['bundle.json']));
const repack = (files) => new File([zipSync(files, { level: 0 })], 'modified.zip');
const restore = (files) => restoreBundleZip(repack(files));
const texts = async (draft) => Promise.all(bundleItems(draft).map((item) => item.file.text()));

// Limits are derived from the supported structure, and the v1 ceilings stay within them.
assert.equal(MAX_ZIP_ENTRIES, 20 * 9 * 2 + 20 + 2);
assert.ok(20 * 2 + 1 + 1 <= MAX_ZIP_ENTRIES, 'a 20-item v1 posting archive with its plan fits');

// Genuine archives written by the v1 exporter (commit 0e5c72a) and the d75dc5a exporter.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/legacy-bundles.json', import.meta.url), 'utf8'));
for (const [key, packed] of Object.entries(fixtures)) {
  const restored = await restoreBundleZip(new File([gunzipSync(Buffer.from(packed, 'base64'))], `${key}.zip`));
  const count = Number(key.split('-')[1]);
  assert.equal(bundleItems(restored).length, count, `${key} restores every item`);
  assert.deepEqual(restored.pages.map((page) => page.items.length), count === 20 ? [9, 9, 2] : count === 10 ? [9, 1] : [9], `${key} is chunked like IndexedDB migration`);
  assert.deepEqual(await texts(restored), Array.from({ length: count }, (_, i) => `legacy photo ${i + 1}`), `${key} keeps order and bytes`);
  assert.deepEqual(restored.pages.map((page) => page.ratio), key.startsWith('v1') ? Array(restored.pages.length).fill('portrait') : restored.pages.map((_, p) => p % 2 ? 'square' : 'portrait'));
  if (key.startsWith('v1')) assert.ok(restored.pages.every((page) => page.width === 1080 && page.background === '#123456'));
  if (key.endsWith('plan')) assert.ok(bundleItems(restored).every((item) => item.caption === `Caption ${item.file.name}`));
}

// A 26 MiB video round-trips through export and restore, with and without posting copies.
const video = new File([new Uint8Array(26 * MIB).fill(7)], 'clip.mp4', { type: 'video/mp4', lastModified: 5 });
const videoDraft = createBundle([video, photo(1)]);
videoDraft.name = 'Video';
videoDraft.pages[0].ratio = 'portrait';
videoDraft.ratio = 'portrait';
for (const posting of [undefined, [new Blob(['framed copy'], { type: 'image/jpeg' }), new Blob(['framed copy'], { type: 'image/jpeg' })]]) {
  const restored = await restoreBundleZip(zipFile(await archive(videoDraft, posting)));
  assert.equal(bundleItems(restored)[0].file.size, 26 * MIB);
  assert.equal(bundleItems(restored)[0].file.type, 'video/mp4');
}

// Maximum-size exports restore: 20 items with posting copies and a posting plan.
const twenty = createBundle(photos(20));
twenty.name = 'Twenty';
twenty.pages.forEach((page) => { page.ratio = 'portrait'; });
twenty.ratio = 'portrait';
bundleItems(twenty).forEach((item) => { item.caption = 'caption'; });
const copies = bundleItems(twenty).map((_, i) => new Blob([`copy ${i + 1}`], { type: 'image/jpeg' }));
const twentyPosting = await archive(twenty, copies);
assert.equal(Object.keys(await contents(twentyPosting)).length, 20 * 2 + 3 + 2, 'originals, copies, three sheets, manifest and plan');
assert.deepEqual(await texts(await restoreBundleZip(zipFile(twentyPosting))), photos(20).map((file) => `photo ${file.name.split(' ')[1].slice(0, -4)}`));

// The largest supported archive: 180 items with posting copies, sheets and a plan.
const large = validateBundle({
  version: 2, id: 'large', name: 'Large', updatedAt: 1,
  pages: Array.from({ length: 20 }, (_, p) => ({
    id: `page${p}`, ratio: 'square', width: 1080, background: '#ffffff',
    items: Array.from({ length: 9 }, (_, i) => ({ id: `item${p}_${i}`, file: photo(p * 9 + i + 1), crop: { fit: 'cover', zoom: 1, x: .5, y: .5 }, caption: 'x'.repeat(4000), title: 'y'.repeat(120) })),
  })),
});
const largeZip = await archive(large, bundleItems(large).map((_, i) => new Blob([`copy ${i + 1}`])));
assert.equal(Object.keys(await contents(largeZip)).length, MAX_ZIP_ENTRIES);
assert.equal(bundleItems(await restoreBundleZip(zipFile(largeZip))).length, 180);

// The exporter refuses what restore would refuse, instead of writing an unusable backup.
// A full bundle whose 25 MiB posting copies push the archive past its limit. Copy sizes are reported, not allocated.
const sizedBlob = (size) => { const blob = new Blob(['copy']); Object.defineProperty(blob, 'size', { value: size }); return blob; };
const bulkyFile = (i) => photo(i + 1);
const bulky = validateBundle({
  version: 2, id: 'bulky', name: 'Bulky', updatedAt: 1,
  pages: Array.from({ length: 20 }, (_, p) => ({ id: `page${p}`, ratio: 'square', width: 1080, background: '#ffffff', items: Array.from({ length: 9 }, (_, i) => ({ id: `clip${p}_${i}`, file: bulkyFile(p * 9 + i), crop: { fit: 'cover', zoom: 1, x: .5, y: .5 } })) })),
});
await assert.rejects(archive(bulky, bundleItems(bulky).map(() => sizedBlob(25 * MIB))), /too large to restore/);
const hugeCopy = createBundle([photo(1)]);
hugeCopy.pages[0].ratio = 'square';
await assert.rejects(archive(hugeCopy, [new Blob([new Uint8Array(25 * MIB + 1)])]), /Posting copy exceeds 25 MiB/);

// Archive paths stay restorable for awkward but valid file names.
for (const name of ['holiday.2024.final.jpg', `${'n'.repeat(69)}.photo.jpg`, '...jpg', 'IMG_0001.JPG']) {
  const restored = await restoreBundleZip(zipFile(await archive(createBundle([new File(['x'], name, { type: 'image/jpeg' })]))));
  assert.equal(bundleItems(restored)[0].file.name, name);
}

// Integrity safeguards stay in force on a posting archive with a plan.
const good = await contents(twentyPosting);
const tampered = { ...good, 'originals/01_photo-1.jpg': strToU8('photo 1') };
tampered['originals/01_photo-1.jpg'][0] ^= 1;
await assert.rejects(restore(tampered), /integrity/);
const wrongHash = manifestOf(good);
wrongHash.pages[0].items[0].sha256 = '0'.repeat(64);
await assert.rejects(restore({ ...good, 'bundle.json': strToU8(JSON.stringify(wrongHash)) }), /integrity/);
await assert.rejects(restore({ ...good, 'images/extra.jpg': strToU8('extra') }), /contents/);
await assert.rejects(restore({ ...good, 'images/../../escape.jpg': strToU8('bad') }), /unsafe/);
const withoutManifest = { ...good };
delete withoutManifest['bundle.json'];
await assert.rejects(restore(withoutManifest), /manifest|directory|contents/);
await assert.rejects(restoreBundleZip(new File([zipSync(good, { level: 6 })], 'compressed.zip')), /uncompressed/);
const tooMany = { ...good };
for (let i = 0; i <= MAX_ZIP_ENTRIES - Object.keys(good).length + 1; i++) tooMany[`images/extra-${i}.jpg`] = strToU8('x');
await assert.rejects(restore(tooMany), /directory/);
const huge = new File(['x'], 'huge.zip'); Object.defineProperty(huge, 'size', { value: MAX_ARCHIVE_BYTES + 1 });
await assert.rejects(restoreBundleZip(huge), /size limit/);
const corrupt = new Uint8Array(await twentyPosting.arrayBuffer());
const firstData = 30 + new DataView(corrupt.buffer).getUint16(26, true) + new DataView(corrupt.buffer).getUint16(28, true);
corrupt[firstData + 2] ^= 1;
await assert.rejects(restoreBundleZip(new File([corrupt], 'corrupt.zip')), /integrity/);

// Discarding posting copies must still verify their CRC.
const damagedCopy = new Uint8Array(await twentyPosting.arrayBuffer());
const copyName = Object.keys(good).find(name => name.startsWith('images/'));
const nameOffset = Buffer.from(damagedCopy).indexOf(copyName);
assert.ok(nameOffset > 0);
damagedCopy[nameOffset + copyName.length] ^= 1;
await assert.rejects(restoreBundleZip(new File([damagedCopy], 'copy.zip')), /integrity/);

// A manifest cannot smuggle a video limit onto an image or exceed the total.
const oversized = manifestOf(good);
oversized.pages[0].items[0].size = 26 * MIB;
await assert.rejects(restore({ ...good, 'bundle.json': strToU8(JSON.stringify(oversized)) }), /manifest/);
const wrongSize = manifestOf(good);
wrongSize.pages[0].items[0].size += 1;
await assert.rejects(restore({ ...good, 'bundle.json': strToU8(JSON.stringify(wrongSize)) }), /integrity/);

// Legacy v1 IndexedDB drafts migrate with the same chunking.
const store = installMemoryIndexedDB();
try {
  const legacy = createBundle(photos(20).map((file) => file));
  store.set('legacy', { version: 1, id: 'legacy', name: 'Legacy', items: flattenBundle(legacy).items, ratio: 'square', width: 1080, background: '#123456', updatedAt: 1 });
  const migrated = await loadBundle('legacy');
  assert.deepEqual(migrated.pages.map((page) => page.items.length), [9, 9, 2]);
  assert.equal((await listBundles())[0].count, 20);
  await saveBundle(migrated);
  assert.equal(store.get('legacy').version, 2);
} finally { delete globalThis.indexedDB; }
console.log('ZIP restore: legacy v1 and d75dc5a archives, 26 MiB video, maximum exports, integrity safeguards and v1 drafts passed.');
