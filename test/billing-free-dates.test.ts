// A free plan's dates as the customer reads them (Alex's approved wording): one convention, the LAST FREE DAY, on the
// Billing card while it runs, on the card once it ended, and in the warning mail; the removal day as before. The
// stored moment (the audit record, the CSV, the API's free_plan_ended_at) is unchanged. Fake Stripe and mailer only.
import { describe, expect, it } from "vitest";
import { DAY } from "../src/billing-rules.ts";
import { billingScript } from "../src/dash/billing.ts";
import { warningMail } from "../src/removal-mail.ts";
import { send, type Json } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { FakeDocument, type FakeElement } from "./pages-dom.ts";
import { ORIGIN, site, type Site } from "./removal-world.ts";

const BILLING_JS = billingScript({ monthly: "$7 a month" });

/** Runs the billing script's Account page card against a fake page with this state: the card's text. */
async function cardText(state: Json): Promise<string> {
  const doc = new FakeDocument("<html><body></body></html>");
  let card: FakeElement | null = null;
  const make = (t: string) => {
    const e = doc.createElement(t);
    Object.defineProperty(e, "id", { get: () => e.getAttribute("id") ?? "", set: (v: string) => e.setAttribute("id", v) });
    return e;
  };
  const container = { insertBefore: (c: FakeElement) => void (card = c) };
  const details = { parentNode: { parentNode: container, nextSibling: null } };
  const shim = { createElement: make, createTextNode: (t: string) => doc.createTextNode(t), getElementById: (id: string) => (id === "h-details" ? details : null), querySelector: () => null, body: { getAttribute: () => "account" } };
  const dash = { api: async () => ({ status: 200, data: state }), formatBytes: (n: number) => `${Math.round(n / 1024 / 1024)} MB`, failure: () => "" };
  new Function("document", "location", "Dash", BILLING_JS)(shim, { pathname: "/account" }, dash);
  await new Promise((r) => setTimeout(r, 0));
  return card === null ? "" : (card as FakeElement).textContent;
}

const stateOf = async (s: Site) => (await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers })).json as Json;

describe("a free plan's last free day, the same everywhere the customer reads it", () => {
  it("given until 30 May 2027 (after the trial): the running card, the ended card a minute after midnight, and the mail all say 30 May; the stored end stays 31 May 00:00", { timeout: 600_000 }, async () => {
    const s = await site();
    s.at(Date.UTC(2027, 4, 1, 12));
    const h = (await sessionOf(s.deps, s.admin.userId)).headers;
    expect((await send(s.deps, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/plan`, { headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ plan: "essentials", until: "2027-05-30" }) })).status).toBe(200);
    const end = Date.UTC(2027, 4, 31);
    // The last minute of the last free day: running, "Free until 30 May 2027".
    s.at(end - 60_000);
    const running = await stateOf(s);
    expect(running.state).toBe("granted");
    expect(await cardText(running)).toContain("30 May 2027");
    expect(await cardText(running)).not.toContain("31 May 2027");
    // A minute after midnight: ended, the same last free day; the stored moment is unchanged.
    s.at(end + 60_000);
    const ended = await stateOf(s);
    expect([ended.state, ended.free_plan_ended_at]).toEqual(["ended", end]);
    const text = await cardText(ended);
    expect(text).toContain("Free plan ended30 May 2027");
    expect(text).not.toContain("31 May 2027");
    // The mail names the same day; its removal day is as before (90 days from the stored end, the day after).
    const mail = warningMail("a@example.com", { kind: "ended", stage: 30, removalAt: Date.UTC(2027, 7, 29), endedAt: end, freePlanEndedAt: end }, ORIGIN);
    expect(mail.text.split("\n")[0]).toBe("Your free plan ended on 30 May 2027. On 29 August 2027 your tours, images and clips are removed.");
    // Taken back at 04:00 on 1 June: its last free day is that day, on the card and in the mail.
    const back = Date.UTC(2027, 5, 1, 4);
    expect(warningMail("a@example.com", { kind: "ended", stage: 30, removalAt: back + 91 * DAY, endedAt: back, freePlanEndedAt: back }, ORIGIN).text).toContain("Your free plan ended on 1 June 2027.");
    expect(await cardText({ ...ended, free_plan_ended_at: back })).toContain("Free plan ended1 June 2027");
  });
});
