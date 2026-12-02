// Deletion receipts, the app's side (src/deletion-receipts.ts): a delete is noted only once it
// succeeded, the keys of an invocation are hashed and written together after the answer, in at most
// RECEIPTS_PER_FLUSH receipts that carry their prefixes in custom metadata when they fit; nothing under
// r2-check/, nothing without the copy program, and a receipt that fails never touches a delete. Both runtimes.
import { describe, expect, it, vi } from "vitest";
import { metered } from "../src/budget.ts";
import {
  ALWAYS_PRESENT,
  BufferedLog,
  DebouncedLog,
  MarkerPresence,
  METADATA_KEYS_AT_MOST,
  NODE_GATHER_MS,
  RECEIPT_FAILED,
  RECEIPT_KEYS_AT_MOST,
  RECEIPT_PREFIX,
  RECEIPTS_PER_FLUSH,
  SMALL_FLUSH_KEYS,
  ReceiptedObjects,
  ReceiptedStore,
  SAFETY_MARKER_KEY,
  flushNodeReceipts,
  keyPrefix,
  withReceipts,
  type SafetyPresence,
} from "../src/deletion-receipts.ts";
import type { Deps, DirectObjects, FileStore, StoredFile } from "../src/ports.ts";
import type { DirectKey } from "../src/object-keys.ts";

/** A store in memory that logs every call, and keeps the metadata a put gave. */
function memory(log: string[], name: string) {
  const files = new Map<string, Uint8Array>();
  const metadata = new Map<string, Record<string, string> | undefined>();
  const store: FileStore & { files: typeof files; metadata: typeof metadata; failPut?: boolean; failDelete?: boolean } = {
    files,
    metadata,
    async put(key, body, meta) {
      log.push(`${name}.put ${key.startsWith(RECEIPT_PREFIX) ? "receipt" : key}`);
      if (store.failPut === true && key.startsWith(RECEIPT_PREFIX)) throw new Error("storage refused");
      files.set(key, body);
      metadata.set(key, meta.metadata === undefined ? undefined : { ...meta.metadata });
    },
    async get(key): Promise<StoredFile | null> {
      log.push(`${name}.get ${key}`);
      const b = files.get(key);
      if (b === undefined) return null;
      return { body: new Response(b).body!, size: b.byteLength, contentType: "text/plain", cacheControl: null };
    },
    async delete(keys) {
      log.push(`${name}.delete ${keys.join(",")}`);
      if (store.failDelete === true) throw new Error("storage refused the delete");
      for (const k of keys) files.delete(k);
    },
  };
  return store;
}

type Body = { v: number; at: string; private: string[]; public: string[] };
function receiptsIn(store: { files: Map<string, Uint8Array>; metadata: Map<string, Record<string, string> | undefined> }): { key: string; body: Body; metadata: Record<string, string> | undefined }[] {
  return [...store.files.entries()].filter(([k]) => k.startsWith(RECEIPT_PREFIX)).map(([key, b]) => ({ key, body: JSON.parse(new TextDecoder().decode(b)) as Body, metadata: store.metadata.get(key) }));
}

