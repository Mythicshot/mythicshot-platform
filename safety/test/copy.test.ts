// The copy, missing and expiry steps of a run, on the local buckets.
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CALL_BUDGET, type Buckets } from "../run.ts";
import { DAY, appKeysOf, contents, fresh, keysOf, putFile, runOnce, runToEnd, stateOf, total, wrapped, DEFAULTS } from "./harness.ts";
import { LEASE_MS, runSafetyCopy } from "../run.ts";

let b: Buckets;
beforeEach(async () => {
  b = await fresh();
});

/** `n` private pictures d/00 … and `m` public ones p/00 …, each with its own body. */
async function seed(n: number, m = 0): Promise<void> {
  for (let i = 0; i < n; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `private ${i}`, "image/png");
  for (let i = 0; i < m; i++) await putFile(b.livePublic, `p/${String(i).padStart(2, "0")}`, `public ${i}`, "image/webp", "public, max-age=31536000, immutable");
}

describe("copy", () => {
  it("copies every object of both sides with its type, cache line and a record of the source", async () => {
    await putFile(b.livePrivate, "d/ab/one", "draft bytes", "image/png");
    await putFile(b.livePrivate, "m/ws/clip", "clip bytes", "video/mp4", "private, no-store");
    await putFile(b.livePublic, "p/abc/pic", "public bytes", "image/webp", "public, max-age=31536000, immutable");
    const before = { priv: await contents(b.livePrivate), pub: await contents(b.livePublic) };
    const s = await runOnce(b);
    expect(s).toMatchObject({ finished: true, copied: 3, alreadyThere: 0, failed: 0, suspicious: [] });
    expect(await keysOf(b.copy, "private/")).toEqual(["private/d/ab/one", "private/m/ws/clip"]);
    expect(await keysOf(b.copy, "public/")).toEqual(["public/p/abc/pic"]);
    for (const [side, live] of [["private", b.livePrivate], ["public", b.livePublic]] as const) {
      for (const key of await appKeysOf(live)) {
        const src = (await live.get(key))!;
        const cp = (await b.copy.get(`${side}/${key}`))!;
        expect(await cp.text()).toBe(await src.text());
        expect(cp.httpMetadata).toEqual(src.httpMetadata);
        expect(cp.customMetadata).toMatchObject({ "source-etag": src.etag, "source-size": String(src.size) });
        expect(Date.parse(cp.customMetadata!["copied-at"])).not.toBeNaN();
      }
    }
    // The live buckets are read only.
    expect({ priv: await contents(b.livePrivate), pub: await contents(b.livePublic) }).toEqual(before);
  });

  it("never copies across the sides: the same key on both sides gives two copies, each from its own side", async () => {
    await putFile(b.livePrivate, "p/same", "from private");
    await putFile(b.livePublic, "p/same", "from public");
    await runToEnd(b);
    expect(await (await b.copy.get("private/p/same"))!.text()).toBe("from private");
    expect(await (await b.copy.get("public/p/same"))!.text()).toBe("from public");
  });

  it("a second run copies nothing and leaves every copy as it was", async () => {
    await seed(3, 2);
    await runToEnd(b);
    const copies = await contents(b.copy, "private/");
    const pub = await contents(b.copy, "public/");
    const s = await runOnce(b);
    expect(s).toMatchObject({ finished: true, copied: 0, alreadyThere: 5, newlyMissing: 0, failed: 0 });
    expect(await contents(b.copy, "private/")).toEqual(copies);
    expect(await contents(b.copy, "public/")).toEqual(pub);
  });

  it("stops at the budget part-way through a listing and carries on from there in the next run", async () => {
    await seed(30, 10);
    const first = await runOnce(b);
    expect(first.finished).toBe(false);
    expect(first.copied).toBeGreaterThan(0);
    expect(first.copied).toBeLessThan(40);
    const runs = [first, ...(await runToEnd(b))];
    expect(total(runs, "copied")).toBe(40);
    expect(total(runs, "failed")).toBe(0);
    for (const s of runs) expect(s.calls).toBeLessThanOrEqual(DEFAULT_CALL_BUDGET);
    expect((await keysOf(b.copy, "private/")).length).toBe(30);
    expect((await keysOf(b.copy, "public/")).length).toBe(10);
    // The pass is over; the next one finds everything there.
    const again = await runToEnd(b);
    expect(total(again, "alreadyThere")).toBe(40);
    expect(total(again, "copied")).toBe(0);
  });

  it("walks listings longer than one page, across runs, within the budget", async () => {
    // 1,100 objects already copied: R2 lists at most 1,000 per page.
    const keys = Array.from({ length: 1100 }, (_, i) => `d/${String(i).padStart(4, "0")}`);
    for (let i = 0; i < keys.length; i += 100) {
      await Promise.all(
        keys.slice(i, i + 100).map(async (k) => {
          const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
          await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
        }),
      );
    }
    await putFile(b.livePrivate, "d/9999", "new at the end");
    const runs = await runToEnd(b);
    expect(total(runs, "alreadyThere")).toBe(1100);
    expect(total(runs, "copied")).toBe(1);
    expect(await (await b.copy.get("private/d/9999"))!.text()).toBe("new at the end");
  });

  it("keeps the first copy when the source changes under the same key, and says so", async () => {
    await seed(3);
    await runToEnd(b);
    await putFile(b.livePrivate, "d/01", "different bytes now");
    const s = await runOnce(b);
    expect(s).toMatchObject({ copied: 0, changedKept: 1, alreadyThere: 2, failed: 0 });
    expect(await (await b.copy.get("private/d/01"))!.text()).toBe("private 1");
  });

  it("never overwrites a copy written in the meantime, by another run or anyone else", async () => {
    await seed(2);
    const s = await runOnce(b, {
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "copy" && method === "put" && key === "private/d/01") await b.copy.put("private/d/01", "written first");
        },
      },
    });
    expect(s).toMatchObject({ copied: 1, alreadyThere: 1, failed: 0 });
    expect(await (await b.copy.get("private/d/01"))!.text()).toBe("written first");
  });

  it("leaves keys the app could never have written alone, and counts them", async () => {
    await putFile(b.livePrivate, "Upper/Case", "x");
    await putFile(b.livePrivate, "d/ok", "y");
    await b.copy.put("private/../escape", "z");
    const s = await runOnce(b);
    expect(s.copied).toBe(1);
    expect(s.ignored).toBe(2);
    expect(await keysOf(b.copy, "private/")).toEqual(["private/../escape", "private/d/ok"]);
  });

  it("a write the copy bucket refuses is a counted failure, the rest is copied, and the next run copies it", async () => {
    await seed(5);
    const s = await runOnce(b, {
      hooks: {
        before: (bucket, method, key) => {
          if (bucket === "copy" && method === "put" && key === "private/d/02") throw new Error("This object is locked");
        },
      },
    });
    expect(s).toMatchObject({ finished: true, copied: 4, failed: 1 });
    expect(s.failures).toEqual([{ step: "copy", side: "private", key: "d/02", error: "This object is locked" }]);
    expect(await keysOf(b.copy, "private/")).not.toContain("private/d/02");
    const next = await runOnce(b);
    expect(next).toMatchObject({ copied: 1, alreadyThere: 4, failed: 0 });
  });

  it("a live object that is gone between the listing and the read is counted, not copied, not failed", async () => {
    await seed(2);
    const s = await runOnce(b, {
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "livePrivate" && method === "get" && key === "d/00") await b.livePrivate.delete("d/00");
        },
      },
    });
    expect(s).toMatchObject({ copied: 1, vanished: 1, failed: 0 });
  });

  it("a listing that fails stops that side for the run, decides nothing from it, and the next run carries on", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/05");
    const s = await runOnce(b, {
      hooks: {
        before: (bucket, method) => {
          if (bucket === "livePrivate" && method === "list") throw new Error("internal error");
        },
      },
    });
    expect(s).toMatchObject({ finished: false, newlyMissing: 0, expired: 0, failed: 1 });
    expect(s.failures[0]).toEqual({ step: "list", side: "private", error: "internal error" });
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    const next = await runOnce(b);
    expect(next).toMatchObject({ finished: true, newlyMissing: 1 });
  });
});

