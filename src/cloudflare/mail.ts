// Mail on the Worker: the shared SMTP client (src/smtp-core.ts) over the platform's TCP
// sockets (`cloudflare:sockets`), with the same settings as the Node target, read the same
// way (src/mail-settings.ts), and an optional second mail server. TLS from the first byte on
// port 465 (or any port but 587), STARTTLS on 587; port 25 is refused at the start, since the
// platform blocks it. Making the mailer contacts nothing: each send opens one connection.
//
// Rules this file keeps, each with a test in test/worker-mail.test.ts:
// - The password is read from the env, where the platform puts a secret, and goes to the
//   mail server only, over TLS. No line this file makes holds a value of any setting.
// - Without MAIL_MODE=smtp nothing changes: no mailer, as before mail existed here.
// - Mails go one at a time, so a request holds at most one mail connection open, well under
//   the platform's six connections at once; every wait is shorter than on Node, so a mail
//   sent after the answer (waitUntil) ends, both servers tried, inside the time the platform
//   gives such work.
// - The second server is tried only when the first did not connect, start TLS, sign in or
//   take the sender, never once the first saw the recipient (failoverMailer, mayTryNext).
import { connect as platformConnect } from "cloudflare:sockets";
import type { Mailer } from "../mail.ts";
import { serverFrom, smtpSettingsFrom, type MailVars } from "../mail-settings.ts";
import type { Config } from "../ports.ts";
import { SmtpError, checkOnce, failoverMailer, sendOnce, type SmtpConnection, type SmtpLimits, type SmtpLink, type SmtpReason, type SmtpSettings } from "../smtp-core.ts";

/** The mail settings the Worker reads, besides SITE_HOST: the Node target's, and the second server's four. */
export const WORKER_MAIL_VARS = ["MAIL_MODE", "MAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP2_HOST", "SMTP2_PORT", "SMTP2_USER", "SMTP2_PASSWORD"] as const;

/** The mail settings as they sit in the Worker's env: vars, and the two passwords as secrets. */
export type WorkerMailEnv = Partial<Record<(typeof WORKER_MAIL_VARS)[number] | "SITE_HOST", unknown>>;

/** One mail server as the Worker reaches it: the shared settings, and how TLS is had. */
export type WorkerSmtp = SmtpSettings & { secure: "on" | "starttls" };

/** The port the platform blocks for outgoing connections, and the port of STARTTLS. */
export const BLOCKED_PORT = 25;
export const STARTTLS_PORT = 587;

/**
 * The Worker's waits: shorter than the Node target's (SMTP_LIMITS), so that one mail sent
 * after the answer, with both servers tried, ends within the 30 seconds the platform gives
 * work handed to waitUntil (24 s at most here).
 */
export const WORKER_SMTP_LIMITS: SmtpLimits = Object.freeze({ connectMs: 5_000, replyMs: 10_000, totalMs: 12_000 });

/** The fixed lines of the Worker's mail settings. None holds a value. */
export const WORKER_MAIL_LINES = {
  blocked: "mail: off, because SMTP_PORT is 25, which the hosting platform blocks. Use 465, or 587 for STARTTLS. The site runs; sign-in mails are not sent.",
  secondBad: (setting: string) => `mail: the second mail server is not used, because ${setting} is missing or not usable. Mail goes through the first one only.`,
  secondBlocked: "mail: the second mail server is not used, because SMTP2_PORT is 25, which the hosting platform blocks. Mail goes through the first one only.",
} as const;

/** A socket as this file uses it: the shape of `connect()` from `cloudflare:sockets`, so the tests hand in one that lives in memory. */
export type MailSocket = {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly opened: Promise<unknown>;
  close(): Promise<void>;
  startTls(options?: { expectedServerHostname?: string }): MailSocket;
};

/** How a socket is made: `connect()` of `cloudflare:sockets`, or a test's own. */
export type MailConnect = (address: { hostname: string; port: number }, options: { secureTransport: "on" | "starttls"; allowHalfOpen: false }) => MailSocket;

