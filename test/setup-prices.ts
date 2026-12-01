// Before each test, the prices billing keeps in memory (src/billing-prices.ts) are forgotten, so a
// test never sees another's Stripe answers: on the Node server and the Worker the cache lives as
// long as the process or the isolate, and every test of a file runs in the same one.
import { beforeEach } from "vitest";
import { clearPriceCache } from "../src/billing-prices.ts";

beforeEach(() => clearPriceCache());
