import assert from 'node:assert/strict';
import { BUNDLE_SELECTION_LIMIT, bundleItems, createBundle, listBundles, loadBundle, reconcileBundle, saveBundle, validateBundle } from '../utils/bundles.ts';
import { appendBundleAssets, toggleSelection } from '../utils/gallery.ts';
import { installMemoryIndexedDB } from './helpers/memory-indexeddb.mjs';

const photo = (id) => ({ id, file: new File([`bytes-${id}`], `${id}.jpg`, { type: 'image/jpeg', lastModified: 1 }) });
const photos = (count, prefix = 'p') => Array.from({ length: count }, (_, i) => photo(`${prefix}${i + 1}`));
const ids = (draft) => draft.pages.map((page) => page.items.map((item) => item.id));
const settings = ({ ratio, width, background }) => ({ ratio, width, background });
const edits = ({ crop, title, caption }) => ({ crop, title, caption });

/** Three pages that differ in every page setting, with unique edits on every item. */
function mixedDraft() {
  const item = (id, n) => ({ ...photo(id), crop: { fit: n % 2 ? 'cover' : 'contain', zoom: 1 + n / 10, x: n / 10, y: 1 - n / 10 }, title: `Title ${id}`, caption: `Caption ${id} #tag` });
  return validateBundle({
    version: 2, id: 'mixed', name: 'Mixed', updatedAt: 1,
    pages: [
      { id: 'pageA', ratio: 'portrait', width: 1080, background: '#aa0000', items: [item('a1', 1), item('a2', 2), item('a3', 3)] },
      { id: 'pageB', ratio: 'original', width: 2160, background: '#00bb00', items: [item('b1', 4), item('b2', 5)] },
      { id: 'pageC', ratio: 'landscape', width: 2160, background: '#0000cc', items: [item('c1', 6), item('c2', 7)] },
    ],
  });
}
const pick = (draft, order) => { const byId = new Map(bundleItems(draft).map((item) => [item.id, item])); return order.map((id) => byId.get(id) ?? photo(id)); };
const assertEditsKept = (before, after) => {
  const original = new Map(bundleItems(before).map((item) => [item.id, item]));
  for (const item of bundleItems(after)) {
    const source = original.get(item.id);
    if (!source) continue;
    assert.deepEqual(edits(item), edits(source), `${item.id} keeps its crop, title and caption`);
    assert.equal(item.file, source.file, `${item.id} keeps its media`);
  }
};
const assertMirrorsFirstPage = (draft) => assert.deepEqual([draft.items, settings(draft)], [draft.pages[0].items, settings(draft.pages[0])]);

// New bundles use the gallery's own identities.
const ten = reconcileBundle(null, photos(10)).draft;
assert.deepEqual(ids(ten).map((page) => page.length), [9, 1]);
assert.deepEqual(ids(ten).flat(), photos(10).map((item) => item.id), 'gallery identities are preserved');
assert.throws(() => reconcileBundle(null, photos(BUNDLE_SELECTION_LIMIT + 1)), /1–20 items/);
assert.throws(() => reconcileBundle(null, []), /1–20 items/);

// An unchanged selection is the same draft, so its saved state survives.
const mixed = mixedDraft();
const same = reconcileBundle(mixed, bundleItems(mixed));
assert.equal(same.draft, mixed);
assert.deepEqual(same.moved, []);

// Removing items keeps every survivor on its own page with its own settings.
const removed = reconcileBundle(mixed, pick(mixed, ['a1', 'a3', 'b2', 'c1', 'c2']));
assert.deepEqual(ids(removed.draft), [['a1', 'a3'], ['b2'], ['c1', 'c2']]);
assert.deepEqual(removed.draft.pages.map(settings), mixed.pages.map(settings));
assert.deepEqual(removed.moved, []);
assertEditsKept(mixed, removed.draft);

