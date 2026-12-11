// The server command's monitor (src/node/admin.ts, src/monitor.ts), run in this process on a
// database file in a scratch folder, as `cpanel.sh admin monitor` runs it from cron: its lines,
// OPERATOR_MAIL_TO, the database before migration 0028, the record of every send at the mail
// adapter's boundary, and the sweeps' note of when they ran. Node only. No mail is sent: the fake
// mailer is handed in.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { recordingMailer } from "../src/mail-record.ts";
import { BUSY_MARK, UNRECORDED_MARK, busyRuns, runAdmin, unrecordedGate } from "../src/node/admin.ts";
import { NODE_SETTINGS, OPERATOR_MAIL_PROBLEM, operatorMailFromEnv } from "../src/node/config.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import { FakeMailer } from "./fake-mail.ts";
import { SmtpError } from "../src/node/smtp.ts";
import { answerFor, failureOf } from "../src/node/mail-thread.ts";
import { AFTER_0043 } from "./migration-names.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const BASE_ENV = { SETUP_CODE: "made-up-setup-code-0123456789abcdef", SITE_HOST: "app.example.test" };
const SMTP = { MAIL_MODE: "smtp", MAIL_FROM: "no-reply@example.test", SMTP_HOST: "mail.example.test", SMTP_PORT: "465", SMTP_USER: "no-reply@example.test", SMTP_PASSWORD: "made-up-password" };
const OPS = "ops@example.test";
const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-23T09:00:00Z");

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A data folder with a migrated database (all migrations, or those `keep` takes). */
async function site(keep: (name: string) => boolean = () => true) {
  const dir = mkdtempSync(join(tmpdir(), "demo-platform-test-monitor-"));
  made.push(dir);
  const db = new NodeDb(join(dir, "db.sqlite"));
  if (keep("0028_monitor.sql")) {
    await migrate(db, MIGRATIONS_DIR);
  } else {
    const some = join(dir, "migrations");
    const { mkdirSync, copyFileSync, readdirSync } = await import("node:fs");
    mkdirSync(some);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && keep(f)) copyFileSync(join(MIGRATIONS_DIR, f), join(some, f));
    await migrate(db, some);
  }
  db.close();
  return { dir, env: { DATA_DIR: dir, ...BASE_ENV } as NodeJS.ProcessEnv };
}

async function run(env: NodeJS.ProcessEnv, argv: string[], now = T0, mail = new FakeMailer()) {
  const lines: string[] = [];
  const code = await runAdmin(argv, env, (line) => lines.push(line), { makeMailer: () => mail, now: () => now });
  return { code, lines, mail };
}

function rowsOf(dir: string, sql: string) {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    return db.raw.prepare(sql).all();
  } finally {
    db.close();
  }
}

