// node scripts/touch-fixtures.ts: regenerates the touch-up engine's fixtures in
// test/fixtures/touch/ (raw RGBA inputs, expected erase patches, manifest.json with the text
// analyses) from the integer drawing code in test/touch-pictures.ts, the captured real-text crops
// in test/fixtures/touch/real/, and the engine in src/touch/. Run it only when the engine or a case
// changes on purpose; test/node-touch-fixtures.test.ts fails while the checked-in files differ
// from a fresh generation. Writes only the files it generates and removes none.
//
// node scripts/touch-fixtures.ts capture --browser <name> --sans "<family>" --serif "<family>" --mono "<family>" [--out <folder>]:
// renders short words and numbers with a headless browser (scripts/headless.ts, no window) in
// three installed typefaces at several sizes and weights, and writes the crops and their truth to
// test/fixtures/touch/real/ (labelled sans-a, serif-a, mono-a). The browser (a name
// scripts/headless.ts knows) and the families are arguments so that none is named in the repository. The crops are inputs: regenerating the rest never
// touches them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFixtures, FIXTURE_DIR, REAL_DIR, type RealCrop } from "../test/touch-pictures.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
/** Where captured crops are written and read: test/fixtures/touch/real/, or capture's --out folder. */
let realDir = join(ROOT, FIXTURE_DIR, REAL_DIR);
const real = (p: string) => join(realDir, p);

const LABELS = { sans: "sans-a", serif: "serif-a", mono: "mono-a" } as const;
const TYPEFACE = { sans: "interface", serif: "serif", mono: "mono" } as const;
const SIZES = [11, 14, 18, 24];
const WEIGHTS = [400, 600, 700];
const DARK_ON_LIGHT = { fg: "#1a202c", bg: "#ffffff" }, LIGHT_ON_DARK = { fg: "#f5efe0", bg: "#1f2433" };
// Lowercase words with no letter above the x-height are captured at 400 and 700 only (two of the faces have no 600).
const TEXTS = [
  { key: "word-dark", text: "Total", ...DARK_ON_LIGHT, weights: WEIGHTS },
  { key: "word-light", text: "Total", ...LIGHT_ON_DARK, weights: WEIGHTS },
  { key: "number-dark", text: "$240", ...DARK_ON_LIGHT, weights: WEIGHTS },
  { key: "number-light", text: "$240", ...LIGHT_ON_DARK, weights: WEIGHTS },
  { key: "menu-dark", text: "menu", ...DARK_ON_LIGHT, weights: [400, 700] },
  { key: "menu-light", text: "menu", ...LIGHT_ON_DARK, weights: [400, 700] },
  { key: "save-dark", text: "save", ...DARK_ON_LIGHT, weights: [400, 700] },
  { key: "name-light", text: "name", ...LIGHT_ON_DARK, weights: [400, 700] },
];

