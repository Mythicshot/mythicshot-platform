// Plan 14 step 3, rework round 3 item 0, on both targets: a flag that needs a person or a retry (stuck, attached) or that
// the card says (dropped) survives every later write of the record and the weekly clearing, unless that writer is the
// one meant to end it. Table-driven: for each record (a state with one flag) and each writer, the expected end. Fake
// Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { type Json } from "./bundle.ts";
import { YEARLY_PRICE } from "./fake-stripe.ts";
import { A, DAY, previewFor, record, site, updated, type Site } from "./plan-change-world.ts";
import { MIN, essentials, scheduled, undo } from "./plan-change-down-world.ts";

type Base = "scheduled_stuck_undo" | "done_attached" | "gone_dropped" | "failed_stuck_foreign" | "done_stuck_late";
type Writer = "notice" | "sweep" | "changeover" | "preview" | "preview_refused" | "undo" | "clear_8_days" | "clear_31_days";
const FLAG: Record<Base, "stuck" | "attached" | "dropped"> = { scheduled_stuck_undo: "stuck", done_attached: "attached", gone_dropped: "dropped", failed_stuck_foreign: "stuck", done_stuck_late: "stuck" };

async function patch(s: Site, more: Json) {
  const r = (await record(s, s.a.workspaceId))!;
  await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, ...more }), s.a.workspaceId]);
}

/** A record of the base's state and flag, with Stripe as it would be. */
async function base(b: Base): Promise<Site> {
  const s = await site();
  await essentials(s);
  if (b === "scheduled_stuck_undo") {
    await scheduled(s);
    await patch(s, { stuck: 1, stuckFrom: "undo" });
  } else if (b === "done_attached" || b === "done_stuck_late") {
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    // The day's release keeps failing: the schedule stays attached.
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.attached).toBe(1);
    if (b === "done_stuck_late") {
      s.stripe.failing.clear();
      await patch(s, { stuck: 1, stuckFrom: "late", attached: undefined });
      s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    }
  } else if (b === "gone_dropped") {
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.dropped).toBe(1);
  } else {
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await (await import("./plan-change-world.ts")).confirm(s, p.json.token);
    s.stripe.down = false;
    s.tick(60 * MIN);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoraaaaaaa";
    s.stripe.schedules.set("sub_sched_1Operatoraaaaaaa", { id: "sub_sched_1Operatoraaaaaaa", object: "subscription_schedule", created: Math.floor(s.deps.now() / 1000), status: "active", subscription: A.subscription, phases: [{ start_date: 1, end_date: 2, items: [{ price: YEARLY_PRICE, quantity: 1 }] }] });
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  }
  return s;
}

async function write(s: Site, w: Writer) {
  if (w === "notice") await updated(s);
  else if (w === "sweep") {
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
  } else if (w === "changeover") {
    const sch = s.stripe.schedules.get(s.stripe.subscriptions.get(A.subscription)!.schedule);
    if (sch !== undefined && (sch.phases as Json[]).length > 1) s.stripe.applyScheduleOn(A.subscription);
    await updated(s);
  } else if (w === "preview") await previewFor(s, "personal");
  else if (w === "preview_refused") {
    const sub = s.stripe.subscriptions.get(A.subscription)!;
    if (!sub.schedule) {
      sub.schedule = "sub_sched_1Foreignzzzzzzzz";
      s.stripe.schedules.set("sub_sched_1Foreignzzzzzzzz", { id: "sub_sched_1Foreignzzzzzzzz", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    }
    await previewFor(s, "personal");
  } else if (w === "undo") await undo(s);
  else {
    s.tick((w === "clear_8_days" ? 8 : 31) * DAY);
    await billingSweep(s.deps, { removal: false });
  }
}

/** The writers meant to end a flag on a base (everything else must leave it). */
const ENDS: Partial<Record<Base, Writer[]>> = {
  // A dropped move is said until the customer's next preview, or for 30 days.
  gone_dropped: ["preview", "clear_31_days"],
};
const WRITERS: Writer[] = ["notice", "sweep", "changeover", "preview", "preview_refused", "undo", "clear_8_days", "clear_31_days"];

describe("a flag that needs a person or a retry, or that the card says, survives every later write unless that writer ends it", () => {
  for (const b of Object.keys(FLAG) as Base[]) {
    for (const w of WRITERS) {
      const ends = ENDS[b]?.includes(w) === true;
      it(`${b} × ${w}: ${FLAG[b]} ${ends ? "ended" : "kept"}`, async () => {
        const s = await base(b);
        await write(s, w);
        const r = await record(s, s.a.workspaceId);
        if (ends) expect(r === null || r[FLAG[b]] === undefined, JSON.stringify(r)).toBe(true);
        else expect(r?.[FLAG[b]], JSON.stringify(r)).toBe(1);
      });
    }
  }
});
