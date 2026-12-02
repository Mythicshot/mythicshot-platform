// Migration 0047 (content removed, account kept) on a database at the version before it, holding a
// workspace on its trial, a removal an admin started and a warning mail (Node only: the shared harness
// always applies every migration to an empty database, which on Cloudflare is D1, so every suite there
// runs on it). A nullable column, a column with a default and a new table: every row keeps what it
// had, the workspace reads null in its mark and the removal 0 (a delete, as every one before it was),
// the statements of the version before still run, the new rules hold, and a second application stops
// at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import { AFTER_0043 } from "./migration-names.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0047_content_removed.sql";
const WS = "ws_" + "a".repeat(24);
const USR = "usr_" + "b".repeat(24);
const SHA = "c".repeat(64);
const SWEEP = "usr_" + "0".repeat(24);
const ADMIN = "usr_" + "d".repeat(24);
const ws = (c: string) => "ws_" + c.repeat(24);
const usr = (c: string) => "usr_" + c.repeat(24);

describe("migration 0047", () => {
  it("adds the mark, the removal's kind and the dormant warnings' table, changes no row, lets the version before run on, holds their rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-0047-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(files[at - 1]).toBe("0046_first_landing.sql");
      expect(files.slice(at)).toEqual(AFTER_0043.slice(AFTER_0043.indexOf(NAME)));
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, 'Old', 1, 1)", [WS]);
        await db.run("INSERT INTO user (id, email, workspace_id, created_at) VALUES (?, 'old@example.com', ?, 1)", [USR, WS]);
        await db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 3, 2)", [USR, WS, SWEEP]);
        // A removal the sweep stopped, and one an admin started: neither keeps the account.
        for (const [c, by, stopped] of [["e", SWEEP, 9], ["f", ADMIN, null]] as const) {
          await db.run("INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, 'Old', 1, 1)", [ws(c)]);
          await db.run("INSERT INTO user (id, email, workspace_id, created_at) VALUES (?, ?, ?, 1)", [usr(c), `${c}@example.com`, ws(c)]);
          await db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, stopped_at) VALUES (?, ?, ?, 1, 2, ?)", [usr(c), ws(c), by, stopped]);
        }
        await db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 10, 30, ?, 3, 3, 10)", [WS, SHA]);
        const dump = async () => ({
          workspace: await db.all<Record<string, unknown>>("SELECT * FROM workspace ORDER BY id"),
          account_removal: await db.all<Record<string, unknown>>("SELECT * FROM account_removal"),
          billing_warning: await db.all<Record<string, unknown>>("SELECT * FROM billing_warning"),
        });
        const old = await dump();
        expect(await migrate(db, upTo)).toEqual([NAME]);
        const after = await dump();
        expect(after.workspace.map((r) => r.content_removed_at)).toEqual([null, null, null]);
        expect(after.workspace.map(({ content_removed_at: _, ...rest }) => rest)).toEqual(old.workspace);
        // The sweep's removal still running finishes as a content removal; the stopped one and the admin's stay deletes.
        expect(after.account_removal.map((r) => [r.user_id, r.keeps_account, r.reenable])).toEqual([[USR, 1, 1], [usr("e"), 0, 1], [usr("f"), 0, 1]]);
        expect(after.account_removal.map(({ keeps_account: _, reenable: __, ...rest }) => rest)).toEqual(old.account_removal);
        expect(after.billing_warning).toEqual(old.billing_warning);
        expect(await db.all("SELECT * FROM dormant_warning")).toEqual([]);
        // The version before's statements still run.
        await db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) SELECT ?, ?, ?, 0, 5 WHERE 0", [USR, WS, "usr_" + "0".repeat(24)]);
        await db.run("UPDATE workspace SET name = 'Renamed' WHERE id = ?", [WS]);
        // The rules.
        await expect(db.run("UPDATE workspace SET content_removed_at = 0 WHERE id = ?", [WS])).rejects.toThrow();
        await expect(db.run("UPDATE account_removal SET keeps_account = 2 WHERE user_id = ?", [USR])).rejects.toThrow();
        await expect(db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 10, 1, ?, 3, NULL, 10)", [WS, SHA])).rejects.toThrow();
        await expect(db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES ('ws_x', 10, 365, ?, 3, NULL, 10)", [SHA])).rejects.toThrow();
        for (const stage of [365, 183, 30, 7]) await db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 10, ?, ?, 3, NULL, 10)", [WS, stage, SHA]);
        await expect(db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 10, 7, ?, 4, NULL, 10)", [WS, SHA])).rejects.toThrow();
        await expect(db.run("UPDATE account_removal SET reenable = 2 WHERE user_id = ?", [USR])).rejects.toThrow();
        await db.run("UPDATE workspace SET content_removed_at = 9 WHERE id = ?", [WS]);
        // The guard against an older sweep: a delete it starts within 730 days of the content's removal is refused.
        const DAYS_730 = 730 * 86_400_000;
        await db.run("DELETE FROM account_removal");
        await expect(db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [USR, WS, SWEEP, 9 + DAYS_730 - 1])).rejects.toThrow(/content_kept_account/);
        // Kept-account removals, an admin's delete, and the sweep's own at 730 days pass.
        for (const [by, keeps, at] of [[SWEEP, 1, 10], [ADMIN, 0, 10], [SWEEP, 0, 9 + DAYS_730]] as const) {
          await db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, keeps_account) VALUES (?, ?, ?, 0, ?, ?)", [USR, WS, by, at, keeps]);
          await db.run("DELETE FROM account_removal");
        }
        // A second application stops at its first statement.
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/duplicate column/);
        expect((await db.all<{ at: number }>("SELECT content_removed_at AS at FROM workspace WHERE id = ?", [WS]))[0]!.at).toBe(9);
        // A database never content-removed takes an older sweep's delete as before.
        await db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, 20)", [usr("e"), ws("e"), SWEEP]);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
