// Sending the new clip (src/clip/upload.ts, card W4a) against a stand-in of the media routes: every
// path ends either confirmed (a replace only when the item names it as its last) or with nothing
// half-done (what the run created is deleted), with the reason the page shows.
import { describe, expect, it } from "vitest";
import { PART_SIZE, SUPERSEDED_TRIES, TRIES, failureOf, upload, type Api, type UploadInput } from "../src/clip/upload.ts";
import { PART_BYTES } from "../src/limits.ts";

const ITEM = `med_${"a".repeat(24)}`;

type Fault = {
  create?: { status: number; error: string; retryAfter?: string };
  part?: { n: number; status: number; error: string; times?: number };
  dropPart?: { n: number; times: number };
  preview?: { status: number; error: string; times?: number };
  /** The create's answer never arrives (the row may or may not have been made). */
  createDead?: boolean;
  commit?: { status: number; error: string; times?: number };
  /** The commit takes effect but its answer never arrives, this many times. */
  commitLost?: number;
  /** The commit never takes effect and never answers. */
  commitDead?: boolean;
  /** Reading the item fails with no answer. */
  readDead?: boolean;
  /** Reading the item answers 500 every time. */
  readFails?: boolean;
  /** Another replace is swapped in right after ours. */
  overtaken?: boolean;
  /** The commit takes effect, then answers 500 this many times (every try of a run). */
  commitFailsAfter?: number;
  /** The item's last_replace before this run (the version an editor opened). */
  lastReplace?: string | null;
};

