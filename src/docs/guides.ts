// The three guides of the documentation page, as data: plain words, the `curl` command of
// each step and the status it answers.
//
// test/docs-guides.test.ts reads every command back out of the page and sends it to the
// real routes, in order, so a guide cannot say something the site does not do. An example
// is a single `curl` command using only -X, -H, -d and --data-binary @<file>, and the
// words in capitals (YOUR_TOKEN, UPLOAD_ID, ...) that its guide's `placeholders` explain.
// The address in every example is GUIDE_ORIGIN; the page script puts the address of the
// site being viewed in its place.
//
// The table of error codes and the list of limits are not written here: they are read
// from the description (src/docs/openapi.ts), so they cannot drift from it. Only the
// one-line meaning of each code is, and a test holds that list equal to the description's.
import type { OpenApiDoc } from "./openapi.ts";
import { KEEP_MS } from "../kept.ts";

export type GuideExample = { curl: string; expect: number; repeatUntil?: number };
export type GuideStep = { text: string; note?: string; example?: GuideExample };
export type Guide = {
  id: "upload-and-publish" | "update-a-tour" | "errors-and-limits";
  title: string;
  intro: string;
  /** What each word in capitals in this guide's examples stands for. */
  placeholders: readonly (readonly [string, string])[];
  steps: GuideStep[];
  /** Sentences after the steps (and, in the last guide, after its tables). */
  closing?: string[];
};

/** What the HTML carries as the site's address; the page script swaps in `location.origin`. */
export const GUIDE_ORIGIN = "https://YOUR-SITE";

/**
 * Said once under "Get connected" and once in every guide's legend. The examples keep
 * YOUR_TOKEN, which reads plainly; this says how not to leave the real one behind.
 */
export const HISTORY_NOTE = "A token typed into a command stays in your shell's history. Put it in a variable first, with read -rs TOKEN, and write $TOKEN in place of YOUR_TOKEN.";

const AUTH = '-H "Authorization: Bearer YOUR_TOKEN"';
const JSON_BODY = '-H "Content-Type: application/json"';
const PNG_BODY = '-H "Content-Type: image/png"';

const STEP_1 = '{"image":"step-001.png","width":1280,"height":720,"bytes":48213,"click":{"x":50,"y":50},"t_ms":0}';
const STEP_2 = '{"image":"step-002.png","width":1280,"height":720,"bytes":51022,"click":null,"t_ms":1500}';
/** The first guide's manifest: one step, and a cover that names a logo. */
const NEW_MANIFEST = `{"version":3,"generator":"curl","title":"My first tour","steps":[${STEP_1}],"cover":{"title":"My first tour","logo":"logo.png"}}`;
/** The second guide's manifest: the same first step, a second one, and a cover without a logo. */
const REPLACE_MANIFEST = `{"version":3,"generator":"curl","title":"My first tour","steps":[${STEP_1},${STEP_2}],"cover":{"title":"My first tour"}}`;

const TOKEN_WORD = ["YOUR_TOKEN", "your token"] as const;

