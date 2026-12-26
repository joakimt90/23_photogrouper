import { strFromU8, strToU8, Zip, ZipPassThrough } from 'fflate';
import { MAX_BUNDLE_BYTES, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, bundleMediaProblem, isBundleFileName, isVideoFile, maxMediaBytes } from './media';

export type BundleRatio = 'original' | 'square' | 'portrait' | 'tall' | 'landscape';
export interface BundleCrop { fit: 'cover' | 'contain'; zoom: number; x: number; y: number }
export interface BundleItem { id: string; file: File; crop: BundleCrop; caption?: string; title?: string }
export interface BundlePage { id: string; items: BundleItem[]; ratio: BundleRatio; width: 1080 | 2160; background: string }
/** `pages` is authoritative. The top-level item and framing fields only mirror page 1. */
export interface BundleDraft {
  version: 2; id: string; name: string;
  items: BundleItem[]; ratio: BundleRatio; width: 1080 | 2160; background: string;
  pages: BundlePage[]; updatedAt: number;
}
export const DEFAULT_BUNDLE_CROP: BundleCrop = { fit: 'cover', zoom: 1, x: .5, y: .5 };
export const BUNDLE_RATIOS: Array<{ id: BundleRatio; label: string; ratio: number | null }> = [
  { id: 'original', label: 'Original proportions', ratio: null },
  { id: 'square', label: 'Square · 1:1', ratio: 1 },
  { id: 'portrait', label: 'Portrait · 4:5', ratio: 4 / 5 },
  { id: 'tall', label: 'Tall portrait · 3:4', ratio: 3 / 4 },
  { id: 'landscape', label: 'Landscape · 1.91:1', ratio: 1.91 },
];
const MAX_PAGE_ITEMS = 9;
const MAX_PAGES = 20;
// Archive limits follow from the largest supported bundle: 20 pages of 9 items, each stored as
// an original and a posting copy, plus one contact sheet per page, the manifest and the plan.
const MAX_ITEMS = MAX_PAGES * MAX_PAGE_ITEMS;
export const MAX_ZIP_ENTRIES = MAX_ITEMS * 2 + MAX_PAGES + 2;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_PLAN_BYTES = 4 * 1024 * 1024;
const MAX_SHEET_BYTES = 10 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = MAX_BUNDLE_BYTES * 2 + MAX_PAGES * MAX_SHEET_BYTES + MAX_MANIFEST_BYTES + MAX_PLAN_BYTES;
const MAX_V1_ITEMS = 20;
/** How many items the gallery lets a user pick. Larger stored bundles still open in full. */
export const BUNDLE_SELECTION_LIMIT = 20;
const MAX_CAPTION = 4000;
const MAX_TITLE = 120;
const DB_NAME = 'photo-grouper-bundles-v1';
const STORE = 'bundles';
function fail(message: string): never { throw new Error(message); }
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(v);
const validName = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 80 && !/[\u0000-\u001f]/.test(v);
const validFileName = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255 && !/[\\/\u0000-\u001f]/.test(v) && v !== '.' && v !== '..';
const validMime = (v: unknown): v is string => typeof v === 'string' && v.length <= 100 && !/[\u0000-\u001f\u007f]/.test(v);
function validateCrop(value: unknown): BundleCrop {
  if (!object(value) || !['cover', 'contain'].includes(String(value.fit)) || !finite(value.zoom) || value.zoom < 1 || value.zoom > 3 || !finite(value.x) || value.x < 0 || value.x > 1 || !finite(value.y) || value.y < 0 || value.y > 1) fail('Invalid bundle crop settings.');
  return { fit: value.fit as BundleCrop['fit'], zoom: value.zoom as number, x: value.x as number, y: value.y as number };
}
const optionalText = (value: unknown, max: number) => typeof value === 'string' && value.length <= max ? value : undefined;
interface Budget { bytes: number }
/** Validates one item. `ids` spans the whole bundle: pages and items share one identity space. */
function validateItem(value: unknown, ids: Set<string>, budget: Budget): BundleItem {
  if (!object(value) || !validId(value.id) || !(value.file instanceof File)) fail('Bundle contains an invalid item.');
  if (ids.has(value.id)) fail('Bundle contains a duplicate item.');
  const file = value.file;
  if (!validFileName(file.name) || !validMime(file.type) || !finite(file.lastModified)) fail('Bundle contains a file with an invalid name, type or date.');
  const problem = bundleMediaProblem(file);
  if (problem) fail(problem);
  ids.add(value.id); budget.bytes += file.size;
  return { id: value.id, file, crop: validateCrop(value.crop), caption: optionalText(value.caption, MAX_CAPTION), title: optionalText(value.title, MAX_TITLE) };
}
function validatePage(value: unknown, ids: Set<string>, budget: Budget): BundlePage {
  if (!object(value) || !validId(value.id) || ids.has(value.id) || !BUNDLE_RATIOS.some((r) => r.id === value.ratio) || (value.width !== 1080 && value.width !== 2160) || !/^#[0-9a-fA-F]{6}$/.test(String(value.background)) || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > MAX_PAGE_ITEMS) fail('Invalid bundle page.');
  ids.add(value.id);
  const items = value.items.map((item: unknown) => validateItem(item, ids, budget));
  return { id: value.id, items, ratio: value.ratio as BundleRatio, width: value.width, background: value.background as string };
}
export function safeBundleName(name: string) {
  return name.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[.\-]+|[.\-]+$/g, '').slice(0, 80) || 'post-bundle';
}
/** Archive paths for item `index`, safe to restore even when the source name is cut mid-name. */
function archivePaths(file: File, index: number, posting: boolean, framed = true) {
  const prefix = String(index + 1).padStart(2, '0');
  const extension = file.name.match(/\.([^.]+)$/)![1].toLowerCase();
  const stem = safeBundleName(file.name.replace(/\.[^.]+$/, '')).slice(0, 70).replace(/[.\-]+$/, '') || 'item';
  const original = `${prefix}_${stem}.${extension}`;
  if (!posting) return { imagePath: `images/${original}`, originalPath: `images/${original}` };
  // Only a rendered photo becomes a JPEG; videos and original-ratio pages keep their own extension.
  return { imagePath: framed ? `images/${prefix}_${stem}.jpg` : `images/${original}`, originalPath: `originals/${original}` };
}
export interface PostingPlanItem { page: number; item: BundleItem; framed: boolean }
/**
 * Decides posting copies page by page. A photo is framed only when its own page has a ratio;
 * videos and original-ratio pages are exported untouched. When nothing would be framed, the
 * export stays a plain originals archive.
 */
