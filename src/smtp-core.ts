// The SMTP client without a platform: the checks, the message, the conversation and every
// wait, over a connection that is handed in as text. Two thin transports carry it: the Node
// target's (src/node/smtp.ts, TLS from the first byte over node:tls) and the Worker's
// (src/cloudflare/mail.ts, the platform's TCP sockets, TLS from the first byte or
// STARTTLS). No Buffer, no node: module and no platform API here, so the same code runs on
// both, and the tests drive it with connections that live in memory.
//
// Rules this file keeps, each with a test in test/node-smtp.test.ts or test/smtp-core.test.ts:
// - Nothing is said before TLS is up, except, on a STARTTLS connection, EHLO and STARTTLS:
//   the password leaves only once TLS is up and the server offered a sign-in this client speaks.
// - Every wait has an end: the connection, each reply, and the whole conversation.
// - One send is one try. Nothing is retried here, so nothing can be sent twice by this
//   file. A caller that retries may send twice: once the message itself was written,
//   a failure (`refused` or `timeout`) does not tell whether the server took the mail.
//   Only `connect`, `tls` and `auth` are certain non-sends, as is any failure whose
//   `bodyWritten` is false. (failoverMailer below tries a second server only for those.)
// - Every failure of a send is an SmtpError, whatever was handed in.
// - A failure is one of five fixed reasons. The server's words, the password, the
//   recipient and the mail's text never enter an error, and this file writes no log.
import type { Mail, Mailer } from "./mail.ts";

/** `host` and `port` of the mail server, the mailbox's sign-in, the sender address, and the name this site gives in EHLO. */
export type SmtpSettings = { host: string; port: number; user: string; password: string; from: string; helo: string };

/**
 * Why a mail was not handed over. `connect`: the server could not be reached. `tls`:
 * it was reached but did not prove who it is over TLS (or, on a STARTTLS connection, did
 * not offer or start TLS). `auth`: it did not accept the mailbox's sign-in, or offers none
 * this client speaks. `refused`: it, or this client's own check, turned the mail down, or
 * the conversation broke. `timeout`: a wait ran out.
 *
 * What a reason says about the mail: `connect`, `tls` and `auth` always mean it was not
 * sent. `refused` and `timeout` mean that only while SmtpError.bodyWritten is false;
 * after the message was written (after DATA) neither tells whether the server took it.
 */
export type SmtpReason = "connect" | "tls" | "auth" | "refused" | "timeout";

/**
 * The only error this file throws. Its text is `smtp: <reason>` and nothing else.
 * `bodyWritten` is true when the message itself had been written to the server before
 * the failure: the mail may then have been taken, and sending it again may deliver it
 * twice. False means the mail was certainly not sent. It is a yes or no and holds no text.
 */
export class SmtpError extends Error {
  readonly reason: SmtpReason;
  readonly bodyWritten: boolean;
  /**
   * For the monitor's record of the site's mail only (src/mail-record.ts), and set only on what is
   * no fault of the mail server: `check` when this client refused the mail before any connection,
   * `recipient` when the server's own reply refused the recipient for good (RCPT TO answered with a
   * 5xx), `queue` when the queue was full. Null for everything else, a wait that ran out or a
   * connection that dropped at any stage included: those count as failures. Nothing else decides on it.
   */
  readonly failedAt: SmtpStage | "queue" | null;
  constructor(reason: SmtpReason, bodyWritten: boolean = false, failedAt: SmtpStage | "queue" | null = null) {
    super(`smtp: ${reason}`);
    this.name = "SmtpError";
    this.reason = reason;
    // The other three end the conversation before any message, whatever the caller says.
    this.bodyWritten = bodyWritten === true && (reason === "refused" || reason === "timeout");
    this.failedAt = failedAt === "queue" || (SMTP_STAGES as readonly unknown[]).includes(failedAt) ? failedAt : null;
  }
}

/** The longest waits: for the connection with TLS up, for one reply, and for one whole send. */
export type SmtpLimits = { readonly connectMs: number; readonly replyMs: number; readonly totalMs: number };

/** The longest waits of the Node target: for the connection with TLS up, for one reply, and for one whole send. */
export const SMTP_LIMITS = Object.freeze({ connectMs: 10_000, replyMs: 15_000, totalMs: 30_000 } as const);

/** The largest text one mail may carry, in UTF-8 bytes. A subject is at most 255 characters. */
export const MAX_TEXT_BYTES = 100_000;

