// Stripe's listener, on both targets: a SIGNED notice of a shape not taken (no data.object) is refused as before, and its
// billing_answer_refused row now says what kind it was, within the audit record's rules: its type, its top-level object
// and its API version, each written as a word ('.' and '-' as '_', the version after "v_"), and which of the top-level
// keys data, related_object and context it has. Never a value from inside data, never anything free-form. Fake Stripe.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { notify, withBilling } from "./fake-stripe.ts";

const rows = async (deps: Awaited<ReturnType<typeof makeDeps>>["deps"]) => (await deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'billing_answer_refused'")).map((r) => JSON.parse(r.detail));

describe("a signed notice with no data.object", () => {
  it("records its type, object, API version and which top-level keys it has; the answer to Stripe is as before", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    withBilling(deps);
    const before = await notify(deps, { id: "evt_1Fakeaaaaaaaaaaaaaaaaaaa", object: "event", type: "customer.subscription.updated", data: {} });
    const r = await notify(deps, { id: "evt_1Fakebbbbbbbbbbbbbbbbbbb", object: "v2.core.event", type: "v1.something.happened", api_version: "2026-11-18.endive", related_object: { id: "x", type: "y" }, context: "acct_x", data: { secret: "not recorded" } });
    expect([r.status, r.text]).toEqual([before.status, before.text]);
    const got = await rows(deps);
    expect(got.at(-1)).toEqual({ call: "notice", field: "data", type: "v1_something_happened", object: "v2_core_event", api_version: "v_2026_11_18_endive", has_data: 1, has_related_object: 1, has_context: 1 });
    expect(got[0]).toEqual({ call: "notice", field: "data", type: "customer_subscription_updated", object: "event", has_data: 1 });
    expect(JSON.stringify(got)).not.toContain("not recorded");
    for (const d of got) expect(JSON.stringify(d).length).toBeLessThan(1000);
  });

  it("hostile values (too long, odd characters, not strings) are left out; the row is still written", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    withBilling(deps);
    await notify(deps, { id: "evt_1Fakecccccccccccccccccccc", object: "ev<script>", type: "a".repeat(81), api_version: { v: 1 }, data: null });
    await notify(deps, { id: "evt_1Fakedddddddddddddddddddd", object: 7, type: "Customer.Updated", api_version: "2026/11/18", data: "x" });
    await notify(deps, { id: "evt_1Fakeeeeeeeeeeeeeeeeeeee", type: "x.".repeat(30), api_version: "9".repeat(41) });
    const got = await rows(deps);
    expect(got).toEqual([
      { call: "notice", field: "data", has_data: 1 },
      { call: "notice", field: "data", has_data: 1 },
      { call: "notice", field: "data" },
    ]);
  });
});

describe("activation rework 1, item 5: values the audit record would refuse", () => {
  it("a value that looks like a secret or holds 32 hex characters is left out, and the row is written", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    withBilling(deps);
    await notify(deps, { id: "evt_1Fakefffffffffffffffffff", object: "dps_0123456789abcdef", type: "a" + "0123456789abcdef".repeat(2) + ".x", data: {} });
    expect(await rows(deps)).toEqual([{ call: "notice", field: "data", has_data: 1 }]);
  });

  it("if the extended row cannot be written, the plain row is", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    withBilling(deps);
    const kinds = await import("../src/billing.ts");
    const written = await kinds.refusedNoticeRows(deps, { call: "notice", field: "data" }, { type: "dps_0123456789abcdef" });
    expect(written).toBe("plain");
    expect(await rows(deps)).toEqual([{ call: "notice", field: "data" }]);
  });
});