/** A stand-in of the site: the item, the uploads this run makes, and a log of every request. */
function site(fault: Fault = {}) {
  const uploads = new Map<string, { parts: Map<number, number>; preview: boolean; replaces: string | null; online: boolean; bytes: number; body: Record<string, unknown> }>();
  const item = { last_replace: (fault.lastReplace ?? null) as string | null, state: "online" };
  let failsAfter = fault.commitFailsAfter ?? 0;
  const log: string[] = [];
  let seq = 0;
  let partFaults = fault.part?.times ?? 1;
  let drops = fault.dropPart?.times ?? 0;
  let commitFaults = fault.commit?.times ?? 1;
  let lost = fault.commitLost ?? 0;
  let previewFaults = fault.preview?.times ?? Infinity;
  const ok = (status: number, data: unknown = null, retryAfter: string | null = null) => Promise.resolve({ status, data, retryAfter });
  const err = (status: number, error: string, retryAfter: string | null = null) => ok(status, { error, detail: "x" }, retryAfter);
  const api: Api = async (method, path, body) => {
    log.push(`${method} ${path.replace(/med_[0-9a-f]{24}/g, (m) => (m === ITEM ? ":item" : ":new"))}`);
    let m: RegExpExecArray | null;
    if (method === "POST" && (path === "/api/v1/media" || path === `/api/v1/media/${ITEM}/replace`)) {
      if (fault.createDead) throw new TypeError("network");
      if (fault.create) return err(fault.create.status, fault.create.error, fault.create.retryAfter ?? null);
      const id = `med_${(++seq).toString(16).padStart(24, "0")}`;
      const b = body as Record<string, unknown>;
      uploads.set(id, { parts: new Map(), preview: false, replaces: path.endsWith("/replace") ? ITEM : null, online: false, bytes: b.bytes as number, body: b });
      return ok(201, { id, parts: Math.ceil((b.bytes as number) / PART_BYTES), part_bytes: PART_BYTES });
    }
    if (method === "PUT" && (m = /^\/api\/v1\/media\/(med_\w+)\/parts\/(\d+)$/.exec(path))) {
      const u = uploads.get(m[1]);
      if (!u) return err(404, "not_found");
      const n = Number(m[2]);
      if (fault.dropPart && fault.dropPart.n === n && drops > 0) {
        drops--;
        throw new TypeError("network");
      }
      if (fault.part && fault.part.n === n && partFaults > 0) {
        partFaults--;
        return err(fault.part.status, fault.part.error, fault.part.status === 429 ? "120" : null);
      }
      u.parts.set(n, (body as Blob).size);
      return ok(204);
    }
    if (method === "PUT" && (m = /^\/api\/v1\/media\/(med_\w+)\/preview$/.exec(path))) {
      const u = uploads.get(m[1]);
      if (!u) return err(404, "not_found");
      if (fault.preview && previewFaults > 0) {
        previewFaults--;
        return err(fault.preview.status, fault.preview.error);
      }
      u.preview = true;
      return ok(204);
    }
    if (method === "POST" && (m = /^\/api\/v1\/media\/(med_\w+)\/commit$/.exec(path))) {
      const id = m[1];
      const u = uploads.get(id);
      if (!u) return item.last_replace === id ? ok(200, { id: ITEM, last_replace: id }) : err(404, "not_found");
      if (fault.commitDead) throw new TypeError("network");
      if (fault.commit && commitFaults > 0) {
        commitFaults--;
        return err(fault.commit.status, fault.commit.error);
      }
      const sum = [...u.parts.values()].reduce((a, b) => a + b, 0);
      if (sum !== u.bytes) return err(409, "incomplete");
      const pre = body as { if_last_replace?: string | null } | undefined;
      if (u.replaces !== null && pre !== undefined && "if_last_replace" in pre && pre.if_last_replace !== item.last_replace) return err(409, "changed");
      if (u.replaces !== null) {
        uploads.delete(id);
        item.last_replace = fault.overtaken ? "med_" + "f".repeat(24) : id;
      } else u.online = true;
      if (lost > 0) {
        lost--;
        throw new TypeError("network");
      }
      if (failsAfter > 0) {
        failsAfter--;
        return err(500, "internal");
      }
      return ok(200, u.replaces !== null ? { id: ITEM, last_replace: item.last_replace } : { id });
    }
    if (method === "GET" && (m = /^\/api\/v1\/media\/(med_\w+)$/.exec(path))) {
      if (fault.readDead) throw new TypeError("network");
      if (fault.readFails) return err(500, "internal");
      if (m[1] === ITEM) return ok(200, { id: ITEM, state: item.state, last_replace: item.last_replace });
      const u = uploads.get(m[1]);
      return u ? ok(200, { id: m[1], state: u.online ? "online" : "uploading" }) : err(404, "not_found");
    }
    if (method === "DELETE" && (m = /^\/api\/v1\/media\/(med_\w+)$/.exec(path))) {
      return uploads.delete(m[1]) ? ok(204) : err(404, "not_found");
    }
    return err(400, "bad_request");
  };
  /** What is left of this run on the site that is not finished: must be nothing at the end of every run. */
  const leftovers = () => [...uploads.values()].filter((u) => !u.online).length;
  return { api, log, item, uploads, leftovers };
}

const input = (mode: "replace" | "new", bytes = 2 * PART_SIZE + 123, access = "public"): UploadInput => ({
  mode,
  kind: "clip",
  contentType: "video/mp4",
  itemId: ITEM,
  title: "Timeline pop out, short",
  access,
  stamped: false,
  file: new Blob([new Uint8Array(bytes)]),
  preview: new Blob([new Uint8Array(500)]),
  width: 1280,
  height: 752,
  durationMs: 9900,
});
const fast = { sleep: () => Promise.resolve() };

