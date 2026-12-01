// Migration 0043 (hidden means gone, card W3: src/hidden.ts, src/draft-picture.ts, src/publish.ts) on a
// database that holds a published tour at the version before it (Node only: the shared harness always
// applies every migration to an empty database). One nullable column: every existing row reads NULL in
// it and keeps everything else; this build publishes, replaces a picture and adds a step on the
// database before it, and refuses only to hide part of a picture there (nothing stored or kept); after
// it, a hidden picture's live file retires with no grace at the next publish; only a JSON list is
// stored; and a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { createWorkspace } from "../src/workspaces.ts";
import { clone, fixtures, png, send, sha256Hex, uploadTour, type Json } from "./bundle.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0043_hidden_pictures.sql";
const T0 = 1_800_000_000_000;
const GRACE = 10 * 60_000;
const JSON_HEADERS = { "content-type": "application/json" };

async function publishAll(deps: Deps, token: string, tourId: string): Promise<void> {
  let r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token });
  while (r.status === 202) r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: r.json.publish_id }) });
  expect(r.status, r.text).toBe(200);
}
async function replace(deps: Deps, token: string, tourId: string, stepId: string, revision: number, bytes: Uint8Array, hide: boolean) {
  const q = `?revision=${revision}&sha256=${await sha256Hex(bytes)}${hide ? "&hide=1" : ""}`;
  return send(deps, "PUT", `/api/v1/tours/${tourId}/steps/${stepId}/image${q}`, { token, body: bytes, headers: { "content-type": "application/octet-stream" } });
}

describe("migration 0043", () => {
  it("adds tour.hidden_keys, changes no row, lets this build publish and change pictures before it (hiding refused, nothing kept), retires a hidden picture's live file at once after it, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0043-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0042_kept_version.sql");
      // Later migrations may follow it (0045 is the subscription price).
      expect(files.slice(at + 1).every((f) => f > NAME)).toBe(true);
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        let now = T0;
        const drafts = new NodeFileStore(join(root, "drafts"));
        const pub = new NodeFileStore(join(root, "public"));
        const deps: Deps = { db, drafts, pub, config: { publicImageBase: "", setupCode: null, retiredGraceMs: GRACE }, now: () => now };
        const { token } = await createWorkspace(deps, "Acme", "owner@example.com");
        const m = clone(fixtures.v2 as Json);
        const t = await uploadTour(deps, token, m);
        await publishAll(deps, token, t.tour_id);
        const draft = async () => (await send(deps, "GET", `/api/v1/tours/${t.tour_id}/draft`, { token })).json;
        const d = await draft();
        const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];

        // This build on the database before 0043: a plain replace and a publish work as they do after it.
        const plain = await replace(deps, token, t.tour_id, s2, d.revision, png(64, 64, 200, 2), false);
        expect(plain.status, plain.text).toBe(200);
        await publishAll(deps, token, t.tour_id);
        // Hiding is refused with its own answer, and nothing it stored is kept.
        const keys = await drafts.keys();
        const hide = await replace(deps, token, t.tour_id, s1, plain.json.revision, png(64, 64, 200, 3), true);
        expect([hide.status, hide.json.error]).toEqual([503, "upgrade_pending"]);
        expect(await drafts.keys()).toEqual(keys);
        expect(await db.all("SELECT * FROM replaced_object")).toEqual([]);
        expect((await draft()).revision).toBe(plain.json.revision);

        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const n of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[n] = await db.all(`SELECT * FROM "${n}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        for (const row of after.tour as Json[]) expect(row.hidden_keys).toBeNull();
        expect((after.tour as Json[]).map(({ hidden_keys: _h, ...rest }) => rest)).toEqual(old.tour);
        for (const row of after.replaced_object as Json[]) expect(row.pending_bytes).toBeNull();
        expect((after.replaced_object as Json[]).map(({ pending_bytes: _p, ...rest }) => rest)).toEqual(old.replaced_object);
        for (const n of Object.keys(old)) if (n !== "tour" && n !== "replaced_object") expect(after[n], n).toEqual(old[n]);
        expect(Object.keys(after)).toEqual(Object.keys(old));

        // After it: hiding works, and the next publish retires the original's live file with no grace.
        const live = JSON.parse((await db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [t.tour_id]))!.data).chapters[0].steps[0].image as string;
        expect((await send(deps, "GET", `/${live}`)).status).toBe(200);
        const hidden = await replace(deps, token, t.tour_id, s1, plain.json.revision, png(64, 64, 200, 4), true);
        expect(hidden.status, hidden.text).toBe(200);
        expect(JSON.parse((await db.first<{ h: string }>("SELECT hidden_keys AS h FROM tour WHERE id = ?", [t.tour_id]))!.h)).toHaveLength(1);
        now += 1000;
        await publishAll(deps, token, t.tour_id);
        expect((await send(deps, "GET", `/${live}`)).status).toBe(404);
        // The list is pruned by the publish that put the new picture live.
        expect((await db.first<{ h: string | null }>("SELECT hidden_keys AS h FROM tour WHERE id = ?", [t.tour_id]))!.h).toBeNull();

        // Only a JSON list.
        for (const v of ["not json", '{"a":1}', '"x"']) await expect(db.run("UPDATE tour SET hidden_keys = ? WHERE id = ?", [v, t.tour_id]), v).rejects.toThrow(/CHECK constraint failed/);
        await expect(db.run("INSERT INTO replaced_object (tour_id, image_key, draft_version, created_at, pending_bytes) VALUES (?, 'k', 1, 1, -1)", [t.tour_id])).rejects.toThrow(/CHECK constraint failed/);

        expect(await migrate(db, upTo)).toEqual([]);
        const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
        const settled = await dump();
        expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/duplicate column/);
        expect(await dump()).toEqual(settled);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is plain and additive: two nullable columns and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect([...sql.matchAll(/\bALTER TABLE (\w+) ADD COLUMN (\w+) TEXT\b/g)].map((m) => `${m[1]}.${m[2]}`)).toEqual(["tour.hidden_keys"]);
    expect([...sql.matchAll(/\bALTER TABLE (\w+) ADD COLUMN (\w+) INTEGER\b/g)].map((m) => `${m[1]}.${m[2]}`)).toEqual(["replaced_object.pending_bytes"]);
    expect([...sql.matchAll(/\bALTER\b/g)]).toHaveLength(2);
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|INSERT|UPDATE|VIEW|TRIGGER|CREATE TABLE|INDEX|NOT NULL|DEFAULT)\b/i);
  });
});
