// The touch-up engine's checked-in fixtures (test/fixtures/touch/) are the contract the Rust port
// is tested against, so they must be exactly what the engine makes today: this regenerates them in
// memory (test/touch-pictures.ts, as scripts/touch-fixtures.ts does on disk) and compares every
// byte. It also reads them back the way another language would, from the manifest and raw files
// alone, and holds the text reading to the captured real-text crops (labelled sans-a, serif-a,
// mono-a): regular must read regular and bold must read bold on every crop. Node only: it reads
// the repository's files.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { erase } from "../src/touch/erase.ts";
import { analyseText } from "../src/touch/text.ts";
import { buildFixtures, REAL_DIR, type RealCrop } from "./touch-pictures.ts";

const DIR = fileURLToPath(new URL("./fixtures/touch/", import.meta.url));
const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]));
/** The fixture files on disk, but the folder's .gitattributes (which keeps git from treating raw pictures as text). */
const onDisk = () => filesUnder(DIR).map((f) => relative(DIR, f).split(sep).join("/")).filter((f) => f !== ".gitattributes").sort();

/** The captured crops, as scripts/touch-fixtures.ts reads them. */
function realCrops(): { crops: RealCrop[]; bytes: Map<string, Uint8Array>; list: Uint8Array } {
  const list = new Uint8Array(readFileSync(join(DIR, REAL_DIR, "crops.json")));
  const crops = JSON.parse(new TextDecoder().decode(list)) as RealCrop[];
  return { crops, list, bytes: new Map(crops.map((c) => [c.name, new Uint8Array(readFileSync(join(DIR, REAL_DIR, `${c.name}.rgba`)))])) };
}

describe("touch-up fixtures", () => {
  const real = realCrops();
  const fresh = buildFixtures(real);

  it("raw pictures are marked binary, so no line-ending conversion can touch their bytes", () => {
    expect(readFileSync(join(DIR, ".gitattributes"), "utf8")).toMatch(/^\*\.rgba binary$/m);
  });

  it("the checked-in files are exactly a fresh generation (run node scripts/touch-fixtures.ts if the engine changed on purpose)", () => {
    expect(onDisk()).toEqual([...fresh.files.keys(), "manifest.json"].sort());
    expect(readFileSync(join(DIR, "manifest.json"), "utf8")).toBe(fresh.manifest);
    for (const [path, bytes] of fresh.files) {
      const disk = readFileSync(join(DIR, path));
      expect(disk.length === bytes.length && new Uint8Array(disk).every((v, i) => v === bytes[i]), path).toBe(true);
    }
  });

  // 3 MB since the text reading's refusals, box readings and both-sides threshold pairs were added
  // (about 0.8 MB of small crisp pictures); the large and invalid cases are generated, not stored.
  it("the whole set stays under 3 MB", () => {
    const total = onDisk().reduce((s, f) => s + statSync(join(DIR, f)).size, 0);
    expect(total).toBeLessThan(3 * 1024 * 1024);
  });

  it("read back from the manifest and raw files alone, every case gives its expected result", () => {
    const m = JSON.parse(readFileSync(join(DIR, "manifest.json"), "utf8"));
    type Source = { input?: string; generate?: { rgba: number[]; bytes?: number }; width: number; height: number };
    const pic = (c: Source) => {
      if (c.generate) {
        // A generated picture (SPEC.md section 11): `bytes` bytes (width x height x 4 when absent) repeating `rgba`.
        const n = c.generate.bytes ?? c.width * c.height * 4, data = new Uint8Array(n);
        for (let i = 0; i < n; i++) data[i] = c.generate.rgba[i % 4];
        return { data, width: c.width, height: c.height };
      }
      const data = new Uint8Array(readFileSync(join(DIR, c.input!)));
      expect(data.length).toBe(c.width * c.height * 4);
      return { data, width: c.width, height: c.height };
    };
    const reasons = (list: { results?: { reason: string }[]; expected?: { reason: string } }[]) => new Set(list.flatMap((c) => (c.results ? c.results.map((r) => r.reason) : [c.expected!.reason])));
    expect([...reasons(m.erase)].sort()).toEqual(["invalid", "large", "no-surroundings", "ok", "outside"]);
    expect([...reasons(m.text)].sort()).toEqual(["busy", "flat", "invalid", "large", "lines", "low-contrast", "no-surroundings", "not-text", "ok", "shape", "small"]);
    expect(m.erase.length).toBeGreaterThanOrEqual(40);
    for (const c of m.erase) {
      for (const r of c.results) {
        const p = erase(pic(c), c.box, r.mode);
        expect({ x: p.x, y: p.y, w: p.w, h: p.h, reason: p.reason }, `${c.name} ${r.mode}`).toEqual({ ...r.patch, reason: r.reason });
        expect(new Uint8Array(p.data.buffer), `${c.name} ${r.mode}`).toEqual(new Uint8Array(readFileSync(join(DIR, r.expected))));
      }
    }
    expect(m.text.length).toBeGreaterThanOrEqual(20);
    for (const c of [...m.text, ...m.realText]) {
      const a = analyseText(pic(c), c.box, c.typeface);
      expect(a.strokeQ, c.name).toBe(c.expected.strokeQ);
      expect(a, c.name).toEqual(c.expected);
    }
    expect(m.realText.length).toBe(144);
  });
});

