// Plan 14 step 3, rework round 4 item 11, Node only: each base of the flags table against the operator's
// `plan-change clear`. It removes the record (every flag with it) only when Stripe no longer holds the site's schedule;
// otherwise it refuses and the record and its flag stay. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { PLAN_CHANGE_SAID, planChangeCommand } from "../src/node/admin.ts";
import { A, record, updated } from "./plan-change-world.ts";
import { FLAG, base, type Base } from "./plan-change-down-flags-world.ts";

/** What clear does on each base: "cleared", or the refusal while Stripe still holds the schedule. */
const EXPECTED: Record<Base, "cleared" | "held" | "attached"> = {
  scheduled_stuck_foreign: "held",
  scheduled_reshaped: "held",
  done_stuck_foreign_attached: "attached",
  gone_stuck_foreign_attached: "held",
  scheduled_stuck_undo: "held",
  scheduled_stuck_release: "held",
  scheduling_stuck_unsure: "held",
  done_attached: "attached",
  done_attached_stuck: "attached",
  gone_dropped: "cleared",
  failed_stuck_foreign: "cleared",
  done_stuck_late: "cleared",
};

describe("each base × plan-change clear", () => {
  for (const b of Object.keys(EXPECTED) as Base[]) {
    it(`${b}: ${EXPECTED[b]}`, async () => {
      const s = await base(b);
      s.stripe.failing.clear();
      const lines: string[] = [];
      const code = await planChangeCommand({ kind: "plan-change", action: "clear", workspaceId: s.a.workspaceId }, s.deps, (l) => lines.push(l), { now: () => s.deps.now(), makeStripe: () => s.stripe });
      const r = await record(s, s.a.workspaceId);
      if (EXPECTED[b] === "cleared") {
        expect([code, r]).toEqual([0, null]);
      } else {
        expect(code).toBe(1);
        expect(lines).toEqual([EXPECTED[b] === "held" ? PLAN_CHANGE_SAID.scheduleHeld : PLAN_CHANGE_SAID.attachedHeld]);
        expect(r?.[FLAG[b]]).toBe(1);
      }
    });
  }
});

describe("activation rework 2: a reshaped move after the changeover, released in Stripe by the operator, then cleared; and the flags line", () => {
  it("refused while attached, cleared once released; show says reshaped and an attached schedule with no promise of a retry", async () => {
    const s = await base("scheduled_reshaped");
    s.stripe.applyScheduleOn(A.subscription);
    await updated(s);
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    const opts = { now: () => s.deps.now(), makeStripe: () => s.stripe };
    await planChangeCommand({ kind: "plan-change", action: "show", workspaceId: s.a.workspaceId }, s.deps, out, opts);
    expect(lines.at(-1)).toContain("reshaped (edited in Stripe around the move's moment; the site never releases it)");
    expect(lines.at(-1)).toContain("attached (a schedule is still on the subscription after the move)");
    lines.length = 0;
    expect(await planChangeCommand({ kind: "plan-change", action: "clear", workspaceId: s.a.workspaceId }, s.deps, out, opts)).toBe(1);
    expect(lines).toEqual([PLAN_CHANGE_SAID.attachedHeld]);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    expect(await planChangeCommand({ kind: "plan-change", action: "clear", workspaceId: s.a.workspaceId }, s.deps, out, opts)).toBe(0);
    expect(await record(s, s.a.workspaceId)).toBeNull();
  });
});
