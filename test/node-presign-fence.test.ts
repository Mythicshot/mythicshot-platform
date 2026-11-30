// The fence around the signing steps (U1): src/presign-sigv4.internal.ts has no guards, so no
// file of the app may import it but src/presign.ts, whose presignPut runs every guard first.
// Node only: it reads the files under src/.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : /\.(?:ts|js|mjs|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));
}

describe("src/presign-sigv4.internal.ts", () => {
  it("is imported by src/presign.ts and by no other file under src/", () => {
    const importers = filesUnder(SRC)
      .filter((f) => /presign-sigv4\.internal/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"))
      .filter((f) => f !== "presign-sigv4.internal.ts");
    expect(importers).toEqual(["presign.ts"]);
  });

  it("is not reachable through src/presign.ts's exports", async () => {
    const mod = await import("../src/presign.ts");
    expect(Object.keys(mod).sort()).toEqual(["PresignError", "presignPut"]);
  });
});
