// The shared SMTP client (src/smtp-core.ts) over connections that live in memory: what the
// Node target's tests (test/node-smtp.test.ts) do not reach, because the Node transport has
// TLS up before the first byte: TLS from the first byte as the platform makes it, STARTTLS,
// the stage a send reached, the check that sends nothing, and the second server. Runs on both
// test configurations; no socket, no network, every address a placeholder.
import { describe, expect, it } from "vitest";
import { signInMail, type Mail } from "../src/mail.ts";
import { MAIL_QUEUE_MAX, SmtpError, checkOnce, failoverMailer, mayTryNext, sendOnce, type SmtpLimits, type SmtpRoute, type SmtpSettings, type SmtpStage } from "../src/smtp-core.ts";
import { memoryConnection, unstuffed, type Script } from "./fake-smtp.ts";

const PASSWORD = "pw-S3cret/with+chars=";
const USER = "no-reply@example.test";
const SETTINGS: SmtpSettings = { host: "mail.example.test", port: 465, user: USER, password: PASSWORD, from: "no-reply@example.test", helo: "app.example.test" };
const LINK = `https://app.example.test/signin/link#c=dpl_${"0123456789abcdef".repeat(2)}01234567`;
const MAIL = signInMail("ada@example.test", LINK, "Mythicshot");
/** Short waits, so a server that stalls ends a test in well under a second. */
const QUICK: SmtpLimits = { connectMs: 60, replyMs: 60, totalMs: 400 };

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const PLAIN_TOKEN = b64(`\0${USER}\0${PASSWORD}`);

/** "sent", or the failure itself. */
const outcome = (work: Promise<void>): Promise<unknown> =>
  work.then(
    () => "sent",
    (e: unknown) => e,
  );

/** The fixed reason and yes-or-no of a failure, after checking it is an SmtpError that holds nothing else. */
function failure(e: unknown): { reason: string; bodyWritten: boolean } {
  expect(e).toBeInstanceOf(SmtpError);
  const error = e as SmtpError;
  expect(error.message).toBe(`smtp: ${error.reason}`);
  const seen = [error.message, String(error.stack), JSON.stringify(error)].join("\n");
  for (const secret of [PASSWORD, PLAIN_TOKEN, MAIL.to, LINK]) expect(seen).not.toContain(secret);
  return { reason: error.reason, bodyWritten: error.bodyWritten };
}

/** One send over a fresh fake server, with the stages it went through. */
async function send(script: Script = {}, tls: "first" | "starttls" = "first", mail: Mail = MAIL, limits: SmtpLimits = QUICK) {
  const c = memoryConnection(script, tls);
  const stages: SmtpStage[] = [];
  const result = await outcome(sendOnce(SETTINGS, c.open, mail, { limits, stage: (s) => stages.push(s) }));
  return { ...c, result, stages };
}

describe("TLS from the first byte, as the Worker's sockets make it", () => {
  it("a mail goes in the order the protocol asks, and the connection is closed", async () => {
    const { result, server, destroyed, stages } = await send();
    expect(result).toBe("sent");
    expect(server.commands).toEqual(["EHLO app.example.test", `AUTH PLAIN ${PLAIN_TOKEN}`, "MAIL FROM:<no-reply@example.test>", "RCPT TO:<ada@example.test>", "DATA", "QUIT"]);
    expect(server.bodies).toHaveLength(1);
    expect(unstuffed(server.bodies[0])).toContain("\r\nSubject: Your Mythicshot sign-in link\r\n");
    expect(destroyed()).toBeGreaterThan(0);
    expect(stages).toEqual(["check", "connect", "greeting", "hello", "auth", "sender", "recipient", "data", "body", "done"]);
  });

  it("a connection lost before the server said anything counts as TLS; one lost later, as refused", async () => {
    expect(failure((await send({ hangUpAt: "greeting" })).result)).toEqual({ reason: "tls", bodyWritten: false });
    expect(failure((await send({ hangUpAt: "ehlo" })).result)).toEqual({ reason: "refused", bodyWritten: false });
  });

  it("LOGIN is used when PLAIN is not offered, and no sign-in offered keeps the password here", async () => {
    const login = await send({ ehlo: "250-mail.test\r\n250 AUTH=LOGIN" });
    expect(login.result).toBe("sent");
    expect(login.server.commands.slice(1, 4)).toEqual(["AUTH LOGIN", b64(USER), b64(PASSWORD)]);
    const none = await send({ ehlo: "250-mail.test\r\n250 SIZE 1000" });
    expect(failure(none.result).reason).toBe("auth");
    expect(none.server.raw).not.toContain(PLAIN_TOKEN);
    expect(none.server.raw).not.toContain(b64(PASSWORD));
  });
});

