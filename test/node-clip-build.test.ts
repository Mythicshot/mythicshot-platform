// The clip editor's build (scripts/clip-bundle.ts, card W4a): the committed modules and the static file
// are what the sources build to, the worker's bytes are one file in both places that carry it (the
// Cloudflare upload folder and the Node build's module) and are in no script the Worker runs, its name
// is its content's hash, and Mediabunny's notice travels with it and in THIRD-PARTY-NOTICES.md.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CLIP_ASSETS_MODULE, CLIP_WORKER_MODULE, STATIC_DIR, STATIC_DASH_DIR, bundleClip, clipAssetsModule, clipWorkerModule, workerFileName } from "../scripts/clip-bundle.ts";
import { CLIP_WORKER_BYTES, CLIP_WORKER_PATH, CLIP_WORKER_SHA256 } from "../src/clip/assets.ts";
import { CLIP_WORKER_JS } from "../src/node/clip-worker-file.ts";
import { CLIP_WORKER_CSP } from "../src/dash/clip.ts";

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

const read = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

describe("the clip editor's build", () => {
  it("the committed modules and the static file are what the sources build to", async () => {
    const b = await bundleClip();
    expect(read(CLIP_ASSETS_MODULE), "run npm run build:clip").toBe(clipAssetsModule(b));
    expect(read(CLIP_WORKER_MODULE), "run npm run build:clip").toBe(clipWorkerModule(b));
    // The upload folder holds exactly one worker, named by its content (beside the image editor's files, test/node-image-editor-build.test.ts).
    expect(readdirSync(STATIC_DIR)).toEqual(["dash"]);
    expect(readdirSync(STATIC_DASH_DIR).filter((f) => f.startsWith("clip-worker"))).toEqual([workerFileName(b)]);
    const file = readFileSync(join(STATIC_DASH_DIR, workerFileName(b)));
    expect(file.toString("utf8")).toBe(b.worker);
    expect(createHash("sha256").update(file).digest("hex")).toBe(CLIP_WORKER_SHA256);
    expect(CLIP_WORKER_PATH).toBe(`/dash/clip-worker.${CLIP_WORKER_SHA256.slice(0, 16)}.js`);
    expect([CLIP_WORKER_JS === b.worker, file.length]).toEqual([true, CLIP_WORKER_BYTES]);
  }, 60_000);

  it("the worker is a classic script with no global, carries Mediabunny's notice, and reaches for nothing outside itself", () => {
    expect(CLIP_WORKER_JS.startsWith('"use strict";(()=>{') || CLIP_WORKER_JS.startsWith("(()=>{")).toBe(true);
    expect(CLIP_WORKER_JS).toContain("This Source Code Form is subject to the terms of the Mozilla Public");
    expect(CLIP_WORKER_JS).toContain("Copyright (c) 2026-present, Vanilagy and contributors");
    expect(CLIP_WORKER_JS).not.toMatch(/importScripts|new Function|\beval\(|WebAssembly|fetch\(|XMLHttpRequest|indexedDB|localStorage/);
  });

  it("Mediabunny's own path that starts a worker from a blob: address is in the bundle, and the worker's policy keeps it shut", () => {
    // Mediabunny can start a helper worker of its own from a blob: address (new Worker over createObjectURL); the clip editor
    // never takes that path, and the worker file's policy, default-src 'none', refuses it if anything did.
    expect(CLIP_WORKER_JS).toContain("new Worker(");
    expect(CLIP_WORKER_JS).toContain("createObjectURL(");
    expect(CLIP_WORKER_CSP).toBe("default-src 'none'");
  });

  it("no script the Cloudflare Worker runs carries the worker's bytes: only the Node build imports its module", () => {
    for (const f of filesUnder(join(import.meta.dirname, "..", "src")).filter((p) => p.endsWith(".ts"))) {
      const text = readFileSync(f, "utf8");
      if (!/from\s+["'][^"']*clip-worker-file/.test(text)) continue;
      expect(f.replaceAll("\\", "/"), "only src/node/ may import the worker's bytes").toMatch(/\/src\/node\/(statics|clip-worker-file)\.ts$/);
    }
  });

  it("THIRD-PARTY-NOTICES.md names Mediabunny at the pinned version, with its licence in full as the package ships it", () => {
    const notices = read(join(import.meta.dirname, "..", "THIRD-PARTY-NOTICES.md"));
    const pkg = JSON.parse(read(join(import.meta.dirname, "..", "package.json"))) as { devDependencies: Record<string, string> };
    const version = pkg.devDependencies.mediabunny;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(notices).toContain(`## Mediabunny ${version}`);
    const licence = read(join(import.meta.dirname, "..", "node_modules", "mediabunny", "LICENSE")).trim();
    expect(notices).toContain(licence);
  });
});