const defaultConnect: MailConnect = (address, options) => platformConnect(address, options) as unknown as MailSocket;

/** Bytes as text, one character per byte (latin1), as the shared client reads a reply. */
function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return text;
}

/** Text as bytes, one byte per character. Everything the client writes is ASCII. */
function bytesOf(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

/** The last line of `text` is the last of a reply: three digits and a space (or nothing) before its end. */
const endsAReply = (text: string): boolean => /(?:^|\n)[2-5][0-9]{2}(?: [^\n]*)?\r?\n$/.test(text);

/**
 * A socket as the shared client's connection. Reading starts when the client listens and
 * goes on until the socket ends, which is then the one way it is gone. After STARTTLS is
 * written, reading stops once a whole reply has come, so that nothing is being read while
 * the socket is handed over to TLS (`release`).
 */
function socketLink(socket: MailSocket): { link: SmtpLink; release(): void } {
  let onData: ((text: string) => void) | null = null;
  let onGone: (() => void) | null = null;
  // Destroyed, or handed over to TLS: nothing more is heard from this socket.
  let stopped = false;
  let reading = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  // Set once STARTTLS was written: what came since, until a whole reply has come.
  let holdAfter: string | null = null;
  let unhold: (() => void) | null = null;

  const gone = () => {
    if (stopped) return;
    onGone?.();
  };

  const read = async () => {
    try {
      reader = socket.readable.getReader();
      for (;;) {
        if (stopped) return;
        const { value, done } = await reader.read();
        if (stopped) return;
        if (done) break;
        if (value === undefined || value.byteLength === 0) continue;
        const text = latin1(value);
        onData?.(text);
        if (holdAfter !== null) {
          holdAfter += text;
          // The server's yes to STARTTLS is in: no read is left waiting while TLS starts.
          if (endsAReply(holdAfter)) await new Promise<void>((resolve) => (unhold = resolve));
          if (stopped) return;
        }
      }
    } catch {
      // A socket that failed is gone, as one that ended is.
    }
    gone();
  };

  const link: SmtpLink = {
    onData(listener) {
      onData = listener;
      if (!reading) {
        reading = true;
        void read();
      }
    },
    onGone(listener) {
      onGone = listener;
    },
    write(text) {
      if (stopped) throw new SmtpError("refused");
      writer ??= socket.writable.getWriter();
      if (text === "STARTTLS\r\n") holdAfter = "";
      writer.write(bytesOf(text)).catch(gone);
    },
    destroy() {
      if (stopped) return;
      stopped = true;
      unhold?.();
      try {
        void reader?.cancel().catch(() => {});
      } catch {
        // Already released or cancelled.
      }
      try {
        void socket.close().catch(() => {});
      } catch {
        // Already closed.
      }
    },
  };
  const release = () => {
    stopped = true;
    try {
      reader?.releaseLock();
    } catch {
      // Nothing was locked.
    }
    try {
      writer?.releaseLock();
    } catch {
      // Nothing was locked.
    }
    unhold?.();
  };
  return { link, release };
}

/** Closes a socket, whatever state it is in. Never throws. */
function closeQuietly(socket: MailSocket): void {
  try {
    void socket.close().catch(() => {});
  } catch {
    // Already closed.
  }
}

/**
 * The connection to the server in `s`: TLS from the first byte, or plain until STARTTLS on 587.
 * `opened` is held to `connectMs` here, not only by the client: a socket whose connection never
 * opens is closed when that time runs out, so it never holds one of the six connections the
 * platform allows one invocation at once.
 */
export function socketOpener(connect: MailConnect = defaultConnect, connectMs: number = WORKER_SMTP_LIMITS.connectMs): (s: SmtpSettings) => Promise<SmtpConnection> {
  return async (s) => {
    const secure = (s as Partial<WorkerSmtp>).secure === "starttls" ? "starttls" : "on";
    // Never port 25: the settings refuse it, and this refuses it again, before any socket.
    if (s.port === BLOCKED_PORT) throw new SmtpError("connect");
    let socket: MailSocket;
    try {
      socket = connect({ hostname: s.host, port: s.port }, { secureTransport: secure, allowHalfOpen: false });
    } catch {
      throw new SmtpError("connect");
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        socket.opened,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new SmtpError("timeout")), connectMs);
        }),
      ]);
    } catch (error) {
      closeQuietly(socket);
      throw new SmtpError(error instanceof SmtpError ? error.reason : "connect");
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const first = socketLink(socket);
    if (secure === "on") return { link: first.link, tls: "first" };
    return {
      link: first.link,
      tls: "starttls",
      startTls: () => {
        first.release();
        // The platform checks the certificate against the host name given here. The original
        // socket object is not closed afterwards: the types say only that startTls gives a new
        // Socket, not whether closing the old one leaves the new one open, and both carry the
        // same connection. The new one is closed when the conversation ends.
        let upgraded: MailSocket;
        try {
          upgraded = socket.startTls({ expectedServerHostname: s.host });
        } catch (error) {
          // No TLS socket took over the connection: the first one is closed here, since the
          // link it served was released and no longer closes it.
          closeQuietly(socket);
          throw error;
        }
        return socketLink(upgraded).link;
      },
    };
  };
}