export const GUIDES: readonly Guide[] = [
  {
    id: "upload-and-publish",
    title: "Upload and publish a tour",
    intro: "A tour is uploaded as a draft in three kinds of request, then published. Nothing is public until the publish finishes.",
    placeholders: [
      TOKEN_WORD,
      ["UPLOAD_ID", "the upload_id from the first answer"],
      ["TOUR_ID", "the tour_id from the answer that finished the upload"],
      ["step-001.png", "a PNG picture of exactly the width, height and bytes the manifest gives"],
      ["logo.png", "a PNG picture"],
    ],
    steps: [
      {
        text: "Start the upload with the tour's manifest. Note the upload_id in the answer.",
        note: "When GET /api/v1/me answers stamp_uploads true, the workspace's pages show the Mythicshot stamp: draw it into each step's picture and add \"stamped\":true to this body, so the page draws no stamp over them. The site stores it only while the workspace is on its trial, and the answer says what it stored. It cannot check the pictures and takes what the request says.",
        example: { curl: `curl ${GUIDE_ORIGIN}/api/v1/uploads ${AUTH} ${JSON_BODY} -d '{"manifest":${NEW_MANIFEST},"target":{"kind":"new"}}'`, expect: 201 },
      },
      {
        text: "Send each step's image, numbered from 1. The image must have the size and length the manifest gives.",
        example: { curl: `curl -X PUT ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID/steps/1 ${AUTH} ${PNG_BODY} --data-binary @step-001.png`, expect: 204 },
      },
      {
        text: "If the manifest names a logo, send it too.",
        example: { curl: `curl -X PUT ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID/logo ${AUTH} ${PNG_BODY} --data-binary @logo.png`, expect: 204 },
      },
      {
        text: "Finish the upload. The answer has the tour_id.",
        example: { curl: `curl -X POST ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID/commit ${AUTH}`, expect: 201 },
      },
      {
        text: "Publish the tour. A small tour answers 200 at once; a large one answers 202 with a publish_id: send the request again with that id until it answers 200.",
        note: 'To share it with chosen people only, send who may view it with this first request, as JSON with the Content-Type header: {"access":"people","viewers":[their email addresses],"pad":"..."}, or {"access":"me","pad":"..."} for your account alone, where pad is any text that makes the body longer than 1,024 bytes. Pad it every time: a server before 0.1.51 does not know access and would publish the tour for everyone, but a body that long it refuses whole with 413 and publishes nothing. Every version from 0.1.0 does so; only a build from before 0.1.0 (version 0.0.0) would not. The tour is then restricted from the start and never public. Only a tour\'s first publish takes it; afterwards change it in the dashboard.',
        example: { curl: `curl -X POST ${GUIDE_ORIGIN}/api/v1/tours/TOUR_ID/publish ${AUTH}`, expect: 200, repeatUntil: 200 },
      },
      { text: "The answer's url is the tour's link, as a path to put after your site's address." },
      {
        text: "To take the tour down again, unpublish it.",
        example: { curl: `curl -X POST ${GUIDE_ORIGIN}/api/v1/tours/TOUR_ID/unpublish ${AUTH}`, expect: 204 },
      },
    ],
  },
  {
    id: "update-a-tour",
    title: "Update a tour over the same link",
    intro: "To change a published tour, replace one of its chapters and publish again. The link and the title stay the same, and visitors see the old version until the publish finishes.",
    placeholders: [
      TOKEN_WORD,
      ["TOUR_ID", "the tour's id"],
      ["CHAPTER_ID", "the chapter_id from the answer that finished the chapter's upload"],
      ["SHA256_OF_STEP_001", "the SHA-256 of step-001.png, as 64 lowercase hex characters, and likewise for SHA256_OF_STEP_002"],
      ["UPLOAD_ID", "the upload_id from this guide's first answer"],
      ["step-002.png", "a PNG picture of exactly the width, height and bytes the manifest gives"],
    ],
    steps: [
      {
        text: "Start an upload that replaces the chapter. With a SHA-256 for each picture, the answer's have lists the steps the site already has, so you do not send them.",
        note: "Replacing a tour's first chapter also replaces the tour's settings and logo with the manifest's; the answer's settings is then true. This example's manifest names no logo, so the tour ends up without one. A replace takes stamped as a new upload does, and without it the chapter's pictures count as having no stamp. The SHA-256 values are of the files as you send them; a replace whose stamped differs from the chapter's reuses none of its pictures.",
        example: {
          curl: `curl ${GUIDE_ORIGIN}/api/v1/uploads ${AUTH} ${JSON_BODY} -d '{"manifest":${REPLACE_MANIFEST},"target":{"kind":"replace","tour_id":"TOUR_ID","chapter_id":"CHAPTER_ID"},"sha256":["SHA256_OF_STEP_001","SHA256_OF_STEP_002"]}'`,
          expect: 201,
        },
      },
      {
        text: "Send the other steps' images.",
        example: { curl: `curl -X PUT ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID/steps/2 ${AUTH} ${PNG_BODY} --data-binary @step-002.png`, expect: 204 },
      },
      {
        text: "Finish the upload. The answer's publish says what publishing would do now: draft, ready or other_changes.",
        example: { curl: `curl -X POST ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID/commit ${AUTH}`, expect: 201 },
      },
      {
        text: "If it says ready, publish the tour as in the first guide.",
        example: { curl: `curl -X POST ${GUIDE_ORIGIN}/api/v1/tours/TOUR_ID/publish ${AUTH}`, expect: 200, repeatUntil: 200 },
      },
      {
        text: "To give up instead, cancel the upload; it removes only what this upload stored.",
        example: { curl: `curl -X DELETE ${GUIDE_ORIGIN}/api/v1/uploads/UPLOAD_ID ${AUTH}`, expect: 204 },
      },
    ],
    closing: [
      "To change the order of a tour's chapters, or remove one, use the dashboard's Chapters box, or read them with GET /api/v1/tours/TOUR_ID/chapters and send the ids to keep, in their new order, with the revision it gave, as PUT to the same address. A removed chapter's pictures are deleted for good, and visitors see the change only once the tour is published again.",
      "On a paid plan, a tour's draft can also be changed without a new upload: GET /api/v1/tours/TOUR_ID/draft gives its settings and steps with the revision, and PATCH /api/v1/tours/TOUR_ID/steps/{step_id}, PATCH /api/v1/tours/TOUR_ID/settings and PUT /api/v1/tours/TOUR_ID/chapters/CHAPTER_ID/steps change one step, the settings, or the order and number of a chapter's steps, each sent with that revision; POST /api/v1/tours/TOUR_ID/steps/{step_id}/duplicate puts a copy of a step right after it, sharing its picture file; a copy counts against the storage allowance like any step. PUT /api/v1/tours/TOUR_ID/steps/{step_id}/image replaces a step's picture and POST /api/v1/tours/TOUR_ID/chapters/CHAPTER_ID/steps adds a step from a picture: the body is the PNG or JPEG itself, checked as an uploaded step picture is, with the revision and the picture's SHA-256 in the query; with hide=1 or a crop the change hides part of the picture, so every step showing the same file takes the new one, the previous version kept for going back is removed at once, and once published the old picture stops answering at once. Visitors see the changes once the tour is published again, and GET /api/v1/tours/TOUR_ID/changes says what that publish would change. A later replace of a chapter puts the uploaded version in place of what was changed there.",
      `Each publish keeps the version it replaces for ${KEEP_MS / 86_400_000} days, shown to nobody (its own pictures stay reachable for ten minutes after it stopped being live, for a page opened before, then by no address): GET /api/v1/tours/TOUR_ID/changes gives it as previous, with its id and until when, and a signed-in session (the web editor, not a token) can put it live again with POST /api/v1/tours/TOUR_ID/go-back, which leaves the draft as it is, or remove it at once with DELETE /api/v1/tours/TOUR_ID/previous. Only the version replaced last is kept. Publish with {"keep_previous":false} to keep nothing, for instance after hiding something in a picture. Unpublishing, deleting the tour or changing who may view it removes the kept version at once. A step the web editor marks as hiding something makes the next publish keep nothing too.`,
    ],
  },
  {
    id: "errors-and-limits",
    title: "Errors and limits",
    intro: "Every refusal is JSON with an error code and, mostly, a detail in plain words. The codes are stable; the detail text may change.",
    placeholders: [TOKEN_WORD, ["TOUR_ID", "the id of one of your tours"]],
    steps: [
      { text: "A missing or wrong token answers 401.", example: { curl: `curl ${GUIDE_ORIGIN}/api/v1/me`, expect: 401 } },
      {
        text: "Another workspace's tour answers 404, the same as one that does not exist.",
        example: { curl: `curl -X PATCH ${GUIDE_ORIGIN}/api/v1/tours/tour_000000000000000000000000 ${AUTH} ${JSON_BODY} -d '{"title":"A new title"}'`, expect: 404 },
      },
      {
        text: "A body that is not what the request expects answers 400 with the reason.",
        example: { curl: `curl -X PATCH ${GUIDE_ORIGIN}/api/v1/tours/TOUR_ID ${AUTH} ${JSON_BODY} -d '{"title":""}'`, expect: 400 },
      },
    ],
    closing: [
      "Requests that work in steps (publish, unpublish, delete) are safe to send again; send the same request until it answers 200 or 204.",
      "With two addresses, a request to any other host name answers 421 with nothing in it.",
    ],
  },
];

