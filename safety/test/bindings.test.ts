/// <reference types="vite/client" />
// The check that the three bindings are this install's three buckets, before anything is done:
// the sentinel in the copy bucket and the install marker in each live bucket, all with one id.
import { beforeEach, describe, expect, it } from "vitest";
import { SENTINEL_KEY, STATUS_KEY, installMarkerKey, installMarkerText, runSafetyCopy, sentinelText, type Buckets } from "../run.ts";
import { DEFAULTS, INSTALL_ID, fresh, keysOf, markInstall, putFile, runOnce, wrapped } from "./harness.ts";

const FILE_TOOLS = Object.values(import.meta.glob("../../src/node/file-tools.ts", { query: "?raw", import: "default", eager: true }))[0] as string;
const R2_FILES = Object.values(import.meta.glob("../../src/node/r2-files.ts", { query: "?raw", import: "default", eager: true }))[0] as string;

let b: Buckets;
beforeEach(async () => {
  b = await fresh();
  await putFile(b.livePrivate, "d/a", "a");
  await putFile(b.livePublic, "p/a", "a");
});

/**
 * A run on `buckets` that must refuse: answers the reason; fails if it wrote anything anywhere.
 * With `status`, the one case where the copy bucket and the private bucket were both proven
 * this install's first, it must write the status file to the private bucket and nothing else,
 * with five calls more; the caller says which case it is, never the refusal's own text.
 */
async function refused(buckets: Buckets, opts: { status?: boolean; hooks?: Parameters<typeof wrapped>[1] } = {}): Promise<string> {
  const w = wrapped(buckets, opts.hooks);
  const r = await runSafetyCopy(w.buckets, DEFAULTS, Date.now);
  expect(w.writes()).toEqual(opts.status === true ? [`livePrivate.put ${STATUS_KEY}`] : []);
  expect(w.calls()).toBeLessThanOrEqual(opts.status === true ? 10 : 5);
  if (r.outcome !== "misconfigured") throw new Error(`not refused: ${JSON.stringify(r)}`);
  return r.setting;
}

const OTHER_ID = "fedcba9876543210fedcba9876543210";