describe("sending the new clip", () => {
  it("a replace: create, every part through the site in 2 MB parts, the preview, the commit, whose answer names this replace as the item's last", async () => {
    const s = site();
    const sent: number[] = [];
    let committing = 0;
    const r = await upload(s.api, input("replace"), { ...fast, progress: (n) => sent.push(n), committing: () => committing++ });
    expect(r).toEqual({ ok: true, id: ITEM, replaced: expect.stringMatching(/^med_[0-9a-f]{24}$/) });
    expect(s.log).toEqual(["POST /api/v1/media/:item/replace", "PUT /api/v1/media/:new/parts/0", "PUT /api/v1/media/:new/parts/1", "PUT /api/v1/media/:new/parts/2", "PUT /api/v1/media/:new/preview", "POST /api/v1/media/:new/commit"]);
    expect(sent).toEqual([0, PART_SIZE, 2 * PART_SIZE, 2 * PART_SIZE + 123]);
    expect([committing, s.leftovers(), s.item.last_replace]).toEqual([1, 0, `med_${"1".padStart(24, "0")}`]);
    expect(PART_SIZE).toBe(PART_BYTES);
  });

  it("the replace's body is the file's fields alone; a new clip takes the title, and is public only when the original is", async () => {
    const s = site();
    await upload(s.api, { ...input("replace"), stamped: true }, fast);
    expect([...s.uploads.values()]).toEqual([]);
    const n = site();
    expect((await upload(n.api, input("new"), fast)).ok).toBe(true);
    expect([...n.uploads.values()][0].body).toEqual({ kind: "clip", content_type: "video/mp4", bytes: 2 * PART_SIZE + 123, width: 1280, height: 752, duration_ms: 9900, stamped: false, title: "Timeline pop out, short" });
    const p = site();
    await upload(p.api, input("new", 100, "people"), fast);
    expect([...p.uploads.values()][0].body).toMatchObject({ access: "me", viewers: [] });
  });

  it("a new clip: no read of the old item, the new id as the answer", async () => {
    const s = site();
    const r = await upload(s.api, input("new"), fast);
    expect(r).toEqual({ ok: true, id: `med_${"1".padStart(24, "0")}` });
    expect(s.log.at(-1)).toBe("POST /api/v1/media/:new/commit");
  });

  it("each refusal of the create is its own reason, and nothing was made", async () => {
    const cases: [number, string, string][] = [
      [413, "storage_full", "storage_full"],
      [413, "media_too_large", "too_large"],
      [409, "too_large_to_restrict", "too_large_to_restrict"],
      [409, "too_many_replaces", "too_many_replaces"],
      [429, "too_many_items", "rate_limited"],
      [402, "subscription_ended", "read_only"],
      [404, "not_found", "gone"],
      [400, "bad_request", "failed"],
    ];
    for (const [status, error, reason] of cases) {
      const s = site({ create: { status, error, retryAfter: "30" } });
      const r = await upload(s.api, input("replace"), fast);
      expect(r, error).toEqual({ ok: false, reason, retryAfter: 30 });
      expect(s.log.length).toBe(1);
    }
  });

  it("a refused part, a refused preview and a refused commit give their reason and delete the replace", async () => {
    const faults: [Fault, string][] = [
      [{ part: { n: 1, status: 429, error: "too_many_items" } }, "rate_limited"],
      [{ part: { n: 0, status: 413, error: "storage_full" } }, "storage_full"],
      [{ part: { n: 2, status: 400, error: "bad_part" } }, "failed"],
      [{ preview: { status: 413, error: "storage_full" } }, "storage_full"],
      [{ commit: { status: 409, error: "too_large_to_restrict" } }, "too_large_to_restrict"],
    ];
    for (const [fault, reason] of faults) {
      const s = site(fault);
      const r = await upload(s.api, input("replace"), fast);
      expect([r.ok, !r.ok && r.reason], JSON.stringify(fault)).toEqual([false, reason]);
      expect(s.leftovers(), JSON.stringify(fault)).toBe(0);
      expect(s.log.at(-1)).toBe("DELETE /api/v1/media/:new");
      expect(s.item.last_replace).toBeNull();
    }
  });

  it("a part sent while the connection drops is sent again; one that never gets through gives up and deletes the replace", async () => {
    const s = site({ dropPart: { n: 1, times: TRIES - 1 } });
    expect((await upload(s.api, input("replace"), fast)).ok).toBe(true);
    const t = site({ dropPart: { n: 1, times: TRIES } });
    expect(await upload(t.api, input("replace"), fast)).toEqual({ ok: false, reason: "failed", retryAfter: null });
    expect(t.leftovers()).toBe(0);
  });

  it("Cancel at every step before the commit stops the run and deletes the replace; after the commit has gone it cannot", async () => {
    for (let at = 0; at < 6; at++) {
      const s = site();
      let asked = 0;
      const r = await upload(s.api, input("replace"), { ...fast, cancelled: () => asked++ >= at });
      if (at < 5) {
        expect(r, String(at)).toEqual({ ok: false, reason: "cancelled", retryAfter: null });
        expect(s.leftovers()).toBe(0);
        expect(s.item.last_replace).toBeNull();
      } else {
        expect(r.ok).toBe(true);
      }
    }
  });

  it("a commit whose answer is lost is sent again and answers the same; the item then names this replace", async () => {
    const s = site({ commitLost: 1 });
    expect(await upload(s.api, input("replace"), fast)).toEqual({ ok: true, id: ITEM, replaced: expect.stringMatching(/^med_[0-9a-f]{24}$/) });
    // Every try lost: the item itself says it was replaced.
    const t = site({ commitLost: TRIES });
    expect(await upload(t.api, input("replace"), fast)).toEqual({ ok: true, id: ITEM, replaced: expect.stringMatching(/^med_[0-9a-f]{24}$/) });
    // A new clip whose commit answer is lost: found finished.
    const n = site({ commitLost: TRIES });
    expect((await upload(n.api, input("new"), fast)).ok).toBe(true);
  });

  it("a commit that never took effect, with the item unchanged, gives the replace up; with no way to read the item, it says it could not confirm", async () => {
    const s = site({ commitDead: true });
    expect(await upload(s.api, input("replace"), fast)).toEqual({ ok: false, reason: "failed", retryAfter: null });
    expect(s.leftovers()).toBe(0);
    const t = site({ commitDead: true, readDead: true });
    expect(await upload(t.api, input("replace"), fast)).toEqual({ ok: false, reason: "unconfirmed", retryAfter: null });
  });

  it("a commit answered incomplete is sent again after a pause", async () => {
    const s = site({ commit: { status: 409, error: "incomplete", times: 1 } });
    expect((await upload(s.api, input("replace"), fast)).ok).toBe(true);
  });

  it("an item deleted meanwhile is gone; another replace swapped in after ours is not this run's", async () => {
    const s = site({ commit: { status: 404, error: "not_found", times: TRIES } });
    expect(await upload(s.api, input("replace"), fast)).toMatchObject({ ok: false, reason: "gone" });
    const t = site({ overtaken: true });
    expect(await upload(t.api, input("replace"), fast)).toMatchObject({ ok: false });
    expect(t.leftovers()).toBe(0);
  });

  it("a create is sent once and never again: no answer, or a failure of the server, is unconfirmed", async () => {
    for (const fault of [{ createDead: true }, { create: { status: 503, error: "x" } }] as Fault[]) {
      for (const mode of ["replace", "new"] as const) {
        const s = site(fault);
        expect(await upload(s.api, input(mode), fast), JSON.stringify(fault)).toMatchObject({ ok: false, reason: "unconfirmed" });
        expect(s.log.length, JSON.stringify(fault)).toBe(1);
      }
    }
  });

  it("a part or the preview that loses its place to itself is sent again at most SUPERSEDED_TRIES times", async () => {
    const ok = site({ part: { n: 1, status: 409, error: "superseded", times: SUPERSEDED_TRIES } });
    expect((await upload(ok.api, input("replace"), fast)).ok).toBe(true);
    expect(ok.log.filter((l) => l.endsWith("/parts/1")).length).toBe(SUPERSEDED_TRIES + 1);
    const never = site({ part: { n: 1, status: 409, error: "superseded", times: 100 } });
    expect(await upload(never.api, input("replace"), fast)).toMatchObject({ ok: false, reason: "failed" });
    expect(never.log.filter((l) => l.endsWith("/parts/1")).length).toBe(SUPERSEDED_TRIES + 1);
    expect(never.leftovers()).toBe(0);
    const pv = site({ preview: { status: 409, error: "superseded", times: 2 } });
    expect((await upload(pv.api, input("replace"), fast)).ok).toBe(true);
    const pvNever = site({ preview: { status: 409, error: "superseded", times: 100 } });
    expect(await upload(pvNever.api, input("replace"), fast)).toMatchObject({ ok: false, reason: "failed" });
    expect(pvNever.log.filter((l) => l.endsWith("/preview")).length).toBe(SUPERSEDED_TRIES + 1);
  });

  it("signed out (401) or held for the terms mid-run: its own reason, and no delete this session could not send", async () => {
    const out = site({ part: { n: 1, status: 401, error: "unauthorized" } });
    expect(await upload(out.api, input("replace"), fast)).toMatchObject({ ok: false, reason: "signed_out" });
    expect(out.log.some((l) => l.startsWith("DELETE"))).toBe(false);
    const terms = site({ preview: { status: 403, error: "terms_required" } });
    expect(await upload(terms.api, input("new"), fast)).toMatchObject({ ok: false, reason: "terms" });
    expect(terms.log.some((l) => l.startsWith("DELETE"))).toBe(false);
  });

  it("names what it created as soon as it exists, for the page to give up if the tab is closed", async () => {
    const s = site();
    const made: string[] = [];
    await upload(s.api, input("replace"), { ...fast, created: (id) => made.push(id) });
    expect(made).toEqual([`med_${"1".padStart(24, "0")}`]);
  });

  it("failureOf reads the code, then the status", () => {
    expect(failureOf({ status: 500, data: null, retryAfter: null })).toBe("failed");
    expect(failureOf({ status: 429, data: { error: "too_many_items" }, retryAfter: "5" })).toBe("rate_limited");
    expect(failureOf({ status: 413, data: { error: "too_large" }, retryAfter: null })).toBe("too_large");
  });
});

