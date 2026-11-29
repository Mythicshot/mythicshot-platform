/// <reference types="vite/client" />
// Mail on the Worker (src/cloudflare/mail.ts): its settings, the shared client over sockets of
// the shape `cloudflare:sockets` gives (test/fake-smtp.ts makes them in memory), the second
// server, the wiring into the deps and the app, and the operator's check. Runs on both test
// configurations: no socket is ever opened and nothing is contacted. Every address is a
// placeholder.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import type { Hosts } from "../src/hosts.ts";
import type { Mailer } from "../src/mail.ts";
import type { Config, Deps } from "../src/ports.ts";
import { SmtpError, type SmtpLimits } from "../src/smtp-core.ts";
import { fakeSocketConnect, unstuffed, type Script } from "./fake-smtp.ts";

type Connect = ReturnType<typeof fakeSocketConnect>["connect"];
type Options = { connect?: Connect; limits?: SmtpLimits; boundMs?: number };
type WorkerSmtp = { host: string; port: number; user: string; password: string; from: string; helo: string; secure: "on" | "starttls" };
type MailModule = {
  workerMailSettings(env: Record<string, unknown>, config: Config): { servers: WorkerSmtp[]; lines: string[] };
  mailFromWorkerEnv(env: Record<string, unknown>, config: Config, opts?: Options): { mailer: Mailer | null; lines: string[] };
  workerSmtpMailer(servers: WorkerSmtp[], opts?: Options): Mailer;
  mailCheck(env: Record<string, unknown>, config: Config, opts?: Options): Promise<string[]>;
  WORKER_SMTP_LIMITS: SmtpLimits;
  WORKER_MAIL_VARS: readonly string[];
  requestMailBound(limits: SmtpLimits): number;
};
type Entry = {
  depsFromEnv(env: Record<string, unknown>, hosts: Hosts | null, allowance?: number | null, ctx?: unknown, billing?: null, mailOptions?: Options): Deps;
  scheduledMailCheck(env: Record<string, unknown>, opts?: Options): Promise<string[]>;
  MAIL_CHECK_CRON: string;
  default: { scheduled(controller: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> };
};

// src/cloudflare is outside the Node type check (it uses the Workers types), so the modules
// are loaded through a glob and given their shape here.
const load = import.meta.glob(["../src/cloudflare/mail.ts", "../src/cloudflare/entry.ts"]);
const mail = (await load["../src/cloudflare/mail.ts"]()) as MailModule;
const entry = (await load["../src/cloudflare/entry.ts"]()) as Entry;

const PASSWORD = "pw-S3cret/with+chars=";
const PASSWORD2 = "second-S3cret=pw";
const TWO: Config = { publicImageBase: "", setupCode: null, hosts: { tours: "tours.example.test", app: "app.example.test" } };
const MAIL_ENV = { MAIL_MODE: "smtp", MAIL_FROM: "no-reply@example.test", SMTP_HOST: "mail.example.test", SMTP_PORT: "465", SMTP_USER: "no-reply@example.test", SMTP_PASSWORD: PASSWORD };
const SECOND = { SMTP2_HOST: "backup.example.test", SMTP2_PORT: "587", SMTP2_USER: "backup@example.test", SMTP2_PASSWORD: PASSWORD2 };
const QUICK: SmtpLimits = { connectMs: 60, replyMs: 60, totalMs: 400 };
const MESSAGE = { to: "ada@example.test", subject: "Hello", text: "Hi.\n" };

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every console.error line while `work` runs. */
async function errorsDuring<T>(work: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  const value = await work();
  return { value, lines };
}

describe("the mail settings on the Worker", () => {
  const settings = (env: Record<string, unknown>, config: Config = TWO) => mail.workerMailSettings(env, config);

  it("are the Node target's, read the same way, with port 465 TLS from the first byte and 587 STARTTLS", () => {
    expect(settings(MAIL_ENV)).toEqual({ servers: [{ host: "mail.example.test", port: 465, user: "no-reply@example.test", password: PASSWORD, from: "no-reply@example.test", helo: "app.example.test", secure: "on" }], lines: [] });
    expect(settings({ ...MAIL_ENV, SMTP_PORT: "" }).servers[0]).toMatchObject({ port: 465, secure: "on" });
    expect(settings({ ...MAIL_ENV, SMTP_PORT: "587" }).servers[0]).toMatchObject({ port: 587, secure: "starttls" });
    expect(settings({ ...MAIL_ENV, SMTP_PORT: "2465" }).servers[0]).toMatchObject({ port: 2465, secure: "on" });
  });

  it("without MAIL_MODE=smtp nothing is read and nothing is said: mail stays off as before", () => {
    for (const env of [{}, { MAIL_MODE: "" }, { MAIL_MODE: "off" }, { ...MAIL_ENV, MAIL_MODE: "off" }, { SMTP_PASSWORD: PASSWORD }]) expect(settings(env)).toEqual({ servers: [], lines: [] });
    expect(mail.mailFromWorkerEnv({}, TWO)).toEqual({ mailer: null, lines: [] });
  });

  it("a setting that cannot be used turns mail off with the Node target's line, which holds no value", () => {
    const off = (name: string) => `mail: off, because ${name} is missing or not usable. The site runs; sign-in mails are not sent.`;
    const cases: [Record<string, unknown>, string][] = [
      [{ ...MAIL_ENV, MAIL_MODE: "sendmail" }, off("MAIL_MODE")],
      [{ ...MAIL_ENV, MAIL_FROM: "made-up" }, off("MAIL_FROM")],
      [{ ...MAIL_ENV, SMTP_HOST: "made-up.example.test:465" }, off("SMTP_HOST")],
      [{ ...MAIL_ENV, SMTP_PORT: "made-up" }, off("SMTP_PORT")],
      [{ ...MAIL_ENV, SMTP_PORT: "70000" }, off("SMTP_PORT")],
      [{ ...MAIL_ENV, SMTP_USER: "" }, off("SMTP_USER")],
      [{ ...MAIL_ENV, SMTP_PASSWORD: undefined }, off("SMTP_PASSWORD")],
      [{ ...MAIL_ENV, SMTP_PASSWORD: "made\nup" }, off("SMTP_PASSWORD")],
      // A var that is not text (a JSON var, or a binding by that name) is never read as unset.
      [{ ...MAIL_ENV, SMTP_PORT: 465 }, off("SMTP_PORT")],
      [{ ...MAIL_ENV, MAIL_MODE: true }, off("MAIL_MODE")],
      [{ ...MAIL_ENV, SMTP_PORT: "25" }, "mail: off, because SMTP_PORT is 25, which the hosting platform blocks. Use 465, or 587 for STARTTLS. The site runs; sign-in mails are not sent."],
    ];
    for (const [env, line] of cases) {
      const got = settings(env);
      expect(got, line).toEqual({ servers: [], lines: [line] });
      for (const value of [PASSWORD, "made-up", "made", "70000"]) expect(got.lines[0]).not.toContain(value);
    }
    // No address for links: the Node target's line too.
    expect(settings(MAIL_ENV, { publicImageBase: "", setupCode: null, hosts: null })).toEqual({ servers: [], lines: ["mail: off, because no address for sign-in links is set. Set APP_HOST and TOURS_HOST, or SITE_HOST."] });
    expect(settings({ ...MAIL_ENV, SITE_HOST: "made up" }, { publicImageBase: "", setupCode: null, hosts: null })).toEqual({ servers: [], lines: [off("SITE_HOST")] });
    expect(settings(MAIL_ENV, { publicImageBase: "", setupCode: null, hosts: null, siteHost: "tours.example.test" }).servers[0].helo).toBe("tours.example.test");
  });

  it("the second server is used when all four of its settings can be used, shares the sender, and never stops mail", () => {
    const both = settings({ ...MAIL_ENV, ...SECOND });
    expect(both.lines).toEqual([]);
    expect(both.servers[1]).toEqual({ host: "backup.example.test", port: 587, user: "backup@example.test", password: PASSWORD2, from: "no-reply@example.test", helo: "app.example.test", secure: "starttls" });
    const unused = (name: string) => `mail: the second mail server is not used, because ${name} is missing or not usable. Mail goes through the first one only.`;
    for (const [extra, line] of [
      [{ ...SECOND, SMTP2_HOST: "" }, unused("SMTP2_HOST")],
      [{ ...SECOND, SMTP2_PORT: "x" }, unused("SMTP2_PORT")],
      [{ ...SECOND, SMTP2_USER: undefined }, unused("SMTP2_USER")],
      [{ ...SECOND, SMTP2_PASSWORD: undefined }, unused("SMTP2_PASSWORD")],
      [{ SMTP2_PASSWORD: PASSWORD2 }, unused("SMTP2_HOST")],
      [{ ...SECOND, SMTP2_PORT: "25" }, "mail: the second mail server is not used, because SMTP2_PORT is 25, which the hosting platform blocks. Mail goes through the first one only."],
    ] as [Record<string, unknown>, string][]) {
      const got = settings({ ...MAIL_ENV, ...extra });
      expect(got.servers).toHaveLength(1);
      expect(got.lines).toEqual([line]);
      expect(got.lines[0]).not.toContain(PASSWORD2);
    }
    // With the first off, the second is not read at all.
    expect(settings({ ...MAIL_ENV, SMTP_HOST: "", ...SECOND })).toEqual({ servers: [], lines: ["mail: off, because SMTP_HOST is missing or not usable. The site runs; sign-in mails are not sent."] });
  });

  it("the Worker's waits leave room for both servers inside the time the platform gives work after the answer", () => {
    expect(mail.WORKER_SMTP_LIMITS).toEqual({ connectMs: 5_000, replyMs: 10_000, totalMs: 12_000 });
    expect(2 * mail.WORKER_SMTP_LIMITS.totalMs).toBeLessThan(30_000);
  });
});

describe("the client over the platform's sockets", () => {
  const first = (port = 465): WorkerSmtp => ({ host: "mail.example.test", port, user: "no-reply@example.test", password: PASSWORD, from: "no-reply@example.test", helo: "app.example.test", secure: port === 587 ? "starttls" : "on" });

  it("port 465: one socket with TLS from the first byte, the mail sent, the socket closed", async () => {
    const fake = fakeSocketConnect(() => ({}), { chunkSize: 3 });
    await mail.workerSmtpMailer([first()], { connect: fake.connect, limits: QUICK }).send(MESSAGE);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].address).toEqual({ hostname: "mail.example.test", port: 465 });
    expect(fake.calls[0].options).toEqual({ secureTransport: "on", allowHalfOpen: false });
    const server = fake.calls[0].server!;
    expect(server.commands).toEqual(["EHLO app.example.test", `AUTH PLAIN ${b64(`\0no-reply@example.test\0${PASSWORD}`)}`, "MAIL FROM:<no-reply@example.test>", "RCPT TO:<ada@example.test>", "DATA", "QUIT"]);
    expect(unstuffed(server.bodies[0])).toContain("\r\nSubject: Hello\r\n");
    expect(fake.calls[0].sockets[0].closed).toBe(true);
    expect(fake.calls[0].startTls).toEqual([]);
  });

  it("port 587: STARTTLS, with nothing being read while TLS starts and the host's name to check", async () => {
    const fake = fakeSocketConnect(() => ({}));
    await mail.workerSmtpMailer([first(587)], { connect: fake.connect, limits: QUICK }).send(MESSAGE);
    const call = fake.calls[0];
    expect(call.options).toEqual({ secureTransport: "starttls", allowHalfOpen: false });
    expect(call.startTls).toEqual([{ expectedServerHostname: "mail.example.test" }]);
    expect(call.lockedAtStartTls).toEqual([false]);
    expect(call.server!.rawBeforeTls).toBe("EHLO app.example.test\r\nSTARTTLS\r\n");
    expect(call.server!.bodies).toHaveLength(1);
    expect(call.sockets).toHaveLength(2);
    expect(call.sockets[1].closed).toBe(true);
  });

  it("a server that stalls, a socket that never opens, one refused, and a reply too large each end with their reason", async () => {
    const once = async (scriptFor: (n: number) => Script | null, opts: { neverOpens?: boolean } = {}, port = 465) => {
      const fake = fakeSocketConnect(scriptFor, opts);
      const e = await mail.workerSmtpMailer([first(port)], { connect: fake.connect, limits: QUICK }).send(MESSAGE).then(() => "sent", (x: unknown) => x);
      expect(e).toBeInstanceOf(SmtpError);
      return (e as SmtpError).reason;
    };
    expect(await once(() => ({ greeting: null }))).toBe("timeout");
    expect(await once(() => ({ ehlo2: null }), {}, 587)).toBe("timeout");
    expect(await once(() => ({}), { neverOpens: true })).toBe("timeout");
    expect(await once(() => null)).toBe("connect");
    expect(await once(() => ({ ehlo: "250-" + "x".repeat(70_000) }))).toBe("refused");
    expect(await once(() => ({ inject: "250 AUTH PLAIN\r\n" }), {}, 587)).toBe("tls");
  });

  it("port 25 is refused before any socket, even if it reached the client", async () => {
    const fake = fakeSocketConnect(() => ({}));
    const e = await mail.workerSmtpMailer([{ ...first(), port: 25 }], { connect: fake.connect, limits: QUICK }).send(MESSAGE).then(() => "sent", (x: unknown) => x);
    expect((e as SmtpError).reason).toBe("connect");
    expect(fake.calls).toEqual([]);
  });

  it("the second server is used when the first cannot be reached or refuses the sign-in, and not for a refused recipient", async () => {
    const env = { ...MAIL_ENV, ...SECOND };
    for (const [firstScript, used] of [
      [null, true],
      [{ auth: "535 5.7.8 no" }, true],
      [{ greeting: null }, true],
      [{ rcpt: "550 5.1.1 no such user" }, false],
      [{ body: "554 rejected" }, false],
      [{}, false],
    ] as [Script | null, boolean][]) {
      const fake = fakeSocketConnect((n) => (n === 0 ? firstScript : {}));
      const mailer = mail.mailFromWorkerEnv(env, TWO, { connect: fake.connect, limits: QUICK }).mailer!;
      await mailer.send(MESSAGE).catch(() => {});
      expect(fake.calls.length, JSON.stringify(firstScript)).toBe(used ? 2 : 1);
      if (used) {
        expect(fake.calls[1].address).toEqual({ hostname: "backup.example.test", port: 587 });
        expect(fake.calls[1].server!.commands).toContain(`AUTH PLAIN ${b64(`\0backup@example.test\0${PASSWORD2}`)}`);
        expect(fake.calls[1].server!.bodies).toHaveLength(1);
      }
    }
  });
});

