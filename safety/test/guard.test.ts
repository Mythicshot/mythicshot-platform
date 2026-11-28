// The daily allowance, the cap on the share of a side that may be marked, and the hold.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Buckets, Summary } from "../run.ts";
import { useSelfTest, DAY, fresh, holdOf, keysOf, putFile, runOnce, runToEnd, stateOf, total, utcDate, type RunOpts } from "./harness.ts";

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

  /** `n` private files already copied, as a finished pass leaves them (keys d/0000 …). */
  async function seedCopied(n: number): Promise<string[]> {
    const keys = Array.from({ length: n }, (_, i) => `d/${String(i).padStart(4, "0")}`);
    for (let i = 0; i < keys.length; i += 200) {
      await Promise.all(
        keys.slice(i, i + 200).map(async (k) => {
          const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
          await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
        }),
      );
    }
    // One pass, so the side's total is known.
    await runToEnd(b, { now: () => base }, 200);
    return keys;
  }

  async function deleteLive(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 500) await b.livePrivate.delete(keys.slice(i, i + 500));
  }

  /** Runs `n` times on one day, an hour apart; answers the summaries. */
  async function runsOn(day: number, n: number, opts: RunOpts = {}): Promise<Summary[]> {
    const out: Summary[] = [];
    for (let i = 0; i < n; i++) out.push(await runOnce(b, { ...opts, now: () => base + day * DAY + i * 3_600_000 }));
    return out;
  }

  const markers = async () => (await keysOf(b.copy, "missing/private/")).length;
  const copies = async () => (await keysOf(b.copy, "private/")).length;
  const heldIn = (s: Summary) => s.suspicious.some((x) => x.why === "held" && x.side === "private");

  describe("the cap on the share of a side that may be marked", () => {
    it("a wrong binding on a large side (4,000 copies, 3,999 gone) is held once about a quarter is marked, and nothing ever expires", async () => {
      const keys = await seedCopied(4000);
      await deleteLive(keys.slice(1));
      // Cap: max(10, 25% of 4,000) = 1,000 markers. The daily allowance, 800, never trips here.
      const all: Summary[] = [];
      let heldOnDay = -1;
      for (let day = 0; day < 60; day++) {
        all.push(...(await runsOn(day, 4)));
        if (heldOnDay < 0 && (await holdOf(b, "private")) !== null) heldOnDay = day;
        expect(await markers()).toBeLessThanOrEqual(1000);
      }
      expect(heldOnDay).toBeGreaterThanOrEqual(0);
      expect(heldOnDay).toBeLessThan(30);
      expect(await markers()).toBeGreaterThan(900);
      expect(total(all, "expired")).toBe(0);
      expect(await copies()).toBe(4000);
      expect(heldIn(all.at(-1)!)).toBe(true);
    }, 300_000);

    it("the same when the wrong bucket also offers files to copy", async () => {
      const keys = await seedCopied(4000);
      await deleteLive(keys.slice(1));
      for (let i = 0; i < 300; i++) await putFile(b.livePrivate, `w/${String(i).padStart(3, "0")}`, `other ${i}`);
      const all: Summary[] = [];
      for (let day = 0; day < 60; day++) {
        all.push(...(await runsOn(day, 4)));
        expect(await markers()).toBeLessThanOrEqual(Math.floor(0.25 * 4301));
      }
      expect(await holdOf(b, "private")).not.toBeNull();
      expect(total(all, "expired")).toBe(0);
      expect((await keysOf(b.copy, "private/d/")).length).toBe(4000);
    }, 300_000);

    it("a slow drain (200 copies, 35 gone a day for 5 days) is held before expiry can begin", async () => {
      const keys = await seedCopied(200);
      const all: Summary[] = [];
      for (let day = 0; day < 60; day++) {
        if (day < 5) await deleteLive(keys.slice(day * 35, day * 35 + 35));
        all.push(...(await runsOn(day, 3)));
        if (day === 29) expect(await holdOf(b, "private")).not.toBeNull();
      }
      expect(total(all, "expired")).toBe(0);
      expect(await copies()).toBe(200);
    }, 120_000);

    it("a drain too slow to have many markers at once is held once a quarter has gone since the last release", async () => {
      const keys = await seedCopied(200);
      // One a day: never more than about 30 markers at once, under the cap of 50, but the copies
      // expired since the last release count too.
      let lostBeforeHold = -1;
      for (let day = 0; day < 120; day++) {
        await b.livePrivate.delete(keys[day]);
        await runsOn(day, 2);
        if (lostBeforeHold < 0 && (await holdOf(b, "private")) !== null) lostBeforeHold = 200 - (await copies());
      }
      expect(lostBeforeHold).toBeGreaterThanOrEqual(0);
      // At most the cap is ever counted: markers plus copies gone.
      expect(200 - (await copies())).toBeLessThanOrEqual(50);
    }, 120_000);

    it("a steady trickle well under the cap over 90 days is never held and expires on time", async () => {
      const keys = await seedCopied(400);
      const deletedOn = new Map<string, number>();
      for (let day = 0; day < 90; day++) {
        if (day % 2 === 0) {
          const k = keys[day / 2];
          await b.livePrivate.delete(k);
          deletedOn.set(k, day);
        }
        for (const s of await runsOn(day, 2)) expect(s.suspicious, `day ${day}`).toEqual([]);
        // Every file deleted more than 32 days ago is gone from the copy; every one deleted
        // less than 30 days ago is still there.
        const present = new Set(await keysOf(b.copy, "private/"));
        for (const [k, d] of deletedOn) {
          if (day - d > 32) expect(present.has(`private/${k}`), `${k} deleted on day ${d}, now day ${day}`).toBe(false);
          if (day - d < 30) expect(present.has(`private/${k}`), `${k} deleted on day ${d}, now day ${day}`).toBe(true);
        }
      }
      expect(await holdOf(b, "private")).toBeNull();
    }, 120_000);
  });

  describe("the hold", () => {
    it("a small side gets its marker: the floor allows ten whatever the share", async () => {
      for (const k of ["d/a", "d/b", "d/c", "d/d"]) await putFile(b.livePrivate, k, k);
      await runToEnd(b);
      await b.livePrivate.delete("d/c");
      const s = await runOnce(b);
      expect(s).toMatchObject({ newlyMissing: 1, heldBack: 0, suspicious: [] });
    });

    it("over the daily allowance holds the side, in its own object, and stays held across days", async () => {
      const keys = await seedCopied(50);
      // Daily allowance max(10, 20% of 50) = 10; cap max(10, 25% of 50 = 12) = 12.
      await deleteLive(keys.slice(0, 8));
      await runsOn(0, 2);
      expect(await markers()).toBe(8);
      await deleteLive(keys.slice(8, 11));
      await runsOn(0, 2);
      expect(await markers()).toBe(8);
      const hold = await holdOf(b, "private");
      expect(hold).toMatchObject({ candidates: 3, allowance: 10, cap: 12, total: 50 });
      expect(Date.parse(hold!.since)).not.toBeNaN();
      const later = await runsOn(1, 2);
      for (const s of later) expect(s.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held", candidates: 3 }));
      expect((await stateOf(b)).sides.private).toMatchObject({ day: utcDate(base + DAY), markedToday: 0 });
      expect(total(later, "heldBack")).toBe(6);
    });

    it("a held side still copies, restores and drops markers of keys that came back, and expires nothing", async () => {
      const keys = await seedCopied(50);
      await deleteLive(keys.slice(0, 3));
      await runsOn(0, 2);
      await deleteLive(keys.slice(3, 20));
      await runsOn(0, 2);
      expect(await holdOf(b, "private")).not.toBeNull();
      await putFile(b.livePrivate, "d/new", "new");
      await putFile(b.livePrivate, keys[0], keys[0]);
      await b.copy.put(`restore/private/${keys[1]}`, new Uint8Array(0));
      const runs = await runsOn(40, 3);
      expect(total(runs, "copied")).toBe(1);
      expect(total(runs, "expired")).toBe(0);
      expect(await (await b.livePrivate.get(keys[1]))!.text()).toBe(keys[1]);
      expect(await keysOf(b.copy, "missing/private/")).toEqual([`missing/private/${keys[2]}`]);
    });

    it("the dated var releases exactly the held candidates plus the day's allowance, and holds again when the cause is still there", async () => {
      const keys = await seedCopied(300);
      await deleteLive(keys.slice(1));
      // With the self-test on, its calls come first: a run walks fewer files, so more runs.
      await runsOn(0, selfTest ? 6 : 4);
      const hold = (await holdOf(b, "private"))!;
      expect(hold).not.toBeNull();
      const before = await markers();
      const day = 2;
      const allow = { settings: { allowMassMissingOn: utcDate(base + day * DAY) } };
      const runs = await runsOn(day, 8, allow);
      expect(runs.flatMap((s) => s.released)).toEqual([{ side: "private", count: hold.candidates + 60 }]);
      expect((await markers()) - before).toBeLessThanOrEqual(hold.candidates + 60);
      expect(await holdOf(b, "private")).not.toBeNull();
      expect(heldIn(runs.at(-1)!)).toBe(true);
      // A second wave needs a new date: the same date again releases nothing more.
      const again = await runsOn(day, 4, allow);
      expect(again.flatMap((s) => s.released)).toEqual([]);
      expect(await holdOf(b, "private")).not.toBeNull();
    });

    it("a release for a deletion that was meant clears the hold for good, until it trips again", async () => {
      const keys = await seedCopied(50);
      await deleteLive(keys.slice(0, 11));
      await runsOn(0, 2);
      // With the self-test on, the batch may be decided at an earlier save, in smaller parts:
      // the batch that tripped the hold and the markers made before it are the eleven.
      const hold = (await holdOf(b, "private"))!;
      expect(hold).not.toBeNull();
      if (selfTest) {
        expect(hold.candidates).toBeGreaterThan(0);
        expect(hold.candidates + (await markers())).toBe(11);
      } else expect(hold).toMatchObject({ candidates: 11 });
      await runsOn(1, 3, { settings: { allowMassMissingOn: utcDate(base + DAY) } });
      expect(await markers()).toBe(11);
      expect(await holdOf(b, "private")).toBeNull();
      await b.livePrivate.delete(keys[30]);
      const s = await runsOn(2, 2);
      expect(total(s, "newlyMissing")).toBe(1);
      for (const x of s) expect(x.suspicious).toEqual([]);
      // And they expire after the retention, within the daily allowance.
      const due = await runsOn(40, 4);
      expect(total(due, "expired")).toBe(10);
      expect(total(due, "expiryDeferred")).toBeGreaterThan(0);
    });

    it("a past date releases nothing and expires nothing", async () => {
      const keys = await seedCopied(50);
      await deleteLive(keys.slice(0, 5));
      await runsOn(0, 2);
      await deleteLive(keys.slice(5, 20));
      await runsOn(0, 2);
      expect(await holdOf(b, "private")).not.toBeNull();
      const runs = await runsOn(45, 3, { settings: { allowMassMissingOn: utcDate(base + 44 * DAY) } });
      expect(runs.flatMap((s) => s.released)).toEqual([]);
      expect(total(runs, "expired")).toBe(0);
      expect(await holdOf(b, "private")).not.toBeNull();
      expect(await copies()).toBe(50);
    });

    it("the copies made in a pass do not raise that pass's allowance", async () => {
      await seedCopied(40);
      // 150 new files that sort before the old ones, and 15 old ones gone: the allowance and the
      // cap stay those of the 40 copies the side had (10 each), so the side is held.
      for (let i = 0; i < 150; i++) await putFile(b.livePrivate, `a/${String(i).padStart(3, "0")}`, `a ${i}`);
      await deleteLive(Array.from({ length: 15 }, (_, i) => `d/${String(i).padStart(4, "0")}`));
      await runToEnd(b, { now: () => base }, 100);
      expect(await holdOf(b, "private")).not.toBeNull();
      // With the 150 new copies counted, the allowance would be 38 and all 15 would be marked.
      expect(await markers()).toBeLessThanOrEqual(10);
    });

    it("keeps honest marker counts across a pass that spans runs and days", async () => {
      const keys = await seedCopied(300);
      await deleteLive(keys.slice(0, 50));
      for (let day = 0; day < 3; day++) await runsOn(day, 6);
      expect(await holdOf(b, "private")).toBeNull();
      expect((await stateOf(b)).sides.private.markersTotal).toBe(await markers());
      expect(await markers()).toBe(50);
      // A pass in progress counts what it has passed; the last finished figure stays.
      for (let i = 0; i < 200; i++) await putFile(b.livePrivate, `e/${String(i).padStart(3, "0")}`, `e ${i}`);
      await runOnce(b, { now: () => base + 3 * DAY });
      const mid = (await stateOf(b)).sides.private;
      expect(mid.markersTotal).toBe(50);
      expect(mid.markersSeen).toBeLessThanOrEqual(50);
      await runToEnd(b, { now: () => base + 4 * DAY }, 100);
      expect((await stateOf(b)).sides.private.markersTotal).toBe(50);
    });
  });

  describe("the daily allowance of expiries", () => {
    it("a retention lowered to one day with many old markers expires at most the allowance a day", async () => {
      const keys = await seedCopied(100);
      await deleteLive(keys.slice(0, 50));
      // An install that allows its whole side to be marked at once.
      const wide = { maxNewMissingPercent: 100, maxMarkedPercent: 100 };
      await runsOn(0, 10, { settings: wide });
      expect(await markers()).toBe(50);
      // Allowance max(10, 20% of 100) = 20 a day.
      const day2 = await runsOn(2, 10, { settings: { retentionDays: 1, maxMarkedPercent: 100 } });
      expect(total(day2, "expired")).toBe(20);
      expect(total(day2, "expiryDeferred")).toBeGreaterThan(0);
      expect(await copies()).toBe(80);
    });
  });

  describe("the third review's cases", () => {
    it("markers made under a release leave no credit behind: after they are restored, a drain is held at the cap of 50, not 70", async () => {
      const keys = await seedCopied(200);
      await deleteLive(keys.slice(0, 100));
      await runsOn(0, selfTest ? 5 : 3);
      expect(await holdOf(b, "private")).not.toBeNull();
      // Released day after day, one date each, until all 100 are marked.
      for (let day = 1; (await markers()) < 100 && day < 12; day++) await runsOn(day, 4, { settings: { allowMassMissingOn: utcDate(base + day * DAY) } });
      expect(await markers()).toBe(100);
      let byRelease = 0;
      for (const k of await keysOf(b.copy, "missing/private/")) if (/^\d{4}-\d{2}-\d{2}$/.test((await b.copy.head(k))!.customMetadata?.released ?? "")) byRelease++;
      expect(byRelease).toBeGreaterThanOrEqual(50);
      // All restored by the app.
      for (const k of keys.slice(0, 100)) await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
      await runsOn(13, 10);
      expect(await markers()).toBe(0);
      // A drain of 35 a day: held once the cap (max(10, 25% of 200) = 50) would be passed.
      for (let day = 14; day < 19; day++) {
        await deleteLive(keys.slice(100 + (day - 14) * 35, 100 + (day - 13) * 35));
        await runsOn(day, 3);
        expect(await markers()).toBeLessThanOrEqual(50);
      }
      expect(await holdOf(b, "private")).not.toBeNull();
    }, 120_000);

    it("SAFETY_RELEASE_COUNT releases exactly that many when it is smaller, and no more than candidates plus the allowance when it is larger", async () => {
      const keys = await seedCopied(300);
      await deleteLive(keys.slice(1));
      // With the self-test on, its calls come first: a run walks fewer files, so more runs.
      await runsOn(0, selfTest ? 6 : 4);
      expect(await holdOf(b, "private")).not.toBeNull();
      const before = await markers();
      const small = await runsOn(1, 6, { settings: { allowMassMissingOn: utcDate(base + DAY), releaseCount: 5 } });
      expect(small.flatMap((s) => s.released)).toEqual([{ side: "private", count: 5 }]);
      expect((await markers()) - before).toBeLessThanOrEqual(5);
      const hold = (await holdOf(b, "private"))!;
      expect(hold).not.toBeNull();
      const big = await runsOn(2, 6, { settings: { allowMassMissingOn: utcDate(base + 2 * DAY), releaseCount: 100000 } });
      expect(big.flatMap((s) => s.released)).toEqual([{ side: "private", count: hold.candidates + 60 }]);
    });

    it("expires nothing while the markers on a side are over the cap, even markers it did not make itself", async () => {
      const keys = await seedCopied(50);
      // 30 markers put there by hand, for files gone from the live bucket: the cap is 12.
      for (const k of keys.slice(0, 30)) {
        await b.livePrivate.delete(k);
        await b.copy.put(`missing/private/${k}`, new Uint8Array(0));
      }
      const runs = [...(await runsOn(40, 4)), ...(await runsOn(41, 4)), ...(await runsOn(42, 4))];
      // The first pass learns the 30 as it walks: at most the cap of 12 can go before it is held.
      expect(total(runs, "expired")).toBeLessThanOrEqual(12);
      expect(await copies()).toBeGreaterThanOrEqual(38);
      expect(await holdOf(b, "private")).not.toBeNull();
    });

    it("counts the markers of a finished pass while a new pass is only partly walked", async () => {
      const keys = await seedCopied(50);
      // Ten markers at the end of the key range: the cap is 12.
      await deleteLive(keys.slice(40));
      await runsOn(0, 2);
      await runsOn(1, 2);
      expect(await markers()).toBe(10);
      expect((await stateOf(b)).sides.private.markersTotal).toBe(10);
      // Three more at the start, with new files between, so the batch is decided before the
      // walk reaches the ten: 10 + 3 is over the cap.
      await deleteLive(keys.slice(0, 3));
      for (let i = 0; i < 20; i++) await putFile(b.livePrivate, `d/0005x${String(i).padStart(2, "0")}`, `x${i}`);
      await runsOn(2, 4);
      expect(await holdOf(b, "private")).not.toBeNull();
      expect(await markers()).toBeLessThanOrEqual(12);
    });
  });
});
