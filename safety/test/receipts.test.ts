// Deletion receipts (src/deletion-receipts.ts, safety/run.ts readReceipts): a file the app deleted on
// purpose is accounted and never holds a side; a file without a receipt keeps the limits and the hold.
import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNTED_KEY, OVERDUE_MARGIN_MS, RECEIPT_PREFIX, STATUS_KEY, runSafetyCopy, type Buckets, type Summary } from "../run.ts";
import { keyPrefix, receiptObjects } from "../../src/deletion-receipts.ts";
import { DAY, DEFAULTS, fresh, holdOf, keysOf, runOnce, runToEnd, utcDate, wrapped } from "./harness.ts";

let b: Buckets;
const base = Date.parse(`${utcDate(Date.now())}T01:00:00Z`);
beforeEach(async () => {
  b = await fresh();
});

/** `n` private files already copied, as a finished pass leaves them (keys d/0000 …). */
async function seedCopied(n: number, side: "private" | "public" = "private"): Promise<string[]> {
  const live = side === "private" ? b.livePrivate : b.livePublic;
  const keys = Array.from({ length: n }, (_, i) => `${side === "private" ? "d" : "p"}/${String(i).padStart(4, "0")}`);
  await Promise.all(
    keys.map(async (k) => {
      const put = await live.put(k, k, { httpMetadata: { contentType: "image/png" } });
      await b.copy.put(`${side}/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
    }),
  );
  await runToEnd(b, { now: () => base }, 50);
  return keys;
}

/** A receipt as the app writes one (src/deletion-receipts.ts, receiptObjects): with its prefixes in custom metadata when they fit, unless `noMetadata`. */
async function writeReceipt(at: number, keys: { private?: string[]; public?: string[] }, opts: { noMetadata?: boolean } = {}): Promise<string> {
  const prefixes = [...(await Promise.all((keys.private ?? []).map(async (k) => ({ side: "private" as const, hash: await keyPrefix(k) })))), ...(await Promise.all((keys.public ?? []).map(async (k) => ({ side: "public" as const, hash: await keyPrefix(k) }))))];
  let last = "";
  for (const r of receiptObjects(at, prefixes)) {
    await b.livePrivate.put(r.key, r.body, { httpMetadata: { contentType: "application/json" }, ...(r.metadata === undefined || opts.noMetadata === true ? {} : { customMetadata: r.metadata }) });
    last = r.key;
  }
  return last;
}

const markers = async () => keysOf(b.copy, "missing/private/");
const receipts = async () => keysOf(b.livePrivate, RECEIPT_PREFIX, true);
const heldIn = (s: Summary[]) => s.some((x) => x.suspicious.some((y) => y.why === "held" && y.side === "private"));
async function status(): Promise<Record<string, any>> {
  return JSON.parse(await (await b.livePrivate.get(STATUS_KEY))!.text()) as Record<string, any>;
}

describe("deletion receipts", () => {
  it("files the app deleted with a receipt are accounted: every one gets its marker, none counts, the side is never held", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 15) });
    await b.livePrivate.delete(keys.slice(0, 15));
    const runs = await runToEnd(b, { now: () => base + DAY });
    expect(heldIn(runs)).toBe(false);
    expect(await holdOf(b, "private")).toBeNull();
    expect((await markers()).length).toBe(15);
    expect(runs.reduce((n, s) => n + s.accounted, 0)).toBe(15);
    expect(runs.reduce((n, s) => n + s.receiptsRead, 0)).toBe(1);
    // Each marker says it was accounted, and the receipt is gone from the live bucket.
    const m = await b.copy.head(`missing/private/${keys[0]}`);
    expect(m?.customMetadata?.accounted).toBe("1");
    expect(await receipts()).toEqual([]);
    expect(await b.copy.head(ACCOUNTED_KEY)).not.toBeNull();
    const st = await status();
    expect(st.v).toBe(2);
    expect(st.run.holds).toEqual({ private: null, public: null });
  });

  it("the same deletion without a receipt is unaccounted: the side is held, with its count in the status file", async () => {
    const keys = await seedCopied(20);
    await b.livePrivate.delete(keys.slice(0, 15));
    const runs = await runToEnd(b, { now: () => base + DAY });
    expect(heldIn(runs)).toBe(true);
    expect((await markers()).length).toBe(0);
    const st = await status();
    expect(st.run.held).toEqual(["private"]);
    expect(st.run.holds.private.files).toBe(15);
    expect(st.run.missing.private.unaccounted).toBe(15);
  });

  it("only the unaccounted ones count: 15 gone with a receipt for 10 leaves 5 within the allowance, no hold", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 10) });
    await b.livePrivate.delete(keys.slice(0, 15));
    const runs = await runToEnd(b, { now: () => base + DAY });
    expect(heldIn(runs)).toBe(false);
    expect((await markers()).length).toBe(15);
    const accounted = await Promise.all((await markers()).map(async (k) => (await b.copy.head(k))?.customMetadata?.accounted === "1"));
    expect(accounted.filter(Boolean).length).toBe(10);
  });

  it("a receipt for a file still there is forgotten when a later run's walk finds it: a delete after that without one is unaccounted (the safe direction)", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 12) });
    let runs = await runToEnd(b, { now: () => base + DAY });
    expect((await markers()).length).toBe(0);
    expect(await receipts()).toEqual([]);
    // Not in the run that read it; in a later pass, which finds the files there.
    await runToEnd(b, { now: () => base + DAY + 3_600_000 });
    await b.livePrivate.delete(keys.slice(0, 12));
    runs = await runToEnd(b, { now: () => base + 2 * DAY });
    // 12 unaccounted of 20 copies: over the allowance of 10, held.
    expect(heldIn(runs)).toBe(true);
    expect((await markers()).length).toBe(0);
  });

  it("a prefix is forgotten once its accounted marker is made, also when its receipt was read in the same run; the key restored and lost again is unaccounted", async () => {
    const keys = await seedCopied(20);
    await b.livePrivate.delete([keys[0]]);
    await writeReceipt(base + 1000, { private: [keys[0]] });
    await runOnce(b, { now: () => base + DAY });
    expect((await b.copy.head(`missing/private/${keys[0]}`))?.customMetadata?.accounted).toBe("1");
    const kept = JSON.parse(await (await b.copy.get(ACCOUNTED_KEY))!.text()) as { days: { private: Record<string, string> } };
    expect(Object.values(kept.days.private).join("")).not.toContain(await keyPrefix(keys[0]));
    await b.livePrivate.put(keys[0], keys[0], { httpMetadata: { contentType: "image/png" } });
    await runToEnd(b, { now: () => base + 2 * DAY });
    await b.livePrivate.delete([keys[0]]);
    await runToEnd(b, { now: () => base + 3 * DAY });
    expect((await b.copy.head(`missing/private/${keys[0]}`))?.customMetadata?.accounted).toBeUndefined();
  });

  it("a prefix read in this run is never forgotten in it by a live sighting: a file deleted just as its receipt is read stays accounted", async () => {
    const keys = await seedCopied(20);
    // The receipt is there before the run; the file goes only after the walk has passed it.
    await writeReceipt(base + 1000, { private: keys.slice(0, 12) });
    await runToEnd(b, { now: () => base + DAY });
    await b.livePrivate.delete(keys.slice(0, 12));
    const runs = await runToEnd(b, { now: () => base + DAY + 60_000 });
    expect(heldIn(runs)).toBe(false);
    expect((await markers()).length).toBe(12);
  });

  it("a save of the kept prefixes that fails is counted with the receipts' failures and never fails the run", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 3) });
    const w = wrapped(b, {
      before: (bucket, method, key) => {
        if (bucket === "copy" && method === "put" && key === ACCOUNTED_KEY) throw new Error("storage refused");
      },
    });
    const r = await runSafetyCopy(w.buckets, DEFAULTS, () => base + DAY);
    expect(r.outcome).toBe("ran");
    if (r.outcome !== "ran") return;
    expect(r.summary.failed).toBe(0);
    expect(r.summary.receiptsFailed).toBeGreaterThan(0);
    expect(r.leaseLost).toBe(false);
  });

  it("over a thousand large receipts at the oldest end never starve the small ones behind them", async () => {
    const keys = await seedCopied(40);
    for (let i = 0; i < 1010; i++) await writeReceipt(base + i, { public: [`p/large-${i}`] }, { noMetadata: true });
    for (let i = 0; i < 30; i++) await writeReceipt(base + 5000 + i, { private: [keys[i]] });
    await b.livePrivate.delete(keys.slice(0, 30));
    let small = -1;
    for (let r = 0; r < 3; r++) {
      await runOnce(b, { now: () => base + DAY + r * 3_600_000 });
      const left = (await Promise.all((await receipts()).map(async (k) => (await b.livePrivate.head(k))?.customMetadata?.p !== undefined))).filter(Boolean).length;
      if (left === 0) {
        small = r;
        break;
      }
    }
    expect(small).toBeGreaterThanOrEqual(0);
    // Within a few hourly runs: each lists on from where the last stopped.
    expect(small).toBeLessThanOrEqual(2);
    // The large ones wait, read a few a run.
    expect((await receipts()).length).toBeGreaterThan(900);
  }, 300_000);

  it("a re-created key whose receipt was already used is unaccounted when it is lost again", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: [keys[0]] });
    await b.livePrivate.delete([keys[0]]);
    await runToEnd(b, { now: () => base + DAY });
    expect((await b.copy.head(`missing/private/${keys[0]}`))?.customMetadata?.accounted).toBe("1");
    // Back, then lost again with no receipt.
    await b.livePrivate.put(keys[0], keys[0], { httpMetadata: { contentType: "image/png" } });
    await runToEnd(b, { now: () => base + 2 * DAY });
    await b.livePrivate.delete([keys[0]]);
    await runToEnd(b, { now: () => base + 3 * DAY });
    const m = await b.copy.head(`missing/private/${keys[0]}`);
    expect(m).not.toBeNull();
    expect(m?.customMetadata?.accounted).toBeUndefined();
  });

  it("receipts that carry their prefixes in metadata are taken from the listing, hundreds a run, without a read each", async () => {
    const keys = await seedCopied(40);
    for (let i = 0; i < 300; i++) await writeReceipt(base + 1000 + i, { public: [`p/none-${i}`] });
    await writeReceipt(base + 2000, { private: keys.slice(0, 30) });
    await b.livePrivate.delete(keys.slice(0, 30));
    // A listing with metadata may give fewer than 1,000 at once: a second run takes the rest.
    let read = 0;
    for (let i = 0; i < 3 && (await receipts()).length > 0; i++) {
      const w = wrapped(b);
      const r = await runSafetyCopy(w.buckets, DEFAULTS, () => base + DAY + i * 3_600_000);
      read += r.outcome === "ran" ? r.summary.receiptsRead : 0;
      expect(w.log.filter((l) => l.startsWith(`livePrivate.get ${RECEIPT_PREFIX}`))).toEqual([]);
      expect(w.calls()).toBeLessThanOrEqual(40);
      if (i === 0) expect(read).toBeGreaterThanOrEqual(100);
    }
    expect(read).toBe(301);
    expect(await receipts()).toEqual([]);
    // Files passed while receipts still waited are marked in the next pass.
    await runToEnd(b, { now: () => base + DAY + 3_600_000 });
    await runToEnd(b, { now: () => base + DAY + 2 * 3_600_000 });
    expect(await holdOf(b, "private")).toBeNull();
    expect((await markers()).length).toBe(30);
  });

  it("a receipt too large for metadata is read; while more wait than a few, a run reads more of them", async () => {
    const keys = await seedCopied(40);
    for (let i = 0; i < 30; i++) await writeReceipt(base + 1000 + i, { private: [keys[i]] }, { noMetadata: true });
    await b.livePrivate.delete(keys.slice(0, 30));
    const s = await runOnce(b, { now: () => base + DAY });
    // More than an eighth of the budget while a backlog waits, and never past half the run's calls.
    expect(s.receiptsRead).toBeGreaterThan(5);
    expect(s.calls).toBeLessThanOrEqual(40);
    const rest = await runToEnd(b, { now: () => base + DAY + 3_600_000 });
    expect([s, ...rest].reduce((n, x) => n + x.receiptsRead, 0)).toBe(30);
    expect(await receipts()).toEqual([]);
  });

  it("a sustained 1,000 receipts a day for three days: hourly runs keep up, the backlog never grows", async () => {
    await seedCopied(5);
    const left: number[] = [];
    let n = 0;
    for (let h = 0; h < 72; h++) {
      const at = base + DAY + h * 3_600_000;
      for (let i = 0; i < 42; i++) await writeReceipt(at + i, { public: [`p/sustained-${n++}`] });
      await runOnce(b, { now: () => at + 60_000 });
      left.push((await receipts()).length);
    }
    expect(Math.max(...left)).toBe(0);
  }, 300_000);

  it("receipts left unread for 14 days are deleted unread and counted as dropped; their deletes are unaccounted", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base - 15 * DAY, { private: keys.slice(0, 15) });
    await b.livePrivate.delete(keys.slice(0, 15));
    const runs = await runToEnd(b, { now: () => base + DAY });
    expect(runs.reduce((n, x) => n + x.receiptsDropped, 0)).toBe(1);
    expect(runs.reduce((n, x) => n + x.receiptsRead, 0)).toBe(0);
    expect(await receipts()).toEqual([]);
    expect(heldIn(runs)).toBe(true);
  });

  it("the kept prefixes are capped: past 50,000 the oldest days go", async () => {
    await seedCopied(5);
    const day = (n: number) => utcDate(base - n * DAY);
    const hex = (i: number) => i.toString(16).padStart(16, "0");
    const days: Record<string, string> = {};
    for (let d = 3; d >= 1; d--) days[day(d)] = Array.from({ length: 20_000 }, (_, i) => hex(d * 100_000 + i)).join("");
    await b.copy.put(ACCOUNTED_KEY, JSON.stringify({ v: 1, days: { private: days, public: {} } }));
    await writeReceipt(base + 1000, { public: ["p/one"] });
    await runOnce(b, { now: () => base + DAY });
    const kept = JSON.parse(await (await b.copy.get(ACCOUNTED_KEY))!.text()) as { days: Record<string, Record<string, string>> };
    const total = Object.values(kept.days.private).reduce((n, h) => n + h.length / 16, 0) + Object.values(kept.days.public).reduce((n, h) => n + h.length / 16, 0);
    expect(total).toBe(50_000);
    expect(kept.days.private[day(3)]?.length ?? 0).toBeLessThan(20_000 * 16);
    expect(kept.days.private[day(1)].length).toBe(20_000 * 16);
  });

  it("someone else writing the kept prefixes meanwhile stops the run as a lost lease; the receipts stay for the next run", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 3) });
    const w = wrapped(b, {
      before: async (bucket, method, key) => {
        if (bucket === "copy" && method === "put" && key === ACCOUNTED_KEY) await b.copy.put(ACCOUNTED_KEY, JSON.stringify({ v: 1, days: { private: {}, public: {} } }));
      },
    });
    const r = await runSafetyCopy(w.buckets, DEFAULTS, () => base + DAY);
    expect(r.outcome === "ran" && r.leaseLost).toBe(true);
    expect((await receipts()).length).toBe(1);
  });

  it("accounted expiries have their own daily cap: after a long hold is released they drain over days", async () => {
    // 20 stay, so the live bucket never lists empty.
    const keys = await seedCopied(60);
    const tight = { minNewMissing: 1, maxNewMissingPercent: 0 };
    // Held by an unaccounted loss, then 30 deleted on purpose while it is held.
    await b.livePrivate.delete(keys.slice(50, 60));
    await runToEnd(b, { now: () => base + DAY, settings: tight });
    expect(await holdOf(b, "private")).not.toBeNull();
    await writeReceipt(base + 2 * DAY, { private: keys.slice(0, 30) });
    await b.livePrivate.delete(keys.slice(0, 30));
    await runToEnd(b, { now: () => base + 2 * DAY, settings: tight });
    expect((await markers()).filter((k) => keys.slice(0, 30).some((x) => k.endsWith(x))).length).toBe(30);
    // Released after the retention: the cap is max(10 × the allowance of 1, 5% of 60) = 10 a day.
    const release = base + 40 * DAY;
    const day1 = await runToEnd(b, { now: () => release, settings: { ...tight, allowMassMissingOn: utcDate(release), releaseCount: 10 } });
    const gone1 = (await Promise.all(keys.slice(0, 30).map(async (k) => (await b.copy.head(`private/${k}`)) === null))).filter(Boolean).length;
    expect(gone1).toBeLessThanOrEqual(10);
    expect(day1.reduce((n, x) => n + x.accountedExpiryDeferred, 0)).toBeGreaterThan(0);
    for (let d = 1; d <= 4; d++) await runToEnd(b, { now: () => release + d * DAY, settings: tight });
    const goneAll = (await Promise.all(keys.slice(0, 30).map(async (k) => (await b.copy.head(`private/${k}`)) === null))).filter(Boolean).length;
    expect(goneAll).toBe(30);
  });

  it("the status file says how many files were accounted today on each side", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 7) });
    await b.livePrivate.delete(keys.slice(0, 7));
    await runToEnd(b, { now: () => base + DAY });
    expect((await status()).run.accountedToday).toEqual({ private: 7, public: 0 });
  });

  it("a receipt written while the walk goes on is read again before a hold", async () => {
    const keys = await seedCopied(20);
    let done = false;
    const runs = [
      await runOnce(b, {
        now: () => base + DAY,
        hooks: {
          // When the walk lists the live bucket, the app deletes 15 files, with their receipt.
          before: async (bucket, method, key) => {
            if (done || bucket !== "livePrivate" || method !== "list" || key !== "") return;
            done = true;
            await writeReceipt(base + DAY, { private: keys.slice(0, 15) });
            await b.livePrivate.delete(keys.slice(0, 15));
          },
        },
      }),
    ];
    runs.push(...(await runToEnd(b, { now: () => base + DAY + 3_600_000 })));
    expect(done).toBe(true);
    expect(heldIn(runs)).toBe(false);
    expect((await markers()).length).toBe(15);
  });

  it("a forged or garbage receipt is refused, deleted and accounts for nothing", async () => {
    const keys = await seedCopied(20);
    const day = utcDate(base);
    const bad: [string, string][] = [
      [`${RECEIPT_PREFIX}${day}/0000000000001-0123456789abcdef.json`, "not json"],
      [`${RECEIPT_PREFIX}${day}/0000000000002-0123456789abcdef.json`, JSON.stringify({ v: 2, at: "x", private: [], public: [] })],
      [`${RECEIPT_PREFIX}${day}/0000000000003-0123456789abcdef.json`, JSON.stringify({ v: 1, at: new Date(base).toISOString(), private: keys.slice(0, 15), public: [] })],
      [`${RECEIPT_PREFIX}${day}/0000000000004-0123456789abcdef.json`, JSON.stringify({ v: 1, at: new Date(base).toISOString(), private: [], public: [], extra: 1 })],
      [`${RECEIPT_PREFIX}${day}/0000000000005-0123456789abcdef.json`, "x".repeat(90_000)],
      [`${RECEIPT_PREFIX}not-a-receipt.json`, JSON.stringify({ v: 1, at: new Date(base).toISOString(), private: [], public: [] })],
    ];
    for (const [k, v] of bad) await b.livePrivate.put(k, v);
    // Metadata that is not prefixes is not taken: the receipt is read, and its body refused.
    await b.livePrivate.put(`${RECEIPT_PREFIX}${day}/0000000000006-0123456789abcdef.json`, "{}", { customMetadata: { p: "not hex!" } });
    await b.livePrivate.delete(keys.slice(0, 15));
    const runs = await runToEnd(b, { now: () => base + DAY });
    runs.push(...(await runToEnd(b, { now: () => base + DAY + 3_600_000 })));
    expect(runs.reduce((n, s) => n + s.receiptsRefused, 0)).toBe(bad.length + 1);
    expect(runs.reduce((n, s) => n + s.failed, 0)).toBe(0);
    expect(await receipts()).toEqual([]);
    expect(heldIn(runs)).toBe(true);
  });

  it("an accounted copy waits out the whole retention: a receipt never makes the copy forget a file sooner", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 15) });
    await b.livePrivate.delete(keys.slice(0, 15));
    await runToEnd(b, { now: () => base + DAY });
    await runToEnd(b, { now: () => base + 30 * DAY });
    expect((await keysOf(b.copy, "private/")).length).toBe(20);
    await runToEnd(b, { now: () => base + 32 * DAY });
    expect((await keysOf(b.copy, "private/")).length).toBe(5);
  });

  it("on a held side accounted files still get their markers, nothing expires, and copies past the retention and its margin are reported overdue", async () => {
    const keys = await seedCopied(40);
    // Unaccounted: held.
    await b.livePrivate.delete(keys.slice(0, 15));
    await runToEnd(b, { now: () => base + DAY });
    expect(await holdOf(b, "private")).not.toBeNull();
    // Then the app deletes 5 more, with a receipt: marked although held.
    await writeReceipt(base + 2 * DAY, { private: keys.slice(20, 25) });
    await b.livePrivate.delete(keys.slice(20, 25));
    await runToEnd(b, { now: () => base + 2 * DAY });
    expect((await markers()).length).toBe(5);
    // Before the retention and its margin: nothing overdue.
    await runToEnd(b, { now: () => base + 30 * DAY });
    expect((await status()).run.overdue.private).toBe(0);
    // Past them: the 15 held back and the 5 marked are all overdue, and still in the copy.
    await runToEnd(b, { now: () => base + 3 * DAY + 30 * DAY + OVERDUE_MARGIN_MS });
    const st = await status();
    expect(st.run.overdue.private).toBe(20);
    expect(st.run.retentionDays).toBe(30);
    expect((await keysOf(b.copy, "private/")).length).toBe(40);
  });

  it("receipts that keep coming faster than hourly runs read them hold back unaccounted files for a day at most", async () => {
    const keys = await seedCopied(40);
    await b.livePrivate.delete(keys.slice(0, 15));
    let heldAt = -1;
    for (let h = 0; h < 40 && heldAt < 0; h++) {
      const at = base + DAY + h * 3_600_000;
      // More receipts too large for metadata than one run reads (a quarter of the budget, within half its calls).
      for (let i = 0; i < 30; i++) await writeReceipt(at + i, { public: [`p/none-${h}-${i}`] }, { noMetadata: true });
      const s = await runOnce(b, { now: () => at + 1000 });
      if (s.suspicious.some((x) => x.why === "held" && x.side === "private")) heldAt = h;
    }
    expect(heldAt).toBeGreaterThanOrEqual(24);
  }, 300_000);

  it("with no receipt to read and none kept, a run spends one call on them", async () => {
    await seedCopied(5);
    const w = wrapped(b);
    const { runSafetyCopy } = await import("../run.ts");
    const { DEFAULTS } = await import("./harness.ts");
    await runSafetyCopy(w.buckets, DEFAULTS, () => base + DAY);
    expect(w.log.filter((l) => l.includes(RECEIPT_PREFIX) || l.includes(ACCOUNTED_KEY))).toEqual([`livePrivate.list ${RECEIPT_PREFIX}`]);
  });
});
