// Migration 0039 (a step keeps where the recording's click was, for the web editor's "where I
// clicked", src/draft.ts) on a database that holds a tour at the version before it (Node only: the
// shared harness always applies every migration to an empty database). Two nullable columns on
// step, filled for every existing row from its click (no version before it could move one), and one
// trigger: every existing row keeps everything else; every
// step inserted afterwards, by this build or by a statement of the version before (which never
// names the columns), records its click; changing a step's click never changes them; the draft
// read of a database before it answers null; and a second application stops at its first statement.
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
const NAME = "0039_recorded_click.sql";
const T0 = 1_800_000_000_000;

async function uploadInto(deps: Deps, token: string, target: Json, fill = 0): Promise<Json> {
  const m = fixtures.v2 as Json;
  const created = await createUpload(deps, token, m, target);
  expect(created.status, created.text).toBe(201);
  for (let i = 0; i < m.steps.length; i++) expect((await send(deps, "PUT", `/api/v1/uploads/${created.json.upload_id}/steps/${i + 1}`, { token, body: stepImage(m.steps[i], fill) as NonNullable<RequestInit["body"]> })).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  expect(done.status, done.text).toBe(201);
  return done.json;
}

describe("migration 0039", () => {
  it("adds the recorded click to step, changes no row, records it for every step inserted after, by any version, never follows a moved pulse, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0038_stamped.sql");
      expect(files[at + 1]).toBe("0040_publish_reuse.sql");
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
        const { token } = await createWorkspace(deps, "Acme", "owner@example.com");
        const made = await uploadInto(deps, token, { kind: "new" });
        // This build on the database before 0039: the draft reads, and knows no recorded click.
        const early = await send(deps, "GET", `/api/v1/tours/${made.tour_id}/draft`, { token });
        expect(early.status, early.text).toBe(200);
        expect((early.json.chapters[0].steps as Json[]).map((s) => s.recorded_click)).toEqual([null, null, null]);
        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const t of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[t] = await db.all(`SELECT * FROM "${t}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();

        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        // Every step records its click as it was (no version before could move one), and is otherwise what it was; no other table changed.
        expect((after.step as Json[]).map((r) => [r.recorded_x, r.recorded_y])).toEqual((old.step as Json[]).map((r) => [r.click_x, r.click_y]));
        expect((after.step as Json[]).some((r) => r.recorded_x !== null)).toBe(true);
        expect((after.step as Json[]).map(({ recorded_x: _x, recorded_y: _y, ...rest }) => rest)).toEqual(old.step);
        for (const t of Object.keys(old)) if (t !== "step") expect(after[t], t).toEqual(old[t]);
        expect(Object.keys(after)).toEqual(Object.keys(old));

        // This build's upload records each step's click.
        const fresh = await uploadInto(deps, token, { kind: "new" }, 1);
        const read = await send(deps, "GET", `/api/v1/tours/${fresh.tour_id}/draft`, { token });
        expect((read.json.chapters[0].steps as Json[]).map((s) => s.recorded_click)).toEqual((fixtures.v2 as Json).steps.map((s: Json) => s.click));
        // A step inserted the way the version before writes one (never naming the columns) records its click too.
        const chapter = (await db.first<{ id: string }>("SELECT id FROM chapter WHERE tour_id = ?", [fresh.tour_id]))!.id;
        const key = (await db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE tour_id = ? LIMIT 1", [fresh.tour_id]))!.k;
        await db.run(
          "INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, click_x, click_y, spotlight, notes, card, advance, zoom, sha256) VALUES (?, ?, ?, 9, ?, 'png', 10, 10, 10, 12.5, 7, NULL, '[]', NULL, 'hotspot', NULL, NULL)",
          ["st_" + "e".repeat(24), fresh.tour_id, chapter, key],
        );
        expect(await db.first("SELECT recorded_x, recorded_y FROM step WHERE id = ?", ["st_" + "e".repeat(24)])).toEqual({ recorded_x: 12.5, recorded_y: 7 });
        // Moving the pulse (the editor's change, or any update of the click) never changes it.
        await db.run("UPDATE step SET click_x = 1, click_y = 2 WHERE id = ?", ["st_" + "e".repeat(24)]);
        expect(await db.first("SELECT recorded_x, recorded_y FROM step WHERE id = ?", ["st_" + "e".repeat(24)])).toEqual({ recorded_x: 12.5, recorded_y: 7 });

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

  it("is plain and additive: two nullable columns filled from the click, one trigger that writes the row being inserted, and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect([...sql.matchAll(/\bALTER TABLE step ADD COLUMN (recorded_[xy]) REAL;/g)].map((m) => m[1])).toEqual(["recorded_x", "recorded_y"]);
    expect([...sql.matchAll(/\bALTER\b/g)]).toHaveLength(2);
    expect(sql).toContain("UPDATE step SET recorded_x = click_x, recorded_y = click_y;");
    expect(sql).toContain("CREATE TRIGGER step_records_click AFTER INSERT ON step BEGIN UPDATE step SET recorded_x = NEW.click_x, recorded_y = NEW.click_y WHERE rowid = NEW.rowid; END;");
    expect([...sql.matchAll(/\bUPDATE\b/g)]).toHaveLength(2);
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|INSERT INTO|VIEW|CREATE TABLE|INDEX)\b/i);
  });
});
