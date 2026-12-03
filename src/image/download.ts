// "Download image" in the image editor's save dialog (card I3): the picture flattened as a save makes
// it, handed to the browser as a file on this computer. Nothing here sends a request or touches the
// site: the file is given to the browser by an address of its own bytes (an object URL, let go of
// afterwards), and the image on the site, its link and the page's "Unsaved changes" stay as they are.
// Pure apart from what the page passes in, tested in test/image-editor-download.test.ts.

/** How long the file's address is kept after the click, so the browser has read it before it is let go. */
export const DOWNLOAD_REVOKE_MS = 10_000;

/** The most UTF-8 bytes kept before the extension (a file system takes about 255 for the whole name). */
const NAME_BYTES = 200;
/** Names a Windows file system keeps for devices, refused as a file's name, with or without an extension after them. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** The longest start of `text` within `max` UTF-8 bytes, never cut inside a character. */
function withinBytes(text: string, max: number): string {
  let used = 0;
  let out = "";
  for (const c of text) {
    const cp = c.codePointAt(0)!;
    used += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (used > max) break;
    out += c;
  }
  return out;
}

/**
 * The downloaded file's name, from the image's title, which anyone who can rename the image chose:
 * every control, format (direction, invisible) and unpaired surrogate character, path separator and
 * character a file system refuses becomes a space; spaces are collapsed; trailing dots and spaces go,
 * then the title's own picture extension, then dots and spaces at both ends; at most NAME_BYTES bytes;
 * then the format's extension. Nothing left, or a device name: "image".
 */
export function downloadName(title: string | null, mime: string): string {
  const ext = mime === "image/jpeg" ? ".jpg" : ".png";
  let base = (title ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[\s.]+$/, "")
    .replace(/\.(png|jpe?g)$/i, "")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  base = withinBytes(base, NAME_BYTES).replace(/[\s.]+$/, "");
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
