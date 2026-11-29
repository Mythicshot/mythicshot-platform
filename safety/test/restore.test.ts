// Restore requests: the only time the Worker writes to a live bucket.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Buckets } from "../run.ts";
import { useSelfTest, appKeysOf, contents, fresh, keysOf, putFile, runOnce, runToEnd, stateOf } from "./harness.ts";

// Every case here runs with the self-test off and on (on is the default in production): the
// customers' files must come out the same either way. The harness then leaves the test's
// own objects out of the listings these cases compare.
describe.each([false, true])("with the self-test %s", (selfTest) => {
  beforeEach(() => useSelfTest(selfTest));
  afterAll(() => useSelfTest(false));

  let b: Buckets;
  beforeEach(async () => {
    b = await fresh();
  });

  async function request(name: string): Promise<void> {
    await b.copy.put(name, new Uint8Array(0));
  }

  async function result(name: string): Promise<Record<string, unknown>> {
    const o = await b.copy.get(name);
    if (o === null) throw new Error(`no result ${name}`);
    return JSON.parse(await o.text()) as Record<string, unknown>;
  }

  describe("restore", () => {
    it("writes an absent key back to its live bucket with its metadata, and records the result", async () => {
      await putFile(b.livePublic, "p/t1/pic", "picture", "image/webp", "public, max-age=31536000, immutable");
      for (let i = 0; i < 9; i++) await putFile(b.livePublic, `p/t1/other${i}`, `o${i}`);
      await runToEnd(b);
      const original = (await b.livePublic.head("p/t1/pic"))!;
      await b.livePublic.delete("p/t1/pic");
      await runToEnd(b);
      expect(await keysOf(b.copy, "missing/")).toEqual(["missing/public/p/t1/pic"]);
      await request("restore/public/p/t1/pic");
      const s = await runOnce(b);
      expect(s).toMatchObject({ restored: 1, skipped: 0, notInCopy: 0, failed: 0 });
      const back = (await b.livePublic.get("p/t1/pic"))!;
      expect(await back.text()).toBe("picture");
      expect(back.httpMetadata).toEqual(original.httpMetadata);
      expect(await keysOf(b.copy, "restore/")).toEqual([]);
      expect(await keysOf(b.copy, "missing/")).toEqual([]);
      const r = await result("restored/public/p/t1/pic");
      expect(r).toEqual({ status: "restored", at: expect.any(String), size: 7, etag: back.etag });
      // The private bucket was not touched.
      expect(await appKeysOf(b.livePrivate)).toEqual([]);
      // The next pass finds the copy and the live object the same.
      const next = await runToEnd(b);
      expect(next.at(-1)!.changedKept).toBe(0);
    });

    it("never overwrites a key the live bucket holds: the result says skipped", async () => {
      await putFile(b.livePrivate, "d/x", "first");
      await runToEnd(b);
      await putFile(b.livePrivate, "d/x", "the app's newer bytes");
      await request("restore/private/d/x");
      const s = await runOnce(b);
      expect(s).toMatchObject({ restored: 0, skipped: 1 });
      expect(await (await b.livePrivate.get("d/x"))!.text()).toBe("the app's newer bytes");
      expect(await result("restored/private/d/x")).toEqual({ status: "skipped", at: expect.any(String), reason: "the live bucket already holds this key" });
      expect(await keysOf(b.copy, "restore/")).toEqual([]);
    });

    it("a key the copy does not hold gets a result saying so, and nothing is written to a live bucket", async () => {
      await request("restore/private/d/never");
      const s = await runOnce(b);
      expect(s).toMatchObject({ notInCopy: 1, restored: 0 });
      expect(await result("restored/private/d/never")).toEqual({ status: "not-in-copy", at: expect.any(String) });
      expect(await appKeysOf(b.livePrivate)).toEqual([]);
      expect(await appKeysOf(b.livePublic)).toEqual([]);
    });

    it("the private copy only ever goes to the private bucket, and the public copy to the public one", async () => {
      await putFile(b.livePrivate, "p/shared/key", "private bytes");
      await runToEnd(b);
      await b.livePrivate.delete("p/shared/key");
      // Asked on the wrong side: the public copy does not hold it, so nothing is written.
      await request("restore/public/p/shared/key");
      const wrong = await runOnce(b);
      expect(wrong).toMatchObject({ notInCopy: 1, restored: 0 });
      expect(await appKeysOf(b.livePublic)).toEqual([]);
      expect(await appKeysOf(b.livePrivate)).toEqual([]);
      // Asked on its own side: back into the private bucket only.
      await request("restore/private/p/shared/key");
      const right = await runOnce(b);
      expect(right.restored).toBe(1);
      expect(await (await b.livePrivate.get("p/shared/key"))!.text()).toBe("private bytes");
      expect(await appKeysOf(b.livePublic)).toEqual([]);
    });

    it("with the same key on both sides, each restore takes its own side's bytes", async () => {
      await putFile(b.livePrivate, "p/k", "private bytes");
      await putFile(b.livePublic, "p/k", "public bytes");
      await runToEnd(b);
      await b.livePrivate.delete("p/k");
      await b.livePublic.delete("p/k");
      await request("restore/private/p/k");
      await request("restore/public/p/k");
      const s = await runOnce(b);
      expect(s.restored).toBe(2);
      expect(await (await b.livePrivate.get("p/k"))!.text()).toBe("private bytes");
      expect(await (await b.livePublic.get("p/k"))!.text()).toBe("public bytes");
    });

    it("a request with a crafted name touches nothing outside the app's own keys", async () => {
      await putFile(b.livePrivate, "d/real", "real");
      await putFile(b.livePublic, "p/real", "real");
      await runToEnd(b);
      await b.copy.put("private/../state/run.json", "planted");
      const hostile = [
        "restore/private/../public/p/real",
        "restore/public/../private/d/real",
        "restore/private/D/Upper",
        "restore/private/",
        "restore/private",
        "restore/other/p/real",
        "restore/state/run.json",
        "restore/private//d/real",
        "restore/private/d/real/",
        "restore/private/.hidden",
        "restore/private/" + "a".repeat(600),
        "restore/private/r2-check/safety-private.txt",
        "restore/public/r2-check/role.txt",
      ];
      for (const name of hostile) await request(name);
      const live = { priv: await contents(b.livePrivate), pub: await contents(b.livePublic) };
      const state = await contents(b.copy, "state/run.json");
      const s = await runOnce(b);
      expect(s).toMatchObject({ restored: 0, skipped: 0, notInCopy: 0, failed: hostile.length });
      expect(s.failures.every((f) => f.step === "restore" && f.error === "not a restore request for an app key")).toBe(true);
      expect({ priv: await contents(b.livePrivate), pub: await contents(b.livePublic) }).toEqual(live);
      expect(await keysOf(b.copy, "restore/")).toEqual([]);
      expect(await keysOf(b.copy, "restored/")).toEqual([]);
      // The state was rewritten by the run itself, from its own lease, not from the planted copy.
      expect(Object.keys(await contents(b.copy, "state/run.json"))).toEqual(Object.keys(state));
      expect(JSON.parse(await (await b.copy.get("state/run.json"))!.text())).toMatchObject({ v: 4, holder: null });
    });

    it("a failed write to the live bucket leaves the request in place for the next run", async () => {
      await putFile(b.livePrivate, "d/x", "bytes");
      await runToEnd(b);
      await b.livePrivate.delete("d/x");
      await request("restore/private/d/x");
      const s = await runOnce(b, {
        hooks: {
          // Every write to the private bucket but those under r2-check/: the status file every run
          // now writes, and the self-test's file.
          before: (bucket, method, key) => {
            if (bucket === "livePrivate" && method === "put" && !key.startsWith("r2-check/")) throw new Error("internal error");
          },
        },
      });
      expect(s).toMatchObject({ restored: 0, failed: 1 });
      expect(await keysOf(b.copy, "restore/")).toEqual(["restore/private/d/x"]);
      expect((await runOnce(b)).restored).toBe(1);
    });

    it("a request that keeps failing is given up after three tries, with a result saying so, and does not hold up the others", async () => {
      await putFile(b.livePrivate, "d/bad", "bytes");
      await putFile(b.livePrivate, "d/good", "bytes");
      await runToEnd(b);
      await b.livePrivate.delete("d/bad");
      await b.livePrivate.delete("d/good");
      await request("restore/private/d/bad");
      const failing = {
        hooks: {
          before: (bucket: string, method: string, key: string) => {
            if (bucket === "livePrivate" && method === "put" && key === "d/bad") throw new Error("internal error");
          },
        },
      };
      expect(await runOnce(b, failing)).toMatchObject({ restored: 0, failed: 1, restoreFailed: 0 });
      expect(await runOnce(b, failing)).toMatchObject({ restored: 0, failed: 1, restoreFailed: 0 });
      expect(await keysOf(b.copy, "restore/")).toEqual(["restore/private/d/bad"]);
      const third = await runOnce(b, failing);
      expect(third).toMatchObject({ restoreFailed: 1, failed: 1 });
      expect(await keysOf(b.copy, "restore/")).toEqual([]);
      expect(await result("restored/private/d/bad")).toEqual({ status: "failed", at: expect.any(String), tries: 3, error: "internal error" });
      expect((await stateOf(b)).restoreTries).toEqual({});
      await request("restore/private/d/good");
      expect((await runOnce(b, failing)).restored).toBe(1);
    });

    it("a restore whose clean-up fails keeps its result: the next run never turns it into skipped", async () => {
      await putFile(b.livePrivate, "d/x", "bytes");
      await runToEnd(b);
      await b.livePrivate.delete("d/x");
      await request("restore/private/d/x");
      const s = await runOnce(b, {
        hooks: {
          before: (bucket, method, key) => {
            if (bucket === "copy" && method === "delete" && key.startsWith("restore/private/d/x")) throw new Error("internal error");
          },
        },
      });
      expect(s).toMatchObject({ restored: 1, failed: 1 });
      expect((await result("restored/private/d/x")).status).toBe("restored");
      expect(await keysOf(b.copy, "restore/")).toEqual(["restore/private/d/x"]);
      const next = await runOnce(b);
      expect(next.skipped).toBe(0);
      expect((await result("restored/private/d/x")).status).toBe("restored");
      expect(await keysOf(b.copy, "restore/")).toEqual([]);
    });

    it("a write by the app between the look and the restore is never overwritten: the result says skipped", async () => {
      await putFile(b.livePrivate, "d/x", "old bytes");
      await runToEnd(b);
      await b.livePrivate.delete("d/x");
      await request("restore/private/d/x");
      const s = await runOnce(b, {
        hooks: {
          before: async (bucket, method, key) => {
            if (bucket === "livePrivate" && method === "put" && key === "d/x") await putFile(b.livePrivate, "d/x", "the app's new bytes");
          },
        },
      });
      expect(s).toMatchObject({ restored: 0, skipped: 1, failed: 0 });
      expect(await (await b.livePrivate.get("d/x"))!.text()).toBe("the app's new bytes");
      expect((await result("restored/private/d/x")).status).toBe("skipped");
    });

    it("many requests are answered a few per run, within the budget, while copying goes on", async () => {
      for (let i = 0; i < 10; i++) await putFile(b.livePrivate, `d/${i}`, `bytes ${i}`);
      await runToEnd(b);
      for (let i = 0; i < 10; i++) await b.livePrivate.delete(`d/${i}`);
      for (let i = 0; i < 10; i++) await request(`restore/private/d/${i}`);
      await putFile(b.livePublic, "p/new", "new");
      const first = await runOnce(b);
      expect(first.restored).toBeGreaterThan(0);
      expect(first.restored).toBeLessThan(10);
      let restored = first.restored;
      let copied = first.copied;
      for (let i = 0; i < 10 && (restored < 10 || copied < 1); i++) {
        const s = await runOnce(b);
        restored += s.restored;
        copied += s.copied;
      }
      expect(restored).toBe(10);
      expect(copied).toBe(1);
      expect((await appKeysOf(b.livePrivate)).length).toBe(10);
    });
  });
});