export function planPostingExport(draft: BundleDraft, includePosting: boolean) {
  let offset = 0;
  const pages = draft.pages.map((page, index) => { const entry = { page, index, offset }; offset += page.items.length; return entry; });
  const items: PostingPlanItem[] = pages.flatMap(({ page, index }) => page.items.map((item) => ({ page: index, item, framed: includePosting && page.ratio !== 'original' && !isVideoFile(item.file) })));
  return { posting: items.some((item) => item.framed), pages, items };
}
export const bundleItems = (draft: Pick<BundleDraft, 'pages'>): BundleItem[] => draft.pages.flatMap((page) => page.items);
/** Splits a flat item list into pages of nine that share one set of framing settings. */
function paginate<T>(items: T[], settings: { ratio: BundleRatio; width: 1080 | 2160; background: string }) {
  const pages: Array<{ id: string; ratio: BundleRatio; width: 1080 | 2160; background: string; items: T[] }> = [];
  for (let index = 0; index < items.length; index += MAX_PAGE_ITEMS) {
    pages.push({ id: crypto.randomUUID(), ratio: settings.ratio, width: settings.width, background: settings.background, items: items.slice(index, index + MAX_PAGE_ITEMS) });
  }
  return pages;
}
export function validateBundle(value: unknown): BundleDraft {
  if (!object(value) || !validId(value.id) || !validName(value.name) || !finite(value.updatedAt) || value.updatedAt < 0) fail('Invalid or incomplete bundle.');
  let source = value.pages;
  if (value.version === 1) {
    if (!Array.isArray(value.items) || value.items.length > MAX_V1_ITEMS) fail('Invalid or incomplete bundle.');
    source = paginate(value.items, value as unknown as BundlePage);
  } else if (value.version !== 2) fail('Invalid or incomplete bundle.');
  if (!Array.isArray(source) || source.length < 1 || source.length > MAX_PAGES) fail('Invalid or incomplete bundle.');
  const ids = new Set<string>(), budget: Budget = { bytes: 0 };
  const pages = source.map((page: unknown) => validatePage(page, ids, budget));
  if (budget.bytes > MAX_BUNDLE_BYTES) fail('Bundle exceeds the 500 MiB source limit.');
  const { items, ratio, width, background } = pages[0];
  return { version: 2, id: value.id, name: value.name.trim(), items, ratio, width, background, pages, updatedAt: value.updatedAt };
}
/**
 * Applies the gallery selection to a bundle, or starts a new one when `draft` is null.
 *
 * Item order follows the selection, and crop, title and caption follow the item. Each page keeps
 * its settings and as many items as it still has selected; new items fill the last page and then
 * overflow. `moved` lists existing items that landed on a page with different framing settings.
 */
