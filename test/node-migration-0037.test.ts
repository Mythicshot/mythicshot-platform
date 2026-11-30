// Migration 0037 (the scheduled jobs, Plan 7c, src/jobs.ts) on a database at 0034, which has a
// workspace with an account and the monitor's record of the timer jobs (Node only: the shared harness
// always applies every migration to an empty database). Three new tables and the schedule's five rows
// of the Plan 7c defaults: every existing row keeps what it had, the version before still runs beside
// it (it never names the tables, which is the roll back), and a second application stops at its first
// statement. What each column refuses is pinned in test/jobs.test.ts on both configurations.
import { copyFile, mkdir, mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { JOB_DEFAULTS, SCHEDULED_JOBS } from "../src/jobs.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0037_jobs.sql";
const WS = "ws_" + "a".repeat(24);
const USR = "usr_" + "b".repeat(24);

describe("migration 0037 on an install at 0034", () => {
  it("adds the three tables and the schedule's five rows, changes no row, and lets the version before run on beside it", async () => {
    const root = await mkdtemp(join(tmpdir(), "demo-platform-migrate-"));
    const before = join(root, "before");
    const upTo = join(root, "upto");
    await mkdir(before);
    await mkdir(upTo);
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    const at = files.indexOf(NAME);
    expect(files[at - 1]).toBe("0036_direct_checking.sql");
    for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
    for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
    const db = new NodeDb(join(root, "db.sqlite"));
    try {
      expect(await migrate(db, before)).toEqual(files.slice(0, at));
      await db.run("INSERT INTO workspace (id, name, created_at, storage_allowance_bytes) VALUES (?, 'Old', 1, 1000)", [WS]);
      await db.run("INSERT INTO user (id, workspace_id, email, created_at, status, is_admin) VALUES (?, ?, 'a@example.com', 1, 'active', 1)", [USR, WS]);
      await db.run("INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", [WS, USR]);
      await db.run("INSERT INTO job_run (job, last_ran_at, last_ended_at) VALUES ('billing-sweep', 5, 6)");
      const tables = async () => (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")).map((r) => r.name);
      const dump = async () => {
        const out: Record<string, unknown[]> = {};
        for (const t of await tables()) out[t] = await db.all(`SELECT * FROM "${t}" ORDER BY rowid`);
        return out;
      };
      const old = await dump();

      expect(await migrate(db, upTo)).toEqual([NAME]);
      const after = await dump();
      expect(after.job_schedule).toEqual(
        SCHEDULED_JOBS.map((job) => ({ job, enabled: 1, every_minutes: JOB_DEFAULTS[job].every, at_minute: JOB_DEFAULTS[job].at, changed_by: null, changed_at: null, paused_at: null, paused_by: null, claimed_slot: null, running_since: null, run_queued_at: null, run_queued_by: null, trial_queued_at: null, trial_queued_by: null })),
      );
      expect([after.job_history, after.job_tick]).toEqual([[], []]);
      for (const t of ["job_schedule", "job_history", "job_tick"]) delete after[t];
      expect(after).toEqual(old);
      expect((await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'job_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name)).toEqual(["job_history_by_job"]);

      // Rows of this version, then the version before goes on: it never names the tables, and its
      // account delete is not held by a row that names the admin (no reference).
      await db.run("UPDATE job_schedule SET enabled = 0, changed_by = ?, changed_at = 7 WHERE job = 'audit-trim'", [USR]);
      await db.run("INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES ('monitor', 8, 9, 'ok', 'timer', '{\"checks\":4}')");
      await db.batch([
        { sql: "DELETE FROM membership WHERE user_id = ? AND workspace_id = ?", params: [USR, WS] },
        { sql: "DELETE FROM user WHERE id = ?", params: [USR] },
        { sql: "DELETE FROM workspace WHERE id = ?", params: [WS] },
      ]);
      expect((await db.first<{ changed_by: string }>("SELECT changed_by FROM job_schedule WHERE job = 'audit-trim'"))!.changed_by).toBe(USR);
      expect(await migrate(db, upTo)).toEqual([]);

      const sql = await readFile(join(MIGRATIONS_DIR, NAME), "utf8");
      const settled = await dump();
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/already exists/);
      expect(await dump()).toEqual(settled);
    } finally {
      db.close();
    }
  });

  it("is plain and additive: three CREATE TABLE, one index, the schedule's rows, and nothing else", async () => {
    const sql = (await readFile(join(MIGRATIONS_DIR, NAME), "utf8"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("--"))
      .join("\n");
    expect(sql).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|ALTER|TRIGGER|VIEW)\b/i);
    expect([...sql.matchAll(/\bCREATE TABLE\b/g)]).toHaveLength(3);
    expect([...sql.matchAll(/\bCREATE (?:UNIQUE )?INDEX\b/g)]).toHaveLength(1);
    expect([...sql.matchAll(/\bINSERT INTO (\w+)/g)].map((m) => m[1])).toEqual(["job_schedule"]);
    expect(sql).not.toMatch(/REFERENCES/);
  });
});
