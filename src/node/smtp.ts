// Sends one mail through a mail server: SMTP over TLS from the first byte (port 465),
// signed in as one mailbox. The checks, the message and the conversation are the shared
// client's (src/smtp-core.ts, which also carries the Worker's mail); this file is the Node
// target's transport: the TLS connection, written against node:tls only. The connection can
// be handed in, which is how the tests run it without a socket.
//
// Rules this file keeps, each with a test in test/node-smtp.test.ts:
// - Nothing is said before TLS is up and the certificate was checked against the host.
// - The password leaves only after the server offered a sign-in this client speaks.
// - Every wait has an end: the connection, each reply, and the whole conversation.
// - One send is one try. Nothing is retried here, so nothing can be sent twice by this
//   file. A caller that retries may send twice: once the message itself was written,
//   a failure (`refused` or `timeout`) does not tell whether the server took the mail.
//   Only `connect`, `tls` and `auth` are certain non-sends, as is any failure whose
//   `bodyWritten` is false.
// - Every failure of a send is an SmtpError, whatever was handed in.
// - A failure is one of five fixed reasons. The server's words, the password, the
//   recipient and the mail's text never enter an error, and this file writes no log.
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import * as tls from "node:tls";
import type { Mailer } from "../mail.ts";
import { SMTP_LIMITS, SmtpError, sendOnce, type SmtpConnection, type SmtpLink, type SmtpReason, type SmtpSettings } from "../smtp-core.ts";

export { MAX_INLINE, MAX_INLINE_BYTES, MAX_TEXT_BYTES, SMTP_LIMITS, SmtpError, buildMessage, type SmtpReason, type SmtpSettings } from "../smtp-core.ts";

/**
 * How the connection is made, as data: the certificate must be valid for the host
 * (never switched off, whatever the environment says), the host's name is sent so the
 * server can pick its certificate, and nothing older than TLS 1.2 is spoken. An IP
 * address has no name to send; the certificate is then checked against the address.
 */
export function tlsOptions(s: SmtpSettings): tls.ConnectionOptions {
  const options: tls.ConnectionOptions = { host: s.host, port: s.port, rejectUnauthorized: true, minVersion: "TLSv1.2" };
  if (isIP(s.host) === 0) options.servername = s.host;
  return options;
}

/** The connection this client makes itself: TLS from the first byte, checked, within the time allowed. */
function openTls(s: SmtpSettings): Promise<Duplex> {
  return new Promise<Duplex>((resolve, reject) => {
    let reached = false;
    let settled = false;
    let socket: tls.TLSSocket;
    try {
      socket = tls.connect(tlsOptions(s));
    } catch {
      return reject(new SmtpError("connect"));
    }
    const fail = (reason: SmtpReason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(new SmtpError(reason));
    };
    const timer = setTimeout(() => fail("timeout"), SMTP_LIMITS.connectMs);
    socket.once("connect", () => {
      reached = true;
    });
    socket.once("secureConnect", () => {
      if (settled) return;
      // rejectUnauthorized already ends an unchecked connection; this is the second lock.
      if (socket.authorized !== true || socket.encrypted !== true) return fail("tls");
      settled = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on("error", () => fail(reached ? "tls" : "connect"));
    socket.once("close", () => fail(reached ? "tls" : "connect"));
  });
}

/**
 * A Node stream as the shared client's connection: text in and out as latin1 (everything
 * the client writes is ASCII), and its error, end and close as the one way it is gone.
 * The listeners stay for the life of the stream, so a late error is never left unheard.
 */
function streamLink(stream: Duplex): SmtpLink {
  return {
    onData: (listener) => {
      stream.on("data", (chunk: Buffer | string) => listener(typeof chunk === "string" ? chunk : chunk.toString("latin1")));
    },
    onGone: (listener) => {
      stream.on("error", listener);
      stream.on("end", listener);
      stream.on("close", listener);
    },
    write: (text) => {
      stream.write(text, "latin1");
    },
    destroy: () => {
      stream.destroy();
    },
  };
}

/** `connect` as the shared client opens a connection: the stream it gives, with TLS up and checked. */
function opener(connect: (s: SmtpSettings) => Promise<Duplex>): (s: SmtpSettings) => Promise<SmtpConnection> {
  return (s) => Promise.resolve(connect(s)).then((stream) => ({ link: streamLink(stream), tls: "ready" as const }));
}

/**
 * A mailer that hands each mail to the mail server in `s`, one connection per mail.
 * `connect` replaces the way the connection is made (tests hand in one that lives in
 * memory); without it the connection is TLS as tlsOptions describes. A send rejects
 * with an SmtpError and nothing else, whatever was handed in.
 *
 * A send that resolves was taken by the server. One that rejects with `connect`, `tls`
 * or `auth`, or with `bodyWritten` false, was not sent. One that rejects with `refused`
 * or `timeout` and `bodyWritten` true may have been taken all the same: the server had
 * the whole message and did not confirm it. Sending that mail again can deliver it twice.
 */
export function smtpMailer(s: SmtpSettings, connect: (s: SmtpSettings) => Promise<Duplex> = openTls): Mailer {
  const open = opener(connect);
  return {
    send(mail) {
      return sendOnce(s, open, mail);
    },
  };
}