describe("monitor", () => {
  it("is in the usage, takes no option, and says the database is older before migration 0028", async () => {
    const s = await site();
    const help = (await run(s.env, ["--help"])).lines.join("\n");
    expect(help).toContain("  monitor [--force]\n      Run the monitor's checks once");
    expect((await run(s.env, ["monitor", "--now"])).code).toBe(2);
    const old = await site((n) => n < "0028");
    const r = await run(old.env, ["monitor"]);
    expect(r).toMatchObject({ code: 1, lines: ["The database is from an older version. Update the site first."] });
  });

  it("with mail on and OPERATOR_MAIL_TO set: one line per check, the operator mailed, and never the address in a line", async () => {
    const s = await site();
    const env = { ...s.env, ...SMTP, OPERATOR_MAIL_TO: OPS };
    const first = await run(env, ["monitor"]);
    expect(first.code).toBe(0);
    expect(first.lines).toEqual([
      "Monitor run done.",
      "safety-copy (urgent): ok, not set up",
      "restore-test (urgent): ok, not set up",
      "timer-jobs (urgent): ok, every timer job ran in time",
      "outgoing-mail (urgent): ok, no mail was sent yet",
      "billing-prices (urgent): ok, billing is off",
      "kept-past-time (urgent): ok, nothing is kept past its time",
      "monitor (urgent): ok, the monitor ran in full",
      "sign-up-digest (info): ok, nothing to report for 22 Nov 2026",
      "Monitor mails sent: 0. Not sent, tried again next run: 0.",
    ]);
    // Three hours later: the monitor did not run in between, which is said and mailed at once.
    const later = await run(env, ["monitor"], T0 + 3 * HOUR);
    expect(later.lines).toContain("timer-jobs (urgent): failed, The monitor did not run from 23 Nov 2026 09:00 UTC to 23 Nov 2026 12:00 UTC.");
    expect(later.mail.sent.map((m) => [m.to, m.subject])).toEqual([[OPS, "Mythicshot timer jobs: needs a look"]]);
    expect(later.lines.join("\n")).not.toContain("example.test");
    // The monitor's own send that went is noted as tried, with its time only; with no alarm on record it clears nothing.
    expect(rowsOf(s.dir, "SELECT * FROM mail_outcome")).toEqual([{ id: 1, last_tried_at: T0 + 3 * HOUR, last_ok_at: null, last_failed_at: null, failed_in_a_row: 0 }]);
  });

  it("without OPERATOR_MAIL_TO, or with one that is not an address, records and mails nothing, in one line without the value", async () => {
    const s = await site();
    const none = await run({ ...s.env, ...SMTP }, ["monitor"]);
    expect(none.lines).toContain("No operator address is set (OPERATOR_MAIL_TO), so no monitor mail was sent.");
    const bad = await run({ ...s.env, ...SMTP, OPERATOR_MAIL_TO: "ops at example" }, ["monitor"], T0 + 3 * HOUR);
    expect(bad.lines[0]).toBe(OPERATOR_MAIL_PROBLEM);
    expect(bad.lines.join("\n")).not.toContain("ops at example");
    expect(bad.mail.sent).toEqual([]);
    expect(rowsOf(s.dir, "SELECT result FROM monitor_check WHERE name = 'timer-jobs'")).toEqual([{ result: "failed" }]);
    expect(operatorMailFromEnv({ OPERATOR_MAIL_TO: "  Ops@Example.test " })).toEqual({ to: OPS, problem: null });
    expect(operatorMailFromEnv({})).toEqual({ to: null, problem: null });
    expect(NODE_SETTINGS).toContain("OPERATOR_MAIL_TO");
  });

  it("a send that fails is recorded at the mail adapter's boundary, passed on unchanged, and three in a row fail the outgoing-mail check", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    let t = T0;
    const fake = new FakeMailer();
    const mailer = recordingMailer(fake, db, () => t);
    const err = Object.assign(new Error("down"), { bodyWritten: false });
    const failing = recordingMailer({ send: () => Promise.reject(err) }, db, () => t);
    try {
      await mailer.send({ to: "someone@example.test", subject: "Hello", text: "secret words\n" });
      for (let i = 0; i < 3; i++) {
        t += 1000;
        await expect(failing.send({ to: "someone@example.test", subject: "Hello", text: "secret words\n" })).rejects.toBe(err);
      }
    } finally {
      db.close();
    }
    const stored = JSON.stringify(rowsOf(s.dir, "SELECT * FROM mail_outcome"));
    expect(stored).toBe(JSON.stringify([{ id: 1, last_tried_at: T0 + 3000, last_ok_at: T0, last_failed_at: T0 + 3000, failed_in_a_row: 3 }]));
    expect(stored).not.toContain("someone");
    const r = await run({ ...s.env, ...SMTP, OPERATOR_MAIL_TO: OPS }, ["monitor"], T0 + HOUR);
    expect(r.lines).toContain("outgoing-mail (urgent): failed, The last 3 mails the site tried to send all failed. The last one failed at 23 Nov 2026 09:00 UTC.");
    // The alert itself is tried and the fake takes it; with the site's failures an hour old that proves nothing yet: the count stands.
    expect(r.mail.sent.map((m) => m.subject)).toEqual(["Mythicshot outgoing mail: needs a look"]);
    expect(rowsOf(s.dir, "SELECT failed_in_a_row, last_ok_at FROM mail_outcome")).toEqual([{ failed_in_a_row: 3, last_ok_at: T0 }]);
    // A monitor's own mail that fails never counts against the site's mail.
    const refusing = new FakeMailer();
    refusing.failNext();
    const db2 = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db2.run("UPDATE mail_outcome SET failed_in_a_row = 3, last_failed_at = ?", [T0 + HOUR]);
    } finally {
      db2.close();
    }
    const again = await run({ ...s.env, ...SMTP, OPERATOR_MAIL_TO: OPS }, ["monitor"], T0 + 26 * HOUR, refusing);
    expect(again.lines.find((l) => l.startsWith("Monitor mails sent:"))).toMatch(/Not sent, tried again next run: 1\.$/);
    // The failed one did not count (it would be 4); the monitor's other mail of the run went, and proves mail works.
    expect(rowsOf(s.dir, "SELECT failed_in_a_row FROM mail_outcome")).toEqual([{ failed_in_a_row: 0 }]);
    // A recorder on a database without the table changes nothing of the send.
    const old = await site((n) => n < "0028");
    const oldDb = new NodeDb(join(old.dir, "db.sqlite"));
    try {
      await recordingMailer(fake, oldDb, () => t).send({ to: OPS, subject: "s", text: "t\n" });
    } finally {
      oldDb.close();
    }
  });

  it("the sweep commands note when they ran, and wrap their mailer in the record", async () => {
    const s = await site();
    expect((await run({ ...s.env, ...SMTP }, ["storage-sweep"])).code).toBe(0);
    const rows = rowsOf(s.dir, "SELECT job FROM job_run") as { job: string }[];
    expect(rows.map((r) => r.job)).toEqual(["storage-sweep"]);
    // Without mail the storage sweep does nothing, and notes nothing.
    const t = await site();
    await run(t.env, ["storage-sweep"]);
    expect(rowsOf(t.dir, "SELECT job FROM job_run")).toEqual([]);
  });

  it("app.cjs, the stack files and the README name the setting", () => {
    for (const f of ["../deploy/cpanel/app.cjs", "../deploy/install.sh", "../deploy/tunnel/docker-compose.yml", "../README.md", "../wrangler.jsonc"]) {
      expect(readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8"), f).toContain("OPERATOR_MAIL_TO");
    }
  });
});

