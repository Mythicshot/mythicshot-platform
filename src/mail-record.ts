// A record of how the site's mails go (migration 0028, `mail_outcome`), kept at the mail
// adapter's boundary: the mailer the Node target hands the app and its sweeps is wrapped here,
// so every real send of the site counts. The monitor's own mails do not pass through it (the
// admin command hands the monitor the mailer unwrapped), so an alert that cannot go out never
// keeps the check failing by itself. The monitor's outgoing-mail check reads it
// (src/monitor-checks.ts). No platform API.
//
// What counts as a failure: a send that could not connect, sign in or complete. A recipient the
// mail server refused, or a mail this client's own check refused before any connection, is no
// failure of the site's mail (the error's `stage`, src/node/smtp.ts): such a send is only noted
// as tried. Only times and a count are stored: never the recipient, the subject or the text, and
// nothing of an error. Recording never changes a send: the mail goes, or fails, exactly as it
// would without the record, and a record that cannot be written is left out.
import type { Mail, Mailer } from "./mail.ts";
import type { Db, Value } from "./ports.ts";

export type MailOutcomeKind = "ok" | "failed" | "not_counted" | "queue";

/** A full queue of the mail thread counts as a failure only once no mail has gone out for this long. */
export const QUEUE_GRACE_MS = 3_600_000;

/** The statement that records one send's outcome at `at`. */
export function mailOutcomeStatement(kind: MailOutcomeKind | boolean, at: number): { sql: string; params: Value[] } {
  const k: MailOutcomeKind = kind === true ? "ok" : kind === false ? "failed" : kind;
  const insert = "INSERT INTO mail_outcome (id, last_tried_at, last_ok_at, last_failed_at, failed_in_a_row) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET last_tried_at = excluded.last_tried_at";
  if (k === "ok") return { sql: `${insert}, last_ok_at = excluded.last_ok_at, failed_in_a_row = 0`, params: [at, at, null, 0] };
  if (k === "failed") return { sql: `${insert}, last_failed_at = excluded.last_failed_at, failed_in_a_row = mail_outcome.failed_in_a_row + 1`, params: [at, null, at, 1] };
  if (k === "queue") {
    // A failure only when nothing went out in the last QUEUE_GRACE_MS: a full queue that does not last is no fault of the mail server.
    return {
      sql:
        `${insert}, last_failed_at = CASE WHEN coalesce(mail_outcome.last_ok_at, 0) > ? THEN mail_outcome.last_failed_at ELSE excluded.last_tried_at END,` +
        " failed_in_a_row = CASE WHEN coalesce(mail_outcome.last_ok_at, 0) > ? THEN mail_outcome.failed_in_a_row ELSE mail_outcome.failed_in_a_row + 1 END",
      params: [at, null, at, 1, at - QUEUE_GRACE_MS, at - QUEUE_GRACE_MS],
    };
  }
  return { sql: insert, params: [at, null, null, 0] };
}

/** How a failed send counts: not at all (a refused recipient, a mail refused before any connection), as a full queue, or as a failure. */
export function failureKind(err: unknown): MailOutcomeKind {
  const stage = (err as { stage?: unknown } | null)?.stage;
  if (stage === "recipient" || stage === "checked") return "not_counted";
  return stage === "queue" ? "queue" : "failed";
}

async function record(db: Pick<Db, "run">, kind: MailOutcomeKind, at: number): Promise<void> {
  try {
    const s = mailOutcomeStatement(kind, at);
    await db.run(s.sql, s.params);
  } catch {
    // A record that cannot be written (a database before migration 0028, a busy one) is left out.
  }
}

/**
 * `mailer`, with every send's outcome recorded in `db`. The send's own answer is passed on
 * unchanged, its rejection included (the same error object, so `bodyWritten` and the rest
 * still reach the caller). The record is written after the send ended, and never throws.
 * With `failures: false` (the monitor's own mails) a failed send is only noted as tried: the
 * monitor's mails prove that mail works when they go, and never count against it.
 */
export function recordingMailer(mailer: Mailer, db: Pick<Db, "run">, now: () => number, opts: { failures?: boolean } = {}): Mailer {
  return {
    async send(mail: Mail): Promise<void> {
      try {
        await mailer.send(mail);
      } catch (err) {
        await record(db, opts.failures === false ? "not_counted" : failureKind(err), now());
        throw err;
      }
      await record(db, "ok", now());
    },
  };
}

export type MailOutcome = { lastTriedAt: number | null; lastOkAt: number | null; lastFailedAt: number | null; failedInARow: number };

/** The record as it stands, or null when no send was ever recorded. */
export async function readMailOutcome(db: Pick<Db, "first">): Promise<MailOutcome | null> {
  const row = await db.first<{ last_tried_at: number | null; last_ok_at: number | null; last_failed_at: number | null; failed_in_a_row: number }>(
    "SELECT last_tried_at, last_ok_at, last_failed_at, failed_in_a_row FROM mail_outcome WHERE id = 1",
  );
  return row === null ? null : { lastTriedAt: row.last_tried_at, lastOkAt: row.last_ok_at, lastFailedAt: row.last_failed_at, failedInARow: row.failed_in_a_row };
}