/** Text, or undefined, or a value no rule takes (a JSON var or a binding by that name: never read as unset). */
const asText = (value: unknown): string | undefined => (value === undefined ? undefined : typeof value === "string" ? value : "\u0000");

/** How TLS is had on a port: STARTTLS on 587, TLS from the first byte on any other. */
const secureFor = (port: number): "on" | "starttls" => (port === STARTTLS_PORT ? "starttls" : "on");

/**
 * The mail servers from the Worker's env, and the lines to say at the start. Never throws.
 * The first server is read exactly as on the Node target (smtpSettingsFrom); port 25 then
 * turns mail off with its own line. Without MAIL_MODE=smtp, or with any setting that cannot
 * be used, `servers` is empty: mail is off. The second server, SMTP2_HOST, SMTP2_PORT,
 * SMTP2_USER and SMTP2_PASSWORD, is read only when mail is on and any of the four is set;
 * it shares MAIL_FROM and the EHLO name with the first. A second server that cannot be used
 * leaves mail on through the first, with its line.
 */
export function workerMailSettings(env: WorkerMailEnv, config: Config): { servers: WorkerSmtp[]; lines: string[] } {
  const vars: MailVars = { MAIL_MODE: asText(env.MAIL_MODE), MAIL_FROM: asText(env.MAIL_FROM), SMTP_HOST: asText(env.SMTP_HOST), SMTP_PORT: asText(env.SMTP_PORT), SMTP_USER: asText(env.SMTP_USER), SMTP_PASSWORD: asText(env.SMTP_PASSWORD), SITE_HOST: asText(env.SITE_HOST) };
  const read = smtpSettingsFrom(vars, config);
  if (!read.ok) return { servers: [], lines: read.problem === null ? [] : [read.problem] };
  if (read.settings.port === BLOCKED_PORT) return { servers: [], lines: [WORKER_MAIL_LINES.blocked] };
  const first: WorkerSmtp = { ...read.settings, secure: secureFor(read.settings.port) };
  const second = { host: asText(env.SMTP2_HOST), port: asText(env.SMTP2_PORT), user: asText(env.SMTP2_USER), password: asText(env.SMTP2_PASSWORD) };
  if (Object.values(second).every((v) => v === undefined || v.trim() === "")) return { servers: [first], lines: [] };
  const other = serverFrom(second, { host: "SMTP2_HOST", port: "SMTP2_PORT", user: "SMTP2_USER", password: "SMTP2_PASSWORD" });
  if (!other.ok) return { servers: [first], lines: [WORKER_MAIL_LINES.secondBad(other.setting)] };
  if (other.port === BLOCKED_PORT) return { servers: [first], lines: [WORKER_MAIL_LINES.secondBlocked] };
  return { servers: [first, { host: other.host, port: other.port, user: other.user, password: other.password, from: first.from, helo: first.helo, secure: secureFor(other.port) }], lines: [] };
}