describe("where a send failed, for the record only", () => {
  it("the SMTP error says how far it came; the reason and bodyWritten are what they were; the mail thread carries it only when known", () => {
    expect(new SmtpError("refused").failedAt).toBeNull();
    const rcpt = new SmtpError("refused", false, "recipient");
    expect([rcpt.reason, rcpt.bodyWritten, rcpt.failedAt, rcpt.message]).toEqual(["refused", false, "recipient", "smtp: refused"]);
    expect(answerFor(1, new SmtpError("connect"))).toEqual({ id: 1, ok: false, reason: "connect", bodyWritten: false });
    expect(answerFor(2, rcpt)).toEqual({ id: 2, ok: false, reason: "refused", bodyWritten: false, failedAt: "recipient" });
    expect(failureOf({ id: 2, ok: false, reason: "refused", bodyWritten: false, failedAt: "recipient" })?.failedAt).toBe("recipient");
    expect(failureOf({ id: 2, ok: false, reason: "refused", bodyWritten: false, failedAt: "queue" })?.failedAt).toBe("queue");
    expect(failureOf({ id: 3, ok: false, reason: "auth", bodyWritten: false, failedAt: "nonsense" })?.failedAt).toBeNull();
    expect(failureOf({ id: 3, ok: false, reason: "auth", bodyWritten: false })?.failedAt).toBeNull();
  });

  it("a refused recipient and a mail refused before any connection are tried, not failures; three that could not complete are", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      for (const err of [new SmtpError("refused", false, "recipient"), new SmtpError("refused", false, "check"), new SmtpError("refused", false, "recipient")]) {
        await expect(recordingMailer({ send: () => Promise.reject(err) }, db, () => T0).send({ to: OPS, subject: "s", text: "t\n" })).rejects.toBe(err);
      }
      expect(await db.all("SELECT * FROM mail_outcome")).toEqual([{ id: 1, last_tried_at: T0, last_ok_at: null, last_failed_at: null, failed_in_a_row: 0 }]);
      for (const err of [new SmtpError("connect"), new SmtpError("auth"), new SmtpError("refused", true)]) {
        await recordingMailer({ send: () => Promise.reject(err) }, db, () => T0 + 1).send({ to: OPS, subject: "s", text: "t\n" }).catch(() => {});
      }
      expect(await db.first("SELECT failed_in_a_row FROM mail_outcome")).toEqual({ failed_in_a_row: 3 });
    } finally {
      db.close();
    }
  });
});

