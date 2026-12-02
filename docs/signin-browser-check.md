# Browser check of the sign-in pages

The tests run the pages' script against a stand-in document, and against the real app in the same process, but they cannot open a browser. This list is what a person goes through by hand before the pages are called done: once in Chrome and once in Firefox, each with the developer tools open. Write down for each step whether it passed, and for anything that did not, what the page showed.

Chrome and Firefox treat `http://localhost` as a secure address and keep the session cookie, which is marked `Secure` and named with the `__Host-` prefix. Another browser may refuse that cookie on plain `http://localhost`: signing in then lands on `/tours` and goes straight back to `/signin`. That is the browser, not the site; note it if you try one.

> [!warning] Use a scratch site only
> Everything here runs on `localhost` with a scratch data folder inside the computer's temporary folder. The link tool in step 4 refuses anything else; never point any of these commands at a real site's data folder.

## Set up

1. Build: `npm run build`.
2. In a first terminal, make a scratch data folder inside the temporary folder and a setup code, and show both. Keep the two lines it prints: the folder is needed in the second terminal, the code in the wizard.

   ```sh
   export DATA_DIR="$(node -p "require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'signin-check-'))")"
   export SETUP_CODE="$(openssl rand -hex 16)"
   export SITE_HOST=localhost:3000
   echo "DATA_DIR=$DATA_DIR"
   echo "SETUP_CODE=$SETUP_CODE"
   ```

3. Start the site in the same terminal. The server listens on every network interface of the machine, so do this on a machine whose firewall keeps port 3000 to itself.

   ```sh
   node dist/node/entry.js
   ```

   Open `http://localhost:3000/setup`, type the setup code shown in step 2, finish the wizard with the owner email `owner@example.com`, and keep the token it shows (a test token of this scratch site only).
4. In a second terminal, set the same folder and address, and make the owner the admin. The command prints the first sign-in link; keep it for "The link page".

   ```sh
   export DATA_DIR="<the folder step 2 printed>"
   export SITE_HOST=localhost:3000
   node dist/node/admin.js first-admin --email owner@example.com --username checker
   ```

   Mail is off on this site, so the sign-in page never sends a mail. Every further link comes from the test tool `scripts/local-signin-link.ts`, run in this second terminal. It is not part of the site and not in any package; it prints a link only when the link address is `localhost`, a `.localhost` name or `127.0.0.1` and the data folder is inside the temporary folder, and refuses everything else:

   ```sh
   node scripts/local-signin-link.ts --email owner@example.com
   ```

## Ask for a link

- [ ] `http://localhost:3000/signin` shows the card with the small line "Mythicshot", the heading "Sign in", the lead, the field "Email address" with the placeholder `you@example.com`, the button "Send me a sign-in link" and the line "Mythicshot is invite-only for now." with nothing after it (no `INVITE_CONTACT` is set). The cursor is in the field.
- [ ] Restart the server with `INVITE_CONTACT=hello@example.com`: the line reads "Mythicshot is invite-only for now. Ask for an invite: hello@example.com", the address can be selected and is a mail link. With `INVITE_CONTACT=https://example.com/invite` it reads "Mythicshot is invite-only for now. Ask for an invite", a link to that address. With `INVITE_CONTACT=javascript:alert(1)` the sentence stands alone and the site starts as usual. Restart without the setting afterwards.
- [ ] The console shows no error and no policy violation ("Refused to …" or "Content Security Policy"); the network panel shows only requests to `localhost:3000`: the page, its stylesheet and its script (both under `/signin/`) and `GET /api/v1/session` (answering 401).
- [ ] In the network panel, the page's answer has these headers: `content-security-policy: default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `x-frame-options: DENY`, `referrer-policy: no-referrer`, `cache-control: no-store`, `x-content-type-options: nosniff` and `cross-origin-opener-policy: same-origin`. The stylesheet, the script and `/signin/link` carry the same six.
- [ ] "name" and an empty field each give "That does not look like an email address." under the field, with no request in the network panel, and the field is marked as wrong. The button does not move when the message appears.
- [ ] `owner@example.com` shows "Sending…" on the button for a moment, then "Check your mail" with "If owner@example.com has an account, a sign-in link is on its way. It works once and for 15 minutes." The request was `POST /api/v1/signin/request` with the body `{"email":"owner@example.com"}`, `content-type: application/json` and `Origin: http://localhost:3000`.
- [ ] `nobody@example.com` gives exactly the same screen: the page does not say whether an address has an account.
- [ ] An address holding markup, such as `x<b>bold</b>@example.com`, appears as typed, angle brackets included, never in bold.
- [ ] "try another address" goes back to the form with the cursor in the field, without loading the page again.
- [ ] Eleven requests within 15 minutes from this machine are not limited (a loopback address is no network to count), so "Too many requests. Wait a few minutes and try again." cannot be seen here; note that it was not checked by hand.
- [ ] With the server stopped, the button gives "Something went wrong. Try again in a moment." and comes back. Start the server again.