// The image editor (card I1) sends its new picture through the same steps: its own kind and type, no
// duration, and a preview only when the image had one (an image replaced without one then has none).
describe("sending the image editor's new picture", () => {
  const image = (mode: "replace" | "new", preview: Blob | null, access = "public"): UploadInput => ({
    mode,
    kind: "image",
    contentType: "image/png",
    itemId: ITEM,
    title: "Customers table",
    access,
    stamped: true,
    file: new Blob([new Uint8Array(PART_SIZE + 77)]),
    preview,
    width: 1600,
    height: 1000,
    durationMs: null,
  });

  it("a replace without a preview: the parts and the commit, which names it, and no preview sent", async () => {
    const s = site();
    const bodies: unknown[] = [];
    const api: Api = (method, path, body) => (bodies.push(body), s.api(method, path, body));
    expect(await upload(api, image("replace", null), fast)).toEqual({ ok: true, id: ITEM, replaced: expect.stringMatching(/^med_[0-9a-f]{24}$/) });
    expect(s.log).toEqual(["POST /api/v1/media/:item/replace", "PUT /api/v1/media/:new/parts/0", "PUT /api/v1/media/:new/parts/1", "POST /api/v1/media/:new/commit"]);
    expect(bodies[0]).toEqual({ content_type: "image/png", bytes: PART_SIZE + 77, width: 1600, height: 1000, stamped: true });
  });

  it("a new image with a preview: its kind, its type, no duration, the title, and who may view it no wider than the original", async () => {
    const s = site();
    const r = await upload(s.api, image("new", new Blob([new Uint8Array(300)]), "people"), fast);
    expect(r.ok).toBe(true);
    expect(s.log).toContain("PUT /api/v1/media/:new/preview");
    expect([...s.uploads.values()][0].body).toEqual({ kind: "image", content_type: "image/png", bytes: PART_SIZE + 77, width: 1600, height: 1000, stamped: true, title: "Customers table", access: "me", viewers: [] });
  });

  it("a refused part deletes what it made, so a stopped save leaves nothing behind", async () => {
    const s = site({ part: { n: 1, status: 413, error: "storage_full" } });
    expect(await upload(s.api, image("replace", null), fast)).toMatchObject({ ok: false, reason: "storage_full" });
    expect(s.leftovers()).toBe(0);
  });

  it("sends the version the editor opened with the commit, and a newer one on the site is 409 changed: the replace is given up and nothing left", async () => {
    const s = site({ lastReplace: `med_${"9".repeat(24)}` });
    const bodies: unknown[] = [];
    const api: Api = (method, path, body) => (method === "POST" && path.endsWith("/commit") && bodies.push(body), s.api(method, path, body));
    expect(await upload(api, { ...image("replace", null), ifLastReplace: null }, fast)).toMatchObject({ ok: false, reason: "changed" });
    expect(bodies).toEqual([{ if_last_replace: null }]);
    expect(s.leftovers()).toBe(0);
    // From the version on the site: taken, and the answer names the replace now the item's last.
    const t = site({ lastReplace: `med_${"9".repeat(24)}` });
    const r = await upload(t.api, { ...image("replace", null), ifLastReplace: `med_${"9".repeat(24)}` }, fast);
    expect(r).toEqual({ ok: true, id: ITEM, replaced: `med_${"1".padStart(24, "0")}` });
    // Without the field the commit carries no body, as before.
    const u = site();
    const plain: unknown[] = [];
    await upload((m, p, b) => (m === "POST" && p.endsWith("/commit") && plain.push(b), u.api(m, p, b)), image("replace", null), fast);
    expect(plain).toEqual([undefined]);
  });

  it("a new image whose commit took effect but answered 500 every time is decided by reading it, never deleted", async () => {
    const s = site({ commitFailsAfter: 10 });
    const r = await upload(s.api, image("new", null), fast);
    expect(r).toEqual({ ok: true, id: `med_${"1".padStart(24, "0")}` });
    expect(s.log.some((l) => l.startsWith("DELETE"))).toBe(false);
    expect([...s.uploads.values()][0].online).toBe(true);
  });

  it("for a clip and for an image: a commit that answered 200 naming this replace is the outcome, whatever the read after it; a commit with no answer and a failing read is not known, never failed", async () => {
    for (const inp of [input("replace"), image("replace", null)]) {
      const s = site({ readFails: true });
      expect(await upload(s.api, inp, fast), inp.kind).toEqual({ ok: true, id: ITEM, replaced: `med_${"1".padStart(24, "0")}` });
      expect(s.log.some((l) => l.startsWith("DELETE")), inp.kind).toBe(false);
      const t = site({ commitDead: true, readFails: true });
      expect(await upload(t.api, inp, fast), inp.kind).toMatchObject({ ok: false, reason: "unconfirmed" });
      expect(t.log.some((l) => l.startsWith("DELETE")), inp.kind).toBe(false);
    }
  });

  it("asks its pre-commit check after every part: a reason stops the run before the commit and gives it up; null commits", async () => {
    for (const inp of [input("new"), image("new", null)]) {
      const s = site();
      const r = await upload(s.api, inp, { ...fast, beforeCommit: async () => "changed" });
      expect(r, inp.kind).toMatchObject({ ok: false, reason: "changed" });
      expect(s.log.some((l) => l.endsWith("/commit")), inp.kind).toBe(false);
      expect(s.leftovers(), inp.kind).toBe(0);
      const t = site();
      let asked = 0;
      expect((await upload(t.api, inp, { ...fast, beforeCommit: async () => (asked++, null) })).ok, inp.kind).toBe(true);
      expect(asked).toBe(1);
      // A check that throws counts as a failure, never as a pass.
      const u = site();
      expect(await upload(u.api, inp, { ...fast, beforeCommit: () => Promise.reject(new TypeError("network")) }), inp.kind).toMatchObject({ ok: false, reason: "failed" });
      expect(u.leftovers()).toBe(0);
    }
  });

  it("a Cancel pressed during the pre-commit check is taken: no commit, nothing left, cancelled", async () => {
    for (const inp of [input("new"), image("new", null)]) {
      const s = site();
      let cancel = false;
      const r = await upload(s.api, inp, { ...fast, cancelled: () => cancel, beforeCommit: async () => ((cancel = true), null) });
      expect(r, inp.kind).toMatchObject({ ok: false, reason: "cancelled" });
      expect(s.log.some((l) => l.endsWith("/commit")), inp.kind).toBe(false);
      expect(s.leftovers(), inp.kind).toBe(0);
    }
  });

  it("a pre-commit check that ends signed out or held by the terms still tries to give the new item up", async () => {
    for (const why of ["signed_out", "terms"] as const) {
      const s = site();
      expect(await upload(s.api, input("new"), { ...fast, beforeCommit: async () => why }), why).toMatchObject({ ok: false, reason: why });
      expect(s.log.some((l) => l.startsWith("DELETE")), why).toBe(true);
      expect(s.leftovers(), why).toBe(0);
    }
  });
});
