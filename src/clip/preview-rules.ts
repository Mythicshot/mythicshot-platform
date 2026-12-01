// The preview picture the clip editor sends with a new clip (card W4a): a JPEG of the first kept
// frame within the platform's preview limits (PREVIEW_RULE in src/media.ts, which
// test/clip-rules.test.ts holds these to; the page's code does not import the server's modules).

/** The most bytes and pixels on a side a preview may have. */
export const PREVIEW_MAX_BYTES = 100_000;
export const PREVIEW_MAX_SIDE = 512;
/** The JPEG qualities tried, best first, before the picture is made smaller. */
export const PREVIEW_QUALITIES = [0.82, 0.7, 0.55, 0.4] as const;

/** The preview's size: the frame's shape with its longer side at most `maxSide` (never larger than the frame), each side at least 1. */
export function previewSize(width: number, height: number, maxSide = PREVIEW_MAX_SIDE): { width: number; height: number } {
  const side = Math.min(maxSide, PREVIEW_MAX_SIDE);
  const f = Math.min(1, side / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * f)), height: Math.max(1, Math.round(height * f)) };
}