describe("missing", () => {
  it("marks a copy whose live object is gone, once, with an empty marker, and drops the marker when it comes back", async () => {
    await seed(10, 5);
    await runToEnd(b);
    await b.livePrivate.delete("d/03");
    await b.livePublic.delete("p/01");
    const s = await runOnce(b);
    expect(s).toMatchObject({ newlyMissing: 2, expired: 0, suspicious: [] });
    expect(await keysOf(b.copy, "missing/")).toEqual(["missing/private/d/03", "missing/public/p/01"]);
    const marker = (await b.copy.get("missing/private/d/03"))!;
    expect(marker.size).toBe(0);
    const first = marker.uploaded.getTime();
    // A later run keeps the marker as it was: the moment first seen does not move.
    const again = await runOnce(b);
    expect(again.newlyMissing).toBe(0);
    expect((await b.copy.head("missing/private/d/03"))!.uploaded.getTime()).toBe(first);
    // The copy itself stays.
    expect(await (await b.copy.get("private/d/03"))!.text()).toBe("private 3");
    await putFile(b.livePrivate, "d/03", "private 3");
    const back = await runOnce(b);
    expect(back).toMatchObject({ reappeared: 1, newlyMissing: 0 });
    expect(await keysOf(b.copy, "missing/")).toEqual(["missing/public/p/01"]);
  });

  it("never moves a marker made in the meantime", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/03");
    let first = 0;
    const s = await runOnce(b, {
      hooks: {
        before: async (bucket, method, key) => {
          if (bucket === "copy" && method === "put" && key === "missing/private/d/03") first = (await b.copy.put(key, new Uint8Array(0)))!.uploaded.getTime();
        },
      },
    });
    expect(s.newlyMissing).toBe(0);
    expect((await b.copy.head("missing/private/d/03"))!.uploaded.getTime()).toBe(first);
  });

  it("a key back with other bytes drops its marker and keeps the first copy", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/04");
    await runToEnd(b);
    await putFile(b.livePrivate, "d/04", "new bytes");
    const s = await runOnce(b);
    expect(s).toMatchObject({ reappeared: 1, changedKept: 1 });
    expect(await (await b.copy.get("private/d/04"))!.text()).toBe("private 4");
  });

  it("an empty live bucket while the copy holds that side marks nothing, expires nothing, and says so", async () => {
    await seed(10, 5);
    await runToEnd(b);
    // One real deletion first, so there is an old marker.
    await b.livePrivate.delete("d/00");
    await runToEnd(b);
    for (const k of await appKeysOf(b.livePrivate)) await b.livePrivate.delete(k);
    const later = Date.now() + 40 * DAY;
    const s = await runOnce(b, { now: () => later });
    expect(s.suspicious).toEqual([{ side: "private", why: "empty-live-listing" }]);
    expect(s).toMatchObject({ newlyMissing: 0, expired: 0, finished: true });
    expect(await keysOf(b.copy, "missing/")).toEqual(["missing/private/d/00"]);
    expect((await keysOf(b.copy, "private/")).length).toBe(10);
    // The other side is walked as usual.
    expect(s.alreadyThere).toBe(5);
  });

  it("the same guard holds when the run resumes part-way through a side", async () => {
    await seed(30);
    await runToEnd(b);
    // 30 new objects: the next run stops part-way through the private side.
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `e/${String(i).padStart(2, "0")}`, `e ${i}`);
    const partial = await runOnce(b);
    expect(partial.finished).toBe(false);
    for (const k of await appKeysOf(b.livePrivate)) await b.livePrivate.delete(k);
    const s = await runOnce(b, { now: () => Date.now() + 40 * DAY });
    expect(s.suspicious).toEqual([{ side: "private", why: "empty-live-listing" }]);
    expect(s).toMatchObject({ newlyMissing: 0, expired: 0 });
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
  });

  it("an empty live bucket with an empty copy side is a new install, not suspicious", async () => {
    await seed(0, 3);
    const s = await runOnce(b);
    expect(s.suspicious).toEqual([]);
    expect(s.copied).toBe(3);
  });
});

