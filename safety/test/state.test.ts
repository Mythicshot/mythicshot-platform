// What happens when the state is lost or damaged, and the cases the second review found
// untested: a lease taken over mid-checkpoint, the binding reads failing, a run killed with
// markers still to decide, and counting before writing.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LAST_RUN_KEY, STATE_KEY, runSafetyCopy, type Buckets } from "../run.ts";
import { useSelfTest, DAY, DEFAULTS, contents, fresh, holdOf, keysOf, putFile, runCounted, runOnce, runToEnd, sideOf, stateOf, total, utcDate, wrapped } from "./harness.ts";
import { holdKey } from "../run.ts";

// Every case here runs with the self-test off and on (on is the default in production): the
// customers' files must come out the same either way. The harness then leaves the test's
// own objects out of the listings these cases compare.
describe.each([false, true])("with the self-test %s", (selfTest) => {
  beforeEach(() => useSelfTest(selfTest));
  afterAll(() => useSelfTest(false));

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
      // Counted, none written. With the self-test on, its calls come first and the batch is
      // decided at an earlier save, so fewer of the nine are in it: the rule is the same.
      const counted = (await stateOf(b)).sides.private.markedToday;
      expect(counted).toBeGreaterThan(0);
      if (!selfTest) expect(counted).toBe(9);
      // The same day: the saved position is past the nine, so this pass ends without them; the
      // next pass finds them again, with only what is left of the day's allowance.
      await runToEnd(b, { now: () => base + 31 * 60_000 });
      await runToEnd(b, { now: () => base + 40 * 60_000 });
      expect((await keysOf(b.copy, "missing/")).length + counted).toBeLessThanOrEqual(10);
      if (counted === 9) expect(await holdOf(b, "private")).not.toBeNull();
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
      const counted = (await stateOf(b)).sides.private.expiredToday;
      expect(counted).toBeGreaterThan(0);
      if (!selfTest) expect(counted).toBe(9);
      // The same day, the allowance (10) has only what is left: at most 10 - counted more expire.
      const replay = [...(await runToEnd(b, { now: () => base + 40 * DAY + 31 * 60_000 })), ...(await runToEnd(b, { now: () => base + 40 * DAY + 40 * 60_000 }))];
      expect(total(replay, "expired")).toBeLessThanOrEqual(10 - counted);
    });
  });

  describe("the count against the cap, outside the state", () => {
    it("keeps the copies expired since the last release when the state is lost: 40 expired, the cap still bites", async () => {
      const keys = await seedCopied(200);
      await b.livePrivate.delete(keys.slice(0, 40));
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(0) });
      expect((await keysOf(b.copy, "missing/private/")).length).toBe(40);
      await runToEnd(b, { now: at(40) });
      await runToEnd(b, { now: at(40) });
      expect((await keysOf(b.copy, "private/")).length).toBe(160);
      expect((await sideOf(b, "private"))!.expiredSinceRelease).toBe(40);
      await b.copy.delete(STATE_KEY);
      await runToEnd(b, { now: at(41) });
      expect((await sideOf(b, "private"))!.expiredSinceRelease).toBe(40);
      // 15 more: 40 + 15 is over max(10, 25% of 200) = 50.
      await b.livePrivate.delete(keys.slice(40, 55));
      await runToEnd(b, { now: at(42) });
      await runToEnd(b, { now: at(42) });
      expect(await holdOf(b, "private")).not.toBeNull();
      expect((await keysOf(b.copy, "missing/private/")).length).toBeLessThanOrEqual(10);
    });

    it("reserves the expiries in that count before it deletes: a run killed mid-batch never undercounts", async () => {
      const keys = await seedCopied(50);
      for (const k of keys.slice(0, 9)) await b.livePrivate.delete(k);
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(0) });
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
      // Every expiry counted in the day's allowance is in the count against the cap too.
      const counted = (await stateOf(b)).sides.private.expiredToday;
      expect(counted).toBeGreaterThan(0);
      if (!selfTest) expect(counted).toBe(9);
      expect((await sideOf(b, "private"))!.expiredSinceRelease).toBe(counted);
    });

    it("takes a failed expiry back out of the count", async () => {
      const keys = await seedCopied(50);
      for (const k of keys.slice(0, 3)) await b.livePrivate.delete(k);
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(0) });
      const s = await runOnce(b, {
        now: at(40),
        hooks: {
          before: (bucket, method, key) => {
            if (bucket === "copy" && method === "delete" && key === `private/${keys[1]}`) throw new Error("locked");
          },
        },
      });
      expect(s.expired).toBe(2);
      expect((await sideOf(b, "private"))!.expiredSinceRelease).toBe(2);
    });
  });

  describe("the third review's mutations", () => {
    it("a checkpoint that fails once decides its batch once: counts added once, the budget never negative, the final state written", async () => {
      const keys = await seedCopied(50);
      for (const k of keys.slice(0, 5)) await b.livePrivate.delete(k);
      let n = 0;
      const r = await runCounted(b, {
        now: at(0),
        hooks: {
          before: (bucket, method, key) => {
            if (bucket === "copy" && method === "put" && key === STATE_KEY && ++n === 2) throw new Error("internal error");
          },
        },
      });
      expect(r.outcome).toBe("ran");
      if (r.outcome !== "ran") return;
      expect(r.summary.failures.map((f) => f.step)).toEqual(["checkpoint"]);
      const st = await stateOf(b);
      expect(st.holder).toBeNull();
      expect(st.sides.private.markedToday).toBeLessThanOrEqual(5);
    });

    it("a release is not replayed on the same date, even with the state lost", async () => {
      const keys = await heldSide();
      const allow = { settings: { allowMassMissingOn: utcDate(base + 2 * DAY) } };
      const first = await runOnce(b, { now: at(2), ...allow });
      expect(first.released.length).toBe(1);
      await b.copy.delete(STATE_KEY);
      for (const k of keys.slice(20, 45)) await b.livePrivate.delete(k);
      const later = [...(await runToEnd(b, { now: () => base + 2 * DAY + 3_600_000, ...allow })), ...(await runToEnd(b, { now: () => base + 2 * DAY + 7_200_000, ...allow }))];
      expect(later.flatMap((s) => s.released)).toEqual([]);
    });

    it("garbage in a side's hold object still holds it", async () => {
      const keys = await seedCopied(50);
      await b.copy.put(holdKey("private"), "{ garbage");
      await b.livePrivate.delete(keys[3]);
      const s = await runOnce(b, { now: at(1) });
      expect(s.newlyMissing).toBe(0);
      expect(s.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));
    });

    it("a hold read that throws holds the side for that run", async () => {
      const keys = await seedCopied(50);
      await b.livePrivate.delete(keys[3]);
      const s = await runOnce(b, {
        now: at(1),
        hooks: {
          before: (bucket, method, key) => {
            if (bucket === "copy" && method === "get" && key === holdKey("private")) throw new Error("internal error");
          },
        },
      });
      expect(s.newlyMissing).toBe(0);
      expect(s.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));
    });

    it("a stale run never overwrites the hold object another run wrote after it read it", async () => {
      const keys = await seedCopied(50);
      for (const k of keys.slice(0, 8)) await b.livePrivate.delete(k);
      await runOnce(b, { now: at(0) });
      for (const k of keys.slice(8, 20)) await b.livePrivate.delete(k);
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let reached!: () => void;
      const atGate = new Promise<void>((r) => (reached = r));
      // The stale run is held up just before it writes its hold.
      const stale = runCounted(b, {
        runId: "stale",
        now: () => base + 60_000,
        hooks: {
          before: async (bucket, method, key) => {
            if (bucket === "copy" && method === "put" && key === holdKey("private")) {
              reached();
              await gate;
            }
          },
        },
      });
      await atGate;
      // More gone while the stale run waits.
      for (const k of keys.slice(30, 46)) await b.livePrivate.delete(k);
      const takeover = await runCounted(b, { runId: "takeover", now: () => base + 60_000 + 31 * 60_000 });
      expect(takeover.outcome).toBe("ran");
      // The stale run had saved its position at the end of the side: a second run starts the
      // next pass and holds the side.
      expect((await runCounted(b, { runId: "takeover-2", now: () => base + 60_000 + 32 * 60_000 })).outcome).toBe("ran");
      const written = await sideOf(b, "private");
      expect(written!.held).not.toBeNull();
      open();
      await stale;
      expect(await sideOf(b, "private")).toEqual(written);
    });

    it("a run killed in the middle of a release leaves the side held", async () => {
      await heldSide();
      const never = new Promise<void>(() => {});
      let killed = false;
      const w = wrapped(b, {
        before: async (bucket, method, key) => {
          if (killed || (bucket === "copy" && method === "put" && key === holdKey("private"))) {
            killed = true;
            await never;
          }
        },
      });
      void runSafetyCopy(w.buckets, { ...DEFAULTS, allowMassMissingOn: utcDate(base + 2 * DAY) }, at(2), "killed");
      while (!killed) await new Promise((r) => setTimeout(r, 5));
      expect(await holdOf(b, "private")).not.toBeNull();
    });

    it("a release whose write fails is not reported, and a later run of the same date makes it", async () => {
      await heldSide();
      const allow = { allowMassMissingOn: utcDate(base + 2 * DAY) };
      let failed = false;
      const first = await runOnce(b, {
        now: at(2),
        settings: allow,
        hooks: {
          before: (bucket, method, key) => {
            if (!failed && bucket === "copy" && method === "put" && key === holdKey("private")) {
              failed = true;
              throw new Error("internal error");
            }
          },
        },
      });
      expect(first.released).toEqual([]);
      expect(await holdOf(b, "private")).not.toBeNull();
      const second = await runOnce(b, { now: () => base + 2 * DAY + 3_600_000, settings: allow });
      expect(second.released.length).toBe(1);
      expect(await holdOf(b, "private")).toBeNull();
    });
  });

  describe("the fourth review's cases", () => {
    /** 50 copies, 3 expired after a pass: the side object holds a count of 3. */
    async function expiredThree(): Promise<string[]> {
      const keys = await seedCopied(50);
      for (const k of keys.slice(0, 3)) await b.livePrivate.delete(k);
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(40) });
      expect((await sideOf(b, "private"))!.expiredSinceRelease).toBe(3);
      return keys;
    }

    it("a side object deleted by hand, while the state says it was written, holds the side and is reported", async () => {
      const keys = await expiredThree();
      await b.copy.delete(holdKey("private"));
      // Something to mark and something due.
      await b.livePrivate.delete(keys[10]);
      await b.livePrivate.delete(keys[11]);
      await runToEnd(b, { now: at(41) });
      const runs = [...(await runToEnd(b, { now: at(80) })), ...(await runToEnd(b, { now: at(80) }))];
      expect(runs[0].suspicious).toContainEqual({ side: "private", why: "side-object-missing" });
      expect(runs[0].suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));
      expect(total(runs, "newlyMissing")).toBe(0);
      expect(total(runs, "expired")).toBe(0);
      // Only a dated release lifts it, and the count then starts again from 0.
      const day = 81;
      // The two files gone meanwhile were checked: release exactly two.
      const released = await runOnce(b, { now: at(day), settings: { allowMassMissingOn: utcDate(base + day * DAY), releaseCount: 2 } });
      expect(released.released).toEqual([{ side: "private", count: 2 }]);
      expect(await sideOf(b, "private")).toMatchObject({ held: null, expiredSinceRelease: 0 });
    });

    it("a side object deleted by hand while the side is held leaves it held", async () => {
      await heldSide();
      await b.copy.delete(holdKey("private"));
      const s = await runOnce(b, { now: at(40) });
      expect(s.suspicious).toContainEqual({ side: "private", why: "side-object-missing" });
      expect(s.expired).toBe(0);
      expect(s.newlyMissing).toBe(0);
    });

    it("with both the state and the side object gone, it is the fresh start it was", async () => {
      await expiredThree();
      await b.copy.delete(holdKey("private"));
      await b.copy.delete(STATE_KEY);
      const s = await runOnce(b, { now: at(41) });
      expect(s.suspicious).toContainEqual({ why: "fresh-state" });
      expect(s.suspicious).not.toContainEqual({ side: "private", why: "side-object-missing" });
    });

    it("writes the final state and the summary even when a call reservation is freed twice", async () => {
      await putFile(b.livePrivate, "d/a", "a");
      const w = wrapped(b);
      const r = await runSafetyCopy(w.buckets, DEFAULTS, at(0), "double-free", { freeReservationsEarly: true });
      expect(r.outcome).toBe("ran");
      expect((await stateOf(b)).holder).toBeNull();
      expect(await b.copy.head(LAST_RUN_KEY)).not.toBeNull();
    });

    it("a marker tagged with a release that was never recorded counts against the cap", async () => {
      const keys = await seedCopied(50);
      // Twelve gone, with markers written by hand that claim a release: the cap is 12.
      for (const k of keys.slice(0, 12)) {
        await b.livePrivate.delete(k);
        await b.copy.put(`missing/private/${k}`, new Uint8Array(0), { customMetadata: { released: "2020-01-01" } });
      }
      await runToEnd(b, { now: at(1) });
      await b.livePrivate.delete(keys[30]);
      await runToEnd(b, { now: at(1) });
      expect(await holdOf(b, "private")).not.toBeNull();
      expect(await b.copy.head(`missing/private/${keys[30]}`)).toBeNull();
    });

    it("a resumed run does not take a live bucket for empty when its app keys sort after r2-check/", async () => {
      for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `d ${i}`);
      expect((await runOnce(b, { now: at(0) })).finished).toBe(false);
      expect((await stateOf(b)).after).not.toBe("");
      for (let i = 0; i < 30; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
      await b.livePrivate.put("r2-check/role.txt", "demo-platform bucket role: private\n");
      await putFile(b.livePrivate, "u/zz", "after the markers");
      const s = await runOnce(b, { now: at(0) });
      expect(s.suspicious).not.toContainEqual({ side: "private", why: "empty-live-listing" });
    });

    it("counts a pass that first expires copies and then finds new ones missing", async () => {
      const keys = await seedCopied(50);
      // Five marked at each end of the key range: ten markers, under the cap of 12.
      await b.livePrivate.delete([...keys.slice(0, 5), ...keys.slice(45)]);
      await runToEnd(b, { now: at(0) });
      await runToEnd(b, { now: at(0) });
      expect((await stateOf(b)).sides.private.markersTotal).toBe(10);
      // Day 40: the first five expire, then three in the middle go missing, before the walk
      // reaches the last five. Ten counted (five still marked ahead, five expired) and three
      // more is over the cap.
      for (let i = 0; i < 10; i++) await putFile(b.livePrivate, `d/0004x${i}`, `a${i}`);
      await b.livePrivate.delete(keys.slice(20, 23));
      for (let i = 0; i < 10; i++) await putFile(b.livePrivate, `d/0030x${i}`, `b${i}`);
      for (let i = 0; i < 6; i++) await runOnce(b, { now: () => base + 40 * DAY + i * 3_600_000 });
      expect(await holdOf(b, "private")).not.toBeNull();
      for (const k of keys.slice(20, 23)) expect(await b.copy.head(`missing/private/${k}`)).toBeNull();
    });
  });
});