/**
 * A crop as subpixel anti-aliasing would draw it, simulated: each pixel's coverage (from the
 * channel where text and background differ most) is resampled a third of a pixel left for red and
 * right for blue, and each channel blended with its own coverage. Gives the coloured stroke edges
 * of that kind of rendering, though not any renderer's exact filter or gamma, so only the colour
 * reading is held to it (SPEC.md 8, Calibration: subpixel text is not calibrated).
 */
function fringed(src: Uint8Array, c: RealCrop): Uint8Array {
  const { background: bg, textColour: fg } = c.truth, W = c.width, out = new Uint8Array(src);
  const k = [0, 1, 2].reduce((a, b) => (Math.abs(fg[b] - bg[b]) > Math.abs(fg[a] - bg[a]) ? b : a), 0);
  const cov = (x: number, y: number) => (x < 0 || x >= W ? 0 : Math.min(1, Math.max(0, (src[(y * W + x) * 4 + k] - bg[k]) / (fg[k] - bg[k]))));
  for (let y = 0; y < c.height; y++) for (let x = 0; x < W; x++) {
    const a = cov(x, y), per = [(2 * a + cov(x - 1, y)) / 3, a, (2 * a + cov(x + 1, y)) / 3];
    for (let ch = 0; ch < 3; ch++) out[(y * W + x) * 4 + ch] = Math.round(bg[ch] + per[ch] * (fg[ch] - bg[ch]));
  }
  return out;
}

describe("text reading on real rendered text (the calibration crops)", () => {
  const { crops, bytes } = realCrops();
  const read = (c: RealCrop) => analyseText({ data: bytes.get(c.name)!, width: c.width, height: c.height }, c.box, c.typeface);

  it("covers three typefaces, sizes 11 to 24, words and numbers, both polarities; really two weights for two of the faces", () => {
    expect(new Set(crops.map((c) => c.label))).toEqual(new Set(["sans-a", "serif-a", "mono-a"]));
    expect(new Set(crops.map((c) => c.weight))).toEqual(new Set([400, 600, 700]));
    expect(Math.min(...crops.map((c) => c.size))).toBe(11);
    expect(Math.max(...crops.map((c) => c.size))).toBe(24);
    expect(new Set(crops.map((c) => c.name.replace(/^.*-\d+-/, "")))).toEqual(new Set(["word-dark", "word-light", "number-dark", "number-light"]));
    // serif-a and mono-a have no 600: the renderer drew their 600 crops with the 700 face, byte for byte (SPEC.md 8, Calibration).
    const same = (a: string, b: string) => { const x = bytes.get(a)!, y = bytes.get(b)!; return x.length === y.length && x.every((v, i) => v === y[i]); };
    for (const c of crops.filter((k) => k.weight === 600)) expect(same(c.name, c.name.replace("-600-", "-700-")), c.name).toBe(c.label !== "sans-a");
  });
  it("colour-fringed copies of every crop (simulated subpixel anti-aliasing) are still found and their colour reads within 12 levels, near neutral", () => {
    const wrong: string[] = [];
    for (const c of crops) {
      const f = fringed(bytes.get(c.name)!, c), a = analyseText({ data: f, width: c.width, height: c.height }, c.box, c.typeface);
      if (!a.found) wrong.push(`${c.name}: ${a.reason}`);
      for (let k = 0; k < 3; k++) if (Math.abs(a.textColour[k] - c.truth.textColour[k]) > 12) wrong.push(`${c.name}: colour ${a.textColour}`);
    }
    expect(wrong).toEqual([]);
  });
  it("every crop is found; regular reads regular and bold reads bold on every crop (semibold may read either)", () => {
    const wrong: string[] = [];
    for (const c of crops) {
      const a = read(c);
      expect(a.found, c.name).toBe(true);
      if ((c.weight === 400 && a.bold) || (c.weight === 700 && !a.bold)) wrong.push(c.name);
    }
    expect(wrong).toEqual([]);
  });
  it("the baseline is exact, the left edge within 1 px and the right within 2.5 px of the renderer's own measurement", () => {
    for (const c of crops) {
      const a = read(c);
      expect(a.ink.baseline, c.name).toBe(c.truth.baseline);
      expect(Math.abs(a.ink.left - c.truth.left), c.name).toBeLessThanOrEqual(1);
      expect(Math.abs(a.ink.right - c.truth.right), c.name).toBeLessThanOrEqual(2.5);
    }
  });
  it("the size is within 4 px on every crop and within 0.7 px on average per typeface", () => {
    for (const label of ["sans-a", "serif-a", "mono-a"]) {
      const errs = crops.filter((c) => c.label === label).map((c) => Math.abs(read(c).size - c.size));
      expect(Math.max(...errs), label).toBeLessThanOrEqual(4);
      expect(errs.reduce((s, e) => s + e, 0) / errs.length, label).toBeLessThanOrEqual(0.7);
    }
  });
  it("the colours come back within 12 levels", () => {
    for (const c of crops) {
      const a = read(c);
      for (let k = 0; k < 3; k++) {
        expect(Math.abs(a.background[k] - c.truth.background[k]), c.name).toBeLessThanOrEqual(12);
        expect(Math.abs(a.textColour[k] - c.truth.textColour[k]), c.name).toBeLessThanOrEqual(12);
      }
    }
  });
});
