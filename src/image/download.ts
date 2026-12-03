// "Download image" in the image editor's save dialog (card I3): the picture flattened as a save makes
// it, handed to the browser as a file on this computer. Nothing here sends a request or touches the
// site: the file is given to the browser by an address of its own bytes (an object URL, let go of
// afterwards), and the image on the site, its link and the page's "Unsaved changes" stay as they are.
// Pure apart from what the page passes in, tested in test/image-editor-download.test.ts.

/** How long the file's address is kept after the click, so the browser has read it before it is let go. */
export const DOWNLOAD_REVOKE_MS = 10_000;

/** The longest name kept before its extension, in characters. */
const NAME_MAX = 120;
/** Names a Windows file system keeps for devices, refused as a file's name whatever its extension. */
const DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * The downloaded file's name, from the image's title, which anyone who can rename the image chose:
 * every control, format (direction, invisible) and unpaired surrogate character, path separator and
 * character a file system refuses becomes a space; spaces are collapsed; dots and spaces are trimmed
 * from both ends; the title's own picture extension is dropped; at most NAME_MAX characters; then the
 * format's extension. Nothing left, or a device name: "image".
 */
export function downloadName(title: string | null, mime: string): string {
  const ext = mime === "image/jpeg" ? ".jpg" : ".png";
  let base = (title ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.(png|jpe?g)$/i, "")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  base = [...base].slice(0, NAME_MAX).join("").replace(/[\s.]+$/, "");
  if (base === "" || DEVICE.test(base)) base = "image";
  return base + ext;
}

/** What the page gives the hand-over: the browser's own calls, passed in so a test can stand in for them. */
export type DownloadEnv = {
  createUrl(blob: Blob): string;
  revokeUrl(url: string): void;
  /** Clicks a link to `url` that downloads it as `name`. */
  click(url: string, name: string): void;
  later(fn: () => void, ms: number): void;
};

/** Hands the file to the browser as a download; false when the browser could not (its address let go). */
export function handOver(blob: Blob, name: string, env: DownloadEnv): boolean {
  let url: string;
  try {
    url = env.createUrl(blob);
  } catch {
    return false;
  }
  try {
    env.click(url, name);
  } catch {
    env.revokeUrl(url);
    return false;
  }
  env.later(() => env.revokeUrl(url), DOWNLOAD_REVOKE_MS);
  return true;
}
