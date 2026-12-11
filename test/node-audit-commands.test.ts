// The audit record and the server command (Part 2c of docs/design/admin-edits-design.md; src/node/admin.ts,
// src/audit-view.ts), Node only: the source fences (only the audit writer inserts audit rows, only the
// audit trim deletes them, nothing ever updates one; every server command writes its row or is on a
// short list with its reason), the rows of the commands that left none before (terms publish, monitor
// --forget-safety-copy, mail-check --send-to, r2-check, files-copy), each under the operator's fixed id
// with by "cli", and `audit --admin [--workspace <id>] [--csv]`, every line safe for a terminal and
// every cell inert in a spreadsheet. Nothing leaves 127.0.0.1; no real mail is sent.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { auditStatement } from "../src/audit.ts";
import { auditKeepOf } from "../src/audit-view.ts";
import { OPERATOR_ACTOR } from "../src/jobs.ts";
import { FILES_COPY_STARTED_NOT_RECORDED, recordServerRow, runAdmin, type AdminOptions } from "../src/node/admin.ts";
import { NodeDb } from "../src/node/db.ts";
import { NodeFileStore } from "../src/node/files.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";
import { FakeMailer } from "./fake-mail.ts";
import { startStandIn, type StandIn } from "./node-r2-standin.ts";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const EXAMPLE_TERMS = fileURLToPath(new URL("../docs/terms-example.txt", import.meta.url));
const TWO = { TOURS_HOST: "tours.example.com", APP_HOST: "app.example.com" };
const SMTP = { MAIL_MODE: "smtp", MAIL_FROM: "no-reply@example.com", SMTP_HOST: "mail.example.com", SMTP_PORT: "465", SMTP_USER: "no-reply@example.com", SMTP_PASSWORD: "pw-test-only" };

/**
 * Every server command (a kind of src/node/admin.ts's Parsed) that changes something, and the audit
 * row it writes. The scheduled jobs' commands write the rows of what they do (a warning mail sent, a
 * removal, a low storage mail, the trim's own record) and record each run in the jobs' run record;
 * a dry run changes nothing.
 */
const AUDITED_COMMANDS: Readonly<Record<string, string>> = {
  "first-admin": "first_admin",
  "signin-link": "signin_link_printed",
  "change-email": "email_changed_on_server",
  "mail-check": "mail_check_sent (only with --send-to; without it, it reads the settings and sends nothing)",
  "terms-publish": "terms_published",
  "clear-claim": "billing_warning_claim_cleared",
  "storage-clear-claim": "storage_mail_claim_cleared",
  "audit-hold": "audit_hold_on, audit_hold_off",
  "r2-check": "buckets_checked",
  "monitor-forget": "safety_copy_forgotten",
  "jobs-stop": "jobs_stopped",
  "files-copy": "files_copied (not with --dry-run, which changes nothing)",
  plan: "plan_granted",
  "plan-change": "plan_change_cleared for clear (show only prints, as a read)",
  "billing-sweep": "the rows of what it does: billing_warning_sent, billing_removal_started and the rest of the sweep's (src/billing-sweep.ts)",
  "storage-sweep": "the rows of what it does: storage_mail_sent (src/storage-alert.ts)",
  "audit-trim": "audit_trimmed, whenever it deleted a row (src/audit-trim.ts)",
  monitor: "a scheduled check: it reads, stores its own results in the monitor's notes and mails the operator; it changes nothing of any account or workspace",
  tick: "the scheduled jobs above, each writing its own rows",
};

/** Every server command that only reads, and why it writes no row: reads are not recorded anywhere in the product. */
const READ_ONLY_COMMANDS: Readonly<Record<string, string>> = {
  help: "prints the usage",
  audit: "prints the audit record's last rows",
  "audit-admin": "prints the admin actions of the audit record",
  "terms-list": "lists the versions of the terms",
  "terms-show": "prints one version of the terms",
  "audit-future": "counts the rows dated after the clock",
  "audit-hold-list": "lists the holds",
  "plan-list": "lists the free plans",
};

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A data folder with a migrated database and the setup's workspace, as a running site has it. */
async function site(): Promise<{ dir: string; env: NodeJS.ProcessEnv; workspaceId: string; userId: string }> {
  const dir = mkdtempSync(join(tmpdir(), "dp-audit-cmd-"));
  made.push(dir);
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    await migrate(db, MIGRATIONS);
    const deps: Deps = { db, drafts: NO_FILES, pub: NO_FILES, config: { publicImageBase: "", setupCode: null }, now: () => Date.now() };
    const w = await workspaceStatements(deps, "Acme", "owner@example.com");
    await db.batch([...w.stmts, { sql: "INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, 1)", params: [w.workspaceId] }]);
    return { dir, env: { DATA_DIR: dir, SETUP_CODE: "a-setup-code-for-tests", ...TWO }, workspaceId: w.workspaceId, userId: w.userId };
  } finally {
    db.close();
  }
}
const NO_FILES = { put: async () => {}, get: async () => null, delete: async () => {} };