export function reconcileBundle(draft: BundleDraft | null, selection: Array<Pick<BundleItem, 'id' | 'file'>>): { draft: BundleDraft; moved: BundleItem[] } {
  const existing = new Map((draft?.pages ?? []).flatMap((page) => page.items.map((item) => [item.id, { item, page }] as const)));
  if (draft && selection.length === existing.size && bundleItems(draft).every((item, index) => item.id === selection[index].id)) return { draft, moved: [] };
  const added = selection.filter(({ id }) => !existing.has(id)).length;
  if (!selection.length || (added && selection.length > BUNDLE_SELECTION_LIMIT)) fail(`Bundle is incomplete or too large. Choose 1–${BUNDLE_SELECTION_LIMIT} items.`);

  const items = selection.map(({ id, file }) => existing.get(id)?.item ?? { id, file, crop: { ...DEFAULT_BUNDLE_CROP } });
  const selected = new Set(selection.map(({ id }) => id));
  const pages: BundlePage[] = [];
  let cursor = 0, unplaced = added;
  const kept = (draft?.pages ?? []).map((page) => ({ page, count: page.items.filter((item) => selected.has(item.id)).length })).filter(({ count }) => count);
  for (const [index, { page, count }] of kept.entries()) {
    const extra = index === kept.length - 1 ? Math.min(unplaced, MAX_PAGE_ITEMS - count) : 0;
    pages.push({ ...page, items: items.slice(cursor, cursor + count + extra) });
    cursor += count + extra; unplaced -= extra;
  }
  pages.push(...paginate(items.slice(cursor), pages.at(-1) ?? draft?.pages[0] ?? { ratio: 'original', width: 2160, background: '#ffffff' }));

  const next = validateBundle({ version: 2, id: draft?.id ?? crypto.randomUUID(), name: draft?.name.trim() || 'Untitled bundle', pages, updatedAt: Date.now() });
  const moved = next.pages.flatMap((page) => page.items.filter((item) => {
    const before = existing.get(item.id)?.page;
    return before && (before.ratio !== page.ratio || before.width !== page.width || before.background !== page.background);
  }));
  return { draft: draft ? { ...next, name: draft.name } : next, moved };
}
export function createBundle(files: File[]): BundleDraft {
  return reconcileBundle(null, files.map((file) => ({ id: crypto.randomUUID(), file }))).draft;
}
export function postingPlacement(iw: number, ih: number, w: number, h: number, crop: BundleCrop) {
  if (![iw, ih, w, h].every((v) => finite(v) && v > 0)) fail('Invalid image dimensions.');
  const clean = validateCrop(crop);
  const scale = clean.fit === 'contain' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih) * clean.zoom;
  const width = iw * scale, height = ih * scale;
  return { x: (w - width) * (clean.fit === 'contain' ? .5 : clean.x) || 0, y: (h - height) * (clean.fit === 'contain' ? .5 : clean.y) || 0, width, height };
}
async function imageFor(file: Blob) {
  const url = URL.createObjectURL(file);
  const image = new Image();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    image.src = url;
    await Promise.race([image.decode(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Image decoding timed out.')), 15000); })]);
    if (!image.naturalWidth || !image.naturalHeight) fail('Image has no dimensions.');
    return { image, release: () => { image.src = ''; URL.revokeObjectURL(url); } };
  } catch (error) { image.src = ''; URL.revokeObjectURL(url); throw error; }
  finally { if (timer) clearTimeout(timer); }
}
async function canvasBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Image encoding timed out.')), 15000);
    canvas.toBlob((blob) => { clearTimeout(timer); if (blob) resolve(blob); else reject(new Error('Image encoding failed.')); }, 'image/jpeg', .95);
  });
}
export async function renderBundleImage(file: File, ratio: BundleRatio, width: number, crop: BundleCrop, background: string): Promise<Blob> {
  if (isVideoFile(file)) return file;
  const value = BUNDLE_RATIOS.find((r) => r.id === ratio)?.ratio;
  if (!value) return file;
  if (![1080, 2160].includes(width) || !/^#[0-9a-fA-F]{6}$/.test(background)) fail('Invalid posting image settings.');
  const source = await imageFor(file);
  try {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = Math.round(width / value);
    const ctx = canvas.getContext('2d'); if (!ctx) fail('Canvas unavailable.');
    ctx.fillStyle = background; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const placement = postingPlacement(source.image.naturalWidth, source.image.naturalHeight, canvas.width, canvas.height, crop);
    ctx.drawImage(source.image, placement.x, placement.y, placement.width, placement.height);
    return await canvasBlob(canvas);
  } finally { source.release(); }
}
/** Flattens a v2 bundle into the legacy v1 shape for archive encoding. */
export function flattenBundle(draft: BundleDraft): Required<Pick<BundleDraft, 'items' | 'ratio' | 'width' | 'background'>> {
  const items: BundleItem[] = [];
  let ratio: BundleRatio = 'original'; let width: 1080 | 2160 = 2160; let background = '#ffffff';
  for (const page of draft.pages) {
    items.push(...page.items); ratio = page.ratio; width = page.width; background = page.background;
  }
  return { items, ratio, width, background };
}
interface ManifestItem { id: string; originalPath: string; imagePath: string; fileName: string; type: string; lastModified: number; size: number; sha256: string; crop: BundleCrop; caption?: string; title?: string }
interface PageManifest { id: string; ratio: BundleRatio; width: 1080 | 2160; background: string; items: ManifestItem[] }
interface BundleManifest { format: 'photo-grouper-bundle'; version: number; id: string; name: string; updatedAt: number; postingCopies: boolean; pages: PageManifest[] }
async function sha256(bytes: Uint8Array) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)), (v) => v.toString(16).padStart(2, '0')).join(''); }
async function contactSheet(items: BundleItem[], postingBlobs?: Blob[], offset = 0) {
  const columns = 4, cell = 240, rows = Math.ceil(items.length / columns);
  const canvas = document.createElement('canvas'); canvas.width = columns * cell; canvas.height = rows * (cell + 30) + 50;
  const ctx = canvas.getContext('2d'); if (!ctx) fail('Canvas unavailable.');
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#111111'; ctx.font = '20px sans-serif'; ctx.fillText('Photo Grouper bundle', 12, 30, canvas.width - 24);
  for (const [index, item] of items.entries()) {
    const blob = postingBlobs?.[index] ?? item.file;
    if (isVideoFile(item.file)) {
      const x = (index % columns) * cell, y = Math.floor(index / columns) * (cell + 30) + 50;
      ctx.fillStyle = '#1e293b'; ctx.fillRect(x + 6, y, cell - 12, cell);
      ctx.fillStyle = '#f59e0b'; ctx.font = 'bold 22px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('▶ VIDEO', x + cell / 2, y + cell / 2); ctx.textAlign = 'left';
      ctx.fillStyle = '#111111'; ctx.font = '14px sans-serif'; ctx.fillText(`${String(offset + index + 1).padStart(2, '0')} · ${item.file.name}`, x + 6, y + cell + 20, cell - 12);
      continue;
    }
    const source = await imageFor(blob);
    try {
      const x = (index % columns) * cell, y = Math.floor(index / columns) * (cell + 30) + 50;
      const p = postingPlacement(source.image.naturalWidth, source.image.naturalHeight, cell - 12, cell, { ...DEFAULT_BUNDLE_CROP, fit: 'contain' });
      ctx.drawImage(source.image, x + 6 + p.x, y + p.y, p.width, p.height);
      ctx.fillStyle = '#111111'; ctx.font = '14px sans-serif'; ctx.fillText(`${String(offset + index + 1).padStart(2, '0')} · ${item.file.name}`, x + 6, y + cell + 20, cell - 12);
    } finally { source.release(); }
  }
  return canvasBlob(canvas);
}

