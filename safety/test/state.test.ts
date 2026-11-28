// What happens when the state is lost or damaged, and the cases the second review found
// untested: a lease taken over mid-checkpoint, the binding reads failing, a run killed with
// markers still to decide, and counting before writing.
import { beforeEach, describe, expect, it } from "vitest";
import { STATE_KEY, runSafetyCopy, type Buckets } from "../run.ts";
import { DAY, DEFAULTS, contents, fresh, holdOf, keysOf, putFile, runCounted, runOnce, runToEnd, stateOf, total, utcDate, wrapped } from "./harness.ts";

let b: Buckets;
const base = Date.parse(`${utcDate(Date.now())}T01:00:00Z`);
beforeEach(async () => {
  b = await fresh();
});

async function seedCopied(n: number): Promise<string[]> {
  const keys = Array.from({ length: n }, (_, i) => `d/${String(i).padStart(4, "0")}`);
  for (const k of keys) {
    const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
    await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
  }
  await runToEnd(b, { now: () => base });
  return keys;
}

/** 50 copies, 5 marked, then 15 more gone: held, with 5 markers that will be due. */
async function heldSide(): Promise<string[]> {
  const keys = await seedCopied(50);
  for (const k of keys.slice(0, 5)) await b.livePrivate.delete(k);
  await runOnce(b, { now: () => base });
  for (const k of keys.slice(5, 20)) await b.livePrivate.delete(k);
  await runOnce(b, { now: () => base + 60_000 });
  expect(await holdOf(b, "private")).not.toBeNull();
  expect((await keysOf(b.copy, "missing/private/")).length).toBe(5);
  return keys;
}

const at = (day: number) => () => base + day * DAY;

describe("a lost or damaged state", () => {
  it("a deleted state leaves the hold in place: still held, nothing expires, and the run says the state was fresh", async () => {
    await heldSide();
    await b.copy.delete(STATE_KEY);
    const s = await runOnce(b, { now: at(40) });
    expect(s.suspicious).toContainEqual({ why: "fresh-state" });
    expect(s.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));
    const later = await runToEnd(b, { now: at(41) });
    expect(total([s, ...later], "expired")).toBe(0);
    expect((await keysOf(b.copy, "private/")).length).toBe(50);
    expect(await holdOf(b, "private")).not.toBeNull();
  });

  it("a damaged state does the same", async () => {
    await heldSide();
    await b.copy.put(STATE_KEY, "{ not json");
    const runs = [await runOnce(b, { now: at(40) }), ...(await runToEnd(b, { now: at(41) }))];
    expect(runs[0].suspicious).toContainEqual({ why: "fresh-state" });
    expect(total(runs, "expired")).toBe(0);
    expect(await holdOf(b, "private")).not.toBeNull();
  });

  it("with no hold, a fresh state expires nothing until a whole pass of the side has finished, then within the allowance", async () => {
    const keys = await seedCopied(50);
    for (const k of keys.slice(0, 8)) await b.livePrivate.delete(k);
    await runToEnd(b, { now: at(0) });
    expect((await keysOf(b.copy, "missing/private/")).length).toBe(8);
    await b.copy.delete(STATE_KEY);
    // The first pass after the reset expires nothing, however old the markers.
    const first = await runToEnd(b, { now: at(40) });
    expect(first[0].suspicious).toContainEqual({ why: "fresh-state" });
    expect(total(first, "expired")).toBe(0);
    // The next pass may: at most max(10, 20% of 50) = 10 a day.
    const next = await runToEnd(b, { now: at(40) });
    expect(total(next, "expired")).toBe(8);
  });

  it("a new install with an empty copy is not reported as a fresh state", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    expect((await runOnce(b)).suspicious).toEqual([]);
  });
});

