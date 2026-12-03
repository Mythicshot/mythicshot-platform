// The touch-up engine's checked-in fixtures (test/fixtures/touch/) are the contract the Rust port
// is tested against, so they must be exactly what the engine makes today: this regenerates them in
// memory (test/touch-pictures.ts, as scripts/touch-fixtures.ts does on disk) and compares every
// byte. It also reads them back the way another language would, from the manifest and raw files
// alone. Node only: it reads the repository's files.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { erase } from "../src/touch/erase.ts";
import { analyseText } from "../src/touch/text.ts";
import { buildFixtures } from "./touch-pictures.ts";

const DIR = fileURLToPath(new URL("./fixtures/touch/", import.meta.url));
const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
/** The fixture files on disk, but the folder's .gitattributes (which keeps git from treating raw pictures as text). */
const onDisk = () => filesUnder(DIR).map((f) => relative(DIR, f).split(sep).join("/")).filter((f) => f !== ".gitattributes").sort();

describe("touch-up fixtures", () => {
  const fresh = buildFixtures();

  it("raw pictures are marked binary, so no line-ending conversion can touch their bytes", () => {
    expect(readFileSync(join(DIR, ".gitattributes"), "utf8")).toMatch(/^\*\.rgba binary$/m);
  });

  it("the checked-in files are exactly a fresh generation (run node scripts/touch-fixtures.ts if the engine changed on purpose)", () => {
    expect(onDisk()).toEqual([...fresh.files.keys(), "manifest.json"].sort());
    expect(readFileSync(join(DIR, "manifest.json"), "utf8")).toBe(fresh.manifest);
    for (const [path, bytes] of fresh.files) expect(new Uint8Array(readFileSync(join(DIR, path))).every((v, i) => v === bytes[i]) && readFileSync(join(DIR, path)).length === bytes.length, path).toBe(true);
  });

  it("the whole set stays under 2 MB", () => {
    const total = onDisk().reduce((s, f) => s + statSync(join(DIR, f)).size, 0);
    expect(total).toBeLessThan(2 * 1024 * 1024);
  });

  it("read back from the manifest and raw files alone, every case gives its expected result", () => {
    const m = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
    const pic = (c: { input: string; width: number; height: number }) => {
      const data = new Uint8Array(readFileSync(join(DIR, c.input)));
      expect(data.length).toBe(c.width * c.height * 4);
      return { data, width: c.width, height: c.height };
    };
    expect(m.erase.length).toBeGreaterThanOrEqual(15);
    for (const c of m.erase) {
      for (const r of c.results) {
        const p = erase(pic(c), c.box, r.mode);
        expect({ x: p.x, y: p.y, w: p.w, h: p.h }).toEqual(r.patch);
        expect(new Uint8Array(p.data.buffer)).toEqual(new Uint8Array(readFileSync(join(DIR, r.expected))));
      }
    }
    expect(m.text.length).toBeGreaterThanOrEqual(10);
    for (const c of m.text) expect(analyseText(pic(c), c.box, c.typeface), c.name).toEqual(c.expected);
  });
});