// Removing a whole page (including page 1) drops only that page.
for (const [gone, order, pageIds] of [['A', ['b1', 'b2', 'c1', 'c2'], ['pageB', 'pageC']], ['B', ['a1', 'a2', 'a3', 'c1', 'c2'], ['pageA', 'pageC']], ['C', ['a1', 'a2', 'a3', 'b1', 'b2'], ['pageA', 'pageB']]]) {
  const { draft, moved } = reconcileBundle(mixed, pick(mixed, order));
  assert.deepEqual(draft.pages.map((page) => page.id), pageIds, `page ${gone} is dropped`);
  assert.deepEqual(draft.pages.map(settings), mixed.pages.filter((page) => pageIds.includes(page.id)).map(settings));
  assert.deepEqual(moved, []);
  assertEditsKept(mixed, draft);
  assertMirrorsFirstPage(draft);
}

// Reordering inside a page changes order only.
const inside = reconcileBundle(mixed, pick(mixed, ['a3', 'a1', 'a2', 'b1', 'b2', 'c2', 'c1']));
assert.deepEqual(ids(inside.draft), [['a3', 'a1', 'a2'], ['b1', 'b2'], ['c2', 'c1']]);
assert.deepEqual(inside.moved, []);
assertEditsKept(mixed, inside.draft);

// Reordering across pages follows the tray and reports exactly what changed framing.
const across = reconcileBundle(mixed, pick(mixed, ['c2', 'a1', 'a2', 'a3', 'b1', 'b2', 'c1']));
assert.deepEqual(ids(across.draft), [['c2', 'a1', 'a2'], ['a3', 'b1'], ['b2', 'c1']]);
assert.deepEqual(across.draft.pages.map(settings), mixed.pages.map(settings), 'page settings are never merged or lost');
assert.deepEqual(across.moved.map((item) => item.id), ['c2', 'a3', 'b2']);
assertEditsKept(mixed, across.draft);

// Removing, reordering and adding at once.
const combined = reconcileBundle(mixed, pick(mixed, ['b2', 'a1', 'a3', 'new1', 'c1', 'c2']));
assert.deepEqual(ids(combined.draft), [['b2', 'a1'], ['a3'], ['new1', 'c1', 'c2']]);
assert.deepEqual(combined.moved.map((item) => item.id), ['b2', 'a3']);
assertEditsKept(mixed, combined.draft);
assert.equal(bundleItems(combined.draft).find((item) => item.id === 'new1').crop.zoom, 1, 'new items start with the default crop');

// Items crossing between pages with identical settings need no warning.
const uniform = reconcileBundle(ten, pick(ten, ['p10', ...photos(9).map((item) => item.id)]));
assert.deepEqual(ids(uniform.draft)[1], ['p9']);
assert.deepEqual(uniform.moved, []);

// New items fill the last page, then overflow into a page with the same settings.
const grown = reconcileBundle(mixed, [...bundleItems(mixed), ...photos(9, 'n')]);
assert.deepEqual(ids(grown.draft).map((page) => page.length), [3, 2, 9, 2]);
assert.deepEqual(settings(grown.draft.pages[3]), settings(mixed.pages[2]));
assert.equal(new Set(grown.draft.pages.map((page) => page.id)).size, 4);

// Replacing the whole selection keeps the bundle and its page-1 settings.
const replaced = reconcileBundle(mixed, photos(2, 'z'));
assert.deepEqual([replaced.draft.id, replaced.draft.name, ids(replaced.draft)], ['mixed', 'Mixed', [['z1', 'z2']]]);
assert.deepEqual(settings(replaced.draft.pages[0]), settings(mixed.pages[0]));
assert.equal(reconcileBundle({ ...mixed, name: '' }, pick(mixed, ['a1'])).draft.name, '', 'an unnamed draft can still be edited');

// Larger existing bundles open whole, can shrink, and cannot be grown past the limit.
const large = validateBundle({ version: 2, id: 'large', name: 'Large', updatedAt: 1, pages: Array.from({ length: 20 }, (_, p) => ({ id: `lp${p}`, ratio: 'square', width: 1080, background: '#ffffff', items: photos(9, `l${p}_`).map((item) => ({ ...item, crop: mixed.items[0].crop })) })) });
const largeIds = ids(large).flat();
assert.equal(largeIds.length, 180);
assert.equal(bundleItems(reconcileBundle(large, bundleItems(large).slice(1)).draft).length, 179);
assert.throws(() => reconcileBundle(large, [...bundleItems(large).slice(1), photo('extra')]), /1–20 items/);
assert.equal(toggleSelection(largeIds, [...largeIds, 'extra'], 'extra', null, false, 20), largeIds, 'adding past the limit changes nothing');
assert.equal(toggleSelection(largeIds, [...largeIds, 'extra'], 'extra', largeIds[0], true, 20).length, 180, 'a range never truncates');
assert.equal(toggleSelection(largeIds, largeIds, largeIds[5], null, false, 20).length, 179, 'removing one removes only one');