async function run(env: NodeJS.ProcessEnv, argv: string[], opts: AdminOptions = {}): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, env, (l) => lines.push(l), opts);
  return { code, lines };
}

/** The audit rows of these events in the site's database, oldest first. */
async function rowsOf(dir: string, ...events: string[]): Promise<{ event: string; user_id: string | null; subject: string | null; detail: string | null }[]> {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    return await db.all(`SELECT event, user_id, subject, detail FROM audit WHERE event IN (${events.map(() => "?").join(", ")}) ORDER BY at, id`, events);
  } finally {
    db.close();
  }
}

describe("the fences in the source", () => {
  it("only the audit writer inserts an audit row, only the audit trim deletes one, and nothing updates one", () => {
    const writes: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) {
          const text = readFileSync(p, "utf8");
          for (const m of text.matchAll(/\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+audit\b(?!_)/gi)) writes.push(`${p.slice(SRC.length).replace(/\\/g, "/")}: ${m[1]!.toUpperCase().replace(/\s+/g, " ")}`);
        }
      }
    };
    walk(SRC);
    expect([...new Set(writes)].sort()).toEqual(["audit-trim.ts: DELETE FROM", "audit.ts: INSERT INTO"]);
  });

  it("every server command writes its row or is on the short list of reads with its reason, and nothing else is listed", () => {
    const text = readFileSync(join(SRC, "node/admin.ts"), "utf8");
    const start = text.indexOf("type Parsed =");
    const end = text.indexOf("\n\n", start);
    const kinds = new Set([...text.slice(start, end).matchAll(/kind: "([a-z0-9-]+)"/g)].map((m) => m[1]!));
    for (const m of text.matchAll(/type FilesCopy = \{ kind: "([a-z0-9-]+)"/g)) kinds.add(m[1]!);
    expect([...Object.keys(AUDITED_COMMANDS), ...Object.keys(READ_ONLY_COMMANDS)].sort()).toEqual([...kinds].sort());
  });
});

