// The image editor's save dialog (card I3), the decisions it makes without a document: the Format
// row (PNG, or JPEG with a quality from 40 to 100 starting at 90) and the encodings each choice tries
// under the site's size limit, the downloaded file's name made from the image's title (hostile: no
// path, no control or direction character, never empty), and the hand-over of a download to the
// browser, which sends nothing anywhere and lets go of its address afterwards.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DOWNLOAD_REVOKE_MS, downloadName, handOver, type DownloadEnv } from "../src/image/download.ts";
import { QUALITY, downloadEncoding, formatEncodings, formatOf, qualityOf } from "../src/image/save-rules.ts";

describe("the Format row", () => {
  it("starts at the image's own type, and JPEG at quality 90 within 40 to 100 (the desktop's range and default)", () => {
    expect(QUALITY).toEqual({ min: 40, max: 100, start: 90 });
    expect(formatOf("png")).toBe("png");
    expect(formatOf("jpg")).toBe("jpg");
    expect([qualityOf("90"), qualityOf("40"), qualityOf("100"), qualityOf("12"), qualityOf("130"), qualityOf("70.6"), qualityOf("x"), qualityOf("")]).toEqual([90, 40, 100, 40, 100, 71, 90, 90]);
  });

  it("PNG: lossless first, then JPEG at falling quality, exactly as before", () => {
    expect(formatEncodings("png", 90)).toEqual([{ type: "png" }, { type: "jpg", quality: 0.92 }, { type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
  });

  it("JPEG: the chosen quality first, then only the falling qualities below it, as the fallback lowered it before", () => {
    expect(formatEncodings("jpg", 90)).toEqual([{ type: "jpg", quality: 0.9 }, { type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
    expect(formatEncodings("jpg", 100)).toEqual([{ type: "jpg", quality: 1 }, { type: "jpg", quality: 0.92 }, { type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
    expect(formatEncodings("jpg", 70)).toEqual([{ type: "jpg", quality: 0.7 }, { type: "jpg", quality: 0.6 }]);
    expect(formatEncodings("jpg", 85)).toEqual([{ type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
    // At or below the lowest fallback, the chosen quality alone: still too large then is refused with the existing line.
    expect(formatEncodings("jpg", 60)).toEqual([{ type: "jpg", quality: 0.6 }]);
    expect(formatEncodings("jpg", 40)).toEqual([{ type: "jpg", quality: 0.4 }]);
    // Out of range values are held to the range.
    expect(formatEncodings("jpg", 5)[0]).toEqual({ type: "jpg", quality: 0.4 });
  });

  it("a download is the chosen format alone: no size limit applies on this computer, so no fallback", () => {
    expect(downloadEncoding("png", 90)).toEqual({ type: "png" });
    expect(downloadEncoding("jpg", 73)).toEqual({ type: "jpg", quality: 0.73 });
  });
});

describe("the downloaded file's name", () => {
  it("is the image's title with the format's extension", () => {
    expect(downloadName("Customers table", "image/png")).toBe("Customers table.png");
    expect(downloadName("Customers table", "image/jpeg")).toBe("Customers table.jpg");
    // Its own extension is not doubled, whichever it was.
    expect(downloadName("shot.png", "image/jpeg")).toBe("shot.jpg");
    expect(downloadName("shot.JPEG", "image/png")).toBe("shot.png");
    expect(downloadName("notes.txt", "image/png")).toBe("notes.txt.png");
    // Trailing dots and spaces go before the extension is looked at.
    expect(downloadName("shot.png.", "image/png")).toBe("shot.png");
    expect(downloadName("shot.jpg . ", "image/jpeg")).toBe("shot.jpg");
  });

  it("falls back to image.png or image.jpg for no title or one with nothing left", () => {
    expect(downloadName(null, "image/png")).toBe("image.png");
    expect(downloadName("", "image/jpeg")).toBe("image.jpg");
    expect(downloadName("   ", "image/png")).toBe("image.png");
    expect(downloadName("../..", "image/png")).toBe("image.png");
    expect(downloadName("\u0000\u202e\u200b", "image/png")).toBe("image.png");
    expect(downloadName(".png", "image/png")).toBe("image.png");
  });

  it("treats the title as hostile: no path separators, no control, direction or invisible characters, nothing a file system refuses", () => {
    expect(downloadName("../../etc/passwd", "image/png")).toBe("etc passwd.png");
    expect(downloadName("C:\\Windows\\win.ini", "image/png")).toBe("C Windows win.ini.png");
    expect(downloadName("a\u0000b\u0007c\r\nd\u007f\u0085e", "image/png")).toBe("a b c d e.png");
    // A right-to-left override would show "gnp.exe" as "exe.png": every format character goes.
    expect(downloadName("invoice\u202egnp.exe", "image/png")).toBe("invoice gnp.exe.png");
    expect(downloadName("zero\u200bwidth\ufeff", "image/png")).toBe("zero width.png");
    expect(downloadName('a<b>c:d"e|f?g*h', "image/png")).toBe("a b c d e f g h.png");
    expect(downloadName("  .hidden. ", "image/png")).toBe("hidden.png");
    expect(downloadName("lone \ud800 surrogate", "image/png")).toBe("lone surrogate.png");
    // Names a Windows file system keeps for devices.
    expect(downloadName("CON", "image/png")).toBe("image.png");
    expect(downloadName("lpt1", "image/jpeg")).toBe("image.jpg");
    // Also with an extension after them, and the console and superscript forms.
    for (const t of ["con.txt", "NUL.tar.gz", "aux.png", "CONIN$", "conout$", "COM¹", "lpt²", "lpt³.log", "com0"]) expect(downloadName(t, "image/png"), t).toBe("image.png");
    for (const t of ["console", "comma", "lpt10", "com1x", "icon"]) expect(downloadName(t, "image/png"), t).toBe(`${t}.png`);
    expect(downloadName("<script>alert(1)</script>", "image/png")).toBe("script alert(1) script.png");
  });

  it("keeps letters of every script, and is at most 200 UTF-8 bytes before its extension, never cut inside a character", () => {
    const bytes = (t: string) => new TextEncoder().encode(t).length;
    expect(downloadName("Überblick – 日本語 ✓", "image/png")).toBe("Überblick – 日本語 ✓.png");
    expect(downloadName("x".repeat(500), "image/png")).toBe("x".repeat(200) + ".png");
    // Four-byte characters: 1 + 49 x 4 = 197 bytes; a 50th would pass 200.
    const emoji = downloadName("a" + "😀".repeat(100), "image/png");
    expect(emoji).toBe("a" + "😀".repeat(49) + ".png");
    expect(emoji).not.toMatch(/\p{Cs}/u);
    // Three-byte characters: 66 x 3 = 198.
    expect(downloadName("日".repeat(100), "image/jpeg")).toBe("日".repeat(66) + ".jpg");
    for (const t of ["é".repeat(300), "x" + "日".repeat(300)]) expect(bytes(downloadName(t, "image/png")) - 4, t.slice(0, 3)).toBeLessThanOrEqual(200);
  });
});

describe("handing a download to the browser", () => {
  afterEach(() => vi.restoreAllMocks());

  it("makes the file's address, clicks it with the name, lets go of the address afterwards, and sends no request", () => {
    const fetch = vi.fn(() => Promise.reject(new Error("no request may be made")));
    vi.stubGlobal("fetch", fetch);
    const calls: string[] = [];
    let timer: (() => void) | null = null;
    const env: DownloadEnv = {
      createUrl: (b) => (calls.push(`create ${b.type} ${b.size}`), "blob:x/1"),
      revokeUrl: (u) => calls.push(`revoke ${u}`),
      click: (u, n) => calls.push(`click ${u} ${n}`),
      later: (fn, ms) => {
        calls.push(`later ${ms}`);
        timer = fn;
      },
    };
    expect(handOver(new Blob(["abc"], { type: "image/png" }), "Shot.png", env)).toBe(true);
    expect(calls).toEqual(["create image/png 3", "click blob:x/1 Shot.png", `later ${DOWNLOAD_REVOKE_MS}`]);
    timer!();
    expect(calls.at(-1)).toBe("revoke blob:x/1");
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("answers false and lets go of the address when the browser cannot make or click it", () => {
    const revoked: string[] = [];
    const env = (fail: "create" | "click"): DownloadEnv => ({
      createUrl: () => {
        if (fail === "create") throw new Error("no");
        return "blob:x/2";
      },
      revokeUrl: (u) => revoked.push(u),
      click: () => {
        throw new Error("no");
      },
      later: (fn) => fn(),
    });
    expect(handOver(new Blob(["a"]), "a.png", env("create"))).toBe(false);
    expect(revoked).toEqual([]);
    expect(handOver(new Blob(["a"]), "a.png", env("click"))).toBe(false);
    expect(revoked).toEqual(["blob:x/2"]);
  });
});