async function capture(browser: string, families: Record<keyof typeof LABELS, string>, out: string | null): Promise<void> {
  if (out) realDir = out;
  const { launch } = await import("./headless.ts");
  const specs: { name: string; label: string; typeface: RealCrop["typeface"]; family: string; weight: number; size: number; text: string; fg: string; bg: string }[] = [];
  for (const face of Object.keys(LABELS) as (keyof typeof LABELS)[]) for (const weight of WEIGHTS) for (const size of SIZES) for (const t of TEXTS) {
    if (!t.weights.includes(weight)) continue;
    specs.push({ name: `${LABELS[face]}-${weight}-${size}-${t.key}`, label: LABELS[face], typeface: TYPEFACE[face], family: families[face], weight, size, text: t.text, fg: t.fg, bg: t.bg });
  }
  const page = await launch(browser as Parameters<typeof launch>[0]);
  try {
    const shots = await page.evaluate<{ name: string; w: number; h: number; data: string; left: number; right: number; top: number; baseline: number; bottom: number }[]>(`(async () => {
      const specs = ${JSON.stringify(specs)};
      const out = [];
      for (const s of specs) {
        const font = s.weight + " " + s.size + "px " + JSON.stringify(s.family);
        await document.fonts.load(font);
        const c = document.createElement("canvas"); c.width = 400; c.height = 120;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.fillStyle = s.bg; g.fillRect(0, 0, 400, 120);
        g.font = font; g.fillStyle = s.fg; g.textBaseline = "alphabetic";
        const X = 20, Y = 70;
        g.fillText(s.text, X, Y);
        const m = g.measureText(s.text);
        const l = X - m.actualBoundingBoxLeft, r = X + m.actualBoundingBoxRight, t = Y - m.actualBoundingBoxAscent, b = Y + m.actualBoundingBoxDescent;
        const cx = Math.floor(l) - 6, cy = Math.floor(t) - 6, cw = Math.ceil(r) + 6 - cx, ch = Math.ceil(b) + 6 - cy;
        const d = g.getImageData(cx, cy, cw, ch).data;
        let bin = ""; for (let i = 0; i < d.length; i++) bin += String.fromCharCode(d[i]);
        out.push({ name: s.name, w: cw, h: ch, data: btoa(bin), left: l - cx, right: r - cx, top: t - cy, baseline: Y - cy, bottom: b - cy });
      }
      return out;
    })()`);
    mkdirSync(real(""), { recursive: true });
    const r2 = (v: number) => Math.round(v * 100) / 100;
    const hex = (h: string): [number, number, number] => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)) as [number, number, number];
    const crops: RealCrop[] = shots.map((s, i) => {
      const sp = specs[i];
      writeFileSync(real(`${s.name}.rgba`), Buffer.from(s.data, "base64"));
      const bx = Math.floor(s.left) - 3, by = Math.floor(s.top) - 3;
      return {
        name: s.name, label: sp.label, typeface: sp.typeface, weight: sp.weight, size: sp.size, text: sp.text, width: s.w, height: s.h,
        // The drag box: the ink box grown by 3 pixels, edges on whole pixels.
        box: { x: bx, y: by, w: Math.ceil(s.right) + 3 - bx, h: Math.ceil(s.bottom) + 3 - by },
        truth: { left: r2(s.left), right: r2(s.right), top: r2(s.top), baseline: s.baseline, bottom: r2(s.bottom), textColour: hex(sp.fg), background: hex(sp.bg) },
      };
    });
    writeFileSync(real("crops.json"), JSON.stringify(crops, null, 1) + "\n");
    console.log(`touch fixtures: captured ${crops.length} real-text crops in ${FIXTURE_DIR}/${REAL_DIR}`);
  } finally {
    await page.close();
  }
}

/** Reads the captured crops (their list and bytes) from test/fixtures/touch/real/. */
function readRealCrops(): { crops: RealCrop[]; bytes: Map<string, Uint8Array>; list: Uint8Array } {
  const list = new Uint8Array(readFileSync(real("crops.json")));
  const crops = JSON.parse(new TextDecoder().decode(list)) as RealCrop[];
  return { crops, list, bytes: new Map(crops.map((c) => [c.name, new Uint8Array(readFileSync(real(`${c.name}.rgba`)))])) };
}

function regenerate(): void {
  const { files, manifest } = buildFixtures(readRealCrops());
  let bytes = 0;
  for (const [path, data] of files) {
    if (path.startsWith(`${REAL_DIR}/`)) continue; // captured inputs: never rewritten here
    const full = join(ROOT, FIXTURE_DIR, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
    bytes += data.length;
  }
  writeFileSync(join(ROOT, FIXTURE_DIR, "manifest.json"), manifest);
  bytes += manifest.length;
  console.log(`touch fixtures: ${files.size + 1} files (${bytes} bytes written) in ${FIXTURE_DIR}`);
}

if (process.argv[2] === "capture") {
  const arg = (k: string) => {
    const i = process.argv.indexOf(`--${k}`);
    const v = i > 0 ? process.argv[i + 1] : undefined;
    if (!v) throw new Error(`capture needs --${k} <value>`);
    return v;
  };
  const o = process.argv.indexOf("--out");
  await capture(arg("browser"), { sans: arg("sans"), serif: arg("serif"), mono: arg("mono") }, o > 0 ? process.argv[o + 1] : null);
} else regenerate();