describe("STARTTLS, on port 587", () => {
  it("EHLO, STARTTLS, TLS, EHLO again, then the sign-in: nothing secret goes before TLS", async () => {
    const { result, server, startTlsCalls, stages } = await send({}, "starttls");
    expect(result).toBe("sent");
    expect(startTlsCalls()).toBe(1);
    expect(server.commands).toEqual(["EHLO app.example.test", "STARTTLS", "EHLO app.example.test", `AUTH PLAIN ${PLAIN_TOKEN}`, "MAIL FROM:<no-reply@example.test>", "RCPT TO:<ada@example.test>", "DATA", "QUIT"]);
    expect(server.rawBeforeTls).toBe("EHLO app.example.test\r\nSTARTTLS\r\n");
    expect(stages).toEqual(["check", "connect", "greeting", "hello", "starttls", "hello", "auth", "sender", "recipient", "data", "body", "done"]);
  });

  it("a server that does not offer STARTTLS, or refuses it, gets nothing more, and it is a TLS failure", async () => {
    const notOffered = await send({ ehlo: "250-mail.test\r\n250 AUTH PLAIN LOGIN" }, "starttls");
    expect(failure(notOffered.result)).toEqual({ reason: "tls", bodyWritten: false });
    expect(notOffered.server.commands).toEqual(["EHLO app.example.test"]);
    expect(notOffered.startTlsCalls()).toBe(0);
    const refused = await send({ starttls: "454 4.7.0 TLS not available" }, "starttls");
    expect(failure(refused.result).reason).toBe("tls");
    expect(refused.server.commands).toEqual(["EHLO app.example.test", "STARTTLS"]);
    for (const c of [notOffered, refused]) expect(c.server.raw).not.toContain(PLAIN_TOKEN);
  });

  it("anything slipped in after the server's yes and before TLS ends the conversation", async () => {
    const injected = await send({ inject: "250 AUTH PLAIN\r\n" }, "starttls");
    expect(failure(injected.result).reason).toBe("tls");
    expect(injected.startTlsCalls()).toBe(0);
    expect(injected.server.raw).not.toContain(PLAIN_TOKEN);
  });

  it("a connection that breaks while TLS starts is a TLS failure; a sign-in refused over TLS is auth", async () => {
    expect(failure((await send({ hangUpAt: "ehlo2" }, "starttls")).result).reason).toBe("tls");
    expect(failure((await send({ auth: "535 5.7.8 no" }, "starttls")).result).reason).toBe("auth");
  });
});