/** The most one reply may hold before the conversation is ended. */
export const MAX_REPLY_BYTES = 65_536;
const MAX_REPLY_LINES = 100;

/**
 * The most mails that wait for the one being sent, on either target. One more is refused
 * at once, and not sent. (The Node target's mail thread and the Worker's mailer both use it.)
 */
export const MAIL_QUEUE_MAX = 16;

// One mailbox address as this client writes it: plain ASCII, one @, no spaces, no
// angle brackets, no quotes, no control character. Stricter than the mail standards,
// so that nothing in an address can end a line or an envelope argument.
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;
const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const SUBJECT = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,255}$/u;
const HELO = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[(?:IPv6:)?[0-9A-Fa-f:.]{2,45}\])$/;
const HOST = /^[A-Za-z0-9.:-]{1,255}$/;
const MESSAGE_ID = /^[A-Za-z0-9._-]{1,64}$/;

function isAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 254) return false;
  const at = value.indexOf("@");
  if (at < 1 || at !== value.lastIndexOf("@")) return false;
  return LOCAL_PART.test(value.slice(0, at)) && DOMAIN.test(value.slice(at + 1));
}

/** The most pictures one mail may carry inline, and the most bytes each may have. */
export const MAX_INLINE = 4;
export const MAX_INLINE_BYTES = 100_000;

// A Content-ID as this client writes it, between angle brackets: an id, one @, a domain-like
// part, nothing that could end a header line. A picture's file name: lower case, short.
const CONTENT_ID = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9.-]{1,64}$/;
const PICTURE_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

/** Text as UTF-8 bytes: a lone surrogate becomes U+FFFD, three bytes, as Node's own encoder writes it. */
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Bytes as standard base64 with padding, in one line. */
function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const tooLong = (text: unknown): boolean => typeof text !== "string" || text.length > MAX_TEXT_BYTES || utf8(text).length > MAX_TEXT_BYTES;

