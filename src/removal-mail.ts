// The three warning mails before a workspace's content is removed (0.1.62), in the approved words
// of the mockup (Files/Mythicshot billing/billing-mockups.html, section 6), with section 7's
// sentence about the download added to each, in the 30-day mail in place of the line about
// recordings on the computer. The ended subscription's 30-day mail is the wording the owner gave
// for it. Plain text in the style of the sign-in mail (src/mail.ts): one paragraph a line, a blank
// line between, no tracking and no picture. Each link is the site's own app address from the
// settings (linkOrigin), never a request's: the Subscribe page, and the Account page for the
// download. Dates are UTC, written as fullDate writes them ("21 February 2027").
//
// Six mails, five distinct texts: the 30-day and the 7-day mail of a trial and of an ended
// subscription (the ended 7-day mail without "and the links to them stop working", approved by the
// owner on 2026-11-24), and the 1-day mail, the same for both.
//
// Since the owner's decision of 2026-12-01 (migration 0047) the removal removes the content and keeps
// the account: each of the three mails says so (ACCOUNT_KEPT), and none says the account is closed.
// After the content's removal, the dormant account's four mails (dormantMail) say when the account is
// removed, that subscribing keeps it and signing in alone does not, and that nothing else is stored.
import { DAY, SUBSCRIBE_PATH, essentialsPriceWords, personalOfferWords, type Offer } from "./billing-rules.ts";
import type { Mail } from "./mail.ts";
import { TRIAL_USED_MAIL_WORDS } from "./signup-words.ts";
import { fullDate, removalDayOf, type DormantStage, type WarningStage } from "./removal-rules.ts";

// UNAPPROVED wording (every sentence from here to the end of dormantMail is new or changed on 2026-12-01 and waits for the owner's yes)

/** The sentence each of the three warnings before the content's removal carries: what is kept, and for how long. */
export const ACCOUNT_KEPT = "We keep your account (your email address, username, workspace name and settings, your agreement to the terms, and your billing history) for 2 years after the removal, in case you come back.";

/** The dormant account's four mails: their subjects by stage, and their sentences. */
export const DORMANT_WORDS = {
  subject: { 365: "Your Mythicshot account is removed in 12 months", 183: "Your Mythicshot account is removed in 6 months", 30: "Your Mythicshot account is removed in 30 days", 7: "7 days left to keep your Mythicshot account" } as Record<DormantStage, string>,
  removed: (contentAt: string) => `Your tours, images and clips were removed on ${contentAt}. We kept your account in case you come back: your email address, username, workspace name and settings, your agreement to the terms, and your billing history.`,
  until: (removalAt: string) => `On ${removalAt} your account is removed too, unless you sign in and subscribe before then. Signing in alone does not keep it.`,
  keepPlain: (subscribe: string) => `To keep your account, subscribe: ${subscribe}`,
  leave: "If you'd rather leave, there's nothing you need to do. This can't be undone.",
} as const;

/**
 * What a warning mail needs: which clock, which warning, the removal day it names, and for an ended
 * subscription when it ended. `trialUsed`: a trial whose workspace was made with its trial already over
 * (an address that had a trial before, open sign-up, src/signup.ts): its mails never say the trial
 * "ends", and its links were never up, so no mail says they stop working.
 */
export type WarningOf = {
  kind: "trial" | "ended";
  stage: WarningStage;
  removalAt: number;
  endedAt: number | null;
  trialUsed?: boolean;
  freePlanEndedAt?: number | null;
  /**
   * A trial's end as the workspace stores it (trialEndOf), and when the mail goes (rework round 6, M3). When the
   * removal day is not the day after it (an admin's trial end that started the warnings over), the mails name it
   * and the removal day apart; otherwise, or without them, every mail is as before.
   */
  trialEnd?: number | null;
  at?: number;
};

/** The "Download all my data" card of the Account page (0.1.60, src/dash/account.ts), where everything can be downloaded. */
export const ACCOUNT_PATH = "/account#h-data";

/** True for an origin as linkOrigin gives it: a scheme and a host, nothing after. */
function isOrigin(origin: unknown): origin is string {
  return typeof origin === "string" && /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(origin);
}

/**
 * The warning mail to `to`. `origin` is what linkOrigin gives for the site; anything else throws
 * Error("bad origin"), and the sweep sends nothing then. For a trial the 30-day mail names the
 * day before the removal day as the trial's end ("If you haven't subscribed by then"): the
 * trial's own end when the mail went on time, and never a day the content is gone by.
 * `offer`: the plans on sale with the prices Stripe gives (src/billing-prices.ts), never a
 * constant. The line that names the price names the monthly one, both Essentials prices where the
 * yearly one is sold too (the owner's approved words), or every plan with its prices and its
 * allowance where the Personal plan is sold (personalOfferWords). With none (the prices not known
 * when the mail goes) the line names no amount.
 */