## A slow network

Set the network panel's throttling to its slowest preset ("Slow 3G" or "GPRS") for these, and back to none afterwards.

- [ ] On `/signin`, "Send me a sign-in link" reads "Sending…" and cannot be pressed while the request runs; pressing it again, and pressing Enter in the field, sends no second request.
- [ ] On the link page, "Sign in" reads "Signing in…" and a second press sends nothing.

## The link page

- [ ] Open the link from "Set up" step 4. The address bar shows `http://localhost:3000/signin/link` with no `#c=…` once the page has loaded, and the page shows "Finish signing in", "Press the button to sign in on this browser.", the button "Sign in" and "You stay signed in here for 30 days of use. If you did not ask for this link, close this page: nothing happens."
- [ ] The network panel shows no request to `/api/v1` before the press, and no request anywhere carries the code in its address or in a `Referer` header.
- [ ] Pressing "Sign in" shows "Signing in…", sends one `POST /api/v1/signin/complete` with the body `{"code":"dpl_…"}` and `Origin: http://localhost:3000`, and lands on `/tours`, the dashboard's first page. The answer's `Set-Cookie` is `__Host-dp_session=…; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=34560000`.
- [ ] The Back button from `/tours` never shows the link page with its code: the Tours page took the link page's place in the history, so Back goes to whatever was open before the link (or does nothing in a new tab). A long press on Back (the tab's own list) shows no address with `#c=` in it. Reloading `/tours` keeps you signed in.
- [ ] After signing in, open the browser's own history page (Chrome: `chrome://history`; Firefox: Library › History) and write down exactly what it lists for the link: the address with `#c=…`, the address without it, or nothing. The page cannot take back what the browser recorded when it opened the link; the code is spent by then, and an unused one expires in 15 minutes, but the result decides whether the guide should say so.
- [ ] Open a new link, and before pressing, reload the page: it shows "This sign-in link no longer works" with no request, because the code left the address bar when the page first loaded. That link still works once if opened again from the terminal.
- [ ] Opening the same link again, in this browser or the other one, and pressing "Sign in" gives "This sign-in link no longer works", "A link works once and for 15 minutes. Ask for a new one and use the newest mail." and "Send me a new link", which goes to `/signin`.
- [ ] `http://localhost:3000/signin/link` with nothing after it, and with `#c=abc`, shows the same "This sign-in link no longer works" at once, with no request.
- [ ] An expired link: print a new one with the test tool, wait 16 minutes, open it and press "Sign in": "This sign-in link no longer works".

## The account page, storage and signing out

