/// <reference types="vite/client" />
// The check that the three bindings are the right three buckets, before anything is done.
import { beforeEach, describe, expect, it } from "vitest";
import { ROLE_MARKER_KEY, SENTINEL_KEY, roleMarkerText, runSafetyCopy, type Buckets } from "../run.ts";
import { DEFAULTS, fresh, keysOf, putFile, runOnce, wrapped } from "./harness.ts";

const FILE_TOOLS = Object.values(import.meta.glob("../../src/node/file-tools.ts", { query: "?raw", import: "default", eager: true }))[0] as string;

let b: Buckets;
beforeEach(async () => {
  b = await fresh();
  await putFile(b.livePrivate, "d/a", "a");
  await putFile(b.livePublic, "p/a", "a");
});

/** A run on `buckets` that must refuse: answers the reason; fails if it wrote anything anywhere. */
async function refused(buckets: Buckets): Promise<string> {
  const w = wrapped(buckets);
  const r = await runSafetyCopy(w.buckets, DEFAULTS, Date.now);
  expect(w.writes()).toEqual([]);
  if (r.outcome !== "misconfigured") throw new Error(`not refused: ${JSON.stringify(r)}`);
  return r.setting;
}

describe("the bindings", () => {
  it("are accepted as bound, with the sentinel in the copy bucket only", async () => {
    expect((await runOnce(b)).copied).toBe(2);
  });

  it("are refused, with no write anywhere, when the copy bucket has no sentinel", async () => {
    await b.copy.delete(SENTINEL_KEY);
    expect(await refused(b)).toBe("COPY: no sentinel");
    expect(await keysOf(b.copy)).toEqual([]);
  });

  it("are refused when COPY is bound to the public bucket", async () => {
    expect(await refused({ ...b, copy: b.livePublic })).toBe("COPY: no sentinel");
  });

  it("are refused when LIVE_PRIVATE is bound to the copy bucket", async () => {
    expect(await refused({ ...b, livePrivate: b.copy })).toBe("LIVE_PRIVATE: holds the sentinel");
  });

  it("are refused when a live bucket holds the sentinel", async () => {
    await b.livePublic.put(SENTINEL_KEY, new Uint8Array(0));
    expect(await refused(b)).toBe("LIVE_PUBLIC: holds the sentinel");
  });

  it("are refused when the two live bindings are swapped and the buckets carry their role markers", async () => {
    await b.livePrivate.put(ROLE_MARKER_KEY, roleMarkerText("private"));
    await b.livePublic.put(ROLE_MARKER_KEY, roleMarkerText("public"));
    expect((await runOnce(b)).failed).toBe(0);
    expect(await refused({ ...b, livePrivate: b.livePublic, livePublic: b.livePrivate })).toBe("LIVE_PRIVATE: marked as the public bucket");
  });

  it("are refused when a live bucket's role marker holds anything else", async () => {
    await b.livePublic.put(ROLE_MARKER_KEY, "something else\n");
    expect(await refused(b)).toBe("LIVE_PUBLIC: role marker not understood");
  });

  it("are accepted when a live bucket has no role marker, as on a Cloudflare install", async () => {
    await b.livePrivate.put(ROLE_MARKER_KEY, roleMarkerText("private"));
    expect((await runOnce(b)).copied).toBe(3);
  });

  it("use the same role marker as the server's r2-check", () => {
    expect(FILE_TOOLS).toContain('export const PROBE_PREFIX = "r2-check/";');
    expect(FILE_TOOLS).toContain("export const ROLE_MARKER_KEY = `${PROBE_PREFIX}role.txt`;");
    expect(ROLE_MARKER_KEY).toBe("r2-check/role.txt");
    expect(FILE_TOOLS).toContain("return `demo-platform bucket role: ${role}\\n`;");
    expect(roleMarkerText("public")).toBe("demo-platform bucket role: public\n");
  });
});
