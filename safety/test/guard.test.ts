// The daily allowance of new markers and of expiries, and the hold on a side that goes over it.
import { beforeEach, describe, expect, it } from "vitest";
import type { Buckets, Summary } from "../run.ts";
import { DAY, fresh, keysOf, putFile, runOnce, runToEnd, stateOf, total, utcDate, type RunOpts } from "./harness.ts";

let b: Buckets;
const base = Date.parse(`${utcDate(Date.now())}T01:00:00Z`);
beforeEach(async () => {
  b = await fresh();
});

/** `n` private files already copied, as a finished pass leaves them. */
async function seedCopied(n: number): Promise<string[]> {
  const keys = Array.from({ length: n }, (_, i) => `d/${String(i).padStart(4, "0")}`);
  for (let i = 0; i < keys.length; i += 100) {
    await Promise.all(
      keys.slice(i, i + 100).map(async (k) => {
        const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
        await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
      }),
    );
  }
  // One pass, so the side's total is known.
  await runToEnd(b, { now: () => base });
  return keys;
}

/** Runs `n` times on one day, a minute apart; answers the summaries. */
async function runsOn(day: number, n: number, opts: RunOpts = {}): Promise<Summary[]> {
  const out: Summary[] = [];
  for (let i = 0; i < n; i++) out.push(await runOnce(b, { ...opts, now: () => base + day * DAY + i * 60_000 }));
  return out;
}

const markers = async () => (await keysOf(b.copy, "missing/private/")).length;
const copies = async () => (await keysOf(b.copy, "private/")).length;

