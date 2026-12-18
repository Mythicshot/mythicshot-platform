// Test only: what the route tables' tests need of the ideas board (src/ideas.ts), whose routes exist only with
// IDEAS_BOARD=on, as open sign-up's exist only with SIGNUP=open (test/signup-kit.ts).
import type { Config, Deps } from "../src/ports.ts";

/** The ideas board's routes, which exist only with IDEAS_BOARD=on. */
export const IDEAS_ROUTE_KEYS = [
  "GET /api/v1/ideas",
  "GET /api/v1/ideas/roadmap",
  "GET /api/v1/ideas/mine",
  "GET /api/v1/ideas/:id{idea_[0-9a-f]{24}}",
  "POST /api/v1/ideas",
  "PUT /api/v1/ideas/:id{idea_[0-9a-f]{24}}/vote",
  "DELETE /api/v1/ideas/:id{idea_[0-9a-f]{24}}/vote",
  "GET /api/v1/admin/ideas",
  "POST /api/v1/admin/ideas/:id/approve",
  "POST /api/v1/admin/ideas/:id/decline",
  "POST /api/v1/admin/ideas/:id/hide",
  "POST /api/v1/admin/ideas/:id/unhide",
  "POST /api/v1/admin/ideas/:id/merge",
  "PUT /api/v1/admin/ideas/:id",
  "PUT /api/v1/admin/ideas/:id/roadmap",
] as const;

/** The config of a site that runs the board. */
export const IDEAS_CONFIG: Partial<Config> = { ideasBoard: true };

/** Switches the board on for these deps. */
export function withIdeas(deps: Deps): void {
  deps.config = { ...deps.config, ...IDEAS_CONFIG };
}
