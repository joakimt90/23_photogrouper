import assert from 'node:assert/strict';
import { MAX_BUNDLE_BYTES, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, bundleMediaProblem, isImportable, mediaKind } from '../utils/media.ts';
import { appendGalleryAssets } from '../utils/gallery.ts';
import { createBundle, validateBundle } from '../utils/bundles.ts';

const MIB = 1024 * 1024;
// Reports a large size without allocating it, so limits can be tested at their exact edge.
const sized = (name, type, size) => {
  const file = new File(['x'], name, { type, lastModified: 1 });
  Object.defineProperty(file, 'size', { value: size });
  return file;
};

assert.deepEqual([MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MAX_BUNDLE_BYTES], [25 * MIB, 500 * MIB, 500 * MIB]);
assert.equal(mediaKind({ name: 'a.JPG', type: 'video/mp4' }), 'image', 'a known extension wins over MIME');
assert.equal(mediaKind({ name: 'a.mp4', type: '' }), 'video');
assert.equal(mediaKind({ name: 'camera-roll', type: 'video/mp4' }), 'video', 'MIME is the fallback');
assert.equal(mediaKind({ name: 'notes.txt', type: 'text/plain' }), null);

// Every layer agrees at, and one byte past, each documented limit.
for (const [name, type, limit] of [['a.jpg', 'image/jpeg', MAX_IMAGE_BYTES], ['a.mp4', 'video/mp4', MAX_VIDEO_BYTES], ['a.webm', '', MAX_VIDEO_BYTES]]) {
  const fits = sized(name, type, limit), over = sized(name, type, limit + 1);
  assert.equal(isImportable(fits), true);
  assert.equal(isImportable(over), false);
  assert.equal(appendGalleryAssets([], [fits, over]).length, 1, `${name}: gallery import obeys the limit`);
  assert.equal(createBundle([fits]).pages[0].items[0].file, fits, `${name}: bundle creation accepts the limit`);
  assert.throws(() => createBundle([over]), new RegExp(`"${name.replace('.', '\\.')}" is oversized: the limit is ${limit / MIB} MiB`));
  const draft = createBundle([fits]);
  assert.throws(() => validateBundle({ ...draft, pages: [{ ...draft.pages[0], items: [{ ...draft.items[0], file: over }] }] }), /oversized/);
}

const video26 = new File([new Uint8Array(26 * MIB)], 'clip.mp4', { type: 'video/mp4', lastModified: 1 });
assert.equal(createBundle([video26, sized('a.jpg', 'image/jpeg', 10)]).items.length, 2, 'a 26 MiB video can be bundled');
assert.throws(() => createBundle([sized('a.mp4', 'video/mp4', MAX_VIDEO_BYTES), sized('b.jpg', 'image/jpeg', 1)]), /500 MiB source limit/);

const mkv = sized('clip.mkv', 'video/x-matroska', 10);
assert.equal(isImportable(mkv), true, 'MKV stays browsable');
assert.match(bundleMediaProblem(mkv), /"clip\.mkv" cannot be bundled\. Use an MP4, MOV, WebM or M4V video/);
assert.throws(() => createBundle([mkv]), /MP4, MOV, WebM or M4V/);
assert.throws(() => createBundle([sized('empty.jpg', 'image/jpeg', 0)]), /"empty\.jpg" is empty/);
console.log('Media kinds and limits agree across gallery import, bundle creation and validation.');
