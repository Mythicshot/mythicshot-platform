// Rework round 6, M6 (the owner's decision): a storage allowance set by hand makes the workspace usable with
// that allowance whatever its subscription's state, as it does for a workspace with no subscription; clearing it
// gives back what the subscription's state gives. Nothing is asked of Stripe. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingColumnsSql, standingOf, trialEndToo, type BillingRow } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { anyClockOf } from "../src/removal-rules.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { at3, publishedTour, site, type Site } from "./removal-world.ts";

const SLOW = { timeout: 600_000 };
const billingRowOf = (deps: Deps, ws: string) =>
  trialEndToo((withEnd) => deps.db.first<BillingRow & { content_removed_at: number | null }>(`SELECT ${billingColumnsSql(deps.config, withEnd)}, workspace.content_removed_at AS content_removed_at FROM workspace WHERE workspace.id = ?`, [ws]));
const STATES = ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"] as const;

async function admin(s: Site, method: string, path: string, body?: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: body === undefined ? h : { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

describe("M6: an allowance set by hand makes the workspace usable whatever its subscription's state", () => {
  for (const status of STATES) {
    it(`${status}: with the allowance it uploads and publishes, is exempt and on no clock; cleared, it is as its subscription gives`, SLOW, async () => {
      const s = await site();
      // The trial long over, a subscription of this state on record (at Stripe too, never asked to change).
      s.at(at3(5, 1));
      const ended = Date.UTC(2027, 1, 1);
      await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = ?, subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [status, ended, status === "canceled" ? ended : null, s.a.workspaceId]);
      s.stripe.subscription("sub_A", "cus_A", status, { periodEnd: Math.floor(ended / 1000), ...(status === "canceled" ? { endedAt: Math.floor(ended / 1000) } : {}) });
      expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status).toBe(200);
      const row = (await billingRowOf(s.deps, s.a.workspaceId))!;
      expect(standingOf(row, s.now()).kind).toBe("exempt");
      expect(anyClockOf(row, false, s.now(), false)).toBeNull();
      // Usable: a tour uploaded and published.
      await publishedTour(s, s.a);
      // Stripe was not asked to change anything.
      expect(s.stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
      // Cleared: what the subscription's state gives (read-only once the trial is over).
      expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
      const after = standingOf((await billingRowOf(s.deps, s.a.workspaceId))!, s.now()).kind;
      expect(["ended", "trial_over"]).toContain(after);
    });
  }
});
