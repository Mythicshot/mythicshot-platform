// A record of how the site's mails go (migration 0028, `mail_outcome`), kept at the mail
// adapter's boundary: the mailer the Node target hands the app and its admin commands is
// wrapped here, so every real send, whoever asked for it, counts. The monitor's outgoing-mail
// check reads it (src/monitor-checks.ts). No platform API.
//
// Only times and a count are stored: never the recipient, the subject or the text, and nothing
// of an error. Recording never changes a send: the mail goes, or fails, exactly as it would
// without the record, and a record that cannot be written is left out.
import type { Mail, Mailer } from "./mail.ts";
import type { Db } from "./ports.ts";

/** The statement that records one send's outcome at `at`. */
export function mailOutcomeStatement(ok: boolean, at: number): { sql: string; params: number[] } {
  return ok
    ? {
        sql: "INSERT INTO mail_outcome (id, last_ok_at, last_failed_at, failed_in_a_row) VALUES (1, ?, NULL, 0) ON CONFLICT (id) DO UPDATE SET last_ok_at = excluded.last_ok_at, failed_in_a_row = 0",
        params: [at],
      }
    : {
        sql: "INSERT INTO mail_outcome (id, last_ok_at, last_failed_at, failed_in_a_row) VALUES (1, NULL, ?, 1) ON CONFLICT (id) DO UPDATE SET last_failed_at = excluded.last_failed_at, failed_in_a_row = mail_outcome.failed_in_a_row + 1",
        params: [at],
      };
}

async function record(db: Pick<Db, "run">, ok: boolean, at: number): Promise<void> {
  try {
    const s = mailOutcomeStatement(ok, at);
    await db.run(s.sql, s.params);
  } catch {
    // A record that cannot be written (a database before migration 0028, a busy one) is left out.
  }
}

/**
 * `mailer`, with every send's outcome recorded in `db`. The send's own answer is passed on
 * unchanged, its rejection included (the same error object, so `bodyWritten` and the rest
 * still reach the caller). The record is written after the send ended, and never throws.
 */
export function recordingMailer(mailer: Mailer, db: Pick<Db, "run">, now: () => number): Mailer {
  return {
    async send(mail: Mail): Promise<void> {
      try {
        await mailer.send(mail);
      } catch (err) {
        await record(db, false, now());
        throw err;
      }
      await record(db, true, now());
    },
  };
}

export type MailOutcome = { lastOkAt: number | null; lastFailedAt: number | null; failedInARow: number };

/** The record as it stands, or null when no send was ever recorded. */
export async function readMailOutcome(db: Pick<Db, "first">): Promise<MailOutcome | null> {
  const row = await db.first<{ last_ok_at: number | null; last_failed_at: number | null; failed_in_a_row: number }>("SELECT last_ok_at, last_failed_at, failed_in_a_row FROM mail_outcome WHERE id = 1");
  return row === null ? null : { lastOkAt: row.last_ok_at, lastFailedAt: row.last_failed_at, failedInARow: row.failed_in_a_row };
}
