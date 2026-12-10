// Rework round 6, M3 (Alex's decision, option 1): a trial's warning mails and its Billing card state true dates
// when the removal day is not the day after the trial's end (an admin's trial end that started the warnings over);
// otherwise every mail stays as it was, byte for byte. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { DAY } from "../src/billing-rules.ts";
import { warningMail } from "../src/removal-mail.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { ORIGIN, REMOVAL_DAY, at3, mailsTo, site, sweep, type Site } from "./removal-world.ts";

const SLOW = { timeout: 600_000 };
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function setTrialEnd(s: Site, ends: number) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  const r = await send(s.deps, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/trial-end`, { headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ ends: isoDay(ends) }) });
  expect(r.status, r.text).toBe(200);
}
const firstLines = (s: Site) => mailsTo(s, s.a.email).map((m) => [m.subject, m.text.split("\n")[0]]);

describe("M3: a trial's warnings after an admin's trial end say the true dates", () => {
  it("trial end set 10 days ahead on 1 February: the 30-day mail names the real end and the removal day, the 7-day one drops the links, the 1-day one as before; the Billing card names the same removal day", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    s.at(at3(1, 1) + 9 * 3_600_000);
    await setTrialEnd(s, s.now() + 10 * DAY);
    s.at(at3(1, 2));
    await sweep(s);
    expect(firstLines(s)).toEqual([["Your Mythicshot content is removed in 30 days", "Your trial ends on 11 February 2027. On 4 March 2027 your tours, images and clips are removed."]]);
    // The Billing card's removal day is the one the mail named.
    const state = (await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers })).json;
    expect(state.removed_at).toBe(Date.UTC(2027, 2, 4));
    for (let t = at3(1, 3); t <= at3(2, 4); t += DAY) {
      s.at(t);
      await sweep(s);
    }
    expect(firstLines(s)).toEqual([
      ["Your Mythicshot content is removed in 30 days", "Your trial ends on 11 February 2027. On 4 March 2027 your tours, images and clips are removed."],
      ["7 days left to keep your Mythicshot content", "On 4 March 2027 your tours, images and clips are removed."],
      ["Tomorrow your Mythicshot content is removed", "This is the last reminder. Tomorrow, 4 March 2027, your tours, images and clips are removed. This can't be undone."],
    ]);
  });

  it("the trial's end already past when the 30-day mail goes: it says the trial ended", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    s.at(at3(1, 1) + 9 * 3_600_000);
    await setTrialEnd(s, s.now() + 7 * DAY);
    // No sweep until two days after the trial's end.
    s.at(at3(1, 10));
    await sweep(s);
    expect(firstLines(s)).toEqual([["Your Mythicshot content is removed in 30 days", "Your trial ended on 8 February 2027. On 12 March 2027 your tours, images and clips are removed."]]);
  });

  it("the removal day the day after the trial's end: every mail exactly as before", () => {
    const end = REMOVAL_DAY - 1;
    for (const stage of [30, 7, 1] as const) {
      const before = warningMail("a@example.com", { kind: "trial", stage, removalAt: REMOVAL_DAY, endedAt: null }, ORIGIN);
      for (const at of [end - 40 * DAY, end - 5 * DAY, end + DAY]) expect(warningMail("a@example.com", { kind: "trial", stage, removalAt: REMOVAL_DAY, endedAt: null, trialEnd: end, at }, ORIGIN)).toEqual(before);
    }
  });
});
