// Test only: a fake mail server's side of an SMTP conversation, with no socket and no
// platform API, so the same file serves the tests of the shared client (test/smtp-core.test.ts)
// and of the Worker's mail (test/worker-mail.test.ts) on both test configurations. Two ways to
// reach it: as the shared client's connection (memoryConnection) and as a socket of the shape
// `cloudflare:sockets` gives (fakeSocketConnect). Nothing here contacts anything.
import type { SmtpConnection, SmtpLink } from "../src/smtp-core.ts";

export type Step = "greeting" | "ehlo" | "starttls" | "ehlo2" | "auth" | "mail" | "rcpt" | "data" | "body" | "quit";

/**
 * What the server answers at each step instead of the usual; null is silence (a stall).
 * `hangUpAt` ends the connection at that step instead of answering. `inject` is sent right
 * after the yes to STARTTLS, before TLS: what an attacker in the middle could slip in.
 */
export type Script = Partial<Record<Step, string | null>> & { hangUpAt?: Step; inject?: string };

/** One fake server: what the client said, and the messages it took. */
export class FakeServer {
  /** Every line the client sent outside the message, in order. */
  readonly commands: string[] = [];
  /** Every message received, as it was on the wire, without the final dot line. */
  readonly bodies: string[] = [];
  /** Every byte the client sent, and every byte it sent before TLS was up. */
  raw = "";
  rawBeforeTls = "";
  /** Whether TLS is up: from the start with TLS from the first byte, after STARTTLS otherwise. */
  tlsUp: boolean;
  /** Whether a STARTTLS was agreed to and the connection is waiting for the client to start TLS. */
  awaitingTls = false;
  private pending = "";
  private inData = false;
  private login = 0;

  constructor(
    private readonly script: Script,
    private readonly startTls: boolean,
    public out: (text: string) => void = () => {},
    public hangUp: () => void = () => {},
  ) {
    this.tlsUp = !startTls;
  }

  start(): void {
    this.say("greeting", "220 mail.test ESMTP ready");
  }

  /** TLS is up: the client called startTls after the server's yes. */
  upgraded(): void {
    this.awaitingTls = false;
    this.tlsUp = true;
  }

  private say(step: Step, usual: string): void {
    if (this.script.hangUpAt === step) return this.hangUp();
    const text = step in this.script ? this.script[step] : usual;
    if (text === null || text === undefined) return;
    this.out(text + "\r\n");
  }

  feed(text: string): void {
    this.raw += text;
    if (!this.tlsUp) this.rawBeforeTls += text;
    this.pending += text;
    for (;;) {
      if (this.inData) {
        const end = this.pending.indexOf("\r\n.\r\n");
        if (end < 0) return;
        this.bodies.push(this.pending.slice(0, end + 2));
        this.pending = this.pending.slice(end + 5);
        this.inData = false;
        this.say("body", "250 2.0.0 queued as 4F9A1");
        continue;
      }
      const end = this.pending.indexOf("\r\n");
      if (end < 0) return;
      const line = this.pending.slice(0, end);
      this.pending = this.pending.slice(end + 2);
      this.commands.push(line);
      this.handle(line);
    }
  }

  private handle(line: string): void {
    if (this.login === 1) {
      this.login = 2;
      return this.out("334 UGFzc3dvcmQ6\r\n");
    }
    if (this.login === 2) {
      this.login = 0;
      return this.say("auth", "235 2.7.0 accepted");
    }
    const verb = line.toUpperCase();
    if (verb.startsWith("EHLO ")) {
      // Before TLS a STARTTLS server offers STARTTLS and no sign-in; over TLS, the sign-in.
      if (!this.tlsUp) return this.say("ehlo", "250-mail.test\r\n250-SIZE 35882577\r\n250 STARTTLS");
      return this.say(this.startTls ? "ehlo2" : "ehlo", "250-mail.test\r\n250-SIZE 35882577\r\n250-8BITMIME\r\n250 AUTH PLAIN LOGIN");
    }
    if (verb === "STARTTLS") {
      const reply = "starttls" in this.script ? this.script.starttls : "220 2.0.0 go ahead";
      if (typeof reply === "string" && reply.startsWith("220") && this.script.hangUpAt !== "starttls") this.awaitingTls = true;
      // Slipped in together with the yes, as it would arrive from the network.
      if (this.script.inject !== undefined && this.script.hangUpAt !== "starttls") return this.out((typeof reply === "string" ? reply + "\r\n" : "") + this.script.inject);
      return this.say("starttls", "220 2.0.0 go ahead");
    }
    if (verb === "AUTH LOGIN") {
      this.login = 1;
      return this.out("334 VXNlcm5hbWU6\r\n");
    }
    if (verb.startsWith("AUTH PLAIN ")) return this.say("auth", "235 2.7.0 accepted");
    if (verb.startsWith("MAIL FROM:")) return this.say("mail", "250 2.1.0 ok");
    if (verb.startsWith("RCPT TO:")) return this.say("rcpt", "250 2.1.5 ok");
    if (verb === "DATA") {
      const reply = "data" in this.script ? this.script.data : "354 end with a dot";
      if (typeof reply === "string" && reply.startsWith("354") && this.script.hangUpAt !== "data") this.inData = true;
      return this.say("data", "354 end with a dot");
    }
    if (verb === "QUIT") {
      this.say("quit", "221 2.0.0 bye");
      if (this.script.quit !== null) this.hangUp();
      return;
    }
    this.out("500 5.5.1 what\r\n");
  }
}

/** A message as the receiving server would store it: dots unstuffed. */
export const unstuffed = (wire: string) =>
  wire
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? line.slice(1) : line))
    .join("\r\n");

