// Deletion receipts (src/deletion-receipts.ts, safety/run.ts readReceipts): a file the app deleted on
// purpose is accounted and never holds a side; a file without a receipt keeps the limits and the hold.
import { beforeEach, describe, expect, it } from "vitest";
import { ACCOUNTED_KEY, OVERDUE_MARGIN_MS, RECEIPT_PREFIX, STATUS_KEY, type Buckets, type Summary } from "../run.ts";
import { keyHash, receiptKey } from "../../src/deletion-receipts.ts";
import { DAY, fresh, holdOf, keysOf, runOnce, runToEnd, utcDate, wrapped } from "./harness.ts";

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

/** A receipt as the app writes one: the SHA-256 of each key, under r2-check/deleted/. */
async function writeReceipt(at: number, keys: { private?: string[]; public?: string[] }): Promise<string> {
  const key = receiptKey(at);
  const body = { v: 1, at: new Date(at).toISOString(), private: await Promise.all((keys.private ?? []).map(keyHash)), public: await Promise.all((keys.public ?? []).map(keyHash)) };
  await b.livePrivate.put(key, JSON.stringify(body), { httpMetadata: { contentType: "application/json" } });
  return key;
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

  it("a crash between the receipt and the delete is harmless: a receipt for a file still there changes nothing, and the delete later is accounted", async () => {
    const keys = await seedCopied(20);
    await writeReceipt(base + 1000, { private: keys.slice(0, 12) });
    let runs = await runToEnd(b, { now: () => base + DAY });
    expect((await markers()).length).toBe(0);
    expect(await receipts()).toEqual([]);
    // The delete happens later, its receipt long read.
    await b.livePrivate.delete(keys.slice(0, 12));
    runs = await runToEnd(b, { now: () => base + 2 * DAY });
    expect(heldIn(runs)).toBe(false);
    expect((await markers()).length).toBe(12);
  });

  it("receipts are read a few a run, within the call budget, the oldest first, until none is left", async () => {
    const keys = await seedCopied(40);
    for (let i = 0; i < 30; i++) await writeReceipt(base + 1000 + i, { private: [keys[i]] });
    await b.livePrivate.delete(keys.slice(0, 30));
    const read: number[] = [];
    for (let i = 0; i < 20 && (await receipts()).length > 0; i++) {
      const s = await runOnce(b, { now: () => base + DAY + i * 3_600_000 });
      read.push(s.receiptsRead);
    }
    expect(await receipts()).toEqual([]);
    // At most 5 a reading (budget 40 / 8), and a run reads twice at most: once at its start, once before a hold.
    expect(Math.max(...read)).toBeLessThanOrEqual(10);
    expect(read.reduce((a, x) => a + x, 0)).toBe(30);
    await runToEnd(b, { now: () => base + 2 * DAY });
    expect(await holdOf(b, "private")).toBeNull();
    expect((await markers()).length).toBe(30);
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
    await b.livePrivate.delete(keys.slice(0, 15));
    // The first reading takes 5 of the 6: while one waits, missing files wait too, neither marked nor held.
    const first = await runToEnd(b, { now: () => base + DAY });
    expect(first.reduce((n, s) => n + s.waitingForReceipts, 0)).toBeGreaterThan(0);
    expect(heldIn(first)).toBe(false);
    const runs = [...first, ...(await runToEnd(b, { now: () => base + DAY + 3_600_000 }))];
    expect(runs.reduce((n, s) => n + s.receiptsRefused, 0)).toBe(bad.length);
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

  it("receipts that keep coming faster than they are read hold back unaccounted files for a day at most", async () => {
    const keys = await seedCopied(40);
    await b.livePrivate.delete(keys.slice(0, 15));
    const flood = async (at: number) => {
      for (let i = 0; i < 8; i++) await writeReceipt(at + i, { public: [`p/none-${at}-${i}`] });
    };
    let held = false;
    for (let h = 0; h < 30 && !held; h++) {
      await flood(base + DAY + h * 3_600_000);
      const s = await runToEnd(b, { now: () => base + DAY + h * 3_600_000 + 1000 });
      held = heldIn(s);
      if (h < 23) expect(held).toBe(false);
    }
    expect(held).toBe(true);
  });

  it("with no receipt to read and none kept, a run spends one call on them", async () => {
    await seedCopied(5);
    const w = wrapped(b);
    const { runSafetyCopy } = await import("../run.ts");
    const { DEFAULTS } = await import("./harness.ts");
    await runSafetyCopy(w.buckets, DEFAULTS, () => base + DAY);
    expect(w.log.filter((l) => l.includes(RECEIPT_PREFIX) || l.includes(ACCOUNTED_KEY))).toEqual([`livePrivate.list ${RECEIPT_PREFIX}`]);
  });
});
