/** Media kinds and size limits shared by gallery import, bundles, collages and ZIP restore. */
const MIB = 1024 * 1024;
export const MAX_IMAGE_BYTES = 25 * MIB;
export const MAX_VIDEO_BYTES = 500 * MIB;
/** Total original media in one bundle. A maximum-size video therefore fits only on its own. */
export const MAX_BUNDLE_BYTES = 500 * MIB;

const IMAGE_EXTENSION = /\.(jpe?g|png|webp|gif|avif|bmp|svg|heic|heif|tiff?)$/i;
const VIDEO_EXTENSION = /\.(mp4|webm|mov|m4v|mkv|avi|wmv)$/i;
const BUNDLE_VIDEO_EXTENSION = /\.(mp4|webm|mov|m4v)$/i;

type NamedMedia = { name: string; type?: string };

/**
 * A known extension decides the kind and the MIME type is only a fallback. ZIP entries carry
 * no MIME type, so this keeps creation, export and restore on the same limit for a file.
 */
export function mediaKind(file: NamedMedia): 'image' | 'video' | null {
  if (IMAGE_EXTENSION.test(file.name)) return 'image';
  if (VIDEO_EXTENSION.test(file.name)) return 'video';
  if (file.type?.startsWith('image/')) return 'image';
  if (file.type?.startsWith('video/')) return 'video';
  return null;
}
export const isImageFile = (file: NamedMedia) => mediaKind(file) === 'image';
export const isVideoFile = (file: NamedMedia) => mediaKind(file) === 'video';
export const isMediaFile = (file: NamedMedia) => mediaKind(file) !== null;
export const isBundleFileName = (name: string) => IMAGE_EXTENSION.test(name) || BUNDLE_VIDEO_EXTENSION.test(name);
export const maxMediaBytes = (file: NamedMedia) => isVideoFile(file) ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
/** Whether the gallery accepts a file. Wider than bundles: MKV, AVI and WMV can be browsed only. */
export const isImportable = (file: NamedMedia & { size: number }) => isMediaFile(file) && file.size <= maxMediaBytes(file);

/** Explains why a file cannot join a bundle, or returns null when it can. */
export function bundleMediaProblem(file: NamedMedia & { size: number }): string | null {
  if (!isBundleFileName(file.name)) {
    return `"${file.name}" cannot be bundled. ${isVideoFile(file) ? 'Use an MP4, MOV, WebM or M4V video.' : 'Use a supported image, or an MP4, MOV, WebM or M4V video.'}`;
  }
  if (file.size <= 0) return `"${file.name}" is empty.`;
  if (file.size > maxMediaBytes(file)) {
    return `"${file.name}" is oversized: the limit is ${maxMediaBytes(file) / MIB} MiB per ${mediaKind(file)}.`;
  }
  return null;
}