/**
 * What each error code means, in one line. The codes and their statuses come from the
 * description; this only adds the words. A test fails when a code the description has is
 * missing here, or one here is not in the description.
 */
export const CODE_MEANINGS: Readonly<Record<string, string>> = {
  unauthorized: "The token is missing, malformed, unknown or revoked. This answer has no detail.",
  not_found: "Nothing with that id in this workspace, no request waiting under that short code, or no request has that address.",
  bad_request: "The body is not what the request expects.",
  bad_title: "The title breaks the rule for a title; the detail says how.",
  bad_manifest: "The manifest breaks a rule; the detail names the field.",
  bad_target: "The upload's target is missing, or its kind is not new, chapter or replace.",
  bad_image: "The picture sent is not the one the manifest describes; the detail says what differs.",
  empty_tour: "A tour with no steps cannot be published.",
  too_large: "The body, the picture or the tour is over a limit.",
  already_sent: "This step's image, or the logo, was already sent.",
  logo_not_used: "The upload goes into an existing tour, which keeps its logo; do not send one.",
  incomplete: "An image, the logo, or a part of a shared item has not been sent yet, or an item's parts do not add up to its declared bytes; nothing changed.",
  chapter_changed: "Another upload replaced the chapter first, the tour's chapters were reordered or removed while a replace was being started, or a step whose picture it reuses was removed; cancel this upload and start again.",
  publish_busy: "A publish of the tour is in progress or just starting, or the tour changed while going back to its previous version; try again.",
  no_previous_version: "The tour keeps no such previous version to go back to: it was removed, it has expired, or a later publish replaced it. Nothing was changed.",
  previous_incomplete: "A picture of the previous version is missing from storage, so it cannot be put back. Nothing was changed.",
  upgrade_pending: "This server's database is not yet upgraded for what was asked (hiding part of a step's picture). Nothing was changed; try again later.",
  tour_changed: "The tour changed since its chapters or its draft were read (an upload, a replace, a change of its chapters or another change of its draft); read them again. Nothing was changed.",
  bad_field: "A change of a tour's draft names a field that cannot be changed, or one that breaks the rule an upload's manifest holds it to; the detail names it. Nothing was changed.",
  last_step: "A chapter keeps at least one step; to remove them all, remove the chapter. Nothing was changed.",
  too_many_steps: "A tour has at most 400 steps, the most a tour can publish, so a step of a tour that has 400 cannot be duplicated. Nothing was changed.",
  too_many_changes: "The workspace made as many changes of tour drafts as it may in an hour. Nothing was changed; the retry-after header says how long to wait.",
  editor_not_in_plan: "Only on a site with billing: editing a tour's draft or a clip in the browser is part of a paid plan, and the workspace has none (it is on its trial, or its subscription ended). Nothing was changed.",
  file_unavailable: "A part of a clip's file could not be read from storage at that moment, so the clip editor cannot read it. Nothing was changed; try again later.",
  last_chapter: "A tour keeps at least one chapter; to remove them all, delete the tour. Nothing was changed.",
  too_many_chapters: "A tour has at most 400 chapters: a change of its chapters lists at most 400 ids, and a new chapter for a tour that has 400 is refused. Nothing was changed.",
  publish_cancelled: "That publish was stopped before it finished; publish again to start over.",
  too_many_uploads: "The workspace has its number of open uploads; finish or cancel one. The retry-after header says how long to wait.",
  too_many_items: "The workspace started, or sent parts or previews of, as many shared items (or replaces of their files) as it may in an hour, or asked for or reported as many step addresses as it may in an hour, or too many sends of one item have not finished. The retry-after header says how long to wait.",
  bad_part: "A part of a shared item does not have the length it must have.",
  bad_media: "Part 0 of a shared item is not a file of the declared type, or its width and height differ from the declared ones.",
  already_online: "The shared item is finished; its parts and preview cannot change any more.",
  superseded: "A part or preview of a shared item, or a step picture sent straight to storage, did not take its place (it took too long); the item or upload is still open, so send it again.",
  direct_unavailable: "This server does not take parts or step pictures straight to storage, or could not confirm one sent there; send it through the server.",
  part_held: "The shared item already holds that part, so it gets no address (send it through the server to replace it); or the upload has that step stored already (sent, or listed in have), and it needs nothing more.",
  busy: "That part or step has an address that still works, or a send of that step through the server is under way; ask again after the retry-after header's seconds, or send it through the server then.",
  address_limit: "That part or step was given three addresses in the last hour, or the item or upload holds as many open addresses as it may; send it through the server, or ask again after the retry-after header's seconds.",
  try_later: "The storage did not answer while an older address was cleared; ask again after the retry-after header's seconds, or send the part or step through the server.",
  no_address: "That part or step has no address of that id; ask for a new address, or send it through the server.",
  checking: "Another report of the same address is being checked; send the report again after the retry-after header's seconds.",
  not_landed: "Nothing arrived at the address, which is now used up; ask for a new address, or send the part or step through the server.",
  bad_checksum: "What arrived at the address is not the bytes declared for it and was removed; send the part or step again.",
  labelled: "The part or step picture was written with a header other than the ones the address gave, and was removed; send it again with only those headers.",
  bad_cursor: "The cursor is not one the list gave; start again without it.",
  bad_until: "A free plan's last day must be a day from tomorrow up to 5 years ahead, written YYYY-MM-DD.",
  bad_ends: "A trial's new last day must be a day from 7 days ahead up to 1 year ahead, written YYYY-MM-DD.",
  has_everything: "The workspace is the admin's or was made before billing was switched on, so it has everything already and takes no free plan.",
  not_on_trial: "The workspace is not on its trial (it pays, has a free plan, has everything, or its subscription ended), so it has no trial end to set.",
  payment_pending: "A payment is being confirmed for this workspace. Try again in a few minutes.",
  removal_in_progress: "The account's delete or the billing sweep's content removal is under way. Finish or undo the removal first.",
  cleanup_pending: "The tour, item or account is deleted (an account partly), or the tour unpublished, or its previous version removed, but some files are still to be removed; send the same request again.",
  publish_failed: "The tour could not be published; what was published before is unchanged.",
  bad_email: "The address to send a sign-in link to, the new address of an email change, or the address to invite, is not an email address. This answer has no detail.",
  bad_code: "The code is not in the form of a sign-in code (this answer has no detail), or the link of an email change no longer works: used, expired, replaced by a later one, another account's, or for an address taken since.",
  mail_off: "The site cannot send mail, so an email address cannot be changed there and nobody can be invited.",
  bad_origin: "The request did not come from a page of the site's own address, which signing in, and every change made with a session, needs.",
  bad_csrf: "A change made with a session did not carry that session's anti-forgery value.",
  terms_changed: "The terms shown are no longer the site's current terms: a newer version was published. Ask for the terms again and agree to the new version.",
  mixed_credentials: "The request carried both a token and a session. Send one.",
  connection_limit: "The workspace already has as many computers connected as its plan allows. Disconnect one on the Connections page, then confirm the same code again before it expires.",
  not_a_connection: "Only a connection made by signing in from the app can end itself; the setup token cannot, and keeps working.",
  link_invalid: "The sign-in link has expired or was already used; ask for a new one.",
  rate_limited: "Too many sign-in requests from this network, too many email-change requests for an account or an address, too many requests to connect the app from this network (or too many of them waiting), too many wrong short codes from an account or a network, too many invites from an admin or invite mails from the site, too many invite look-ups and accepts from this network, or too many requests from a workspace to go back to or remove a tour's previous version. The retry-after header says how long to wait.",
  credentials_not_allowed: "The app's requests while it connects take no token and no session cookie, and looking up or accepting an invite, and a visitor's viewer requests, take no token; send none.",
  has_account: "The address already has an account: it cannot be invited, or the invite can no longer make one. Sign in instead.",
  too_many_invites: "The site holds as many open invites as it may; cancel one that is no longer needed.",
  mail_failed: "The invite is stored, but its mail could not be sent; resend it.",
  invite_invalid: "The invite cannot be used: unknown, already used, cancelled, replaced by a newer one, or expired.",
  view_link_invalid: "The viewer link cannot be used: unknown, already used or expired. Ask for a new one on the page of the tour, image or clip.",
  signed_in: "The browser is signed in to an account; sign out before accepting an invite or making an account from a sign-up link.",
  signup_invalid: "The sign-up link cannot be used: unknown, already used, or expired.",
  signup_paused: "The site has made as many new accounts today as it takes; try again tomorrow.",
  signup_closed: "The site takes no new accounts.",
  network_unknown: "The site cannot tell which network the request comes from, so it does not take it; behind a proxy, its operator sets CLIENT_ADDRESS_HEADER.",
  bad_username: "The username must be 3 to 30 lowercase letters, digits and hyphens, starting with a letter.",
  reserved_username: "The username is one the site holds back, such as a name that reads as staff or as a page of the site; choose another. The site's admin, changing an account's username, can give it anyway with allow_reserved true.",
  username_taken: "Another account has that username; choose another.",
  bad_device_name: "The device name must be 1 to 60 characters of text, without control or formatting characters.",
  bad_name: "A token's name must be 1 to 60 characters of text, without control or formatting characters.",
  bad_workspace_name: "A workspace's name must be 1 to 80 characters of text, with no hidden characters.",
  audit_part_too_large: "The part of the audit record's CSV file asked for holds more than 10,000 entries: its cursor was not made by a plan. Plan the part again.",
  expired_code: "The device code can give no token: it is unknown, expired, refused or already used. Start again.",
  slow_down: "The app asked for its token again before the interval was up; wait 5 seconds more.",
  subscription_ended: "Only on a site with billing: the workspace's subscription has ended or its trial is over, so it can view, download and delete but not upload, publish or change who may view. Nothing was done.",
  bad_allowance: "The storage allowance must be a whole number of bytes from 0 to 9007199254740991, or null for the site's default.",
  cannot_pause: "The monitor is a scheduled job that cannot be turned off: nothing else would report a stopped job.",
  bad_every: "How often a scheduled job runs must be one of that job's own choices, in minutes.",
  bad_at: "A scheduled job's time must be a quarter hour of the UTC day, in minutes from 0 to 1425, and 0 for a job without a time of day.",
  no_trial: "The monitor has no trial run: it changes nothing worth trying first.",
  not_ready: "The site's database does not have the schedule of the jobs yet: the site must be updated first.",
  not_started: "The scheduled jobs are not started yet: an admin starts them on the Admin page once a timer ticks.",
  paused: "The scheduled job is off: turn it on before Run now; a trial run, which changes nothing, may still be asked for.",
  no_tick: "No timer is ticking: the last two ticks must both be within 40 minutes and at least 4 minutes apart. Add the timer that runs the tick first, then start the scheduled jobs.",
  own_account: "An admin cannot disable, enable or delete their own account; another admin must.",
  last_admin: "The account is the site's last active admin; the site would be left without one.",
  deleting: "A delete of the account has started, so it cannot be enabled; send the delete again to finish it.",
  content_removed: "Only on a site with billing: the workspace's content was removed and its account kept, so no computer can be connected until it subscribes again.",
  removing_content: "The billing sweep is removing the account's content; the account is kept and is active again when that is done, unless it is disabled meanwhile.",
  not_disabled: "Only a disabled account can be deleted; disable it first.",
  not_deleting: "No delete of the account is recorded, so there is nothing to undo.",
  removal_started: "The delete has begun removing the account's files or rows, so it cannot be undone; send the delete again to finish it.",
  username_mismatch: "The username typed to confirm a delete is not the account's username (or, for an account without one, its email address) exactly.",
  shared_workspace: "Another account belongs to the account's workspace, so deleting it would delete their work too.",
  site_owner: "The account owns the workspace the site was set up with, which cannot be deleted.",
  bad_access: "Who may view a tour, image or clip must be public, people or me; when it is stated with a create or a first publish, viewers must come with it.",
  bad_viewer: "An entry of a list of viewers (a tour's or a shared item's) is not an email address; the detail gives its position, never the address. Nothing was changed.",
  too_many_viewers: "A list of viewers holds at most 200 different addresses. Nothing was changed.",
  cannot_restrict: "The site cannot send mail, so nobody could get a link to view a restricted tour, image or clip: a public one cannot be made people or me there. One that is restricted already stays so, and can still move between people and me.",
  too_large_to_restrict: "The shared item, or the new file of a restricted item's replace, is larger than a restricted item may be on this site (70,000,000 bytes with the default part size). The item stays as it was.",
  too_many_replaces: "The item already has three replaces of its file open; finish or delete one of them, then start the next. Nothing was made.",
  changed: "The item's file was replaced since the version named in if_last_replace was read. Nothing was changed; read the item again.",
  replace_unavailable: "This server cannot replace an item's file until its database is upgraded; nothing was made. Try again later.",
  already_published: "The tour has been published before (also if it was unpublished since), so who may view it is changed in the dashboard only; publish without access and viewers. Nothing was changed.",
  access_already_set: "Who may view the tour was set in the dashboard: a first publish may then state only the setting it has, without a list, and that setting must still be the tour's while the publish starts. Publish without access and viewers, or change it in the dashboard. Nothing was changed.",
  access_switching: "The live pictures of the tour are moving because who may view it is being changed; send that change again until it answers 200, then do this.",
  switch_cancelled: "The tour was unpublished or deleted while its pictures moved; send the change again to apply it to the tour as it is now.",
  access_busy: "The tour or item changed while the change of who may view it was decided; send it again.",
  access_failed: "Moving the tour's pictures could not go on just now; send the same request again to continue it.",
  republish_needed: "The tour's published version cannot be moved to the other store as it is; publish the tour again, then send the change of who may view it again.",
  internal: "The server failed; nothing about the failure is given.",
  misconfigured: "On Cloudflare, the two addresses in the settings cannot be used together.",
};