describe("the install markers", () => {
  it("are accepted as written at setup, and are never copied", async () => {
    expect((await runOnce(b)).copied).toBe(2);
    expect(await keysOf(b.copy, "private/")).toEqual(["private/d/a"]);
    expect(await keysOf(b.copy, "public/")).toEqual(["public/p/a"]);
  });

  it("have the shapes the runbook gives", () => {
    expect(SENTINEL_KEY).toBe("state/safety-copy-bucket.txt");
    expect(sentinelText(INSTALL_ID)).toBe(`demo-platform safety copy ${INSTALL_ID}\n`);
    expect(installMarkerKey("private")).toBe("r2-check/safety-private.txt");
    expect(installMarkerText("public", INSTALL_ID)).toBe(`demo-platform safety public ${INSTALL_ID}\n`);
  });

  it("refuse a copy bucket without the sentinel", async () => {
    await b.copy.delete(SENTINEL_KEY);
    expect(await refused(b)).toBe("COPY: no sentinel");
  });

  it("refuse a sentinel with another body, an id of the wrong shape, or too large a body", async () => {
    for (const body of ["", "demo-platform safety copy\n", `demo-platform safety copy ${INSTALL_ID.toUpperCase()}\n`, `demo-platform safety copy ${INSTALL_ID.slice(1)}\n`, `demo-platform safety copy ${INSTALL_ID}`, "x".repeat(300)]) {
      await b.copy.put(SENTINEL_KEY, body);
      expect(await refused(b), JSON.stringify(body)).toBe("COPY: sentinel not understood");
    }
  });

  it("refuse a live bucket without its install marker", async () => {
    await b.livePrivate.delete(installMarkerKey("private"));
    expect(await refused(b)).toBe("LIVE_PRIVATE: no install marker");
    await markInstall(b);
    await b.livePublic.delete(installMarkerKey("public"));
    expect(await refused(b, { status: true })).toBe("LIVE_PUBLIC: no install marker");
  });

  it("refuse an install marker of another install", async () => {
    await b.livePublic.put(installMarkerKey("public"), installMarkerText("public", OTHER_ID));
    expect(await refused(b, { status: true })).toBe("LIVE_PUBLIC: install marker of another install or role");
  });

  it("refuse another install's three buckets as a whole", async () => {
    await markInstall(b, OTHER_ID);
    await b.copy.put(SENTINEL_KEY, sentinelText(INSTALL_ID));
    expect(await refused(b)).toBe("LIVE_PRIVATE: install marker of another install or role");
  });

  it("refuse a marker with the wrong role in its body, a bad id or too large a body", async () => {
    for (const body of [installMarkerText("public", INSTALL_ID), `demo-platform safety private ${INSTALL_ID.slice(2)}\n`, "y".repeat(300)]) {
      await b.livePrivate.put(installMarkerKey("private"), body);
      expect(await refused(b), JSON.stringify(body.slice(0, 40))).toBe("LIVE_PRIVATE: install marker of another install or role");
    }
  });

  it("refuse swapped live bindings, on an install without the server's role markers", async () => {
    expect(await keysOf(b.livePrivate, "r2-check/role")).toEqual([]);
    expect(await refused({ ...b, livePrivate: b.livePublic, livePublic: b.livePrivate })).toBe("LIVE_PRIVATE: no install marker");
  });

  it("refuse COPY bound to a live bucket, and a live binding to the copy bucket", async () => {
    expect(await refused({ ...b, copy: b.livePublic })).toBe("COPY: no sentinel");
    expect(await refused({ ...b, livePrivate: b.copy })).toBe("LIVE_PRIVATE: holds the sentinel");
  });

  it("refuse a live bucket that holds the copy's sentinel", async () => {
    await b.livePublic.put(SENTINEL_KEY, sentinelText(INSTALL_ID));
    expect(await refused(b, { status: true })).toBe("LIVE_PUBLIC: holds the sentinel");
  });

  it("fail closed when a read throws: refused, nothing written", async () => {
    for (const [bucket, method] of [
      ["copy", "get"],
      ["livePrivate", "head"],
      ["livePublic", "get"],
    ] as const) {
      const w = wrapped(b, {
        before: (x, m) => {
          if (x === bucket && m === method) throw new Error("internal error");
        },
      });
      const r = await runSafetyCopy(w.buckets, DEFAULTS, Date.now);
      expect(r.outcome, `${bucket}.${method}`).toBe("error");
      expect(w.writes()).toEqual([]);
    }
  });
});

describe("the server version and the markers under r2-check/", () => {
  it("never copies, lists for removal or removes them: files-copy leaves every r2-check/ key out of both listings", () => {
    // listFor skips the prefix for source and destination alike, and --remove-extra removes
    // only from the destination's listed keys.
    expect(FILE_TOOLS).toContain('export const PROBE_PREFIX = "r2-check/";');
    expect(FILE_TOOLS).toMatch(/for \(const k of found\) \{\n\s+if \(k\.startsWith\(PROBE_PREFIX\)\) continue;/);
    expect(FILE_TOOLS).toContain("const extra = dest.keys.filter((k) => !held.has(k));");
    // The only key r2-check itself deletes is its own probe; the other two deletes are --remove-extra's.
    expect(FILE_TOOLS).toMatch(/const key = `\$\{PROBE_PREFIX\}probe-\$\{randomBytes\(16\)\.toString\("hex"\)\}\.txt`;/);
    expect(FILE_TOOLS.match(/\.delete\(/g)?.length).toBe(4);
    expect(R2_FILES).toContain("const ROLE_EXEMPT = /^r2-check\\/(?:role\\.txt|probe-[0-9a-f]{32}\\.txt)$/;");
  });
});