describe("every step has an end, and every failure its fixed reason", () => {
  it("a server that stalls at any step ends as timeout, with whether the message had left", async () => {
    const steps: { script: Script; tls?: "starttls"; body: boolean }[] = [
      { script: { greeting: null }, body: false },
      { script: { ehlo: null }, body: false },
      { script: { starttls: null }, tls: "starttls", body: false },
      { script: { ehlo2: null }, tls: "starttls", body: false },
      { script: { auth: null }, body: false },
      { script: { mail: null }, body: false },
      { script: { rcpt: null }, body: false },
      { script: { data: null }, body: false },
      { script: { body: null }, body: true },
    ];
    for (const step of steps) {
      const started = Date.now();
      const { result } = await send(step.script, step.tls ?? "first");
      expect(failure(result), JSON.stringify(step.script)).toEqual({ reason: "timeout", bodyWritten: step.body });
      expect(Date.now() - started).toBeLessThan(2_000);
    }
  });

  it("a connection that never comes ends at the connect limit, and one that comes late is closed unused", async () => {
    let late: { destroyed: boolean } | null = null;
    const open = () =>
      new Promise<never>((resolve) =>
        setTimeout(() => {
          late = { destroyed: false };
          const l = late;
          resolve({ link: { onData() {}, onGone() {}, write() {}, destroy: () => void (l.destroyed = true) }, tls: "first" } as never);
        }, 120),
      );
    expect(failure(await outcome(sendOnce(SETTINGS, open, MAIL, { limits: QUICK }))).reason).toBe("timeout");
    await new Promise((r) => setTimeout(r, 200));
    expect(late).toEqual({ destroyed: true });
    // A connector that fails says nothing of its own: it is `connect`.
    const failing = () => Promise.reject(new Error(`no route to ${PASSWORD}`));
    expect(failure(await outcome(sendOnce(SETTINGS, failing, MAIL, { limits: QUICK }))).reason).toBe("connect");
  });

  it("each refusal is its own reason; after the message only bodyWritten says it may have arrived", async () => {
    expect(failure((await send({ greeting: "554 go away" })).result)).toEqual({ reason: "refused", bodyWritten: false });
    expect(failure((await send({ auth: `535 5.7.8 bad ${PASSWORD}` })).result)).toEqual({ reason: "auth", bodyWritten: false });
    expect(failure((await send({ mail: "550 sender refused" })).result)).toEqual({ reason: "refused", bodyWritten: false });
    const rcpt = await send({ rcpt: "550 5.1.1 no such user ada@example.test" });
    expect(failure(rcpt.result)).toEqual({ reason: "refused", bodyWritten: false });
    expect(rcpt.stages.at(-1)).toBe("recipient");
    expect(failure((await send({ data: "554 no" })).result)).toEqual({ reason: "refused", bodyWritten: false });
    expect(failure((await send({ body: "554 5.7.1 rejected" })).result)).toEqual({ reason: "refused", bodyWritten: true });
    expect(failure((await send({ hangUpAt: "body" })).result)).toEqual({ reason: "refused", bodyWritten: true });
    // The goodbye failing changes nothing: the server took the mail.
    expect((await send({ quit: "500 what" })).result).toBe("sent");
  });

  it("a reply too large, too many lines, or not a reply ends the conversation", async () => {
    const big = "250-" + "x".repeat(70_000);
    expect(failure((await send({ ehlo: big })).result).reason).toBe("refused");
    const many = Array.from({ length: 101 }, () => "250-x").join("\r\n") + "\r\n250 AUTH PLAIN";
    expect(failure((await send({ ehlo: many })).result).reason).toBe("refused");
    expect(failure((await send({ greeting: "hello there" })).result).reason).toBe("refused");
    // A reply that mixes codes is not one reply.
    expect(failure((await send({ ehlo: "250-mail.test\r\n251 AUTH PLAIN" })).result).reason).toBe("refused");
  });

  it("a multi-line reply is read whole, wherever its pieces are cut", async () => {
    const { result, server } = await send({ ehlo: "250-mail.test\r\n250-SIZE 1000\r\n250-PIPELINING\r\n250 AUTH LOGIN PLAIN" });
    expect(result).toBe("sent");
    expect(server.commands[1]).toBe(`AUTH PLAIN ${PLAIN_TOKEN}`);
  });
});

describe("the message", () => {
  it("a line that starts with a dot is doubled on the wire and given back whole", async () => {
    const mail = { ...MAIL, text: ".\n..two\n.three\nend.\n" };
    const { result, server } = await send({}, "first", mail);
    expect(result).toBe("sent");
    const wire = server.bodies[0];
    for (const line of wire.split("\r\n")) expect(line === "." || /^\.[^.]/.test(line)).toBe(false);
    expect(unstuffed(wire).endsWith("\r\n\r\n.\r\n..two\r\n.three\r\nend.\r\n")).toBe(true);
  });

  it("an 8-bit text, or a line longer than 998 characters, travels as base64 and comes back exactly", async () => {
    for (const text of ["Grüße, ça va? 日本\n", "x".repeat(1200) + "\n"]) {
      const { result, server } = await send({}, "first", { ...MAIL, text });
      expect(result).toBe("sent");
      const message = unstuffed(server.bodies[0]);
      expect(message).toContain("Content-Transfer-Encoding: base64");
      const body = message.slice(message.indexOf("\r\n\r\n") + 4).replaceAll("\r\n", "");
      expect(new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)))).toBe(text.replace("\n", "\r\n"));
      for (const line of server.bodies[0].split("\r\n")) expect(line.length).toBeLessThanOrEqual(998);
    }
  });

  it("a mail that cannot be framed is refused before any connection", async () => {
    const { result, opened, stages } = await send({}, "first", { ...MAIL, subject: "Hi\r\nBcc: eve@example.test" });
    expect(failure(result)).toEqual({ reason: "refused", bodyWritten: false });
    expect(opened()).toBe(0);
    expect(stages).toEqual(["check"]);
  });
});