// Save, reload and reopen a ten-item bundle that includes a video on page 2.
const store = installMemoryIndexedDB();
try {
  const clip = { id: 'clip', file: new File(['video'], 'clip.mp4', { type: 'video/mp4', lastModified: 2 }) };
  const original = reconcileBundle(null, [...photos(9), clip]).draft;
  original.pages[1].ratio = 'landscape';
  original.pages[1].items[0].caption = 'Page two caption';
  await saveBundle(original);
  assert.equal((await listBundles())[0].count, 10, 'the saved list counts media, not pages');
  const reopened = await loadBundle(original.id);
  assert.deepEqual(ids(reopened), ids(original), 'identities survive storage');

  const library = appendBundleAssets([], reopened);
  assert.deepEqual(library.map((asset) => asset.id), ids(original).flat(), 'every page returns to the gallery');
  assert.equal(library[9].isVideo, true, 'reopened videos stay videos');
  assert.equal(library[0].isVideo, false);
  assert.equal(appendBundleAssets(library, reopened).length, 10, 'reopening twice adds nothing');
  assert.equal(reconcileBundle(reopened, library).draft, reopened, 'reopening without changes keeps the bundle intact');

  // Edit after reopening, save again and reload.
  await saveBundle(reconcileBundle(reopened, library.filter((asset) => asset.id !== 'p3')).draft);
  const edited = await loadBundle(original.id);
  assert.deepEqual(ids(edited).map((page) => page.length), [8, 1]);
  assert.equal(edited.pages[1].ratio, 'landscape');
  assert.equal(edited.pages[1].items[0].caption, 'Page two caption');
  assert.equal((await listBundles())[0].count, 9);

  // Mixed settings survive a cross-page edit followed by save and reload.
  await saveBundle(combined.draft);
  const mixedAgain = await loadBundle('mixed');
  assert.deepEqual(ids(mixedAgain), ids(combined.draft));
  assert.deepEqual(mixedAgain.pages.map(settings), combined.draft.pages.map(settings));
  assertEditsKept(combined.draft, mixedAgain);

  // A bundle removed elsewhere is reported as missing, not as damaged.
  await assert.rejects(loadBundle('missing_bundle'), /^Error: Saved bundle was not found\.$/);
  store.delete(original.id);
  await assert.rejects(loadBundle(original.id), /Saved bundle was not found/);
  store.set('damaged', { version: 2, id: 'damaged', name: 'Damaged', pages: [], updatedAt: 1 });
  await assert.rejects(loadBundle('damaged'), /incomplete/, 'a damaged record still reports its validation error');

  // Legacy v1 records are counted and migrated from their flat list.
  const legacy = createBundle(photos(20).map((item) => item.file));
  store.set('legacy', { version: 1, id: 'legacy', name: 'Legacy', items: bundleItems(legacy), ratio: 'square', width: 1080, background: '#123456', updatedAt: 1 });
  assert.equal((await listBundles()).find((entry) => entry.id === 'legacy').count, 20);
  const migrated = await loadBundle('legacy');
  assert.deepEqual(ids(migrated).map((page) => page.length), [9, 9, 2]);
  assert.ok(migrated.pages.every((page) => page.ratio === 'square' && page.width === 1080 && page.background === '#123456'));
} finally { delete globalThis.indexedDB; }

assert.throws(() => validateBundle({ ...mixed, pages: [mixed.pages[0], { ...mixed.pages[1], items: [mixed.pages[0].items[0]] }] }), /duplicate/, 'identities are unique across pages');
assert.throws(() => validateBundle({ version: 1, id: 'v1', name: 'Bad', updatedAt: 1, items: bundleItems(mixed), ratio: 'wide', width: 1080, background: '#ffffff' }), /page/, 'migrated drafts pass full validation');
console.log('Bundle pages: identities, removal, reordering, additions, reopen, counts and large bundles passed.');