describe("the second review's cases", () => {
  it("a run whose lease is taken over in the middle of a checkpoint writes neither the state nor any hold change", async () => {
    await heldSide();
    const day = 2;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    let lastStatePut = 0;
    // The stale run has the dated var, so it would release the hold; it is held up at the
    // checkpoint that comes before the release.
    const stale = runCounted(b, {
      runId: "stale",
      now: at(day),
      settings: { allowMassMissingOn: utcDate(base + day * DAY) },
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "copy" && method === "put" && key === STATE_KEY && ++lastStatePut === 2) {
            reached();
            await gate;
          }
        },
      },
    });
    await atGate;
    const takeover = await runCounted(b, { runId: "takeover", now: () => base + day * DAY + 31 * 60_000 });
    expect(takeover.outcome).toBe("ran");
    const state = await contents(b.copy, "state/");
    const hold = await holdOf(b, "private");
    open();
    const r = await stale;
    expect(r.outcome === "ran" && r.leaseLost).toBe(true);
    expect(await contents(b.copy, "state/")).toEqual(state);
    expect(await holdOf(b, "private")).toEqual(hold);
  });

  it("a run whose binding reads fail is refused and writes nothing anywhere", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    const w = wrapped(b, {
      before: (bucket, method) => {
        if (bucket === "livePublic" && method === "get") throw new Error("internal error");
      },
    });
    const r = await runSafetyCopy(w.buckets, DEFAULTS, Date.now);
    expect(r.outcome).toBe("error");
    expect(w.writes()).toEqual([]);
  });

  it("a run killed with markers still to decide leaves them to the next run, which makes them", async () => {
    const keys = await seedCopied(30);
    for (const k of keys.slice(0, 6)) await b.livePrivate.delete(k);
    const never = new Promise<void>(() => {});
    let stuck = false;
    // Killed at the checkpoint where the six would be decided: nothing answers from there on.
    const w = wrapped(b, {
      before: async (bucket, method, key) => {
        if (stuck || (bucket === "copy" && method === "put" && key === STATE_KEY && (await stateOf(b)).holder === "killed")) {
          if (bucket === "copy" && method === "put" && key === STATE_KEY) {
            stuck = true;
            await never;
          }
        }
      },
    });
    void runSafetyCopy(w.buckets, DEFAULTS, at(0), "killed");
    while (!stuck) await new Promise((r) => setTimeout(r, 5));
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    const s = await runOnce(b, { now: () => base + 31 * 60_000 });
    expect(s.newlyMissing).toBe(6);
  });

  it("counts before it writes: a run killed after counting its markers never lets a replay pass the allowance", async () => {
    const keys = await seedCopied(50);
    // Allowance 10. Nine gone: counted, then the run is killed before writing a marker.
    for (const k of keys.slice(0, 9)) await b.livePrivate.delete(k);
    const never = new Promise<void>(() => {});
    let killed = false;
    const w = wrapped(b, {
      before: async (bucket, method, key) => {
        if (killed || (bucket === "copy" && method === "put" && key.startsWith("missing/"))) {
          killed = true;
          await never;
        }
      },
    });
    void runSafetyCopy(w.buckets, DEFAULTS, at(0), "killed");
    while (!killed) await new Promise((r) => setTimeout(r, 5));
    expect((await stateOf(b)).sides.private.markedToday).toBe(9);
    // The same day: the saved position is past the nine, so this pass ends without them; the
    // next pass finds them again, with only one left of the day's allowance.
    await runToEnd(b, { now: () => base + 31 * 60_000 });
    await runToEnd(b, { now: () => base + 40 * 60_000 });
    expect((await keysOf(b.copy, "missing/")).length).toBeLessThanOrEqual(10);
    expect(await holdOf(b, "private")).not.toBeNull();
  });
  it("counts expiries before it does them: a run killed after counting them never lets a replay pass the day's allowance", async () => {
    const keys = await seedCopied(50);
    for (const k of keys.slice(0, 9)) await b.livePrivate.delete(k);
    await runToEnd(b, { now: at(0) });
    await runToEnd(b, { now: at(0) });
    expect((await keysOf(b.copy, "missing/private/")).length).toBe(9);
    const never = new Promise<void>(() => {});
    let killed = false;
    const w = wrapped(b, {
      before: async (bucket, method, key) => {
        if (killed || (bucket === "copy" && method === "delete" && key.startsWith("private/"))) {
          killed = true;
          await never;
        }
      },
    });
    void runSafetyCopy(w.buckets, DEFAULTS, at(40), "killed");
    while (!killed) await new Promise((r) => setTimeout(r, 5));
    expect((await stateOf(b)).sides.private.expiredToday).toBe(9);
    // The same day, the allowance (10) has one left: at most one more expires.
    const replay = [...(await runToEnd(b, { now: () => base + 40 * DAY + 31 * 60_000 })), ...(await runToEnd(b, { now: () => base + 40 * DAY + 40 * 60_000 }))];
    expect(total(replay, "expired")).toBeLessThanOrEqual(1);
  });
});
