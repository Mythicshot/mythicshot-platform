// Migration 0040 (a publish that leaves unchanged pictures alone, src/publish.ts) on a database that
// holds a published tour at the version before it (Node only: the shared harness always applies
// every migration to an empty database). Four nullable columns: every existing row reads NULL in
// them and keeps everything else; this build publishes on the database before it exactly as
// before; after it, the first publish copies every picture (the live files have no recorded
// source) and the next one keeps them; only well-formed hashes and lists are stored; and a second
// application stops at its first statement.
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
import { fixtures, send, uploadTour, type Json } from "./bundle.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0040_publish_reuse.sql";
const T0 = 1_800_000_000_000;
const JSON_HEADERS = { "content-type": "application/json" };

async function publishAll(deps: Deps, token: string, tourId: string): Promise<void> {
  let r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token });
  while (r.status === 202) r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: r.json.publish_id }) });
  expect(r.status, r.text).toBe(200);
}

describe("migration 0040", () => {
  it("adds four empty columns, changes no row, lets this build publish before and after it, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0040-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0039_recorded_click.sql");
      expect(files[at + 1]).toBe("0041_media_replace.sql");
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
        const steps = (fixtures.v2 as Json).steps.length as number;
        // This build on the database before 0040: every publish copies every picture, as before.
        await publishAll(deps, token, t.tour_id);
        const live = async () => (await db.all<{ image_key: string }>("SELECT image_key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key", [t.tour_id])).map((r) => r.image_key);
        const first = await live();
        expect(first).toHaveLength(steps);
        await db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
        await publishAll(deps, token, t.tour_id);
        const second = await live();
        expect(second.filter((k) => first.includes(k))).toEqual([]);

        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const n of (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name)) out[n] = await db.all(`SELECT * FROM "${n}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        const added: Record<string, string[]> = { snapshot_object: ["source_key", "source_sha256"], public_object: ["source_sha256"], publish_job: ["reused"] };
        for (const [table, cols] of Object.entries(added)) {
          for (const row of after[table] as Json[]) for (const c of cols) expect(row[c], `${table}.${c}`).toBeNull();
          expect((after[table] as Json[]).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !cols.includes(k)))), table).toEqual(old[table]);
        }
        for (const n of Object.keys(old)) if (!(n in added)) expect(after[n], n).toEqual(old[n]);
        expect(Object.keys(after)).toEqual(Object.keys(old));

        // After it: the live files have no recorded source, so the first publish copies them all; the next keeps them.
        await db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
        await publishAll(deps, token, t.tour_id);
        const third = await live();
        expect(third.filter((k) => second.includes(k))).toEqual([]);
        await db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
        await publishAll(deps, token, t.tour_id);
        expect(await live()).toEqual(third);
        expect((await db.all<{ n: number }>("SELECT count(*) AS n FROM snapshot_object WHERE tour_id = ? AND source_key IS NOT NULL AND source_sha256 IS NOT NULL", [t.tour_id]))[0].n).toBe(steps);

        // Only a lowercase hex SHA-256, and only a JSON list.
        for (const v of ["F".repeat(64), "a".repeat(63), "g".repeat(64), "x"]) {
          await expect(db.run("UPDATE snapshot_object SET source_sha256 = ? WHERE tour_id = ?", [v, t.tour_id]), v).rejects.toThrow(/CHECK constraint failed/);
        }
        await expect(db.run("INSERT INTO publish_job (tour_id, publish_id, data, steps, total, draft_version, created_at, touched_at, reused) VALUES (?, 'pub_x', '{}', 1, 1, 1, 1, 1, 'not json')", [t.tour_id])).rejects.toThrow(/CHECK constraint failed/);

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

  it("is plain and additive: four nullable columns and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect([...sql.matchAll(/\bALTER TABLE (\w+) ADD COLUMN (\w+) TEXT\b/g)].map((m) => `${m[1]}.${m[2]}`)).toEqual([
      "snapshot_object.source_key",
      "snapshot_object.source_sha256",
      "public_object.source_sha256",
      "publish_job.reused",
    ]);
    expect([...sql.matchAll(/\bALTER\b/g)]).toHaveLength(4);
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|INSERT|UPDATE|VIEW|TRIGGER|CREATE TABLE|INDEX|NOT NULL|DEFAULT)\b/i);
  });
});
