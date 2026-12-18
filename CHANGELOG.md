# Changelog

Every merged fix or update gets the next version number (0.1.1, 0.1.2, and so on) and one entry here, newest first.

## 0.1.127 (2026-12-18)

- The groundwork for an Ideas board, where signed-in people can suggest and vote on ideas and an admin decides what becomes public. It is switched off unless an install sets `IDEAS_BOARD=on`, and it has no pages yet.
- Every install's session answer names where its "Suggest an idea" link leads (`IDEAS_URL`; the word `off` means no link).
- "ideas" is now a reserved username.
- When an account is removed, its votes on the board are deleted and its ideas stay without an author.

## 0.1.126 (2026-12-18)

- An Appearance choice in the account menu: System, Light or Dark. It is remembered in this browser and applies to every signed-in page from the first moment the page shows.
- On a dark page, the payment form on the Subscribe page now uses the page's dark background. The payment card inside it, which belongs to the seller, keeps its own colours.
- An open payment form is replaced only when you use the Appearance choice on that page and its colours no longer match, never because the system setting changed or another tab chose.

## 0.1.125 (2026-12-14)

- Subscribe page: the payment box says "Loading the payment form…" from the moment a plan is chosen until Stripe's form is in place, so it never looks empty.
- Asking for a checkout makes fewer calls to Stripe when the earlier one has expired or was already paid, and one database read fewer every time. Changing from one plan to another still closes the first checkout before the next is made.
- A payment form that fails to start now shows the page's error sentence instead of waiting.

## 0.1.124 (2026-12-14)

- Image editor on the web: a new Erase tool (X) in a "Touch up" group. Drag a box over something and it is filled from its surroundings; nothing of what was erased is kept in the saved picture, also where an Obfuscate box, another drawing or a crop overlaps it. A saved picture that was touched up carries an invisible note saying so.
- The fill runs in the background, so the editor stays responsive; Save and Download wait for it, and are refused when a fill failed.
- Select: pressing on the selected item moves it, also when another item lies on top of it.

## 0.1.123 (2026-12-11)

- Changing plan, after a trial in Stripe's sandbox: the move down to Mythicshot Personal is now set up the way Stripe accepts it, and the Personal year is charged on the day of the move from a monthly plan as well as a yearly one.
- Before a move down counts as scheduled, the site asks Stripe what it will charge on the day; if that is not exactly the Personal price shown, the move is cancelled and the subscriber is told the amount changed.
- A move down is not offered in the last 3 hours of the paid time, and one whose amount could not be confirmed is cancelled before its day instead of running unchecked.
- The hourly monitor finishes move-downs that Stripe left unanswered, after its own checks and mails.
- Deleting an account releases any schedule on the subscription before cancelling it.

## 0.1.122 (2026-12-11)

- Changing plan: the Billing card shows a scheduled move, "Keep my current plan" and its explanations whatever prices the site has loaded, so they no longer vanish right after a restart.
- A scheduled move that is still open a day after its date, or whose schedule was changed by hand in Stripe, is held for a person: the card says the move is being checked, the operator is told, and the site never releases a schedule it did not make.
- Operators: `plan-change clear` needs `--paid-handled` for an overcharge over the cap too, and checks Stripe for any schedule still attached.
- A signed notice from Stripe that the site refuses for its shape now records what kind of notice it was in the audit record.

## 0.1.121 (2026-12-11)

- Changing plan, second part: an Essentials subscriber can schedule a move to Mythicshot Personal for the end of the time already paid, and undo it with "Keep my current plan" until then. Nothing is charged or sent back when it is scheduled. Like the move up, it is offered only on a site that sells both plans.
- If a scheduled move falls through, the Billing card says so; if it cannot be undone from the site, the card says that and the operator is told.
- The move up to Essentials: an overcharge above the small automatic credit is kept for a person and mailed to the operator; a change paid from account credit is counted as paid; deleting an account voids a change's open invoice and releases a scheduled move first.
- Operators: `plan-change show` and `plan-change clear` handle a scheduled move, refuse to clear while Stripe still holds an invoice that can be paid or a schedule, and need `--paid-handled` after a payment was taken. The restricted Stripe key needs "Subscription schedules: write" before the move down is switched on.

## 0.1.120 (2026-12-11)

- Changing plan, first part: a Mythicshot Personal subscriber can move up to Mythicshot Essentials, yearly or monthly, from the Billing card, with the exact figures from Stripe shown before anything is charged. It is offered only on a site that sells both Personal and Essentials
- The plan changes when Stripe confirms the payment. A card that fails or a bank approval left unfinished leaves the subscriber on Personal, and what the attempt left at Stripe is cleaned up
- If Stripe charges a rounding cent more than the figure confirmed, the difference goes back as credit on the customer's account
- The operator is told by the monitor's mail when a plan change needs a person, and has two commands for it: `plan-change show` and `plan-change clear`
- Stripe setup for this: the restricted key needs Invoices: write, Subscriptions: write, PaymentIntents: read, PaymentMethods: read, Customers: read and Customer balance transactions: write, and the listener needs `customer.subscription.pending_update_expired` and `customer.subscription.pending_update_applied`
- Deleting an account reserves one more call for each subscription it reads at Stripe, and `files-copy` has its own line for a start that could not be recorded

## 0.1.119 (2026-12-10)

- Deleting an account always finishes its clean-up at Stripe before anything is deleted: a cancel that was already recorded no longer skips voiding open invoices and closing open checkouts
- The audit record gets an entry (`action_started`) before the site cancels a subscription, closes a checkout, voids invoices or copies files, so a step that was started and never answered leaves a trace; if that entry cannot be written, Stripe is asked to change nothing
- A delete reserves every database and Stripe call it makes, so a request stays inside its limit on Cloudflare
- Only a duplicate of an entry's own id counts as "already written" in the audit record
- `files-copy` says once, at the end, when it could not write to the audit record
- Tests: the order walk is split into eight files that walk the same 15,960 paths in less than half the time

## 0.1.118 (2026-12-09)

- Admin page: "Edit workspace" (More, on a workspace). An admin can give a plan for free, with or without an end date, and take it back; move a trial's end; rename a workspace; change an account's username, reserved names included; and set the storage allowance. Each change asks first and shows the value before and after.
- An allowance set by hand always makes a workspace usable, also one whose subscription ended.
- The customer's Billing card shows a free plan: "Free until" its last free day, and "Free plan ended" afterwards. The warning mails say when a free plan ended, and a trial ended early from the Admin page gets mails that name the trial's end and the real removal day.
- Audit record on the Admin page: read-only, for the whole site and per workspace, newest first, "Admin actions" or "Everything", with a CSV download in parts. Every admin edit writes a row with who, when, before and after; the server's own commands are recorded too.
- Admin actions that were not recorded before now are: disable, enable, delete and its undo, invites, scheduled jobs, and what a deletion did at the payment provider.
- Admin rows are kept for `AUDIT_ADMIN_KEEP_DAYS` days (7 years unless set), longer than the rest of the record, also after an account is deleted. The audit record now keeps usernames and renamed workspace names for admin actions; see the README.
- Server commands: `audit --admin [--workspace <id>] [--csv]`, and giving or taking back a free plan from the command line.
- Migration 0050 (`granted_plan`): run the migrations before the update serves requests. On Cloudflare, apply it before deploying.

## 0.1.117 (2026-12-04)

- A tour with one chapter no longer mentions chapters: no chapter name under the title, no "Chapters" button, no "Watch a chapter again" on the end card. A tour with two or more chapters is unchanged.
- A one-chapter tour whose end card would have no button shows "Replay".
- A tour's own page no longer scrolls by the height of the lines under the player: where such a line shows, a picture limited by the window's height is drawn that much shorter (14 px for the "Made with Mythicshot" line). Embedded tours keep their size.
- No migration.

## 0.1.116 (2026-12-03)

- The image editor's remaining tools: Line, Ellipse, Pen, Highlight, Bubble, Circle, Group, Cone and Slice, with the Windows app's keys, defaults and handles, and Crop, which keeps shapes editable and is undone with Undo. Each tool remembers its colour, width, fill and shadow between visits, in the browser.
- The save dialog has a Format row (PNG, or JPEG with a quality from 40 to 100) and a "Download image" button, which saves a copy on the computer and sends nothing to the site. "Cancel" replaces "Keep editing".
- A hidden area's blocks are sized from the picture as it was opened, so cropping never makes them finer.
- A selected line or arrow shows the selection outline, a text keeps trailing spaces, and handles are easier to grab.
- `POST /api/v1/media/{id}/commit`: a body that names `if_last_replace` but cannot be honoured is refused with `400`; only the first 65536 bytes of a body are read.
- The clip editor says truthfully when a clip was replaced but could not be loaded again, and "Start again" works after the worker failed to open a clip.
- No migration.

## 0.1.115 (2026-12-03)

- An image editor in the dashboard, first part: "Edit" next to a PNG or JPEG on the Images page opens it in the browser with the Windows app's editor layout. Select, Rectangle, Arrow, Text, Step and Obfuscate work, with colour, fill, width, text size and shadow, and undo and redo. "Replace this image" keeps the link; "Save as a new image" adds one. The other tools are shown and not available yet.
- `POST /api/v1/media/{id}/commit` takes an optional body `{"if_last_replace": …}` for a replace: the item's `last_replace` as it was read before the new file was made. The replace is finished only while the item is still at that version; otherwise it answers `409 changed` and nothing is swapped. Without a body a commit behaves as before. Both browser editors send it, so a file made from an older version never takes the place of a newer one.
- `GET /api/v1/media/{id}/file` also answers the workspace's own PNG and JPEG images, for the image editor.
- The clip editor: a save holds on to the clip it was made from, saving and editing are blocked while a saved clip is read back, "Save as a new clip" reads the clip again before it sends and before it finishes, and Cancel stops a save at every step before the commit.
- The editors' content-named static files are served with a long cache time. The annotation font is the one the Windows app uses; its licence is in `THIRD-PARTY-NOTICES.md`.
- No migration.

## 0.1.114 (2026-12-02)

- A clip editor in the dashboard, first part: "Edit" next to an MP4 on the GIFs page opens it in the browser, where it can be trimmed at the start and end, have a part cut out, and be made again at another speed or scale. The browser makes the new clip itself, and "Replace this clip" keeps the link while "Save as a new clip" adds one. GIFs cannot be edited there yet.
- New route `GET /api/v1/media/{id}/file` for the editor: a signed-in session only, the workspace's own finished clips only, never cached, with Range. On a site with billing it answers `402 editor_not_in_plan` without a paid plan.
- The app serves its own static files: on Cloudflare through an `assets` setting in `wrangler.jsonc` (every request still passes through the Worker), on Node from inside the build. `setup:cloudflare` carries the setting over and refuses a conflicting one.
- No migration.

## 0.1.113 (2026-12-02)

- Deletion receipts: every deliberate delete of a stored file leaves a small receipt in the private bucket (hashes of the deleted keys, nothing readable), so the safety copy's Worker can tell a deletion that was meant from one that was not. A missing file with a receipt causes no hold. A site without the copy program writes none.
- The monitor mails the operator about the safety copy only when the copy itself fails, stops reporting or fails its restore test. A held side is shown on the Admin page and once in the digest, no longer as an urgent mail.
- New check `kept-past-time`: one mail when files, kept versions, retired published files, unfinished removals or accounts are still there more than 48 hours past the time they were to be removed, again at most once a week, and nothing when it clears.
- The scheduled storage step finishes tour deletions that were abandoned part-way. It leaves a workspace alone while an account removal is pending on it, so an undo keeps working.
- A notice to a workspace's owner when at least 20 items, or half of what the workspace holds if that is more, are deleted within an hour by its own sign-ins or connected computers: once a day at most, never with mail off. New optional setting `SUPPORT_CONTACT` adds who to write to.
- The safety copy's Worker (`safety/`) reads the receipts, reports accounted and unaccounted missing files in status file version 2, and lets copies of deliberately deleted files expire at a capped daily rate. Update the app before the Worker.
- Migration 0049.

## 0.1.112 (2026-12-02)

- The username at the top right of the dashboard is a menu: "Account", "Help" and "Sign out". "Help" shows when the new optional setting `HELP_URL` names the site's help page.
- A workspace on a site with billing can have at most 3 computers connected (`GET /api/v1/tokens` gains `computers`; a confirm over the limit answers `409 connection_limit`, and the code works again once a computer is disconnected). A site without billing has no limit.
- A shared tour, image or clip opened from the dashboard shows a small "Back to dashboard" link (`GET /dashboard/{kind}`). A copied link, an embed and an exported tour never show it.
- With `BILLING_REMOVAL=on`, the end of a trial or of a subscription now removes the content and keeps the account: its email address, username, workspace name and settings, agreement to the terms and billing history. A kept account that has not subscribed is warned from 12 months after and removed 24 months after the content removal. Subscribing stops that; signing in alone does not. An admin's delete still removes everything at once.
- An admin's disable made while content is being removed stays in force, and warnings sent long ago start over before anything is removed.
- The answer of `POST /api/v1/uploads/{id}/commit` and each row of `GET /api/v1/tours` carry `draft_version`, the tour draft's revision, so a client can tell that a tour was changed on the site since its own upload. 0 means unknown.
- Follow-ups to the first landing after sign-up: the address is checked again by the page, and the landing happens only at the account's first agreement to the terms.
- Migrations 0047 and 0048.

## 0.1.111 (2026-12-01)

- New optional setting `SIGNUP_NEXT_URL`: where a brand-new account made by sign-up lands, once, right after it is made and the terms are agreed to (for example the page the Windows app is downloaded from). Unset, a new account lands on the dashboard as before. An account made by an invite keeps its landing.
- The address is only ever the one the setting names; nothing in a request can change it.
- Migration 0046.

## 0.1.110 (2026-12-01)

- Prices are found in Stripe by lookup key (`mythicshot_essentials_monthly`, `mythicshot_essentials_yearly`, `mythicshot_personal_yearly`), so billing is on with the API key, the publishable key and the webhook secret alone, and a price change is made in Stripe: create the new price and move the lookup key to it. The `STRIPE_PRICE_ID*` settings still work and win; a site that sets any of them sells exactly those plans unless `STRIPE_PLANS` lists more.
- The key now needs Prices: Read. Without it nothing is sold, and the log says so.
- The site no longer asks Stripe anything at start, and no price problem stops it from starting. Pages show the amounts Stripe reports; no amount is written in the code.
- The amount shown is the amount charged: the Subscribe page tells the checkout which price it showed, and a different price now is refused (`409 prices_changed`) and the page shows the new amount.
- The Billing card shows what that subscriber pays. Each subscription's price, amount and period are stored from Stripe and refreshed with every notice.
- A checkout charged at another price than the page showed, or a subscription whose amount changes from what was stored, is recorded (`billing_price_mismatch`), listed in the monitor's digest and mailed to the admin once by the new `billing-prices` check. The daily billing pass compares up to 25 subscriptions with Stripe.
- Open sign-up: every limit now counts every request the same way whatever the address has, and reaching one holds back only the sign-up mail; signing in keeps its own limits. One cap of 300 link mails an hour covers both kinds on an open site.
- A workspace whose trial was over when it was made is treated so everywhere: its links, the storage mail and the stamp rules.
- Migration 0045.

## 0.1.109 (2026-12-01)

- Open sign-up, as a site setting: with `SIGNUP=open` anyone can make an account from the sign-in page with their email address. The page sends one email: a sign-in link to an address with an account, a link that makes the account to a new one. The answer is the same for every address. Unset or `invite`, the site is invite-only exactly as before.
- Nothing is made until the link is followed. The person then chooses a username, sees the terms, and starts as an invited person does.
- Limits: per address, per network (10 an hour and 40 a day), per mail domain, and `SIGNUP_DAILY_LIMIT` new accounts a day (200 unless set; 0 closes sign-up). A site that cannot tell a request's network sends no sign-up mail; behind a proxy, set `CLIENT_ADDRESS_HEADER`.
- One free trial per address, with billing on: when an account on a trial is removed, a keyed fingerprint of its address (never the address) is kept for 12 months, so the same address starts without a trial, by sign-up or by invite.
- Signing up removes an open invite to the same address.
- Two usernames that differ only by hyphens can no longer both be taken.
- Migration 0044.

## 0.1.108 (2026-12-01)

- The web editor can change a step's picture: draw an arrow, a rectangle or a highlight, obfuscate a part, crop, replace the picture with a file, and add a step from a picture. The browser makes the new picture and uploads it to the draft (`PUT /api/v1/tours/{id}/steps/{step_id}/image`, `POST /api/v1/tours/{id}/chapters/{chapter_id}/steps`); the server never opens a picture.
- Obfuscating or cropping changes every step that shows the same picture. Once published, the old picture stops answering at once, with no grace period. A picture change cannot be undone.
- A file chosen for a step is made again by the browser before it is sent, so it carries no location or other metadata, and a turned photo is stored upright.
- Publishing keeps the version that was live for 30 days, shown to nobody, so a publish can be taken back: "Go back to the previous version" in the Publish dialog (`POST /api/v1/tours/{id}/go-back`), and "Remove the previous version now" (`DELETE /api/v1/tours/{id}/previous`). Going back keeps the version that was live, so it can itself be undone. The draft keeps its newer edits.
- The kept version is removed at once when the tour is unpublished or deleted, when who may view it changes, when the account is removed, and when a picture is obfuscated or cropped. A publish with `keep_previous` false keeps nothing.
- `GET /api/v1/tours/{id}/changes` also says which pictures changed, what the previous version is, and whether the next publish keeps the live one.
- Pictures uploaded by a request that was cut off count against the storage allowance until the scheduled clean-up removes them. The scheduled pass now cleans up for workspaces that make no requests.
- Migrations 0042 (kept versions) and 0043 (hidden pictures).

## 0.1.107 (2026-12-01)

- The web editor gains Undo and Redo (also Ctrl+Z and Ctrl+Y), Duplicate for a step, Preview, and a list of what changed in the "Publish changes" dialog.
- Undo goes to the step it changes and says what it undid. Removing a step cannot be undone.
- A copy of a step counts against the storage allowance like any step (`POST /api/v1/tours/{id}/steps/{step_id}/duplicate`; `storage_full` when there is no room; a tour has at most 400 steps).
- Preview opens the draft in its own tab as a viewer would see it once published, for the signed-in owner only; it is never cached or indexed. The player's script and stylesheet now also answer on the app address, where the preview loads them.
- `GET /api/v1/tours/{id}/changes` says what differs between the draft and what is published.
- Saving in the editor is sturdier. An answer that is lost, a retry, a failed re-read or a change made somewhere else no longer throws away newer typing, and an Undo made while a save is being retried is kept. What could not be saved is named by control and step; nothing is reported as lost when it was not.
- Signing back in after a session ends resumes saving on the same page. Pictures load as their steps come into view.

## 0.1.106 (2026-12-01)

- A shared image's or clip's file can be replaced in place: `POST /api/v1/media/{id}/replace` starts an upload of the new file, sent and finished like a new item (through the server or straight to storage). The item keeps its id, link, title, who may view it, its viewers and its place in the list. An image stays an image and a clip a clip; the type, size and length may change.
- From the moment the replace is finished, every address of the item (page, file, Download, preview, link preview, restricted ones too) serves the new file and no address serves the old one. The old file is kept five minutes so a download already under way can finish, then removed. A file answers under either extension of its kind with its true type, so a link embedded before a type change keeps working.
- `stamped` on a replace works as on a new item, and the item takes what was stored: a clean file sent over a stamped one clears it.
- The new file needs room beside the old one until the replace is finished (`storage_full` otherwise); afterwards only the new file counts. A replace not finished in 24 hours is removed, also by the daily storage sweep.
- At most three replaces of one item may be open (`too_many_replaces`). Replaces have their own hourly limits, 600 replaces with their parts and previews, apart from new items. Deleting an item removes its replaces; one with many answers `cleanup_pending` until it is sent again.
- Available on every plan and in the self-hosted version. Once any replace exists, do not go back to an earlier version (see the runbooks).
- The owner's details of an item, and the answer that finishes a replace, name the replace last finished into it (`last_replace`), so a client can tell after a lost answer that the item holds its file.

## 0.1.105 (2026-12-01)

- The web editor for tours. "Edit" on a tour's row opens it: type on the card, choose where it points and sits, move the pulse and the spotlight, add text and bubble notes, set the tour's look, zoom, cover, button, end card and autoplay, reorder and remove steps, and publish. Nothing a viewer sees changes until "Publish changes".
- Changes are saved as you go. A lost answer, a slow connection, a signed-out session or a change made somewhere else never throws away what is on the page without saying exactly what was not saved.
- The editor comes with a paid plan on a site with billing, and with every site without it.
- Publishing: a published picture whose file went missing while a publish was under way is copied again, and a publish whose answer was lost says so plainly.

## 0.1.104 (2026-12-01)

