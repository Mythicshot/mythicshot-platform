// The bases and writers of the flags table (Plan 14 step 3, rework rounds 3 and 4): a move-down record in a state with
// one flag, with Stripe as it would be, and every writer that may touch it. Fake Stripe only.
import { expect } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { type Json } from "./bundle.ts";
import { YEARLY_PRICE } from "./fake-stripe.ts";
import { A, DAY, confirm, previewFor, record, site, updated, type Site } from "./plan-change-world.ts";
import { MIN, essentials, losePhases, scheduled, undo } from "./plan-change-down-world.ts";

export type Base = "scheduled_reshaped" | "done_stuck_foreign_attached" | "gone_stuck_foreign_attached" | "scheduled_stuck_foreign" | "scheduled_stuck_undo" | "scheduled_stuck_release" | "scheduling_stuck_unsure" | "done_attached" | "done_attached_stuck" | "gone_dropped" | "failed_stuck_foreign" | "done_stuck_late";
export type Writer = "notice" | "sweep" | "changeover" | "preview" | "preview_refused" | "undo" | "clear_8_days" | "clear_31_days" | "deletion" | "release_lands";
export const FLAG: Record<Base, "stuck" | "attached" | "dropped"> = { scheduled_reshaped: "stuck", done_stuck_foreign_attached: "stuck", gone_stuck_foreign_attached: "stuck", scheduled_stuck_foreign: "stuck", scheduled_stuck_undo: "stuck", scheduled_stuck_release: "stuck", scheduling_stuck_unsure: "stuck", done_attached: "attached", done_attached_stuck: "stuck", gone_dropped: "dropped", failed_stuck_foreign: "stuck", done_stuck_late: "stuck" };

export async function patch(s: Site, more: Json) {
  const r = (await record(s, s.a.workspaceId))!;
  await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, ...more }), s.a.workspaceId]);
}

/** A record of the base's state and flag, with Stripe as it would be. */
export async function base(b: Base): Promise<Site> {
  const s = await site();
  await essentials(s);
  if (b === "scheduled_reshaped") {
    // A move a day away whose schedule is edited in Stripe, found just past its moment: reshaped and stuck from foreign.
    const end = Math.floor(s.deps.now() / 1000) + 86_400;
    s.stripe.subscriptions.get(A.subscription)!.items.data[0].current_period_end = end;
    await scheduled(s, s.sa, end);
    const sch = s.stripe.schedules.get(s.stripe.subscriptions.get(A.subscription)!.schedule)!;
    (sch.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: "price_FAKE", quantity: 1 }] });
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.reshaped, r.stuck]).toEqual([1, 1]);
  } else if (b === "done_stuck_foreign_attached" || b === "gone_stuck_foreign_attached") {
    // Edited in Stripe (a third phase added, its Personal phase kept), held from foreign; then the day, or a cancel.
    await scheduled(s);
    const sch = s.stripe.schedules.get(s.stripe.subscriptions.get(A.subscription)!.schedule)!;
    (sch.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: "price_FAKE", quantity: 1 }] });
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    if (b === "done_stuck_foreign_attached") s.stripe.applyScheduleOn(A.subscription);
    else s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuckFrom, r.attached]).toEqual(["foreign", 1]);
  } else if (b === "scheduled_stuck_foreign") {
    // A schedule edited in Stripe, still active and attached: held for a person by the sweep.
    await scheduled(s);
    const sch = s.stripe.schedules.get(s.stripe.subscriptions.get(A.subscription)!.schedule)!;
    (sch.phases as Json[])[1]!.items = [{ price: "price_FAKE", quantity: 1 }];
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuckFrom).toBe("foreign");
  } else if (b === "scheduled_stuck_undo" || b === "scheduled_stuck_release") {
    await scheduled(s);
    await patch(s, { stuck: 1, stuckFrom: b === "scheduled_stuck_undo" ? "undo" : "release" });
  } else if (b === "scheduling_stuck_unsure") {
    // The phases set, their answer lost; no answer for a day after: stuck from the claim, stale by now.
    const p = await previewFor(s, "personal");
    losePhases(s);
    await confirm(s, p.json.token);
    await patch(s, { stuck: 1, stuckFrom: "unsure" });
    s.tick(6 * MIN);
  } else if (b === "done_attached" || b === "done_stuck_late" || b === "done_attached_stuck") {
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    // The day's release keeps failing: the schedule stays attached.
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.attached).toBe(1);
    if (b === "done_attached_stuck") await patch(s, { stuck: 1, stuckFrom: "release" });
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
    await confirm(s, p.json.token);
    s.stripe.down = false;
    s.tick(60 * MIN);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoraaaaaaa";
    s.stripe.schedules.set("sub_sched_1Operatoraaaaaaa", { id: "sub_sched_1Operatoraaaaaaa", object: "subscription_schedule", created: Math.floor(s.deps.now() / 1000), status: "active", subscription: A.subscription, phases: [{ start_date: 1, end_date: 2, items: [{ price: YEARLY_PRICE, quantity: 1 }] }] });
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  }
  return s;
}

export async function write(s: Site, w: Writer) {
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
  else if (w === "deletion") {
    // Stripe answering the delete's own release.
    s.stripe.failing.clear();
    await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true);
  }
  else if (w === "release_lands") {
    s.stripe.failing.clear();
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
  } else {
    s.tick((w === "clear_8_days" ? 8 : 31) * DAY);
    await billingSweep(s.deps, { removal: false });
  }
}

/** The writers meant to end a flag on a base (everything else must leave it). */
/** A second flag a base carries that must survive the same way (sandbox fixes 5 iv): reshaped ends only with a revert. */
export const ALSO: Partial<Record<Base, "reshaped">> = { scheduled_reshaped: "reshaped" };

export const ENDS: Partial<Record<Base, Writer[]>> = {
  // A dropped move is said until the customer's next preview, or for 30 days.
  gone_dropped: ["preview", "clear_31_days"],
  // A stuck mark of a claim with no answer ends with a definite answer (not done): the settling, by notice or sweep.
  scheduling_stuck_unsure: ["notice", "sweep", "clear_8_days", "clear_31_days", "release_lands"],
  // Our schedule still attached after the day ends when its release lands (the sweep's retry, or a delete's release).
  done_attached: ["deletion", "release_lands"],
};
export const WRITERS: Writer[] = ["notice", "sweep", "changeover", "preview", "preview_refused", "undo", "clear_8_days", "clear_31_days", "deletion", "release_lands"];