export function warningMail(to: string, w: WarningOf, origin: string, offer: Offer | null = null): Mail {
  if (!isOrigin(origin)) throw new Error("bad origin");
  const subscribe = `${origin}${SUBSCRIBE_PATH}`;
  // UNAPPROVED wording (the line with the Personal plan, parallel to the approved one that names both prices, and the line with no amount)
  const keep =
    offer === null
      ? `To keep them, subscribe: ${subscribe}`
      : offer.personal !== undefined
        ? `To keep them, subscribe to ${personalOfferWords(offer)}: ${subscribe}`
        : `To keep them, subscribe for ${essentialsPriceWords(offer)}: ${subscribe}`;
  const download = `You can download everything in your account first: ${origin}${ACCOUNT_PATH}`;
  const removed = fullDate(w.removalAt);
  // The removal day is not the day after the trial's end (rework round 6, M3): the trial's own end and the removal
  // day are named apart, and the links, which came down at the trial's end, are not said to stop on the removal day.
  const apart = w.kind === "trial" && w.trialUsed !== true && typeof w.trialEnd === "number" && removalDayOf(w.trialEnd) !== w.removalAt;
  let subject: string;
  let lines: string[];
  if (w.stage === 30 && w.kind === "trial" && w.trialUsed === true) {
    subject = TRIAL_USED_MAIL_WORDS.subject;
    lines = [TRIAL_USED_MAIL_WORDS.first(removed), ACCOUNT_KEPT, keep, download];
  } else if (w.stage === 30 && apart) {
    const end = fullDate(w.trialEnd as number);
    subject = "Your Mythicshot content is removed in 30 days";
    lines = [
      // UNAPPROVED wording (the two first lines of a trial whose removal day is not the day after its end: rework round 6, M3)
      (w.at ?? 0) <= (w.trialEnd as number) ? `Your trial ends on ${end}. On ${removed} your tours, images and clips are removed.` : `Your trial ended on ${end}. On ${removed} your tours, images and clips are removed.`,
      ACCOUNT_KEPT,
      keep,
      download,
    ];
  } else if (w.stage === 30 && w.kind === "trial") {
    subject = "Your Mythicshot trial ends in 30 days";
    lines = [
      `Your trial ends on ${fullDate(w.removalAt - DAY)}. If you haven't subscribed by then, your tours, images and clips are removed.`,
      ACCOUNT_KEPT,
      keep,
      download,
    ];
  } else if (w.stage === 30) {
    if (w.endedAt === null) throw new Error("bad time");
    subject = "Your Mythicshot content is removed in 30 days";
    lines = [
      // Approved wording (Alex, 9 Dec 2026): the free plan's line, a plan the admin gave that ended (migration 0050)
      typeof w.freePlanEndedAt === "number"
        ? // The last free day, the day of the moment just before the stored end, as the Billing card says it (Alex's approved wording).
          `Your free plan ended on ${fullDate(w.freePlanEndedAt - 1)}. On ${removed} your tours, images and clips are removed.`
        : `Your subscription ended on ${fullDate(w.endedAt)}. On ${removed} your tours, images and clips are removed.`,
      ACCOUNT_KEPT,
      keep,
      download,
    ];
  } else if (w.stage === 7) {
    subject = "7 days left to keep your Mythicshot content";
    lines = [
      // An ended subscription's links came down 60 days earlier, so its mail drops that clause (owner, 2026-11-24).
      // Apart (M3): the links stop at the trial's end, not on the removal day, so that clause is left out.
      w.kind === "trial" && w.trialUsed !== true && !apart ? `On ${removed} your tours, images and clips are removed and the links to them stop working.` : `On ${removed} your tours, images and clips are removed.`,
      ACCOUNT_KEPT,
      keep,
      "If you'd rather leave, there's nothing you need to do.",
      download,
    ];
  } else {
    subject = "Tomorrow your Mythicshot content is removed";
    lines = [`This is the last reminder. Tomorrow, ${removed}, your tours, images and clips are removed. This can't be undone.`, ACCOUNT_KEPT, `To keep them, subscribe today: ${subscribe}`, download];
  }
  return { to, subject, text: lines.join("\n\n") + "\n" };
}

/** What a dormant account's mail needs: which warning, the day the account is removed, and when the content was removed. */
export type DormantOf = { stage: DormantStage; removalAt: number; contentRemovedAt: number };

/**
 * A warning before a dormant account is removed (migration 0047), to `to`, from `origin` (as
 * warningMail checks it). The keep line names the prices on sale as warningMail's does (`offer`), with
 * "your account" for "them"; with none known, no amount. No download line: nothing is left to download.
 */
export function dormantMail(to: string, w: DormantOf, origin: string, offer: Offer | null = null): Mail {
  if (!isOrigin(origin)) throw new Error("bad origin");
  const subscribe = `${origin}${SUBSCRIBE_PATH}`;
  const keep =
    offer === null
      ? DORMANT_WORDS.keepPlain(subscribe)
      : offer.personal !== undefined
        ? `To keep your account, subscribe to ${personalOfferWords(offer)}: ${subscribe}`
        : `To keep your account, subscribe for ${essentialsPriceWords(offer)}: ${subscribe}`;
  const lines = [DORMANT_WORDS.removed(fullDate(w.contentRemovedAt)), DORMANT_WORDS.until(fullDate(w.removalAt)), keep, DORMANT_WORDS.leave];
  return { to, subject: DORMANT_WORDS.subject[w.stage], text: lines.join("\n\n") + "\n" };
}