describe("monitor --forget-safety-copy", () => {
  it("clears what the monitor remembers of the safety copy, in one line, and is in the usage", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db.run("INSERT INTO monitor_note (key, value, at) VALUES ('safety:seen', '1', 1), ('safety:marker', '1', 1), ('pass:private:2026-11-20', '1', 1), ('first-run', '1', 1)");
    } finally {
      db.close();
    }
    const help = (await run(s.env, ["--help"])).lines.join("\n");
    expect(help).toContain("  monitor --forget-safety-copy\n");
    const r = await run(s.env, ["monitor", "--forget-safety-copy"]);
    expect(r).toMatchObject({ code: 0, lines: ['The monitor forgot the safety copy: it says "not set up" for it until a status file or its install marker is seen again.'] });
    expect(rowsOf(s.dir, "SELECT key FROM monitor_note ORDER BY key")).toEqual([{ key: "first-run" }]);
    expect((await run(s.env, ["monitor", "--forget-safety-copy", "now"])).code).toBe(2);
    // While a run holds the lock it changes nothing.
    const held = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await held.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', 'run', ?), ('safety:seen', '1', 1)", [T0 + 60_000]);
    } finally {
      held.close();
    }
    const busy = await run(s.env, ["monitor", "--forget-safety-copy"]);
    expect(busy).toMatchObject({ code: 1, lines: ["The monitor is running just now. Nothing was changed; run this again in a minute."] });
    expect(rowsOf(s.dir, "SELECT key FROM monitor_note WHERE key = 'safety:seen'")).toEqual([{ key: "safety:seen" }]);
  });
});

describe("the count of busy runs in the data folder", () => {
  it("one or two busy runs are silent, the third in a row alarms, so do two over two hours apart; a run that got the lock clears it", async () => {
    const s = await site();
    const b = busyRuns(s.dir);
    expect(await b.busy(T0)).toBe(false);
    expect(await b.busy(T0 + HOUR)).toBe(false);
    expect(readFileSync(join(s.dir, BUSY_MARK), "utf8")).toBe(`2 ${T0}\n`);
    expect(await b.busy(T0 + HOUR + 1)).toBe(true);
    await b.reset();
    expect(await b.busy(T0 + 5 * HOUR)).toBe(false);
    expect(await b.busy(T0 + 7 * HOUR)).toBe(true);
    await b.reset();
    // A folder the count cannot be written to: it cannot count, so the run alarms rather than stay silent for good.
    expect(await busyRuns(join(s.dir, "no-such-folder")).busy(T0)).toBe(true);
  });
});

