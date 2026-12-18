// Migration 0052 on a database at the version before it, holding accounts (Node only: the shared harness always
// applies every migration to an empty database; test/ideas-removal.test.ts removes an account on a database before it
// on both targets). Three new tables of the ideas board (src/ideas.ts, Plan 22) and their indexes: no existing row
// changes, the version before's statements still run, the tables hold their rules (and refer to the account's row, so
// an account with a vote or an idea cannot be deleted from under them), and a second application stops at its first
// statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { createWorkspace } from "../src/workspaces.ts";
import { AFTER_0043, LAST_MIGRATION } from "./migration-names.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0052_ideas.sql";

describe("migration 0052", () => {
  it("adds the board's three tables, changes no row, holds their rules, and cannot run twice", async () => {
    expect(LAST_MIGRATION).toBe(NAME);
    expect(AFTER_0043).toContain(NAME);
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0052-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(at).toBeGreaterThan(0);
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        const deps: Deps = { db, drafts: new NodeFileStore(join(root, "drafts")), pub: new NodeFileStore(join(root, "public")), config: { publicImageBase: "", setupCode: null }, now: () => 1_800_000_000_000 };
        await createWorkspace(deps, "Acme", "owner@example.com");
        const tables = async () => (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")).map((r) => r.name);
        const dump = async () => {
          const out: Record<string, unknown[]> = {};
          for (const t of await tables()) if (t !== "_migrations") out[t] = await db.all(`SELECT * FROM "${t}" ORDER BY rowid`);
          return out;
        };
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        // Every table that was there holds the same rows; the three new ones are empty.
        const now = await dump();
        expect(Object.keys(now).filter((t) => !Object.hasOwn(old, t)).sort()).toEqual(["idea", "idea_change", "idea_vote"]);
        for (const t of Object.keys(old)) expect(now[t], t).toEqual(old[t]);
        for (const t of ["idea", "idea_change", "idea_vote"]) expect(now[t], t).toEqual([]);
        // The version before's statements, which name none of them, still run.
        await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Older', 1)", ["ws_" + "c".repeat(24)]);
        // The rules.
        const user = (await db.first<{ id: string }>("SELECT id FROM user"))!.id;
        const id = "idea_" + "a".repeat(24);
        const insert = (values: Record<string, unknown>) => {
          const row = { id, title: "T", body: "B", area: "other", author_id: user, created_at: 1, updated_at: 1, ...values };
          const cols = Object.keys(row);
          return db.run(`INSERT INTO idea (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, Object.values(row) as (string | number | null)[]);
        };
        for (const bad of [{ id: "idea_x" }, { title: "" }, { title: "x".repeat(101) }, { body: "x".repeat(2001) }, { area: "billing" }, { state: "open" }, { status: "done" }, { version: "1." }, { version: ".1" }, { version: "1..2" }, { version: "x" }, { version: "1".repeat(21) }, { decline_reason: "x".repeat(301) }, { state: "merged" }, { merged_into: id }, { author_id: "usr_" + "f".repeat(24) }]) {
          await expect(insert(bad), JSON.stringify(bad).slice(0, 40)).rejects.toThrow(/CHECK|FOREIGN KEY/);
        }
        await insert({ version: "0.2.10" });
        expect(await db.first("SELECT state, status FROM idea WHERE id = ?", [id])).toEqual({ state: "waiting", status: "under_review" });
        await db.run("INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, 1)", [id, user]);
        await expect(db.run("INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, 2)", [id, user])).rejects.toThrow(/UNIQUE|PRIMARY KEY/);
        await expect(db.run("INSERT INTO idea_change (audit_id, idea_id, field, before, after, at) VALUES ('aud_x', ?, 'title', 'a', 'b', 1)", [id])).rejects.toThrow(/CHECK/);
        await expect(db.run("INSERT INTO idea_change (audit_id, idea_id, field, before, after, at) VALUES (?, ?, 'state', 'a', 'b', 1)", ["aud_" + "0".repeat(24), id])).rejects.toThrow(/CHECK/);
        await db.run("INSERT INTO idea_change (audit_id, idea_id, field, before, after, at) VALUES (?, ?, 'title', 'a', 'b', 1)", ["aud_" + "0".repeat(24), id]);
        // The account cannot be deleted while its vote or its idea names it.
        await expect(db.run("DELETE FROM user WHERE id = ?", [user])).rejects.toThrow(/FOREIGN KEY/);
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
