// The per-request call budget. Cloudflare's free plan lets one Worker request make at
// most 50 subrequests, and every call to D1 or R2 counts as one
// (https://developers.cloudflare.com/workers/platform/limits/). The local runtime does
// not enforce that, so the app counts its own calls: every route is written to stay at
// or under SUBREQUEST_BUDGET in its worst case, leaving headroom under the real limit,
// and the shared test suite checks every request it sends against it.
//
// How each kind of call is counted, and why:
// - Db.all, Db.first, Db.run: one each. Each is one D1 query, one subrequest.
// - Db.batch: one, however many statements it holds. D1 sends a batch as one call, and its
//   limits page says a batch counts as a single query against the per-invocation limit
//   (https://developers.cloudflare.com/d1/platform/limits/).
// - FileStore.get, FileStore.put: one each. Each is one R2 operation.
// - FileStore.delete: one per 1,000 keys, the most one R2 delete call takes. The app never
//   passes more than 1,000 keys at once, so in practice one.
// - Deletion receipts (src/deletion-receipts.ts) are not counted: they are not a route's calls.
//   On the Worker an invocation's receipts are written once, at its end: up to 600 keys in at most
//   five receipts of 120, more in at most three of 10,000, with at most one look at the copy
//   program's install marker an hour; so six calls at most, within the ten between SUBREQUEST_BUDGET
//   and the real limit.
// - Mailer.send: one. A mail handed to a mail API is one subrequest on Cloudflare, and it
//   is counted the same on the Node target, where it is one connection to a mail server.
// - Stripe.call: one. Each is one fetch, one subrequest on Cloudflare, and counted the same on
//   the Node target.
// Reading an object's body after get is the same subrequest, not another.
// Deferring work (Deps.defer) is not a call; what the work does through these ports is
// counted like anything else, also when it happens after the answer was given.
import { ReceiptedObjects, ReceiptedStore } from "./deletion-receipts.ts";
import { DIRECT_INSPECT_CALLS } from "./direct.ts";
import type { Mailer } from "./mail.ts";
import type { Stripe } from "./stripe.ts";
import { deferOf, mailOf, type Db, type Deps, type DirectObjects, type DirectStore, type FileStore, type StaticFiles } from "./ports.ts";

/** The real limit on Cloudflare's free plan: subrequests per request. */
export const FREE_PLAN_SUBREQUESTS = 50;
/** What every route stays at or under, leaving headroom under FREE_PLAN_SUBREQUESTS. */
export const SUBREQUEST_BUDGET = 40;
/** Keys one R2 delete call takes. */
const DELETE_KEYS_PER_CALL = 1000;

export type Meter = {
  deps: Deps;
  calls: () => number;
  /** How many pieces of work deferred through these deps are still running. */
  open: () => number;
  /** Resolves when no work deferred through these deps is running any more. Never rejects. */
  idle: () => Promise<void>;
};

/**
 * Wraps the ports of `deps` so every call through them is counted as described above.
 * Each method looks the target up at call time, so a test that swaps a method on the
 * underlying deps is still seen.
 *
 * Work deferred through the metered deps goes to the target as before, and the meter
 * knows while it runs: its calls are counted like any other, `open` and `idle` tell when
 * it has ended, and `onIdle` is called each time the last piece of it ends, before the
 * target sees that piece end (so on Cloudflare still inside what the runtime waits for).
 */
