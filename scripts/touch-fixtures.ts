// node scripts/touch-fixtures.ts: regenerates the touch-up engine's fixtures in
// test/fixtures/touch/ (raw RGBA inputs, expected erase patches, manifest.json with the text
// analyses) from the integer drawing code in test/touch-pictures.ts and the engine in src/touch/.
// Run it only when the engine or a case changes on purpose; test/node-touch-fixtures.test.ts fails
// while the checked-in files differ from a fresh generation. Writes only the files it generates and
// removes none.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFixtures, FIXTURE_DIR } from "../test/touch-pictures.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const { files, manifest } = buildFixtures();
let bytes = 0;
for (const [path, data] of files) {
  const full = join(ROOT, FIXTURE_DIR, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
  bytes += data.length;
}
writeFileSync(join(ROOT, FIXTURE_DIR, "manifest.json"), manifest);
bytes += manifest.length;
console.log(`touch fixtures: ${files.size + 1} files, ${bytes} bytes in ${FIXTURE_DIR}`);