/**
 * Codes any request can answer. The description states them once, in its introduction,
 * not on each request; a test checks the introduction says each with this status.
 */
export const ANY_REQUEST_CODES: Readonly<Record<string, number>> = { internal: 500, misconfigured: 500, mixed_credentials: 400, bad_csrf: 403 };

type Loose = Record<string, any>;

/** Every error code the description has, with the statuses it comes with, by status and then by name (plain order, the same on every runtime). */
export function errorCodes(doc: OpenApiDoc): { code: string; statuses: number[] }[] {
  const seen = new Map<string, Set<number>>();
  const add = (code: string, status: number) => seen.set(code, (seen.get(code) ?? new Set()).add(status));
  const follow = (node: Loose): Loose => {
    let at = node;
    while (typeof at?.$ref === "string") {
      let next: Loose = doc;
      for (const part of at.$ref.slice(2).split("/")) next = next[part];
      at = next;
    }
    return at;
  };
  for (const item of Object.values(doc.paths)) {
    for (const op of Object.values(item)) {
      for (const [status, response] of Object.entries(op.responses)) {
        if (Number(status) < 400) continue;
        const schema = follow(follow(response as Loose).content?.["application/json"]?.schema ?? {});
        const error = follow(schema.properties?.error ?? {});
        const codes: string[] = Array.isArray(error.enum) ? error.enum : typeof error.const === "string" ? [error.const] : [];
        for (const code of codes) add(code, Number(status));
      }
    }
  }
  for (const [code, status] of Object.entries(ANY_REQUEST_CODES)) add(code, status);
  return [...seen].map(([code, statuses]) => ({ code, statuses: [...statuses].sort((a, b) => a - b) })).sort((a, b) => a.statuses[0] - b.statuses[0] || (a.code < b.code ? -1 : 1));
}

/** The limits as the description states them: the list under "## Limits" in its introduction, one sentence each. */
export function limitLines(doc: OpenApiDoc): string[] {
  const lines = doc.info.description.split("\n");
  const start = lines.indexOf("## Limits");
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (line.startsWith("- ")) out.push(line.slice(2));
  }
  return out;
}