describe("expiry", () => {
  it("deletes a copy and its marker only once the marker is as old as the retention", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/07");
    await runToEnd(b);
    const marked = (await b.copy.head("missing/private/d/07"))!.uploaded.getTime();
    const early = await runOnce(b, { now: () => marked + 30 * DAY - 60_000 });
    expect(early.expired).toBe(0);
    expect(await keysOf(b.copy, "private/")).toContain("private/d/07");
    const due = await runOnce(b, { now: () => marked + 30 * DAY });
    expect(due.expired).toBe(1);
    expect(await keysOf(b.copy, "private/")).not.toContain("private/d/07");
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    expect((await keysOf(b.copy, "private/")).length).toBe(9);
  });

  it("follows the retention setting", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/07");
    await runToEnd(b);
    const marked = (await b.copy.head("missing/private/d/07"))!.uploaded.getTime();
    expect((await runOnce(b, { now: () => marked + 2 * DAY - 1, settings: { retentionDays: 2 } })).expired).toBe(0);
    expect((await runOnce(b, { now: () => marked + 2 * DAY, settings: { retentionDays: 2 } })).expired).toBe(1);
  });

  it("never deletes a copy that has no marker, however late the clock", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/02");
    const s = await runOnce(b, { now: () => Date.now() + 365 * DAY });
    expect(s).toMatchObject({ expired: 0, newlyMissing: 1 });
    expect(await keysOf(b.copy, "private/")).toContain("private/d/02");
  });

  it("never deletes a copy whose live object is back, even with an old marker", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/02");
    await runToEnd(b);
    await putFile(b.livePrivate, "d/02", "private 2");
    const s = await runOnce(b, { now: () => Date.now() + 60 * DAY });
    expect(s).toMatchObject({ expired: 0, reappeared: 1 });
    expect(await keysOf(b.copy, "private/")).toContain("private/d/02");
  });

  it("a delete the copy bucket refuses keeps the marker, is counted, and is tried again", async () => {
    await seed(10);
    await runToEnd(b);
    await b.livePrivate.delete("d/07");
    await runToEnd(b);
    const later = Date.now() + 31 * DAY;
    const s = await runOnce(b, {
      now: () => later,
      hooks: {
        before: (bucket, method, key) => {
          if (bucket === "copy" && method === "delete" && key === "private/d/07") throw new Error("Object is locked");
        },
      },
    });
    expect(s).toMatchObject({ expired: 0, failed: 1 });
    expect(s.failures[0]).toMatchObject({ step: "expire", side: "private", key: "d/07" });
    expect(await keysOf(b.copy, "missing/")).toEqual(["missing/private/d/07"]);
    const next = await runOnce(b, { now: () => later });
    expect(next).toMatchObject({ expired: 1, failed: 0 });
  });

  it("removes a marker whose copy is already gone", async () => {
    await seed(3);
    await runToEnd(b);
    await b.copy.put("missing/private/d/zz", new Uint8Array(0));
    const s = await runOnce(b);
    expect(s.orphanMarkers).toBe(1);
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
  });
});