function checkEnvelope(mail: Mail, from: string): void {
  if (mail === null || typeof mail !== "object") throw new SmtpError("refused");
  if (!isAddress(mail.to) || !isAddress(from)) throw new SmtpError("refused");
  if (typeof mail.subject !== "string" || !SUBJECT.test(mail.subject)) throw new SmtpError("refused");
  if (tooLong(mail.text)) throw new SmtpError("refused");
  // The designed part (0.1.66): text like the plain part, and pictures only beside it.
  if (mail.html !== undefined && tooLong(mail.html)) throw new SmtpError("refused");
  if (mail.inline !== undefined) {
    if (mail.html === undefined || !Array.isArray(mail.inline) || mail.inline.length > MAX_INLINE) throw new SmtpError("refused");
    const ids = new Set<string>();
    for (const p of mail.inline) {
      if (p === null || typeof p !== "object" || typeof p.cid !== "string" || !CONTENT_ID.test(p.cid) || ids.has(p.cid)) throw new SmtpError("refused");
      if (p.contentType !== "image/png" || typeof p.name !== "string" || !PICTURE_NAME.test(p.name)) throw new SmtpError("refused");
      if (!(p.bytes instanceof Uint8Array) || p.bytes.length === 0 || p.bytes.length > MAX_INLINE_BYTES) throw new SmtpError("refused");
      ids.add(p.cid);
    }
  }
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dateHeader(now: number): string {
  const d = new Date(now);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${DAYS[d.getUTCDay()]}, ${two(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`;
}

/** A subject as a header value: as it is when plain ASCII, else as UTF-8 encoded words on folded lines. */
function subjectHeader(subject: string): string {
  if (/^[\x20-\x7e]*$/.test(subject)) return subject;
  const words: string[] = [];
  let piece = "";
  for (const char of subject) {
    if (utf8(piece + char).length > 39) {
      words.push(piece);
      piece = "";
    }
    piece += char;
  }
  words.push(piece);
  return words.map((word) => `=?UTF-8?B?${base64Of(utf8(word))}?=`).join("\r\n ");
}

/** Bytes as base64 in lines of 76 characters, each ending in CRLF. */
const base64Lines = (bytes: Uint8Array): string => base64Of(bytes).replace(/.{1,76}/g, "$&\r\n");

/**
 * The whole message, headers and text, every line ending in CRLF, in ASCII only. Text
 * that is plain ASCII in lines of at most 998 characters travels as it is; any other
 * text travels as base64. Line breaks of any kind in the text become CRLF, so no line
 * of the text can pass for the end of the message. Dots are doubled later, on the wire.
 * `messageId` is the part before the @; the sender's domain follows it. Throws
 * SmtpError("refused") for an address, subject, id or time that is not usable.
 */
export function buildMessage(mail: Mail, from: string, now: number, messageId: string): string {
  checkEnvelope(mail, from);
  if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) throw new SmtpError("refused");
  if (typeof now !== "number" || !Number.isFinite(now) || Number.isNaN(new Date(now).getTime())) throw new SmtpError("refused");
  // A designed mail has its own shape; a mail without `html` is built below exactly as before it existed.
  if (mail.html !== undefined) return designedMessage(mail, mail.html, from, now, messageId);
  const lines = mail.text.split(/\r\n|\r|\n/);
  const plain = lines.every((line) => /^[\t\x20-\x7e]{0,998}$/.test(line));
  let body = lines.join("\r\n");
  if (!body.endsWith("\r\n")) body += "\r\n";
  if (!plain) body = base64Lines(utf8(body));
  return [
    `From: ${from}`,
    `To: ${mail.to}`,
    `Subject: ${subjectHeader(mail.subject)}`,
    `Date: ${dateHeader(now)}`,
    `Message-ID: <${messageId}@${from.slice(from.indexOf("@") + 1)}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Transfer-Encoding: ${plain ? "7bit" : "base64"}`,
    // Tells vacation responders and list software that no person wrote this.
    "Auto-Submitted: auto-generated",
    "X-Auto-Response-Suppress: All",
    "",
    body,
  ].join("\r\n");
}

/**
 * A mail with an HTML part (0.1.66), as multipart/alternative: the plain text first, then the
 * HTML, so a client that shows only text shows the text. With pictures, the HTML part is a
 * multipart/related part holding the HTML and each picture under its Content-ID, so the mail
 * shows them with no request anywhere. The headers are those of a plain mail but the content
 * type. The text travels as a plain mail's does (as it is when plain ASCII in short lines, else
 * base64), the HTML and the pictures always as base64, so no line of them can pass for a
 * boundary or for the end of the message. The boundaries are made from the message id; a text
 * line that starts as a boundary does sends the text as base64 too.
 */
function designedMessage(mail: Mail, html: string, from: string, now: number, messageId: string): string {
  const alternative = `=_alt_${messageId}`;
  const related = `=_rel_${messageId}`;
  const lines = mail.text.split(/\r\n|\r|\n/);
  const plain = lines.every((line) => /^[\t\x20-\x7e]{0,998}$/.test(line) && !line.startsWith("--=_"));
  let text = lines.join("\r\n");
  if (!text.endsWith("\r\n")) text += "\r\n";
  if (!plain) text = base64Lines(utf8(text));
  const htmlPart = ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64Lines(utf8(html))].join("\r\n");
  const pictures = mail.inline ?? [];
  const second =
    pictures.length === 0
      ? htmlPart
      : [
          `Content-Type: multipart/related; boundary="${related}"; type="text/html"`,
          "",
          `--${related}`,
          htmlPart,
          ...pictures.map((p) =>
            [`--${related}`, `Content-Type: ${p.contentType}`, "Content-Transfer-Encoding: base64", `Content-ID: <${p.cid}>`, `Content-Disposition: inline; filename="${p.name}"`, "", base64Lines(p.bytes)].join("\r\n"),
          ),
          `--${related}--`,
        ].join("\r\n");
  return [
    `From: ${from}`,
    `To: ${mail.to}`,
    `Subject: ${subjectHeader(mail.subject)}`,
    `Date: ${dateHeader(now)}`,
    `Message-ID: <${messageId}@${from.slice(from.indexOf("@") + 1)}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${alternative}"`,
    "Auto-Submitted: auto-generated",
    "X-Auto-Response-Suppress: All",
    "",
    `--${alternative}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Transfer-Encoding: ${plain ? "7bit" : "base64"}`,
    "",
    text,
    `--${alternative}`,
    second,
    `--${alternative}--`,
    "",
  ].join("\r\n");
}

/** The message as it goes after DATA: a leading dot doubled on every line, then the dot that ends it. */
function onTheWire(message: string): string {
  return (
    message
      .split("\r\n")
      .map((line) => (line.startsWith(".") ? "." + line : line))
      .join("\r\n") + ".\r\n"
  );
}

/**
 * One open connection as this file sees it: text in and out, each character one byte
 * (latin1; everything this client writes is ASCII). A transport makes one from its own
 * stream or socket. `onData` and `onGone` are each called once, by the Wire, and their
 * listeners stay for the life of the connection, so a late error is never left unheard.
 */
export type SmtpLink = {
  onData(listener: (text: string) => void): void;
  /** Called when the connection errs, ends or closes. */
  onGone(listener: () => void): void;
  /** Writes text; a failure may throw here, or later through onGone. */
  write(text: string): void;
  /** Closes the connection. Safe to call more than once. */
  destroy(): void;
};

/**
 * What a transport opens: the connection and how TLS is had on it. `tls: "ready"`: TLS is
 * up and checked already (the Node target). `tls: "first"`: TLS from the first byte, which
 * the platform checks; until the server's first byte arrives, a connection that is lost
 * counts as `tls`. `tls: "starttls"`: plain until the server offers STARTTLS and agrees to
 * it, then `startTls` gives the same connection with TLS, checked against the host.
 */
export type SmtpConnection = { link: SmtpLink; tls: "ready" | "first" } | { link: SmtpLink; tls: "starttls"; startTls: () => SmtpLink };

type Reply = { code: number; lines: string[] };

/** One open connection: writes lines, reads whole replies, and ends on the first thing that goes wrong. */
class Wire {
  private buffer = "";
  private failure: SmtpReason | null = null;
  private over = false;
  private waiter: { resolve: (reply: Reply) => void; reject: (error: SmtpError) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private link: SmtpLink;
  /** Which link the listeners serve: one that was replaced by STARTTLS is heard no more. */
  private generation = 0;
  /** What a lost connection counts as: `tls` while TLS is still being set up, else `refused`. */
  private goneAs: SmtpReason;

  private readonly replyMs: number;

  constructor(link: SmtpLink, replyMs: number, tlsPending: boolean = false) {
    this.replyMs = replyMs;
    this.link = link;
    this.goneAs = tlsPending ? "tls" : "refused";
    this.listen(link);
  }

  private listen(link: SmtpLink): void {
    const generation = this.generation;
    link.onData((text: string) => {
      if (generation !== this.generation || this.over || this.failure !== null) return;
      this.buffer += text;
      if (this.buffer.length > MAX_REPLY_BYTES) return this.fail("refused");
      this.deliver();
    });
    link.onGone(() => {
      if (generation !== this.generation) return;
      this.fail(this.goneAs);
    });
  }

  /**
   * Carries on over `next`, the same connection with TLS (STARTTLS). Nothing the server
   * sent may be waiting unread: a byte that came before TLS and after the server's yes
   * could pass for a reply over TLS, so it ends the conversation instead.
   */
  upgrade(next: () => SmtpLink): void {
    if (this.over || this.failure !== null) throw new SmtpError(this.failure ?? "refused");
    if (this.buffer !== "") {
      this.fail("tls");
      throw new SmtpError("tls");
    }
    let link: SmtpLink;
    try {
      link = next();
    } catch {
      this.fail("tls");
      throw new SmtpError("tls");
    }
    this.generation += 1;
    this.link = link;
    this.goneAs = "tls";
    this.listen(link);
  }

  /** Ends the conversation for `reason`, unless it already ended. The first reason stands. */
  fail(reason: SmtpReason): void {
    if (this.over) return;
    if (this.failure === null) this.failure = reason;
    this.buffer = "";
    this.link.destroy();
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(new SmtpError(this.failure));
    }
  }

  /** Closes the connection. Always called, whatever happened before. */
  close(): void {
    this.over = true;
    this.buffer = "";
    const waiter = this.waiter;
    if (waiter !== null) {
      this.waiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(new SmtpError(this.failure ?? "refused"));
    }
    this.link.destroy();
  }

  /** A whole reply taken off the buffer, null when its last line is still to come. */
  private take(): Reply | null {
    const lines: string[] = [];
    let code = "";
    let at = 0;
    for (;;) {
      const end = this.buffer.indexOf("\n", at);
      if (end < 0) return null;
      let line = this.buffer.slice(at, end);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      at = end + 1;
      const match = /^([2-5][0-9]{2})(?:([ -])(.*))?$/.exec(line);
      if (match === null || (code !== "" && match[1] !== code) || lines.length >= MAX_REPLY_LINES) throw new SmtpError("refused");
      code = match[1];
      lines.push(match[3] ?? "");
      if (match[2] !== "-") {
        this.buffer = this.buffer.slice(at);
        return { code: Number(code), lines };
      }
    }
  }

  private deliver(): void {
    if (this.waiter === null) return;
    let reply: Reply | null;
    try {
      reply = this.take();
    } catch {
      return this.fail("refused");
    }
    if (reply === null) return;
    // A whole reply came: the connection is up, whatever TLS it was waiting for.
    this.goneAs = "refused";
    const waiter = this.waiter;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(reply);
  }

  /** The server's next reply, whole. Waits at most replyMs. */
  reply(): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      if (this.over || this.failure !== null) return reject(new SmtpError(this.failure ?? "refused"));
      const timer = setTimeout(() => this.fail("timeout"), this.replyMs);
      this.waiter = { resolve, reject, timer };
      this.deliver();
    });
  }

  /**
   * Writes `text` and returns the reply to it. Refuses to write while something the
   * server sent is still unread: an extra reply that arrived together with the last one
   * (or before this call) ends the conversation instead of being taken for the answer
   * to this command. It cannot catch an extra reply that arrives after `text` was
   * written; that one is read as the answer. `written` is called just before the write.
   */
  ask(text: string, written?: () => void): Promise<Reply> {
    if (this.over || this.failure !== null) return Promise.reject(new SmtpError(this.failure ?? "refused"));
    if (this.buffer !== "") {
      this.fail("refused");
      return Promise.reject(new SmtpError("refused"));
    }
    try {
      written?.();
      this.link.write(text);
    } catch {
      this.fail("refused");
      return Promise.reject(new SmtpError("refused"));
    }
    return this.reply();
  }
}

