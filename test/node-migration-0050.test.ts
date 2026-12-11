// Migration 0050 on a database at the version before it, holding a workspace and audit rows (Node
// only: the shared harness always applies every migration to an empty database). Two parts: the plan
// an admin gives for free (workspace.granted_plan, granted_until and granted_at, src/admin-edit.ts),
// three nullable columns of workspace: every row keeps what it had and reads null in them, the version
// before's statements still run, each column takes only what its rule says; and the audit record's
// three indexes for the Admin page's filters (audit_workspace_seq, audit_subject_seq, audit_event_seq, on the record's own order):
// made over the rows already there, which keep what they had, and used by the viewer's reads on the
// upgraded database, not only on a new one; and the record's own order (seq, rework round 4 I1): the rows
// there numbered in (at, id) order, every later row the next number, never one given before. A second application stops at its first statement.
// 0050 has only ever existed on this branch (admin edits), so no database outside it has a version of
// it to upgrade from, and nothing more is needed for one.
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
import { auditPageSql } from "../src/audit-view.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0050_granted_plan.sql";

describe("migration 0050", () => {
  it("adds the granted plan's three columns, null on every row, changes no row, holds their rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0050-"));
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
        const ws = await createWorkspace(deps, "Acme", "owner@example.com");
        // Audit rows already there: a sign-in in the workspace, an admin's action with it as the subject, the server's own.
        for (let i = 0; i < 30; i++) {
          await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, NULL, ?, ?, NULL)", [
            `aud_${i.toString(16).padStart(24, "0")}`,
            1_000 + i,
            i % 3 === 0 ? "signin" : i % 3 === 1 ? "allowance_set" : "audit_trimmed",
            i % 3 === 0 ? ws.workspaceId : null,
            i % 3 === 1 ? ws.workspaceId : null,
          ]);
        }
        const oldAudit = await db.all<Record<string, unknown>>("SELECT * FROM audit ORDER BY id");
        const old = await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
        expect(await migrate(db, upTo)).toEqual([NAME]);
        // The three indexes, over the rows that were there, which keep what they had.
        expect((await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'audit' AND name IN ('audit_seq_order', 'audit_workspace_seq', 'audit_subject_seq', 'audit_event_seq') ORDER BY name")).map((r) => r.name)).toEqual(["audit_event_seq", "audit_seq_order", "audit_subject_seq", "audit_workspace_seq"]);
        // Each keeps what it had, and takes its number of the record's own order, in (at, id) order (rework round 4, I1).
        expect(await db.all("SELECT id, at, event, user_id, workspace_id, subject, detail FROM audit ORDER BY id")).toEqual(oldAudit);
        expect((await db.all<{ seq: number }>("SELECT seq FROM audit ORDER BY at, id")).map((r) => r.seq)).toEqual(Array.from({ length: 30 }, (_, k) => k + 1));
        // A row written after takes the next number; none may bring its own, and none changes.
        await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, 5, 'signin', NULL, NULL, NULL, NULL)", ["aud_" + "f".repeat(24)]);
        expect(await db.first("SELECT seq FROM audit WHERE id = ?", ["aud_" + "f".repeat(24)])).toEqual({ seq: 31 });
        await expect(db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail, seq) VALUES (?, 5, 'signin', NULL, NULL, NULL, NULL, 99)", ["aud_" + "e".repeat(24)])).rejects.toThrow(/audit_seq_given/);
        await expect(db.run("UPDATE audit SET seq = 99 WHERE id = ?", ["aud_" + "f".repeat(24)])).rejects.toThrow(/audit_seq_kept/);
        // The highest-numbered row deleted: the next row still takes a new number, never one given before.
        await db.run("DELETE FROM audit WHERE id = ?", ["aud_" + "f".repeat(24)]);
        await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, 6, 'signin', NULL, NULL, NULL, NULL)", ["aud_" + "d".repeat(24)]);
        expect(await db.first("SELECT seq FROM audit WHERE id = ?", ["aud_" + "d".repeat(24)])).toEqual({ seq: 32 });
        await db.run("DELETE FROM audit WHERE id = ?", ["aud_" + "d".repeat(24)]);
        // The counter's row missing: no audit row is written at all, never one without its number (rework round 5, K7).
        const counter = await db.first<{ next: number }>("SELECT next FROM audit_seq WHERE id = 1");
        // The app cannot delete it (rework round 8, R3); only direct access can, by dropping that trigger first.
        await expect(db.run("DELETE FROM audit_seq")).rejects.toThrow(/audit_seq_kept_row/);
        const kept = (await db.first<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'audit_seq_kept_row'"))!.sql;
        await db.run("DROP TRIGGER audit_seq_kept_row");
        await db.run("DELETE FROM audit_seq");
        await expect(db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, 7, 'signin', NULL, NULL, NULL, NULL)", ["aud_" + "c".repeat(24)])).rejects.toThrow(/audit_seq_missing/);
        expect(await db.first("SELECT count(*) AS n FROM audit WHERE seq IS NULL")).toEqual({ n: 0 });
        await db.run("INSERT INTO audit_seq (id, next) VALUES (1, ?)", [counter!.next]);
        await db.run(kept);
        // The viewer's reads use them on this upgraded database: one workspace's rows, and the admin actions.
        const planOf = async (ask: Parameters<typeof auditPageSql>[0]) => {
          const q = auditPageSql(ask);
          return (await db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, q.params)).map((r) => r.detail).join(" | ");
        };
        const wsPlan = await planOf({ workspace: ws.workspaceId, kind: "all", before: null, limit: 50 });
        expect(wsPlan).toContain("USING INDEX audit_workspace_seq (workspace_id=?)");
        expect(wsPlan).toContain("USING INDEX audit_subject_seq (subject=?)");
        expect(await planOf({ workspace: null, kind: "admin", before: null, limit: 50 })).toContain("USING INDEX audit_event_seq (event=?)");
        // And the rows they find are the ones they should.
        const wsRows = auditPageSql({ workspace: ws.workspaceId, kind: "all", before: null, limit: 50 });
        expect((await db.all(wsRows.sql, wsRows.params)).length).toBe(20);
        const after = await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id");
        expect(after).toEqual(old.map((r) => ({ ...r, granted_plan: null, granted_until: null, granted_at: null })));
        // The version before's statement, which never names the columns, still runs.
        await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Older', 1)", ["ws_" + "c".repeat(24)]);
        await db.run("UPDATE workspace SET granted_plan = 'personal', granted_until = 5, granted_at = 1 WHERE id = ?", [ws.workspaceId]);
        await db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = NULL WHERE id = ?", [ws.workspaceId]);
        for (const [column, value] of [["granted_plan", "teams"], ["granted_plan", "Essentials"], ["granted_until", 0], ["granted_at", -1]] as const) {
          await expect(db.run(`UPDATE workspace SET ${column} = ? WHERE id = ?`, [value, ws.workspaceId]), `${column} ${value}`).rejects.toThrow(/CHECK/);
        }
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/duplicate column/);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