describe("the gaps a review found", () => {
  it("a listing that fails on its second page decides nothing past the failure", async () => {
    const keys = Array.from({ length: 1100 }, (_, i) => `d/${String(i).padStart(4, "0")}`);
    for (let i = 0; i < keys.length; i += 100) {
      await Promise.all(
        keys.slice(i, i + 100).map(async (k) => {
          const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
          await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
        }),
      );
    }
    // Beyond the first page: old markers whose live objects are gone, and more gone without a marker.
    for (let i = 1050; i < 1060; i++) {
      await b.livePrivate.delete(keys[i]);
      await b.copy.put(`missing/private/${keys[i]}`, new Uint8Array(0));
    }
    for (let i = 1060; i < 1065; i++) await b.livePrivate.delete(keys[i]);
    const later = Date.now() + 40 * DAY;
    const s = await runOnce(b, {
      now: () => later,
      hooks: {
        before: (bucket, method, _key, options) => {
          if (bucket === "livePrivate" && method === "list" && options?.cursor !== undefined) throw new Error("internal error");
        },
      },
    });
    expect(s).toMatchObject({ finished: false, expired: 0, newlyMissing: 0 });
    expect(s.failures).toContainEqual({ step: "list", side: "private", error: "internal error" });
    expect((await keysOf(b.copy, "private/")).length).toBe(1100);
    expect((await keysOf(b.copy, "missing/")).length).toBe(10);
    expect((await stateOf(b)).after <= keys[999]).toBe(true);
  });

  it("a normal pass over several runs reports nothing held back and nothing suspicious", async () => {
    await seed(30, 20);
    const runs = await runToEnd(b);
    expect(runs.length).toBeGreaterThan(2);
    for (const s of runs) expect(s).toMatchObject({ heldBack: 0, suspicious: [], failed: 0 });
    await b.livePrivate.delete("d/05");
    for (const s of await runToEnd(b)) expect(s).toMatchObject({ heldBack: 0, suspicious: [], failed: 0 });
  });

  it("a resumed run lists the copy and the markers from the position, with their prefixes", async () => {
    await seed(30);
    const first = await runOnce(b);
    expect(first.finished).toBe(false);
    const after = (await stateOf(b)).after as string;
    expect(after).not.toBe("");
    const lists: R2ListOptions[] = [];
    await runOnce(b, { hooks: { before: (_b, method, _k, options) => void (method === "list" && options && lists.push(options)) } });
    expect(lists).toContainEqual(expect.objectContaining({ prefix: "private/", startAfter: `private/${after}` }));
    expect(lists).toContainEqual(expect.objectContaining({ prefix: "missing/private/", startAfter: `missing/private/${after}` }));
    expect(lists).toContainEqual(expect.objectContaining({ startAfter: after }));
  });

  it("keeps a call back for every marker it is going to make, so a full run still makes them all", async () => {
    await seed(40);
    await runToEnd(b);
    for (let i = 0; i < 8; i++) await b.livePrivate.delete(`d/${String(i * 5).padStart(2, "0")}`);
    // A run that runs out of calls with markers still to make.
    await putFile(b.livePublic, "p/zz", "fill");
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}x`, `x ${i}`);
    const runs = await runToEnd(b);
    expect(total(runs, "failed")).toBe(0);
    expect(total(runs, "newlyMissing")).toBe(8);
    expect((await keysOf(b.copy, "missing/")).length).toBe(8);
  });

  it("stays within a raised budget too", async () => {
    await seed(60, 30);
    const w = wrapped(b);
    const r = await runSafetyCopy(w.buckets, { ...DEFAULTS, callBudget: 200 }, Date.now);
    expect(w.calls()).toBeLessThanOrEqual(200);
    expect(r.outcome === "ran" && r.summary.copied).toBeGreaterThan(60);
  });

  it("a run killed part-way leaves a position the next run carries on from once the lease has expired", async () => {
    await seed(30);
    let n = 0;
    const never = new Promise<void>(() => {});
    // The platform stops the run: from its 25th call on, nothing answers any more.
    const w = wrapped(b, {
      before: async () => {
        if (++n >= 25) await never;
      },
    });
    void runSafetyCopy(w.buckets, DEFAULTS, Date.now, "killed");
    while (n < 25) await new Promise((r) => setTimeout(r, 5));
    const st = await stateOf(b);
    expect(st.holder).toBe("killed");
    expect(st.after).not.toBe("");
    const lists: R2ListOptions[] = [];
    const s = await runOnce(b, { now: () => Date.now() + LEASE_MS + 1, hooks: { before: (_b, m, _k, o) => void (m === "list" && o && lists.push(o)) } });
    expect(lists).toContainEqual(expect.objectContaining({ startAfter: st.after }));
    const rest = s.finished ? [] : await runToEnd(b);
    expect((await keysOf(b.copy, "private/")).length).toBe(30);
    expect(total([s, ...rest], "failed")).toBe(0);
  });
});

describe("the summary", () => {
  it("is kept in state/last-run.json and names no key unless it is a failure", async () => {
    await seed(4, 2);
    const s = await runOnce(b);
    const kept = JSON.parse(await (await b.copy.get("state/last-run.json"))!.text());
    expect(kept).toEqual(s);
    expect(JSON.stringify(kept)).not.toMatch(/d\/0|p\/0/);
    expect(Object.keys(kept).sort()).toEqual(
      ["alreadyThere", "at", "calls", "changedKept", "copied", "event", "expired", "expiryDeferred", "failed", "failures", "finished", "heldBack", "ignored", "newlyMissing", "notInCopy", "orphanMarkers", "reappeared", "released", "restoreFailed", "restored", "skipped", "suspicious", "vanished", "accounted", "receiptsRead", "receiptsRefused", "receiptsFailed", "waitingForReceipts", "receiptsDropped", "accountedExpiryDeferred"].sort(),
    );
  });

  it("names at most five failures", async () => {
    await seed(8);
    const s = await runOnce(b, {
      hooks: {
        before: (bucket, method, key) => {
          if (bucket === "copy" && method === "put" && key.startsWith("private/")) throw new Error("refused");
        },
      },
    });
    expect(s.failed).toBe(8);
    expect(s.failures.length).toBe(5);
  });
});