/** `open`, held to `connectMs`. A connection that arrives after that is closed unused. */
function openWithin(open: (s: SmtpSettings) => Promise<SmtpConnection>, s: SmtpSettings, connectMs: number): Promise<SmtpConnection> {
  return new Promise<SmtpConnection>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new SmtpError("timeout"));
    }, connectMs);
    let pending: Promise<SmtpConnection>;
    try {
      pending = Promise.resolve(open(s));
    } catch {
      pending = Promise.reject(new SmtpError("connect"));
    }
    pending.then(
      (connection) => {
        if (settled) {
          connection.link.onGone(() => {});
          connection.link.destroy();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(connection);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Only the reason is taken from a connector's failure, never its text.
        reject(new SmtpError(error instanceof SmtpError ? error.reason : "connect"));
      },
    );
  });
}

/** The sign-in ways the server offered that this client speaks, and whether it offers STARTTLS. Nothing else of the reply is kept. */
function offered(lines: string[]): { plain: boolean; login: boolean; startTls: boolean } {
  const found = { plain: false, login: false, startTls: false };
  for (const line of lines.slice(1)) {
    if (/^STARTTLS\s*$/i.test(line)) found.startTls = true;
    const match = /^AUTH[ =](.*)$/i.exec(line);
    if (match === null) continue;
    for (const way of match[1].toUpperCase().split(/\s+/)) {
      if (way === "PLAIN") found.plain = true;
      if (way === "LOGIN") found.login = true;
    }
  }
  return found;
}