export async function encodeBundleArchive(input: BundleDraft, postingBlobs?: Blob[], sheets?: Blob[], onProgress?: (text: string) => void): Promise<Blob> {
  const draft = validateBundle(input);
  const flattened = flattenBundle(draft);
  const posting = !!postingBlobs;
  const plan = planPostingExport(draft, posting);
  if (posting && (!plan.posting || postingBlobs.length !== plan.items.length)) fail('Posting copies do not match the bundle.');
  const manifest: BundleManifest = { format: 'photo-grouper-bundle', version: 2, id: draft.id, name: draft.name, updatedAt: draft.updatedAt, postingCopies: posting, pages: [] };
  let offset = 0;
  for (const page of draft.pages) {
    const pageItems: ManifestItem[] = [];
    for (const item of page.items) {
      const { imagePath, originalPath } = archivePaths(item.file, offset, posting, plan.items[offset].framed);
      offset += 1;
      const hash = await sha256(new Uint8Array(await item.file.arrayBuffer()));
      pageItems.push({ id: item.id, originalPath, imagePath, fileName: item.file.name, type: item.file.type, lastModified: item.file.lastModified, size: item.file.size, sha256: hash, crop: item.crop, ...(item.caption ? { caption: item.caption } : {}), ...(item.title ? { title: item.title } : {}) });
    }
    manifest.pages.push({ id: page.id, ratio: page.ratio, width: page.width, background: page.background, items: pageItems });
  }
  const manifestBytes = strToU8(JSON.stringify(manifest, null, 2));
  const notes = flattened.items.some((item) => item.caption || item.title) ? postingPlan(draft, manifest) : null;
  const planBytes = notes ? strToU8(notes) : null;
  const entries: Array<[string, Blob]> = manifest.pages.flatMap((page, p) => page.items.flatMap((item, i): Array<[string, Blob]> => {
    const copy = postingBlobs?.[draft.pages.slice(0, p).reduce((sum, earlier) => sum + earlier.items.length, 0) + i];
    return posting && copy ? [[item.originalPath, draft.pages[p].items[i].file], [item.imagePath, copy]] : [[item.imagePath, draft.pages[p].items[i].file]];
  }));
  entries.push(['bundle.json', new Blob([manifestBytes])]);
  if (planBytes) entries.push(['POSTING_PLAN.md', new Blob([planBytes])]);
  for (const [index, sheet] of (sheets ?? []).entries()) entries.push([`contact-sheet-${index + 1}.jpg`, sheet]);

  // Refuse to write a backup that this app's own restore would reject.
  if (manifestBytes.length > MAX_MANIFEST_BYTES || (planBytes && planBytes.length > MAX_PLAN_BYTES)) fail('Bundle notes are too large to export.');
  if (postingBlobs?.some((copy, index) => plan.items[index].framed && copy.size > MAX_IMAGE_BYTES)) fail('Posting copy exceeds 25 MiB.');
  if (sheets?.some((sheet) => sheet.size > MAX_SHEET_BYTES)) fail('Contact sheet exceeds 10 MiB.');
  if (entries.length > MAX_ZIP_ENTRIES || entries.reduce((sum, [, blob]) => sum + blob.size, 0) > MAX_ARCHIVE_BYTES - 1024 * 1024) fail('This bundle is too large to restore from a ZIP. Remove posting copies or some items.');

  const chunks: Blob[] = [];
  let zipError: Error | null = null;
  // Each finished chunk moves into Blob storage, so the archive is not held twice in memory.
  const zip = new Zip((error, data) => { if (error) zipError = error; else chunks.push(new Blob([new Uint8Array(data)])); });
  for (const [index, [path, blob]] of entries.entries()) {
    if (index < flattened.items.length * (posting ? 2 : 1)) onProgress?.(`Packing ${Math.floor(index / (posting ? 2 : 1)) + 1}/${flattened.items.length}`);
    const stream = new ZipPassThrough(path); zip.add(stream);
    const chunkSize = 4 * 1024 * 1024;
    for (let start = 0; start < blob.size; start += chunkSize) {
      stream.push(await readBytes(blob, start, start + chunkSize), start + chunkSize >= blob.size);
      if (zipError) throw zipError;
    }
    if (!blob.size) stream.push(new Uint8Array(), true);
    if (zipError) throw zipError;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  zip.end();
  if (zipError) throw zipError;
  return new Blob(chunks, { type: 'application/zip' });
}
function postingPlan(draft: BundleDraft, manifest: BundleManifest) {
  const items = manifest.pages.flatMap((page) => page.items);
  const lines = [
    `# Launch Plan: ${draft.name}`,
    '',
    `> **Total Posts:** ${items.length}`,
    `> **Aspect Ratio:** ${draft.pages.length === 1 ? draft.pages[0].ratio.toUpperCase() : draft.pages.map((page, index) => `page ${index + 1} ${page.ratio.toUpperCase()}`).join(', ')}`,
    `> **Generated by:** Photo Grouper Campaign Planner`,
    '',
    '---',
    '',
  ];
  items.forEach((item, index) => {
    lines.push(`### #${String(index + 1).padStart(2, '0')} • ${item.title || item.fileName}`);
    lines.push(`- **Format:** ${isVideoFile({ name: item.fileName, type: item.type }) ? 'Reel / Video' : 'Feed Photo'}`);
    lines.push(`- **File:** \`${item.imagePath}\``);
    lines.push('');
    lines.push('**Caption & Hashtags:**');
    lines.push('```text');
    lines.push(item.caption?.trim() || '#photography #photo');
    lines.push('```');
    lines.push('');
    lines.push('---');
    lines.push('');
  });
  return lines.join('\n');
}
export async function exportBundle(input: BundleDraft, includePosting: boolean, onProgress?: (text: string) => void): Promise<Blob> {
  const draft = validateBundle(input);
  const plan = planPostingExport(draft, includePosting);
  const copies: Blob[] = [];
  for (const [index, entry] of plan.items.entries()) {
    if (!plan.posting) break;
    onProgress?.(`Rendering ${index + 1}/${plan.items.length}`);
    const page = draft.pages[entry.page];
    copies.push(entry.framed ? await renderBundleImage(entry.item.file, page.ratio, page.width, entry.item.crop, page.background) : entry.item.file);
  }
  onProgress?.('Making contact sheet');
  const sheets: Blob[] = [];
  // Each sheet shows its own page, numbered as in the archive, using that page's posting copies.
  for (const { page, offset } of plan.pages) sheets.push(await contactSheet(page.items, plan.posting ? copies.slice(offset, offset + page.items.length) : undefined, offset));
  return encodeBundleArchive(draft, plan.posting ? copies : undefined, sheets, onProgress);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
interface ZipEntry { name: string; size: number; crc: number; start: number }
const readBytes = async (blob: Blob, start: number, end: number) => new Uint8Array(await blob.slice(start, end).arrayBuffer());
function entryLimit(name: string) {
  if (name === 'bundle.json') return MAX_MANIFEST_BYTES;
  if (name === 'POSTING_PLAN.md') return MAX_PLAN_BYTES;
  if (name.startsWith('contact-sheet')) return MAX_SHEET_BYTES;
  // Only a video original can exceed the image limit; the manifest re-checks each item.
  return /\.(mp4|mov|webm|m4v)$/i.test(name) ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
}
/** Validates the archive structure from small slices, so the whole ZIP is never held in memory. */
async function inspectZip(file: Blob): Promise<ZipEntry[]> {
  if (file.size < 22 || file.size > MAX_ARCHIVE_BYTES) fail('ZIP is empty or too large.');
  const tailStart = Math.max(0, file.size - 65557), tail = await readBytes(file, tailStart, file.size);
  const tailView = new DataView(tail.buffer);
  let end = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tailView.getUint32(i, true) === 0x06054b50 && tailStart + i + 22 + tailView.getUint16(i + 20, true) === file.size) { end = tailStart + i; break; }
  if (end < 0) fail('Unsupported ZIP archive.');
  const record = new DataView((await readBytes(file, end, end + 22)).buffer);
  if (record.getUint16(4, true) || record.getUint16(6, true)) fail('Unsupported ZIP archive.');
  const count = record.getUint16(10, true), directorySize = record.getUint32(12, true), start = record.getUint32(16, true);
  if (!count || count > MAX_ZIP_ENTRIES || count !== record.getUint16(8, true) || start + directorySize !== end) fail('Invalid ZIP directory.');
  const directory = await readBytes(file, start, end), view = new DataView(directory.buffer);
  let cursor = 0, total = 0;
  const entries: ZipEntry[] = [], names = new Set<string>();
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > directory.length || view.getUint32(cursor, true) !== 0x02014b50) fail('Invalid ZIP directory entry.');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true);
    const compressed = view.getUint32(cursor + 20, true), size = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true), extra = view.getUint16(cursor + 30, true), comment = view.getUint16(cursor + 32, true), local = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLength + extra + comment > directory.length || flags & ~(8 | 2048) || method !== 0 || compressed !== size || local + 30 > start) fail('Restore accepts only Photo Grouper app backup ZIPs with uncompressed entries.');
    const name = strFromU8(directory.subarray(cursor + 46, cursor + 46 + nameLength));
    if (!/^(bundle\.json|POSTING_PLAN\.md|contact-sheet(-\d+)?\.jpg|(?:images|originals)\/[a-zA-Z0-9_.-]+)$/.test(name) || name.includes('..') || names.has(name)) fail('ZIP contains unsafe or duplicate paths.');
    if (size > entryLimit(name)) fail('ZIP entry exceeds its size limit.');
    const header = await readBytes(file, local, local + 30);
    if (header.length < 30) fail('Invalid ZIP entry bounds.');
    const localView = new DataView(header.buffer);
    if (localView.getUint32(0, true) !== 0x04034b50 || localView.getUint16(8, true) !== method || localView.getUint16(6, true) !== flags) fail('ZIP local entry does not match directory.');
    const localNameLength = localView.getUint16(26, true), localExtra = localView.getUint16(28, true), dataStart = local + 30 + localNameLength + localExtra;
    if (dataStart + size > start || strFromU8(await readBytes(file, local + 30, local + 30 + localNameLength)) !== name) fail('Invalid ZIP entry bounds.');
    total += size; if (total > MAX_ARCHIVE_BYTES) fail('ZIP exceeds its total size limit.');
    names.add(name); entries.push({ name, size, crc: view.getUint32(cursor + 16, true), start: dataStart });
    cursor += 46 + nameLength + extra + comment;
  }
  if (cursor !== directory.length || !names.has('bundle.json')) fail('Bundle manifest is missing.');
  return entries;
}
function parseManifest(value: unknown): BundleManifest {
  if (!object(value) || value.format !== 'photo-grouper-bundle' || !validId(value.id) || !validName(value.name) || !finite(value.updatedAt) || value.updatedAt < 0 || typeof value.postingCopies !== 'boolean' || ![1, 2].includes(Number(value.version))) fail('Invalid bundle manifest.');
  const ids = new Set<string>(), originals = new Set<string>(), images = new Set<string>();
  const readItem = (item: unknown, globalIds: Set<string>): ManifestItem => {
    const globalSet = globalIds as Set<string>;
    if (!object(item) || !validId(item.id) || globalSet.has(item.id) || !validFileName(item.fileName) || !isBundleFileName(item.fileName) || typeof item.originalPath !== 'string' || typeof item.imagePath !== 'string' || !/^(images|originals)\/[a-zA-Z0-9_.-]+$/.test(item.originalPath) || !/^images\/[a-zA-Z0-9_.-]+$/.test(item.imagePath) || originals.has(item.originalPath) || images.has(item.imagePath) || !validMime(item.type) || !finite(item.lastModified) || !finite(item.size) || item.size <= 0 || item.size > maxMediaBytes({ name: item.fileName }) || !Number.isInteger(item.size) || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) fail('Invalid bundle image manifest.');
    if (value.postingCopies ? !item.originalPath.startsWith('originals/') : item.originalPath !== item.imagePath) fail('Bundle original mapping is inconsistent.');
    globalSet.add(item.id); originals.add(item.originalPath); images.add(item.imagePath);
    return { id: item.id, originalPath: item.originalPath, imagePath: item.imagePath, fileName: item.fileName, type: item.type, lastModified: item.lastModified, size: item.size, sha256: item.sha256, crop: validateCrop(item.crop), caption: optionalText(item.caption, MAX_CAPTION), title: optionalText(item.title, MAX_TITLE) };
  };
  const readPage = (page: unknown, pageIds: Set<string>): PageManifest => {
    if (!object(page) || !validId(page.id) || pageIds.has(page.id) || !BUNDLE_RATIOS.some((r) => r.id === page.ratio) || (page.width !== 1080 && page.width !== 2160) || !/^#[0-9a-fA-F]{6}$/.test(String(page.background)) || !Array.isArray(page.items) || !page.items.length || page.items.length > MAX_PAGE_ITEMS) fail('Invalid bundle page manifest.');
    pageIds.add(page.id); ids.add(page.id);
    const items = (page.items as unknown[]).map((item: unknown) => readItem(item, ids));
    return { id: page.id as string, ratio: page.ratio as BundleRatio, width: page.width as 1080 | 2160, background: page.background as string, items };
  };
  let pages: PageManifest[];
  if (Number(value.version) === 1) {
    if (!Array.isArray(value.items) || !value.items.length || value.items.length > MAX_V1_ITEMS) fail('Invalid bundle manifest.');
    // Legacy flat bundles become pages of nine, exactly as stored v1 drafts do.
    pages = paginate(value.items as unknown[], value as unknown as BundlePage).map((page) => readPage(page, new Set()));
  } else {
    if (!Array.isArray(value.pages) || !value.pages.length || value.pages.length > MAX_PAGES) fail('Invalid bundle manifest.');
    pages = (value.pages as unknown[]).map((page: unknown) => readPage(page, new Set()));
  }
  if (pages.reduce((sum, page) => sum + page.items.reduce((s, item) => s + item.size, 0), 0) > MAX_BUNDLE_BYTES) fail('Invalid bundle size.');
  return { format: 'photo-grouper-bundle', version: 2, id: value.id, name: value.name.trim(), updatedAt: value.updatedAt, postingCopies: value.postingCopies, pages };
}
export async function restoreBundleZip(file: File): Promise<BundleDraft> {
  if (file.size > MAX_ARCHIVE_BYTES) fail('ZIP exceeds the bundle size limit.');
  const entries = await inspectZip(file);
  // Entries are read, checked and released one at a time; only originals are kept, as Files.
  const byName = new Map(entries.map(entry => [entry.name, entry]));
  async function checkedBytes(entry: ZipEntry) {
    const data = await readBytes(file, entry.start, entry.start + entry.size);
    if (data.length !== entry.size || crc32(data) !== entry.crc) fail('ZIP integrity check failed.');
    return data;
  }
  const metadata = await checkedBytes(byName.get('bundle.json')!);
  let json: unknown;
  try { json = JSON.parse(strFromU8(metadata)); } catch { fail('Bundle manifest cannot be read.'); }
  const manifest = parseManifest(json);
  const sheets = entries.map((entry) => /^contact-sheet(-\d+)?\.jpg$/.test(entry.name) ? entry.name : null).filter((name): name is string => !!name);
  const plan = byName.has('POSTING_PLAN.md') ? ['POSTING_PLAN.md'] : [];
  const expected = new Set(['bundle.json', ...plan, ...sheets, ...manifest.pages.flatMap((page) => page.items.flatMap((item) => [item.originalPath, item.imagePath]))]);
  if (entries.some((entry) => !expected.has(entry.name)) || [...expected].some((name) => !byName.has(name))) fail('ZIP contents do not match the bundle manifest.');
  const originals = new Set(manifest.pages.flatMap(page => page.items.map(item => item.originalPath)));
  for (const entry of entries) {
    if (entry.name !== 'bundle.json' && !originals.has(entry.name)) await checkedBytes(entry);
  }
  const pages: BundlePage[] = [];
  for (const page of manifest.pages) {
    const items: BundleItem[] = [];
    for (const item of page.items) {
      const data = await checkedBytes(byName.get(item.originalPath)!);
      if (data.length !== item.size || await sha256(data) !== item.sha256) fail(`Original integrity check failed: ${item.fileName}`);
      items.push({ id: crypto.randomUUID(), file: new File([data as Uint8Array<ArrayBuffer>], item.fileName, { type: item.type, lastModified: item.lastModified }), crop: item.crop, caption: item.caption, title: item.title });
    }
    pages.push({ id: crypto.randomUUID(), items, ratio: page.ratio, width: page.width, background: page.background });
  }
  return validateBundle({ version: 2, id: crypto.randomUUID(), name: manifest.name, pages, updatedAt: Date.now() });
}
function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('Local bundle storage is unavailable. Export a recovery ZIP instead.')); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => { if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'id' }); };
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
    request.onerror = () => reject(request.error || new Error('Local bundle storage could not open.'));
    request.onblocked = () => reject(new Error('Bundle storage is blocked by another tab.'));
  });
}
export async function saveBundle(input: BundleDraft): Promise<void> {
  const draft = validateBundle(input), db = await openDB();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error || new Error('Bundle was not saved. Export a recovery ZIP.')); };
      tx.objectStore(STORE).put(draft);
    } catch (error) { db.close(); reject(error); }
  });
}
export async function loadBundle(id: string): Promise<BundleDraft> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readonly'), request = tx.objectStore(STORE).get(id);
      let result: BundleDraft | undefined;
      // A missing record is not a damaged bundle; only validate records that exist.
      request.onsuccess = () => { if (request.result === undefined) return; try { result = validateBundle(request.result); } catch (error) { reject(error); } };
      request.onerror = () => reject(request.error || new Error('Local bundle could not be read.'));
      tx.oncomplete = () => { db.close(); if (result) resolve(result); else reject(new Error('Saved bundle was not found.')); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error('Local bundle read was interrupted.')); };
    } catch (error) { db.close(); reject(error); }
  });
}
/** Counts media in a stored record without validating it. V1 records have no pages. */
function storedItemCount(value: Record<string, unknown>) {
  const lists = Array.isArray(value.pages) ? value.pages.map((page: unknown) => object(page) ? page.items : null) : [value.items];
  return lists.reduce((sum: number, items: unknown) => sum + (Array.isArray(items) ? items.length : 0), 0);
}
export async function listBundles(): Promise<Array<{ id: string; name: string; count: number; updatedAt: number }>> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(STORE, 'readonly'), request = tx.objectStore(STORE).openCursor();
      const list: Array<{ id: string; name: string; count: number; updatedAt: number }> = [];
      request.onsuccess = () => { const cursor = request.result; if (!cursor) return; const value = cursor.value; if (object(value) && validId(value.id) && validName(value.name) && (Array.isArray(value.items) || Array.isArray(value.pages)) && finite(value.updatedAt)) list.push({ id: value.id, name: value.name, count: storedItemCount(value), updatedAt: value.updatedAt }); cursor.continue(); };
      request.onerror = () => reject(request.error || new Error('Local bundles could not be listed.'));
      tx.oncomplete = () => { db.close(); resolve(list.sort((a, b) => b.updatedAt - a.updatedAt)); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error('Local bundle read was interrupted.')); };
    } catch (error) { db.close(); reject(error); }
  });
}