describe("the rows of the commands that left none before", () => {
  it("terms publish: terms_published, the version as the subject, under the operator", async () => {
    const s = await site();
    const r = await run(s.env, ["terms", "publish", EXAMPLE_TERMS]);
    expect(r.code).toBe(0);
    const rows = await rowsOf(s.dir, "terms_published");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: OPERATOR_ACTOR, detail: '{"by":"cli"}' });
    expect(rows[0]!.subject).toMatch(/^trm_[0-9a-f]{24}$/);
    // The same file again changes nothing and writes nothing.
    expect((await run(s.env, ["terms", "publish", EXAMPLE_TERMS])).code).toBe(1);
    expect(await rowsOf(s.dir, "terms_published")).toHaveLength(1);
  });

  it("monitor --forget-safety-copy: safety_copy_forgotten under the operator", async () => {
    const s = await site();
    expect((await run(s.env, ["monitor", "--forget-safety-copy"])).code).toBe(0);
    expect(await rowsOf(s.dir, "safety_copy_forgotten")).toEqual([{ event: "safety_copy_forgotten", user_id: OPERATOR_ACTOR, subject: null, detail: '{"by":"cli"}' }]);
  });

  it("monitor --forget-safety-copy: the forgetting and its row are one write, so a row that cannot be written leaves the notes as they were (rework B6)", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db.run("INSERT INTO monitor_note (key, value, at) VALUES ('safety:seen', '1', 1), ('safety:marker', '1', 1)");
      // The audit row refused by the database itself, after the notes' delete in the same batch.
      await db.run("CREATE TRIGGER dp_refuse_forgotten BEFORE INSERT ON audit WHEN NEW.event = 'safety_copy_forgotten' BEGIN SELECT RAISE(ABORT, 'refused for the test'); END");
    } finally {
      db.close();
    }
    const r = await run(s.env, ["monitor", "--forget-safety-copy"]).catch((e: unknown) => ({ code: -1, lines: [String(e)] }));
    expect(r.code).not.toBe(0);
    const check = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      expect((await check.all<{ key: string }>("SELECT key FROM monitor_note WHERE key LIKE 'safety:%' ORDER BY key")).map((x) => x.key)).toEqual(["safety:marker", "safety:seen"]);
    } finally {
      check.close();
    }
    expect(await rowsOf(s.dir, "safety_copy_forgotten")).toEqual([]);
  });

  it("recordServerRow says the row was not written when there is no database to write it to, in words true for that (rework B7, round 2 D9)", async () => {
    const entry = { event: "safety_copy_forgotten", userId: OPERATOR_ACTOR, detail: { by: "cli" } } as Parameters<typeof recordServerRow>[2];
    const NOT = "This was not written to the audit record: there is no site database here.";
    for (const env of [{}, { DATA_DIR: "" }, { DATA_DIR: join(tmpdir(), "dp-no-such-data-dir-b7") }]) {
      const lines: string[] = [];
      await recordServerRow(env, null, entry, (l) => lines.push(l));
      expect(lines, JSON.stringify(env)).toEqual([NOT]);
    }
    // A data folder with no db.sqlite in it is the same, and none is made.
    const empty = mkdtempSync(join(tmpdir(), "dp-audit-nodb-"));
    made.push(empty);
    const lines: string[] = [];
    await recordServerRow({ DATA_DIR: empty }, null, entry, (l) => lines.push(l));
    expect(lines).toEqual([NOT]);
    expect(readdirSync(empty)).toEqual([]);
    // A database there but not migrated: said in its own words (rework round 3, F8).
    const bare = mkdtempSync(join(tmpdir(), "dp-audit-bare-"));
    made.push(bare);
    const bareDb = new NodeDb(join(bare, "db.sqlite"));
    bareDb.close();
    const older: string[] = [];
    await recordServerRow({ DATA_DIR: bare }, null, entry, (l) => older.push(l));
    expect(older).toEqual(["This was not written to the audit record: the site's database is from an older version."]);
    // With the database there, the row is written and nothing is said.
    const s = await site();
    const quiet: string[] = [];
    await recordServerRow(s.env, null, entry, (l) => quiet.push(l));
    expect(quiet).toEqual([]);
    expect(await rowsOf(s.dir, "safety_copy_forgotten")).toHaveLength(1);
  });

  it("mail-check --send-to: mail_check_sent with whether the mail server took it, never the address; without --send-to nothing", async () => {
    const s = await site();
    const mailer = new FakeMailer();
    expect((await run({ ...s.env, ...SMTP }, ["mail-check"], { makeMailer: () => mailer })).code).toBe(0);
    expect(await rowsOf(s.dir, "mail_check_sent")).toEqual([]);
    expect((await run({ ...s.env, ...SMTP }, ["mail-check", "--send-to", "ada@example.com"], { makeMailer: () => mailer })).code).toBe(0);
    const refusing = { send: async () => { throw new Error("refused"); } };
    expect((await run({ ...s.env, ...SMTP }, ["mail-check", "--send-to", "ada@example.com"], { makeMailer: () => refusing as unknown as FakeMailer })).code).toBe(1);
    const rows = await rowsOf(s.dir, "mail_check_sent");
    expect(rows.map((r) => [r.user_id, r.detail])).toEqual([[OPERATOR_ACTOR, '{"by":"cli","taken":1}'], [OPERATOR_ACTOR, '{"by":"cli","taken":0}']]);
    expect(JSON.stringify(rows)).not.toContain("ada@");
  });
});