export function metered(deps: Deps, onIdle?: () => void): Meter {
  let n = 0;
  let open = 0;
  let waiting: (() => void)[] = [];
  const ended = () => {
    open -= 1;
    if (open > 0) return;
    const woken = waiting;
    waiting = [];
    for (const wake of woken) wake();
    onIdle?.();
  };
  const db: Db = {
    all: (sql, params) => (n++, deps.db.all(sql, params)),
    first: (sql, params) => (n++, deps.db.first(sql, params)),
    run: (sql, params) => (n++, deps.db.run(sql, params)),
    batch: (stmts) => (n++, deps.db.batch(stmts)),
  };
  const store = (pick: () => FileStore): FileStore => ({
    put: (key, body, meta) => (n++, pick().put(key, body, meta)),
    get: (key) => (n++, pick().get(key)),
    delete: (keys) => {
      const s = pick();
      // A store that records receipts: its delete is counted; the receipt is not a route's call (above).
      if (s instanceof ReceiptedStore && s.delete === s.own) return s.deleteWith(keys, store(() => s.inner));
      n += Math.max(1, Math.ceil(keys.length / DELETE_KEYS_PER_CALL));
      return s.delete(keys);
    },
  });
  const removeOf = (o: DirectObjects) => (key: Parameters<DirectObjects["remove"]>[0]) =>
    o instanceof ReceiptedObjects && o.remove === o.own ? o.removeWith(key, { inspect: (k, w) => o.inner.inspect(k, w), remove: (k) => (n++, o.inner.remove(k)) }) : (n++, o.remove(key));
  const mail: Mailer = { send: (m) => (n++, mailOf(deps).send(m)) };
  const stripe: Stripe = { call: (method, path, form, key) => (n++, deps.stripe!.call(method, path, form, key)) };
  return {
    deps: {
      db,
      drafts: store(() => deps.drafts),
      pub: store(() => deps.pub),
      get config() {
        return deps.config;
      },
      now: () => deps.now(),
      // Looked up at call time too. A site without a mailer has none here either, so
      // mailOf says "off" on metered deps exactly as on the deps they wrap.
      get mail() {
        return deps.mail === undefined ? undefined : mail;
      },
      // The same for Stripe: a site without billing has no client here either.
      get stripe() {
        return deps.stripe === undefined ? undefined : stripe;
      },
      // Writing straight to the store: a look is DIRECT_INSPECT_CALLS storage calls at most, a removal one; signing
      // an address calls nothing. A site that cannot sign has none here either.
      get direct() {
        const d = deps.direct;
        if (d === undefined) return undefined;
        const counted: DirectStore = {
          presignPut: (args) => d.presignPut(args),
          inspect: (key, want) => ((n += DIRECT_INSPECT_CALLS), d.inspect(key, want)),
          remove: removeOf(d),
        };
        return counted;
      },
      // The remover alone: the same counts.
      get directObjects() {
        const o = deps.directObjects;
        if (o === undefined) return undefined;
        const counted: DirectObjects = {
          inspect: (key, want) => ((n += DIRECT_INSPECT_CALLS), o.inspect(key, want)),
          remove: removeOf(o),
        };
        return counted;
      },
      // The app's own static files (the clip editor's worker): one call a read, as an ASSETS binding's
      // fetch may count as a subrequest on Cloudflare; the Node server reads its build and calls nothing.
      get statics() {
        const s = deps.statics;
        if (s === undefined) return undefined;
        const counted: StaticFiles = { get: (path) => (n++, s.get(path)) };
        return counted;
      },
      defer: (work) => {
        open += 1;
        // The target gets the work with its own outcome, a failure included; the meter
        // only notes that it ended.
        deferOf(deps)(Promise.resolve(work).finally(ended));
      },
    },
    calls: () => n,
    open: () => open,
    idle: () => (open === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiting.push(resolve))),
  };
}

/**
 * Runs one request on metered deps and logs a fixed line when it went over the budget.
 * Nothing from the request is logged but its method, so no token or id can leak.
 *
 * The count is looked at when the handler has returned, and again whenever the work the
 * request deferred has all ended, so calls made after the answer are held to the same
 * budget. A request that went over is reported once, at the first look that finds it
 * over, and never again.
 */
export async function withBudget(deps: Deps, method: string, handle: (deps: Deps) => Promise<Response>): Promise<Response> {
  let answered = false;
  let reported = false;
  const look = () => {
    if (!answered || reported || m.calls() <= SUBREQUEST_BUDGET) return;
    reported = true;
    console.error(`budget: a ${method} request made ${m.calls()} storage and database calls, over the budget of ${SUBREQUEST_BUDGET}`);
  };
  const m = metered(deps, look);
  try {
    return await handle(m.deps);
  } finally {
    answered = true;
    look();
  }
}
