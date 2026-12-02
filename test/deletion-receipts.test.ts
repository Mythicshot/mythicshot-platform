// Deletion receipts, the app's side (src/deletion-receipts.ts): every delete through a receipted store
// is recorded, in hashes only, before the delete (Node) or at the end of the invocation (Worker);
// nothing under r2-check/, nothing without the copy program, and a receipt that fails never stops a
// delete. Both runtimes.
import { describe, expect, it, vi } from "vitest";
import { metered } from "../src/budget.ts";
import { ALWAYS_PRESENT, BufferedLog, ImmediateLog, MarkerPresence, RECEIPT_FAILED, RECEIPT_PREFIX, ReceiptedObjects, ReceiptedStore, SAFETY_MARKER_KEY, keyHash, withReceipts, type SafetyPresence } from "../src/deletion-receipts.ts";
import type { Deps, DirectObjects, FileStore, StoredFile } from "../src/ports.ts";
import type { DirectKey } from "../src/object-keys.ts";

/** A store in memory that logs every call. */
function memory(log: string[], name: string) {
  const files = new Map<string, Uint8Array>();
  const store: FileStore & { files: Map<string, Uint8Array>; failPut?: boolean } = {
    files,
    async put(key, body) {
      log.push(`${name}.put ${key.startsWith(RECEIPT_PREFIX) ? "receipt" : key}`);
      if (store.failPut === true && key.startsWith(RECEIPT_PREFIX)) throw new Error("storage refused");
      files.set(key, body);
    },
    async get(key): Promise<StoredFile | null> {
      log.push(`${name}.get ${key}`);
      const b = files.get(key);
      if (b === undefined) return null;
      return { body: new Response(b).body!, size: b.byteLength, contentType: "text/plain", cacheControl: null };
    },
    async delete(keys) {
      log.push(`${name}.delete ${keys.join(",")}`);
      for (const k of keys) files.delete(k);
    },
  };
  return store;
}

function receiptsIn(store: { files: Map<string, Uint8Array> }): { key: string; body: { v: number; at: string; private: string[]; public: string[] } }[] {
  return [...store.files.entries()].filter(([k]) => k.startsWith(RECEIPT_PREFIX)).map(([key, b]) => ({ key, body: JSON.parse(new TextDecoder().decode(b)) }));
}

