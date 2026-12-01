// Migration 0042 (the last published version kept for 30 days, Plan 18 W5, src/kept.ts) on a database
// that holds a published tour at the version before it (Node only: the shared harness always applies
// every migration to an empty database). Two new tables and the marks' table, and two columns of
// publish_job with no default but null: every existing row keeps everything; this build publishes
// before it (keeping nothing) and after it (keeping the version it replaces); the tables hold their
// rules (a publish id's shape, until never before kept, a mark above zero, the tour's foreign key); a
// second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { createWorkspace } from "../src/workspaces.ts";
import { fixtures, send, uploadTour, type Json } from "./bundle.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0042_kept_version.sql";
const T0 = 1_800_000_000_000;
const JSON_HEADERS = { "content-type": "application/json" };

async function publishAll(deps: Deps, token: string, tourId: string): Promise<void> {
  let r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token });
  while (r.status === 202) r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: r.json.publish_id }) });
  expect(r.status, r.text).toBe(200);
}

describe("migration 0042", () => {
  it("adds the kept version's tables and two empty columns, changes no row, lets this build publish before and after it, holds its rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0042-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0041_media_replace.sql");
      expect(files[at + 1]).toBe("0043_hidden_pictures.sql");
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        const deps: Deps = { db, drafts: new NodeFileStore(join(root, "drafts")), pub: new NodeFileStore(join(root, "public")), config: { publicImageBase: "", setupCode: null, retiredGraceMs: 0 }, now: () => T0 };
        const { token } = await createWorkspace(deps, "Acme", "owner@example.com");
        const t = await uploadTour(deps, token, fixtures.v2 as Json);
        // This build on the database before 0042: publishing twice keeps nothing.
        await publishAll(deps, token, t.tour_id);
        await db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
        await publishAll(deps, token, t.tour_id);

        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const n of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[n] = await db.all(`SELECT * FROM "${n}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        for (const n of Object.keys(old)) expect(after[n], n).toEqual(old[n]);
        expect(Object.keys(after).filter((n) => !(n in old)).sort()).toEqual(["kept_object", "kept_version", "publish_forget"]);
        for (const n of ["kept_object", "kept_version", "publish_forget"]) expect(after[n], n).toEqual([]);
        const jobColumns = (await db.all<{ name: string }>("SELECT name FROM pragma_table_info('publish_job')")).map((r) => r.name);
        expect(jobColumns).toEqual(expect.arrayContaining(["keep_previous", "forget_marks"]));

        // The version before's statements, which never name the new columns, still run: a job row without them reads null.
        await db.run("INSERT INTO publish_job (tour_id, publish_id, data, steps, total, draft_version, created_at, touched_at) VALUES (?, 'pub_' || hex(randomblob(12)), '{}', 1, 1, 1, 1, 1)", [t.tour_id]);
        expect(await db.first("SELECT keep_previous, forget_marks FROM publish_job WHERE tour_id = ?", [t.tour_id])).toEqual({ keep_previous: null, forget_marks: null });
        await db.run("DELETE FROM publish_job WHERE tour_id = ?", [t.tour_id]);

        // After it: the next publish keeps the version it replaces.
        await db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
        await publishAll(deps, token, t.tour_id);
        expect((await db.all("SELECT tour_id FROM kept_version")).length).toBe(1);

        // The rules.
        const kept = (publishId: string, keptAt: number, until: number, verified = 0) =>
          db.run("INSERT INTO kept_version (tour_id, publish_id, data, published_at, kept_at, keep_until, verified) VALUES (?, ?, '{}', 1, ?, ?, ?)", [t.tour_id, publishId, keptAt, until, verified]);
        await expect(kept("pub_nope", 1, 2)).rejects.toThrow(/CHECK/);
        await expect(kept("pub_" + "A".repeat(24), 1, 2)).rejects.toThrow(/CHECK/);
        await expect(kept("pub_" + "a".repeat(24), 5, 4)).rejects.toThrow(/CHECK/);
        await expect(kept("pub_" + "a".repeat(24), 1, 2, -1)).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO publish_forget (tour_id, step_id, mark) VALUES (?, 'st_x', 0)", [t.tour_id])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO kept_object (tour_id, publish_id, image_key, source_sha256) VALUES (?, 'pub_x', 'p/x.png', 'nope')", [t.tour_id])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO publish_job (tour_id, publish_id, data, steps, total, draft_version, created_at, touched_at, keep_previous) VALUES (?, 'pub_y', '{}', 1, 1, 1, 1, 1, 2)", [t.tour_id])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO publish_job (tour_id, publish_id, data, steps, total, draft_version, created_at, touched_at, forget_marks) VALUES (?, 'pub_z', '{}', 1, 1, 1, 1, 1, 'not json')", [t.tour_id])).rejects.toThrow(/CHECK/);
        // A kept row names a tour that exists, so a build that does not know these tables cannot delete the tour from under it.
        await expect(db.run("INSERT INTO kept_version (tour_id, publish_id, data, published_at, kept_at, keep_until) VALUES ('tour_" + "0".repeat(24) + "', 'pub_" + "b".repeat(24) + "', '{}', 1, 1, 2)")).rejects.toThrow(/FOREIGN KEY/);

        // A second application stops at its first statement.
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/already exists/);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
