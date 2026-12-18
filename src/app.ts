import { Hono } from "hono";
import { accessRoutes } from "./access.ts";
import { accountRemovalRoutes } from "./account-removal.ts";
import { backLinkRoutes } from "./back-link.ts";
import { adminRoutes } from "./admin-api.ts";
import { adminEditRoutes } from "./admin-edit.ts";
import { auditViewRoutes } from "./audit-view.ts";
import { billingRoutes } from "./billing.ts";
import { brandRoutes } from "./brand-routes.ts";
import { chapterRoutes } from "./chapters.ts";
import { connectRoutes } from "./connect.ts";
import { creditRoutes } from "./credit.ts";
import { workspaceBrandRoutes } from "./workspace-brand.ts";
import { dashRoutes } from "./dash/routes.ts";
import { clipRoutes } from "./dash/clip-routes.ts";
import { imageEditorRoutes } from "./dash/image-editor-routes.ts";
import { docsRoutes } from "./docs/page.ts";
import { draftRoutes } from "./draft.ts";
import { pictureRoutes } from "./draft-picture.ts";
import { draftViewRoutes } from "./draft-view.ts";
import { keptRoutes } from "./go-back.ts";
import { mediaFileRoutes } from "./media-file.ts";
import { emailChangeRoutes } from "./email-change.ts";
import { exportRoutes } from "./export.ts";
import { hostGate } from "./host-gate.ts";
import { requestHost, roleOf } from "./hosts.ts";
import { ideasRoutes } from "./ideas.ts";
import { inviteRoutes } from "./invites.ts";
import { jobsRoutes } from "./jobs-api.ts";
import { mediaRoutes } from "./media.ts";
import { mediaDirectRoutes } from "./media-direct.ts";
import { stepsDirectRoutes } from "./steps-direct.ts";
import { mediaAccessRoutes } from "./media-access.ts";
import { sharePageRoutes } from "./media-page.ts";
import type { Deps } from "./ports.ts";
import { pageRoutes } from "./page.ts";
import { pageRoutesForAccounts } from "./pages.ts";
import { planChangeRoutes } from "./plan-change.ts";
import { publishRoutes } from "./publish.ts";
import { restrictedAnswer, restrictedRoutes } from "./restricted.ts";
import { setupRoutes } from "./setup.ts";
import { signinRoutes } from "./signin.ts";
import { signupRoutes } from "./signup.ts";
import { termsRoutes } from "./terms.ts";
import { tokenRoutes } from "./tokens.ts";
import { tourRoutes } from "./tours.ts";
import { uploadRoutes } from "./uploads.ts";
import { usageRoutes } from "./usage.ts";
import { mediaViewerRoutes, viewerRoutes } from "./viewers.ts";

/** The route table and error handling. Routes reach data only through `deps`. */
export function createApp(deps: Deps): Hono {
  const app = new Hono();
  // First, so that in two-address mode nothing runs before the host is known.
  app.use("*", hostGate(deps.config));

  // Answers on any host. To a configured address it also reports the role the app sees
  // it in, which is how an install checks that each address reaches it under its own name.
  app.get("/healthz", async (c) => {
    await deps.db.first("SELECT 1 AS ok");
    const hosts = deps.config.hosts ?? null;
    const address = hosts === null ? null : roleOf(hosts, requestHost(c.req.raw));
    return c.json(address === null ? { ok: true } : { ok: true, address });
  });

  setupRoutes(app, deps);
  docsRoutes(app, deps);
  uploadRoutes(app, deps);
  mediaRoutes(app, deps);
  // A clip's own file for its signed-in owner, which the clip editor reads (src/media-file.ts).
  mediaFileRoutes(app, deps);
  mediaDirectRoutes(app, deps);
  stepsDirectRoutes(app, deps);
  mediaAccessRoutes(app, deps);
  tourRoutes(app, deps);
  chapterRoutes(app, deps);
  // Editing a tour's draft in place: the web editor's requests (src/draft.ts).
  draftRoutes(app, deps);
  // Picture edits in the web editor: replace a step's picture, add a step from a picture (src/draft-picture.ts).
  pictureRoutes(app, deps);
  // What the editor shows of a draft without changing it: the Publish dialog's list of changes and the preview (src/draft-view.ts).
  draftViewRoutes(app, deps);
  // Going back to the previous published version, and removing it (src/go-back.ts, src/kept.ts).
  keptRoutes(app, deps);
  accessRoutes(app, deps);
  usageRoutes(app, deps);
  signinRoutes(app, deps);
  emailChangeRoutes(app, deps);
  exportRoutes(app, deps);
  creditRoutes(app, deps);
  // The workspace's brand (src/workspace-brand.ts): the Settings page's requests, and the logo and stylesheet viewers load.
  workspaceBrandRoutes(app, deps);
  connectRoutes(app, deps);
  tokenRoutes(app, deps);
  adminRoutes(app, deps);
  adminEditRoutes(app, deps);
  auditViewRoutes(app, deps);
  // The Admin page's scheduled jobs (Plan 7c, src/jobs-api.ts).
  jobsRoutes(app, deps);
  inviteRoutes(app, deps);
  // Open sign-up's two requests (src/signup.ts): only with SIGNUP=open.
  signupRoutes(app, deps);
  // The ideas board (src/ideas.ts): only with IDEAS_BOARD=on.
  ideasRoutes(app, deps);
  viewerRoutes(app, deps);
  mediaViewerRoutes(app, deps);
  accountRemovalRoutes(app, deps);
  termsRoutes(app, deps);
  // Only with the three Stripe settings: without them no billing route exists.
  billingRoutes(app, deps);
  // Changing plan (Plan 14, src/plan-change.ts): with the Stripe settings only, as billing's own routes.
  planChangeRoutes(app, deps);
  pageRoutesForAccounts(app, deps);
  dashRoutes(app, deps);
  // The clip editor's page, files and worker (src/dash/clip-routes.ts).
  clipRoutes(app, deps);
  // The image editor's page and its static files (src/dash/image-editor-routes.ts).
  imageEditorRoutes(app, deps);
  publishRoutes(app, deps);
  // A restricted tour's pictures and the pages around it; its page is GET /t/<slug>, which
  // asks restrictedAnswer only when its public lookup found nothing.
  restrictedRoutes(app, deps);
  pageRoutes(app, deps, restrictedAnswer);
  sharePageRoutes(app, deps);
  // The way back to the dashboard from a shared page (src/back-link.ts).
  backLinkRoutes(app, deps);
  // The tab icon and the fonts, with their licences: fixed files, on the addresses whose pages use them.
  brandRoutes(app);

  app.notFound((c) => c.json({ error: "not_found" }, 404));

  // Never echo the error: it could carry a request header or a stored value.
  // It carries the protective headers every file route sets, so an object a store refuses to
  // read (such as one carrying a planted content-encoding label, src/node/r2-files.ts) is answered
  // as strictly as its picture would have been: no sniffing, nothing run or framed, never kept.
  app.onError((_err, c) => {
    const res = c.json({ error: "internal" }, 500);
    res.headers.set("x-content-type-options", "nosniff");
    res.headers.set("content-security-policy", "default-src 'none'; sandbox; frame-ancestors 'none'");
    res.headers.set("cache-control", "no-store");
    return res;
  });

  return app;
}