describe("the wiring: every mail of the app goes through the Worker's mailer", () => {
  /** A site with an admin and one account, whose mailer is the Worker's over fake sockets. */
  async function site(script: Script = {}) {
    const made = await makeDeps(TWO);
    const fake = fakeSocketConnect(() => script);
    const built = mail.mailFromWorkerEnv(MAIL_ENV, made.deps.config, { connect: fake.connect, limits: QUICK });
    made.deps.mail = built.mailer!;
    await seedAccount(made.deps, { admin: true, username: "boss" });
    const a = await seedAccount(made.deps, { username: "alice" });
    return { ...made, fake, a };
  }

  const ask = (deps: Deps, email: string) =>
    createApp(deps).fetch(
      new Request("https://app.example.test/api/v1/signin/request", {
        method: "POST",
        body: JSON.stringify({ email }),
        headers: { "content-type": "application/json", origin: "https://app.example.test", "sec-fetch-site": "same-origin" },
      }),
    );

  it("a sign-in request hands the sign-in mail to the mail server after the answer", async () => {
    const s = await site();
    const res = await ask(s.deps, s.a.email);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":true}');
    await s.settle();
    expect(s.fake.calls).toHaveLength(1);
    const message = unstuffed(s.fake.calls[0].server!.bodies[0]);
    expect(message).toContain(`\r\nTo: ${s.a.email}\r\n`);
    expect(message).toMatch(/https:\/\/app\.example\.test\/signin\/link#c=dpl_[0-9a-f]{40}/);
  });

  it("a slow mail server holds no answer, and the answer is the same for an address without an account", async () => {
    // A server that never greets: the mail can end only when the client gives up on it. What
    // happens is recorded in order, so the test says what came first, whatever the machine's speed.
    const s = await site({ greeting: null });
    const events: string[] = [];
    const real = s.deps.mail!;
    s.deps.mail = {
      send: (m) => {
        events.push("mail started");
        return real.send(m).finally(() => events.push("mail ended"));
      },
    };
    const { value, lines } = await errorsDuring(async () => {
      const known = await ask(s.deps, s.a.email);
      events.push("answer");
      // The answer is out before the mail server has even been reached.
      const callsAtAnswer = s.fake.calls.length;
      const stranger = await ask(s.deps, "nobody-here@example.test");
      events.push("stranger's answer");
      const answers = [known.status, await known.text(), stranger.status, await stranger.text()];
      await s.settle();
      return { answers, callsAtAnswer };
    });
    expect(value.answers).toEqual([200, '{"ok":true}', 200, '{"ok":true}']);
    expect(value.callsAtAnswer).toBe(0);
    // The answer came before the mail even started, and the mail ended only after it: it never waited for the server.
    expect(events.indexOf("answer")).toBeLessThan(events.indexOf("mail started"));
    expect(events.indexOf("answer")).toBeLessThan(events.indexOf("mail ended"));
    expect(events.filter((e) => e === "mail started")).toHaveLength(1);
    expect(s.fake.calls).toHaveLength(1);
    expect(lines).toContain("mail: a sign-in mail could not be sent (timeout)");
    for (const line of lines) expect(line).not.toContain(s.a.email);
  });

  it("with no mail settings the deps carry no mailer at all, as before; with them, the Worker's", () => {
    const env = { DB: {}, DRAFTS: {}, PUB: {} };
    const hosts = { tours: "tours.example.test", app: "app.example.test" };
    expect(entry.depsFromEnv(env, hosts).mail).toBeUndefined();
    expect(entry.depsFromEnv({ ...env, ...MAIL_ENV, SMTP_PORT: "25" }, hosts).mail).toBeUndefined();
    const fake = fakeSocketConnect(() => ({}));
    const deps = entry.depsFromEnv({ ...env, ...MAIL_ENV }, hosts, null, undefined, null, { connect: fake.connect });
    expect(deps.mail).toBeDefined();
    // Making it contacts nothing.
    expect(fake.calls).toEqual([]);
  });
});


/**
 * Runs `work` on a fake clock (timers and Date), moved only by `advance`: waits are then counted
 * in the clock's time, never the machine's, so a busy machine cannot break them.
 */
async function onFakeClock<T>(work: (advance: (ms: number) => Promise<void>) => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    return await work(async (ms) => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  } finally {
    vi.useRealTimers();
  }
}

describe("connections that never open, and the time one request may spend on mail", () => {
  const first: WorkerSmtp = { host: "mail.example.test", port: 465, user: "no-reply@example.test", password: PASSWORD, from: "no-reply@example.test", helo: "app.example.test", secure: "on" };
  const second: WorkerSmtp = { ...first, host: "backup.example.test", user: "backup@example.test", password: PASSWORD2 };
  const settle = () => new Promise((r) => setTimeout(r, QUICK.connectMs + 40));
  /** Waits where a server that never greets uses a mail's whole time. */
  const SLOW: SmtpLimits = { connectMs: 60, replyMs: 300, totalMs: 300 };

  it("a socket whose connection never opens is closed when the connect time runs out", async () => {
    const fake = fakeSocketConnect(() => ({}), { neverOpens: true });
    const e = await mail.workerSmtpMailer([first], { connect: fake.connect, limits: QUICK }).send(MESSAGE).then(() => "sent", (x: unknown) => x);
    expect((e as SmtpError).reason).toBe("timeout");
    await settle();
    expect(fake.calls[0].sockets[0].closed).toBe(true);
    expect(fake.open()).toBe(0);
  });

  it("after more than six mails to a first server that never opens, in one run, the second still gets its turn", async () => {
    // The platform allows six connections open at once in one invocation: a socket left open would use one up.
    const fake = fakeSocketConnect(() => ({}), { neverOpens: (call) => call % 2 === 0, maxOpen: 6 });
    const mailer = mail.workerSmtpMailer([first, second], { connect: fake.connect, limits: QUICK });
    for (let i = 0; i < 8; i++) await mailer.send({ ...MESSAGE, subject: `Hello ${i}` });
    const seconds = fake.calls.filter((c) => c.address.hostname === "backup.example.test");
    expect(seconds).toHaveLength(8);
    for (const c of seconds) expect(c.server!.bodies).toHaveLength(1);
    await settle();
    for (const c of fake.calls) expect(c.sockets.every((x) => x.closed)).toBe(true);
    expect(fake.open()).toBe(0);
  });

  it("a socket whose STARTTLS cannot start is closed, and the second server keeps its turn past six such mails", async () => {
    const tls: WorkerSmtp = { ...first, port: 587, secure: "starttls" };
    const one = fakeSocketConnect(() => ({}), { startTlsThrows: true });
    const e = await mail.workerSmtpMailer([tls], { connect: one.connect, limits: QUICK }).send(MESSAGE).then(() => "sent", (x: unknown) => x);
    expect((e as SmtpError).reason).toBe("tls");
    expect(one.calls[0].startTls).toHaveLength(1);
    expect(one.calls[0].sockets[0].closed).toBe(true);
    expect(one.open()).toBe(0);
    // Eight mails, each first to a server whose STARTTLS cannot start, with six connections allowed at once.
    const many = fakeSocketConnect(() => ({}), { startTlsThrows: true, maxOpen: 6 });
    const mailer = mail.workerSmtpMailer([tls, second], { connect: many.connect, limits: QUICK });
    for (let i = 0; i < 8; i++) await mailer.send({ ...MESSAGE, subject: `Hello ${i}` });
    const seconds = many.calls.filter((c) => c.address.hostname === "backup.example.test");
    expect(seconds).toHaveLength(8);
    for (const c of seconds) expect(c.server!.bodies).toHaveLength(1);
    expect(many.open()).toBe(0);
  });

  it("with a request's bound, a socket that never opens is closed at the time left, not after the whole connect time", async () => {
    const fake = fakeSocketConnect(() => ({}), { neverOpens: true });
    const long: SmtpLimits = { connectMs: 2_000, replyMs: 2_000, totalMs: 2_000 };
    await onFakeClock(async (advance) => {
      let ended = false;
      void mail.workerSmtpMailer([first], { connect: fake.connect, limits: long, boundMs: 100 }).send(MESSAGE).catch(() => {}).finally(() => (ended = true));
      await advance(99);
      expect(fake.calls[0].sockets[0].closed).toBe(false);
      // At the time left (100 ms), far before the 2,000 ms connect time: the send has ended and the socket is closed.
      await advance(1);
      expect(ended).toBe(true);
      expect(fake.calls[0].sockets[0].closed).toBe(true);
    });
  });

  it("the bound of one request is one mail's worst case: both servers' whole time", () => {
    expect(mail.requestMailBound(mail.WORKER_SMTP_LIMITS)).toBe(24_000);
    expect(mail.requestMailBound(mail.WORKER_SMTP_LIMITS)).toBeLessThan(30_000);
  });

  it("mails a request defers all end within that one bound, however many there are", async () => {
    const fake = fakeSocketConnect(() => ({ greeting: null }));
    const mailer = mail.workerSmtpMailer([first], { connect: fake.connect, limits: SLOW, boundMs: 500 });
    const results = await onFakeClock(async (advance) => {
      const done: unknown[] = [];
      const all = Promise.all([0, 1, 2].map((i) => mailer.send({ ...MESSAGE, subject: `Hello ${i}` }).then(() => "sent", (x: unknown) => x).finally(() => done.push(i))));
      // One mail alone would take 300 ms of the clock; three of them, all of the bound and no more.
      await advance(499);
      expect(done.length).toBeLessThan(3);
      await advance(1);
      expect(done).toHaveLength(3);
      return all;
    });
    for (const r of results) expect((r as SmtpError).reason).toBe("timeout");
    // The third never reached a server: no time was left for it, so no socket was made for it.
    expect(fake.calls).toHaveLength(2);
  });

  it("the deps of a request hold their mail to that bound; those of a scheduled run do not", async () => {
    const hosts = { tours: "tours.example.test", app: "app.example.test" };
    const env = { DB: {}, DRAFTS: {}, PUB: {}, ...MAIL_ENV };
    const stalled = () => fakeSocketConnect(() => ({ greeting: null }));
    // A request (it has a context): three stalled mails, each up to 300 ms, all end at 2 x 300 ms of the clock.
    const inRequest = stalled();
    const ctx = { waitUntil: () => {} };
    const d = entry.depsFromEnv(env, hosts, null, ctx, null, { connect: inRequest.connect, limits: SLOW });
    await onFakeClock(async (advance) => {
      let done = 0;
      const all = Promise.all([0, 1, 2].map(() => d.mail!.send(MESSAGE).catch(() => {}).finally(() => (done += 1))));
      await advance(2 * SLOW.totalMs - 1);
      expect(done).toBeLessThan(3);
      await advance(1);
      expect(done).toBe(3);
      await all;
    });
    expect(inRequest.calls).toHaveLength(2);
    // A scheduled run (no context): each mail gets its own time.
    const scheduled = stalled();
    const s = entry.depsFromEnv(env, hosts, null, undefined, null, { connect: scheduled.connect, limits: SLOW });
    await Promise.all([0, 1, 2].map(() => s.mail!.send(MESSAGE).catch(() => {})));
    expect(scheduled.calls).toHaveLength(3);
  });
});

describe("the operator's check", () => {
  it("connects, signs in and says goodbye on each server, sending nothing, in fixed lines", async () => {
    const fake = fakeSocketConnect((n) => (n === 0 ? {} : { auth: `535 5.7.8 bad ${PASSWORD2}` }));
    const lines = await mail.mailCheck({ ...MAIL_ENV, ...SECOND }, TWO, { connect: fake.connect, limits: QUICK });
    expect(lines).toEqual(["mail check: the first mail server took the sign-in; nothing was sent.", "mail check: the second mail server did not take the sign-in (auth); nothing was sent."]);
    for (const call of fake.calls) {
      expect(call.server!.bodies).toEqual([]);
      expect(call.server!.commands.some((c) => c.startsWith("MAIL FROM") || c.startsWith("RCPT"))).toBe(false);
    }
    for (const line of lines) for (const value of [PASSWORD, PASSWORD2, "mail.example.test", "backup.example.test"]) expect(line).not.toContain(value);
  });

  it("runs from the scheduled handler for its own cron name only, and with mail off touches nothing", async () => {
    expect(entry.MAIL_CHECK_CRON).toBe("mail-check");
    const untouchable = new Proxy(
      {},
      {
        get: () => {
          throw new Error("the database was used");
        },
      },
    );
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    await entry.default.scheduled({ cron: "mail-check" }, { DB: untouchable, DRAFTS: untouchable, PUB: untouchable, TOURS_HOST: "tours.example.test", APP_HOST: "app.example.test" }, {});
    expect(logged).toEqual(["mail check: mail is off, so there is nothing to check."]);
    const fake = fakeSocketConnect(() => ({}));
    const lines = await entry.scheduledMailCheck({ ...MAIL_ENV, TOURS_HOST: "tours.example.test", APP_HOST: "app.example.test" }, { connect: fake.connect, limits: QUICK });
    expect(lines).toEqual(["mail check: the first mail server took the sign-in; nothing was sent."]);
    expect(fake.calls[0].server!.bodies).toEqual([]);
  });

  it("the second password, like the first, is a secret: no repository file sets it", async () => {
    expect(mail.WORKER_MAIL_VARS).toEqual(["MAIL_MODE", "MAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "SMTP2_HOST", "SMTP2_PORT", "SMTP2_USER", "SMTP2_PASSWORD"]);
    const files = import.meta.glob(["../wrangler.jsonc", "../safety/wrangler.jsonc"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    for (const [name, text] of Object.entries(files)) expect(text, name).not.toMatch(/"SMTP2?_PASSWORD"\s*:/);
  });
});
