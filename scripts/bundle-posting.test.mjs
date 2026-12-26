import assert from 'node:assert/strict';
import { strFromU8, unzipSync } from 'fflate';
import { bundleItems, createBundle, encodeBundleArchive, planPostingExport, restoreBundleZip } from '../utils/bundles.ts';

const sheet = new Blob(['sheet'], { type: 'image/jpeg' });
const photo = (n) => new File([`photo ${n}`], `photo ${n}.jpg`, { type: 'image/jpeg', lastModified: n });
const clip = new File(['video bytes'], 'clip.mp4', { type: 'video/mp4', lastModified: 99 });

// Page 1 is framed, page 2 keeps original proportions, and page 1 also holds a video.
const draft = createBundle([...Array.from({ length: 8 }, (_, i) => photo(i + 1)), clip, photo(10), photo(11)]);
draft.name = 'Mixed ratios';
draft.pages[0].ratio = 'portrait';
draft.pages[0].width = 1080;
draft.pages[0].items[0].caption = 'Cover caption';
draft.ratio = 'portrait';

const plan = planPostingExport(draft, true);
assert.equal(plan.posting, true);
assert.deepEqual(plan.items.map((item) => item.framed), [true, true, true, true, true, true, true, true, false, false, false], 'only photos on framed pages get a rendered copy');
assert.deepEqual(plan.pages.map((page) => page.offset), [0, 9]);
assert.equal(planPostingExport(draft, false).posting, false);

const allOriginal = createBundle([photo(1), photo(2)]);
assert.equal(planPostingExport(allOriginal, true).posting, false, 'nothing to frame means a plain originals export');

// The archive keeps the v2 contract: every source in originals/, one images/ file per item.
const copies = plan.items.map((item, i) => item.framed ? new Blob([`framed ${i + 1}`], { type: 'image/jpeg' }) : item.item.file);
const zip = await encodeBundleArchive(draft, copies, draft.pages.map(() => sheet));
const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
const manifest = JSON.parse(strFromU8(files['bundle.json']));
assert.equal(manifest.version, 2);
assert.equal(manifest.postingCopies, true);
assert.equal(strFromU8(files['images/01_photo-1.jpg']), 'framed 1');
assert.equal(strFromU8(files['images/09_clip.mp4']), 'video bytes', 'a video keeps its own extension in images/');
assert.equal(strFromU8(files['images/10_photo-10.jpg']), 'photo 10', 'an original-ratio page keeps its untouched photo');
assert.equal(strFromU8(files['originals/09_clip.mp4']), 'video bytes');
assert.equal(files['images/09_clip.jpg'], undefined);
assert.ok(files['contact-sheet-1.jpg'] && files['contact-sheet-2.jpg']);

const postingPlan = strFromU8(files['POSTING_PLAN.md']);
for (const path of ['images/01_photo-1.jpg', 'images/09_clip.mp4', 'images/10_photo-10.jpg']) assert.ok(postingPlan.includes(`\`${path}\``), `plan names ${path}`);
assert.ok(postingPlan.includes('PORTRAIT') && postingPlan.includes('ORIGINAL'), 'plan lists each page ratio');

const restored = await restoreBundleZip(new File([zip], 'mixed.zip'));
assert.deepEqual(await Promise.all(bundleItems(restored).map((item) => item.file.text())), [...Array.from({ length: 8 }, (_, i) => `photo ${i + 1}`), 'video bytes', 'photo 10', 'photo 11']);
assert.deepEqual(restored.pages.map((page) => page.ratio), ['portrait', 'original']);

// A framed copy is still capped, while an untouched video copy may exceed the image limit.
const bigClip = new File([new Uint8Array(26 * 1024 * 1024)], 'big.mp4', { type: 'video/mp4' });
const videoDraft = createBundle([photo(1), bigClip]);
videoDraft.pages[0].ratio = 'square';
const videoPlan = planPostingExport(videoDraft, true);
await encodeBundleArchive(videoDraft, [new Blob(['framed']), bigClip], [sheet]);
assert.deepEqual(videoPlan.items.map((item) => item.framed), [true, false]);
await assert.rejects(encodeBundleArchive(videoDraft, [new Blob([new Uint8Array(26 * 1024 * 1024)]), bigClip], [sheet]), /Posting copy exceeds/);
await assert.rejects(encodeBundleArchive(videoDraft, [new Blob(['framed'])], [sheet]), /do not match/);
console.log('Posting exports: per-page framing, untouched videos and original pages, plan paths and v2 layout passed.');
