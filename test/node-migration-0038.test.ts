// Migration 0038 (uploads that already carry the Mythicshot stamp, Plan 7d P1) on a database that
// holds a tour, an open upload and a shared item at the version before it (Node only: the shared
// harness always applies every migration to an empty database). One column with a default on
// media, upload and chapter, and one trigger: every existing row reads 0 and keeps everything else;
// the statements of the version before, which never name the column, still run beside it; a
// replace written the way the version before writes it (the revision, never the flag) clears the
// chapter's flag, while this build's own replaces set it after; only 0 and 1 are stored; and a
// second application stops at its first statement.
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
import { commit, createUpload, fixtures, send, stepImage, type Json } from "./bundle.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0038_stamped.sql";
const T0 = 1_800_000_000_000;
const MED = "med_" + "c".repeat(24);

async function uploadInto(deps: Deps, token: string, target: Json, extra: Json = {}, fill = 0): Promise<Json> {
  const m = fixtures.v2 as Json;
  const created = await send(deps, "POST", "/api/v1/uploads", { token, body: JSON.stringify({ manifest: m, target, ...extra }), headers: { "content-type": "application/json" } });
  expect(created.status, created.text).toBe(201);
  for (let i = 0; i < m.steps.length; i++) expect((await send(deps, "PUT", `/api/v1/uploads/${created.json.upload_id}/steps/${i + 1}`, { token, body: stepImage(m.steps[i], fill) as NonNullable<RequestInit["body"]> })).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  expect(done.status, done.text).toBe(201);
  return done.json;
}

describe("migration 0038", () => {
  it("adds the flag to media, upload and chapter, changes no row, lets the version before run on, clears the flag on an older replace, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0037_jobs.sql");
      expect(files[at + 1]).toBe("0039_recorded_click.sql");
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        const deps: Deps = { db, drafts: new NodeFileStore(join(root, "drafts")), pub: new NodeFileStore(join(root, "public")), config: { publicImageBase: "", setupCode: null }, now: () => T0 };
        const { workspaceId, token } = await createWorkspace(deps, "Acme", "owner@example.com");
        // This build on the database before 0038: the field is taken and nothing of it is stored.
        const made = await uploadInto(deps, token, { kind: "new" }, { stamped: true });
        const open = await createUpload(deps, token, fixtures.v2, { kind: "new" });
        expect(open.status).toBe(201);
        await db.run(
          "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', 100, 1, 10, 10, NULL, 'Old', 'online', 1, 2)",
          [MED, workspaceId, "a".repeat(20)],
        );
        const tables = ["media", "upload", "chapter"];
        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const t of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[t] = await db.all(`SELECT * FROM "${t}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();

        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        // Every row of the three tables reads 0, and is otherwise what it was; no other table changed.
        for (const t of tables) {
          expect((after[t] as Json[]).map((r) => r.stamped), t).toEqual((old[t] as Json[]).map(() => 0));
          expect((after[t] as Json[]).map(({ stamped: _s, ...rest }) => rest), t).toEqual(old[t]);
        }
        for (const t of Object.keys(old)) if (!tables.includes(t)) expect(after[t], t).toEqual(old[t]);
        expect(Object.keys(after)).toEqual(Object.keys(old));

        // The version before goes on beside it: its statements never name the column.
        await db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at) VALUES (?, ?, ?, 'image', 'image/png', 100, 1, 10, 10, NULL, 'Older', 'uploading', 3)", ["med_" + "d".repeat(24), workspaceId, "b".repeat(20)]);
        expect((await db.first<{ stamped: number }>("SELECT stamped FROM media WHERE id = ?", ["med_" + "d".repeat(24)]))!.stamped).toBe(0);

        // This build after it, on a site without billing (no page shows the trial stamp): the flag is
        // asked for and stored false; the trial's own case is in test/stamped-uploads.test.ts.
        const flagged = await uploadInto(deps, token, { kind: "new" }, { stamped: true }, 1);
        const flagOf = async (id: string) => (await db.first<{ stamped: number }>("SELECT stamped FROM chapter WHERE id = ?", [id]))!.stamped;
        expect([await flagOf(made.chapter_id), await flagOf(flagged.chapter_id)]).toEqual([0, 0]);
        // A flag as a trial's upload leaves it, then this build's replace: set after the revision, to what the replace stored.
        await db.run("UPDATE chapter SET stamped = 1 WHERE id = ?", [flagged.chapter_id]);
        await uploadInto(deps, token, { kind: "replace", tour_id: flagged.tour_id, chapter_id: flagged.chapter_id }, { stamped: true }, 2);
        expect(await flagOf(flagged.chapter_id)).toBe(0);
        await db.run("UPDATE chapter SET stamped = 1 WHERE id = ?", [flagged.chapter_id]);
        // A replace the way the version before writes it: the revision, never the flag. The flag is cleared, so clean pictures never go without the stamp.
        await db.run("UPDATE chapter SET revision = ? WHERE id = ?", ["up_" + "1".repeat(24), flagged.chapter_id]);
        expect(await flagOf(flagged.chapter_id)).toBe(0);
        // Writing the same revision again changes nothing; another chapter is never reached.
        await db.run("UPDATE chapter SET stamped = 1 WHERE id = ?", [flagged.chapter_id]);
        await db.run("UPDATE chapter SET revision = revision WHERE id = ?", [flagged.chapter_id]);
        expect(await flagOf(flagged.chapter_id)).toBe(1);

        // Only 0 and 1, and never null.
        for (const t of tables) {
          for (const v of [2, -1, null, "x"]) {
            const id = t === "chapter" ? flagged.chapter_id : t === "media" ? MED : open.json.upload_id;
            await expect(db.run(`UPDATE ${t} SET stamped = ? WHERE id = ?`, [v, id]), `${t} ${v}`).rejects.toThrow(/CHECK constraint failed|NOT NULL constraint failed|cannot store TEXT value/);
          }
        }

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

  it("is plain and additive: three columns with a default, one trigger that writes the flag of the row being changed, and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect([...sql.matchAll(/\bALTER TABLE (\w+) ADD COLUMN stamped INTEGER NOT NULL DEFAULT 0 CHECK \(stamped IN \(0, 1\)\);/g)].map((m) => m[1])).toEqual(["media", "upload", "chapter"]);
    expect([...sql.matchAll(/\bALTER\b/g)]).toHaveLength(3);
    expect(sql).toContain("CREATE TRIGGER chapter_stamped_follows_revision AFTER UPDATE OF revision ON chapter WHEN NEW.revision IS NOT OLD.revision BEGIN UPDATE chapter SET stamped = 0 WHERE id = NEW.id; END;");
    expect([...sql.matchAll(/\bUPDATE\b/g)]).toHaveLength(2);
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|INSERT|VIEW|CREATE TABLE|INDEX)\b/i);
  });
});