describe("the daily allowance and the hold", () => {
  it("a mass deletion (300 copies, 299 gone) is marked at most the allowance, holds the side, and loses nothing while held", async () => {
    const keys = await seedCopied(300);
    for (const k of keys.slice(1)) await b.livePrivate.delete(k);
    // Allowance: max(10, 20% of 300) = 60 a day.
    const all: Summary[] = [];
    for (let day = 0; day < 45; day += 3) {
      const runs = await runsOn(day, 4);
      all.push(...runs);
      expect(await markers()).toBeLessThanOrEqual(60);
    }
    expect(total(all, "expired")).toBe(0);
    expect(await copies()).toBe(300);
    const held = (await stateOf(b)).sides.private.held;
    expect(held).toMatchObject({ allowance: 60, total: 300 });
    expect(Date.parse(held.since)).not.toBeNaN();
    // Every run after the hold says so.
    const firstHeld = all.findIndex((s) => s.suspicious.some((x) => x.side === "private" && x.why === "held"));
    expect(firstHeld).toBeGreaterThanOrEqual(0);
    for (const s of all.slice(firstHeld)) expect(s.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));

    // The operator clears it for one day: that day's passes mark the rest without the allowance.
    const clearDay = 50;
    const cleared = await runsOn(clearDay, 40, { settings: { allowMassMissingOn: utcDate(base + clearDay * DAY) } });
    expect(cleared[0].holdsCleared).toEqual(["private"]);
    // The markers made before the hold are past the retention by now and start to expire,
    // within the day's allowance; every other key gets its marker.
    const expiredOnClearDay = total(cleared, "expired");
    expect(expiredOnClearDay).toBeLessThanOrEqual(60);
    expect((await markers()) + expiredOnClearDay).toBe(299);
    expect((await stateOf(b)).sides.private.held).toBeNull();
    expect(cleared.at(-1)!.suspicious).toEqual([]);

    // The markers are as old as the retention from clearDay + 30 on (their time is the real
    // clock, at most the first days of the test); expiry takes at most the allowance a day.
    let expired = expiredOnClearDay;
    for (let day = clearDay + 31; expired < 299 && day < clearDay + 60; day++) {
      const runs = await runsOn(day, 12);
      const today = total(runs, "expired");
      expect(today).toBeLessThanOrEqual(60);
      expired += today;
      if (expired < 299 && today === 60) expect(total(runs, "expiryDeferred")).toBeGreaterThan(0);
      for (const s of runs) expect(s.suspicious).toEqual([]);
    }
    expect(expired).toBe(299);
    expect(await copies()).toBe(1);
  });

  it("a small side gets its marker: the floor allows ten a day whatever the share", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await putFile(b.livePrivate, "d/b", "b");
    await putFile(b.livePrivate, "d/c", "c");
    await putFile(b.livePrivate, "d/d", "d");
    await runToEnd(b);
    await b.livePrivate.delete("d/c");
    const s = await runOnce(b);
    expect(s).toMatchObject({ newlyMissing: 1, heldBack: 0, suspicious: [] });
  });

  it("the share sets the allowance above the floor", async () => {
    const keys = await seedCopied(100);
    for (const k of keys.slice(0, 19)) await b.livePrivate.delete(k);
    // max(10, 20% of 100) = 20: 19 is within it.
    expect(total(await runsOn(0, 3), "newlyMissing")).toBe(19);
    expect((await stateOf(b)).sides.private.held).toBeNull();
  });

  it("the floor and the share follow their settings", async () => {
    const keys = await seedCopied(100);
    for (const k of keys.slice(0, 5)) await b.livePrivate.delete(k);
    const s = await runsOn(0, 2, { settings: { minNewMissing: 0, maxNewMissingPercent: 4 } });
    expect(total(s, "newlyMissing")).toBe(0);
    expect(s.at(-1)!.suspicious).toContainEqual(expect.objectContaining({ side: "private", why: "held" }));
  });

  it("a new day resets the counts but not a hold", async () => {
    const keys = await seedCopied(50);
    // Allowance max(10, 10) = 10 a day. Eight on day 0 and eight on day 1 are both within it.
    for (const k of keys.slice(0, 8)) await b.livePrivate.delete(k);
    await runsOn(0, 2);
    expect(await markers()).toBe(8);
    for (const k of keys.slice(8, 16)) await b.livePrivate.delete(k);
    await runsOn(1, 2);
    expect(await markers()).toBe(16);
    expect((await stateOf(b)).sides.private).toMatchObject({ day: utcDate(base + DAY), markedToday: 8, held: null });
    // Twelve more on day 2 is over it: held.
    for (const k of keys.slice(16, 28)) await b.livePrivate.delete(k);
    await runsOn(2, 2);
    expect(await markers()).toBe(16);
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
    // Day 3: the counts start again, the hold stays.
    const s = await runsOn(3, 2);
    expect((await stateOf(b)).sides.private).toMatchObject({ day: utcDate(base + 3 * DAY), markedToday: 0 });
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
    expect(total(s, "newlyMissing")).toBe(0);
    expect(total(s, "heldBack")).toBe(12 * 2);
  });

  it("a mass deletion spread over several runs of one pass holds the side within the allowance", async () => {
    const keys = await seedCopied(200);
    // Allowance max(10, 40) = 40. 100 gone, spread across the key range.
    for (let i = 0; i < 200; i += 2) await b.livePrivate.delete(keys[i]);
    const runs = await runsOn(0, 10);
    expect(runs.some((s) => !s.finished)).toBe(true);
    expect(await markers()).toBeLessThanOrEqual(40);
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
  });

  it("a held side still copies, restores and drops markers of keys that came back", async () => {
    const keys = await seedCopied(50);
    for (const k of keys.slice(0, 3)) await b.livePrivate.delete(k);
    await runsOn(0, 2);
    expect(await markers()).toBe(3);
    for (const k of keys.slice(3, 20)) await b.livePrivate.delete(k);
    await runsOn(0, 2);
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
    await putFile(b.livePrivate, "d/new", "new");
    await putFile(b.livePrivate, keys[0], keys[0]);
    await b.copy.put(`restore/private/${keys[1]}`, new Uint8Array(0));
    const s = total(await runsOn(1, 3), "copied");
    expect(s).toBe(1);
    expect(await keysOf(b.copy, "private/")).toContain("private/d/new");
    expect(await (await b.livePrivate.get(keys[1]))!.text()).toBe(keys[1]);
    expect(await keysOf(b.copy, "missing/private/")).toEqual([`missing/private/${keys[2]}`]);
  });

  it("a cleared hold stays cleared after the allowance's date, until it trips again", async () => {
    const keys = await seedCopied(50);
    for (const k of keys.slice(0, 20)) await b.livePrivate.delete(k);
    await runsOn(0, 2);
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
    await runsOn(1, 3, { settings: { allowMassMissingOn: utcDate(base + DAY) } });
    expect(await markers()).toBe(20);
    await b.livePrivate.delete(keys[30]);
    const s = await runsOn(2, 2);
    expect(total(s, "newlyMissing")).toBe(1);
    for (const x of s) expect(x.suspicious).toEqual([]);
  });

  it("an allowance dated another day clears nothing", async () => {
    const keys = await seedCopied(50);
    for (const k of keys.slice(0, 20)) await b.livePrivate.delete(k);
    await runsOn(0, 2, { settings: { allowMassMissingOn: utcDate(base - DAY) } });
    expect(await markers()).toBe(0);
    expect((await stateOf(b)).sides.private.held).not.toBeNull();
  });
});

describe("the daily allowance of expiries", () => {
  it("a retention lowered to one day with many old markers expires at most the allowance a day", async () => {
    const keys = await seedCopied(100);
    for (const k of keys.slice(0, 50)) await b.livePrivate.delete(k);
    await runsOn(0, 10, { settings: { allowMassMissingOn: utcDate(base) } });
    expect(await markers()).toBe(50);
    // Allowance max(10, 20% of 100) = 20 a day.
    const day2 = await runsOn(2, 10, { settings: { retentionDays: 1 } });
    expect(total(day2, "expired")).toBe(20);
    expect(total(day2, "expiryDeferred")).toBeGreaterThan(0);
    expect(await copies()).toBe(80);
    // The side now holds 80 copies: max(10, 20% of 80) = 16.
    const day3 = await runsOn(3, 10, { settings: { retentionDays: 1 } });
    expect(total(day3, "expired")).toBe(16);
    expect(await copies()).toBe(64);
  });
});