/**
 * The fake server as the shared client's connection, in memory: `tls` says how TLS is had.
 * Each piece the server says arrives in its own task, as from a network.
 */
export function memoryConnection(script: Script = {}, tls: "ready" | "first" | "starttls" = "first") {
  let opened = 0;
  let destroyed = 0;
  const server = new FakeServer(script, tls === "starttls");
  const linkFor = (): SmtpLink => {
    let data: ((text: string) => void) | null = null;
    let gone: (() => void) | null = null;
    let live = true;
    server.out = (text) => setTimeout(() => live && data?.(text), 0);
    server.hangUp = () => setTimeout(() => live && gone?.(), 0);
    return {
      onData: (l) => void (data = l),
      onGone: (l) => void (gone = l),
      write: (text) => {
        if (!live) throw new Error("closed");
        server.feed(text);
      },
      destroy: () => {
        if (live) destroyed += 1;
        live = false;
      },
    };
  };
  let startTlsCalls = 0;
  const open = async (): Promise<SmtpConnection> => {
    opened += 1;
    const link = linkFor();
    setTimeout(() => server.start(), 0);
    if (tls !== "starttls") return { link, tls };
    return {
      link,
      tls,
      startTls: () => {
        startTlsCalls += 1;
        if (!server.awaitingTls) throw new Error("no STARTTLS was agreed");
        server.upgraded();
        return linkFor();
      },
    };
  };
  return { server, open, opened: () => opened, destroyed: () => destroyed, startTlsCalls: () => startTlsCalls };
}

const latin1 = (bytes: Uint8Array) => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
const bytesOf = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);

/** One fake socket of the shape `cloudflare:sockets` gives, on the fake server. */
export type FakeSocket = {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  closed: boolean;
  close(): Promise<void>;
  startTls(options?: { expectedServerHostname?: string }): FakeSocket;
};

/**
 * A `connect()` in the shape of `cloudflare:sockets` that reaches a fake server per call, made
 * by `scriptFor(call)` (null: the connection is refused). It records every call: the address,
 * the options, the server, and for STARTTLS the options of startTls and whether the first
 * socket's streams were still locked then. `chunkSize` cuts what the server says into pieces.
 * `neverOpens` makes a socket (all, or those of the calls it names) whose `opened` never settles.
 * `maxOpen` is the platform's limit on connections open at once in one invocation: a socket
 * counts until it is closed, and a call beyond the limit throws. `open()` says how many are open.
 */
export function fakeSocketConnect(scriptFor: (call: number) => Script | null, opts: { chunkSize?: number; neverOpens?: boolean | ((call: number) => boolean); maxOpen?: number; startTlsThrows?: boolean } = {}) {
  let openNow = 0;
  const calls: { address: { hostname: string; port: number }; options: { secureTransport: string; allowHalfOpen: boolean }; server: FakeServer | null; startTls: { expectedServerHostname?: string }[]; lockedAtStartTls: boolean[]; sockets: FakeSocket[] }[] = [];
  const socketFor = (server: FakeServer, record: (typeof calls)[number], neverOpens: boolean): FakeSocket => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let open = true;
    // Whether this socket object still holds a connection the platform counts.
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      openNow -= 1;
    };
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        if (!open) throw new Error("closed");
        server.feed(latin1(chunk));
      },
    });
    const socket: FakeSocket = {
      readable,
      writable,
      opened: neverOpens ? new Promise(() => {}) : Promise.resolve({}),
      closed: false,
      close: async () => {
        socket.closed = true;
        uncount();
        if (open) {
          open = false;
          try {
            controller.close();
          } catch {
            // Already closed or cancelled.
          }
        }
      },
      startTls: (options) => {
        record.startTls.push(options ?? {});
        record.lockedAtStartTls.push(readable.locked || writable.locked);
        // A platform that refuses to start TLS on this socket: it stays open until closed.
        if (opts.startTlsThrows === true) throw new Error("TLS could not be started");
        if (!server.awaitingTls) throw new Error("no STARTTLS was agreed");
        open = false;
        server.upgraded();
        // The connection goes on in the new socket object, which now carries the count.
        uncount();
        openNow += 1;
        const next = socketFor(server, record, false);
        record.sockets.push(next);
        return next;
      },
    };
    server.out = (text) => {
      const size = opts.chunkSize ?? text.length;
      for (let i = 0; i < text.length; i += size) {
        const piece = text.slice(i, i + size);
        setTimeout(() => {
          if (!open) return;
          try {
            controller.enqueue(bytesOf(piece));
          } catch {
            // The reader went away.
          }
        }, 0);
      }
    };
    server.hangUp = () =>
      setTimeout(() => {
        if (!open) return;
        open = false;
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }, 0);
    return socket;
  };
  const connect = (address: { hostname: string; port: number }, options: { secureTransport: "on" | "starttls"; allowHalfOpen: false }) => {
    const script = scriptFor(calls.length);
    const record: (typeof calls)[number] = { address, options, server: null, startTls: [], lockedAtStartTls: [], sockets: [] };
    calls.push(record);
    if (script === null) throw new Error("connection refused");
    if (opts.maxOpen !== undefined && openNow >= opts.maxOpen) throw new Error("too many open connections");
    const server = new FakeServer(script, options.secureTransport === "starttls");
    record.server = server;
    openNow += 1;
    const never = typeof opts.neverOpens === "function" ? opts.neverOpens(calls.length - 1) : opts.neverOpens === true;
    const socket = socketFor(server, record, never);
    record.sockets.push(socket);
    setTimeout(() => server.start(), 0);
    return socket;
  };
  return { connect, calls, open: () => openNow };
}