const base64 = (text: string) => base64Of(utf8(text));

async function expectCode(pending: Promise<Reply>, codes: number[], otherwise: SmtpReason): Promise<Reply> {
  const reply = await pending;
  if (!codes.includes(reply.code)) throw new SmtpError(otherwise);
  return reply;
}

/**
 * How far a send came before it ended, for a caller that must know whether the server saw
 * the recipient (failoverMailer): `check` (refused before any connection), `connect`,
 * `greeting`, `hello`, `starttls`, `auth`, `sender`, `recipient` (RCPT TO was written),
 * `data`, `body` (the message was written), `done` (the server took it). Holds no text.
 */
export type SmtpStage = "check" | "connect" | "greeting" | "hello" | "starttls" | "auth" | "sender" | "recipient" | "data" | "body" | "done";
export const SMTP_STAGES: readonly SmtpStage[] = ["check", "connect", "greeting", "hello", "starttls", "auth", "sender", "recipient", "data", "body", "done"];

/** The conversation, from the greeting to the server taking the message. `bodyWritten` is called when the message leaves. */
async function converse(wire: Wire, connection: SmtpConnection, s: SmtpSettings, mail: Mail, message: string, bodyWritten: () => void, at: (stage: SmtpStage) => void): Promise<void> {
  await signIn(wire, connection, s, at);
  at("sender");
  await expectCode(wire.ask(`MAIL FROM:<${s.from}>\r\n`), [250], "refused");
  at("recipient");
  const rcpt = await wire.ask(`RCPT TO:<${mail.to}>\r\n`);
  // The same `refused` as before for any other reply. Only a permanent refusal (5xx) is the recipient's,
  // marked for the record; a temporary one (4xx: 421, 451, 452) is the server's trouble and counts.
  if (rcpt.code !== 250 && rcpt.code !== 251) throw new SmtpError("refused", false, rcpt.code >= 500 && rcpt.code <= 599 ? "recipient" : null);
  at("data");
  await expectCode(wire.ask("DATA\r\n"), [354], "refused");
  at("body");
  // Only 250 means the server took the mail.
  await expectCode(wire.ask(onTheWire(message), bodyWritten), [250], "refused");
  at("done");
}

