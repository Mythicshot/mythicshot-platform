// Test only: what the route tables' tests need of open sign-up (src/signup.ts), whose routes exist
// only with SIGNUP=open, as billing's exist only with the Stripe settings (test/fake-stripe.ts).
import type { Config, Deps } from "../src/ports.ts";
import { BILLING_CONFIG } from "./fake-stripe.ts";
import { IDEAS_CONFIG } from "./ideas-kit.ts";

/** Open sign-up's four routes, which exist only with SIGNUP=open. */
export const SIGNUP_ROUTE_KEYS = ["POST /api/v1/signup/check", "POST /api/v1/signup/complete", "GET /signup", "GET /signup/signup.js"] as const;

/** The config of a site with open sign-up. */
export const SIGNUP_CONFIG: Partial<Config> = { signup: { dailyLimit: 200 } };

/** The config of a site with billing, open sign-up and the ideas board: every route the app can register is in its table. */
export const EVERY_ROUTE_CONFIG = { ...BILLING_CONFIG, ...SIGNUP_CONFIG, ...IDEAS_CONFIG };

/** Opens sign-up on these deps (and gives them an address for links when they have none). */
export function withSignup(deps: Deps): void {
  const own = (deps.config.hosts ?? null) !== null || typeof deps.config.siteHost === "string" ? {} : { siteHost: "tours.example.com" };
  deps.config = { ...deps.config, ...own, ...SIGNUP_CONFIG };
}