/**
 * `boundMs`: the most time all mails of this mailer may take together, counted from its first
 * send (a request's mailer; see requestMailBound). Without it each mail has its own time (a
 * scheduled run, which may send many).
 */
export type WorkerMailOptions = { connect?: MailConnect; limits?: SmtpLimits; boundMs?: number };

/**
 * The time one request may spend on mail after its answer: one mail's worst case, tried on both
 * servers (24 s with WORKER_SMTP_LIMITS), so whatever a route defers ends within what the
 * platform gives work handed to waitUntil.
 */
export function requestMailBound(limits: SmtpLimits): number {
  return 2 * limits.totalMs;
}

/**
 * A mailer over `servers`, in order, one try each (failoverMailer); one connection per mail, one
 * mail at a time. With `boundMs`, every wait of a mail is cut to what is left of that bound, and a
 * mail with nothing left is refused at once, not sent (`timeout`, `bodyWritten` false).
 */
export function workerSmtpMailer(servers: readonly WorkerSmtp[], opts: WorkerMailOptions = {}): Mailer {
  const limits = opts.limits ?? WORKER_SMTP_LIMITS;
  let deadline: number | null = null;
  const limitsNow = (): SmtpLimits | null => {
    if (opts.boundMs === undefined) return limits;
    const now = Date.now();
    deadline ??= now + opts.boundMs;
    const left = deadline - now;
    if (left <= 0) return null;
    return { connectMs: Math.min(limits.connectMs, left), replyMs: Math.min(limits.replyMs, left), totalMs: Math.min(limits.totalMs, left) };
  };
  return failoverMailer(
    servers.map((s) => (mail, stage) => {
      const l = limitsNow();
      if (l === null) return Promise.reject(new SmtpError("timeout", false));
      // The opener gives up at this mail's connect time, cut to what is left of the bound.
      return sendOnce(s, socketOpener(opts.connect, l.connectMs), mail, { limits: l, stage });
    }),
  );
}

/**
 * The Worker's mailer from its env, or null when mail is off, and the lines to say at the
 * start. Making it contacts nothing.
 */
export function mailFromWorkerEnv(env: WorkerMailEnv, config: Config, opts: WorkerMailOptions = {}): { mailer: Mailer | null; lines: string[] } {
  const { servers, lines } = workerMailSettings(env, config);
  return { mailer: servers.length === 0 ? null : workerSmtpMailer(servers, opts), lines };
}

/** What the operator's check says: fixed lines, one per server, with a client's fixed reason. Never a value. */
export const MAIL_CHECK_LINES = {
  off: "mail check: mail is off, so there is nothing to check.",
  ok: (which: "first" | "second") => `mail check: the ${which} mail server took the sign-in; nothing was sent.`,
  failed: (which: "first" | "second", reason: SmtpReason) => `mail check: the ${which} mail server did not take the sign-in (${reason}); nothing was sent.`,
} as const;

/**
 * The operator's check (the Node target's `mail-check` without `--send-to`, done for real):
 * for each configured server, connects, starts TLS, signs in and says goodbye, sending
 * nothing, and answers one fixed line each, after the settings' own lines. Run from the
 * scheduled handler only (src/cloudflare/entry.ts), never from a request.
 */
export async function mailCheck(env: WorkerMailEnv, config: Config, opts: WorkerMailOptions = {}): Promise<string[]> {
  const { servers, lines } = workerMailSettings(env, config);
  const out = [...lines];
  if (servers.length === 0) return [...out, MAIL_CHECK_LINES.off];
  const limits = opts.limits ?? WORKER_SMTP_LIMITS;
  const open = socketOpener(opts.connect, limits.connectMs);
  for (const [i, s] of servers.entries()) {
    const which = i === 0 ? "first" : "second";
    try {
      await checkOnce(s, open, { limits });
      out.push(MAIL_CHECK_LINES.ok(which));
    } catch (error) {
      out.push(MAIL_CHECK_LINES.failed(which, error instanceof SmtpError ? error.reason : "refused"));
    }
  }
  return out;
}