/** From the greeting to the server taking the mailbox's sign-in, with TLS started first on a STARTTLS connection. */
async function signIn(wire: Wire, connection: SmtpConnection, s: SmtpSettings, at: (stage: SmtpStage) => void): Promise<void> {
  at("greeting");
  await expectCode(wire.reply(), [220], "refused");
  at("hello");
  let hello = await expectCode(wire.ask(`EHLO ${s.helo}\r\n`), [250], "refused");
  if (connection.tls === "starttls") {
    // TLS before anything else: a server that does not offer it, or does not agree, gets nothing more.
    at("starttls");
    if (!offered(hello.lines).startTls) throw new SmtpError("tls");
    await expectCode(wire.ask("STARTTLS\r\n"), [220], "tls");
    wire.upgrade(connection.startTls);
    // What the server said before TLS is forgotten: it is asked again, over TLS.
    at("hello");
    hello = await expectCode(wire.ask(`EHLO ${s.helo}\r\n`), [250], "refused");
  }
  const ways = offered(hello.lines);
  at("auth");
  if (ways.plain) {
    await expectCode(wire.ask(`AUTH PLAIN ${base64(`\0${s.user}\0${s.password}`)}\r\n`), [235], "auth");
  } else if (ways.login) {
    await expectCode(wire.ask("AUTH LOGIN\r\n"), [334], "auth");
    await expectCode(wire.ask(`${base64(s.user)}\r\n`), [334], "auth");
    await expectCode(wire.ask(`${base64(s.password)}\r\n`), [235], "auth");
  } else {
    // No sign-in offered that this client speaks: the password stays here.
    throw new SmtpError("auth");
  }
}

