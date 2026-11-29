// The record of the site's mail (src/mail-record.ts) against the real SMTP client
// (src/smtp-core.ts) talking to the fake server of test/fake-smtp.ts, on both test configurations:
// only a refusal the server actually answered at RCPT TO, or a mail refused before any connection,
// is no failure; a wait that runs out or a connection that drops, at RCPT TO as anywhere, is one.
// No socket and no network.
import { describe, expect, it } from "vitest";
import { failureKind } from "../src/mail-record.ts";
import { SmtpError, sendOnce, type SmtpLimits, type SmtpSettings } from "../src/smtp-core.ts";
import { memoryConnection, type Script } from "./fake-smtp.ts";

const SETTINGS: SmtpSettings = { host: "mail.example.test", port: 465, user: "no-reply@example.test", password: "made-up-password", from: "no-reply@example.test", helo: "app.example.test" };
const MAIL = { to: "someone@example.test", subject: "Hello", text: "Words.\n" };
const QUICK: SmtpLimits = { connectMs: 200, replyMs: 200, totalMs: 1_000 };

async function failureOf(script: Script, mail: typeof MAIL = MAIL): Promise<SmtpError> {
  const c = memoryConnection(script);
  try {
    await sendOnce(SETTINGS, c.open, mail, { limits: QUICK });
  } catch (err) {
    expect(err).toBeInstanceOf(SmtpError);
    return err as SmtpError;
  }
  throw new Error("the send did not fail");
}

describe("which failed sends count against the site's mail", () => {
  it("a recipient the server refused with its reply: not counted", async () => {
    const err = await failureOf({ rcpt: "550 5.1.1 no such mailbox" });
    expect([err.reason, err.bodyWritten, err.failedAt]).toEqual(["refused", false, "recipient"]);
    expect(failureKind(err)).toBe("not_counted");
  });

  it("a temporary refusal at RCPT TO (421, 451, 452) is the server's trouble: it counts", async () => {
    for (const reply of ["421 4.3.2 shutting down", "451 4.3.0 try later", "452 4.2.2 mailbox full"]) {
      const err = await failureOf({ rcpt: reply });
      expect([err.reason, err.failedAt], reply).toEqual(["refused", null]);
      expect(failureKind(err), reply).toBe("failed");
    }
  });

  it("RCPT TO never answered: the wait runs out, and it counts", async () => {
    const err = await failureOf({ rcpt: null });
    expect(err.reason).toBe("timeout");
    expect(err.failedAt).toBeNull();
    expect(failureKind(err)).toBe("failed");
  });

  it("the connection dropped at RCPT TO: it counts", async () => {
    const err = await failureOf({ hangUpAt: "rcpt" });
    expect(err.failedAt).toBeNull();
    expect(failureKind(err)).toBe("failed");
  });

  it("a mail refused before any connection: not counted; a refused sign-in or sender: counted", async () => {
    const bad = await failureOf({}, { ...MAIL, subject: "line\nbreak" });
    expect(bad.failedAt).toBe("check");
    expect(failureKind(bad)).toBe("not_counted");
    for (const script of [{ auth: "535 no" }, { mail: "550 no" }, { data: "554 no" }] as Script[]) {
      const err = await failureOf(script);
      expect(err.failedAt, JSON.stringify(script)).toBeNull();
      expect(failureKind(err), JSON.stringify(script)).toBe("failed");
    }
  });
});