describe("r2-check and files-copy", () => {
  let st: StandIn;
  let n = 0;
  beforeAll(async () => {
    st = await startStandIn();
  });
  afterAll(async () => {
    await st.close();
  });
  const r2 = { r2: { endpoint: "", retryPausesMs: [], timeoutMs: 3000 } };

  it("r2-check: buckets_checked with its verdict; files-copy: files_copied with its counts and remove_extra, never with --dry-run", async () => {
    const s = await site();
    n += 1;
    st.createBucket(`audit-private-${n}`);
    st.createBucket(`audit-public-${n}`);
    const env = { ...s.env, R2_ACCOUNT_ID: st.accountId, R2_ACCESS_KEY_ID: st.accessKeyId, R2_SECRET_ACCESS_KEY: st.secret, R2_PRIVATE_BUCKET: `audit-private-${n}`, R2_PUBLIC_BUCKET: `audit-public-${n}` };
    const opts = { r2: { ...r2.r2, endpoint: st.url } };
    mkdirSync(join(s.dir, "drafts"), { recursive: true });
    mkdirSync(join(s.dir, "public"), { recursive: true });
    await new NodeFileStore(join(s.dir, "drafts")).put("u/up1/step-001.png", new TextEncoder().encode("draft"), { contentType: "image/png" });
    expect((await run(env, ["r2-check"], opts)).code).toBe(0);
    expect((await rowsOf(s.dir, "buckets_checked")).map((r) => [r.user_id, r.detail])).toEqual([[OPERATOR_ACTOR, '{"by":"cli","passed":1}']]);
    expect((await run(env, ["files-copy", "--from", "disk", "--to", "r2", "--app-is-stopped", "--dry-run"], opts)).code).toBe(0);
    expect(await rowsOf(s.dir, "files_copied")).toEqual([]);
    expect((await run(env, ["files-copy", "--from", "disk", "--to", "r2", "--app-is-stopped"], opts)).code).toBe(0);
    expect((await rowsOf(s.dir, "files_copied")).map((r) => [r.user_id, JSON.parse(r.detail!)])).toEqual([[OPERATOR_ACTOR, { by: "cli", from: "disk", to: "r2", copied: 1, removed: 0, failed: 0, remove_extra: 0 }]]);
    // An extra file at the destination, removed on purpose: the row says it removed.
    st.buckets.get(`audit-private-${n}`)!.set("u/up9/step-001.png", { body: Buffer.from("extra"), contentType: "image/png", cacheControl: null, etag: "\"e1\"" });
    expect((await run(env, ["files-copy", "--from", "disk", "--to", "r2", "--app-is-stopped", "--remove-extra", "--expect-extra", "1"], opts)).code).toBe(0);
    expect(JSON.parse((await rowsOf(s.dir, "files_copied"))[1]!.detail!)).toMatchObject({ removed: 1, remove_extra: 1 });
    // Each real copy wrote its started row first (0.1.119), the dry run none: two started rows, each before its result.
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      const both = await db.all<{ event: string; detail: string }>("SELECT event, detail FROM audit WHERE event IN ('action_started', 'files_copied') ORDER BY seq");
      expect(both.map((r) => [r.event, r.event === "action_started" ? JSON.parse(r.detail) : null])).toEqual([
        ["action_started", { action: "files_copy", by: "cli", from: "disk", to: "r2", remove_extra: 0 }],
        ["files_copied", null],
        ["action_started", { action: "files_copy", by: "cli", from: "disk", to: "r2", remove_extra: 1 }],
        ["files_copied", null],
      ]);
    } finally {
      db.close();
    }
    // The started row cannot be written (a trigger refuses it here), the result row can: the copy IS recorded, so the line
    // never says it was not; its own fixed line says only the started row is missing, once, after the copy.
    const db2 = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db2.run("CREATE TRIGGER test_refuse_started BEFORE INSERT ON audit WHEN NEW.event = 'action_started' BEGIN SELECT RAISE(ABORT, 'refused'); END");
    } finally {
      db2.close();
    }
    const refused = await run(env, ["files-copy", "--from", "disk", "--to", "r2", "--app-is-stopped"], opts);
    expect(refused.code).toBe(0);
    expect(refused.lines.filter((l) => l.startsWith("This was not written to the audit record"))).toEqual([]);
    expect(refused.lines.filter((l) => l.includes("audit record"))).toEqual([FILES_COPY_STARTED_NOT_RECORDED]);
    expect((await rowsOf(s.dir, "files_copied")).length).toBe(3);
    // Said where the result row's line goes, after the copy and before the verdict.
    expect(refused.lines.indexOf(FILES_COPY_STARTED_NOT_RECORDED)).toBe(refused.lines.length - 2);
  });
});