/** Sixteen random bytes as hex: the part before the @ of a Message-ID. */
function messageIdPart(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a send may be told besides the server: other waits, and who hears how far it came. */
export type SendOptions = { limits?: SmtpLimits; stage?: (stage: SmtpStage) => void };

/**
 * Sends one mail to the server in `s` over a connection `open` makes, one try. Resolves
 * when the server took it; rejects with an SmtpError and nothing else, whatever was handed
 * in, with `bodyWritten` true once the message had left. Everything is checked before a
 * connection exists, so a refusal writes nothing.
 */
export function sendOnce(s: SmtpSettings, open: (s: SmtpSettings) => Promise<SmtpConnection>, mail: Mail, opts: SendOptions = {}): Promise<void> {
  return run(s, open, { mail }, opts);
}

/**
 * Connects, signs in and says goodbye, sending nothing: the operator's check of a mail
 * server. Resolves when the server took the sign-in; rejects with an SmtpError as a send
 * does (never with `bodyWritten`). Every wait of a send holds here too.
 */
export function checkOnce(s: SmtpSettings, open: (s: SmtpSettings) => Promise<SmtpConnection>, opts: SendOptions = {}): Promise<void> {
  return run(s, open, null, opts);
}

/** One conversation: a send for `{ mail }` (whatever the mail is), a check of the sign-in alone for null. */
async function run(s: SmtpSettings, open: (s: SmtpSettings) => Promise<SmtpConnection>, sending: { mail: Mail } | null, opts: SendOptions): Promise<void> {
  const limits = opts.limits ?? SMTP_LIMITS;
  let reached: SmtpStage = "check";
  const at = (stage: SmtpStage) => {
    reached = stage;
    try {
      opts.stage?.(stage);
    } catch {
      // A listener that fails changes nothing of the send.
    }
  };
  let wire: Wire | null = null;
  let expired = false;
  let bodyWritten = false;
  let total: ReturnType<typeof setTimeout> | null = null;
  try {
    at("check");
    if (s === null || typeof s !== "object") throw new SmtpError("refused");
    if (sending !== null) checkEnvelope(sending.mail, s.from);
    if (typeof s.helo !== "string" || !HELO.test(s.helo)) throw new SmtpError("refused");
    for (const secret of [s.user, s.password]) {
      if (typeof secret !== "string" || secret === "" || secret.includes("\0")) throw new SmtpError("auth");
    }
    if (typeof s.host !== "string" || !HOST.test(s.host)) throw new SmtpError("connect");
    if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new SmtpError("connect");
    const message = sending === null ? "" : buildMessage(sending.mail, s.from, Date.now(), messageIdPart());

    total = setTimeout(() => {
      expired = true;
      wire?.fail("timeout");
    }, limits.totalMs);
    at("connect");
    const connection = await openWithin(open, s, limits.connectMs);
    wire = new Wire(connection.link, limits.replyMs, connection.tls === "first");
    if (expired) throw new SmtpError("timeout");
    if (sending === null) {
      await signIn(wire, connection, s, at);
    } else {
      await converse(wire, connection, s, sending.mail, message, () => {
        bodyWritten = true;
      }, at);
    }
    // The server has taken the mail. Whatever happens to the goodbye, it is sent, and
    // saying otherwise could make a caller send it again. The goodbye still falls
    // under the same waits.
    try {
      await wire.ask("QUIT\r\n");
    } catch {
      // Nothing to do: the mail is with the server.
    }
  } catch (error) {
    // Only this file's own fixed reasons leave it, with whether the message had left.
    // `recipient` only from the server's refusal above, `check` only before any connection; a wait or a drop is neither.
    const failedAt = error instanceof SmtpError && error.failedAt === "recipient" ? "recipient" : reached === "check" ? "check" : null;
    throw new SmtpError(error instanceof SmtpError ? error.reason : "refused", bodyWritten, failedAt);
  } finally {
    if (total !== null) clearTimeout(total);
    wire?.close();
  }
}

/** One mail server as failoverMailer takes it: a send that reports how far it came. */
export type SmtpRoute = (mail: Mail, stage: (stage: SmtpStage) => void) => Promise<void>;

/**
 * Whether a failed send may go to the next server: only when it certainly was not sent and
 * the server never saw the recipient. A mail refused before any connection (`check`) would
 * be refused by the next server too, and a recipient the server refused, or did not answer
 * for, is never offered to another; nor is a mail whose message had left.
 */
export function mayTryNext(error: unknown, stage: SmtpStage): boolean {
  if (!(error instanceof SmtpError) || error.bodyWritten) return false;
  return stage === "connect" || stage === "greeting" || stage === "hello" || stage === "starttls" || stage === "auth" || stage === "sender";
}

/**
 * A mailer over one or more mail servers, tried in order, one try each: the next only when
 * the one before failed to connect, start TLS, sign in or take the sender (mayTryNext).
 * Mails go one at a time, in the order they were handed in; at most MAIL_QUEUE_MAX wait,
 * and one more is refused at once, not sent. A failure is the last server's SmtpError.
 */
export function failoverMailer(routes: readonly SmtpRoute[]): Mailer {
  const list = [...routes];
  let chain: Promise<void> = Promise.resolve();
  // Mails handed in and not yet ended: the one on its way and those that wait for it.
  let held = 0;
  const one = async (mail: Mail): Promise<void> => {
    let last: unknown = new SmtpError("refused");
    for (const route of list) {
      let stage: SmtpStage = "check";
      try {
        await route(mail, (s) => {
          stage = s;
        });
        return;
      } catch (error) {
        last = error;
        if (!mayTryNext(error, stage)) break;
      }
    }
    throw last instanceof SmtpError ? last : new SmtpError("refused", true);
  };
  return {
    send(mail: Mail): Promise<void> {
      if (held >= MAIL_QUEUE_MAX + 1) return Promise.reject(new SmtpError("refused", false, "queue"));
      held += 1;
      const run = chain.then(() => one(mail)).finally(() => {
        held -= 1;
      });
      chain = run.then(
        () => {},
        () => {},
      );
      return run;
    },
  };
}