describe("the hourly bound on the monitor's unrecorded mail", () => {
  it("a mark in the data folder: yes and written when there is none or it is an hour old; no within the hour; yes when it cannot be written", async () => {
    const s = await site();
    expect(await unrecordedGate(s.dir, T0)).toBe(true);
    expect(readFileSync(join(s.dir, UNRECORDED_MARK), "utf8")).toBe(`${T0}
`);
    expect(await unrecordedGate(s.dir, T0 + HOUR - 1)).toBe(false);
    expect(await unrecordedGate(s.dir, T0 + HOUR)).toBe(true);
    // A folder the mark cannot be written to: the mail may still go (the run itself sends it once at most).
    expect(await unrecordedGate(join(s.dir, "no-such-folder"), T0)).toBe(true);
  });
});

describe("migration 0028 on an install of 0.1.73", () => {
  it("adds the monitor's tables and changes no row; a second application stops at its first statement", async () => {
    const s = await site((n) => n < "0028");
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Old', 1)", ["ws_" + "a".repeat(24)]);
      const before = await db.all("SELECT * FROM workspace");
      // 0029 (0.1.78, the audit holds), 0030 (the Personal plan), 0031 (the credit line's switch), 0032 (the brand), 0033 (the own stamp), 0034 (the record of upload addresses) and 0035 (the own stamp's shape) follow it.
      expect(await migrate(db, MIGRATIONS_DIR)).toEqual(["0028_monitor.sql", "0029_audit_hold.sql", "0030_personal_plan.sql", "0031_credit_line.sql", "0032_brand.sql", "0033_brand_stamp.sql", "0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
      // 0030 and 0031 each add one nullable column (the Personal plan's mark, the credit line's switch): every column of before is as it was, the new ones null.
      // The brand's nine columns (migration 0032, src/workspace-brand.ts) are null on every row too, and the own stamp's shape (0035) its default, 'pill'. So is the trial end of open sign-up (0043).
      const withoutBrand = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k, v]) => !(k.startsWith("brand_") && (k === "brand_stamp_shape" ? expect(v, k).toBe("pill") : expect(v, k).toBeNull(), true)) && !((/^subscription_(?:price_id|product_id|amount|currency|interval|price_checked_at)$/.test(k) || k === "content_removed_at" || k === "granted_plan" || k === "granted_until" || k === "granted_at" || k === "plan_change") && (expect(v, k).toBeNull(), true))));
      expect((await db.all<Record<string, unknown>>("SELECT * FROM workspace")).map(({ subscription_plan_personal, credit_line_off, trial_ends_at, ...rest }) => (expect(subscription_plan_personal).toBeNull(), expect(credit_line_off).toBeNull(), expect(trial_ends_at).toBeNull(), withoutBrand(rest)))).toEqual(before);
      for (const t of ["monitor_check", "monitor_history", "monitor_alert", "monitor_mail", "monitor_note", "job_run", "mail_outcome"]) expect(await db.all(`SELECT * FROM ${t}`), t).toEqual([]);
      const sql = readFileSync(join(MIGRATIONS_DIR, "0028_monitor.sql"), "utf8");
      expect(() => db.transaction(() => db.raw.exec(sql))).toThrow(/already exists/);
      const plain = sql.split("\n").filter((l) => !l.trimStart().startsWith("--")).join("\n");
      expect(plain).not.toMatch(/\b(DROP|RENAME|DELETE|UPDATE|INSERT|ALTER)\b/i);
      expect(plain).not.toMatch(/REFERENCES/);
      // The shapes: what the monitor never writes is refused.
      for (const bad of [
        "INSERT INTO job_run (job, last_ran_at) VALUES ('Backup Job', 1)",
        "INSERT INTO mail_outcome (id, failed_in_a_row) VALUES (2, 0)",
        "INSERT INTO monitor_mail (key, failures) VALUES ('digest:ops@example.test', 0)",
        "INSERT INTO monitor_check (name, level, interval_ms, result, text, at, since, logged_at) VALUES ('x', 'loud', 1, 'ok', 't', 1, 1, 1)",
      ]) {
        await expect(db.run(bad), bad).rejects.toThrow(/constraint failed/);
      }
    } finally {
      db.close();
    }
  });
});