- Publishing a tour copies only the pictures that changed. A picture that is the same as the one already published keeps its file and its address, so publishing after a text edit writes nothing to storage and answers at once. A changed picture always gets a new address.
- Nothing else about publishing changes: the same requests and answers, the same progress numbers, and a removed or replaced picture is retired exactly as before.
- A published picture whose file has gone missing is copied again at the next publish.
- A tour published before this version, or whose access was switched since, copies everything once more and then keeps unchanged pictures from there on.

## 0.1.103 (2026-12-01)

- A tour's draft can be read and changed in place through the API, for the web editor: `GET /api/v1/tours/{id}/draft`, `PATCH /api/v1/tours/{id}/steps/{step_id}`, `PATCH /api/v1/tours/{id}/settings` and `PUT /api/v1/tours/{id}/chapters/{chapter_id}/steps` (reorder and remove). Nothing a viewer sees changes until the tour is published.
- Every change names the draft revision it was made from and is refused with `tour_changed` when the draft has moved on, so two editors cannot overwrite each other without knowing. An upload from the app sees web edits as other changes.
- The editor is for paid plans on a site with billing (`editor_not_in_plan` on a trial) and for everyone on a site without it.
- Each step remembers the click its upload gave (`recorded_click`), so a moved pulse can be put back. `GET /api/v1/tours/{id}/logo` gives the signed-in owner the draft's logo.
- Removing a step never removes a picture that a published tour, another step or an upload under way still uses. A replace whose reused picture was removed meanwhile answers `chapter_changed` and starts again.
- Changes are limited to 7,200 an hour per workspace (`too_many_changes`).

## 0.1.102 (2026-11-30)

- `GET /api/v1/me` answers `stamp_uploads`: true while the workspace's pages show the Mythicshot stamp, by the same rule the pages use. A client can then draw the stamp into the files it uploads.
- An image, a clip or a tour upload may be created with `stamped: true` to say its files already carry the stamp. It is stored only while the workspace's pages show the Mythicshot stamp, and the answer gives what was stored. The mark is shown in the details of items, chapters and tours.
- A page draws no stamp over a stamped item: neither the Mythicshot stamp nor a workspace's own. Everything else on the page stays. A tour counts as stamped only when every chapter is, and the live page changes at the next publish.
- A replace reuses stored pictures only when it carries the same mark as the chapter. The SHA-256 values a client sends are of the files exactly as sent.
- The site cannot check that a file really carries the stamp.
- Items without the mark are unchanged, byte for byte.

## 0.1.101 (2026-11-30)

- The step pictures of a tour can go straight to storage too, on a site with `DIRECT_UPLOADS=on` and a store that can sign. It stays off by default, so nothing changes for anyone until a site switches it on. `GET /api/v1/uploads/direct` answers `"steps": true` there, and two new requests give an address for one step and take its picture once it has landed. The logo still goes through the server.
- A step sent this way is checked like one sent through the server and recorded the same way, with its confirmed SHA-256. Finishing, replacing (with `have`), publishing and showing a tour work the same, and one upload may mix both ways.
- A step that is stored already answers `part_held` and needs nothing more; a send through the server that is still under way answers `busy` with the wait, and one that died is released so the step can be sent again.
- Cancelling an upload clears its addresses at once and always answers 204. An upload swept after a day has its addresses marked so none can be taken. An address of a step the upload already holds counts toward the storage allowance until it is cleaned up.
- On a site where `DIRECT_UPLOADS` is already on, step uploads switch on with this version: let the update finish everywhere, migrations included, before clients use them, or set the setting off for the rollout.
- Uploads sent only through the server are unchanged, byte for byte.

## 0.1.100 (2026-11-30)

- The Embed box has a size choice: "Fit the page's width" (as before, and what the box opens on every time) or "Fixed size", a width from 240 to 2400 pixels with the height worked out from the tour's shape.
- The code and the small preview follow the width as it is typed. A fixed-size frame is that size where there is room, never wider than its column, and exactly that size where a website drops the style.
- The choice is not stored anywhere, and nothing changes on a site with embedding off.

## 0.1.99 (2026-11-30)

- The embed code keeps a size where a website drops its style. Many editors strip the style from pasted code, which left the tour's frame 300 by 150 pixels. The code from the Embed box now also carries plain `width` and `height` attributes: the full width, and the height the tour's shape has at 880 pixels wide.
- Where the style is kept nothing changes: the frame still follows the page's width in the tour's own shape.
- Code that was pasted before needs copying again from the Embed box to gain the two attributes.

## 0.1.98 (2026-11-30)

- Scheduled jobs on the Admin page. Once two ticks show that a timer is running and an admin presses "Start scheduled jobs", one timer runs the monitor, the two sweeps, the audit trim and the upload clean-up as the schedule in the database says: the Worker's Cron Trigger every 5 minutes, or one `tick` cron line every 15 minutes on the hosting.
- The new card shows each job's last run and what it did, warns when the timer stops, and lets an admin change how often and when a job runs, pause it, try it or run it now. Every change is in the audit record. The monitor cannot be switched off.
- **Until Start, nothing changes:** the separate cron lines keep running each job as before. A first deploy on Cloudflare starts nothing by itself.
- After Start the separate cron lines stand aside (`--force` runs one by hand), and take over again if the timer has not ticked for 45 minutes. `jobs-stop` is the way back.
- The switch loses or doubles no run. A paused job really stops, also one that was queued or part-way through its passes.
- The monitor names a late job, and a paused one once a week.
- Migration 0037 adds the schedule, the run record and the tick.

## 0.1.97 (2026-11-30)

- Images and clips can be sent straight to storage, on a server whose files are on R2 and whose setting `DIRECT_UPLOADS` is exactly `on`. It is off by default, so nothing changes for anyone until a site switches it on. Tours are not included yet.
- `GET /api/v1/uploads/direct` says whether it is on. A client then asks for a two-minute address for each part, writes the part to storage itself, and reports it.
- The server checks what arrived (its size, the checksum the storage kept, no stored headers, and the first part's type and size) before taking it, and removes anything else. A store that gives no checksum is answered as "not available", and the part goes through the server.
- Every check of the classic send still applies. Addresses are limited per part and per item and answered with the real wait, reports are rate-limited and checked one at a time, each address counts against the storage allowance until it is used or cleaned up, and deleting an item clears its addresses.
- Migration 0036 adds one column for the check in progress.
- Sites with the setting off or files on disk, and current versions of the app, keep sending through the server exactly as before.

## 0.1.96 (2026-11-30)

- Embedding a tour in another website is now off unless the site sets `EMBEDDING=on` (on Cloudflare, a var in `wrangler.deploy.jsonc`).
- **Before updating,** add `EMBEDDING=on` to the settings to keep embedded tours showing. Without it, visitors of the other website see their browser's page for a blocked frame in place of the tour.
- With it off (the default), a public tour's page and its not-found page may be framed by the site's own dashboard alone, and the dashboard shows no "Embed…" and no Embed box. The page's ETag differs from the one with embedding on, so caches fetch it again after a change.
- With it on, everything is as before, byte for byte.
- Restricted tours, images and clips refuse every frame, as before.
- A Docker tunnel install set up before this version needs `sudo bash install.sh install` once for the setting to reach the app.

## 0.1.95 (2026-11-30)

- Cloudflare: `npm run setup:cloudflare -- update` (and running setup again) no longer drops, repoints or prints anything it should not. Nothing changes on the hosting or Docker versions.
- It keeps every var in `wrangler.deploy.jsonc` whatever its name. The removal switch, the audit trim settings and the Stripe vars were lost before.
- It keeps the install's entries for `DB`, `DRAFTS` and `PUB` as they are, every binding and entry the install added, `workers_dev`, a schedule under `triggers` (each cron once), env blocks exactly as written, and any setting the template lacks. These are named on every run that writes; `build` gets a warning.
- A binding or entry that a newer `wrangler.jsonc` adds stops the run before any change, to be added by hand. A line names each field where an install's entry differs from the template's.
- Migrations go to the database bound as `DB`. Setup looks for and creates the database and buckets the file is bound to, in their jurisdiction.
- A deploy shows only Wrangler's result lines and its error output; its list of bindings, which carries every var's value, is not shown.
- Known secrets written as a var, in any case and in any vars block, are warned about by name and never written; other vars that look like secrets are kept and warned about.
- A `wrangler.jsonc` that cannot be read stops the run before any change, without quoting it.
- A pinned test fails when the app reads a setting the command does not know.

## 0.1.94 (2026-11-30)

- The own stamp comes in two shapes. On the Settings page, "Your own stamp" has a "Shape" choice after "Corner": "Pill" (the default, as since 0.1.92) or "Rectangle" (8 pixel corners, as before 0.1.92, with the logo as wide as it was then). It applies to tours, on their own page and embedded, and to image and clip pages.
- The Mythicshot stamp of a trial stays a pill.
- Migration 0035 adds the setting. Until it has run, every stamp is a pill and choosing "Rectangle" is refused.
- A Settings page left open from before this version keeps working: a save that does not name the shape leaves the stored shape alone.

## 0.1.93 (2026-11-30)

- The third piece of uploads straight to storage: a record of every upload address handed out (migration 0034), so every file that could land in storage has a name on record before it can arrive. No route hands out an address yet, so nothing changes for anyone.
- A handed-out address counts toward the workspace's storage until its file has landed or no write can land under it any more, also when its file was removed early. One step or part gets at most three addresses an hour.
- A step the server already holds a file for, or that a replace reuses, takes no such address.
- Addresses that were never used are cleaned up in two passes an hour apart: with each new upload, in the Cloudflare version's scheduled step, and in the hosting version's daily storage sweep. A row that cannot be read is written to the audit record (`direct_put_unreadable`) and removed, and can never stop a run or an account removal.
- Deleting an account that was handed addresses in the last hour answers "in progress" with one sentence saying to delete it once more after an hour. The billing sweep's removal waits the same way and finishes on a later run.
- Known limit, as with today's replace: while a replace upload is open, the newest part of each step is not yet counted (at most 8 steps of 2 MB per open replace).

## 0.1.92 (2026-11-30)

- The stamp on tours, images and clips is a pill, with fully round ends. This covers the Mythicshot stamp, a workspace's own stamp, and the small sketch of it on the Settings page.
- The own stamp keeps a little more room at its sides, so the round ends never cut a corner of a logo. A very wide logo is drawn up to 7 px narrower than before.
- Nothing else changes: the stamp's place, size, link and when it shows are as they were.

## 0.1.91 (2026-11-30)

- The second piece of uploads straight to storage: the file store can, where it is able to, make an address for one upload and look at what landed (its real size, the checksum the storage kept, its first bytes, and any label an uploader attached). No route uses it yet, so nothing changes for anyone.
- A key for such an upload can only be made from a record of the caller's own workspace; a test fails if other code builds one.
- The Cloudflare version gains four optional settings for this, `R2_ACCOUNT_ID`, `R2_PRIVATE_BUCKET`, and as secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Without them nothing changes. Whether its storage access shows the kept checksum must be tried at Cloudflare before the direct flow is switched on there.
- Serving a file never passes on a label stored with it. This was already so; tests now hold it, on every place a file is served and when a tour is published, and a guard fails if new code reads such a label.
- The hosting version's storage refuses to read an object that says its content is compressed. Nothing the service writes says so.
- Every "something went wrong" answer of the site now carries the same protective headers and is never kept by a browser.

## 0.1.90 (2026-11-30)

- A third card on the Settings page, "Your own stamp": a workspace's logo on a small dark chip in a corner of the picture, on its tours, images and clips, linked where the logo leads (migration 0033). The page draws it; it is never in a file, a download, a link preview or the zip of Download all my data. It is a mark, not copy protection.
- The corner is chosen, top or bottom, left or right. On a tour the stamp moves aside when a step's highlighted spot, its button or its text card is in that corner: to the other end of the same edge, then to the opposite edge, and it is left out for a step with no free corner. The Mythicshot stamp on a trial's pages follows the same rule, where it used to be left out when both bottom corners were taken.
- The stamp scales with the picture, to at most 28 pixels tall and a third of the picture's width, with fixed limits for browsers that cannot scale it, and it is left out on a picture under 200 pixels wide. It appears once its logo has loaded.
- Who has it: whoever has the brand card, with a logo set. A trial always shows the Mythicshot stamp and never its own; the two can never both show. Switching a stored stamp off is always allowed, whatever the plan; removing the logo keeps the choice and shows nothing.
- A new audit row, with ids only: `brand_stamp_changed`.

## 0.1.89 (2026-11-30)

- The first piece of uploads straight to storage: a module that makes a short-lived address for writing exactly one named object of a declared size, type and content into the private store. Nothing uses it yet, so nothing changes for anyone.
- It refuses to sign for an object name outside plain characters or outside the patterns its caller allows, for a bucket not on its caller's list, for a lifetime over five minutes, and it reads the secret only after every check has passed. Its inner signing functions cannot be imported by other code; a test holds that.

## 0.1.88 (2026-11-30)

- A second card on the Settings page, "Your brand on shared pages": a workspace's own logo, where it leads, and a choice between leaving each tour's colour as it is and one colour for every tour (migration 0032).
- The logo is a PNG or a JPG of at most 200 KB, checked by its bytes. It is stored privately, counts toward the storage allowance, and gets a new address at every upload. Each request for it is checked, so a logo that was removed or replaced, or that belongs to a disabled account, is gone at the next request.
- Where it shows: at the start of a tour's header, also when the tour is embedded; in place of the product's name in the header of an image or clip page; and on the restricted versions of those. A tour that has a cover logo of its own keeps that one. The not-found page, link previews and the zip of Download all my data are unchanged.
- The logo's name for screen readers is the host name of its link, or "Logo". A workspace's name never appears on a public page.
- "One colour for every tour" replaces each tour's accent on its pages without changing the tour, and colours the links on image and clip pages where that colour is readable.
- Who has it: Mythicshot Essentials, workspaces outside billing, and every workspace on a site without billing. A trial, Mythicshot Personal and an ended subscription see the card locked; a stored brand is kept and shows again after moving up.
- New audit rows, with ids only: `brand_changed`, `brand_logo_set`, `brand_logo_removed`.
- Going back to 0.1.87 or earlier and deleting an account there leaves that account's logo file behind.

## 0.1.87 (2026-11-30)

- An embedded tour no longer shows a scrollbar inside its frame. The compact header was one pixel taller than the picture's room allowed for; the heights of the header, the footer and the "Made with Mythicshot" line are now stated once and a test holds them to their sum.
- An embedded tour with nothing to show in its footer (one chapter, not playing) gives that room to the picture instead of leaving an empty band.

## 0.1.86 (2026-11-30)

- A tour can be embedded in another website. A published tour that anyone with the link can view has a new item in its More menu, "Embed…", with one line of code to paste, a Copy button and a preview. A tour only chosen people can view says why it cannot be embedded.
- Inside another page a tour goes compact: a slim header with the title, "Open in a new tab" and "Full screen", no hint text, and it fills its frame with no scrollbar. The "Made with Mythicshot" line and the trial stamp follow the same rules as on the tour's own page.
- The page for a tour that is not available shows the mark above its sentence and lays itself out small in a small frame; in a full window it looks as before.
- `GET /api/v1/tours` also answers `picture`, the size of a published public tour's first picture, which gives the code its shape.
- The Tours page of the dashboard may now show the tours address in a frame, for the preview only; the preview is sealed off from the dashboard.
- Restricted tours, images and clips still refuse to be framed. A public tour and its files set no cookie and store nothing about a viewer; a test now proves it.

## 0.1.85 (2026-11-30)

- A new dashboard page, Settings, between Connections and Account: how a workspace's shared pages look to the people they are sent to.
- Its first card, "Shared pages", holds the switch for "Made with Mythicshot", which moves there from the Account page.
- A workspace that may not switch the line off now sees why: the box is ticked and locked, with one line for a trial, for Mythicshot Personal and for a subscription that has ended, and "See the plans" where subscribing changes it. A site with `CREDIT_LINE=off` shows the box unticked and locked.
- `GET /api/v1/workspace/credit-line` also answers `locked`: `null`, `trial`, `personal`, `lapsed` or `site_off`.
- If the plan changes between opening the page and using the switch, the box locks and the card shows the new state.

## 0.1.84 (2026-11-29)

- Shared pages say "Made with Mythicshot": a small centred line under a tour, and the footer of an image or clip page now reads "Made with Mythicshot, a screenshot and recording tool." Both open the product's site in a new tab.
- On a site with billing, a trial's pages also carry a small stamp in the bottom right corner of the picture (migration 0031 adds the workspace's switch). The page draws it: it is never in the file, a download or a link preview, and it is gone on the next view after subscribing. It keeps clear of the hotspot, the highlighted area and the buttons, and shows the mark alone on a narrow screen.
- Who shows what: a trial, running or run out, shows the stamp and the line; Mythicshot Personal and a lapsed subscription show the line; Mythicshot Essentials and workspaces outside billing show the line unless they switch it off under Account, "Your details".
- A new optional setting, `CREDIT_LINE=off`, removes the line from every page of a site. A site without billing never shows a stamp.
- A stamped tour page is sent `no-cache` with an ETag instead of being cached for a minute; every other page is cached as before, so a switched line can take up to a minute to show.
- Changing the switch writes one audit row, `credit_line_changed`, with ids and the new state only.
- The upgrade rehearsal allows exactly these page changes, from the older version to this one only.
- The tour pages in the zip of Download all my data change in their bytes, since the offline player now carries the trial stamp's styles and code, which do nothing there: an exported page never asks for the stamp.
- A site whose database has not had migration 0031 yet keeps serving its tour, image and clip pages, with the line and no stamp, instead of failing; this covers the moment between starting a new version and migrating.
- `brand` is now a reserved username, since the stamp's picture is served under `/brand`. An account that already has the name keeps it.
- Tests clean up after themselves: every test run keeps its files in one folder under the temp folder and removes it when the run ends, and a run sweeps folders that killed runs left more than six hours ago. Before this, each run left its working folders behind.

## 0.1.83 (2026-11-29)

- Dashboard lists: the name of an image, a GIF or a published tour is now a link that opens it in a new tab, to the address the "Open" button used; an image's or a GIF's preview opens it too. The "Open" button is gone from the rows; "Copy link" and "More" stay.
- A name stays plain text where there was no "Open": a tour that is not published, and an item whose address the page does not trust.

## 0.1.82 (2026-11-29)

- A third plan, Mythicshot Personal: $36 a year, 1 GB, sold only when `STRIPE_PRICE_ID_PERSONAL` is set (optional; migration 0030). Without the setting every page, mail and allowance is as before.
- With it, the Subscribe page offers Personal beside the Essentials price or prices, and a Personal subscriber's allowance, Billing card, storage mails and return page say 1 GB and "Mythicshot Personal, $36 a year".
- A workspace holding more than 1 GB that moves to Personal loses nothing: it is over its allowance, uploads are refused, nothing is deleted or taken offline.
- The plan stored is decided by what Stripe says was paid: a price the settings name; else the price's own period and amount (the Personal amount only on a site that sells Personal, or for someone already on it); else the paid checkout's plan; else the plan stored before. A price of any other amount is stored as Essentials, the larger allowance, with one line in the log.
- An exempt workspace that subscribes to Personal keeps the larger of the site's default allowance and 1 GB.
- The operator digest names `personal` and counts it in its totals.
- Going back to an older version and forward again never refuses a notice: a row the older version wrote reads as Essentials until Stripe's next notice stores its plan again.
- Tests: the guard on the Worker script's compressed size is 1,100,000 bytes (was 1,000,000); the script is 1,001,762, of which most is the embedded API docs viewer.

## 0.1.81 (2026-11-29)

- Monitor: a database that stays busy no longer keeps the monitor silent. On Node one or two busy runs in a row say so and exit 0; from the third in a row, or after 2 hours of them, the monitor sends its one fixed mail and exits 1 (the count is the small file `monitor-busy-runs.txt` in the data folder). On Cloudflare a busy database is mailed at once, once per scheduled run.
- Monitor: its own mail that goes clears the outgoing-mail check only when that check has already failed and the site's own mail has had no failure for 6 hours; it never lowers a count that has not reached the alarm.
- The outgoing-mail count leaves out only a recipient the mail server refused for good (a 5xx reply); a temporary refusal (4xx) counts as a failure.

## 0.1.80 (2026-11-29)