describe("the check that sends nothing", () => {
  it("connects, signs in and says goodbye, with and without STARTTLS", async () => {
    for (const tls of ["first", "starttls"] as const) {
      const c = memoryConnection({}, tls);
      await checkOnce(SETTINGS, c.open, { limits: QUICK });
      expect(c.server.commands.filter((l) => !l.startsWith("EHLO") && l !== "STARTTLS")).toEqual([`AUTH PLAIN ${PLAIN_TOKEN}`, "QUIT"]);
      expect(c.server.bodies).toEqual([]);
    }
    const refused = memoryConnection({ auth: "535 no" });
    expect(failure(await outcome(checkOnce(SETTINGS, refused.open, { limits: QUICK })))).toEqual({ reason: "auth", bodyWritten: false });
    expect(refused.server.commands).not.toContain("MAIL FROM:<no-reply@example.test>");
  });
});

describe("a second mail server", () => {
  /** A route over a fresh fake server per try, with what each was asked. */
  function route(script: Script) {
    const tries: ReturnType<typeof memoryConnection>[] = [];
    const r: SmtpRoute = (mail, stage) => {
      const c = memoryConnection(script);
      tries.push(c);
      return sendOnce(SETTINGS, c.open, mail, { limits: QUICK, stage });
    };
    return { r, tries };
  }

  it("is tried, once, when the first did not connect, start TLS, sign in or take the sender", async () => {
    for (const first of [{ hangUpAt: "greeting" }, { greeting: null }, { ehlo: "502 no" }, { auth: "535 no" }, { mail: "451 try later" }] as Script[]) {
      const a = route(first);
      const b = route({});
      await failoverMailer([a.r, b.r]).send(MAIL);
      expect(a.tries).toHaveLength(1);
      expect(b.tries).toHaveLength(1);
      expect(b.tries[0].server.bodies).toHaveLength(1);
    }
  });

  it("is never tried for a recipient the first refused or did not answer for, nor once the message had left", async () => {
    for (const first of [{ rcpt: "550 5.1.1 no such user" }, { rcpt: null }, { data: "554 no" }, { body: "554 rejected" }, { body: null }, { hangUpAt: "body" }] as Script[]) {
      const a = route(first);
      const b = route({});
      const e = await outcome(failoverMailer([a.r, b.r]).send(MAIL));
      expect(e).toBeInstanceOf(SmtpError);
      expect(b.tries, JSON.stringify(first)).toHaveLength(0);
    }
  });

  it("is not tried when the first took the mail, and a mail that cannot be framed goes to neither", async () => {
    const a = route({});
    const b = route({});
    const mailer = failoverMailer([a.r, b.r]);
    await mailer.send(MAIL);
    expect(b.tries).toHaveLength(0);
    expect(failure(await outcome(mailer.send({ ...MAIL, to: "not an address" }))).reason).toBe("refused");
    expect(a.tries[1].opened()).toBe(0);
    expect(b.tries).toHaveLength(0);
  });

  it("both failing gives the second's failure; mails go one at a time and the queue has a cap", async () => {
    const a = route({ auth: "535 no" });
    const b = route({ hangUpAt: "greeting" });
    expect(failure(await outcome(failoverMailer([a.r, b.r]).send(MAIL))).reason).toBe("tls");
    let open = 0;
    let most = 0;
    const slow: SmtpRoute = async () => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, 5));
      open -= 1;
    };
    const mailer = failoverMailer([slow]);
    const sends = Array.from({ length: MAIL_QUEUE_MAX + 2 }, () => outcome(mailer.send(MAIL)));
    const results = await Promise.all(sends);
    expect(most).toBe(1);
    // One is on its way and MAIL_QUEUE_MAX wait; the one more is refused, not sent.
    expect(results.filter((r) => r === "sent")).toHaveLength(MAIL_QUEUE_MAX + 1);
    expect(failure(results.at(-1))).toEqual({ reason: "refused", bodyWritten: false });
  });

  it("mayTryNext allows only certain non-sends before the recipient", () => {
    const allowed: SmtpStage[] = ["connect", "greeting", "hello", "starttls", "auth", "sender"];
    const never: SmtpStage[] = ["check", "recipient", "data", "body", "done"];
    for (const stage of allowed) expect(mayTryNext(new SmtpError("refused"), stage)).toBe(true);
    for (const stage of never) expect(mayTryNext(new SmtpError("refused"), stage), stage).toBe(false);
    expect(mayTryNext(new SmtpError("timeout", true), "sender")).toBe(false);
    expect(mayTryNext(new Error("x"), "connect")).toBe(false);
  });
});