describe("deletion receipts, the app's side", () => {
  it("on the Node target a receipt is written before each delete: hashes only, nothing under r2-check/", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const pub = memory(log, "public");
    const s = withReceipts(priv, pub, new ImmediateLog(priv, ALWAYS_PRESENT, () => Date.parse("2026-12-01T10:00:00Z")));
    await pub.put("p/t/a.png", new Uint8Array([1]), { contentType: "image/png" });
    log.length = 0;
    await s.pub.delete(["p/t/a.png", "r2-check/probe-x.txt"]);
    expect(log).toEqual(["private.put receipt", "public.delete p/t/a.png,r2-check/probe-x.txt"]);
    const [r] = receiptsIn(priv);
    expect(r.key).toMatch(/^r2-check\/deleted\/2026-12-01\/1796119200000-[0-9a-f]{16}\.json$/);
    expect(r.body).toEqual({ v: 1, at: "2026-12-01T10:00:00.000Z", private: [], public: [await keyHash("p/t/a.png")] });
    // No key, nothing of a workspace: only the hash.
    expect(JSON.stringify(r.body)).not.toContain("p/t/a.png");
    // Only keys under r2-check/: no receipt at all.
    log.length = 0;
    await s.drafts.delete(["r2-check/role.txt"]);
    expect(log).toEqual(["private.delete r2-check/role.txt"]);
  });

  it("on the Worker the hashes are gathered and written in one receipt when the invocation ends", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const pub = memory(log, "public");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    const s = withReceipts(priv, pub, rec);
    await s.drafts.delete(["u/a/step-001.png"]);
    await s.pub.delete(["p/t/a.png", "p/t/b.png"]);
    expect(log).toEqual(["private.delete u/a/step-001.png", "public.delete p/t/a.png,p/t/b.png"]);
    expect(rec.waiting).toBe(3);
    await rec.flush();
    const all = receiptsIn(priv);
    expect(all).toHaveLength(1);
    expect(all[0].body.private).toEqual([await keyHash("u/a/step-001.png")]);
    expect(all[0].body.public).toEqual([await keyHash("p/t/a.png"), await keyHash("p/t/b.png")]);
    await rec.flush();
    expect(receiptsIn(priv)).toHaveLength(1);
  });

  it("more than 1,000 keys are written as several receipts", async () => {
    const priv = memory([], "private");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    await rec.record("private", Array.from({ length: 2500 }, (_, i) => `u/a/step-${i}.png`));
    await rec.flush();
    expect(receiptsIn(priv).map((r) => r.body.private.length)).toEqual([1000, 1000, 500]);
  });

  it("without the copy program's install marker nothing is written, and the marker is looked at once an hour at most", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const pub = memory(log, "public");
    let t = 0;
    const presence = new MarkerPresence();
    const s = withReceipts(priv, pub, new ImmediateLog(priv, presence, () => t));
    await s.pub.delete(["p/a"]);
    await s.pub.delete(["p/b"]);
    expect(log).toEqual([`private.get ${SAFETY_MARKER_KEY}`, "public.delete p/a", "public.delete p/b"]);
    // Set up later: seen once the look's ten minutes are over.
    await priv.put(SAFETY_MARKER_KEY, new TextEncoder().encode("demo-platform safety private x\n"), { contentType: "text/plain" });
    t += 11 * 60_000;
    log.length = 0;
    await s.pub.delete(["p/c"]);
    await s.pub.delete(["p/d"]);
    expect(log).toEqual([`private.get ${SAFETY_MARKER_KEY}`, "private.put receipt", "public.delete p/c", "private.put receipt", "public.delete p/d"]);
  });

  it("a receipt that cannot be written never stops the delete: one fixed line, no key", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    priv.failPut = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const s = withReceipts(priv, memory(log, "public"), new ImmediateLog(priv, ALWAYS_PRESENT));
      await priv.put("u/a/x.png", new Uint8Array([1]), { contentType: "image/png" });
      await s.drafts.delete(["u/a/x.png"]);
      expect(priv.files.has("u/a/x.png")).toBe(false);
      expect(err.mock.calls.map((c) => c[0])).toEqual([RECEIPT_FAILED]);
      // And a presence look that fails writes the receipt (a receipt too many harms nothing).
      const broken: SafetyPresence = new MarkerPresence();
      const failing = memory([], "private");
      failing.get = async () => {
        throw new Error("down");
      };
      expect(await broken.installed(failing, 0)).toBe(true);
    } finally {
      err.mockRestore();
    }
  });

  it("the removal of a direct object is recorded too, on the private side", async () => {
    const priv = memory([], "private");
    const removed: string[] = [];
    const inner: DirectObjects = { inspect: async () => null, remove: async (k) => void removed.push(k) };
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    const objects = new ReceiptedObjects(inner, rec);
    await objects.remove("m/med_x/part-001.y" as DirectKey);
    await rec.flush();
    expect(removed).toEqual(["m/med_x/part-001.y"]);
    expect(receiptsIn(priv)[0].body.private).toEqual([await keyHash("m/med_x/part-001.y")]);
    expect("presignPut" in objects).toBe(false);
  });

  it("the Worker's entry wraps both stores and the direct objects, and its flush writes what an invocation deleted", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { depsFromEnv(env: Record<string, unknown>, hosts: null): Deps; flushReceipts(): Promise<void> };
    const written = new Map<string, string>();
    const bucket = (name: string) => ({
      get: async (k: string) => (k === SAFETY_MARKER_KEY && name === "DRAFTS" ? { body: new Response("x").body, size: 1, httpMetadata: {} } : null),
      put: async (k: string, v: Uint8Array) => void written.set(`${name}:${k}`, new TextDecoder().decode(v)),
      delete: async () => {},
      head: async () => null,
    });
    const deps = entry.depsFromEnv({ DB: {}, DRAFTS: bucket("DRAFTS"), PUB: bucket("PUB"), PUBLIC_IMAGE_BASE: "" }, null);
    expect(deps.drafts).toBeInstanceOf(ReceiptedStore);
    expect(deps.pub).toBeInstanceOf(ReceiptedStore);
    expect(deps.directObjects).toBeInstanceOf(ReceiptedObjects);
    await deps.pub.delete(["p/t/a.png"]);
    expect([...written.keys()]).toEqual([]);
    await entry.flushReceipts();
    const keys = [...written.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^DRAFTS:r2-check\/deleted\//);
    expect(JSON.parse(written.get(keys[0])!).public).toEqual([await keyHash("p/t/a.png")]);
  });

  it("is outside the routes' call budget: the metered deps count the delete, not its receipt", async () => {
    const priv = memory([], "private");
    const pub = memory([], "public");
    const s = withReceipts(priv, pub, new ImmediateLog(priv, ALWAYS_PRESENT));
    const m = metered({ drafts: s.drafts, pub: s.pub } as unknown as Deps);
    await m.deps.pub.delete(["p/a"]);
    expect(m.calls()).toBe(1);
    expect(receiptsIn(priv)).toHaveLength(1);
  });
});