- Monitoring, round 1: `monitor` (run it every hour; on Cloudflare it is a step of the scheduled run) makes four checks, stores their results (migration 0028) and mails the operator at `OPERATOR_MAIL_TO`. The checks: the safety copy and its daily restore test, read from `r2-check/safety-status.json`; the timer jobs (billing sweep, storage sweep, the monitor itself) ran in time; the site's outgoing mail goes out; the monitor ran in full.
- An urgent problem is mailed at the run it is found, again every 24 hours while it lasts, and once when it is over. A new problem in a group already mailed is mailed at once, and every mail names every open problem of its group. A failure mail is never held back; a check that flaps has its next "back to normal" held until it has passed for 6 hours.
- A daily digest of new accounts, plan changes and cancellations, with each account's address and plan and nothing else, sent only on a day with news; a weekly all-clear on Mondays when the safety copy is set up.
- When the database refuses writes the monitor still sends one fixed mail per run (on Node at most one an hour), and the command exits 1.
- `billing_changed` audit rows carry `plan` and `plan_was`, so the digest can name a switch between the monthly and the yearly plan.
- The shared mail client marks how far a send came (`failedAt`); only a recipient the server's own reply refused, or a mail refused before any connection, is left out of the outgoing-mail count.
- On Cloudflare the scheduled run has four steps on one 40-call budget: the monitor, the billing sweep, the storage sweep and the audit trim. One step's failure does not stop the others.
- `monitor --forget-safety-copy` after the safety copy was retired on purpose.
- Tests: the test that starts the app takes a port the system hands out, since a random port can fall in a range Windows refuses to open.

## 0.1.79 (2026-11-29)

- The audit record can be trimmed to a set age: `AUDIT_KEEP_DAYS` (365 unless set) and `AUDIT_TRIM` (`on` to delete; without it a run only counts). Off unless switched on. Apply migration 0029 before turning it on.
- A workspace's audit rows can be put on hold (`audit_hold`, migration 0029) and are then never trimmed.
- The trim refuses when the record looks wrong: rows dated more than a day after the clock (it says how many, from when to when; `audit-trim --future` shows them), more than half of the unheld rows due on a record of 1,000 rows or more, or every unheld row due at any size. `--allow-large` on Node, or `AUDIT_TRIM_ALLOW_DUE` set to the count the refusal names on Cloudflare, lets the last two through; nothing lets the first through. The trim's own records never count toward these rules.
- On Cloudflare the trim reads nothing while it is off or the run has too little of its call budget left.
- `cpanel.sh backups prune --keep <n>` removes older backups of this install, and an update that passed prunes to `--keep-backups` (3 unless set). Only backups that name this app folder in `.backup-of` are removed; the backup a run made and the one its update goes back to are never removed; each removal is a rename to `<name>.removing` first, and a taken name leaves the backup alone. The plan is announced and asked before anything is removed.

## 0.1.78 (2026-11-29)

- The Cloudflare version can send mail: the same mail settings as the Node version, sent over the platform's TCP sockets (`src/cloudflare/mail.ts`, with the protocol shared in `src/smtp-core.ts`). A second server can be named with `SMTP2_*` and takes over when the first does not take a mail. Port 25 is not available there; the runbook lists what is still to be tried in a rehearsal.
- On the Worker, a mail connection that never opens, or whose switch to an encrypted connection fails, is closed, and all mails one request sends share one 24 s bound.
- A mail a person was told was on its way and that the mail server did not take now leaves an audit row `mail_not_sent` with the kind of mail and a reason word, never an address, on both targets.
- `node scripts/claims-cloudflare.ts storage|billing <workspace id>` clears an unconfirmed storage mail or warning claim on a Cloudflare install. The record of the clearing is written first, so the worst half-done state is a record with nothing cleared.
- Clearing a claim, on both targets, now leaves claims younger than one hour alone, since their mail may still be on its way, and says so.
- The Worker template keeps the Worker's log lines, without the per-request lines.
- `setup:cloudflare` warns when a mail password is written as a var instead of a secret, and never copies it into the install's file.

## 0.1.77 (2026-11-28)

- The safety copy tests itself once a day on the real buckets: a small file under `r2-check/safety-test/` in each live bucket is copied, read back, deleted and restored by the Worker's ordinary steps. A test not passed within 6 hours is reported as failed. `SAFETY_SELF_TEST` (`on` by default, `off` to disable).
- After every run the safety copy writes `r2-check/safety-status.json` to the private bucket: the run's outcome, failed runs in a row, held and suspicious sides, the copy counts and each side's test. The runbook lists what to alert on.
- This changes three statements of 0.1.73. A refused run still writes nothing anywhere, except this status file when the copy's sentinel and the private bucket's own marker were both found right first; a run stopped by a var that cannot be used still makes no call at all. The walk never copies, marks or counts anything under `r2-check/`; only the self-test copies its own file there. Restore on request is the only write to a live bucket outside `r2-check/`.
- Restore requests under `r2-check/` are accepted only for the self-test's own file of that side with a real date; the install markers and the status file can never be restored or overwritten. The Worker deletes a test file from a live bucket only while it is byte for byte the file it wrote.
- A run copies about one file fewer by default (the status file costs two calls), and up to four fewer in the few runs a day the test has work in.

## 0.1.76 (2026-11-28)

- Optional `STRIPE_PRICE_ID_YEARLY`: with it, the plan is also sold yearly at $70 a year beside $7 a month. Without it the site sells the monthly price only, as before; the differences that remain are listed in the README.
- The Subscribe page offers Yearly (2 months free, chosen first) or Monthly above the payment form, and the checkout is made with the chosen plan's own configured price. Switching plans takes the old payment form away at once, and a payment that just completed leads to the Account page.
- The Account page shows the subscription's own plan, read back from Stripe with every notice (migration 0027). A subscription keeps its plan when the yearly price setting is removed or changed.
- The trial card and the removal warning mails name both prices when the yearly price is sold.
- The start-up check also looks at what each configured price is. A price that is not 7.00 USD a month (or 70.00 USD a year), or is archived, never stops the site: a wrong monthly price makes no new checkout, a wrong or missing yearly price sells the monthly price only, each with one line in the log.
- Reusing the open checkout no longer counts toward the hourly limit of new checkouts.

## 0.1.75 (2026-11-28)

- Download all my data: a download that is stopped, because the browser took nothing for five minutes or the download ran past its longest time, now always ends with an error. Before, a read arriving at that moment could end the download cleanly, so a cut-short file could look whole.
- Tests: the large files of the data download are compared byte for byte in one loop, so these tests no longer cross their time limit on a busy machine.
- Tests: the cPanel script's tests end the whole Bash tree and remove its temporary folder on every way out, say plainly when a run went past its budget, and have a budget per group measured on a quiet machine. `DP_CPANEL_TEST_BUDGET_MS` caps each group's budget for a quick local run.
- Tests: the install.sh FILE_STORE parsing test has a budget for its fifteen Bash starts.

## 0.1.74 (2026-11-28)

- `npm run measure:db` (`scripts/measure-db.ts`) fills fresh test databases with made-up accounts at several sizes and measures each twice: as the app would leave it, which is the headline since the app never runs VACUUM, and after a VACUUM.
- It reports bytes per workspace, per table and per index, the fixed overhead, and a projection to 50,000 workspaces against a 10 GB database, including what deleted accounts leave in the audit record and the tables that grow with time at 12 and 36 months (extrapolated).
- Its light, typical and heavy account profiles, or your own JSON file, are written-down assumptions tied to the app's session and billing rules, not measurements of customers. `--churn` deletes and re-adds tours before the count.
- A local write rate is reported and labelled as not predicting any other database. The script is not part of the cPanel package or the container image.

## 0.1.73 (2026-11-28)

- A safety copy of the files on Cloudflare: a second, separate Worker in `safety/`, with its own configuration (`safety/wrangler.jsonc`, placeholder names; each install's own copy is `safety/wrangler.deploy.jsonc`, ignored by Git) and an hourly timer. It has no address and answers every request with an empty 404. Each run copies every object of the two live buckets that the copy bucket does not hold yet to `private/<key>` or `public/<key>`, streamed, with its content type and cache line and a record of the source's etag and size. It never overwrites a copy: a source changed under the same key is counted as `changedKept` and the first copy stays. A copy whose live object is gone gets an empty marker `missing/<side>/<key>`, removed when the object is back, and the copy and then its marker are deleted once the marker is as old as `SAFETY_RETENTION_DAYS` (30 by default, at least 1).
- Before anything else each run checks, with reads only, that its bindings are this install's buckets: the copy bucket's sentinel `state/safety-copy-bucket.txt` and each live bucket's install marker `r2-check/safety-<role>.txt` must all name the same install id, chosen at setup, and no live bucket may hold the sentinel. Otherwise, as with a var that cannot be used, the run logs `misconfigured` with the reason and writes nothing anywhere. Nothing under `r2-check/` is ever copied.
- Three guards: a live bucket that lists nothing while the copy holds that side marks, expires and removes nothing on that side. Each side has a daily allowance of new markers and of expiries, the larger of `SAFETY_MIN_NEW_MISSING` (10 by default) and `SAFETY_MAX_NEW_MISSING_PERCENT` (20 by default) percent of its copies. And a cap: the markers on a side plus the copies expired since its last release, those a release made left out, may be at most the larger of that floor and `SAFETY_MAX_MARKED_PERCENT` (25 by default) percent of its copies; a side over the cap expires nothing. A batch that would go over either holds the side. The hold, the count against the cap and the last release live in `hold/<side>.json`, outside the state. On the UTC date `SAFETY_ALLOW_MASS_MISSING` names, each held side is released once, in one write, for `SAFETY_RELEASE_COUNT` new markers or the hold's candidates plus the day's allowance, whichever is smaller; more than that holds it again. A side object removed by hand while the state says it was written holds its side, reported as `side-object-missing`, until a dated release. Held and empty sides, and a missing or damaged state, are reported under `suspicious`; after a lost state no side expires anything until a whole pass of it has finished.
- Restore on request, the only write to a live bucket: an empty object `restore/<side>/<key>` in the copy bucket makes the next run write the copy back to that side's live bucket if the key is absent there, and leave a small JSON result in `restored/<side>/<key>` (`restored`, `skipped` or `not-in-copy`). Every request is checked with the app's own key rule; one that fails it is removed and counted as a failure, and nothing else is touched. A request whose third try fails gets a `failed` result and is removed; a result already `restored` is never overwritten. The private side only ever goes back to the private bucket and the public side to the public one.
- Every run makes at most `SAFETY_CALL_BUDGET` storage calls (40 by default, 40 to 900) and carries on where the last one stopped; it saves its position about every ten calls, and counts the markers and expiries it is about to make before it makes them, so a run stopped from outside loses little and never goes past an allowance. A lease in `state/run.json`, taken, saved and released with conditional writes, keeps two runs from working at once, and every step can be repeated without harm. Each run logs one line of counts, kept as `state/last-run.json`, which names keys only for the first five failures; a write or delete the storage refuses, such as one under a bucket lock, is a counted failure and never stops the run.
- The Cloudflare runbook has a new section, "A safety copy of the files": the three bindings, the copy bucket and its 30-day lock on `private/` and `public/`, deploying, reading the last run, restoring a file, the guards and the hold, how long a deleted file stays in the copy, what it does not cover; every command in it is marked Unconfirmed. The README points to it. `npm run test:cf` also runs the new tests (`vitest.safety.config.ts`, `safety/test/`). No change to the app, its routes or its database.

## 0.1.72 (2026-11-27)

- The Images and GIFs pages can delete several items at once. Each row starts with a checkbox, named "Select <title>" for a screen reader, and above the list one checkbox, "Select all <n> shown", selects exactly the items on the page, never those still behind "Show more" (they arrive unselected); it shows a mixed state while some are selected. While anything is selected a bar above the list shows "<n> selected", "Clear" and a red "Delete selected"; the count is said politely. The bar keeps its place above the list while nothing is selected (invisible, inert and unread then), so ticking a row never moves the rows. The selection lives only in the page: Clear, a reload, and the list read again after a delete in "More" that worked clear it; a delete in "More" that failed leaves it as it was. A list that repeats an id shows it once.
- "Delete selected" asks first in an in-page question like the single delete's ("Delete 3 images?" or "Delete 1 GIF?", "Keep them" or "Keep it", "Delete 3 images" or "Delete 1 GIF"), with no title in it, then deletes the items one after another through the same `DELETE /api/v1/media/<id>`, never two at once, each handled as the single delete handles it (cleanup_pending sent again within the same limits, a 404 with the error `not_found` from this app counted as deleted, an item that once answered cleanup_pending counted as deleted whatever a resend answers, a lost answer decided by the item itself); the first refusal, or failure that lasts, stops the run. The question shows "Deleting 2 of 3…" while it runs and cannot start a second run. However it ends, the list is read again, the question closes and one sentence says how it went ("3 images deleted."; "2 of 3 images deleted. The rest are still here.", "The image was not deleted." or "No images were deleted.", each with the failure's sentence; "The change was made, but the list could not be loaded again." only when something was deleted); the items deleted leave the selection, and those not deleted stay listed and selected.
- Every delete question on the two pages, the single delete's included, ends with a red line with a warning sign drawn by the stylesheet: "There are no backups of this data, and its removal is permanent." It replaces the single delete's "This cannot be undone.", and so does the Storage page's question about an image or a GIF (its tour question is unchanged). The single delete changed in two more respects, on the Storage page too: only a 404 with the error `not_found` from this app counts as deleted (any other 404 is a failure, as it already was when the item itself was asked after a lost answer), and once a send answered cleanup_pending the item counts as deleted whatever a resend answers, with no question to the item after a lost resend. A delete in "More" that worked but whose list could not be read again takes its item out of the selection; when the bar goes idle with the focus on one of its buttons, the focus moves to "Select all <n> shown".
- No route, database, storage or API description change: the pages add no request of their own beyond the item's delete and, after a lost answer, the item's read, as before. New tests in `test/dash-media.test.ts` and `test/node-dash-media.test.ts` (which writes static samples of the Images page only with `MULTI_DELETE_SAMPLES=1`); the test document turns a checkbox over on a click.
## 0.1.71 (2026-11-27)

- The Node site can keep its files in two Cloudflare R2 buckets instead of the data folder, with `FILE_STORE=r2` and five settings, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PRIVATE_BUCKET` and `R2_PUBLIC_BUCKET`. The store talks to R2's S3 API with requests the site signs itself, with no new package. Drafts, shared images and clips and restricted tours' pictures go to the private bucket; only public tours' pictures go to the public one: the public bucket's store refuses any other key, the private one refuses public pictures, and the site refuses one bucket for both. Without `FILE_STORE`, or with `disk`, nothing changes. A half-filled set or a value of the wrong shape stops the start with one line that names the setting and never its value when `FILE_STORE=r2`; while the files are on disk the site runs and says that line at its start. It never closes the admin commands that touch no file. The secret is never logged, answered or written to a file.
- Each bucket carries a role marker that `r2-check` writes and checks; with `FILE_STORE=r2` the site checks both at its start and stops on a missing marker or swapped bucket names, but starts when R2 does not answer just then. `billing-sweep` checks them too before it may remove anything.
- Two new admin commands: `r2-check` marks each bucket with its role, then writes, reads back and deletes one probe file in each; `files-copy --from disk --to r2` and the reverse copy every file with its type and cache line, check each copy by size and SHA-256, name any file that can never be copied, show what each side holds by key prefix, and print counts only. It counts replaced files apart from new ones, never ends Done while the public bucket holds pictures the data folder does not or a data folder lacks its folders, and removes nothing at the destination unless `--remove-extra --expect-extra <n>` is given with the number of extra files a dry run shows. It runs only with `--app-is-stopped` (or as a dry run), only once both buckets are marked, and never to the side `FILE_STORE` serves from.
- With `FILE_STORE=r2`, `cpanel.sh backup`, the backup of `update` and `status` say that the files are on R2 and not in the backup, and `update` refuses a version before 0.1.71; `install.sh backup` and `status` say the same, and `install.sh` takes the six settings out of its caller's shell. The cPanel startup file refuses a settings file that holds `FILE_STORE` more than once, or an R2 setting more than once with `FILE_STORE=r2`; while the files are on disk such an R2 setting is left out and said. No change to the database, to any route, to any page or to the Cloudflare version.

## 0.1.70 (2026-11-27)

- Every sign-in page (the sign-in page, the sign-in link page and the invite page), every dashboard page (Images, GIFs, Tours, Storage, Connections, Account, Admin, the email-change page, the billing pages and the terms screen) and the API documentation end with one small muted line, "Mythicshot <version> · Source code", with the running version; only "Source code" is a link, a plain one with no script (no opener, no referrer). While a dashboard question is open the line is inert and hidden from screen readers, with the rest of the page. On the documentation page it is a second line in its footer, below the sentence it had. The pages viewers of a tour, image or clip see (a tour, the player, the shared image and clip pages, their gates and not-found pages) are left byte for byte as they were.
- New optional setting `SOURCE_URL` (both targets): the `https://` address the link leads to, the product's own repository when unset or empty. It must be a strict https address of at most 300 characters. Any other value stops the start on Node, and on Cloudflare answers 500 `misconfigured` on every path, with one line that names the setting and never the value; the Node admin command shows no page and still runs with such a value. The tunnel stack passes it on, and install.sh takes a SOURCE_URL left in the shell out of the environment, as it does the home page's setting, and `npm run setup:cloudflare -- update` keeps it; on a tunnel install set up before 0.1.70, run `sudo bash install.sh install` once before it takes effect.
- The line adds no database or storage call. New tests: `test/source-link.test.ts` on both targets and `test/node-source-link.test.ts` (which writes static samples of the sign-in and Tours pages only with `SOURCE_LINK_SAMPLES=1`); the page tests that check a page names no other site read the page without this line.

## 0.1.69 (2026-11-27)

- The licence (LICENSE) and the notices (THIRD-PARTY-NOTICES.md) go with every package, unchanged: the cPanel archive holds both, `cpanel.sh` copies them into the app folder on install and update and keeps them in each backup, and the container image holds both in `/app`. An archive without them is refused; an update from an earlier version that lacks them, and its way back, keep working. The licence test pins LICENSE by its hash instead of allowing its publisher's hosts.
- The hosting guides no longer say the software is not public: they say there is no published image or archive yet and that you need a copy of this repository. No change to behaviour, the database or any route.

## 0.1.68 (2026-11-27)

- The platform is now licensed under the GNU Affero General Public License, version 3 or later. The licence file holds the licence text and the README says so. No change to behaviour, the database or any route.

## 0.1.67 (2026-11-26)

- The sample names in the tests and in the install scripts' tests are neutral, and the rate test uses another private address. No change to behaviour, the database or any route.

## 0.1.66 (2026-11-26)