The account page is a dashboard page now, at `/account`, and its storage block moved to the Storage page. Their checks, signing out included, are in [the dashboard's check](dashboard-browser-check.md) ("The Account page" and "The Storage page"). Here only this:

- [ ] `/signin` while signed in goes straight to `/tours`.
- [ ] After the dashboard's check, the Application (Storage) panel shows nothing of this site in local storage, session storage or IndexedDB, and the only cookie it ever had was `__Host-dp_session`.

## Keyboard, phone width and colours

- [ ] Every page works with the keyboard alone: Tab reaches the field, each button and each link in order, each shows a visible focus ring, and Enter in the email field sends the form.
- [ ] With a screen reader (or the accessibility panel), the messages under the field are announced when they appear.
- [ ] At 320 pixels wide (the developer tools' device mode) every page fits without a sideways scroll, and a long email address wraps inside the card.
- [ ] With the system set to dark, every page is dark, with readable text and a visible focus ring; set to light, light.
- [ ] With JavaScript switched off, each page shows "This page needs JavaScript." under "Mythicshot"; the sign-in form sends nothing anywhere.

## Two addresses (optional)

The same pages on a site with two addresses. Chrome and Firefox send every name ending in `.localhost` to this computer; if yours does not, skip this part and note it. The repository's docs tests allow only placeholder host names in a guide, so the two names are described here rather than written out: for the tours address the word tours, and for the app address the word app, each followed by `.localhost:3000`.

1. Stop the server, unset `SITE_HOST` in both terminals, and set `TOURS_HOST` and `APP_HOST` to those two names in both. Make a new scratch folder and setup code as in step 2, and start the server.
2. The wizard is on the tours address only: open `/setup` there and finish it. Make the admin and print a link in the second terminal as in step 4; the link now names the app address.

- [ ] `/signin` and `/signin/link` on the tours address answer `{"error":"not_found"}`; on the app address they work as above.
- [ ] Signing in through the printed link works, and the cookie is kept for the app address only: the tours address's own pages carry no `Cookie` header in the network panel.

## Open sign-up (optional)

Stop the server and start it again in the first terminal with sign-up open, a test header for the visitor's address (a loopback address is no network the site can tell, and a sign-up link goes only to a visitor whose network it can), and room for one account a day. Mail is off here, so no sign-up mail is sent; step 4 makes a link by hand in the second terminal, as the mail would carry it. In the browser, send the header `X-Test-Client: 203.0.113.5` with every request (in Chrome's network conditions or with Firefox's request headers), and keep it on for this section.

```sh
SIGNUP=open SIGNUP_DAILY_LIMIT=1 CLIENT_ADDRESS_HEADER=X-Test-Client node dist/node/entry.js
```

1. [ ] `http://localhost:3000/signin` shows the heading "Sign in or sign up", the lead "Enter your email address and we will send you a link. It signs you in, or makes your account if you are new. There is no password.", the button "Send me a link", and no line about invites.
2. [ ] `owner@example.com` and `nobody@example.com` each give "Check your mail" with "If <address> can be used here, an email is on its way. Its link works once and for 15 minutes.", the same for both.
3. [ ] `http://localhost:3000/signup` with nothing after the address shows "This link no longer works", the line about reloading, and "Ask for a new link", which leads to `/signin`.
4. [ ] In the second terminal, make a sign-up link for `newcomer@example.com` and open the address it prints:

   ```sh
   node -e "const {DatabaseSync}=require('node:sqlite');const c=require('node:crypto');const code='dpn_'+c.randomBytes(20).toString('hex');const db=new DatabaseSync(require('node:path').join(process['env'].DATA_DIR,'db.sqlite'));const now=Date.now();db.prepare('INSERT INTO signup_code (hash,email,created_at,expires_at) VALUES (?,?,?,?)').run(c.createHash('sha256').update(code).digest('hex'),'newcomer@example.com',now,now+900000);console.log('http://localhost:3000/signup#'+code)"
   ```

   The page shows "Choose your username" with "This account will belong to newcomer@example.com, the address this link was sent to. Your username is how you appear here, and it cannot be changed later." The address bar no longer shows the part after `#`.
5. [ ] "Mara" (a capital) and "x" each give "Use 3 to 30 lowercase letters, digits and hyphens, starting with a letter." with no request. "checker" and "che-cker" (the admin's name, and the same with a hyphen) each give "That username is taken. Try another."
6. [ ] "newcomer" shows "Creating…", then the Connections page signed in as the new account. Reloading the sign-up page (or opening the same link again) shows "This link no longer works".
7. [ ] Sign out, make a second link for `second@example.com` as in step 4, and open it: the day's one account is made, so the page shows "Sign-up is paused for today", "As many accounts as the site takes in a day were made today (UTC). Ask for a new link tomorrow." and "Back to sign in".
8. [ ] Make a link for `owner@example.com` as in step 4 and open it: "This address already has an account" with "Sign in instead.", a link to `/signin`.
9. [ ] Restart with `SIGNUP_DAILY_LIMIT=0` and open a new link made as in step 4: "Sign-up is closed", "This site is not taking new accounts." and "Back to sign in". The sign-in page still says "Sign in or sign up".
10. [ ] Stop sending the `X-Test-Client` header and open a new link: the page shows "This site cannot take this request. Ask the site's operator." with "Try again". Restart without `SIGNUP` and `CLIENT_ADDRESS_HEADER`: the sign-in page is the invite-only page again, and `/signup` is not found.

## Afterwards

- [ ] Stop the server and remove each scratch data folder printed in step 2 (and in "Two addresses").
