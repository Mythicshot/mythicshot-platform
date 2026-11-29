/// <reference types="vite/client" />
// The Worker itself: it serves nothing, its scheduled run, overlapping runs, its settings and
// its configuration.
import { createScheduledController, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { logLine, scheduledRun } from "../entry.ts";
import { DEFAULT_CALL_BUDGET, LEASE_MS, MAX_CALL_BUDGET, SENTINEL_KEY, STATE_KEY, WORK_MS, isAppKey, readSettings, runSafetyCopy, type Buckets } from "../run.ts";
import { checkKey } from "../../src/ports.ts";
import { DEFAULTS, contents, fresh, keysOf, putFile, runCounted, runOnce, runToEnd, stateOf, testEnv, wrapped } from "./harness.ts";

const FILES = import.meta.glob(["../wrangler.jsonc", "../../.gitignore", "../../wrangler.jsonc"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

let b: Buckets;
beforeEach(async () => {
  b = await fresh();
});

/** Strips the // comments of a JSONC file (none of ours holds // inside a string but $schema's path). */
function jsonc(text: string): Record<string, unknown> {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
}

describe("the Worker serves nothing", () => {
  it("answers every request with an empty 404 and touches no bucket", async () => {
    await putFile(b.livePrivate, "d/x", "secret");
    await putFile(b.livePublic, "p/x", "picture");
    await runToEnd(b);
    const before = { priv: await contents(b.livePrivate), pub: await contents(b.livePublic), copy: await contents(b.copy) };
    for (const [method, path] of [
      ["GET", "/"],
      ["GET", "/p/x"],
      ["GET", "/private/d/x"],
      ["GET", "/state/last-run.json"],
      ["POST", "/restore/private/d/x"],
      ["PUT", "/d/x"],
      ["DELETE", "/p/x"],
      ["HEAD", "/"],
    ]) {
      const res = await SELF.fetch(`https://safety.example.com${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(await res.text()).toBe("");
      expect(res.headers.get("content-type")).toBeNull();
    }
    expect({ priv: await contents(b.livePrivate), pub: await contents(b.livePublic), copy: await contents(b.copy) }).toEqual(before);
  });

  it("its fetch handler takes no bindings at all", () => {
    expect(worker.fetch.length).toBe(0);
  });
});

describe("the scheduled run", () => {
  it("runs on the bound buckets with the configured settings and logs one line of counts", async () => {
    await putFile(b.livePrivate, "d/customer-file", "bytes");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // The run's clock, injected, so the day's test file is known whenever this runs (at UTC
    // midnight too): only Date is faked, the storage's own timers run as they are.
    const now = Date.parse("2030-06-15T12:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      await worker.scheduled(createScheduledController({ scheduledTime: now, cron: "0 * * * *" }), testEnv);
      expect(err).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(JSON.parse(line)).toMatchObject({ event: "safety-copy", copied: 1, finished: true });
      expect(line).not.toContain("customer-file");
    } finally {
      vi.useRealTimers();
      log.mockRestore();
      err.mockRestore();
    }
    // The self-test is on by default: its first run copies the day's test file as well.
    expect(await keysOf(b.copy, "private/")).toEqual(["private/d/customer-file", "private/r2-check/safety-test/2030-06-15-private.txt"]);
    expect(await keysOf(b.copy, "state/")).toEqual(["state/last-run.json", "state/run.json", SENTINEL_KEY].sort());
  });

  it("logs a failure or a suspicious side on the error stream, with the first failures' keys", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await runToEnd(b);
    await b.livePrivate.delete("d/a");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await scheduledRun(testEnv);
      expect(JSON.parse(String(err.mock.calls[0][0])).suspicious).toEqual([{ side: "private", why: "empty-live-listing" }]);
    } finally {
      err.mockRestore();
    }
  });

  it("a value that cannot be used stops the run, names the setting, and writes nothing, not even over the last run", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await runToEnd(b);
    const last = await contents(b.copy, "state/");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await scheduledRun({ ...testEnv, SAFETY_RETENTION_DAYS: "0" });
      expect(r).toEqual({ outcome: "misconfigured", setting: "SAFETY_RETENTION_DAYS", calls: 0 });
      expect(JSON.parse(String(err.mock.calls[0][0]))).toEqual({ event: "safety-copy", misconfigured: "SAFETY_RETENTION_DAYS", calls: 0 });
    } finally {
      err.mockRestore();
    }
    expect(await contents(b.copy, "state/")).toEqual(last);
  });

  it("bindings that are not the right buckets stop the run with a line that says which", async () => {
    await b.copy.delete(SENTINEL_KEY);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = await scheduledRun(testEnv);
      expect(r).toMatchObject({ outcome: "misconfigured", setting: "COPY: no sentinel" });
      expect(JSON.parse(String(err.mock.calls[0][0]))).toMatchObject({ event: "safety-copy", misconfigured: "COPY: no sentinel" });
    } finally {
      err.mockRestore();
    }
    expect(await keysOf(b.copy)).toEqual([]);
  });
});

describe("the settings", () => {
  it("default to 30 days, 20% with a floor of 10, no allowance and 40 calls", () => {
    expect(readSettings({})).toEqual({ ...DEFAULTS, selfTest: true });
    expect(readSettings({ SAFETY_RETENTION_DAYS: "", SAFETY_MAX_NEW_MISSING_PERCENT: " ", SAFETY_ALLOW_MASS_MISSING: "" })).toEqual({ ...DEFAULTS, selfTest: true });
  });

  it("are the repository's defaults in safety/wrangler.jsonc", () => {
    const vars = jsonc(FILES["../wrangler.jsonc"]).vars as Record<string, string>;
    expect(readSettings(vars)).toEqual({ ...DEFAULTS, selfTest: true });
  });

  it("take whole numbers in range and a real UTC date, and refuse anything else by name", () => {
    expect(
      readSettings({ SAFETY_RETENTION_DAYS: "1", SAFETY_MAX_NEW_MISSING_PERCENT: "0", SAFETY_MIN_NEW_MISSING: "0", SAFETY_MAX_MARKED_PERCENT: "1", SAFETY_ALLOW_MASS_MISSING: "2026-11-28", SAFETY_CALL_BUDGET: "900" }),
    ).toEqual({ retentionDays: 1, maxNewMissingPercent: 0, minNewMissing: 0, maxMarkedPercent: 1, allowMassMissingOn: "2026-11-28", releaseCount: null, callBudget: 900, selfTest: true });
    for (const v of ["0", "101", "25%"]) expect(readSettings({ SAFETY_MAX_MARKED_PERCENT: v }), v).toEqual({ misconfigured: "SAFETY_MAX_MARKED_PERCENT" });
    expect(readSettings({ SAFETY_RELEASE_COUNT: "250" })).toMatchObject({ releaseCount: 250 });
    expect(readSettings({ SAFETY_RELEASE_COUNT: "" })).toMatchObject({ releaseCount: null });
    for (const v of ["0", "-3", "12.5", "ten", "99999999"]) expect(readSettings({ SAFETY_RELEASE_COUNT: v }), v).toEqual({ misconfigured: "SAFETY_RELEASE_COUNT" });
    for (const v of ["1001", "-1", "ten"]) expect(readSettings({ SAFETY_MIN_NEW_MISSING: v }), v).toEqual({ misconfigured: "SAFETY_MIN_NEW_MISSING" });
    for (const v of ["39", "901", "0", "40.5"]) expect(readSettings({ SAFETY_CALL_BUDGET: v }), v).toEqual({ misconfigured: "SAFETY_CALL_BUDGET" });
    for (const v of ["0", "-1", "1.5", "30d", "3651", "abc"]) expect(readSettings({ SAFETY_RETENTION_DAYS: v }), v).toEqual({ misconfigured: "SAFETY_RETENTION_DAYS" });
    for (const v of ["101", "-5", "20%", "0.5"]) expect(readSettings({ SAFETY_MAX_NEW_MISSING_PERCENT: v }), v).toEqual({ misconfigured: "SAFETY_MAX_NEW_MISSING_PERCENT" });
    for (const v of ["yes", "true", "2026-02-30", "28-11-2026", "2026-11-28T00:00"]) expect(readSettings({ SAFETY_ALLOW_MASS_MISSING: v }), v).toEqual({ misconfigured: "SAFETY_ALLOW_MASS_MISSING" });
  });
});

describe("overlapping runs", () => {
  it("two runs started together: one runs, the other finds the lease taken and changes nothing", async () => {
    for (let i = 0; i < 5; i++) await putFile(b.livePrivate, `d/${i}`, `b${i}`);
    const [x, y] = await Promise.all([runCounted(b, { runId: "x" }), runCounted(b, { runId: "y" })]);
    const outcomes = [x.outcome, y.outcome].sort();
    expect(outcomes).toEqual(["busy", "ran"]);
    const ran = x.outcome === "ran" ? x : y;
    expect(ran.outcome === "ran" && ran.summary.copied).toBe(5);
    expect((await keysOf(b.copy, "private/")).length).toBe(5);
    expect(JSON.parse(await (await b.copy.get(STATE_KEY))!.text())).toMatchObject({ holder: null, expiresAt: 0 });
  });

  it("a run that starts while a slow one is still going leaves everything to it", async () => {
    for (let i = 0; i < 5; i++) await putFile(b.livePrivate, `d/${i}`, `b${i}`);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const slow = runCounted(b, {
      runId: "slow",
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "livePrivate" && method === "get" && key === "d/2") {
            reached();
            await gate;
          }
        },
      },
    });
    await atGate;
    const copiesSoFar = await contents(b.copy, "private/");
    const second = await runCounted(b, { runId: "second" });
    expect(second.outcome).toBe("busy");
    expect(await contents(b.copy, "private/")).toEqual(copiesSoFar);
    open();
    const r = await slow;
    expect(r.outcome === "ran" && r.summary).toMatchObject({ copied: 5, finished: true });
    expect(r.outcome === "ran" && r.leaseLost).toBe(false);
  });

  it("an abandoned lease is taken over once it has expired", async () => {
    await runOnce(b);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), holder: "gone", expiresAt: Date.now() - 1 }));
    await putFile(b.livePrivate, "d/a", "a");
    expect((await runOnce(b)).copied).toBe(1);
  });

  it("a lease not yet expired is respected", async () => {
    await runOnce(b);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), holder: "other", expiresAt: Date.now() + LEASE_MS }));
    await putFile(b.livePrivate, "d/a", "a");
    const r = await runCounted(b);
    expect(r.outcome).toBe("busy");
    expect(await keysOf(b.copy, "private/")).toEqual([]);
  });

  it("a state it cannot read still keeps a lease it can read", async () => {
    await b.copy.put(STATE_KEY, JSON.stringify({ v: 99, holder: "other", expiresAt: Date.now() + LEASE_MS }));
    expect((await runCounted(b)).outcome).toBe("busy");
  });

  it("a run starts no new step after its working time, well inside its lease", async () => {
    expect(WORK_MS * 2).toBeLessThanOrEqual(LEASE_MS);
    for (let i = 0; i < 5; i++) await putFile(b.livePrivate, `d/${i}`, `b${i}`);
    let t = Date.now();
    // Each call to the clock moves it on by a minute.
    const s = await runOnce(b, { now: () => (t += 60_000) });
    expect(s.finished).toBe(false);
    expect(s.copied).toBeLessThan(5);
    expect(JSON.parse(await (await b.copy.get(STATE_KEY))!.text())).toMatchObject({ holder: null });
    const rest = await runToEnd(b);
    expect(rest.reduce((n, x) => n + x.copied, 0) + s.copied).toBe(5);
  });

  it("a run whose lease was taken over writes neither the state nor the summary, and nothing is deleted twice", async () => {
    for (let i = 0; i < 10; i++) await putFile(b.livePrivate, `d/${i}`, `b${i}`);
    await runToEnd(b);
    await b.livePrivate.delete("d/4");
    await runToEnd(b);
    const later = Date.now() + 31 * 24 * 60 * 60_000;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const deletes: string[] = [];
    // The stale run is held up just before it would expire d/4.
    const stale = runCounted(b, {
      runId: "stale",
      now: () => later,
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "copy" && method === "delete") deletes.push(`stale ${key}`);
          if (bucket === "copy" && method === "delete" && key === "private/d/4") {
            reached();
            await gate;
          }
        },
      },
    });
    await atGate;
    // A run far enough later finds the lease expired and takes it over. The stale run had
    // already counted and saved the expiry of d/4 (its position is past it), so the takeover
    // does not do it again.
    const takeover = await runCounted(b, { runId: "takeover", now: () => later + LEASE_MS + 1 });
    expect(takeover.outcome === "ran" && takeover.summary.expired).toBe(0);
    const stateAfterTakeover = await (await b.copy.get(STATE_KEY))!.text();
    const summaryAfterTakeover = await (await b.copy.get("state/last-run.json"))!.text();
    open();
    const r = await stale;
    expect(r.outcome === "ran" && r.leaseLost).toBe(true);
    expect(await (await b.copy.get(STATE_KEY))!.text()).toBe(stateAfterTakeover);
    expect(await (await b.copy.get("state/last-run.json"))!.text()).toBe(summaryAfterTakeover);
    // The stale run finished only the expiry it had counted, then stopped; nothing was deleted
    // twice and every other copy is still there.
    expect((await keysOf(b.copy, "private/")).length).toBe(9);
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    expect(logLine(r)).toContain('"leaseLost":true');
  });
});

describe("the budget", () => {
  it("is by default well under the Free plan's 50 calls per invocation, and can be raised to 900 at most", () => {
    expect(DEFAULT_CALL_BUDGET).toBe(40);
    expect(MAX_CALL_BUDGET).toBe(900);
  });

  it("is never exceeded, whatever mix of work a run finds", async () => {
    for (let i = 0; i < 20; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    for (let i = 0; i < 20; i++) await putFile(b.livePublic, `p/${String(i).padStart(2, "0")}`, `b${i}`);
    await runToEnd(b);
    for (let i = 0; i < 3; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
    for (let i = 0; i < 4; i++) await b.copy.put(`restore/private/d/${String(i).padStart(2, "0")}`, new Uint8Array(0));
    for (let i = 20; i < 40; i++) await putFile(b.livePublic, `p/${i}`, `b${i}`);
    for (let n = 0; n < 10; n++) {
      const w = wrapped(b);
      const r = await runSafetyCopy(w.buckets, DEFAULTS, () => Date.now() + n * 40 * 24 * 60 * 60_000);
      expect(w.calls()).toBeLessThanOrEqual(DEFAULT_CALL_BUDGET);
      expect(r.outcome).toBe("ran");
    }
  });
});

describe("the key rule", () => {
  it("is the app's own checkKey", () => {
    for (const k of ["d/ab/cd", "p/x.webp", "m/ws/clip-1", "a", "../x", "A", "x/", "/x", "x//y", ".x", "x/.y", "a".repeat(512), "a".repeat(513), "", "x y", "é"]) {
      let ok = true;
      try {
        checkKey(k);
      } catch {
        ok = false;
      }
      expect(isAppKey(k), k).toBe(ok);
    }
  });
});

describe("the configuration", () => {
  it("names placeholders only, an hourly trigger, no address, and the three buckets", () => {
    const c = jsonc(FILES["../wrangler.jsonc"]);
    const app = jsonc(FILES["../../wrangler.jsonc"]);
    expect(c.name).toBe("demo-platform-safety-copy");
    expect(c.main).toBe("entry.ts");
    expect(c.workers_dev).toBe(false);
    expect(c.preview_urls).toBe(false);
    expect(c.routes).toBeUndefined();
    expect(c.route).toBeUndefined();
    expect(c.triggers).toEqual({ crons: ["0 * * * *"] });
    const appBuckets = Object.fromEntries((app.r2_buckets as { binding: string; bucket_name: string }[]).map((x) => [x.binding, x.bucket_name]));
    expect(c.r2_buckets).toEqual([
      { binding: "LIVE_PRIVATE", bucket_name: appBuckets.DRAFTS },
      { binding: "LIVE_PUBLIC", bucket_name: appBuckets.PUB },
      { binding: "COPY", bucket_name: "demo-platform-safety" },
    ]);
    expect(JSON.stringify(c)).not.toMatch(/account_id|remote/);
  });

  it("keeps each install's own copy out of Git", () => {
    expect(FILES["../../.gitignore"].split("\n")).toContain("safety/wrangler.deploy.jsonc");
  });
});
