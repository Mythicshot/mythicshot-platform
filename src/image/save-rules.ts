// The image editor's decisions about Save that need no document (card I1), tested on their own
// (test/image-editor-rules.test.ts): which item it can edit, the size limit the new picture must keep,
// the encodings tried (the tour editor's own list, src/editor/picture.ts), and the preview's size.
import { encodings, type Encoding } from "../editor/picture.ts";
import { qualityOf, type Format } from "./format.ts";

export { QUALITY, formatOf, qualityOf, type Format } from "./format.ts";

/** What the page reads of an item (GET /api/v1/media/{id}). */
export type ItemView = { id: string; kind: string; content_type: string; title: string | null; access: string; stamped?: boolean; has_preview?: boolean; width: number; height: number; bytes: number; last_replace?: string | null };

/** The picture's type, for an online image of a type the editor writes back (a PNG or a JPEG); null for anything else. */
export function imageType(item: ItemView): "png" | "jpg" | null {
  if (item.kind !== "image") return null;
  return item.content_type === "image/png" ? "png" : item.content_type === "image/jpeg" ? "jpg" : null;
}

/**
 * The most bytes the new picture may have: the site's image limit, and the restricted limit too
 * whenever the image is not public (a replace keeps who may view it, and a new image from it is made
 * for its owner alone, both restricted).
 */
export function maxBytesFor(access: string, limits: { max: number; restricted: number }): number {
  return access === "public" ? limits.max : Math.min(limits.max, limits.restricted);
}

/** The encodings tried for the new picture, in order: its own type first (a PNG lossless), then JPEG at falling quality. */
export const saveEncodings = (type: "png" | "jpg"): Encoding[] => encodings(type);

export const mimeOf = (e: Encoding) => (e.type === "png" ? "image/png" : "image/jpeg");

/**
 * The encodings tried for a save in the chosen format, in order, the first within the site's limit
 * taken. PNG: as before (lossless, then JPEG at falling quality). JPEG: the chosen quality first, then
 * only the falling qualities below it, so a picture too large at the chosen quality is lowered as the
 * fallback always lowered it, and one still too large at the lowest is refused with the existing line.
 */
export function formatEncodings(format: Format, quality: number): Encoding[] {
  if (format === "png") return saveEncodings("png");
  const q = qualityOf(String(quality)) / 100;
  return [{ type: "jpg", quality: q }, ...saveEncodings("jpg").filter((e) => e.type === "jpg" && e.quality !== undefined && e.quality < q)];
}

/** A download's encoding: the chosen format alone, since no site limit applies to a file on this computer. */
export const downloadEncoding = (format: Format, quality: number): Encoding => (format === "png" ? { type: "png" } : { type: "jpg", quality: qualityOf(String(quality)) / 100 });

/** A preview's limits (PREVIEW_RULE, src/media.ts, which this browser code does not import; the tests hold them equal). */
export const PREVIEW_MAX_SIDE = 512;
export const PREVIEW_MAX_BYTES = 100_000;

/** The preview's size: the picture shrunk to fit PREVIEW_MAX_SIDE on its longer side, never enlarged. */
export function previewSize(W: number, H: number): { width: number; height: number } {
  const k = Math.min(1, PREVIEW_MAX_SIDE / Math.max(W, H));
  return { width: Math.max(1, Math.round(W * k)), height: Math.max(1, Math.round(H * k)) };
}

/** The JPEG qualities tried for the preview, until one is within PREVIEW_MAX_BYTES. */
export const PREVIEW_QUALITIES = [0.85, 0.7, 0.5, 0.3] as const;

/**
 * What a save under way created and may still be given up if the page is left (its id), as the clip
 * editor keeps it: named as soon as it exists, forgotten once its commit is sent (from then on the
 * picture may already be saved: a new image online, a replace swapped in, never to be deleted by
 * leaving), and never given up for a page that goes into the back/forward cache (`persisted`), which
 * may come back with its save still running.
 */
export class Leftover {
  private id: string | null = null;

  created(id: string): void {
    this.id = id;
  }

  /** The commit is about to be sent, or the save ended. */
  done(): void {
    this.id = null;
  }

  /** The id to delete when the page is hidden, or null. */
  onPageHide(persisted: boolean): string | null {
    return persisted ? null : this.id;
  }
}
