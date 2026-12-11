// The image editor's build (scripts/image-editor-bundle.ts, card I1): the committed modules and the
// static files are what the sources build to, each file is in both places that carry it (the
// Cloudflare upload folder and the Node build's module) and in no script the Worker runs, its name is
// its content's hash, the annotation font is the desktop's own file unchanged with its licence beside
// it, and THIRD-PARTY-NOTICES.md names it.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FONT_FILE, FONT_LICENCE_FILE, IMAGE_ASSETS_MODULE, IMAGE_FILES_MODULE, IMAGE_FILE_NAME, STATIC_DASH_DIR, allFiles, bundleImageEditor, fileName, imageAssetsModule, imageFilesModule } from "../scripts/image-editor-bundle.ts";
import { ANNOTATION_FONT_PATH, ANNOTATION_LICENCE_PATH, IMAGE_FILES } from "../src/image/assets.ts";
import { IMAGE_EDITOR_FILES } from "../src/node/image-editor-files.ts";

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A TrueType file's copyright line: its name table's record 0 for Windows (platform 3), UTF-16 big-endian. */
function copyrightOf(font: Uint8Array): string {
  const b = Buffer.from(font);
  let name = -1;
  for (let i = 0; i < b.readUInt16BE(4); i++) if (b.toString("latin1", 12 + i * 16, 16 + i * 16) === "name") name = b.readUInt32BE(12 + i * 16 + 8);
  const strings = name + b.readUInt16BE(name + 4);
  for (let i = 0; i < b.readUInt16BE(name + 2); i++) {
    const r = name + 6 + i * 12;
    if (b.readUInt16BE(r) !== 3 || b.readUInt16BE(r + 6) !== 0) continue;
    return Buffer.from(b.subarray(strings + b.readUInt16BE(r + 10), strings + b.readUInt16BE(r + 10) + b.readUInt16BE(r + 8))).swap16().toString("utf16le").replace(/ +/g, " ");
  }
  return "";
}

describe("the image editor's build", () => {
  it("the committed modules and the static files are what the sources build to", async () => {
    const b = await bundleImageEditor();
    expect(read(IMAGE_ASSETS_MODULE), "run npm run build:image-editor").toBe(imageAssetsModule(b));
    expect(read(IMAGE_FILES_MODULE), "run npm run build:image-editor").toBe(imageFilesModule(b));
    // The upload folder holds exactly this build's four files of the editor's names, each named by its content.
    expect(readdirSync(STATIC_DASH_DIR).filter((f) => IMAGE_FILE_NAME.test(f)).sort()).toEqual(allFiles(b).map(fileName).sort());
    for (const f of allFiles(b)) {
      const onDisk = new Uint8Array(readFileSync(join(STATIC_DASH_DIR, fileName(f))));
      expect(Buffer.from(onDisk).equals(Buffer.from(f.bytes)), f.path).toBe(true);
      expect(sha(onDisk), f.path).toBe(IMAGE_FILES[f.path].sha256);
      expect(f.path, f.path).toContain(`.${IMAGE_FILES[f.path].sha256.slice(0, 16)}.`);
      expect(Buffer.from(IMAGE_EDITOR_FILES[f.path], "base64").equals(Buffer.from(onDisk)), f.path).toBe(true);
    }
  }, 60_000);

  it("the script is one self-contained function with no global, and reaches for nothing outside the site", async () => {
    const b = await bundleImageEditor();
    const js = new TextDecoder().decode(b.js.bytes);
    expect(js.startsWith('"use strict";(()=>{') || js.startsWith("(()=>{")).toBe(true);
    // The one use of the browser's storage: the remembered tool styles (src/image/remember.ts).
    expect([...js.matchAll(/localStorage/g)].length).toBe(1);
    // One read and one write of it, nothing else of the storage.
    expect([[...js.matchAll(/\bgetItem\(/g)].length, [...js.matchAll(/\bsetItem\(/g)].length]).toEqual([1, 1]);
    expect(js).not.toMatch(/\bremoveItem\(/);
    expect(js.replace("window.localStorage", "")).not.toMatch(/importScripts|new Function|\beval\(|WebAssembly|XMLHttpRequest|indexedDB|localStorage|sessionStorage|innerHTML/);
  }, 60_000);

  it("the annotation font is the desktop editor's own file, unchanged, served with its licence beside it", () => {
    const font = new Uint8Array(readFileSync(FONT_FILE));
    expect(sha(font)).toBe(IMAGE_FILES[ANNOTATION_FONT_PATH].sha256);
    // The file's own name table keeps its copyright line, which its licence asks every copy to carry.
    expect(copyrightOf(font)).toMatch(/^Copyright 2011 .+ Licensed under the .+ Font Licence 1\.0$/);
    const licence = read(FONT_LICENCE_FILE);
    expect(licence).toContain("FONT LICENCE Version 1.0");
    expect(licence).toContain("PERMISSION & CONDITIONS");
    expect(sha(new TextEncoder().encode(licence))).toBe(IMAGE_FILES[ANNOTATION_LICENCE_PATH].sha256);
  });

  it("no script the Cloudflare Worker runs carries the files' bytes: only the Node build imports their module", () => {
    for (const f of filesUnder(join(import.meta.dirname, "..", "src")).filter((p) => p.endsWith(".ts"))) {
      const text = readFileSync(f, "utf8");
      if (!/from\s+["'][^"']*image-editor-files/.test(text)) continue;
      expect(f.replaceAll("\\", "/"), "only src/node/statics.ts may import the files' bytes").toMatch(/\/src\/node\/statics\.ts$/);
    }
    // The module the Worker imports names the files and holds none of their bytes.
    expect(read(IMAGE_ASSETS_MODULE).length).toBeLessThan(2_000);
  });

  it("THIRD-PARTY-NOTICES.md names the annotation font, its copyright line and its licence in full", () => {
    const notices = read(join(import.meta.dirname, "..", "THIRD-PARTY-NOTICES.md"));
    expect(notices).toContain(copyrightOf(new Uint8Array(readFileSync(FONT_FILE))));
    expect(notices).toContain("src/brand-files/fonts/annotation/annotation-light.ttf");
    expect(notices).toContain(read(FONT_LICENCE_FILE).trim());
  });
});