describe("what the record says about how long it keeps rows", () => {
  const keepOf = async (dir: string) => {
    const db = new NodeDb(join(dir, "db.sqlite"));
    try {
      return await auditKeepOf({ db });
    } finally {
      db.close();
    }
  };

  it("the periods only when a run could delete and counted them; otherwise both null, before any run, with the trim off and with a setting it could not use: the record never says none are deleted (rework round 3, F4)", async () => {
    const s = await site();
    // No run yet: the first may delete if AUDIT_TRIM is on, so only the first sentence (rework round 2, D3).
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
    expect((await run(s.env, ["audit-trim"])).code).toBe(0);
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
    expect((await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: "400" }, ["audit-trim"])).code).toBe(0);
    expect(await keepOf(s.dir)).toEqual({ keep_days: 400, admin_keep_days: 2555 });
    // A dry run with it on says nothing new.
    expect((await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: "500" }, ["audit-trim", "--dry-run"])).code).toBe(0);
    expect(await keepOf(s.dir)).toEqual({ keep_days: 400, admin_keep_days: 2555 });
    // A run that could not use a setting, when nothing was ever deleted: none deleted is still true.
    expect((await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_ADMIN_KEEP_DAYS: "forever" }, ["audit-trim"])).code).toBe(1);
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
  });

  it("once a run deleted rows, a later run that is off or cannot use a setting never says none are deleted: only the first sentence", async () => {
    const s = await site();
    // A row older than 400 days, so the on-run deletes it.
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES ('aud_old', 1000, 'signin', NULL, NULL, NULL, NULL)", []);
    } finally {
      db.close();
    }
    const deleting = await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: "400" }, ["audit-trim", "--allow-large"]);
    expect(deleting.code, deleting.lines.join(" / ")).toBe(0);
    expect(await keepOf(s.dir)).toEqual({ keep_days: 400, admin_keep_days: 2555 });
    expect((await run(s.env, ["audit-trim"])).code).toBe(0);
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
    expect((await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_ADMIN_KEEP_DAYS: "forever" }, ["audit-trim"])).code).toBe(1);
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
    // The trim's own row of what it deleted says so even after the run record is gone.
    const db2 = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db2.run("DELETE FROM job_history", []);
    } finally {
      db2.close();
    }
    expect(await keepOf(s.dir)).toEqual({ keep_days: null, admin_keep_days: null });
  });
});

describe("audit --admin", () => {
  it("prints the admin actions oldest first, safe for a terminal; --workspace keeps one workspace's; --csv makes every cell inert", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      const deps: Deps = { db, drafts: NO_FILES, pub: NO_FILES, config: { publicImageBase: "", setupCode: null }, now: () => 1_000 };
      // A name with characters a terminal would act on cannot be recorded (the name rule refuses them); one that a spreadsheet would read as a formula can.
      await db.batch([auditStatement(deps, { event: "workspace_renamed", userId: s.userId, workspaceId: s.workspaceId, subject: s.workspaceId, detail: { before: "Acme", after: "=cmd|' /C calc'!A0", actor: null } })]);
      deps.now = () => 2_000;
      await db.batch([auditStatement(deps, { event: "signin", userId: s.userId, workspaceId: s.workspaceId, subject: null })]);
      deps.now = () => 3_000;
      await db.batch([auditStatement(deps, { event: "audit_hold_on", workspaceId: "ws_" + "1".repeat(24) })]);
    } finally {
      db.close();
    }
    const plain = await run(s.env, ["audit", "--admin"]);
    expect(plain.code).toBe(0);
    const ours = plain.lines.filter((l) => l.includes("workspace_renamed") || l.includes("audit_hold_on") || l.includes("signin"));
    expect(ours.map((l) => l.split("  ")[1])).toEqual(["workspace_renamed", "audit_hold_on"]);
    expect(ours[0]).toContain('"after":"=cmd|\' /C calc\'!A0"');
    expect(ours[1]).toContain("by=server");
    const one = await run(s.env, ["audit", "--workspace", s.workspaceId, "--admin"]);
    expect(one.lines.some((l) => l.includes("audit_hold_on"))).toBe(false);
    const csv = await run(s.env, ["audit", "--admin", "--csv", "--workspace", s.workspaceId]);
    expect(csv.lines[0]).toBe("entry,time_utc,event,admin_action,who,who_username,who_is_admin,account_id,workspace_id,subject,detail");
    const renamed = csv.lines.find((l) => l.includes("workspace_renamed"))!;
    expect(/^"[0-9]+","1970-01-01T00:00:01.000Z","workspace_renamed","yes"/.test(renamed), renamed).toBe(true);
    // Each cell is quoted; the detail cell starts with a brace, so nothing in it runs.
    for (const cell of renamed.match(/"(?:[^"]|"")*"/g)!) expect(/^"['{0-9a-zA-Z]|^""$/.test(cell), cell).toBe(true);
    // Arguments it does not take: the usage, exit 2.
    for (const argv of [["audit", "--admin", "--admin"], ["audit", "--admin", "--workspace", "ws_1"], ["audit", "--admin", "--last", "5"], ["audit", "--csv"]]) expect((await run(s.env, argv)).code, argv.join(" ")).toBe(2);
  });

  it("says so when the record holds no admin action", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db.run("DELETE FROM audit");
    } finally {
      db.close();
    }
    expect((await run(s.env, ["audit", "--admin"])).lines).toEqual(["The audit record holds no admin action."]);
    expect((await run(s.env, ["audit", "--admin", "--csv"])).lines).toEqual(["entry,time_utc,event,admin_action,who,who_username,who_is_admin,account_id,workspace_id,subject,detail"]);
  });
});