- The low storage mail, the platform's first designed mail. A workspace with an allowance gets one mail when it uses 80% of it ("Your Mythicshot storage is 81% full", the percent rounded down, never 100) and one when it uses all of it ("Your Mythicshot storage is full"), in the approved words, at its own account's address, the one the removal warnings use. A workspace that goes from under 80% straight to 100% or more gets only the full one. Neither comes again until the workspace uses less than 70% of its allowance; then both are armed again. No mail without an allowance (or with one of 0), for a read-only workspace (a trial that is over, an ended subscription), or for an account that is disabled or being removed. Each mail holds its own workspace's name, numbers and address alone.
- It is checked after the answer of each request that changes what a workspace uses (a finished upload, image or clip; a deleted tour, image or clip; removed chapters; an admin's new allowance), in work handed to the target, so a request never waits on it or fails because of it, and a site without mail makes no call for it. Each mail is claimed before it is sent, recorded once the mail server took it (under a digest of the address, never the address), with the audit row `storage_mail_sent` (ids and the stage only), never sent twice for one crossing, and tried again later when mail is off or the mail server refused it. A mail handed to the mail server and then failed, or a claim left by a stop of the server, is not sent again for that filling-up: the sweep lists such workspaces on every run once the claim is an hour old, and `storage-sweep --clear-claim <workspace id>` clears one (audited as `storage_mail_claim_cleared`, ids and the count only). The claim itself writes nothing, and nothing is sent, once the workspace is gone or its removal has started, and an 80% claim is refused once the full mail of that filling-up is claimed or sent.
- The admin command `storage-sweep` (with `--dry-run`, or `--clear-claim <workspace id>`), to be run daily with or without billing, sends what the requests did not, and arms the mails again for workspaces below 70%, at most 50 mails a run. On the Worker target the same sweep runs in the scheduled handler beside the billing sweep; it is not wired to any trigger, and it sends nothing there, since a Worker sends no mail in this version.
- A mail can carry an HTML part: the SMTP client then sends multipart/alternative, the plain text first, with the HTML's pictures in a multipart/related part under their Content-IDs, and the mail thread carries both. A mail without an HTML part goes out byte for byte as before. The designed mail is built of tables with inline styles, at most 520 pixels wide, in the brand's light colours, with Manrope first and then the system's fonts; its logo is the mark and the wordmark carried inside the mail (the mark as a new 90-pixel PNG, `src/brand-files/mythicshot-mark-mail.png`, made by `scripts/build-icons.ts` from the small mark): no remote picture, font, script or tracking. The line about a subscription is shown only to a trial on a site with billing whose allowance is below 5 GB.
- New optional setting `MAIL_FOOTER` (Node): one line at the foot of the designed mail, such as the company that runs the site, shown only when set. The tunnel stack passes it on.
- Migration 0026 adds `storage_mail`, the record of the mails of a workspace's present fill-up. It is additive, and 0023 stays unused. An account's delete removes its rows.
- The README has a new section, "The low storage mail", and the setting; the Docker runbook lists the new audit event. New tests: `test/storage-mail.test.ts` on both targets (the two lines and the re-arm, the rounding, no allowance, mail off and on, a refusal, a mail handed over and then failed, two checks at once, two workspaces, the account it goes to, disabled, removed and read-only workspaces, the words of a trial, a subscription and a site without billing, no address for links, a hostile workspace name, the HTML, the footer, the sweep and its budget, and requests whose mailer rejects, throws or never answers), `test/node-smtp-html.test.ts`, `test/node-migration-0026.test.ts`, `test/node-storage-sweep-command.test.ts`, `test/node-storage-mail-samples.test.ts` (which writes its samples only with `STORAGE_MAIL_SAMPLES=1`), and additions to the isolation, schema, budget, admin API and settings suites.

## 0.1.65 (2026-11-24)

- A connection can end itself: `DELETE /api/v1/token`, sent with the token alone, revokes exactly the token that sent it and nothing else, so an app that disconnects ends its connection on the site too. It answers on the app and the tours address, works whatever the workspace's billing state or the site's terms, and is in the audit record as `token_ended_itself`.
- Only a connection made by signing in from the app can end itself. A token made at setup is shared by everything set up with it, so it answers `409 not_a_connection` and keeps working.
- Connections: after "Use a different account", signing in lands back on Connections with the code already filled in and looked up, in the same browser and while the code still works. The question still has to be answered by hand. This is remembered in the browser only: nothing is added to the sign-in link or kept on the server.
- `token` became a reserved username. No change to the database.

## 0.1.64 (2026-11-24)

- Connections: the question asked before a computer is connected names the account. It reads "Connect <computer> to the workspace <workspace>? You are signed in as <email>.", with the signed-in account's own workspace and address. A part the page does not have is left out.
- Connections: "Use a different account" under the question's buttons signs this browser out, and nothing else, and opens the sign-in page. The code is neither confirmed nor refused, so it still works for the account that signs in next, until it runs out. After signing in, open Connections and type the code again.
- In a tab left open from another sign-in, "Use a different account" loads the page again, so it shows the account that is signed in now.
- No change to the database or to any other route.

## 0.1.63 (2026-11-24)

- `GET /api/v1/me` also answers `workspace_id`, the caller's own workspace, and `account_id`, the account the token or session belongs to, or `null` when no account is recorded for the token. Both describe only the caller's own credential. Mythicshot uses them to tell signed-in accounts apart.
- Migration 0025 adds `api_token.user_id` (it may be empty) and fills it for connected computers' tokens from the record written when each was collected, only when every such record names one same account that still belongs to the token's workspace. Tokens made from now on record their account. 0023 stays unused.
- Nothing else reads the new column, and it takes no part in deciding what a token may do.

## 0.1.62 (2026-11-24)

- Removal after a trial or an ended subscription, with billing on only (a site without the Stripe settings is unchanged in every answer). Links come down: a trial's published tours, shared images and clips answer visitors exactly as unpublished ones from the moment it ends, an ended subscription's 30 days after it ended, decided on every request in the lookup each public route already makes, so no call is added; nothing is changed or deleted, and a subscription makes them answer again at once.
- The removal day is the first full UTC day after the 90 days. Three warning mails go to the account's own address 30, 7 and 1 days before it, in the approved words with the sentence about downloading everything first; each is recorded once the mail server took it (under a digest of the address), never sent twice for the same day, and tried again at the next sweep when mail is off or the server refused it. A late mail names a later day, and the removal never comes before a day a mail named. A changed address, or a new end of the subscription, starts the warnings over. The dashboard shows the same day, in UTC.
- Removal itself is off unless the new setting `BILLING_REMOVAL=on` is present. With it, a workspace is removed only when every rule in the README's list holds at that moment: on the clock (never exempt, the admin's, an existing account, one with an allowance set by hand, or the site's own), its day come, all three warnings accepted (the first at least 29 days and the last at least 20 hours before), its address unchanged, Stripe saying definitely that the subscription ended and every checkout expired, no export in progress, and at most 5 removals a run and 20 a day. It disables the account and records the removal in one guarded step, then removes everything with an admin's delete's own steps; stopped half-way it leaves nothing reachable and is finished by the next sweep. Every step is in the audit record, ids and counts only.
- The sweep runs from the admin command `billing-sweep` (with `--dry-run`, which lists what it would remove and changes nothing), to be run daily; the README shows a daily entry for the server's crontab, and no timer runs inside the app. On the Worker target the same sweep is a scheduled handler within one invocation's budget, written and tested but not wired to any trigger.
- An admin can undo a delete that has removed nothing yet (`POST /api/v1/admin/accounts/<id>/undo-removal`, recorded as `account_removal_undone`), as when Stripe never answered the delete's cancel: the account stays disabled and can be enabled again. The Admin page has no button for it yet.
- Migration 0024 adds `billing_warning`, the record of the warning mails, and `account_removal.work_started_at`, the mark a removal gets before it removes anything. It is additive, and 0023 is left free.
- After the security review, before removal is ever switched on: any subscription on record that is not definitely over (`unpaid`, `paused`, `incomplete`, as well as live ones for an admin's delete) is cancelled at Stripe before anything of the workspace goes, by the sweep and by an admin's delete alike, and nothing goes until Stripe answers `canceled`. Before every pass of a sweep's removal the workspace is read again and Stripe asked again: a subscription that went live, a checkout made after the start or still open, or a workspace that left the clock stops the removal for good before anything is cancelled or deleted (`billing_removal_stopped`, a billing problem for the admin); Subscribe is refused while a removal is recorded, also when the removal began while Stripe was making the checkout. An undo that lands while a removal or a delete asks Stripe is honoured. Migration 0024 also adds `account_removal.stopped_at`.
- A subscription whose first payment never completed (`incomplete_expired`) is no longer an ended subscription: the workspace stays on its trial, with the trial's allowance, writes, links, mails and removal day. This changes the read-only rule of 0.1.57 for that case, on purpose.
- The sweep: one at a time (a second exits at once), at most 50 warning mails a run (those due longest first), the ids of workspaces with an unconfirmed warning in its summary and `billing-sweep --clear-claim <workspace id>` to clear one (audited), nothing removed when the server's clock and Stripe's differ by more than an hour, old checkout records cleared, a dry run that writes nothing at all, and a line in the dry run when pictures come from a public bucket (whose pictures stay reachable when links come down; documented). A workspace with more than one account is on no clock. An undo of a sweep's removal clears its warnings. An ended workspace with an allowance set by hand shows no removal dates.
- The ended subscription's 7-day mail now reads "On <date> your tours, images and clips are removed." (approved by the owner on 2026-11-24: its links came down earlier); the trial's is unchanged.
- The Stripe client also returns each answer's Date header, and sends a GET's fields as its query.
- After the second security review: a checkout record is never cleared on its age. The sweep asks Stripe about each (at most 10 a run): one confirmed expired is cleared; one Stripe says was paid but never linked holds the removal for good, is linked as its notice would have and is a billing problem (`billing_checkout_paid_unlinked`); the publish housekeeping no longer clears checkout records at all (the 0.1.58 behaviour is gone, on purpose). An `incomplete` subscription holds the sweep (never cancelled). A removal the sweep stopped can be undone even after files went, answering how many were removed. After a cancel for a removal or a delete, the subscription's open invoices are voided (to be checked against a Stripe sandbox). The sweep renews its lock as it goes.
- With 0.1.60 merged: the notices say where everything can be downloaded, with "Account page" a link to the "Download all my data" card, and the mails' download link points there too (`/account#h-data`). A download in progress holds a removal, asked before the start and before every pass; the download requests refuse with `409 deleting` while a removal is recorded; a download's leftover record goes with the workspace. The trial notice names the removal day ("On <date> your content is permanently removed unless you subscribe. You can download everything from your Account page.", approved by the owner), as every notice and mail states the policy's date whatever `BILLING_REMOVAL` says.
- After the third security review: a checkout record Stripe says was paid for the subscription already on the workspace's record is settled and cleared, not held (former subscribers who paid through Subscribe are removed on their day, with no false billing problem); `billing_checkout_paid_unlinked` is recorded once per checkout; a download holds a removal for at most 24 hours from the first hold, then only while one is being sent; the sweep renews its lock between the passes of one removal. Migration 0024 also adds `stripe_checkout.paid_noted_at` and `billing_warning.export_hold_since`.
- The README has new sections, "Removal after 90 days" and "The billing sweep", and the setting; the container runbook lists the new audit events. New tests: `test/billing-removal.test.ts` on both targets (the clock against its SQL, the six mails' exact words and dates, late and failed mails, removal on its day, a workspace that subscribes on its last day, a clock that goes back or jumps ahead, an interrupted removal, Stripe's answers at the last check, checkouts, caps, the dry run, the setting unset, billing off, every exempt kind, links down byte for byte, the dashboard's dates, undoing a delete, and the Worker's sweep), `test/node-billing-sweep-command.test.ts`, `test/node-migration-0024.test.ts`, and additions to the isolation, host, API description, contract and budget suites.

## 0.1.61 (2026-11-24)

- The Subscribe page shows Stripe's payment form in a centred card, at most 480 pixels wide, with the page's border and rounded corners, once the form has loaded. Before it loads, and when it cannot load, there is no card. No wording, route or Stripe call changes. The form's own colours are set in Stripe's Branding settings (Checkout styling: background and button), which is where a dark form comes from.

## 0.1.60 (2026-11-23)

- Download all my data: the Account page has a new card, in every billing state and whether billing is on or off, read-only workspaces included, and whether or not the account has agreed to the site's current terms (a disabled account cannot sign in, so it cannot download), with the approved wording and a Download button. It gives one zip file, `mythicshot-data.zip`, with every tour (a folder with its pictures, its logo, its chapters, steps and settings as `tour.json`, and `index.html`, the tour's draft as a click-through page that opens from disk with no server and no network), every shared image and clip as its own file, and `README.txt` and `account.json`, which list each tour, image and clip with its title, dates, whether it is published, who may view it and its size, and the account's email address, username and workspace. Nothing of another account or workspace, and no token, session, key or audit record.
- Three requests, a browser session's alone (never a token or a connected computer): `POST /api/v1/account/data`, with the dashboard's anti-forgery header, answers a one-use address good for a minute; `GET /api/v1/account/data/<ticket>` claims the address first, then sends the zip as a stream, written file by file from the private store as the browser takes it, each tour's page built only when it is reached, stored without compression, with ZIP64 where a size or count needs it; an address that cannot be followed answers the dashboard's failure sentence as plain text, never a file, and a HEAD uses none. `GET /api/v1/account/data` says whether a download is still going, so the button stays disabled until it ends. One download per workspace at a time, 5 asks an hour per workspace (`429 rate_limited`), one audit row, `data_exported`, for each download started, and a download stopped after 5 minutes with nothing taken or 6 hours in all. The three are left out of the API description as the Account page's own. The links in the lists are full addresses from the settings.
- The zip is never held whole: every row comes from one statement, and every file is read by the key its own row names. On Cloudflare every stored file is one of the request's 40 calls, so a download there holds at most 35 stored files (a step picture, a logo, or a 2,000,000-byte part of an image or clip), and a larger workspace is refused with `409 too_large_to_export` before any byte is sent. The Node server has no such limit.
- The tour player also takes "." as its picture base, for a page opened from disk, with pictures named `pictures/<name>.png` or `.jpg` beside it; nothing else changes for published pages.
- The README has a new section, "Download all my data", and the Docker runbook lists the new audit event. New tests: the zip writer read back by a reader written apart from it (`test/zip.test.ts`, `test/zip-reader.ts`), the download's contents, names, pages, refusals, one-at-a-time rule, rate limit, read-only workspace and limit on both targets (`test/export.test.ts`), the Account page's card, and the routes in the isolation, terms-gate, host, budget and API-description suites; on the Node server, a download larger than a Worker could send, and the zip unpacked by the unzip programs the system ships (`test/node-export.test.ts`).

## 0.1.59 (2026-11-23)

- Billing: Subscribe works with Stripe's real answers. An embedded checkout's client secret is about 468 characters and holds percent-encoded bytes, which 0.1.58 refused (and so answered `502 stripe_unavailable`), found in the owner's first sandbox run. The check now takes any printable ASCII up to 2,048 characters but control characters, spaces, quotes, angle brackets and backslashes, at create and when an open checkout is offered again; the secret is still only ever handed, JSON-encoded, to the workspace's own session.
- An answer of Stripe refused for its shape now writes one audit row, `billing_answer_refused`, naming the call and the field and never the value, and counts among the admin summary's `billing_problems`.
- The site asks Stripe once for the configured price with the configured key (at the Node server's start, on a Worker's first request): a price Stripe says does not exist stops the start, naming STRIPE_PRICE_ID and STRIPE_API_KEY; a key that may not read prices does not, and the admin summary's new `billing_price` says it could not be checked. The README recommends Prices: read for the key.
- The local exception is for exactly localhost and 127.0.0.1: the IPv6 loopback address could never be configured as the site's address, and is gone from the docs and the rule.
- The tests' fake Stripe now answers in the shapes the sandbox did (66-character checkout ids, 468-character secrets, real-looking subscription, customer, invoice and event ids, embedded and Managed Payments fields), and new tests pin the sandbox's order of notices at a payment and a portal cancellation that sets cancel_at with the flag false.

## 0.1.58 (2026-11-23)

- Billing, before it is switched on anywhere (it stays off without the Stripe settings, exactly as in 0.1.57): a notice of a subscription not linked to a workspace is held back only while it may really be one a checkout will link (made in the last 2 hours, and for an unknown customer only with a checkout of the site made before it that had not expired more than 10 minutes earlier); every other one, such as the notice of a subscription cancelled by an account's delete, is taken at once.
- A checkout now lives from 32 to 33 minutes (the start of its minute plus 33), never at or under Stripe's 30-minute minimum, with one idempotency key per minute.
- Deleting an account records the delete first, so the account cannot be enabled meanwhile, then cancels the workspace's subscription and closes every checkout of it that has not expired; one that turns out paid has its subscription cancelled too. Without Stripe's definite answer nothing is deleted. Disabling an account still cancels nothing, by the owner's decision: a disable can be undone.
- The settings: some but not all of the four Stripe settings now stop the start, naming the missing ones (none is still off), and the two keys must be of one mode, both test or both live. For a run on one's own computer against a Stripe sandbox, an address of exactly localhost or 127.0.0.1 over http is taken for Stripe's return addresses when both keys are test keys; nothing else is relaxed.
- A stale subscription is read back from Stripe at most once a minute per workspace, keeping the last outcome in between; one Stripe confirms live with an old period end is trusted for a day, with one audit row, `billing_stale_confirmed`. Reads of the billing state are counted too, 600 an hour per workspace. Migration 0022 adds the three columns this needs; it is additive.
- The record of checkouts is cleared 7 days after each expired, by the workspace's own housekeeping. A paid checkout that named a workspace's checkout but not its reference or customer is now among the admin summary's `billing_problems`.
- The README and the Docker runbook describe the changes. New tests: `test/billing-round3.test.ts`, `test/node-migration-0022.test.ts`, and the earlier billing tests brought to the new rules.

## 0.1.57 (2026-11-23)

- Optional billing, with Stripe: a site that has all four settings `STRIPE_API_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID` and `STRIPE_PUBLISHABLE_KEY` sells one plan, Mythicshot Essentials. Without them nothing changes: no billing route exists, no screen mentions it and no limit applies. A setting of the wrong shape stops the start with a line that names it and never its value.
- With billing on, a workspace made while billing is on has a 100 MB trial for 90 days, a subscribed one 5 GiB; an ended subscription or a trial past 90 days is read-only, and an upload, a publish, a rename or a change that widens who may view is refused with `402 subscription_ended`. Every workspace made while billing is off is exempt, as is the admin's own, and so is one with an admin-set allowance that never had a subscription; a live subscription wins over every exemption. Nothing is unpublished, mailed or removed yet: that comes in the next version.
- Every write of Stripe's state is conditional on the record being as the handler read it, so two notices racing can never leave a dead subscription live; a live status unconfirmed for more than 3 days past its period is read back before it is trusted. A stored checkout is replaced only once Stripe confirms it expired, every checkout the site made is recorded so a paid one always finds its workspace, and the admin's summary counts the billing problems to look at. Deleting an account cancels its subscription at Stripe first. Billing needs the site's own https address and counts its requests to Stripe per workspace.
- Migration 0021 adds the subscription's state to the workspace (the Stripe customer and subscription, the status, the end of the paid period, when it is set to end and when it ended, the checkout waiting to be paid, and whether it is on the trial clock), `stripe_checkout`, every checkout the site made, and `stripe_event`, the notices already taken. It is additive, and a workspace any build without billing makes stays off the trial clock.
- Subscribe opens Stripe's embedded checkout on the dashboard's new Subscribe page; the checkout's id is stored against the workspace before the page gets it, and a second press while one is open gets the same checkout. Manage subscription opens Stripe's customer portal. The listener, `POST /api/v1/billing/webhook`, checks Stripe's signature by hand, takes each notice once, matches a workspace only by ids the site stored, and reads the subscription back from Stripe before storing anything.
- The dashboard shows the approved notices, the Billing section of the Account page and the page Stripe sends a person back to. The Subscribe page is the only page whose Content-Security-Policy allows Stripe; every other page's is unchanged.
- The API description and its error guide document `subscription_ended`; the billing routes are the dashboard's and Stripe's own and are listed as left out. The README has a new section, "Billing (optional)", the Docker runbook lists the new audit events, and the settings pass through the tunnel stack and the cPanel startup file. New tests cover the settings switch, every state's allowance and refusal, the checkout's parameters, the signature, repeated, out-of-order and mismatched notices, the policy of every page, and billing in the isolation, terms-gate, host and budget suites.

## 0.1.56 (2026-11-23)

- A tour now has at most 400 chapters, the most a change of its chapters lists (and a tour with more could never be published, since every chapter has a step). An upload of a new chapter into a tour that has 400 is refused at its create with `409 too_many_chapters`, before any picture is sent, and at its commit when another upload into the same tour, started beside it, got there first; then nothing changes and the upload stays open to be cancelled. A replace and a new tour are not held to it. A tour that got more than 400 chapters before this version is brought down to 400 by one change that removes the rest (the Chapters box's "Save changes" with them marked), which was already taken; from then on it takes any change. The dashboard's wording is unchanged.
- A chapter's upload time always belongs to the pictures it holds now. A version before 0.1.55 run on the updated database (the way back an update keeps) replaced a chapter without knowing `uploaded_at`, so the time of the pictures it replaced stayed. Migration 0020 adds one trigger that empties that same row's `uploaded_at` whenever its revision changes, which only a replace does; this version dates its own replaces in a later statement of the same batch. So after this update, a replace made by any earlier version, 0.1.55 included (it writes its time in the same statement as the revision, and the trigger empties it), leaves the chapter with no upload date until 0.1.56 or later replaces it again; it shows no date, as one whose time is not known. The migration changes no row when it runs, so a time an older version already left behind stays, and going back needs nothing. A commit on a database before migration 0019 still works without the time.
- The API description, the error guide and the README describe both. New tests: the cap at create and at commit, a tour over it brought down, and the cap counted per tour in `test/chapters.test.ts`, the API contract test and the isolation suite; the upload time after an older version's replace, and two replaces in one millisecond; migration 0020 on a site from before it; the schema test holds the trigger to its exact text.
- The container installer test (`npm run test:container`) was not run for this version: no container engine was running.

## 0.1.55 (2026-11-22)

- A tour's chapters can now be reordered and removed from the dashboard: "Chapters…" in every tour's "More" (after "Sharing…") opens the Chapters box, one row per chapter with its steps and upload date, "Move up", "Move down" and "Remove". A removed chapter is struck through and moved to the end ("Put back" undoes it), a moved one says so, the last chapter cannot be removed, and an orange caution box says how many pictures a removal deletes for good. Nothing is sent until "Save changes"; "Cancel" leaves the tour as it was. The hint under the list names "Chapters" among what "More" holds.
- Two new requests, for a token or a session: `GET /api/v1/tours/<id>/chapters` lists the chapters with each one's steps, pictures and upload time and the tour's revision; `PUT /api/v1/tours/<id>/chapters` takes the ids to keep in their new order and the revision they were read at. The change is one batch: positions numbered from 0 again, the removed chapters' steps and rows deleted, their pictures queued and deleted by the clean-up a replace uses (not while a publish of an older draft still copies from them), and the draft one version on, so a published tour shows "Changes waiting" and visitors see the change only once it is published again. The tour keeps its settings and logo whichever chapter comes first. Refused with nothing changed: a stale revision (`409 tour_changed`), an id that is not this tour's chapter (`404`, the same for another workspace's as for none), an empty list (`400 last_chapter`), an id twice and more than 400 ids. Another workspace's tour answers `404` as an unknown one does.
- A replace still being uploaded for a removed chapter, or for the first chapter before or after when another chapter becomes first, is cancelled by that change, so it can never commit with settings decided against another first chapter; its files are removed. A replace being started at that very moment answers the new `409 chapter_changed` at its create, with nothing stored.
- Migration 0019 adds `chapter.uploaded_at`, set by every commit of a new tour, a new chapter or a replace, and filled in for the chapter each tour was made with; other existing chapters have no date. It is additive, older builds never name it, and a commit on a database the migration has not reached yet still works, without the time.
- The API description, the update guide, the README and the dashboard's browser check describe the change. New tests: the routes, every refusal, files, storage and "Changes waiting", the first-chapter rule, and each interleaving with an upload, a replace and a publish on both targets (`test/chapters.test.ts`); the isolation and terms suites' cases; the box against a stand-in document and the real app; migration 0019 on a site from before it.

## 0.1.54 (2026-11-21)

- Every page of the platform now has the Mythicshot brand's look: violet-tinted neutrals, purple main buttons with white text, gold links and focus ring on dark grounds and bronze on light ones, orange caution boxes with an edge and a warning sign, teal for done, 8 px corners on buttons and fields and 12 px on cards and dialogs, pills only for tags and chips, 36 px controls in dashboard rows and 44 px in dialogs and on the sign-in pages, and a 2 px focus ring with an offset on every control. Both colour schemes follow the system. Table headers are in sentence case. Layout, wording and behaviour are unchanged: this is a restyle of the dashboard, the terms screen, the sign-in, link and invite pages, the gates of restricted tours and items, the shared image and clip pages, the setup wizard, the not-found pages, the API documentation page's own parts and the tour player's chrome.
- One token set: the brand's colours are written once, in `src/brand-tokens.ts`, with their light and dark values, and every stylesheet starts with them (`src/brand-css.ts`) and writes no colour of its own. A test fails on any colour written anywhere else in those stylesheets, and checks the contrast of every pair of colours the pages use in both schemes; the tour player's stage and cards are the one allowance.
- Text is set in Manrope, served by the site itself at `/fonts/manrope.<hash>.ttf` on every address, kept for good by its hashed address, with its licence beside it at `/fonts/manrope-OFL.txt`. Each page's Content-Security-Policy gains `font-src 'self'` after `style-src 'self'`, and nothing else of it changes. Until the font loads, the system font is used.
- The top bar and the sign-in and invite pages show the brand's small mark as SVG, `/dash/mark.svg`, which replaces `/dash/mark.png` and answers where it did (the app address), and beside it the wordmark: "MYTHICSHOT" in the brand's Cinzel, drawn as a picture, gold on dark grounds and ink on light ones (`/dash/wordmark-dark.png` and `/dash/wordmark-light.png`, three times the 153 by 24 pixels they are shown at, chosen by the system's colour scheme with a `<picture>`; its alt is "Mythicshot", which a browser shows if the picture cannot load). No font is served for the name. The mark and both pictures answer with a picture's policy, `default-src 'none'; sandbox`. `HOME_URL` works as before: the mark and the wordmark are then one link, named "Mythicshot". `scripts/build-wordmark.py` draws the pictures, the same bytes on every run.
- A browser-tab icon on every address: `/favicon.svg` and `/favicon.ico` (16, 32 and 48 pixels, made from the marks). The platform's own pages link both; the pages that show what people publish keep their markup and get `/favicon.ico` by the browser's own request.
- Tours look as they did inside the stage: nothing inside the stage changes (the picture, its frame and shadow, the missing-picture placeholder, the hotspot, the card, the always-on button and the progress bar keep 0.1.53's rules and font), and neither do the tour's accent, card style, logo or backdrop, the automatic backdrop included (still a tint of 0.1.53's two page colours). Only what surrounds the stage follows the brand: the top and bottom bars, the chapter menu, the end card's frame and the not-found page. A test holds every rule that styles the stage to 0.1.53's bytes.
- `favicon` and `fonts` are reserved usernames, as every top-level path of the app is. They are checked when an account is made only, so after updating, check on the Admin page that no account already holds either (README, "The look").
- The upgrade rehearsal lets an HTML answer's policy differ from the old build's by exactly the added `font-src 'self'`, from the old build to the new one only, and counts such answers apart.
- The Admin page's accounts table gives the account and terms columns room, so an email address no longer wraps letter by letter and the terms' date stays on one line.
- Emails are unchanged. The README, the dashboard's browser check, the rehearsal's guide and THIRD-PARTY-NOTICES.md (Manrope's licence and copyright line, and Cinzel's, as the font the wordmark is drawn with) describe the change.

## 0.1.53 (2026-11-21)

- A site can now ask everyone who signs in to agree to its terms before they use the dashboard, and keeps a record of who agreed to which version and when. A site that has published no terms asks nothing and answers every request as before.
- The operator publishes terms from a plain-text file with the server command: `terms publish <file>` (`-` reads standard input), `terms list` and `terms show <id>`, also as `cpanel.sh admin terms ...`, which now tells the command the folder it was run in so a relative file name is found there. The format is strict and has no markup (`docs/terms-example.txt`): `title:`, `version:`, up to 3 `link:` lines (strict https addresses), `main points:` with 1 to 12 bullets of at most 300 characters, and `terms:` with the full terms (headings, bullets and paragraphs, at most 200,000 bytes). Control, separator and direction characters are refused, and a file that breaks a rule is refused with one line that names the line. Publishing the same content twice is refused (its SHA-256 is unique), and of two publishes at the same moment the second gets one line and changes nothing. A stored version is served as it was published: read back, a link today's rule refuses is left out and every text is as stored, so a later, stricter rule never makes the terms unreadable. "I agree" takes its JSON body by the rule every session change's body has (labelled `application/json`). On Cloudflare the screens and the storage work, but there is no server command yet, so terms cannot be published there.
- Migration 0018 adds `terms_version` (the title, the version's label, the main points, the links, the full terms, the SHA-256 and the publish time, each version kept as published: two triggers refuse any change or delete) and `terms_agreement` (the account, the version and the time, nothing else). It is additive; an older build names neither, and going back needs nothing.
- Until a signed-in account agrees to the current version, every request made with its session answers `403 terms_required` and does nothing, the admin's too, but `GET /api/v1/terms`, `GET /api/v1/terms/agreed`, `POST /api/v1/terms/agree` and the two sign-outs. The check is read in the session's own lookup, so it costs no database call; tokens are never held and answer byte for byte as before. Every dashboard page then goes to the new terms screen, `/terms`, with "Before you start", the main points, the full terms in a box that scrolls on its own, the links, "Sign out" and "I agree"; it comes back with new terms at each account's next request. "I agree" records the version that was shown, only while it is still the current one (else `409 terms_changed` and the new version is shown), once, with the audit row `terms_agreed` (ids only).
- The Account page says "You agreed to the terms of <version> on <date>." with "Read them", which opens that version read-only at `/terms?read`; `GET /api/v1/session` gives `terms_agreed` only to an account that has agreed to one. The Admin page has a "Terms" column, shown on a site that has published terms: the version and date of an agreement to the current terms, else "Not yet", with "Agreed to <older version> on <date>" under it for an agreement to an older one. The admin API's list of accounts gives each account's `terms` (the version's label, the time and whether it is `current`, or null) and the site's `current_terms` (its label, or null). Deleting an account removes its agreements; its audit rows stay.
- The API description documents the three requests and `terms_required` once, among the answers any request can get. The README, the cPanel guide, the Docker and Cloudflare runbooks and the dashboard's browser check describe the terms.
- New tests: every route of the app is classified for the terms and every session route is proved held before agreeing and free after (`test/terms-gate.test.ts`, which fails for a new route nobody classified); the rules, the stored row and audit row, the version shown, new terms, the body and anti-forgery checks, tokens, viewers, the admin, untrusted text and account deletion (`test/terms.test.ts`); the file format (`test/terms-file.test.ts`); the pages' markup and sentences and their scripts against a stand-in document and the real app; the server command; migration 0018 on a site from before it, with terms published after the upgrade; and the isolation suite's own case for agreements.

## 0.1.52 (2026-11-21)

- The top bar of every dashboard page now starts with the product's d20 mark, left of the name "Mythicshot". The sign-in page, the page a sign-in link opens and the invite page show the mark beside the name the same way. The mark is the app's own file, `/dash/mark.png` (64 by 64 pixels, shown at 24, about 7 KB), served on the app address with the dashboard's headers and refused on the tours and img addresses like the dashboard's other files; the pages still load nothing from another site and their Content-Security-Policy is unchanged.
- A new optional setting, `HOME_URL`, names the site's home page. Set, the mark and the name are one link to it, opening in the same tab; a screen reader reads it as "Mythicshot", and it has the focus ring every link has. Unset or empty, the mark shows beside the name and neither is a link. It must be an `https://` address (`http://` only on `localhost`, a `*.localhost` name or `127.0.0.1`) with no user name or password and no `#` part, at most 300 characters. Any other value never stops the site or the admin commands: the mark and the name are no link, and the start writes one line, `home page: off, because HOME_URL is not a usable address. The site runs; the logo is not a link.` (on Cloudflare once per instance), as `DOWNLOAD_URL` does.
- The setting is passed on by the tunnel stack and its copy in `install.sh` and by the cPanel startup file, and `npm run setup:cloudflare -- update` keeps it. A tunnel install set up before 0.1.52 runs `sudo bash install.sh install` once before `HOME_URL` takes effect: `update` does not rewrite the stack file, and `install` does (it keeps the old one as a `.bak` copy). The direct stack hands the app its whole `.env` and is unchanged. `install.sh` now also takes a `HOME_URL` left in the shell it is run from out of its environment, so only `.env` supplies it. The README, the cPanel guide, the Docker and Cloudflare runbooks and the dashboard's browser check describe it.
- The pages a visitor of someone else's tour, image or clip sees (the gate pages on the tours and img addresses and the shared item pages) keep the name alone: no mark and no link.

## 0.1.51 (2026-11-21)

- Mythicshot can now choose who may view an image, a clip or a tour at the moment it first puts it online, so its share window can offer "Anyone with the link", "Only people I choose" (with their addresses) and "Only me". Changing the setting afterwards stays in the dashboard: `PUT .../access` is still for a signed-in session only, and a token is still answered `401` there.
- A shared item: the request that creates it, `POST /api/v1/media`, may carry `access` (`public`, `people` or `me`) and `viewers` (up to 200 addresses), checked as the dashboard's change checks them (`400 bad_access`, `bad_viewer` by position, `too_many_viewers`). The item's row is written with the setting in the same statement batch as its list and its audit record, so a restricted item is restricted from its first moment: nobody is served it while it is unfinished, and from its commit on only an address it may be viewed by. Its link id is kept apart from the column older versions read, as for any restricted item, and the commit hands back the real link. What cannot be restricted is refused before anything exists or is counted: `409 cannot_restrict` on a site that cannot mail, `409 too_large_to_restrict` for an item of more than 70,000,000 bytes, with the dashboard's words. When the request stated a setting, the `201` adds `access` and `viewers` (how many addresses, never one) after `part_bytes`; otherwise it is `{id, parts, part_bytes}` as before. A body that states a setting may be up to 69,632 bytes; every other body is still held to 4,096 bytes with the same `413`.
- A tour: the request that starts its FIRST publish, `POST /api/v1/tours/<id>/publish` without a `publish_id`, may carry `access` and `viewers`. The change goes at the head of the batch that records the publish, so the setting and the start of the publish are written together or not at all, before any picture is copied: a tour made restricted writes only private pictures and is never public, not for a moment, and a failure leaves its setting as it was. A publish of the public store already in progress is cancelled by it, and its pictures removed before the new one copies anything. A tour that has been published before, also one unpublished since, answers `409 already_published`; one whose setting or list was set in the dashboard answers `409 access_already_set` to a different setting and to any `viewers` list while it holds one, right or wrong, with the same answer and the same calls, so a token cannot test guesses of a list set in the dashboard. A stated list is compared with the tour's only when the same token set the setting and list at the tour's first publish and nothing has written them since, which lets a call sent again after a lost answer join its own publish; any later change made by this version or later, in the dashboard or by another token, ends that. Migration 0017 adds `tour.access_set_by` for this: the id of the token whose first publish set them, written in the same batch, and emptied by every batch of the access PUT that writes the setting or the list, so no time or audit order is involved. `access` alone, the setting the tour has, publishes it as it is set, and if the dashboard changes the setting while that request runs it answers `409 access_already_set` and publishes nothing; a site that cannot mail answers `409 cannot_restrict`. Nothing changes on any refusal. `access` or `viewers` with a `publish_id` is `400 bad_request`. A body that states a setting may be up to 66,560 bytes; every other body is still held to 1,024 bytes.
- `access: "public"` with no addresses equals leaving the fields out, and so does `null`; `viewers` with `public` or `me` is stored, as the dashboard keeps a list whatever the setting; `viewers` without `access` is refused with `400 bad_access` rather than taken as public. Every answer to a request without the fields is the same as before.
- The audit record writes the dashboard's events (`media_access_changed`, `tour_access_changed`) with the settings and the list's sizes, `by: token`, the new `at: creation` and the token's id (`token_id`, never the token), never an address.
- "Published before" needs a mark that outlives an unpublish, which nothing in the schema kept (unpublish empties the publish time and removes the live version): migration 0017 adds `tour.ever_published` (0 or 1, default 0), which unpublish sets in the batch that removes the rest of the evidence (a published tour shows it by its status and live version already) and nothing clears, and marks every tour that is published, or has a live version or a move of its pictures, at the update. A tour published and unpublished by 0.1.50 or earlier left nothing behind and counts as never published. The column is additive: an older build never names it, and going back below 0.1.51 needs nothing.
- A server before 0.1.51 ignores the fields and would put the item or tour online as public, a small tour at the first answer. So a client that sends `access` must also send `pad`, text of any content that makes the body longer than 1,024 bytes (first publish) or 4,096 bytes (item create): every version from 0.1.0 to 0.1.50 refuses such a body whole with `413` before it acts (checked in each version's code; the item route came in 0.1.19, and before it there is nothing to create); builds from before 0.1.0 (version 0.0.0) ignored a publish body of any length. 0.1.51 takes `pad` only with `access`, as text (else `400 bad_request`), counted in its limits; without `access` the old limits and their `413` stand. The version from `GET /api/v1/me` and the echoed `access` are second guards; for an item, a `201` without `access` means delete it before any part.
- Known and accepted: if removing the pictures of a publish a restricted first publish cancelled fails, those never-live public pictures (names of 128 random bits, never given out) stay until a later request of the tour or the workspace removes them; a sweep of such orphans is future work. A tour unpublished before migration 0017 counts as never published, and a token may restrict a never-published tour that the dashboard left or set as public; both only allow restricting. A change to a tour's viewer list made by a version before 0.1.51 running on a database that 0.1.51 has migrated does not end that comparison, so the token that set the list at the tour's first publish could then test guesses of that change, as long as that first publish never finished: do not run an older version against a migrated database while such a publish is unfinished, and after going back to an older version and forward again, save each unpublished restricted tour's setting once in the dashboard, which ends the comparison.
- The API description, the README and the guide "Upload and publish a tour" describe the new fields, `pad` and the refusals.
- New tests (`test/create-access.test.ts`, both targets): a restricted item and a restricted first publish serve nothing to anyone without access at any step, on every address role, with an older build's lookups too; every refusal changes nothing; the audit records; the call budget with 200 addresses of 254 characters. The isolation suite gains the fields on another workspace's tours (and proves the same bodies are taken on the caller's own tour) and in a create. The backfill of 0017 runs on both targets (`test/ever-published.test.ts`).

## 0.1.50 (2026-11-21)

This version changes no answer of the site: only `install.sh`, its tests and the guides change.

- Docker on Debian: `install.sh` can now set up the optional third address, for shared images and clips. On a first install give `--img-domain=img.example.com` beside `--app-domain`; on an install with two addresses add one line, `IMG_HOST=img.example.com`, to `/opt/demo-platform/.env` by hand and run `sudo bash install.sh install`. The script adds the name to the Caddyfile (Caddy then gets a certificate for it on the direct route, or answers it behind a tunnel, where it needs a third published application), and after the start asks all three addresses for `/healthz`; the run fails when one answers in a wrong role (the img address must say `"img"`), while an address that does not resolve to the server or does not answer yet is only a warning.
- It is refused, with nothing changed, without an app address, with a name that is not a lowercase host name, and with the same name as the tours or app address. `update` refuses to start while the Caddyfile does not answer for exactly the `IMG_HOST` in `.env`, and says to run `install`. An `IMG_HOST` line that the script does not read as one but Docker Compose may (with `export` in front, blanks before it or around the `=`) stops `install` and `update` with nothing changed, so the app never gets a third address that Caddy does not answer for. When a start fails after the line was added or removed, the message says how to put `.env` and the Caddyfile back in step, and `status` warns when they disagree.
- A two-address install whose Caddyfile was given a third name by hand (such as `{$DOMAIN}, {$APP_DOMAIN}, www.example.com {`), or still has one after the `IMG_HOST` line was removed, now gets a warning from `update` and `status` that names it; `update` goes on as before. `update` asks Docker Compose for the app's `IMG_HOST` only when `.env` mentions `IMG_HOST`, so an install without it updates exactly as before.
- To go back, remove the `IMG_HOST` line and run `sudo bash install.sh install`: the two-address Caddyfile comes back byte for byte, and images and clips answer on the tours address again.
- An install with one or two addresses is not affected: without `IMG_HOST` the script writes its stack file, Caddyfile and `.env` exactly as 0.1.49 did, and running it again changes no file.
- The Docker runbook's section "A third address for images and clips" and the README now give these steps instead of saying it is not available on Docker yet.

## 0.1.49 (2026-11-21)

This version changes no answer of the site: only the upgrade rehearsal, tests and guides change.

- The upgrade rehearsal (`npm run rehearse:upgrade`) now also compares shared images and clips. For every published item of each token's workspace in the data, it asks the item's page, file, download and preview on the old build, the new one and the way back, in each address mode, with GET, with HEAD and with the ETag it got, and the file once with a Range, and compares the answers byte for byte under the same rules as the rest. Only when the old build is 0.1.46 or older, by both its compiled files and its version number, may an item answer differ from the new build's, and only in its cache rule (`public, max-age=…` before, `no-cache` from 0.1.47), from the old build to the new one; a line checks it. With an old build of 0.1.47 or later nothing is allowed, and that line fails if the old build sends the old rule. A line counts the old build's item answers by status.
- When no item of the data serves its file on the old build (the data holds none, or every one is restricted or gone), the report says so in its own line, and the old build first shares one public image and one clip on the scratch copy through its own API, before anything is recorded, and the report says it did. That route (`POST /api/v1/media`) is in builds from 0.1.19, in the shape the rehearsal sends from 0.1.24. An old build without it, without pages for shared items, or whose API refuses the share gets a SKIP line that says why. Whether the old build has item pages is read from its compiled files and its version; when they disagree a FAIL line says so, and its items' files are asked even when both say it has none, so a wrong reading can only make the rehearsal stricter. A run that stops on an error, also before it starts, now always ends with `RESULT: FAIL`.
- The README, the cPanel guide and the Docker and Cloudflare runbooks now each say once that restricting an image or clip takes effect at the next request on the site; that a CDN or proxy rule overriding the site's cache headers, such as a "cache everything" rule with a lifetime of its own, defeats that and must not cover `/i/` and `/r/`; what to check by hand before going back below 0.1.47 on Docker and Cloudflare (`cpanel.sh` refuses it); and that an older version cannot fully delete an item whose list of addresses holds one, whether it is restricted now or was before, since the list is kept when an item goes back to public (its delete stops serving the item and removes its files, but answers `500 cleanup_pending` and leaves the row until 0.1.47 or later removes it).
- New tests: the Tours page holds none of the item-only parts of the Sharing box; a restricted item answers the same gate for all four extensions its route takes, with GET and HEAD; revalidating after a restriction covers an item's preview.

## 0.1.48 (2026-11-21)

- The Images and GIFs pages of the dashboard now let you choose who can view each item, with the same Sharing box the Tours page has. A new "Who can view" column shows "Anyone with the link", "Only me", or how many people are on the item's list ("Nobody yet", "1 person", "4 people"); on a phone it joins the line under the title. Each row now has "Copy link", "Open" and "More", and "More" holds "Sharing…" and "Delete" (Delete moved there from the row, as on the Tours page; it still asks first).
- "Sharing…" offers the tour's three choices, the list of up to 200 addresses, and the same question before an item goes from public to restricted or back. An item changes at once: there is no "moving the pictures" wait. While you choose a restricted setting for an item that is public now, the box says "Restricting takes effect at once on this site, but anyone who already opened or saved the image keeps their copy." ("clip" on the GIFs page). Under the list, "Opening a restricted image asks you for your email address too: the dashboard's sign-in does not carry over to the image's address." shows when one is restricted.
- On a site that cannot send mail only "Anyone with the link" can be chosen for a public item, as for tours. An item too large to restrict (over 70,000,000 bytes, which the default size limits never reach) is refused with "This image is too large to restrict on this site. Nothing was changed."
- The page changes who can view with your signed-in session only; the desktop app's token can still read only how many people are on a list, never the addresses. The Tours page is unchanged: its Sharing box is now made by the same code (src/dash/sharing.ts) and is the same, byte for byte.

## 0.1.47 (2026-11-21)

- A shared image or clip now has a viewing setting, as a tour has: `public` (anyone with the link: every item until now, and the default), `people` (the addresses on its list, up to 200, and the workspace's own account) or `me` (the workspace's own account alone). `GET /api/v1/media/{id}/access` reads it with a token (which gets `viewers_count`, never the addresses) or a session (which gets the list); `PUT /api/v1/media/{id}/access` with `{"access", "viewers"?}` changes it, from a signed-in session on the app address with the anti-forgery header only, so a token that leaked cannot make an item public. The refusals are a tour's (`bad_request`, `bad_access`, `bad_viewer` by position, `too_many_viewers`, `413 too_large`, `409 cannot_restrict` on a site that cannot mail, `409 access_busy`), and one more: `409 too_large_to_restrict` for an item of more than 70,000,000 bytes (35 parts), which a restricted answer could not send whole within the call budget; the default size limits never reach it. There is no `switching` and no `202`: nothing moves. The item lists and `GET /api/v1/media/{id}` gain `access` and `viewers` (the list's size). Each change writes the audit event `media_access_changed` with the two settings and the list's sizes, never an address. The dashboard's Images and GIFs pages are unchanged in this version.
- Nothing of an item was ever in the public store (its parts and preview are under `m/` in the private store and served only by the app; no thumbnail, poster or copy is written anywhere else), so a change holds from the next request. Every request for a restricted item's page (`/i/<link>`, `/r/<link>`), file (`….png|jpg|gif|mp4`), download and preview checks again, from the database and before any read of the store: the media viewer session, then whether its address may view the item now (the list, or the address of an account of the item's workspace; `me`: the latter alone). Without a session: the gate, a fixed `403` page holding nothing of the item, also for the file, download and preview, so a link preview shows nothing. With a session whose address may not view it: the "not shared" page, `403`. An item that is unfinished, deleted, of a disabled account, or of more parts than a restricted answer may read answers exactly as one that does not exist. A restricted item's page, file and preview answer `Cache-Control: private, no-store` (the gate and not-shared pages answer the tour gate's `no-store`), no `ETag`, so no `304`, and `If-Range` never matches; `Range` is served after the check like any request, at most 35 parts at a time. They cannot be framed (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), carry `Cross-Origin-Resource-Policy: same-origin` and `nosniff`; the page has no link preview tags and shows "Shared with you, <address> · Not you?" above its footer. An answer already being sent is not cut off when an address is removed; the next request, and a player's next range, is refused. A restricted file costs at most 40 calls with the session's daily write.
- Public items are answered byte for byte as 0.1.46 answered them, with the same calls, also with a viewer cookie of either kind or an account's, but for one change: `test/fixtures/public-items-0.1.46.json` holds 87 answers per address mode, taken from 0.1.46 itself, and the only difference permitted from them is the cache rule below (59 answers per mode).
- After review: a public item's page, file, download and preview now answer `Cache-Control: no-cache` instead of `public, max-age=60` (pages) and `public, max-age=3600` (files and previews), keeping their ETag, so a revalidation is a cheap `304`. An item's address stays the same when it is restricted, so a shared cache (a CDN, a proxy, the edge of a Cloudflare Tunnel) could otherwise go on serving it to anyone for up to an hour; now nothing of a public item is served from a cache without asking the site, and once restricted the site answers the gate, never a `304`. The pages' stylesheet and script keep their hour. Honestly: a copy a shared cache stored under 0.1.46 or earlier may still be served for up to an hour after the update (a page for up to a minute); purge such a cache after the update if an item must stop being seen at once. A browser that already loaded a file still has it. The upgrade rehearsal allows exactly this one difference on an item's answers: `cache-control` from exactly `public, max-age=60` or `public, max-age=3600` to exactly `no-cache`, every other byte the same, old build to new only.
- After review: a restricted item's file address answers the same gate (or not-shared page) for every extension its route takes; before, a wrong extension answered `404` before the viewer check, so a visitor with no session could tell a PNG from a JPEG, or a GIF from an MP4. The extension is now checked only for a viewer who may see the item.
- A visitor proves an address for images and clips on the media address (the img address, else the tours address, else the one address), with its own cookie `__Host-dp_media_viewer`, its own tables (`media_viewer_code`, `media_viewer_session`), codes `dpi_…` and secrets `dpk_…`: `POST /api/v1/media-view/request` (`{email, path}`, always `202`), `/check`, `/complete`, `/signout`, `GET /api/v1/media-view/session`, the link page `/s/view`, and the sign-out page `/i/<link>/signout` (`/r/…`). A session made for tours never opens an item and one made for items never opens a tour, in every address mode, also where both cookies reach one host: each page reads its own cookie, looks it up in its own table and asks its own list. A person proves an address once for tours and once for images and clips. The mail limits are shared with the tour gate (the same buckets and keys per address, network, workspace and site), so the two gates together never send more viewer mail than one.
- Disabling an account closes its restricted items at the next request; deleting an item, or an account, removes the items' lists in the batch that starts removing their files, so no row blocks the item's removal.
- Proposed sentences (the tour pages' approved words, about an image or clip): the gate "This image is shared with specific people" (a clip: "This clip …"), "Enter your email address. If the image is shared with you, we send you a link to open it. There is no password.", "If this image is shared with <address>, a link is on its way. It works once and for 15 minutes.", "Nothing after a few minutes? Look in your spam folder, or check with the person who sent you the image that they used this address."; "This image is not shared with you", "You are viewing as <address>, and this image is shared with other people. If you were given this link, ask the person who sent it to add your address."; the link page's title and heading "Open the image or clip", the button "Open it", "This browser will remember your address for images and clips shared with you, for 30 days of use. It gives no access to anything else.", "A link works once and for 15 minutes. Open the link you were sent for the image or clip again and ask for a new one."; the sign-out page's "Sign this browser out of images and clips shared with you, then enter your own address on the page you were sent."; the mail's subject "Your link to a Mythicshot image or clip" and its line "Open this link to view the image or clip that was shared with you:"; the API's "this link no longer works; open the link you were sent for the image or clip again and ask for a new one", "this site cannot send mail, so nobody could get a link to view a restricted item; the item stays as it is", "a restricted item may have at most 70000000 bytes on this site, so this one cannot be restricted; the item stays as it is", "the item changed while this request was being decided; send it again" and "an item's list holds at most 200 addresses; nothing was changed". Unchanged from the tour pages: "Shared with specific people", "Not shared with you", "Check your mail", "Try another address", "Send me a link", "Use another address", "Opening your link", "Try again", "This link no longer works", "Not you?" and "Shared with you, <address> · Not you?".
- Upgrade note: migration 0016 adds the setting (every item stays public), the lists and the media viewer tables, and four triggers. A version before 0.1.47 would serve a restricted item to anyone with its link, so while an item is restricted its link id is kept in a new column (`private_link_id`) and the column every older version looks items up by holds a fresh name nobody is given; such a version then answers the item's link as one that does not exist (the upgrade rehearsal starts 0.1.46 on a restricted item and checks all four of its addresses). It would still show the item's owner that fresh name as its link, which would work there.

- Do not go back below 0.1.47 once an item is restricted: restore the backup taken before the update instead.
- `cpanel.sh` refuses the commands to go back and `--allow-downgrade` to a version before 0.1.47 while a shared image or clip is restricted, as it does below 0.1.38 for tours, and fails closed when it cannot read the database unless `--no-restricted-items-checked-by-hand` is given. The runbooks give the one-line check for Docker and Cloudflare.
- The upgrade rehearsal adds "way back with a restricted item": on a fresh copy the new build restricts one item of the first token's workspace (sharing a small image first when there is none), and the old build must answer its page, file, download and preview exactly as an item that does not exist, or, from 0.1.47 on, with its gate. It passes from 0.1.46 in all three address modes.
- The README, the cPanel guide, the two runbooks, the rehearsal reference and `docs/dashboard-browser-check.md` ("Restricted images and GIFs") say all this.

## 0.1.46 (2026-11-21)

- Sign-ins now end after a time the site's owner sets, so a forgotten browser or an old install has to sign in again. Three optional settings, each a whole number of days, on both targets: `SESSION_MAX_DAYS` (default 90) ends a browser session that long after its sign-in however active it is; `CONNECTION_IDLE_DAYS` (default 90) stops a connection made by signing in from Mythicshot after that long without use; `CONNECTION_MAX_DAYS` (default off) stops such a connection that long after it was made. `0` or `off` switches one off; a value that cannot be used never stops the site, the default applies and the start writes one line naming the setting, never the value (on Cloudflare once per instance).
- The limits are checked in the one lookup that resolves a session or a token, from the times the database already holds and the request's clock, so a changed setting applies to every existing session and connection at once and no data change is needed. A lapsed session or connection gets exactly the answer a revoked one gets, byte for byte, on every route; the setup token and every token made before connections (kind `setup`) are never touched. No request makes a database call more than before.
- A connection records its use on every request it makes, at the time its lookup was judged, so one in regular use never lapses; a refused request writes nothing, so a lapsed connection cannot bring itself back. A request whose lookup ran before a limit passed is served. The recorded use never moves backwards: a request whose lookup read the clock a moment before another's, and writes after it, keeps the later time (in the same one write). A session's stored end (`expires_at`) never passes its sign-in plus `SESSION_MAX_DAYS`, and the housekeeping sweep removes lapsed sessions with expired ones. Lapsed connections are not deleted: they stay listed so their owner sees why a computer asks to sign in again.
- Added fields only: `GET /api/v1/tokens` entries (and a rename's answer) gain `expires_at` (null for a setup token or with both connection limits off) and `expired`; `GET /api/v1/sessions` entries and the session in `GET /api/v1/session` gain `ends_at`; `GET /api/v1/session` gains `limits`, the three limits in days (null: off). The API description, the README, the three hosting guides, the cPanel startup file, the container stacks and the kept Cloudflare vars name the settings.
- The Connections page says under each connection from Mythicshot "Expires <date> unless it is used", or "Expires <date>" when its age limit comes first, and for a lapsed one "Expired <date>. Sign in again from Mythicshot.", with its usual Rename and Disconnect. The Account page says "Ends <date>" beside each session. These sentences are proposed.
- Upgrade note: after the update, a browser session older than 90 days and a connection unused for 90 days must sign in again; nothing is lost. To switch a limit off, set `SESSION_MAX_DAYS=off` or `CONNECTION_IDLE_DAYS=off` in the site's settings (on Cloudflare as a var in `wrangler.deploy.jsonc`, then `npm run setup:cloudflare -- update`) and restart. On a site whose mail is off, an owner whose only session is older than the limit gets back in with a recovery link (see [Recovery links](README.md#recovery-links)): with the line `RECOVERY_LINKS=on` in the settings for one run, `signin-link --email <address>` prints one (on shared cPanel hosting `./cpanel.sh admin --email <address>`, as in [step 15 of the cPanel guide](docs/hosting/cpanel.md#15-make-yourself-the-admin)); remove the line again afterwards.
- The upgrade rehearsal's "way back with a restricted tour" now decides from the old build's own compiled files whether it can serve restricted tours (from 0.1.44: its app hands `restrictedAnswer` to the page routes, and `dist/restricted.js` has the route `/t/:slug/v/:name`), never from the data or the version number. An old build without it must still answer the tour's page and every picture exactly as for a tour that does not exist. An old build with it must answer the page, to a visitor who proved no address, with a 403 whose `cache-control` says `no-store` (as the gate sends it; `private` alone fails), has no `etag`, forbids framing and holds nothing of the tour: not its title, no text of 4 characters or more from its data, no picture address or name, not its id, each looked for as written and HTML-escaped, from what its public page showed before the restriction (kept in memory, never printed); and every picture address from that page, and `/t/<slug>/v/<name>` for each picture name, must answer exactly as an unknown picture with no picture bytes. The report gives labels and counts only. Before, a rehearsal from 0.1.44 or later failed this check by design.

## 0.1.45 (2026-11-21)

- The upgrade rehearsal passes again from 0.1.35 to this version, in all three address modes. It failed on two checks, both faults of the rehearsal itself, not of the app.
- The way back with a restricted tour: the rehearsal started the new build with mail settings that lacked a user and a password, which the mail settings require, so mail stayed off and the build rightly refused to restrict a tour (`409 cannot_restrict`). It now adds placeholders that are plainly not real (`rehearsal` and `not-a-real-password`, for a server on `127.0.0.1` port 9 that is never contacted), and a test holds them to the app's own settings parser. When a restriction is refused, the report now names the refusal's error code, and nothing else of the answer.
- The answers check: a release that changes the player changes the names of its script and stylesheet (`/player.<hash>.js`, `/player.<hash>.css`), so every tour page differs from the old build's in those names. From the old build to the new one only, a tour page may now differ in exactly those names, inside the page's own two tags as the server writes them, with every other byte the same and its `etag` let follow; such pages are counted apart ("differ only in the player's file names") and the names are never printed. A tour's own title or text shaped like such a name is never swapped, so a change there still fails, as does a changed picture address, title, step text, status or any other header. The way back and the two new builds started together still demand answers the same to the byte but the `date` header.
- After review: such a page's `etag` must now be, on each side, that page's own by the server's rule (the first 32 hex digits of its SHA-256, in quotes, the same rule in 0.1.35), so a stale or fixed `etag` for a changed page fails. The two new builds started together must now also have no answer set aside as new, and the way back and that check report any allowance as a problem. A new check asks the new build for every player file its tour pages name and expects `200` with the script's or the stylesheet's type, in one line with counts and no names.
- The README said a tour was public by default "before 0.1.36"; 0.1.36 was never released, and it now says 0.1.38.

## 0.1.44 (2026-11-20)

- This work was numbered 0.1.40 before its review; it is released as 0.1.44.

- A restricted tour (`people` or `me`) can now be viewed. Its link stays `/t/<slug>` on the tours address. A browser that has proved no address sees "This tour is shared with specific people" and asks for a link with an email address; the page then says the same "If this tour is shared with <address>, a link is on its way" for every address, so it tells nobody who is on the list. The mailed link opens `/view`, which reads the code from after the `#`, takes it out of the address bar before anything else, shows the address and the button "Open the tour", and makes the viewer session only on that press. The tour then plays as a public one does, with one line under it: "Shared with you, <address> · Not you?". A browser whose proved address may not view the tour sees "This tour is not shared with you" and "Use another address". A restricted tour that is unpublished, of a disabled account, or whose pictures are moving answers exactly as a tour that does not exist.
- Every request for a restricted tour's page or picture checks again, from the database, the tour, the browser's viewer session and whether that address may view the tour now: the session alone opens nothing. Removing an address, choosing `me`, unpublishing, disabling the account or starting a move of the pictures shuts a viewer out at the next request. A restricted tour's page and pictures answer `Cache-Control: private, no-store` with no ETag, so no cache and no `304` can answer without the checks. The page costs at most 4 database calls; a picture 3 database calls and 1 read of the private store; each at most one database call more after the answer, once a day.
- A restricted tour's pictures and logo are served at `/t/<slug>/v/<name>` on the tours address, only to a browser that may view the tour, only when the name is a picture of the tour's live version, never from the public image base, with their fixed type, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox; frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Cross-Origin-Resource-Policy: same-origin`. Anything else is the one `404 {"error":"not_found"}`, which no other site may frame either (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), and nothing is read from the store first.
- A failure inside a restricted tour's page (once the public lookup found nothing), its picture route, `/view` or `/view/signout/<slug>` answers a fixed `500 {"error":"internal"}` with `Cache-Control: private, no-store`, so no cache keeps it; public tours and every other route answer as before.
- A restricted tour cannot be embedded: its page forbids framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`). Its policy is otherwise the public page's, with pictures from the tours address itself, and still allows no connection, so nothing on a page that carries the tour's own text can reach the API. The address under the tour is text the server writes; "Not you?" is a plain link to `/view/signout/<slug>`, a page of the site that signs the browser out on a press and goes back to the tour.
- The player takes a restricted tour's pictures from the tour's own address (`/t/<slug>/v/<name>`, a base the server writes from the tour's slug, never from the tour's content), and asks for nothing of any other shape; this changes the player's file, so every tour page names the new file. Public tours are answered as before otherwise, byte for byte, with one database call; a link that finds no public tour makes one call more, to look for a restricted one.
- Asking for a viewer link now mails a listed address of a restricted tour: the access setting answers the viewer link request's question, after the same two database reads whatever it answers, and counts a workspace's viewer mails under a digest of its id, never the id.
- The new pages, `/view`, `/view/signout/<slug>`, their script and their stylesheets, answer on the tours address only, `404` on the app and img addresses, with the sign-in pages' headers, and hold nothing about anyone. Proposed sentences beyond the approved mockups: the titles "Shared with specific people", "Not shared with you" and "Not you?", the heading "Opening your link" while a link is looked up, the button's "Opening…", and on the sign-out page "Sign this browser out of tours shared with you, then enter your own address on the tour's page." Sentences taken from the sign-in and invite pages: the button "Try again" after a failure (also under "This tour is not shared with you" while the address is looked up), "Sending…", "If you reloaded this page, open the link in your mail again.", "That does not look like an email address.", "Something went wrong. Try again in a moment.", "Too many tries. Wait <n> minutes and try again." (and "… 1 minute …"), and "This page needs JavaScript." without JavaScript. The page a link opens shows the address it proves in bold, as the invite page does, so a forwarded link that is not yours stands out.
- `docs/dashboard-browser-check.md` has a "Restricted tours" part for two browsers; the README says what a visitor sees, that a restricted tour cannot be embedded, and that what a visitor has seen cannot be taken back.

## 0.1.43 (2026-11-20)

- The Tours page shows who can view each tour, in a new "Who can view" column between Status and Size: "Anyone with the link" for a public tour, an amber tag for a restricted one ("4 people", "1 person", "Nobody yet" for an empty list, or "Only me"), and a dash for a tour that is not published, which has nothing to share yet. On a phone the setting joins the line under the title. When a published tour is restricted, a line under the table says that opening it asks for an email address too, since the dashboard's sign-in does not carry over to the tours address.
- A published tour's "More" starts with "Sharing…", which reads the tour's setting and opens the Sharing box: "Anyone with the link", "Only people I choose" and "Only me" as real radio buttons, and for the middle one the list as chips, each with a remove button, and a field whose "Add" (or Enter, which never saves) takes one address or many separated by commas, spaces, semicolons or lines, in lower case and once each. An entry that is not shaped like an address refuses the whole paste and is named; the list stops at 200. "Cancel" forgets the edits and sends nothing; "Save" sends the setting and the whole list to the tour whose box is open.
- Making a public tour restricted, or a restricted one public, asks first in the same box, with the approved words and, going restricted, the warning that pictures already opened may stay in browsers. Its button works only after a moment, so a double click on "Save" cannot press it. Between "Only people I choose" and "Only me", and for a change of the list, it saves at once.
- While the pictures move the box shows "Moving the pictures, <done> of <total>. Keep this page open." with a bar, and sends the very same request again after a short pause. A lost answer or `500 access_failed` is sent again, at most three times in a row; any refusal stops it at once, with its own sentence, and so does leaving the page; it never sends more than 5000 requests. However it ends, the list is read again, and the setting too unless the last answer was the final one, so a lost answer is decided by what the site reports and the row shows what is true.
- A move that stopped is shown when "Sharing…" is opened again, by the direction the site reports for it: for a move to restricted, "Keep it restricted" finishes it; for a move to public, "Keep it restricted" cancels it and "Make public" asks first, then finishes it. Since the site finishes a move to restricted by itself and cancels a move to public that made no progress for 15 minutes, the box reads the setting when it opens and again before it sends anything; when the tour is no longer as the box shows it, nothing is sent and the box shows it as it is now ("The tour changed while this was being saved. Press Save again." when there were edits).
- A tour whose pictures cannot be moved says "This tour's pictures could not be moved. Unpublish it, publish it again from Mythicshot, then set who can view it."
- The button that confirms a change between public and restricted is inert for a moment after the question appears, so a double click on "Save" cannot press it; meanwhile it stays in the Tab order and a screen reader reads it as unavailable, while the focus starts on the button that keeps the tour as it is.
- Before it sends anything, the box also compares the list the site has now with the one it read: when another tab or person changed it, nothing is sent and the box shows the site's list with "The tour changed while this was being saved. Press Save again.", so a removal made elsewhere is never undone. Whenever the box shows a setting other than the one just confirmed it says so; a move that changed direction meanwhile says "This tour changed meanwhile. It is shown as it is now: choose again." A move stopped by leaving the page, or after the most requests, shows only the stopped move, never "Something went wrong". The warning that a public tour cannot be restricted again on a site without mail also shows on the "Make public" question and with a stopped move. "Keep it restricted" never sends a public setting.
- This work was numbered 0.1.41 before its review; it is released as 0.1.43.
- This branch now carries the reworked access API of 0.1.38 (the direction of a move in `switching` and in each `202`, a stalled move to public cancelled by the site, a move to restricted carried on in the background, and the list given to a signed-in session only).
- On a site that cannot send mail, a public tour can only stay public: the restricted options are greyed out with the approved warning. A tour that is restricted already keeps its setting, can move between the two restricted ones and have its list changed, and can be made public, with a line saying it cannot be restricted again here.
- The dashboard's in-page questions can give the Tab key their own order and go back a step on Escape instead of closing; nothing changes for the other pages.

## 0.1.42 (2026-11-20)

- `cpanel.sh update` checks for restricted tours before it installs any version older than 0.1.38, whatever is installed: also when the installed version cannot be read, and when the archive is the same version as the installed one. An app that never started (no database) and a first install are not checked, as before.
- An update that was cut off now records in its marker the version that ran before it (`PREVIOUS=`). Resumed and failing again, it offers the way back to that version, and checks for restricted tours before it shows the commands; a marker without the line counts as an unknown version, and the check is made.
- A request and the workspace's housekeeping moving the same tour at once no longer answer `409 republish_needed` by mistake: only a picture whose source is really gone counts. Send the request again and the move goes on.
- When a picture's source is really gone in a move to restricted, the tour's remaining public pictures are removed at once, by the request or by housekeeping (within its call allowance), so nothing of the tour stays in the public store; the tour stays restricted and unavailable until it is unpublished and published again.

## 0.1.39 (2026-11-20)

- A new optional setting on both targets, `DOWNLOAD_URL`: the address of the public page the desktop app is downloaded from. It must be `https://`, a plain host name, an optional port and a path (a query is allowed), with no user name or password and no `#` part, at most 300 characters; the https check is the one `INVITE_CONTACT` already used, with this stricter shape on top. Unset or empty, nothing changes. A value that cannot be used never stops the site: the link is left out and the start writes one line that names the setting and never the value (on Cloudflare once per instance, on its first request).
- `GET /api/v1/session` gains `download_url`, the configured address or null. Only an added field; the API description says what it is.
- The Account page shows a card "Mythicshot for Windows" above "Where you are signed in", with "Get the installer from the download page. It shows the latest version and its checksum." and the button-styled link "Open the download page", only when the session names a usable address. The Connections page's welcome of a new account then ends with "Not installed yet? Get Mythicshot from the download page.", the last three words the link. Both open in a new tab with no opener and no referrer. The pages check the address again with the server's own shape before they link to it, so an address that does not pass shows nothing. Without the setting both pages read as before. The pages' policy is unchanged.
- Wired where the other optional settings are: the Node settings, the Worker's vars (kept by `npm run setup:cloudflare -- update`), the cPanel startup file, the container stacks, the README's settings table and the three hosting guides, which say how to add it.

## 0.1.38 (2026-11-20)

- Who may view a tour, through the API. Each tour has a setting, `public` (anyone with the link: every tour so far, and the default), `people` (the addresses on the tour's list, and the workspace's own account) or `me` (the workspace's own account alone), and a list of up to 200 addresses, written as sign-in writes an address (trimmed, lowercase) and kept when the setting moves away from `people`. `GET /api/v1/tours/<id>/access` answers the setting, the whole list, the limit, whether the site can mail, and the progress of a move; `PUT /api/v1/tours/<id>/access` with `{"access": …, "viewers": […]}` changes the setting and, with `viewers`, replaces the whole list. Reading takes a token or a session, and only a session reads the addresses: a token gets `viewers_count` in place of `viewers`. Changing takes a signed-in session only, on the app address, with its anti-forgery header, so a token that leaked can neither read the list nor make a restricted tour public (a token is answered `401`).
- A restricted tour's published pictures live in the private store, never in the public one, so a public bucket domain cannot serve them. Publishing a restricted tour writes its pictures there directly; unpublishing and deleting remove them.
- Changing a published tour between `public` and `people` or `me` moves the pictures of the version that is live now, never the draft, under the same link, in steps: the answer is `202 {"status":"switching","done","total"}` and the client sends the same request until `200`. Made restricted, the tour stops being served publicly at the first request, also the pictures a re-publish replaced that were still in their grace, and its public pictures are deleted as they move, each batch's right after it is copied, not kept for a grace period. A move to restricted that its client leaves is finished by the workspace's next tour lists and unpublishes, four pictures each, once it has made no progress for a minute (a run that fails waits another minute); a move to public left for fifteen minutes is cancelled by them, and the tour stays restricted. No request goes over its call budget for it: only those with room do this work. Made public, it is served only once every picture is in place, and until then asking for the setting it still has cancels the move and removes the public copies made so far. Each step can be interrupted and is continued by sending the request again; a published version that cannot be moved, or one of whose pictures is gone, answers `409 republish_needed`: unpublish the tour (which ends the move and removes its pictures) and publish it again. Unpublish and delete stop a move; a publish waits for it (`409 access_switching`). Between `people` and `me`, and for a change of the list, nothing moves. A change between `public` and the others cancels a publish in progress of an unpublished tour.
- On a site that cannot send mail, a public tour cannot be made `people` or `me` (`409 cannot_restrict`), since nobody could get a link; a tour that is restricted already stays so, can still move between `people` and `me`, and its list can still be changed.
- In this version nobody can view a restricted tour yet: its page and its pictures answer as a tour that does not exist, byte for byte. The page that lets a visitor prove an address comes in a later version.
- The tour list and the publish answers gain `access` and `viewers` (the number of addresses on the list, never the addresses).
- Refusals with their own codes: `bad_access`, `bad_viewer` (it names the entry's position, never an address), `too_many_viewers`, `cannot_restrict`, `access_switching`, `switch_cancelled`, `access_busy`, `access_failed` and `republish_needed`. The API description and its guide to error codes describe them.
- The audit record has a new event, `tour_access_changed`, with the two settings and the list's sizes, never an address.
- An earlier version serves nothing of a restricted tour even so: its published text is kept where no earlier version reads it (`snapshot.private_data`), with a stub in its place that every earlier version's page answers as not found, and its pictures under names no earlier version's picture route serves. The tests run 0.1.35's own page and picture lookups against restricted tours and tours moving either way. And the database itself refuses, by triggers, a public picture or published text for a restricted tour, so an earlier version's publish or rename of one fails instead of making it public.
- This branch's work was numbered 0.1.36 before the viewer sign-in of 0.1.37 was merged under it; it is released as 0.1.38.
- Upgrading: this version needs its database change (migration 0014: the setting, every existing tour public, the list and the record of a move) before it serves. The Node server applies it when it starts, before it answers, and `npm run setup:cloudflare -- update` applies it before it deploys. Do not go back to an earlier version once any tour has been made `people` or `me`, or is being changed to or from that: restore the backup taken before the update instead, which loses everything done on the site since that backup. `cpanel.sh` checks the database before it shows the commands to go back and before an update with `--allow-downgrade` to a version before 0.1.38, and refuses both while such a tour exists, or when it cannot read the database unless `--no-restricted-tours-checked-by-hand` states that someone checked by hand; going back to 0.1.38 or later is allowed. On the Docker and Cloudflare routes only the database's triggers stand in the way; their runbooks say how to check by hand. `npm run rehearse:upgrade` now restricts one tour on its scratch copy and checks that the old build serves nothing of it.

## 0.1.37 (2026-11-20)

- A visitor can prove an email address on the tours address (with one address, on that address), for tours that will be shared with a list of addresses. No account is made. `POST /api/v1/view/request` with the address and the tour's slug answers the same `202 {"ok":true}` for every tour and address, a malformed address included, after the same database work, and mails a link only when the tour is shared with that address. In this version no tour can be restricted yet, so no viewer link is ever sent; the setting and the pages come in later versions.
- The mail, in the approved words: "Your link to a Mythicshot tour", with the link `<tours address>/view#dpv_…` from the settings, never from the request. It works once and for 15 minutes. `POST /api/v1/view/check` shows the address and the tour without using the code; `POST /api/v1/view/complete` turns it into a viewer session. Used, expired and unknown codes get the one `404 view_link_invalid`, and of two completions of one code only one wins.
- The viewer session is a cookie of its own, `__Host-dp_viewer` (host-only, Secure, HttpOnly, SameSite=Lax), set and read on the tours address alone, and stored only as a digest. It lasts 30 days after its last use, written at most once a day, and never more than 180 days. It is never an account's session, and an account's session is never a viewer: no route of the dashboard or the API reads it, and a request that carries a token beside it proves nothing. A new completion replaces the browser's viewer session; `POST /api/v1/view/signout` ends it on the server and clears the cookie; `GET /api/v1/view/session` answers the proved address.
- Limits, each in a bucket of its own: one address gets at most 3 viewer links in 15 minutes and 5 a day however many tours or networks ask (any workspace owner can put a stranger's address on a list, so this bounds the mail an uninvolved person gets), and at most 2 for one tour in 15 minutes; a network asks at most 10 times in 15 minutes and tries codes at most 20 times. Anyone who knows an address can use up its viewer links for the day, which delays that person and nothing more.
- The viewer mail is capped per workspace of the tour: 30 an hour, counted only for a mail about to be sent, under an opaque key the tour's access setting gives for its workspace. A workspace's owner can fill only their own workspace's count, so whether their own mails still go says nothing about whether an address is on another workspace's list, and no workspace can use up the viewer mail of the others. A site-wide backstop of 1000 an hour only stops a fault from sending without end. Neither cap is ever told to the requester: the answer is the same `202`, after the same database calls.
- All five requests must come from a page of the tours address, the three with a body as JSON, so another site can neither complete a code into a visitor's browser nor sign it out; a token is refused with `400 credentials_not_allowed`.
- Disabling or deleting an account does not end the viewer sessions of the same address: a viewer is an address, not the account.
- The audit record has two new events, `viewer_link_sent` and `viewer_signin`, each with its own id alone. The username `view` is now reserved.
- The API description gains a "Viewers" section and the viewer cookie as a security scheme of its own; the guide to error codes gains `view_link_invalid`.
- Upgrading: this version needs its database change (migration 0015: the viewer_code and viewer_session tables) before it serves. The Node server applies it when it starts, before it answers, and `npm run setup:cloudflare -- update` applies it before it deploys.

## 0.1.35 (2026-11-20)

- The Admin page invites people. The card "Invite someone" takes an address and sends the invite; the page says it is on its way and until which day the link works, or, in plain words, that the address already has an account, does not look like an address, cannot be mailed from this site, or that 100 invites are open already. When the mail could not be sent the invite stays and the page says to press Resend. After too many invites in a short time, "Send invite" and every "Resend" rest for as long as the site says.
- "Open invites" lists the invites, newest first, with the day each was sent and the day it works until, or an amber "Ran out" tag. "Resend" sends a fresh link at once and the earlier one stops working; "Cancel" asks first. On a phone each invite is a card.
- Each account row has one "More" menu instead of its button: "Set allowance", then "Disable" or "Enable", then "Delete" for a disabled account. The admin's own row offers only "Set allowance", and an account whose delete has started shows an amber "Deleting" tag and offers only "Delete", to finish it.
- "Disable" asks first and says what stops and that nothing is deleted; "Enable" asks nothing. "Delete" shows what goes (tours, images and GIFs, connected computers, the storage freed) and works only once the username is typed exactly (the email address for an account without one). A large delete shows its progress while the page sends it again; a refusal stops it at once, and a store that keeps failing or answers that keep getting lost stop it after three tries in a row. An interrupted delete is finished from the same row; the page remembers the typed name until it is reloaded, never in storage.
- When an answer is lost on the way, the page reads the list again and says what is true: a disabled or enabled account by its status, a cancelled or resent invite by whether it is still listed and its dates, a deleted account by whether it is still listed.
- The page's heading is "Admin", with the accounts in a card of their own, and its line under the table reads "You see totals only. What is in another person's workspace is never shown here."
- The dashboard's shared script hands each page the account's own id, so the Admin page knows the admin's own row.
- The accounts table has a "Joined" column, the day each account was made, with the year; the delete question's empty field shows the username to type, muted.
- A delete in progress stops when the page is left: nothing more is sent before or after the next pause, so a page brought back from the browser's back/forward cache never carries on by itself; it shows the interruption, and the admin presses "Delete account" to go on. Reaching the loop's call limit says "This is taking longer than expected. Open Delete again to carry on."
- Opening Delete again fills in the name and goes straight on only when the list just read marks the account as being deleted and the name was confirmed on this page; otherwise it asks again with an empty field.
- A Resend whose answer was lost says the invite is no longer open only when the list read again is whole (fewer than 100 invites), as Cancel does; otherwise it says it went wrong.
- Version notes: the old cursor of the list of accounts, an account id alone, was what versions before 0.1.33 gave (the API description and the code said 0.1.30, a number whose work was released in 0.1.33). The changelog gains short entries for 0.1.29 and 0.1.30, whose work came out as part of 0.1.32 and 0.1.33.

## 0.1.34 (2026-11-20)

- The page an invite's link opens, `/invite`, on the app address. It takes the code from the part of the address after `#` and removes it from the address bar before it does anything else, then looks the invite up (`POST /api/v1/invite/check`, the code in the body) and asks "Choose your username", saying "You were invited as <address>." with the address in bold, so a person who was forwarded someone else's invite notices. Opening the link makes nothing: the account is made only when the person presses "Create my account" (or Enter in the field), with one request however often it is pressed, and the browser then lands on the Connections page, signed in.
- The username is checked in the page by the site's rule, in small letters only: a capital, an underscore or markup is refused without a request ("Use 3 to 30 lowercase letters, digits and hyphens, starting with a letter."), and shown as typed. A name that is taken or that the site holds back says so under the field, and the invite keeps working.
- One page, "This invite no longer works", for every invite that cannot be used: no code or a malformed one in the address (nothing is asked), and an invite that is unknown, used, cancelled, replaced or expired, or whose address has an account by now. A reload lands there too, since the code left the address when the page first opened, so the page also says "If you reloaded this page, open the link in your mail again." A browser that is signed in already, a second tab right after the invite was used included, gets "You are already signed in", with a way to the dashboard and nothing that acts on that account. Too many tries say how many minutes to wait; when the site cannot be reached, "Try again" asks again with the code the page still holds, so the mail is not needed again.
- The code is never put in an address, a store, a log or the page: it is only sent in the two requests' bodies. The page holds no data and makes no database call, and is served with the sign-in pages' headers and stylesheet.
- Connections page: a new account is welcomed above the heading, "Welcome, <username>. Your workspace is ready. Connect Mythicshot on your computer to start sharing: …", when it has no computer connected and nothing in its workspace yet (read from the usage the page asks for). It goes away once a computer is connected.
- `POST /api/v1/invite/accept` decides a dead invite before it looks at the username: a used, cancelled, replaced, expired or made-up code answers the one `404 invite_invalid` whatever the username, a malformed or reserved one included, and an address that has an account by now answers `409 has_account` before the username is judged. A reserved username now has its own code, `400 reserved_username`, instead of `bad_username` with another sentence; the API description and its guide to error codes say so. A refused accept still never uses up the invite.
- The dashboard's browser check has a part for accepting an invite in two browsers, with the forwarded-link check and a used link.

## 0.1.33 (2026-11-20)

- Admin API: disabling, enabling and deleting an account. `POST /api/v1/admin/accounts/<id>/disable` ends every session of the account at once, spends its unused sign-in links and its open email change, and refuses every token of its workspace while it is disabled (the tokens are kept, and work again once it is enabled); a request to connect Mythicshot that it confirmed can no longer be collected. `POST /api/v1/admin/accounts/<id>/enable` changes the status back and nothing else; the person signs in again. Both answer 204, also for an account already in that state. The Admin page's buttons come in a later version.
- A disabled account's tour pages, published pictures (also those a re-publish replaced, during their grace) and shared images and clips answer exactly as ones that never existed, byte for byte. The tour page and the picture route check this inside the one database lookup they already made, so neither makes a call more. A copy a browser or a cache already holds is not taken back (a page for up to a minute, a picture for up to a year), and with `PUBLIC_IMAGE_BASE` set to a public bucket's own domain the app cannot stop published pictures at all; the README and the API description say so.
- `GET /api/v1/admin/accounts/<id>/removal` answers what a delete would remove: the username and email address, the tours, the shared images and clips, the connected computers and the bytes used.
- `DELETE /api/v1/admin/accounts/<id>` with `{"username": ...}` (an account without one is confirmed with its email address) deletes a disabled account and everything of its workspace in bounded steps, each request within the call budget: `202` with the files removed out of how many, then `200`. Files go before the rows that name them, and the account, its membership and its workspace go last, in one batch, so a delete stopped anywhere leaves a disabled, listed account that is finished by asking again; meanwhile it cannot be enabled. Afterwards its address and username are free again.
- Refusals with their own codes: `own_account`, `last_admin`, `not_disabled`, `deleting` (enabling an account whose delete has started), `username_mismatch`, `shared_workspace` for an account whose workspace another account belongs to (a delete removes the whole workspace, so it is only for an account alone in its own; every workspace has one account in this version), and `site_owner` for the account whose workspace the site was set up with, which cannot be deleted.
- A delete removes invites to the account's address and keeps the invites it sent valid, with no sender named, so their mail and their page show no inviter.
- The admin's list of accounts pages by an opaque cursor that carries the last account's creation time and id, so an account deleted between two pages no longer cuts the list short. `next` is that cursor; an account id alone, as earlier versions gave, now answers `400 bad_cursor` (before, any malformed cursor was `400 bad_request`). The Admin page sends `next` back as it is.
- The admin's list of accounts adds `deleting`: true while a delete of the account has started and not finished.
- The audit record has three new events: `account_disabled`, `account_enabled` and `account_deleted`, each with ids alone.
- Setting a workspace's allowance no longer records a change when the workspace was deleted at that moment.
- Upgrading: this version needs its database change (migration 0013: a table for a delete in progress) before it serves, because the list of accounts reads it. The Node server applies it when it starts, before it answers, and `npm run setup:cloudflare -- update` applies it before it deploys.

## 0.1.32 (2026-11-20)

- Invites, through the API. The site's admin invites an address with `POST /api/v1/admin/invites` (`{"email": …}`), lists the invites that are open or ran out with `GET /api/v1/admin/invites`, sends one again with a new link with `POST /api/v1/admin/invites/<id>/resend`, and cancels one with `DELETE /api/v1/admin/invites/<id>`. Only an admin's session reaches them; anyone else, any token included, gets the one 404 every admin route answers. The Admin page's invite box and the page the link opens come in a later version.
- The invite mail, "You are invited to Mythicshot", names the admin who sent it by username (or says "You are invited" without a name), and holds a link to `/invite` with a single-use code after the `#`, so it reaches no server log. The link works once and for 7 days, and the mail gives the last day in UTC. The code is stored only as a digest and is only ever sent in a request body.
- Inviting an address again, or resending, gives the same invite a new link, and the older link stops working at once. An address that already has an account is refused (`has_account`). An invite that ran out stays listed until it is cancelled or replaced, and is removed 30 days later.
- The page the link opens calls `POST /api/v1/invite/check` (the invited address, the inviter's username and the last day) and `POST /api/v1/invite/accept` with the chosen username, which makes the account, an empty workspace of its own named after the username with the site's standard allowance, and a session, all together or not at all, and sets the session cookie as finishing a sign-in does. Of two accepts of one invite only one makes an account, and of two people who choose one username at once only one gets it. A refused accept (`bad_username`, `username_taken`, `has_account`) leaves the invite working. Every code that cannot be used, whether unknown, used, cancelled, replaced or expired, gets the one `404 invite_invalid`. Both requests take no credential: a token is refused (`credentials_not_allowed`), and a browser signed in to any account is refused with `409 signed_in` rather than switched to another account.
- Sending an invite needs mail: on a site whose mail is off it is refused (`mail_off`) and nothing is stored; the list and cancelling still work. The mail is sent before the answer: when it cannot be handed over, the invite stays and the answer is `502 mail_failed`, and resending it tries again.
- Limits: an admin sends at most 20 invites an hour, resends included; the site sends at most 30 invite mails an hour, on a cap of their own apart from sign-in's, and holds at most 100 open invites (`too_many_invites`); invites that ran out do not count, and the list shows at most 100, every open one first. A network looks up and accepts invites at most 30 times in 15 minutes, and callers whose network is not known share a bound of their own.
- The audit record has four new events: an invite sent, resent, cancelled and accepted. None holds a code or an address.
- The API description describes the six requests, and its guide to error codes names the new codes.
- Upgrading: this version needs its database change (migration 0012: the invite table). The Node server applies it when it starts, before it answers, and `npm run setup:cloudflare -- update` applies it before it deploys.

## 0.1.31 (2026-11-20)

- A mail when a new computer is connected: once Mythicshot has collected its token, the account that confirmed the request gets one plain-text mail at its address as it is then, "A computer was connected to your Mythicshot account", naming the computer in quotes and the day and time in UTC, saying that it can publish, change and delete everything in the workspace, and linking to the dashboard's Connections page to disconnect it. Without an address for links the last line says, in words, to open the Connections page of the dashboard and disconnect it there.
- The computer's name stays on its one line in the mail whatever it holds: a character that could end or hide a line becomes U+FFFD, so it can add no header or line, even though the API already refuses such names. It is also made inert in the mail, so it can neither pass for the site's own words nor become a link: every quotation mark becomes an apostrophe, `://` becomes `:/ /`, `www.` becomes `www .` and an at sign becomes ` at `. Then the name is cut at 60 characters. The dashboard still shows names as they are.
- Only the collection that made the token sends it, after the database has kept the token: a collection that fails, or the second of two at once, sends nothing, so there is one mail per token. It goes after the answer, and the answer is the same whether mail is off, the mail server refuses, the mail waits or a limit is reached. A site without mail, as every Cloudflare install in this version, makes no call for it.
- Limits of its own, apart from sign-in's and email change's: 5 such mails a day per account, and 30 an hour for the site. A mail that is not sent (over a limit, an address that cannot be used, a mail server that refuses) is never tried again and is one new audit event, `connection_mail_not_sent`, with the request and a word for why, never the address.
- The README, the API description and the Docker runbook's audit table say so.

## 0.1.30 (2026-11-20)

- This number's work, disabling, enabling and deleting an account, was released as part of 0.1.33 (see there). No release carries 0.1.30 itself.

## 0.1.29 (2026-11-20)

- This number's work, inviting people, was released as part of 0.1.32 (see there). No release carries 0.1.29 itself.

## 0.1.28 (2026-11-20)

- Upgrade rehearsal: the check of two new builds started at the same moment no longer fails on every update to 0.1.26 or later. Every build now runs with `CLIENT_ADDRESS_HEADER=X-Forwarded-For`, and every request the rehearsal sends carries that header with a documentation address, as behind a site's proxy, so a build no longer writes its line asking for the setting. Builds before the setting (0.1.7, 0.1.8) read neither, so nothing changes for them.
- Upgrade rehearsal: when that check fails, the report names each distinct error line once: one of the app's own fixed messages word for word, any other line only by its length, since it could hold data.

## 0.1.27 (2026-11-20)

- Dashboard, Connections page: a new tab between Storage and Account lists the computers where Mythicshot can publish to the workspace, each with "Signed in from Mythicshot" or "From setup", the day it was connected and the day it was last used ("Today", a date, or "Never"), and "Rename" and "Disconnect". Both ask first, and the list is read again however they end, so it always shows what is true.
- The "Connect Mythicshot" card takes the code Mythicshot shows, in any case, with or without the dash. A code that cannot be one is refused in the page without a request. Continue names the computer and when it asked, and "Connect" or "Not me" settles that same code; closing the question leaves the request alone. After too many codes that did not work, Continue rests for the minutes the server gives. The code is only ever sent in a request body, never in an address, and is not stored.
- After "Connect" the list is read again a few times over about half a minute, until the new computer shows up once Mythicshot has collected its token.
- The question warns in one more line when the request may have come from a different network than the page's (the server also says so when either network is not known).
- When no answer comes back to "Connect" or "Not me", the page looks the code up once: if the request is no longer open the question closes with a note (after "Connect": the computer shows in the list if it was connected, and the list is watched; after "Not me": the code no longer works, and nothing is watched); if it is still open the question stays with the failure, so a second press never meets "does not work" by surprise.
- One question at a time: while a code is being looked up, the rows' "Rename" and "Disconnect" rest, and a lookup's answer never opens its question over another. A held Enter's repeats never press "Continue", "Connect" or "Not me".
- The name in the "Disconnect" question's title is kept apart from the quote marks around it, so right-to-left letters cannot reorder them.
- API description: the routes that take a session alone list the 403 answers `bad_origin` and `bad_csrf` that a change made with a session can get.
- The dashboard's shared script hands a page the answer's retry-after header, and writes a date with the year on request.

## 0.1.26 (2026-11-20)

- Connecting Mythicshot with a pair of codes, through the API. `POST /api/v1/connect/start`, sent with no credential, answers a long secret device code, a short code such as `ABCD-EFGH` and the dashboard's Connections page, `/connections` (on the address from the settings, never from the request). A signed-in person looks the short code up (`POST /api/v1/connect/lookup`, which shows the device's name, when it asked, and `same_network`: whether the person is on the network the app asked from) and confirms it (`POST /api/v1/connect/confirm`) or refuses it (`POST /api/v1/connect/refuse`). Mythicshot asks `POST /api/v1/connect/token` with the device code every 5 seconds and, once confirmed, receives a token for that person's workspace, once, with the confirming account's username (never its email address) so the app can show who connected it. The codes live 10 minutes and are never put in an address: every request takes them in its JSON body, and the lookup, like confirm and refuse, needs the session's anti-forgery header, so no other site can spend a person's wrong tries. The Connections page itself comes in a later version.
- The token is made when Mythicshot collects it, not when the request is confirmed: a confirmed request nobody collects leaves no token, and of two collections at once only one gets it. A request confirmed by an account that is then disabled cannot be collected, nor one whose confirming session has ended since (signed out, signed out everywhere, ended from another browser, or expired).
- Every device code that can give no token, whether unknown, expired, refused, already used or not a device code at all, gets the one answer `410 expired_code`. Asking again within the 5 seconds answers `429 slow_down`. A request that carries a token or a session cookie answers `400 credentials_not_allowed`.
- A network asks for at most 10 pairs of codes in 15 minutes and 40 in a day, has at most 5 waiting at once, and asks for tokens at most 360 times in 15 minutes. An account may try 5 short codes that name no waiting request in 10 minutes, and a network 20; a right code is not counted, and one account's wrong codes never lock another account out.
- The workspace's tokens, for signed-in people: `GET /api/v1/tokens` lists them with their name, when they were made and last used, and how (`setup` or `sign_in`), never any part of a token; `PATCH /api/v1/tokens/<id>` renames one; `DELETE /api/v1/tokens/<id>` revokes one, refused from its next request on. A token can call none of these.
- Node: while `CLIENT_ADDRESS_HEADER` is unset, the first request from a private or local address (the sign of a proxy in front of the app, behind which every visitor looks the same) makes the server write one line naming that setting, once until it restarts. Nothing else changes. The README, the cPanel guide and the Docker runbook say what to set.
- The audit record has five new events: a connection confirmed, refused and collected, a token renamed and a token revoked. None holds a code or a token.
- The API description has a Connections section, and its guide to error codes names the new codes.
- Upgrading: this version needs its database change (migration 0011: the request table, the install's key for the short codes, and a `kind` column on tokens, `setup` for every token there is). The Node server applies it when it starts, before it answers, and `npm run setup:cloudflare -- update` applies it before it deploys.

## 0.1.25 (2026-11-20)

- Dashboard, Images and GIFs pages: when a delete gets no answer, the page asks the item itself. Only the API's own "no such item" answer counts as deleted, not any 404 (one from a proxy, say); an item still online or still being sent, or no answer to that either, shows the failure, and "too many requests" says so in its own sentence. Before, an item that newer items had pushed off the pages shown could be reported deleted while it was still online.
- Dashboard, Storage page: an image's or a GIF's delete that gets no answer is decided the same way, by asking the item, no longer from the list of the largest items. Tour deletes are unchanged.
- Upgrade rehearsal: a JSON answer of the new build that only adds fields is allowed, counted as "differ only by added fields", and each added field is named once per route by its path, never with a value. Both bodies must be written exactly as plain JSON writes their values, and the new one with its added keys taken out must be the old one byte for byte. Every added key must be shaped like a field name (lowercase words joined by underscores, at most 40 characters); one of any other shape, such as an item id or a token, fails the answer and is never printed. A changed or removed value, a changed type or list length, or another status still fails, and an answer that is not JSON must still be the same to the byte. The way back stays strict.
- Upgrade rehearsal: a pass with added fields ends `RESULT: PASS, with N added fields to read above`, still with exit status 0, so that someone reads them before updating: a new field can also be a leak.
- Upgrade rehearsal: `--mode three` (or `REHEARSE_MODE=three`) adds the address for images and clips, `img.example.com`. An old build from before 0.1.19 runs with two addresses and the new one with three, and the report says so. With two or three addresses each address's health answer must name that address's own role, so a build that does not take `IMG_HOST` fails to start instead of passing as three addresses.
- Changelog: the missing 0.1.22 entry, and the 0.1.21 entry and the API description now say that the image and clip sizes are fixed in this version, with no setting to change them. The API description no longer says a setting can change the number of open uploads a workspace may have either: no setting fills it.

## 0.1.24 (2026-11-20)

- Dashboard, Storage page: images and GIFs count beside tours. The line shows how many images, GIFs and tours the workspace has, what takes the room has GIFs and Images rows, and "Largest items" lists all three kinds together, each marked Tour, Image or GIF.
- "Delete" works for every kind on the Storage page. An image or a GIF gets its own question and is removed through the shared items API.
- `GET /api/v1/usage` adds `images` and `gifs` (items online) and, in `counted`, the bytes of images and of GIFs, split from the items' share of `used_bytes`. An item still being sent counts there, and one being deleted until its files are gone. The numbers in `counted` add up to `used_bytes`.
- `GET /api/v1/usage/largest` adds `largest`: the ten largest tours, images and GIFs together, each with its kind. The `tours` list is unchanged.
- The admin's list shows the bytes of images and of GIFs as two totals, and nothing else of anyone's items.
- Dashboard, Images and GIFs pages: the line under the heading shows the whole count and size from the first load ("48 images in <workspace> · 64 MB used"), and again after a delete, even while "Show more" has more to load.

## 0.1.23 (2026-11-20)

- Dashboard, Images and GIFs pages: the workspace's shared images and clips, newest first, each with a small preview, its size, the day it was shared and its link. "Copy link", "Open" and "Delete", and "Show more" past the first 50.
- Delete asks first, and the list is read again afterwards so it always shows what is true.
- The bar now reads Images, GIFs, Tours, Storage, Account and Admin. Signing in still lands on Tours.

## 0.1.22 (2026-11-20)

- This number's work, counting images and GIFs in a workspace's storage, was released as part of 0.1.24.

## 0.1.21 (2026-11-20)

- A shared image or clip has its own page at its link: the picture as large as it fits, or the clip playing in a loop without sound, with its title, size and date, "Open full size" or "Open file", and "Download". The page never says who shared it.
- Chat apps that preview links show the picture and the title.
- A link to an item that was deleted, is not finished, or belongs to a disabled account shows one "This link no longer works" page, the same as a link that never existed.
- Clips can be watched from any point, and a file is read only as far as it is played.
- The most bytes of a shared image or clip stay at their defaults (10 MB and 50 MB): no setting changes them in this version. Should a later version add such a setting, a value above 76,000,000 bytes (38 parts of 2,000,000 bytes) would be refused at start, because a larger file could not be sent in one answer within the limit of storage and database calls a request may make. An item already stored with more parts than that answers "This link no longer works".

## 0.1.20 (2026-11-20)

- Shared items, through the API: a workspace can share a single image (PNG or JPEG, up to 10 MB) or a short clip (GIF or MP4, up to 50 MB). An item is sent in parts of 2,000,000 bytes, with an optional preview picture, and is online once it is finished. It stays until it is deleted.
- The first part is checked against the declared type, and for a PNG, JPEG or GIF against the declared width and height, from the file's own bytes.
- Items count against the workspace's storage allowance from the moment they are started, together with tours and uploads. One that does not fit is refused before anything is sent.
- A workspace starts at most 60 items, sends at most 2,000 parts and 240 previews an hour. An item that is not finished within a day can no longer be finished and is removed.
- Items are kept in the private store and are only ever served through the site. Once an item is online, nothing it serves can change. A deleted item counts toward the allowance until its files are really gone: when a part is still being sent at that moment, the delete answers `cleanup_pending` and is sent again.
- A part or preview whose sending was cut off counts toward the allowance until it is cleaned up, at most four such sends are kept per item, and they are removed five minutes later by the item's next send, its commit, or the next sweep. A send that lost its place on an item that is still open answers 409 `superseded`, so it can be sent again.
- Upgrading: this version needs its database change (migration 0010) before it serves, because reading a workspace's storage use reads the new table. Both ways of installing do this already: the Node server applies new migrations when it starts, before it answers, and `npm run setup:cloudflare -- update` applies them before it deploys.

## 0.1.19 (2026-11-20)

- An optional third address for shared images and clips, set with `IMG_HOST` beside `TOURS_HOST` and `APP_HOST`. Without it they answer on the tours address, and sites with one or two addresses work as before.
- The third address answers only images, clips and the health check, and never takes a sign-in or a token. No image or clip is shared yet: that comes in a later version.
- The cPanel guide, the README and the Cloudflare runbook say how to add it; the Docker installer does not set it up yet.

## 0.1.18 (2026-11-19)

- Guides for switching mail on, accounts and signing in, the dashboard, changing an email address, and what to do when mail does not arrive or someone is locked out.
- When the mail thread cannot start, the log says so in one clear line.
- An update on Cloudflare keeps the `INVITE_CONTACT` setting.

## 0.1.17 (2026-11-19)

- Dashboard, Admin page: the admin sees every account with its workspace's name and storage use, and can set one workspace's storage allowance. The admin never sees anyone's tours or content, and nobody else sees this page.
- A warning before saving an allowance of 0, or one at or below what the workspace already uses.

## 0.1.16 (2026-11-19)

- Dashboard, Account page: your details and the browsers you are signed in on, with sign out for one or for all.
- Changing your email address: the new address gets a link, and the address changes only when you confirm it while signed in. The old address gets a notice.
- The answer is the same whether or not the new address already belongs to an account.
- On a site without mail, the admin can change an account's address with a command on the server, while `RECOVERY_LINKS=on` is set.
- After signing in you land on the Tours page.

## 0.1.15 (2026-11-19)

- Dashboard, Storage page: how much room the workspace uses of its allowance, what takes the room, and the largest tours with a way to delete them.

## 0.1.14 (2026-11-19)

- Dashboard: signed-in people get a bar across the top and a Tours page, with each tour's link to copy, its status and size, and publish, unpublish and delete.
- The list is read again after any change that did not finish, so it never shows a tour that is already gone or offline.

## 0.1.13 (2026-11-19)

- The tour list gives each tour's size. Two new requests give a workspace's ten largest tours and, for the admin, the totals for the whole site.
- Sizes are written one way everywhere. The storage-full message rounds the room needed up and the room left down, so the two never read the same.

## 0.1.12 (2026-11-19)

- Sign-in pages on the app address: enter an email address, get a link, press one button to sign in. There is no password.
- An account page shows who is signed in, how much storage the workspace uses, and every browser that is signed in, with a way to sign out of one or of all.
- When a workspace is over its storage allowance, the account page says so and says what to do.
- A site can show a contact for invites on the sign-in page with the optional `INVITE_CONTACT` (an email address or an https address).

## 0.1.11 (2026-11-19)

- An admin can list accounts with the storage each workspace uses, and set one workspace's storage allowance, through the API. An admin cannot open another workspace's tours or content.

## 0.1.10 (2026-11-19)

- Sign-in by link: a link works once and for 15 minutes, only its hash is stored, and asking for one answers the same whether or not the address has an account.
- Sessions: a browser stays signed in for 30 days of use, in a cookie that scripts cannot read, and every change made from a browser is checked against cross-site requests.
- Mail: the site can send sign-in links through a mail server over TLS (`MAIL_MODE=smtp` and the `SMTP_` settings). Mail is sent from a separate thread so it cannot slow other requests.
- The first admin is made with one command on the server, which prints a sign-in link. Later recovery links are off unless the site sets `RECOVERY_LINKS=on`.
- A script rehearses an update on a copy of a site's data and compares before and after.

## 0.1.9 (2026-11-19)

- Accounts: the database can hold users, workspace memberships, sign-in methods, sessions and an audit log. Existing tours, links and tokens are unchanged.
- Limits on how often sign-in can be asked for, per address, per network and for the whole site.
- A test suite holds every request to its own workspace: one workspace's token or session can never read or change another's.

## 0.1.8 (2026-11-19)

- Storage allowance: a site can set how many bytes each workspace may use, with `STORAGE_ALLOWANCE_BYTES`. It is off unless the site sets it.
- An upload that would take a workspace past its allowance is refused before anything is stored, with a clear message that says how much room is needed and how much is left. Nothing is ever deleted because of an allowance.
- `GET /api/v1/usage` shows what a workspace uses and what its allowance is.
- An upload can say the size of its logo with an optional `logo_bytes`, so an unchanged update of a tour with a logo needs no extra room.
- Two copies of the app starting together during an update no longer trip over a database change.
- With no allowance set, everything works as before.

## 0.1.7 (2026-11-18)

- API documentation: the site has a public page at `/docs` with every request a token can make, a box to try them with your own token, and three guides with commands to copy.
- The API is described in the OpenAPI format, to download as JSON or YAML, so other software can build a client from it. Tests hold the description equal to what the site really answers.
- A token pasted on the page stays in that browser tab only, is sent only to the site itself, and is wiped when you press "Forget token".
- With two addresses, the page lives on the app address; `/docs` on the tours address leads there.

## 0.1.6 (2026-11-18)

- The tour list says for each tour whether changes are waiting to be published, so an app can offer to publish them.

## 0.1.5 (2026-11-18)

- Two addresses: the site can serve tours on one address and keep a second address for the app. With neither set, everything works as before.
- With two addresses, tour pages and pictures are served only on the tours address; a tour link opened on the app address is sent on to the tours address; any other host name is refused.
- A wrong or half-set pair of addresses stops the site from starting instead of half-working, and the health check reports which address is which.
- The install script and the cPanel script can set up and check a second address, and stop with nothing changed when it is not ready. The cPanel script now also notices a site that refuses its own address.
- New sections in the README, the Docker and Cloudflare runbooks and the cPanel guide. Nothing about two addresses has been run on real hosting yet.

## 0.1.4 (2026-11-18)

- Replace a chapter of a tour over the same link: the app sends a fingerprint of each picture and uploads only the ones the site does not have yet.
- Nothing public changes until a publish completes. An update of a draft stays a draft, and an update is not published by itself when another chapter still has unpublished changes.
- Updating a tour's first chapter also updates its cover, theme, logo, buttons and end card. The title and the link never change.
- Pictures that no step uses any more are removed in small steps, never while a publish still needs them.
- A publish that starts just as the draft changes starts again by itself instead of failing.

## 0.1.3 (2026-11-18)

- cPanel shared hosting is a supported route: `npm run package:cpanel` builds one archive to upload, and `cpanel.sh` on the hosting does install, update, backup and status.
- An update takes a backup first, keeps the previous version beside the new one, and prints the commands to go back if the site does not answer afterwards. A cut-off update can be run again.
- The setup code is written to a private settings file and never shown on screen.
- New guide: `docs/hosting/cpanel.md`. The script has been tested against stand-ins only; the steps it automates were done by hand on real hosting.

## 0.1.2 (2026-11-18)

- Tunnel mode: a new tunnel token is tried first and saved only once the tunnel connects. If the change fails or is interrupted, the site is started again on the previous token.
- Changing the token on a machine with no install, or on an install that does not use a tunnel, stops early and says which command to use.
- An install whose tunnel never connected stays marked as unfinished after an update, and the update says what to do.
- Clearer messages when the install script asks for the token again.

## 0.1.1 (2026-11-18)

- Rename a tour: the title changes on the public page, and the link stays the same.
- Delete a tour: it leaves the list and its page goes offline at once; its files are removed in small steps that also fit Cloudflare's free plan.
- The tour list now includes each tour's link, status and dates.
- The site reports its version to a signed-in app.

## 0.1.0 (2026-11-18)

Everything built so far, in the order it was added.

### Core (2026-11-17)

- One codebase for two targets: Cloudflare and a Node server, behind two ports.
- Database schema, API tokens and workspaces.
- Checks on uploaded tour descriptions and images.
- Upload API, the tour list and draft images.
- Publish, unpublish and published images; deleting an already deleted file is not a failure.
- Publishing works in small steps so it fits Cloudflare's free plan.
- The hosted player page for a published tour.

### Setup and hosting (2026-11-17)

- First-run setup wizard.
- Container image and stack with automatic HTTPS.
- Install script for Debian 13 and 12: install, update, backup, status, uninstall.
- README, licence notice and runbooks for Docker and Cloudflare, corrected after a local Cloudflare run.
- Guided Cloudflare setup (`npm run setup:cloudflare`) with explicit confirmations before it takes over an address or existing resources.

### Hosting guides and tunnel (2026-11-18)

- Step-by-step guides for DigitalOcean, AWS Lightsail, Azure, Akamai/Linode, Namecheap VPS and Fly.io, with a Fly.io template.
- The install script can run behind a Cloudflare Tunnel with no ports open.