describe("deletion receipts, the app's side", () => {
  it("a delete goes first and is noted after; the keys of an invocation are written in one receipt with their prefixes in its metadata; nothing under r2-check/", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const pub = memory(log, "public");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT, () => Date.parse("2026-12-01T10:00:00Z"));
    const s = withReceipts(priv, pub, rec);
    await s.drafts.delete(["u/a/step-001.png", "r2-check/probe-x.txt"]);
    await s.pub.delete(["p/t/a.png", "p/t/b.png"]);
    // Nothing written, nothing hashed in the request's path.
    expect(log).toEqual(["private.delete u/a/step-001.png,r2-check/probe-x.txt", "public.delete p/t/a.png,p/t/b.png"]);
    expect(rec.waiting).toBe(3);
    await rec.flush();
    const all = receiptsIn(priv);
    expect(all).toHaveLength(1);
    expect(all[0].key).toMatch(/^r2-check\/deleted\/2026-12-01\/1796119200000-[0-9a-f]{16}\.json$/);
    expect(all[0].body).toEqual({ v: 1, at: "2026-12-01T10:00:00.000Z", private: [await keyPrefix("u/a/step-001.png")], public: [await keyPrefix("p/t/a.png"), await keyPrefix("p/t/b.png")] });
    expect(all[0].metadata).toEqual({ p: await keyPrefix("u/a/step-001.png"), q: (await keyPrefix("p/t/a.png")) + (await keyPrefix("p/t/b.png")) });
    // A receipt of one side has no empty field for the other.
    const one = memory([], "private");
    const r1 = new BufferedLog(one, ALWAYS_PRESENT);
    r1.record("public", ["p/only"]);
    await r1.flush();
    expect(receiptsIn(one)[0].metadata).toEqual({ q: await keyPrefix("p/only") });
    // No key, nothing of a workspace: 16 hex characters of a hash each.
    expect(JSON.stringify(all[0])).not.toContain("p/t/a.png");
    await rec.flush();
    expect(receiptsIn(priv)).toHaveLength(1);
  });

  it("a modest flush is written in metadata-sized receipts, every one taken from a listing; a larger one in few large ones; no empty metadata field", async () => {
    const priv = memory([], "private");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    rec.record("private", Array.from({ length: SMALL_FLUSH_KEYS }, (_, i) => `u/s/step-${i}.png`));
    await rec.flush();
    const small = receiptsIn(priv);
    expect(small.map((r) => r.body.private.length)).toEqual([120, 120, 120, 120, 120]);
    for (const r of small) expect(r.metadata).toEqual({ p: r.body.private.join("") });
    const big = memory([], "private");
    const r2 = new BufferedLog(big, ALWAYS_PRESENT);
    r2.record("public", Array.from({ length: SMALL_FLUSH_KEYS + 1 }, (_, i) => `p/b${i}`));
    await r2.flush();
    expect(receiptsIn(big).map((r) => [r.body.public.length, r.metadata])).toEqual([[SMALL_FLUSH_KEYS + 1, undefined]]);
  });

  it("a busy moment on the Node target never merges into one huge receipt: gathered keys are written before a batch passes SMALL_FLUSH_KEYS, and a large delete in metadata-sized receipts; a stop waits for flushes on their way", async () => {
    const priv = memory([], "private");
    const rec = new DebouncedLog(priv, ALWAYS_PRESENT);
    rec.record("private", Array.from({ length: 50 }, (_, i) => `u/a/step-${i}.png`));
    rec.record("private", Array.from({ length: SMALL_FLUSH_KEYS - 10 }, (_, i) => `u/b/step-${i}.png`));
    rec.record("public", Array.from({ length: 2 * SMALL_FLUSH_KEYS + 300 }, (_, i) => `p/c/${i}`));
    await flushNodeReceipts();
    const all = receiptsIn(priv);
    expect(all.reduce((n, r) => n + r.body.private.length + r.body.public.length, 0)).toBe(50 + SMALL_FLUSH_KEYS - 10 + 2 * SMALL_FLUSH_KEYS + 300);
    for (const r of all) {
      expect(r.body.private.length + r.body.public.length).toBeLessThanOrEqual(120);
      expect(r.metadata).toBeDefined();
    }
    expect(rec.waiting).toBe(0);
  });

  it("a delete that fails notes nothing", async () => {
    const priv = memory([], "private");
    priv.failDelete = true;
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    const s = withReceipts(priv, memory([], "public"), rec);
    await expect(s.drafts.delete(["u/a/x.png"])).rejects.toThrow("storage refused the delete");
    expect(rec.waiting).toBe(0);
  });

  it("three scheduled pages of 1,000 keys are one write; past RECEIPTS_PER_FLUSH receipts the rest is dropped with one line", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    for (let page = 0; page < 3; page++) rec.record("private", Array.from({ length: 1000 }, (_, i) => `u/p${page}/step-${i}.png`));
    // 3,000 keys: past SMALL_FLUSH_KEYS, so one large receipt.
    log.length = 0;
    await rec.flush();
    expect(log).toEqual(["private.put receipt"]);
    expect(receiptsIn(priv)[0].body.private).toHaveLength(3000);
    // Too large for metadata: the copy program reads it.
    expect(receiptsIn(priv)[0].metadata).toBeUndefined();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const big = memory([], "private");
      const r2 = new BufferedLog(big, ALWAYS_PRESENT);
      r2.record("public", Array.from({ length: RECEIPT_KEYS_AT_MOST * RECEIPTS_PER_FLUSH + 5 }, (_, i) => `p/k${i}`));
      await r2.flush();
      expect(receiptsIn(big).map((r) => r.body.public.length)).toEqual([RECEIPT_KEYS_AT_MOST, RECEIPT_KEYS_AT_MOST, RECEIPT_KEYS_AT_MOST]);
      expect(err).toHaveBeenCalledTimes(1);
    } finally {
      err.mockRestore();
    }
    expect(METADATA_KEYS_AT_MOST * 16).toBeLessThanOrEqual(2000);
  });

  it("on the Node target a request's deletes are gathered and written together, and an admin command writes what is left", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    const s = withReceipts(priv, memory(log, "public"), new DebouncedLog(priv, ALWAYS_PRESENT));
    await s.pub.delete(["p/a"]);
    await s.pub.delete(["p/b"]);
    await s.drafts.delete(["u/c"]);
    expect(receiptsIn(priv)).toHaveLength(0);
    await new Promise((r) => setTimeout(r, NODE_GATHER_MS + 100));
    expect(receiptsIn(priv)).toHaveLength(1);
    expect(receiptsIn(priv)[0].body.public).toHaveLength(2);
    await s.pub.delete(["p/d"]);
    await flushNodeReceipts();
    expect(receiptsIn(priv)).toHaveLength(2);
  });

  it("without the copy program's install marker nothing is written, and the marker is looked at once an hour at most", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    let t = 0;
    const rec = new BufferedLog(priv, new MarkerPresence(), () => t);
    const s = withReceipts(priv, memory(log, "public"), rec);
    await s.pub.delete(["p/a"]);
    await rec.flush();
    await s.pub.delete(["p/b"]);
    await rec.flush();
    expect(log).toEqual(["public.delete p/a", `private.get ${SAFETY_MARKER_KEY}`, "public.delete p/b"]);
    await priv.put(SAFETY_MARKER_KEY, new TextEncoder().encode("demo-platform safety private x\n"), { contentType: "text/plain" });
    t += 11 * 60_000;
    log.length = 0;
    await s.pub.delete(["p/c"]);
    await rec.flush();
    expect(log).toEqual(["public.delete p/c", `private.get ${SAFETY_MARKER_KEY}`, "private.put receipt"]);
  });

  it("a receipt that cannot be written never touches the delete: one fixed line, no key", async () => {
    const log: string[] = [];
    const priv = memory(log, "private");
    priv.failPut = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rec = new BufferedLog(priv, ALWAYS_PRESENT);
      const s = withReceipts(priv, memory(log, "public"), rec);
      await priv.put("u/a/x.png", new Uint8Array([1]), { contentType: "image/png" });
      await s.drafts.delete(["u/a/x.png"]);
      expect(priv.files.has("u/a/x.png")).toBe(false);
      await rec.flush();
      expect(err.mock.calls.map((c) => c[0])).toEqual([RECEIPT_FAILED]);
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

  it("the removal of a direct object is noted too, on the private side, after it", async () => {
    const priv = memory([], "private");
    const removed: string[] = [];
    const inner: DirectObjects = { inspect: async () => null, remove: async (k) => void removed.push(k) };
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    const objects = new ReceiptedObjects(inner, rec);
    await objects.remove("m/med_x/part-001.y" as DirectKey);
    await rec.flush();
    expect(removed).toEqual(["m/med_x/part-001.y"]);
    expect(receiptsIn(priv)[0].body.private).toEqual([await keyPrefix("m/med_x/part-001.y")]);
    expect("presignPut" in objects).toBe(false);
  });

  it("the Worker's entry writes one receipt per request, after the answer and the work it deferred", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { depsFromEnv(env: Record<string, unknown>, hosts: null, a?: null, ctx?: { waitUntil(p: Promise<unknown>): void }): Deps; flushRequestReceipts(deps: Deps): Promise<void> };
    const written = new Map<string, { body: string; meta: unknown }>();
    const bucket = (name: string) => ({
      get: async (k: string) => (k === SAFETY_MARKER_KEY && name === "DRAFTS" ? { body: new Response("x").body, size: 1, httpMetadata: {} } : null),
      put: async (k: string, v: Uint8Array, o: { customMetadata?: unknown }) => void written.set(`${name}:${k}`, { body: new TextDecoder().decode(v), meta: o.customMetadata }),
      delete: async () => {},
      head: async () => null,
    });
    const waited: Promise<unknown>[] = [];
    const deps = entry.depsFromEnv({ DB: {}, DRAFTS: bucket("DRAFTS"), PUB: bucket("PUB"), PUBLIC_IMAGE_BASE: "" }, null, null, { waitUntil: (p) => void waited.push(p) });
    expect(deps.drafts).toBeInstanceOf(ReceiptedStore);
    expect(deps.pub).toBeInstanceOf(ReceiptedStore);
    expect(deps.directObjects).toBeInstanceOf(ReceiptedObjects);
    await deps.pub.delete(["p/t/a.png"]);
    // Work deferred after the answer deletes too: still the same one receipt.
    let release!: () => void;
    deps.defer!(new Promise<void>((r) => (release = r)).then(() => deps.drafts.delete(["u/x/step-001.png"])));
    const flushing = entry.flushRequestReceipts(deps);
    expect([...written.keys()]).toEqual([]);
    release();
    await flushing;
    const keys = [...written.keys()];
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^DRAFTS:r2-check\/deleted\//);
    const body = JSON.parse(written.get(keys[0])!.body) as Body;
    expect([body.public, body.private]).toEqual([[await keyPrefix("p/t/a.png")], [await keyPrefix("u/x/step-001.png")]]);
    expect(written.get(keys[0])!.meta).toEqual({ p: await keyPrefix("u/x/step-001.png"), q: await keyPrefix("p/t/a.png") });
  });

  it("is outside the routes' call budget: the metered deps count the delete, not its receipt", async () => {
    const priv = memory([], "private");
    const rec = new BufferedLog(priv, ALWAYS_PRESENT);
    const s = withReceipts(priv, memory([], "public"), rec);
    const m = metered({ drafts: s.drafts, pub: s.pub } as unknown as Deps);
    await m.deps.pub.delete(["p/a"]);
    await rec.flush();
    expect(m.calls()).toBe(1);
    expect(receiptsIn(priv)).toHaveLength(1);
  });
});
