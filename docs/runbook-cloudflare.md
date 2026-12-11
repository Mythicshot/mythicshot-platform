# Runbook: Cloudflare

> [!WARNING]
> Draft: this runbook has not yet been run end to end on a real Cloudflare account. It is written from the code in this repository and from Cloudflare's documentation. Steps that could not be confirmed from either are marked **Unconfirmed**.

This runbook puts the platform on Cloudflare Workers, with its database in D1 and its images in two R2 buckets. Cloudflare runs the app, stores the data and serves HTTPS. One command, `npm run setup:cloudflare`, does the setting up for you: it asks two questions and does the rest. You do not need a domain to start.

Examples use `tours.example.com` for your own address, `images.example.com` for the optional separate images address, and `demo-platform.<your-account>.workers.dev` for Cloudflare's free address. Put your own in their place.

## Contents

- [What you need before you start](#what-you-need-before-you-start)
- [Quick path](#quick-path)
- [What the command does](#what-the-command-does)
- [Your address](#your-address)
- [Two addresses](#two-addresses)
- [Published images](#published-images)
- [Signing settings for uploads straight to storage](#signing-settings-for-uploads-straight-to-storage)
- [The setup wizard and Mythicshot](#the-setup-wizard-and-mythicshot)
- [Manual setup, step by step](#manual-setup-step-by-step)
- [Update](#update)
- [Back up and restore](#back-up-and-restore)
- [A safety copy of the files](#a-safety-copy-of-the-files)
- [If the setup wizard's answer was lost](#if-the-setup-wizards-answer-was-lost)
- [Removal](#removal)
- [Costs](#costs)
- [Billing prices](#billing-prices)
- [Accounts and mail](#accounts-and-mail)
- [Mail](#mail)
- [Troubleshooting by symptom](#troubleshooting-by-symptom)
- [Pages this runbook relies on](#pages-this-runbook-relies-on)

## What you need before you start

1. A Cloudflare account. The Free plan is enough to start. R2 has to be enabled once in the dashboard (R2 object storage) before Wrangler can list or create buckets: on an account without it, Wrangler's bucket list stops with "Please enable R2 through the Cloudflare Dashboard" (code 10042), and the command then says what to do. **Unconfirmed:** whether enabling R2 asks for a payment method is not stated on the pages read.
2. A computer (Windows, macOS or Linux) with Node 24 or later and a copy of this repository. Nothing else needs installing: Wrangler, Cloudflare's command-line tool, comes with the repository's packages.
3. A domain is optional. Without one, the platform runs on Cloudflare's free `workers.dev` address, and you can add your own address later without moving any data. To use your own address, its domain must be active on your Cloudflare account (see [Your address](#your-address)).
4. About 15 minutes, most of it Wrangler signing in and deploying. Moving a domain's DNS to Cloudflare takes longer: the registrar's nameserver change can take hours to be seen. **Unconfirmed:** the timing is an estimate, not measured on a real account.

## Quick path

1. In the repository's folder, install the packages.

```sh
npm ci
```

2. Sign Wrangler in to your Cloudflare account. It opens a browser to sign in. On a computer without a browser, add `--device` and open the address it prints on another device.

```sh
npx wrangler login
```

3. Run the guided setup and answer its questions: a name for the install (press Enter for `demo-platform`), and the address: "I don't have a domain yet" (Cloudflare's free address) or your own, such as `tours.example.com`. For your own address it asks you to type the hostname once, to confirm that whatever it points to today will be replaced. Before changing anything it shows the plan and the account it will use.

```sh
npm run setup:cloudflare
```

4. At the end it prints the setup wizard's address and the setup code, once. Open the address, enter the code and follow the wizard (see [The setup wizard and Mythicshot](#the-setup-wizard-and-mythicshot)).

To see first what it would do without changing anything, run it with `--dry-run`. If it stops half-way, fix what it reports and run the same command again: it picks up where it stopped.

```sh
npm run setup:cloudflare -- --dry-run
```

> [!WARNING]
> The setup code is printed once and stored nowhere on your computer. Keep it until you finish the wizard; there is no limit on wrong guesses, so never share it.

## What the command does

It says each step before doing it, and every step can be run again: it looks first and reuses what it finds.

| Step | What happens | On a second run |
|---|---|---|
| 1 | Checks Node 24 or later and that Wrangler is installed | Same |
| 2 | Checks Wrangler is signed in (`npx wrangler whoami`) to exactly one account, and names that account in its plan (an email address in the name is hidden). If not signed in, or the login can use several accounts and `CLOUDFLARE_ACCOUNT_ID` does not choose one, it says what to do and stops before anything else | Same |
| 3 | Asks for the name and the address | Keeps the answers of the first run |
| 3a | If a database, bucket or Worker with that name already exists and this checkout has not set it up, lists what it found and stops unless you confirm with `--adopt-existing` or by typing the name; `--yes` is not enough | Not asked: the install is this checkout's |
| 3b | For a new own address, warns that whatever the hostname has today will be replaced (see [Your address](#your-address)) and stops unless you confirm with `--replace-existing-domain` or by typing the hostname; `--yes` is not enough | Asked again only when the address differs from the one in `wrangler.deploy.jsonc`. An address counts as confirmed once it is in that file, so a route added there by hand is never asked about |
| 4 | Creates the D1 database (named after the install) if it does not exist, then writes `wrangler.deploy.jsonc` (step 5), then creates the buckets `<name>-drafts` and `<name>-public` if they do not exist. Neither bucket gets public access | Reuses them and says so; it never recreates or deletes one |
| 5 | Writes `wrangler.deploy.jsonc`: your install's Wrangler settings, built from `wrangler.jsonc` with your names, database id and address, and on a later run the settings it already had. Git ignores it. The secrets the command knows are never written to it | Skipped when nothing changed |
| 6 | Applies the migrations to the remote database | Skipped when all are applied |
| 7 | Deploys the Worker. Until a deploy succeeds, a new own address is recorded in `wrangler.deploy.jsonc` as confirmed but not attached yet, also across runs that stop earlier. If Wrangler reports that it could not attach the address, the command takes it out again (back to the address attached before, if any) and says what to do, so the next run is not stuck. On any other failure it keeps the address, shows Wrangler's error, and the next run tries again | Skipped when nothing changed and no address is waiting to be attached |
| 8 | Generates a setup code (32 hex characters from Node's cryptographic random source) and stores it as the Worker secret `SETUP_CODE`, handing it to Wrangler on standard input so it never shows in the process list or a file | Kept and not shown again |
| 9 | Prints the setup wizard's address and the setup code | Prints the address only |

It never deletes a database, bucket, Worker or secret. Two things it does replace, each only after the confirmation above: the code of a same-named Worker it adopts, and whatever DNS record or Worker domain a new own address had. Removing an install is a manual procedure (see [Removal](#removal)).

### Modes and options

Run them as `npm run setup:cloudflare -- <mode> <options>`; the `--` passes the words on to the command.

| Command | What it does |
|---|---|
| `npm run setup:cloudflare` | Sets up, or completes a setup that stopped half-way |
| `npm run setup:cloudflare -- status` | Shows what exists on the account, whether migrations are pending and whether the setup code is set. Changes nothing |
| `npm run setup:cloudflare -- update` | Refreshes `wrangler.deploy.jsonc` from the repository's `wrangler.jsonc`, keeping the vars, bindings, schedule and other settings your file has (see [Update](#update)), applies new migrations, then deploys. Never touches the setup code, another secret or the data |
| `npm run setup:cloudflare -- --dry-run` | Makes only reading calls and prints every changing command instead. Works with `update` too |
| `npm run setup:cloudflare -- --yes` | Takes the defaults instead of asking; needed when there is no terminal to ask in |
| `npm run setup:cloudflare -- --name tours` | Names the install `tours` instead of `demo-platform` (lowercase letters, digits and hyphens, 3 to 56 characters) |
| `npm run setup:cloudflare -- --domain tours.example.com` | Uses your own address, on a domain active on this account |
| `npm run setup:cloudflare -- --no-domain` | Uses only the free `workers.dev` address |
| `npm run setup:cloudflare -- --domain tours.example.com --replace-existing-domain` | Confirms that the new address may replace the DNS record or Worker domain it has today (instead of typing the hostname at the prompt) |
| `npm run setup:cloudflare -- --adopt-existing` | Confirms taking over a database, bucket or Worker that already has the install's name (instead of typing the name at the prompt) |
| `npm run setup:cloudflare -- --new-setup-code` | Replaces the setup code; for when it was lost before setup was finished |
| `npm run setup:cloudflare -- --help` | Shows the modes and options |

One checkout holds one install. For a second install, use a second copy of the repository with a different name, such as `npm run setup:cloudflare -- --name tours-two`. With the same name, the second copy would find the first install's database, buckets and Worker, and the command stops there instead of taking them over.

If your login can use several Cloudflare accounts, the command stops and lists them. Choose one by setting `CLOUDFLARE_ACCOUNT_ID` to its id (on the account's overview page in the dashboard) for the command; Wrangler reads the same setting. An `account_id` written into `wrangler.jsonc` takes precedence over it in Wrangler, so the command uses and names that account instead, and stops if the two disagree, if that account is not one your login can use, or if `wrangler.jsonc` and `wrangler.deploy.jsonc` set different values. On macOS or Linux, put `CLOUDFLARE_ACCOUNT_ID=<account id>` in front of the command; in PowerShell, run `$env:CLOUDFLARE_ACCOUNT_ID = "<account id>"` first.

## Your address

### Start without a domain

Each Cloudflare account can have one `workers.dev` subdomain, and a Worker can be deployed there without any domain of yours. Its address is `https://<worker name>.<your account subdomain>.workers.dev`, such as `https://demo-platform.<your-account>.workers.dev` ([workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)). In the guided command this is the first choice, "I don't have a domain yet".

Limits Cloudflare states for it, on the same page:

- It is meant for personal or hobby projects; Cloudflare recommends a route or custom domain for production.
- Cloudflare's Browser Integrity Check is always on for `workers.dev` and cannot be turned off. It can refuse some automated clients that send a default library User-Agent, before the app runs (error 1010). `scripts/publish.ts` sends its own User-Agent for this reason. **Unconfirmed:** whether Mythicshot's requests pass it.
- The Worker's name, which is the install's name, must be 63 characters or fewer.

An account that has never deployed a Worker may not have registered its subdomain yet. **Unconfirmed:** in that case Wrangler's deploy asks to register one (this is read from Wrangler's source, not seen on an account), and the guided command runs Wrangler without a terminal for it to ask in, so the deploy stops with Wrangler's message. Register the subdomain in the dashboard under Workers & Pages, then run the same command again.

With one address, which is what this runbook sets up, nothing in the app depends on the address: the setup wizard checks that a request comes from the same host it was opened on, whatever that host is; the published-tour page allows images only from its own address; and the wizard shows the address it was opened on as the server address for Mythicshot. The test suite runs all of this against `tours.example.com`, and the same pages were seen working under `wrangler dev` on `localhost`.

### Add your domain later

When your domain is active on the account, run the command again with it:

```sh
npm run setup:cloudflare -- --domain tours.example.com
```

Because the address is new, the command first warns what attaching it replaces and asks you to type the hostname (or pass `--replace-existing-domain`). It then adds the address to `wrangler.deploy.jsonc` and deploys; Cloudflare creates the DNS record and the certificate ([Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)). The database, the buckets, the setup code and every tour stay as they are. What changes for you: the server address in Mythicshot's settings (Settings › Output › Tour publishing), and the address you share for published tours. The `workers.dev` address keeps answering, so links already shared keep working. **Unconfirmed:** that both addresses answer at once has not been seen on a real account.

> [!WARNING]
> Attaching an address takes it over: if the hostname already has a DNS record (a website, a mail service, anything) or is another Worker's custom domain, the deploy points it at this platform instead, without asking again. Wrangler run without a terminal does this, and the command cannot look the hostname up first, so it makes you confirm. Check the domain's DNS records in the dashboard before you confirm, and use a hostname nothing else uses, such as `tours.example.com`.

### Your domain is already on Cloudflare

Choose "My own address" in the command, or pass `--domain tours.example.com`. After the takeover warning above and your confirmation, the command attaches it as a Workers Custom Domain, which needs an active zone on the account ([Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)). The certificate can take a few minutes after the first deploy.

### Your domain is registered elsewhere

A Workers Custom Domain needs an active Cloudflare zone, and the pages read describe no way to point a domain run elsewhere at a `workers.dev` address. When you answer that the domain is not on Cloudflare yet, the command explains the options below, sets the platform up on the free `workers.dev` address so you can start using it, and tells you the command to run once the domain is ready. These are the two ways Cloudflare's documentation gives:

1. **Move the domain's DNS to Cloudflare** (Free plan). The domain stays registered where it is; only its nameservers change. Add the domain under Domains in the dashboard, pick a plan, review the DNS records it found, then change the nameservers at your registrar to the two Cloudflare gives you ([Onboard a domain](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/)). Once it shows as active, run `npm run setup:cloudflare -- --domain tours.example.com`.
2. **Keep your DNS where it is, with a partial (CNAME) setup.** Cloudflare proxies chosen hostnames while your DNS provider stays in charge, and you add a CNAME record for each at your provider. It is only available on the Business and Enterprise plans ([Partial setup](https://developers.cloudflare.com/dns/zone-setups/partial-setup/)). **Unconfirmed:** the Custom Domains page does not say whether a Custom Domain works on a partial zone; the [Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/) page runs a Worker on a hostname that has a proxied DNS record, which on a partial zone you would set up by hand.

For someone who already has a different domain on Cloudflare, there is a third, advanced way: Cloudflare for SaaS lets a hostname on a domain run elsewhere point by CNAME at a zone on your account, with 100 such hostnames included on every plan, and a Worker can serve them ([Get started](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/getting-started/), [plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/), [Workers as your fallback origin](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/)). The command does not set this up. **Unconfirmed:** it has not been tried with this app.

> [!WARNING]
> If the domain uses DNSSEC, turn it off at the registrar before changing nameservers, or the domain can become unreachable.

## Two addresses

The platform can serve two host names in two roles, a tours address such as `tours.example.com` and an app address such as `app.example.com`; what each answers is in [One address or two](../README.md#one-address-or-two) in the README. On Cloudflare the two names are two vars of the Worker, `TOURS_HOST` and `APP_HOST`, beside `PUBLIC_IMAGE_BASE` in `wrangler.jsonc`. Both are empty there, which is one address: the Worker checks no host name and answers on your own address and on the `workers.dev` address alike, as the rest of this runbook describes.

**Unconfirmed:** nothing in this section has been run on a real Cloudflare account. It is written from the Worker's code and from the tests of the guided command, which run against a stand-in for Wrangler.

Two addresses on Cloudflare wait for a later version. The guided command sets up one address: on a new install it writes both empty into `wrangler.deploy.jsonc`, it has no option for a second domain, and it attaches one custom domain only. A second `routes` entry added to that file by hand stops it with "wrangler.deploy.jsonc has routes this command did not write; it handles one custom domain only." So the app address cannot be attached with this command yet, and until it can, leave both vars empty.

```jsonc
"vars": { "PUBLIC_IMAGE_BASE": "", "TOURS_HOST": "", "APP_HOST": "" }
```

The command never sets, checks or shows the two vars, but it keeps a pair that was set by hand in `wrangler.deploy.jsonc`: `update`, and a later run of the setup, write both values back exactly as they found them. What such a pair does is the Worker's own behaviour.

| The two vars | What the Worker answers |
|---|---|
| Both empty (what the command writes) | One address: every host name is answered, the `workers.dev` address included |
| Both set, to two different host names | The two names in their roles, as in the README. Every other host name, the `workers.dev` address included, gets an empty answer with status 421 on every path except `/healthz` |
| One without the other, a value that is not a plain host name, or the same name twice | Every request, `/healthz` included, answers `500` with `{"error":"misconfigured"}` until the pair is corrected or emptied |

A Worker cannot refuse to start, which is why a pair that cannot be used closes every path instead. Each such request logs one fixed line after `hosts: `, naming the var and never its value; `npx wrangler tail --config wrangler.deploy.jsonc` shows it, and the README lists the lines.

> [!WARNING]
> Setting the two vars by hand can take the whole site down at the next deploy: a pair that cannot be used answers 500 everywhere, and a pair that can be used refuses the `workers.dev` address and every name that is not one of the two.

A third var, `IMG_HOST`, is optional: the host name of an address for shared images and clips, such as `img.example.com`, only beside both of the other two, as in [An optional third address for images and clips](../README.md#an-optional-third-address-for-images-and-clips) in the README. Without it, images and clips answer on the tours address. It is not in `wrangler.jsonc` and not the same as `PUBLIC_IMAGE_BASE` below. Like the other two it waits for a later version of the guided command, which attaches no third domain; the command keeps a value set by hand, and on its own or naming the same host as another var it answers `500` everywhere, as in the table above.

To go back to one address, set both vars to an empty string in `wrangler.deploy.jsonc`, as in the block above, remove an `IMG_HOST` var if there is one, and deploy with the update command. With both empty the command writes them empty again, and the Worker answers on every address as before.

```sh
npm run setup:cloudflare -- update
```

**How to tell it worked:** `/healthz` prints `{"ok":true}` on your own address and on the `workers.dev` address.

## Published images

By default the app serves published images itself on `/p/<name>`, reading them from the public bucket through the Worker's own binding (`PUBLIC_IMAGE_BASE` is empty). That is the same code on Workers as under `wrangler dev` and in the container, so there is one address only: no second address for images, no header rule, and no public access on either bucket. The app sends each image with `X-Content-Type-Options: nosniff` and a sandboxing Content-Security-Policy, and only serves names of images that are published.

The cost: each image a visitor's browser loads is one Worker request, plus one database read and one bucket read. Viewing a tour costs about one request for the page, two for the player's script and stylesheet, and one per image. The Free plan allows 100,000 Worker requests a day ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)); past that, requests fail with error 1027 until the limit resets at midnight UTC ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)). So a tour of 20 images uses about 23 requests the first time a visitor opens it, or roughly 4,000 first views a day on the Free plan. Images are sent as cacheable for a year, so a visitor's browser does not ask for them again. The Workers Paid plan includes 10 million requests a month, at a minimum of 5 US dollars a month for the account, with additional requests at 0.30 US dollars per million (same pricing page).

### Optional later step: a separate address for images

For heavier use, the public bucket can serve images itself on an address of its own, so image views stop counting as Worker requests. This needs a domain on the account. The bucket's `r2.dev` address is rate-limited and meant for development only, so do not use it.

1. In the dashboard, open R2 object storage, then Overview, and select the public bucket (`demo-platform-public`).
2. Select Settings. Under Custom Domains, select Add.
3. Enter `images.example.com` and select Continue.
4. Review the DNS record it will add, then select Connect Domain. The status changes from Initializing to Active within a few minutes. The hostname must be on a zone in the same Cloudflare account as the bucket ([R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/)).
5. On the zone of `images.example.com`, add a response header transform rule that matches that hostname and sets these two headers on every response, the same ones the app sends when it serves images itself:

```text
X-Content-Type-Options: nosniff
Content-Security-Policy: default-src 'none'; sandbox
```

6. In `wrangler.deploy.jsonc`, set `PUBLIC_IMAGE_BASE` under `vars` to that address, with no slash at the end, then run `npm run setup:cloudflare -- update`. The command keeps this value from then on.

```jsonc
"vars": { "PUBLIC_IMAGE_BASE": "https://images.example.com" }
```

The published-tour page builds each image address as `PUBLIC_IMAGE_BASE` plus `/p/<name>`, which is the object's key in the bucket, and its Content-Security-Policy allows images only from that origin. The value must be an `https://` address; anything else blocks every image.

> [!WARNING]
> Never give the drafts bucket public access or a custom domain: drafts must only be reachable with the API token.

**Unconfirmed:** the dashboard path for the transform rule, and whether the zone's cache keeps serving an image after unpublish deletes it (images are sent with `Cache-Control: public, max-age=31536000, immutable`). This step can only be checked on a real deploy.

## Signing settings for uploads straight to storage

Optional, and unused until a later version lets Mythicshot send its files straight to the drafts bucket; [Signing settings for uploads straight to storage](../README.md#signing-settings-for-uploads-straight-to-storage) in the README says what they are for. Until then they change nothing, set or not. They need a second R2 API token, limited to the drafts bucket alone with "Object Read & Write". The four go together or not at all:

- `R2_ACCOUNT_ID` and `R2_PRIVATE_BUCKET` as vars in `wrangler.deploy.jsonc`: the account id, and the name of the bucket the `DRAFTS` binding is bound to (`demo-platform-drafts` unless you chose another name). `update` keeps both.
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` as Worker secrets, never vars: `npx wrangler secret put R2_ACCESS_KEY_ID --config wrangler.deploy.jsonc`, and the same for `R2_SECRET_ACCESS_KEY`. A run of the command warns of either one written as a var.

`R2_PRIVATE_BUCKET` must name the bucket bound as `DRAFTS`, the drafts store. The site cannot check it: with another bucket's name, every upload straight to storage would land where the site never looks, and be refused as missing.

Not yet tried on Cloudflare: whether the binding gives back the checksum of a file written with a signed address. The site takes no such file whose checksum it cannot read, so this must be tried at Cloudflare before uploads straight to storage are switched on there.

With the four set, the scheduled handler also runs the clean-up of upload addresses that were handed out and never used, after the storage sweep: at most 10 a run within the run's call budget, each file removed in two passes an hour apart, counts only in the log, noted as the timer job `direct-sweep` ([Upload addresses: the record and the clean-up](../README.md#upload-addresses-the-record-and-the-clean-up) in the README). It runs with or without the four settings, since removing a file needs only the `DRAFTS` binding, so a setting broken later never stops it or a removal. The timer job is recorded but not yet watched by the monitor. No version hands out an address yet, so it finds nothing. Going back to 0.1.91 keeps the table `direct_put`, which that version ignores: an account deleted there leaves its rows behind. A write that lands after the second pass leaves a file no row names; an operator's listing that compares the bucket with every table that names a file is a known follow-up, not built.

**How to tell it worked:** nothing shows yet. Some of the four without the rest, or one that cannot be used, is one line in the Worker's log naming the setting, and nothing changes.

## The setup wizard and Mythicshot

1. Open the setup wizard at the address the command printed, such as `https://tours.example.com/setup`. Open it on the address Mythicshot will use: the wizard shows the address it was opened on as the server address.
2. **Step 1 of 4:** enter the setup code and press Continue.
3. **Step 2:** enter a workspace name (1 to 80 characters) and the owner's email, and press Continue.
4. **Step 3:** the API token is shown once. Copy it into your password manager, tick "I've saved the token", and press Continue.
5. **Step 4:** in Mythicshot, open Settings › Output › Tour publishing, paste the server address and the token, and press Test connection. The wizard changes to "Mythicshot is connected." Press Finish.

After that, every setup address answers "not found", and the setup code opens nothing.

> [!WARNING]
> The API token works like a password: anyone holding it can upload to and unpublish every tour in the workspace.

**How to tell it worked:** opening `/setup` again shows `{"error":"not_found"}`.

## Manual setup, step by step

For people who prefer to run each step themselves. The guided command runs these same commands; `npm run setup:cloudflare -- --dry-run` prints them with your names filled in. Run them in the repository's folder after `npm ci`.

### M1. Sign Wrangler in

```sh
npx wrangler login
```

**How to tell it worked:** `npx wrangler whoami` shows your account.

### M2. Create the database

```sh
npx wrangler d1 create demo-platform
```

It prints the new database's id.

### M3. Create the two buckets

Drafts and published images live in separate buckets, so a draft can never be reached by a public address. Bucket names may use lowercase letters, digits and hyphens, 3 to 63 characters.

```sh
npx wrangler r2 bucket create demo-platform-drafts
```

```sh
npx wrangler r2 bucket create demo-platform-public
```

**How to tell it worked:** both buckets appear under R2 object storage in the dashboard.

### M4. Write your install's settings

Copy `wrangler.jsonc` to `wrangler.deploy.jsonc` (Git ignores it), and in the copy:

1. Replace the placeholder `database_id` (`00000000-0000-0000-0000-000000000000`) with the id from M2. If you chose another name than `demo-platform`, change `name`, `database_name` and both `bucket_name` values to match.
2. Add `"workers_dev": true`, so the free address stays on.
3. Only with your own domain, already active on the account: add a `routes` entry beside `vars`.

```jsonc
"routes": [{ "pattern": "tours.example.com", "custom_domain": true }]
```

The repository's `wrangler.jsonc` keeps its placeholders; it is also what `wrangler dev` and the tests use. Every command below names your copy with `--config`.

### M5. Apply the migrations

```sh
npx wrangler d1 migrations apply demo-platform --remote --config wrangler.deploy.jsonc
```

**How to tell it worked:** it lists `0001_init.sql`, `0002_guide_cards.sql`, `0003_publish.sql` and `0004_publish_steps.sql` as applied. Running it again says there is nothing to apply.

### M6. Deploy

```sh
npx wrangler deploy --config wrangler.deploy.jsonc
```

It prints the Worker's `workers.dev` address. Until the setup code is set in the next step, `/setup` answers `{"error":"not_found"}`. That is on purpose: setup stays closed without a code.

**How to tell it worked:** `curl https://tours.example.com/healthz` (or the `workers.dev` address) prints `{"ok":true}`. A new custom domain's certificate can take a few minutes.

### M7. Set the setup code

The setup code lets the first person who has it claim the platform. Generate it; never invent one. Any of these prints 32 random hex characters:

```sh
openssl rand -hex 16
```

```sh
node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))"
```

Then store it as a secret. Wrangler asks for the value; paste the code there, not on the command line, so it stays out of your shell history. This deploys a new version of the Worker at once.

```sh
npx wrangler secret put SETUP_CODE --config wrangler.deploy.jsonc
```

Keep the code only until you finish the wizard. Neither Wrangler nor the dashboard shows a secret's value again.

> [!WARNING]
> There is no limit on wrong guesses on Cloudflare, so a short or made-up code can be guessed and the platform claimed: always use a generated one.

**How to tell it worked:** `/setup` now shows "Set up your tour site". Go on with [The setup wizard and Mythicshot](#the-setup-wizard-and-mythicshot).

## Update

1. Get the new version of the repository. Your `wrangler.deploy.jsonc` is not part of it and stays.
2. Install its packages.

```sh
npm ci
```

3. Run the update. It refreshes `wrangler.deploy.jsonc` from the new `wrangler.jsonc`, applies any new migrations, then deploys. Add `--dry-run` to see the commands first. **Unconfirmed:** migrating before deploying assumes each migration only adds to the schema, which holds for the migrations so far.

What the refresh keeps from your `wrangler.deploy.jsonc`: every top-level var, whatever its name, your value winning over the template's (such as `PUBLIC_IMAGE_BASE`, `TOURS_HOST`, `STORAGE_ALLOWANCE_BYTES`, the mail vars, the Stripe vars, `BILLING_REMOVAL` and the audit trim's vars); `workers_dev` when the file sets it to `true` or `false` (any other value stops the run); your entries for the bindings `DB`, `DRAFTS` and `PUB` as they are (bucket and database names, `jurisdiction`, `migrations_table` and any other field), with the template filling only fields an entry lacks; every binding and list entry you added; a schedule under `triggers`, each cron listed once; and any setting the template does not have, such as `keep_vars`, `limits`, `env` or `build`, which every run that writes or dry-runs names in one line. A `build` setting gets a warning of its own, since Wrangler runs its command on your computer before every deploy.

Your `env` blocks are kept exactly as you wrote them, except that a known secret written as a var in one is left out. Each `env.<name>` is its own scope: declaring `DB` or another binding name again inside one is normal. Within one scope (the top level, or one `env.<name>`) a binding name used twice, or `DB`, `DRAFTS` or `PUB` used for another kind of binding, stops the run with a line naming it.

The app's static files: `wrangler.jsonc` has an `assets` setting, bound as `ASSETS`, with the checkout's `static/` folder and `run_worker_first` on. The refresh always takes it from the template. If your file has an `assets` setting that differs from the template's, the run stops and asks you to settle it by hand, and a binding of yours named `ASSETS`, at the top level or in an `env` block, stops the run too. It names no resource of yours, so the command creates nothing for it: each deploy has Wrangler upload the folder's one file, `static/dash/clip-worker.<hash>.js` (the clip editor's worker, about 320 KB), as the Worker's static assets, and every request still goes to the Worker first, which answers that file itself with the dashboard's headers.

Migrations go to the database bound as `DB` (the command names the binding, not a database name), and running setup again looks for, and if need be creates, the database and buckets your file is bound to, a bucket in its jurisdiction, so it never creates an unused one of the default name.

What it takes from the new `wrangler.jsonc`: the settings the template has, such as `main`, `compatibility_date` and `observability`, over your file's values for them, except where your value is of another kind (a list where the template has an object, or the reverse) or the template's is `null`: then yours is kept and a line names the setting. A new plain value in a list, such as a cron or a compatibility flag, is added.

A new binding or list entry never arrives by itself. When the new `wrangler.jsonc` has a binding or list entry your file does not have (other than `DB`, `DRAFTS` and `PUB`, which a first setup names for you), or an `env.<name>` your file does not have, the run stops before any change, with a line naming it and its list. Add it to `wrangler.deploy.jsonc` by hand, with your own resource, then run the same command again. When the template changes one of its entries that you already have, such as a new `migrations_dir` for `DB`, yours is kept, and the command prints a line naming each field where your entry and the template's differ, never their values, so you can decide.

A setting or var that an older `wrangler.jsonc` wrote into your file stays there until you remove it by hand. Comments in `wrangler.deploy.jsonc` are not kept. Trailing commas and a byte-order mark are accepted in both files. If `wrangler.jsonc` cannot be read, the command stops before any change with a line that quotes nothing from the file.

What the deploy shows: of Wrangler's standard output only its result lines, the bundle size, the upload and triggers lines with their times, the addresses and schedules it deployed, and the version id. Everything else Wrangler prints there is not shown, with one line saying so, because it includes the list of bindings with the value of every var. Wrangler's error output is shown in full, so a deploy that fails shows Wrangler's error.

Secrets: the command never puts, deletes or reads a secret in an update. A secret it knows (`SETUP_CODE`, `SMTP_PASSWORD`, `SMTP2_PASSWORD`, `STRIPE_API_KEY`, `STRIPE_WEBHOOK_SECRET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) written as a var in either file, in any case and in any vars block, is named in a warning with the file and block, never with its value, and left out of the file it writes. Any other var whose name looks like a secret's (it contains SECRET, PASSWORD, TOKEN, PRIVATE_KEY, API_KEY or ACCESS_KEY) is kept as it is and warned about by name on every run; move it to `npx wrangler secret put` if it is one. **Unconfirmed:** that a deploy keeps the Worker's secrets, and that a var set only in the Cloudflare dashboard and not in `wrangler.deploy.jsonc` is removed by every deploy unless the file has `"keep_vars": true`, were read from the installed Wrangler, not tried against an account. Write such a var into the file.

```sh
npm run setup:cloudflare -- update
```

By hand, the same is `npx wrangler d1 migrations apply DB --remote --config wrangler.deploy.jsonc` (DB is the binding, so it reaches the database bound as `DB` whatever its name) and then `npx wrangler deploy --config wrangler.deploy.jsonc`.

The audit trim (0.1.78): apply migration 0029 (the update above does) before you set the var `AUDIT_TRIM` to `on`; while it is not on, the scheduled trim reads nothing.

**How to tell it worked:** `/healthz` prints `{"ok":true}` and Mythicshot's Test connection works.

Shared images and clips: from 0.1.47 their pages and files are sent with `Cache-Control: no-cache`, so a cache in front of the site (a tunnel's or a CDN's edge, a proxy) asks the site before it serves one again, and restricting, deleting or disabling an item takes effect at the next request on the site. A copy such a cache stored under 0.1.46 or earlier can still be served for up to an hour after the update (a page for up to a minute); purge the cache after the update if an item must stop being seen at once. A browser that already loaded a file keeps it.

> [!WARNING]
> A CDN or proxy rule in front of the site that overrides its cache headers, such as a "cache everything" rule with a lifetime of its own, would go on serving an image or clip after it is restricted. No such rule may cover `/i/` and `/r/`.

### Going back to an earlier version

Going back below the version that keeps accounts after removing their content (migration 0047), on a site with billing: stop the billing sweep first (turn the `billing-sweep` job off on the Admin page's scheduled jobs card, or remove its crontab entry) and switch removal off (BILLING_REMOVAL unset or anything but `on`). An older version's sweep mails its own three warnings, which say the account is closed, to every workspace whose content this version removed, and starts deleting those accounts: the database refuses that delete for 730 days after the content's removal (`content_kept_account`, from a trigger of migration 0047), so the older sweep stops with an error at the first one. An older sweep deletes the account together with the content on the removal day, and it reads a workspace whose content this version removed as still on its trial or ended clock with its warnings cleared, so it would send the three warnings again and then delete the account (whose dormant clock would have run 24 months). The older version ignores `content_removed_at`, `keeps_account` and the table `dormant_warning`; coming forward again, the next sweep goes on from them.

Going back below the version that finds prices by their lookup keys, on a site with billing: older versions need `STRIPE_PRICE_ID` (with `STRIPE_PRICE_ID_YEARLY` and `STRIPE_PRICE_ID_PERSONAL` for the plans they sell) and check each price's amount against the one their pages state (7.00 USD a month, 70.00 USD a year, 36.00 USD a year). Before going back, set those vars to the ids of the prices that carry the lookup keys and deploy; a price of another amount is not sold by the older version.

Going back below the version with the Personal plan on a site that sells it: remove `STRIPE_PRICE_ID_PERSONAL` first, deploy and wait 35 minutes, so every Personal checkout has expired. The older version reads a Personal subscriber as a monthly Essentials one: 5 GB, and the monthly price in the plan's title, while Stripe keeps charging the Personal price. Coming forward again, a Personal subscriber the older version took a notice for reads as Essentials (the larger allowance) until the next notice or read-back from Stripe stores its plan again.

Going back below 0.1.76 on a site that sells the yearly price: remove `STRIPE_PRICE_ID_YEARLY` first, restart (on Cloudflare, deploy) and wait 35 minutes, so every checkout made for a plan has expired. The older version offers the open pending checkout again whatever its plan, so a person who chose monthly could be shown a yearly checkout still open. Yearly subscribers keep paying their yearly price at Stripe; the older version's Account page shows them the monthly price in the plan's title.

Going back to a version before 0.1.38 is refused once a tour is restricted: on cPanel, `cpanel.sh` refuses it (unless `--no-restricted-tours-checked-by-hand` states that someone checked by hand, and only when it cannot read the database). On this route nothing checks it for you before you deploy an earlier version: only the database stands in the way, whose triggers make an earlier version's publish or rename of a restricted tour fail instead of making it public. Version 0.1.38 brings who may view a tour. A version before it does not know that setting, so once any tour has been made `people` or `me`, or is being changed to or from that, never deploy an earlier version on the same database: it could show that tour to anyone.

> [!WARNING]
> Do not go back to an earlier version once a tour is restricted; restore the backup taken before the update instead, which loses everything done on the site since it was taken.

Find out first with `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "SELECT (SELECT count(*) FROM tour WHERE access <> 'public') + (SELECT count(*) FROM access_switch) AS n"`: anything but `0` means restore (see [Back up and restore](#back-up-and-restore)), not go back. Restoring brings back the tours, links, accounts and settings as they were when the backup was taken; everything done since is lost.

The same holds for a version before 0.1.47 once a shared image or clip is restricted to people or to its owner: such a version does not know who may view an item, answers a restricted item's link as one that does not exist, and could show the item to anyone through another link it would give its owner. On this route nothing checks it for you: before you deploy a version below 0.1.47, count the shared items whose setting is not `public` with `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "SELECT count(*) AS n FROM media WHERE access <> 'public'"`: anything but `0` means restore, not go back. An older version also cannot fully delete an item whose list of addresses holds one, whether the item is restricted now or was before (the list is kept when an item goes back to public): its delete stops serving the item and removes its files, but answers `500 cleanup_pending` every time and leaves the item's row, which 0.1.47 or later removes at the workspace's next share or when the delete is sent again.

Once any replace of a shared image's or clip's file exists, finished or not (`POST /api/v1/media/{id}/replace`), do not deploy a version that does not have that request. Such a version still answers a replaced item's page, but its file, Download and preview are broken; an open replace can never be finished and is not closed when its item is deleted; and its clean-ups leave the moved and swapped-out files in storage. Check before you deploy it, with `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "..."`: `SELECT count(*) FROM media WHERE replaces IS NOT NULL` and `SELECT count(*) FROM media_object WHERE home IS NOT NULL` must both be `0`; otherwise restore a backup instead.

Going back below the version that keeps the last published version for 30 days (`POST /api/v1/tours/{id}/go-back`, migration 0042): an older version never serves a kept version, but it does not remove one either. Its unpublish, delete and account removal leave a kept version's pictures in storage, and its delete of a tour that keeps one is refused by the database every time. So remove every kept version first; the pictures this frees are deleted by the older version's own clean-up at each workspace's next request. It also forgets which steps the web editor marked as hiding something: after coming forward again, publish such a tour once with `keep_previous` false. Nothing checks it for you on this route. Before you deploy the older version, run `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after) SELECT k.image_key, k.tour_id, 'rollback', 'retired', 0, 0 FROM kept_object k WHERE NOT EXISTS (SELECT 1 FROM snapshot_object s WHERE s.image_key = k.image_key) AND NOT EXISTS (SELECT 1 FROM public_object p WHERE p.image_key = k.image_key) GROUP BY k.image_key; DELETE FROM kept_object; DELETE FROM kept_version; DELETE FROM publish_forget;"`, then check with `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "SELECT (SELECT count(*) FROM kept_version) + (SELECT count(*) FROM kept_object) + (SELECT count(*) FROM publish_forget) AS n"` that it answers `0`. Run both commands again right after the older version is deployed: a publish this version finished in between may have kept a version.

Going back below 0.1.51 has one more catch for tours whose first publish was started with a list and never finished: a change to the list made by the older version does not end the token's comparison of that list, so do not run an older version while such a publish is unfinished, and after coming forward again save each unpublished restricted tour's setting once in the dashboard (see [Who may view a tour](../README.md#who-may-view-a-tour) in the README).

## Back up and restore

| What | Where |
|---|---|
| Workspaces, owners, token hashes, tours, chapters and steps | The D1 database `demo-platform` |
| Draft images | The R2 bucket `demo-platform-drafts` |
| Published images | The R2 bucket `demo-platform-public` |
| The setup code | The Worker's secret `SETUP_CODE` |
| Your install's names, database id and address | `wrangler.deploy.jsonc` in your checkout; keep a copy |

Export the database to a SQL file:

```sh
npx wrangler d1 export demo-platform --remote --output demo-platform.sql --config wrangler.deploy.jsonc
```

> [!WARNING]
> The export holds the owner's email and the token hashes: keep it as private as a password, and store it off your computer too.

An export blocks other requests to the database while it runs, so run it when nobody is uploading.

D1 also keeps its own history, called Time Travel: 7 days on the Free plan and 30 days on the Workers Paid plan. Restoring to a point in time uses `npx wrangler d1 time-travel restore demo-platform --timestamp=<unix time> --config wrangler.deploy.jsonc`.

> [!WARNING]
> A Time Travel restore overwrites the whole database in place; export it first.

To restore an export into a new, empty database, create the database (M2), put its id in `wrangler.deploy.jsonc`, and run the export file against it with `npx wrangler d1 execute demo-platform --remote --file demo-platform.sql --config wrangler.deploy.jsonc` instead of applying the migrations. **Unconfirmed:** this restore has not been tried.

**Unconfirmed:** the Cloudflare pages read for this runbook describe no command that downloads a whole R2 bucket, so backing up the images is not covered here yet; the [safety copy](#a-safety-copy-of-the-files) keeps a copy of both buckets in a third one, in the same account.

## A safety copy of the files

R2 has no bin: a file deleted from either bucket is gone, and the database backups above hold no files. The safety copy is a second, separate Worker, in [safety/](../safety/), that keeps a copy of both buckets in a third bucket and lets the operator bring a deleted file back for 30 days. It has its own configuration, [safety/wrangler.jsonc](../safety/wrangler.jsonc), with placeholder names like the app's, and it never runs as part of the app.

**Unconfirmed:** nothing in this section has been run on a real Cloudflare account. It is written from the Worker's code and its tests, which run on the local Workers runtime with simulated buckets.

### What it is

The Worker has no address, and every request it is sent gets an empty 404, whatever its path, so a route given to it by mistake serves nothing. It runs on a timer, every hour by default (`"crons": ["0 * * * *"]` in its configuration), and reaches its three buckets through bindings, so it needs no access key:

| Binding | Bucket | What the Worker does with it |
|---|---|---|
| `LIVE_PRIVATE` | The app's private bucket (`demo-platform-drafts`) | Reads it, and writes to it only a restored key it did not hold, its daily test file `r2-check/safety-test/<date>-private.txt`, and the status file `r2-check/safety-status.json`; deletes from it only its own test file and the app's deletion receipts it has read (`r2-check/deleted/`, [below](#deletion-receipts)) |
| `LIVE_PUBLIC` | The app's public bucket (`demo-platform-public`) | Reads it, and writes to it only a restored key it did not hold and its daily test file `r2-check/safety-test/<date>-public.txt` |
| `COPY` | The copy bucket (`demo-platform-safety`) | Reads and writes it |

Each run first checks that the three bindings are this install's buckets, using reads only. At setup the operator chooses an install id and writes three small markers with it (below): the sentinel `state/safety-copy-bucket.txt` in the copy bucket, and `r2-check/safety-private.txt` and `r2-check/safety-public.txt` in the live buckets, each naming its role. A run refuses when a marker is missing, cannot be read, is larger than a marker can be, names another role or another id, or when a live bucket holds the copy's sentinel; a read that fails refuses the run too. So a binding to a wrong bucket, two swapped live bindings, or another install's buckets are refused before anything is done. A refused run logs `misconfigured` with what is wrong, such as `COPY: no sentinel` or `LIVE_PRIVATE: no install marker`, on the error stream, and writes nothing to any bucket, but the status file in the private bucket when the copy's sentinel and the private bucket's marker were both found right first ([The daily self-test and the status file](#the-daily-self-test-and-the-status-file)). The markers live under `r2-check/`, the prefix of the server version's own check objects: the Worker never copies anything under it, the app never serves it, and the server version's `files-copy` leaves it out of what it copies and of what `--remove-extra` removes.

Then, from where the last run stopped:

1. Answers the restore requests (below).
2. Does the next step of the day's self-test, which proves on the real buckets that a file can be copied and brought back ([below](#the-daily-self-test-and-the-status-file)).
3. Copies every live object the copy does not hold yet to `private/<key>` or `public/<key>`, streamed, with its content type and cache line, and records the source's etag and size on the copy. A copy is never overwritten: an object whose etag or size no longer matches its copy is counted as `changedKept` and the first copy stays. The app never reuses a key for other bytes in normal use.
4. Reads the app's new deletion receipts ([below](#deletion-receipts)). Then, for every copy whose live object is gone, writes an empty marker `missing/<side>/<key>`; its own upload time is when the absence was first seen, and it says `accounted` when a receipt named the file. A live object that is back has its marker removed.
5. Deletes a copy, then its marker, once the marker is as old as the retention (`SAFETY_RETENTION_DAYS`, 30 by default). A copy is never deleted without such a marker.
6. Writes the status file `r2-check/safety-status.json` to the private bucket, then logs one line of counts and keeps it as `state/last-run.json` in the copy bucket.

### The guards

Three guards stop a mistake, such as a wrong binding, a bug in the app or a mass deletion, from becoming a deletion of the copy later.

When a live bucket lists no objects at all while the copy holds some of that side, which is what a wrong binding or an outage looks like, the run marks, expires and removes nothing on that side and reports it under `suspicious` as `empty-live-listing`. This guard cannot be passed: a live bucket that is really empty keeps its copies until they are removed by hand.

The other two work per side, from the side's copies as the last finished pass counted them (or the current pass, when it has seen more, not counting the copies it made itself):

- **The daily allowance:** at most the larger of `SAFETY_MIN_NEW_MISSING` (10 by default) and `SAFETY_MAX_NEW_MISSING_PERCENT` (20 by default) percent of the side's copies get new markers in one UTC day, and at most as many copies expire that day.
- **The cap:** at most the larger of `SAFETY_MIN_NEW_MISSING` and `SAFETY_MAX_MARKED_PERCENT` (25 by default) percent of the side's copies may be counted at once, where the count is the markers on the side plus the copies expired since the side's last release (below), leaving out the markers a release made and their expiries. So a side can lose at most that share between two releases, however slowly it goes. The count is kept in `hold/<side>.json`, outside the state, and the expiries are added to it before they are done.

The run decides new markers in batches. A batch that would go over what is left of the day's allowance, or take the count over the cap, gets no marker at all, and the side is held: the run writes `hold/<side>.json` in the copy bucket with when it tripped and the numbers that tripped it. A hold stays across runs, days and passes until it is released. While a side is held it gets no new marker and no expiry at all, so it loses nothing; copying, restoring and removing the markers of files that came back go on, and every run reports the side under `suspicious` as `held`, with the files not marked as `heldBack`. A side whose count is already over the cap, such as one with markers put there by hand, expires nothing and is held. Expiries beyond the day's allowance wait for the next day, reported as `expiryDeferred`; that is not a hold.

> [!WARNING]
> Lowering `SAFETY_RETENTION_DAYS` makes every marker older than the new value due at once: up to the daily allowance of copies per side are deleted each day until they are gone, and the bucket lock no longer protects copies older than its own 30 days.

A value that cannot be used (a retention outside 1 to 3650 days, a share outside 0 to 100, a cap outside 1 to 100, a floor outside 0 to 1000, a call budget outside 40 to 900, an allowance that is not a date, a `SAFETY_SELF_TEST` other than `on`, `off` or empty) stops every run until it is fixed. The log line names the setting; nothing is read or written, not even the status file, so `state/last-run.json` and `r2-check/safety-status.json` keep the last run that worked, and their `at` grows old.

### Deletion receipts

The app deletes files on purpose all the time: a customer deleting a tour or an item, a publish retiring the pictures it replaced, the clean-ups, an account's removal, a takedown. None of these should hold a side. The Worker cannot read the app's database, so the app tells it through the private bucket. Every delete from either bucket goes first; once it succeeded, its keys are noted. On the Worker the keys of one request, with the work it defers after its answer, are hashed in one pass and written in one receipt at its end; a scheduled run writes one at its end too. The server version gathers a request's or an operation's deletes for a quarter of a second and writes them together, and an admin command writes what is left before it ends. A receipt is `r2-check/deleted/<YYYY-MM-DD>/<time>-<random>.json`, naming the first 16 hexadecimal characters (64 bits) of the SHA-256 of each key, at most 10,000 to a receipt, and at most three receipts a flush (past that, deletes are left unaccounted, with one log line). A receipt of up to 120 keys also carries them in its custom metadata, so the Worker takes it from its listing without reading it. It is written by the store itself, so every code path that deletes a stored file is covered; the server version writes them only with its files on R2 and only while the copy program's install marker `r2-check/safety-private.txt` is there (looked at once an hour at most), so a site without the safety copy collects none. A receipt holds hash prefixes only: no key, no workspace, no address. A delete whose receipt cannot be written, or that crashes before it, is merely unaccounted; a taken-down file is gone at once either way, since the delete never waits for its receipt.

Each run lists up to 1,000 waiting receipts with their metadata, takes every one that carries its prefixes there, and reads the larger ones a few a run (one in eight of `SAFETY_CALL_BUDGET`, 5 by default; a quarter of it while more wait than that), never past half the run's calls, so copying always keeps the other half. While large receipts fill the first page, it keeps calls for the next pages and takes the receipts with metadata there too, and the next run lists on from where this one stopped (`receiptsAfter` in its state), so small receipts behind a long run of large ones are never starved. The app writes a flush of up to 600 keys as receipts of 120, so nearly every receipt carries its metadata. It keeps the prefixes in `state/accounted.json` in the copy bucket for the retention and two days (50,000 at most; past that the oldest days go), and only then deletes the receipts it took, so the next run takes only newer ones, and a run stopped in between takes the same receipts again, which changes nothing. A receipt left unread for 14 days is deleted unread and counted as `receiptsDropped` (also in the status file): its deletes are only unaccounted. With hourly runs and the default budget this keeps up with far more than 1,000 receipts a day.

A missing file whose prefix is kept is **accounted**: it gets its marker, saying `accounted`, even on a held side; the marker never counts against the day's allowance or the cap, and the prefix is forgotten once the marker is made. A prefix is forgotten too when the walk finds its key in the live bucket again (never in the run that read it), so a key that is re-created and lost later without a receipt is unaccounted. To spare hashing every live key, the walk looks only at objects written after the oldest kept day less 17 days (the 14-day drop and a 3-day margin); this needs the app that deletes and re-creates files to keep its clock within a day or two of real time. A missing file without a kept prefix is **unaccounted** and keeps every limit, and the hold, exactly as before receipts existed. Before a batch of unaccounted files holds a side, the run reads the receipts once more. While receipts still wait unread at the end of a run, unaccounted files are left for the next pass, neither marked nor held, for a day at most. A receipt that is not exactly what the app writes (not that name, not that JSON, larger than 256 KB, metadata that is not prefixes) is counted under `receiptsRefused`, deleted, and changes nothing.

Two safeguards keep a deletion on purpose from going unseen or emptying the copy at once, without a hold or a mail (the owner's decision): accounted copies expire at most at their own daily cap, the larger of ten times the side's daily allowance and 5% of its copies, so a large deletion's copies drain over days and releasing a long hold never expires everything in one run (counted as `accountedExpiryDeferred`); and the status file says how many files were accounted today on each side (`accountedToday`), which the next day's digest names in one line, "N files were deleted on purpose from the private side on <day>.", when it is more than the larger of 10% of the side's copies and 500.

Why a receipt cannot be used to make the copy forget files: only the app (its binding or its R2 key) and the operator can write to the private bucket, and whoever can write a receipt there can delete the files themselves. A receipt can do less: it deletes nothing, and an accounted copy waits out the whole retention like every other copy. The worst a forged receipt can do is keep a side from being held for the files it names, which still leaves their copies for the retention, and `accounted` in the log line and the digest's line show it.

The log line counts `accounted` (markers of accounted files, also counted in `newlyMissing`), `receiptsRead`, `receiptsRefused`, `receiptsDropped`, `receiptsFailed` (a listing, read or save of them that failed: never a failed run, since no file is touched), `waitingForReceipts` and `accountedExpiryDeferred`.

Optional, and nothing depends on it: an R2 lifecycle rule on the private bucket deleting objects under `r2-check/deleted/` older than, say, 21 days removes receipts if the Worker is ever switched off for good. The Worker's own 14-day drop does the same while it runs.

**Deploy order.** Update the app first, then the copy Worker. The app's monitor reads both status file versions; a monitor of before reads only version 1, so a new Worker deployed first writes a version-2 file the old monitor cannot read, which it reports as "the status file could not be read" and mails after its second bad read in a row. Deploying the app first never shows that. The app also writes receipts before the new Worker reads them; they wait under `r2-check/deleted/` until it does.

**Existing installs.** Receipts exist only for deletions made after the app was updated. A side held before the update stays held until it is released by hand once, as below; the Worker never releases a hold by itself. When such a release lets a large backlog of markers through, their copies expire after the retention: unaccounted ones at the daily allowance, accounted ones at their own cap, a burst spread over days, never at once.

### When a side is held

A hold means the Worker saw more files go missing, without a deletion receipt, than it is allowed to believe. Since the app writes a receipt for every file it deletes on purpose, a hold now means files went missing that the app did not delete: a wrong binding, an outage, a key used outside the app, or deletions made before the update that brought receipts. The operator is not mailed for it: the monitor's `safety-copy` check says it as a warning, the Admin page shows it in the scheduled jobs card, and the next day's digest names it once with the number of unaccounted files. The side's copies stay safe meanwhile. If the hold lasts until copies are older than the retention plus 48 hours, the monitor mails "files kept past their time" ([The daily self-test and the status file](#the-daily-self-test-and-the-status-file)). Do these in order:

1. Check the three bindings in `safety/wrangler.deploy.jsonc`: `LIVE_PRIVATE` and `LIVE_PUBLIC` name the app's two buckets exactly as in `wrangler.deploy.jsonc`, and `COPY` the copy bucket.
2. Compare the number of objects in the live bucket with the copy's side (`private/` or `public/`) in the dashboard. A live bucket with far fewer objects than its copy, without a deletion you know of, means something else is wrong: an outage, a bug in the app, a leaked key. Fix that first and leave the hold in place.
3. Read `hold/<side>.json` (`npx wrangler r2 object get demo-platform-safety/hold/private.json --pipe --remote`): `candidates` is the batch that tripped it, `allowance` and `cap` the limits then, `total` the side's copies they came from, `counted` the markers and expired copies counted then.
4. Only when the deletion was meant, and only for a number you can account for from the app's own record of what was deleted, release it: set `SAFETY_ALLOW_MASS_MISSING` in `safety/wrangler.deploy.jsonc` to today's date in UTC, such as `"2026-11-28"`, and `SAFETY_RELEASE_COUNT` to that number, and deploy again. On that date each held side is released once, in one write of `hold/<side>.json`: the hold is lifted and the side may get exactly `SAFETY_RELEASE_COUNT` new markers, or `candidates` plus the day's allowance when that is smaller or the var is empty, past both the allowance and the cap. The run reports it under `released`, with that number, only once the write has been made; a release whose write failed is tried again by the next run of the same date. Markers made under a release say so, and are left out of the count against the cap. The count of copies expired since the last release starts again at 0.
   A wrong release can cost at most the number it released plus one cap: the released markers, and then up to the cap again before the side is held.
5. On the day of a release, a batch larger than what the release has left holds the side again. For a larger deletion, release again on the following days, one date each, each time with a number you have checked.
6. Never raise `SAFETY_MAX_NEW_MISSING_PERCENT` or `SAFETY_MAX_MARKED_PERCENT` to clear a hold: they are the limits for both sides and for the daily expiries too.
7. Remove `SAFETY_ALLOW_MASS_MISSING` and `SAFETY_RELEASE_COUNT` again afterwards. A date in the past releases nothing.

> [!WARNING]
> Releasing a hold while its cause is still there (a wrong binding, an outage, a bug still deleting) marks those files for deletion from the copy after the retention, 30 days by default. Never delete or edit anything under `state/` or `hold/` by hand: a removed hold no longer protects its side, and a removed state makes every side wait a whole pass before it expires anything.

If `hold/<side>.json` is missing while the state says it was written, its count against the cap is lost: the side is held and every run reports `side-object-missing`. Restarting does not clear it. Check that the live bucket and the copy agree, then release it with a dated release and a `SAFETY_RELEASE_COUNT` you can account for, as above; the count starts again from 0.

Without a hold, a missing or damaged `state/run.json` is reported once under `suspicious` as `fresh-state`; the holds stay, because they live in their own objects, and no side expires anything until a whole pass of it has finished. The first run of a new install, whose copy is still empty, is not reported.

### How long a deleted file stays in the copy

On an install with little to do, where every run is a whole pass, a deleted file's copy is removed after the retention plus about two run intervals: about 30 days and two hours with the defaults. In general it is the retention plus up to two passes, one to find the file missing and one to find its marker old enough, and a pass is several runs when a backlog of new files makes it long; the daily allowance of expiries can add days after a large deletion of unaccounted files (accounted ones take no part of it). While a side is held, or its live bucket lists empty, deleted files stay in the copy until the operator acts. Copies of deleted files still there more than 48 hours past the retention are counted per side as `overdue` in the status file, and the monitor mails the operator about them.

### Calls, and a run stopped part-way

A run makes at most `SAFETY_CALL_BUDGET` storage calls, 40 by default, the same figure the app holds each request to ([Per-request limits on the Free plan](#per-request-limits-on-the-free-plan)), and stops at the last file it finished; the next run carries on from there. Checking the bindings takes five calls, the lease two, reading the two sides' objects in `hold/` two, and saving the position, reading and writing the status file and saving the summary four more; copying a file takes two. So a run copies about 9 new files by default, up to 4 fewer in the few runs a day the self-test has work in ([below](#the-daily-self-test-and-the-status-file)), and a large first copy, or many new files at once, takes several runs. Restore requests take at most half of a run, so a large backlog of them slows copying until it is answered. The var can raise the budget to 900. **Unconfirmed:** the Paid plan's per-invocation limit was not read for this; 900 stays below the 1,000 subrequests it was last known to allow. Check the [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/) before raising it, and whether a run's CPU time stays within your plan's limit, which has not been measured.

On a large install, check that the Worker can mark files as fast as the cap needs: the markers it can make in a day, times the retention, should be at least the cap's share of the largest side. With hourly runs and about 14 new markers a run at the default budget, that is about 336 a day, or about 10,000 in 30 days, which covers a side of up to about 40,000 copies at 25%; above that, raise `SAFETY_CALL_BUDGET`, which adds about one new marker a run for each extra call. Whatever the size, watch `newlyMissing` in the log: a steady stream of new markers that no deletion in the app explains is the sign to act on, before anything expires.

Two runs never work at once: a run takes a lease, `state/run.json`, with a write that only succeeds if nobody else wrote it first, and a run that finds it taken logs `"busy":true` and does nothing. The lease lasts 30 minutes, a run starts no new step after 10, and Cloudflare stops a scheduled run long before 30 (see the [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/)). Every step can be repeated without harm: copies and markers are only written where none exists yet.

A run saves its position in `state/run.json` about every ten calls, with the same conditional write, so a run that Cloudflare stops part-way loses little: once its lease has expired, the next run carries on from the last saved position. Such a run writes no summary, so check that the `at` in `state/last-run.json` is recent: a summary more than a few hours old means runs are not finishing.

### The daily self-test and the status file

Once a UTC day, for each side, the Worker proves on the real buckets that a file can be copied and brought back, with its own ordinary steps: the same copy step as every file, and an ordinary restore request answered like the operator's. It is on by default; `SAFETY_SELF_TEST` set to `"off"` turns it off and leaves the test's copies where they are.

The steps of one side, one per run:

1. The first run of the day writes a small test file, `r2-check/safety-test/<YYYY-MM-DD>-<side>.txt` (a fixed line, the date and a random line), to the side's live bucket, only where there is none, and copies it to `<side>/r2-check/safety-test/...` in the copy bucket. The test's record, with the file's SHA-256, is kept in `state/run.json`.
2. The next run reads the copy back and compares it byte for byte, deletes the live test file, removes any answer left in `restored/` from an earlier try, so an old answer is never read as this one's, and writes the restore request `restore/<side>/r2-check/safety-test/<YYYY-MM-DD>-<side>.txt`.
3. The next run's restore step answers that request like any other; the test then checks that the answer is `restored` and compares the restored live file byte for byte. The side has passed.
4. A later run deletes the live test file, the request and its result, once the record that the test is over has been saved, so a run cut short can only do a step again, never skip one.

Only one test restore is asked for at a time, so the public side waits for the private side's: with hourly runs, the private side passes on the third run of the day and the public side on the fifth. A step that cannot complete is tried again in the next run, and is counted under `failed` with the step `self-test`. A test not passed 6 hours after it started is failed with a short reason, such as `the copy differs from the test file` or `not passed within 6 hours, at step copied: could not ask for the restore`, named in the run's `failures`. A new UTC day starts a new test whatever the old one's step; one not finished by then fails with `not finished before its UTC day ended`. The test deletes its live file only after reading it and finding the SHA-256 it recorded, both before asking for the restore and when it tidies up; a file under its name that is not its own fails the day's test with `a file the test did not write is in its place`, keeps the reason of a test that had already failed, and is never deleted, then or later. R2 has no conditional delete, so a write in the few milliseconds between that read and the delete is not caught.

The test files live under `r2-check/`, which the walk passes over: they never get a missing marker, never count against the daily allowance or the cap, never cause a hold, `empty-live-listing` or `fresh-state`, and a hold does not stop the test. Their copies and restores are not counted in `copied`, `restored` or the other counts. Under `r2-check/`, a restore request is accepted only for `r2-check/safety-test/<YYYY-MM-DD>-<side>.txt` of the request's own side with a real date; one for an install marker, the status file or any other key there is refused and removed as before, and a restore never overwrites.

The test's copies are under the bucket lock like every copy. The test deletes its own copies once both their upload time and the date in their name are older than `SAFETY_RETENTION_DAYS` plus one day, at most three a side per run, in a run after the side's test of the day is over; nothing else ever deletes them. A delete the lock or the storage refuses, such as under a lock longer than the retention, is counted under `failed` with the step `self-test-clean-up`, ends that side's clean-up for the day and is tried again the next day, so it costs one run of failures a day and never one every hour; it never stops the run.

While the test has something to do, a run keeps 8 calls for it, the restore of its file (5 calls) included, and gives back what it does not use: such a run copies at most 4 files fewer. With hourly runs that is the first five or six runs of the day; after that the test makes no call until the next day. The test never runs in a run refused at the bindings check.

After every run that got past the bindings check, the Worker overwrites `r2-check/safety-status.json` in the private bucket, for the app to read, at a cost of two calls: reading the last one, which carries the count of bad runs over runs that cannot save the state, and writing the new one. A busy run does not write it: the run holding the lease writes it at its end, and a lease left by a stopped run expires within 30 minutes, so the next run writes it, while a busy run's write could land after the holder's and hide its result. A run whose lease was taken over does not write it either. A run refused at the bindings check writes it, as `misconfigured`, only when the copy's sentinel and the private bucket's own install marker were both found right first, so only for a fault in `LIVE_PUBLIC`, with the test records and the counts read from the copy bucket; otherwise it writes nothing anywhere. Its shape, version 2 since deletion receipts (the app's monitor still reads version 1, which a Worker of before writes, without the four fields version 2 added):

```json
{
  "v": 2,
  "at": "2026-11-29T06:00:00.000Z",
  "run": {
    "outcome": "ran",
    "finished": true,
    "failed": 1,
    "failedRunsInARow": 1,
    "held": ["private"],
    "suspicious": [{ "side": "private", "why": "held" }],
    "copies": { "private": 123, "public": 45 },
    "missing": { "private": { "accounted": 40, "unaccounted": 12 }, "public": { "accounted": 3, "unaccounted": 0 } },
    "holds": { "private": { "since": "2026-11-29T04:00:00.000Z", "files": 12 }, "public": null },
    "overdue": { "private": 0, "public": 0 },
    "retentionDays": 30,
    "accountedToday": { "private": 40, "public": 3 },
    "receiptsDropped": 0
  },
  "tests": {
    "private": { "day": "2026-11-29", "step": "passed", "at": "2026-11-29T02:00:00.000Z", "lastPassedDay": "2026-11-29" },
    "public": { "day": "2026-11-29", "step": "failed", "at": "2026-11-29T06:00:00.000Z", "error": "the copy differs from the test file", "lastPassedDay": "2026-11-28" }
  }
}
```

| Field | What it holds |
|---|---|
| `at` | When the run started |
| `outcome` (in `run`) | `ran`, `misconfigured`, or `error` when a storage call failed while the lease was being taken; never `busy` |
| `finished`, `failed` (in `run`) | As in the log line. For `misconfigured` and `error`, `false` and 0, or 1 when the last status file could not be read |
| `failedRunsInARow` (in `run`) | Runs in a row with an outcome other than `ran`, or with `failed` above 0; a `ran` run without a failure sets it to 0. It is kept in `state/run.json`, which the app's key cannot reach, and only shown here; runs that cannot save the state (`misconfigured`, `error`) carry it on through the last status file, so a Worker refused every hour counts up and a fresh `at` never makes it look healthy. A lost state starts it again from 0 |
| `held` (in `run`) | The sides that are held |
| `suspicious` (in `run`) | Each `suspicious` report of the run, as its side and its reason only |
| `copies` (in `run`) | Each side's copies as the last finished pass counted them, the test's own left out; `null` until a pass of that side has finished |
| `missing` (in `run`, version 2) | This run's missing files by side: `accounted` markers made, and `unaccounted` ones marked or held back |
| `holds` (in `run`, version 2) | Each held side's hold: since when, and how many unaccounted files tripped it (0 for a hold no batch tripped, `unknown` or `unreadable` for a hold whose time is not known); `null` for a side not held |
| `overdue` (in `run`, version 2) | Copies of deleted files still in the copy more than 48 hours past the retention, by side, held back ones included once their side has been held that long; `null` until a pass of the side has counted them |
| `retentionDays` (in `run`, version 2) | `SAFETY_RETENTION_DAYS`, for the monitor's words |
| `accountedToday` (in `run`, version 2) | Accounted markers made on the file's UTC day, by side, for the digest's line on a large deletion on purpose |
| `receiptsDropped` (in `run`, version 2) | Receipts this run deleted unread after 14 days |
| `private`, `public` (in `tests`) | The side's latest test: its day, its step (`planted`, `copied`, `restore-requested`, `passed` or `failed`), when the step last changed, `error` only when failed, and the last day it passed (`null` when none is known); `null` as a whole when no test is recorded, such as on a new install, with the test off from the start, or after a lost state. `lastPassedDay` can be the day of a test now `failed`: when a file that is not the test's own was found in its place after the pass |

No key of a file is in it, and an `error` is one of the Worker's own short texts. The app's own access key can write the private bucket, so the file says what the Worker last wrote only as long as nothing else wrote over it.

What the app's monitor mails the operator about at once, from the status file (the owner's decision of 2026-12-01: only when the copy itself fails):

- `outcome` other than `ran`.
- `failedRunsInARow` of 3 or more, which also covers `failed` above 0 in three status files in a row.
- `at` older than 6 hours: runs are not finishing, or a setting stops them (such a run writes nothing).
- A side in `suspicious` for a reason other than `held` (`empty-live-listing`, `fresh-state`, `side-object-missing`).
- A test whose `step` is `failed`.
- A side whose `lastPassedDay` is neither today nor yesterday (UTC).

A side in `held` is no mail: a warning on the `safety-copy` check, a notice on the Admin page and one line in the next day's digest. A side with `overdue` above 0 is mailed as "files kept past their time", once, then at most once a week while it lasts, and not when it clears.

Turning the test off with `SAFETY_SELF_TEST` `"off"` stops every call it makes at once, even in the middle of a day's test, so it can leave behind: the day's live test file, `r2-check/safety-test/<YYYY-MM-DD>-<side>.txt` in either live bucket; a restore request for it, which the ordinary restore step still answers, writing the file back to its live bucket; its answer under `restored/<side>/r2-check/safety-test/`; and the test's copies under `<side>/r2-check/safety-test/`, which nothing deletes while the test is off. All of them are harmless and under `r2-check/`. To remove them by hand, with the date filled in, delete each side's request first, or the next run writes the live file back; then the live files, the answers, and the copies only once they are older than the lock's 30 days:

```sh
npx wrangler r2 object delete demo-platform-safety/restore/private/r2-check/safety-test/2026-11-29-private.txt --remote
npx wrangler r2 object delete demo-platform-safety/restore/public/r2-check/safety-test/2026-11-29-public.txt --remote
npx wrangler r2 object delete demo-platform-drafts/r2-check/safety-test/2026-11-29-private.txt --remote
npx wrangler r2 object delete demo-platform-public/r2-check/safety-test/2026-11-29-public.txt --remote
npx wrangler r2 object delete demo-platform-safety/restored/private/r2-check/safety-test/2026-11-29-private.txt --remote
npx wrangler r2 object delete demo-platform-safety/restored/public/r2-check/safety-test/2026-11-29-public.txt --remote
npx wrangler r2 object delete demo-platform-safety/private/r2-check/safety-test/2026-11-29-private.txt --remote
npx wrangler r2 object delete demo-platform-safety/public/r2-check/safety-test/2026-11-29-public.txt --remote
```

**Unconfirmed:** these commands have not been run; their options are read from Wrangler's source.

The public bucket's test file can be read on the public bucket's own address, if it was given one ([a separate address for images](#optional-later-step-a-separate-address-for-images)), like its install marker: it holds a date and a random line only.

**Unconfirmed:** none of this has run on real buckets. In particular: that R2 refuses a delete of a locked copy with an error, as the clean-up expects; that R2 answers a delete of a key that is not there with success, which the tidy-up and a step done again rely on; that a test copy can be deleted once it is older than the lock; and the conditional writes the test relies on (a test file written only where none is), which were checked on the local simulation only.

### Create the copy bucket, its sentinel and its lock

```sh
npx wrangler r2 bucket create demo-platform-safety
```

Give it no public address and no custom domain. Then choose an install id, 32 lowercase hexadecimal characters, and write the three install markers with it: the sentinel into the copy bucket and one marker into each live bucket, each naming its role. The bucket names are the ones in your `wrangler.deploy.jsonc` and `safety/wrangler.deploy.jsonc`:

```sh
ID=$(node -e "console.log(require('node:crypto').randomBytes(16).toString('hex'))")
printf 'demo-platform safety copy %s\n' "$ID" > sentinel.txt
printf 'demo-platform safety private %s\n' "$ID" > marker-private.txt
printf 'demo-platform safety public %s\n' "$ID" > marker-public.txt
npx wrangler r2 object put demo-platform-safety/state/safety-copy-bucket.txt --file sentinel.txt --remote
npx wrangler r2 object put demo-platform-drafts/r2-check/safety-private.txt --file marker-private.txt --remote
npx wrangler r2 object put demo-platform-public/r2-check/safety-public.txt --file marker-public.txt --remote
```

Keep the id with the rest of your install's names. **Unconfirmed:** these commands have not been run; their options are read from Wrangler's source.

Never write the sentinel to a live bucket, and never delete these markers: without them every run is refused. Then lock the two copy prefixes for 30 days, so that nothing, not this Worker, not a mistake in the dashboard, can overwrite or delete a copy in its first 30 days ([R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/)):

```sh
npx wrangler r2 bucket lock add demo-platform-safety copies-private private/ --retention-days 30
```

```sh
npx wrangler r2 bucket lock add demo-platform-safety copies-public public/ --retention-days 30
```

The lock covers only `private/` and `public/`, which the Worker writes once and deletes only after the retention (the self-test's own copies under `<side>/r2-check/safety-test/` after the retention and a day); `missing/`, `restore/`, `restored/`, `hold/` and `state/` stay outside it. It protects a copy only while the copy is younger than the lock's 30 days: an older copy, such as one of a file deleted months after it was uploaded, can be deleted by anything that can reach the bucket. A write or delete the lock refuses is counted under `failed` and tried again in a later run; it never stops the run. Wrangler asks to confirm each rule. **Unconfirmed:** these commands have not been run (their arguments are read from Wrangler's source), nor whether a lock allows the Worker to delete a copy older than 30 days, which it is expected to.

> [!WARNING]
> Whatever can reach the copy bucket can destroy it: never give the app's own access key access to it, and remember that any API token with R2 access to the whole account reaches it too, the token Wrangler signs in with included.

### Deploy it

Copy [safety/wrangler.jsonc](../safety/wrangler.jsonc) to `safety/wrangler.deploy.jsonc` (Git ignores it) and, in the copy, put your own names: the Worker's `name`, the two live buckets exactly as in your `wrangler.deploy.jsonc`, and the copy bucket. Then:

```sh
npx wrangler deploy -c safety/wrangler.deploy.jsonc
```

**Unconfirmed:** this deploy has not been run; the Worker has been bundled locally only. Its first run copies every file there is, over as many runs as that takes.

### Read the last run

The Worker's log shows one line per run (`npx wrangler tail -c safety/wrangler.deploy.jsonc` while it runs), and the copy bucket keeps the last one:

```sh
npx wrangler r2 object get demo-platform-safety/state/last-run.json --pipe --remote
```

The line holds counts only: `copied`, `alreadyThere`, `changedKept`, `newlyMissing`, `heldBack`, `reappeared`, `expired`, `expiryDeferred`, `restored`, `skipped`, `notInCopy`, `restoreFailed`, `orphanMarkers`, `vanished`, `ignored`, `failed`, `suspicious`, `released`, `calls`, and `finished`, which is `false` when the next run carries on. No key of a file is in it, except in `failures`, which names the first five failures; a failure of the self-test has the step `self-test`, `self-test-tidy` or `self-test-clean-up` and names only its own key under `r2-check/`, and a failed status file has the step `status`. A run with a failure, a suspicious or held side, or a lease it lost is logged as an error. `--remote` makes Wrangler read the account and not its local simulation. The status file is in the private bucket:

```sh
npx wrangler r2 object get demo-platform-drafts/r2-check/safety-status.json --pipe --remote
```

**Unconfirmed:** these commands have not been run; their options are read from Wrangler's source.

### Bring a file back

Ask for a restore by writing an empty object named after the side and the file's key into the copy bucket, then wait for the next run:

```sh
touch empty
npx wrangler r2 object put demo-platform-safety/restore/private/<key> --file empty --remote
```

Use `restore/public/<key>` for a published picture. The next run writes the result to `restored/<side>/<key>`, a small JSON body:

```sh
npx wrangler r2 object get demo-platform-safety/restored/private/<key> --pipe --remote
```

| `status` | What happened |
|---|---|
| `restored` | The copy was written back to its live bucket, with its type and cache line; `size` and `etag` are the restored object's |
| `skipped` | The live bucket already holds that key, and it was left as it is |
| `not-in-copy` | The copy holds no such key on that side |
| `failed` | Three tries of this request failed; `error` says why. The request is removed, so write it again to retry |

Besides the self-test's file and the status file, both under `r2-check/`, this is the only time the Worker writes to a live bucket, and it never overwrites: the private side of the copy only ever goes back to the private bucket, and the public side to the public bucket. A request whose name is not a side and a key the app could have written, outside `r2-check/`, is removed and counted as a failure, and nothing else is touched; under `r2-check/`, only the self-test's own file of that side is accepted. The app shows a file again only while its database row still points at it: after a wrongly deleted tour, restore the row too (see [Back up and restore](#back-up-and-restore)). **Unconfirmed:** these two commands have not been run.

### What it does not cover

- Losing or being locked out of the Cloudflare account: the copy lives in the same account.
- A file uploaded and deleted between two runs: it was never copied.
- The database: see [Back up and restore](#back-up-and-restore).

> [!WARNING]
> The copy keeps every deleted file for the retention and more, as above: a file a customer deleted, or an account deleted for privacy, is still in the copy until then, and the privacy page must say so.

## If the setup wizard's answer was lost

### The setup code was lost before anyone used it

Run the command again with `--new-setup-code`. It replaces the secret and prints the new code once; the old one stops working.

```sh
npm run setup:cloudflare -- --new-setup-code
```

### The token was lost before anyone saved it

If the wizard saved the workspace but the token never reached you (the page was closed or the connection dropped after step 2), setup is closed and nobody holds a token. These steps clear the half-finished setup so the wizard can run again. They delete nothing once the token has been used, a tour or upload exists, or there is more than one workspace.

What they remove is everything of that half-finished site: the workspace, its token and its owner's account. From the version with sign-in on, that can include the first admin's account with its sessions and sign-in codes, so the site has no admin again until one is made after the new setup. This is the only way back to the setup step, and no tour can be lost by it, because the steps do nothing once a tour or an upload exists.

Use the SQL on this page, not the SQL of an older copy of this runbook. On a database this version has updated, the older SQL fails at `DELETE FROM user`, and can leave the token deleted with setup still closed; the SQL below also clears that state.

1. Save this as `reset-setup.sql` in the repository's folder.

```sql
DELETE FROM api_token WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token WHERE last_used_at IS NOT NULL);
DELETE FROM signin_code WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM session WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM signin_method WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM membership WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM user WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM setup WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
DELETE FROM workspace WHERE (SELECT count(*) FROM workspace) = 1 AND NOT EXISTS (SELECT 1 FROM tour) AND NOT EXISTS (SELECT 1 FROM upload) AND NOT EXISTS (SELECT 1 FROM api_token);
SELECT count(*) AS workspaces FROM workspace;
```

2. Export the database first, as in [Back up and restore](#back-up-and-restore).
3. Run the file against the database. The SQL is checked by this repository's tests on both targets; running it through Wrangler is **Unconfirmed**.

```sh
npx wrangler d1 execute demo-platform --remote --file reset-setup.sql --config wrangler.deploy.jsonc
```

The last result shows `workspaces` as 0 when setup was cleared. A 1 means one of the conditions above held and nothing was deleted.

4. Set a new setup code, because the old one may have been seen.

```sh
npm run setup:cloudflare -- --new-setup-code
```

5. Run the wizard again from [The setup wizard and Mythicshot](#the-setup-wizard-and-mythicshot).

## Removal

The guided command never deletes a database, bucket, Worker or secret. Removing an install is done by hand, in this order, and cannot be undone.

> [!WARNING]
> Deleting the database or a bucket destroys every workspace, tour and image in it for good: export the database first, as in [Back up and restore](#back-up-and-restore).

1. Delete the Worker, which takes the platform offline at every address. **Unconfirmed:** whether this also removes its custom domain's DNS record has not been checked.

```sh
npx wrangler delete --config wrangler.deploy.jsonc
```

2. Delete the database.

```sh
npx wrangler d1 delete demo-platform
```

3. Delete both buckets. **Unconfirmed:** whether a bucket that still holds objects can be deleted this way; if Wrangler refuses, empty it in the dashboard first.

```sh
npx wrangler r2 bucket delete demo-platform-drafts
```

```sh
npx wrangler r2 bucket delete demo-platform-public
```

4. If you used your own domain: deleting a Custom Domain does not delete its certificate, which you remove by hand ([Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)). If you set up a separate images address, remove it and its transform rule too.
5. Delete `wrangler.deploy.jsonc` from your checkout.

## Costs

Cloudflare's [Workers pricing page](https://developers.cloudflare.com/workers/platform/pricing/) lists the Free plan's limits: 100,000 Worker requests a day, and for D1 5 million rows read and 100,000 rows written a day with 5 GB of storage. The [R2 pricing page](https://developers.cloudflare.com/r2/pricing/) lists R2's monthly free tier: 10 GB-month of storage, 1 million Class A and 10 million Class B operations, and no charge for egress. With images served by the app (the default), every image view counts as a Worker request: see [Published images](#published-images).

> [!WARNING]
> Use above the free amounts is billed on paid plans; check both pricing pages before you rely on the free tier.

### Clean-up without a scheduled trigger

A publish that is abandoned half-way leaves images it already copied, recorded as pending and not served. Nothing needs to be scheduled to remove them: after 15 minutes without progress, the workspace's next publish, unpublish, tour list or upload (the recorder lists tours each time it opens its picker) retires them and deletes them, a page at a time, together with replaced images whose grace period has passed. A Cron Trigger is optional; this app does not define one, and adding one only makes the clean-up independent of traffic.

### Per-request limits on the Free plan

Cloudflare's [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/) gives the Free plan 50 subrequests and 10 ms of CPU time per request, and counts every call to R2 or D1 as a subrequest. The [D1 limits page](https://developers.cloudflare.com/d1/platform/limits/) allows 50 queries per Worker invocation on the Free plan and counts a batch as one query.

The app keeps every request at or under 40 database and storage calls, and the test suite drives each route to its worst case to check it. Publishing is the only job that needs more, so it runs over several requests of at most 12 images each: a 400-step tour takes 34 requests, and `scripts/publish.ts` makes them for you (see [Publish a tour](../README.md#publish-a-tour)). Unpublish and the clean-up of replaced images also work a page at a time. Each call of a publish refreshes one heartbeat row and marks only the images it copied, so a 400-step publish writes about 1,700 rows in all (D1's free amount is counted in rows written). A request that goes over 40 calls anyway logs `budget: a POST request made … calls`, which `npx wrangler tail --config wrangler.deploy.jsonc` shows.

The CPU limit has not been measured on Cloudflare. In plain Node on a desktop computer, the app's own CPU time for the heaviest requests was about 6 to 8 ms for the first request of a 400-step publish with a snapshot near its 512,000-byte cap, 5 to 8 ms for the page of such a tour, and 5 to 13 ms for an upload whose manifest is at its 262,144-byte cap (the higher figure on a cold start); every other request measured under 3 ms. Workers run on different hardware, so treat these as estimates, and keep tours well under the caps if a request is refused for CPU.

The API documentation page (`/docs`, see [API documentation](../README.md#api-documentation)) is built into the Worker, viewer included, which, with the brand's text font (Manrope) and the wordmark's two pictures, carried as text inside the script since 0.1.54, makes the Worker's script about 3,696,000 bytes, or 907,000 bytes compressed with gzip (measured by bundling the Worker's entry file with esbuild, minified; `test/node-docs-build.test.ts` prints the figure and fails above 1,000,000 compressed). The [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/) gives the size a Worker may have after compression on each plan; check the figure there before the first deploy of this version.

**Unconfirmed:** whether the Free plan's 10 ms of CPU time allows the first answer of the viewer's script. That file is 1,685,697 bytes, and the Worker turns it into bytes once, on the first request for it after a start, then keeps them: in plain Node on a desktop computer that first answer took about 20 ms and every later one about 0.5 ms; the page itself took under 2 ms the first time. A browser asks for the file once and then keeps it for a year, so the request is rare. If Cloudflare refuses it for CPU (error 1102 on `/docs/viewer.<hash>.js`, and a documentation page without its reference), the rest of the site is not affected: say so before changing anything, since the way out is to serve these files as static assets, which is not built.

**Unconfirmed:** the Worker's startup time. With the viewer built in, every cold start parses a script of about 2.3 MB before it answers anything, and that is true for a tour page and an API request as much as for the documentation page. It has not been measured on Cloudflare: at the first deploy of this version, check that the deploy is accepted (Cloudflare refuses a Worker whose startup takes too long; the [Workers limits page](https://developers.cloudflare.com/workers/platform/limits/) gives the time allowed) and that the first tour page after a quiet period opens as quickly as before. If either this or the CPU limit above is hit, the follow-up is the same: serve the documentation page's four files (the viewer's script and stylesheet, and the page's own two) as static assets instead of from the Worker's script.

## Billing prices

Only for a site with billing (the three Stripe settings `STRIPE_API_KEY`, `STRIPE_WEBHOOK_SECRET` and `STRIPE_PUBLISHABLE_KEY`; see [Billing](../README.md#billing-optional) in the README). The prices are not settings: each plan is sold at the active price in Stripe that carries the plan's lookup key, and the site reads them from Stripe, never at its start.

| Plan | Lookup key |
|---|---|
| Essentials, monthly (required: without it nothing is sold) | `mythicshot_essentials_monthly` |
| Essentials, yearly (optional: without it there is no yearly choice) | `mythicshot_essentials_yearly` |
| Personal (optional: without it there is no Personal plan) | `mythicshot_personal_yearly` |

The restricted key `STRIPE_API_KEY` needs Prices: read for this.

> [!WARNING]
> Upgrading to this version: give `STRIPE_API_KEY` Prices: read first, or nothing is sold after the update (the log says `billing: STRIPE_API_KEY may not read prices`).

### Changing plan: what the key needs

A Mythicshot Personal subscriber can move up to Mythicshot Essentials from the Account page (see [Changing plan](../README.md#changing-plan) in the README). For that the restricted key `STRIPE_API_KEY` also needs, set in Stripe's dashboard under Developers, API keys, on the restricted key, before the update:

- Invoices: write (Stripe's own preview of the change, reading the change's invoice, and voiding, deleting a draft of, or stopping the collection of the invoice of a change that was not paid; write includes read). Without it every preview answers `502 stripe_unavailable` and the audit record says `billing_answer_refused` with `plan_change_preview` and `permission`; nothing is changed. For a move down to Personal it is also the confirmation's check of the day's amount (the preview of the subscription's next invoice): without it Stripe refuses that preview, so the schedule just made is released at once, the move answers `502 stripe_unavailable`, the record is failed, and the audit record says `billing_answer_refused` with `plan_change_day`; nothing is left at Stripe.
- Subscriptions: write (already needed for a delete's cancel): the change itself.
- Subscription schedules: write (a move down to Personal, scheduled for the end of the paid period: the schedule made from the subscription, its phases (a one-year duration and the billing date reset at the Personal phase), and its release on "Keep my current plan", on a delete (also a schedule made in Stripe), or when the subscription is cancelled on Stripe's page; write includes read). The confirmation's check of the day's amount uses the invoice preview: see Invoices above. A known limit: the day's invoice must be exactly the Personal price, so a customer with anything else due that day (an invoice item left on the customer at Stripe, a proration) is refused with "the amount changed" each time they try; remove or settle that item in Stripe, then they can move. Without it the move down answers `502 stripe_unavailable` and the audit record says `billing_answer_refused` with `plan_change_schedule`; nothing is changed.
- PaymentMethods: read (the card the change is charged to). Without it every preview answers `502 stripe_unavailable` and the audit record says `billing_answer_refused` with `payment_method`; nothing is changed.
- Customers: read (when the subscription has no payment method of its own, Stripe charges the customer's default, read with it); without it such a subscriber's preview answers 502 the same way (`customer_payment_method`).
- PaymentIntents: read (what an unpaid change's payment waits for: the bank's approval, a refused card, a payment in flight). Without it an unpaid change is voided at once and the subscriber is told it did not go through.
- Customer balance transactions: write (a change Stripe charged at once for more than confirmed has the difference, up to 100 minor units of the currency, added to the customer's credit). Without it the difference is recorded as a billing problem and the operator is mailed.

An existing listener (the endpoint registered in Stripe under Developers, Webhooks) must also be given two more events: `customer.subscription.pending_update_expired` and `customer.subscription.pending_update_applied`. Without them an abandoned bank approval is still voided, but only at the next preview, another notice or the daily billing sweep, up to a day later.

No other event is needed for the move down: the site follows it from `customer.subscription.updated` (which the listener already has) and the daily billing sweep; the `subscription_schedule.*` events are not used.

**How to tell it worked:** on a test site with a test key, a Personal subscriber's Change plan shows the figures and the card; an Essentials subscriber's shows Mythicshot Personal with the day it changes, and after confirming, the Billing card says "Changes to Mythicshot Personal on <date>." On the day (a test clock moved past it), Stripe shows one paid invoice of exactly the Personal price, its billing reason "Subscription update", for a year from that day, and the plan on the card is Mythicshot Personal.

### A plan change needs a person

The monitor's billing-prices check mails "A plan change needs a person" with the workspace's id, and the Admin page counts it in `billing_problems`. On this route there is no server command: print what the site holds with `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "SELECT plan_change FROM workspace WHERE id = '<workspace id>'"`, then look at that subscription in Stripe. Where the steps below say `plan-change clear`, run `npx wrangler d1 execute demo-platform --remote --config wrangler.deploy.jsonc --command "UPDATE workspace SET plan_change = NULL WHERE id = '<workspace id>'"` once Stripe holds no pending update for it (this writes no audit row: note it yourself).

- Paid without the change (`paid_unapplied`): the subscriber paid for Essentials and is still on Personal. Either give them the plan they paid for: in Stripe, change the subscription's price to the Essentials price WITHOUT proration (Stripe's "Don't prorate" / `proration_behavior=none`); the site then marks the change done by itself at Stripe's notice. Or refund the payment in Stripe (a credit note for the whole of it on that invoice clears the record by itself), then run `plan-change clear <workspace id>`.
- Stuck (`stuck`): the site could not tell for a day what Stripe holds. Look at the subscription's open invoices in Stripe and void by hand any left by the change (billing reason "Subscription update"; never a renewal), then run `plan-change clear <workspace id>`. Clear refuses while Stripe still holds a pending update: wait for it to end (about a day).
- An overcharge not credited: credit the difference to the customer's balance in Stripe by hand, then clear the record (the server command on the Docker and cPanel routes needs `--paid-handled` for this).
- A move down to Personal done with `stuck` (`undo_late`): the subscriber pressed "Keep my current plan" but Stripe changed the price on the day before the release landed. They were charged for Personal. Decide with them (a refund or a move back up), then clear the record as below.
- A payment taken for a change, from the card or from credit: refund or credit it in Stripe before clearing the record (the server command on the Docker and cPanel routes has `--paid-handled` for this; here, clear it with the command above once it is refunded or credited).
- Move-down outcomes: `scheduled`, `refused`, `stripe_refused`, `changed`, `changed_while_stuck`, `undo_late`, `undo_unavailable`, `schedule_gone`, `released`, `failed`, `released_for_deletion`, `released_after_change`, `schedule_gone_after_change`, `schedule_restored`, `unchecked_released`, `changed_unchecked`.
- A scheduled move to Personal that waits for a person (`stuck`, with `stuckFrom` in the record the command above prints): look at the subscription's schedule in Stripe. Clearing the record cancels nothing by itself: release the schedule in Stripe first if the move should not happen (the move then does not happen), then clear the record; to let the move happen, leave the schedule and the record, then clear it after the move. For a schedule made or edited in Stripe (`foreign`) the way out is always to release the schedule in Stripe, then clear: the site never releases it, and clear refuses while it is attached, also after the move. A schedule found edited in Stripe around the move's moment is marked `reshaped` and held the same way (`foreign`, "being checked"): the site never releases it, also after the move; release it in Stripe, then clear. What the card shows depends on where the mark came from (`stuckFrom`): after an undo the site could not do (`undo`, `late`), the move with no undo and "We could not undo this here."; after a schedule edited in Stripe (`foreign`), no date, only "Your move to Mythicshot Personal is being checked." (the site never releases that schedule; a delete still does); after a release that keeps failing while the subscription is cancelling (`release`), the ending subscription's card, not the move; after a day with no answer (`unsure`, also a move still open a day past its moment), "Your last attempt to change plan is still being sorted out." When the schedule edited in Stripe is put back exactly as the site made it, the sweep ends the mark by itself and the undo is back.
- A scheduled move to Personal stuck after an undo the site could not do (`undo_unavailable`): Stripe holds the schedule on another price. Look at it in Stripe, release it if the subscriber should keep their plan, then clear the record.
- A move to Personal done with `attached`: the site's release of its schedule after the day did not land; the sweep retries it, and after two days the record is marked stuck and mailed. Release the schedule in Stripe, then clear the record.
- A move down to Personal done with `unchecked` (outcome `changed_unchecked`): the day came while the confirmation's check of the day's amount had never got an answer, so the plan changed without it. Compare the day's invoice in Stripe (billing reason "Subscription update", on the subscription) with the Personal price the subscriber was shown; if it differs, refund or credit the difference in Stripe. Then clear the record.
- A move down failed with `unchecked_released`: the confirmation's check of the day's amount never got an answer, so the site released its schedule an hour later (or from 2 hours before the day) and the move did not happen; nothing was charged. Nothing to do at Stripe: the subscriber can try again. The record clears itself after a week. That release before the day is made by the monitor's run (the `monitor` job on the Admin page's scheduled jobs card, hourly by default), which settles the move down's stale claims (at most 5 a run) besides its checks: a move down is offered and confirmed only until 3 hours before the day, and an unchecked claim is released from 2 hours before it, so at least two hourly runs come in between. Set to run less often than hourly, the monitor may miss that window; the move then reaches its day unchecked and ends as `changed_unchecked`, which is mailed for a person.
- A move down to Personal failed with `foreign` and `stuck`: after a lost answer the subscription named a schedule the site did not make (made in Stripe outside the change's own minutes, or not as the site makes one). The site never releases it. Decide in Stripe whether it stays, then run `plan-change clear <workspace id>`.
- A move down to Personal stuck (state `down_scheduling` or `down_releasing`, `stuck`): the site could not tell for a day whether Stripe holds the schedule. Look at the subscription in Stripe: if it has a schedule the subscriber did not keep (they pressed "Keep my current plan", or the move failed), release it in Stripe (Subscriptions, the subscription, the schedule, Release), then run `plan-change clear <workspace id>`. Clear refuses while the subscription still has a schedule on it, because the move would then happen on its day with nothing on the site to show or undo it.

> [!warning] Proration charges twice
> Changing the price in Stripe WITH proration charges the subscriber again for a year they already paid for: always choose no proration when you apply a plan the subscriber paid for.


### Give a price its lookup key

1. In Stripe's dashboard, in the same mode as `STRIPE_API_KEY` (test or live), open the plan's product and its price.
2. Edit the price, fill in the plan's lookup key from the table above, and save. Through Stripe's API it is the price's `lookup_key`.
3. The price must be active, recurring, of one amount per unit (not tiered, not metered), and billed one period at a time: a month for the monthly price, a year for the other two.

**How to tell it worked:** within 10 minutes the Subscribe page (`/billing/subscribe`) shows the price's amount, and the Admin page's summary request (`GET /api/v1/admin/summary`) answers `billing_price: "ok"`.

### Change a price

1. In Stripe, create the new price on the same product.
2. Set the plan's lookup key on the new price and choose to transfer it from the old one (`transfer_lookup_key=true` through the API). The old price then has no key.
3. Nothing to do on the site: no setting, no deploy. Within 10 minutes every page and mail states the new amount, and new checkouts use the new price. A checkout started from a page that still showed the old price is refused (409 prices_changed) and the page opens again with the new amount: nobody is charged an amount they were not shown.

Existing subscribers stay on their old price at Stripe and keep their plan. If they should pay the new price, move their subscriptions in Stripe.

**How to tell it worked:** the Subscribe page shows the new amount within 10 minutes.

### When a price differs from what was shown

The monitor's `billing-prices` check fails (and mails at once) when a checkout was charged at another price than the Subscribe page showed, or a subscription's price of its plan changed from what the site stored. Its line names the workspace's id, the subscription's id and both amounts. Look at the subscription in Stripe: a price changed there without moving its lookup key to it, or a subscription moved to a price the site does not sell the plan at; move the key to the price you mean to sell. Moving subscribers to the price that carries the key raises no alarm. One mail per difference; the check passes again by itself after 20 hours, with no "back to normal" mail. Run the monitor at least every hour, as it is meant to: a difference is mailed only by a run within 20 hours of it (the digest lists it either way).

### When the page says prices can't be loaded

The Subscribe page says "Prices can't be loaded right now. Try again in a few minutes." and shows no payment form while the site cannot read the monthly price: Stripe could not be reached (it asks again after 30 seconds at the earliest), or no active price carries `mythicshot_essentials_monthly` in the key's mode. Everything else keeps working. Look in the Worker's log (`npx wrangler tail`) for a line that starts with `billing:`: it names the lookup key or the setting, never a value. The Admin page's summary request answers `billing_price: "missing"` when Stripe answered without a monthly price, `"could_not_check"` when it gave no answer.

### Sites that name their prices

`STRIPE_PRICE_ID`, `STRIPE_PRICE_ID_YEARLY` and `STRIPE_PRICE_ID_PERSONAL`, the settings of earlier versions, are optional overrides: a price one of them names is that plan's price, and no lookup is made for it. Without `STRIPE_PLANS` such a site sells exactly the plans it names, as before, though its pages now state the amounts Stripe gives and its key needs Prices: read (above). `STRIPE_PLANS` (such as `monthly,yearly,personal`) lists the plans sold: the ones it lists that no setting names are found by their lookup keys. A price change on a site that names its prices still needs its setting changed. To change prices in Stripe alone, give the prices their lookup keys first, then remove those settings (the vars of your install's settings) and deploy.

## Accounts and mail

The site's terms (see [The site's terms](../README.md#the-sites-terms) in the README) work on Cloudflare as on the Node target: the screen, "I agree", the Account line and the Admin column, all from the database. But they are published with the server command, which runs on the Node target only, so terms cannot be published on Cloudflare yet, and a Cloudflare install has none: nobody is asked anything, and every answer is as before.

The database of a Cloudflare install holds accounts as the Node target's does: the setup wizard makes the owner's. A Worker sends mail once it is switched on (see [Mail](#mail)), but the server command that makes the first admin, prints recovery links, changes an address and reads the audit record runs on the Node target only. Sign-in links go only to the accounts of a site that has an admin, so a Cloudflare install has no admin, its sign-in page sends no link, and nobody can sign in to its dashboard, with mail on or off. Mythicshot, the API tokens, tours, publishing and the storage allowance work as before. How accounts behave where they can be used is in [Accounts and signing in](../README.md#accounts-and-signing-in) in the README.

What that means for the operator's usual tasks:

| Task | On Cloudflare in this version |
|---|---|
| Mail does not arrive | With mail off none is sent, and nothing needs fixing. With mail on, read the Worker's log and run the check in [Mail](#mail). Mythicshot is not affected either way |
| Someone is locked out | Nobody can sign in to the dashboard here. Mythicshot keeps working with its token |
| An account's address is wrong | There is no command to change it here. Nothing on a Cloudflare install uses the address yet, since no mail is sent and nobody signs in |
| A workspace is over its allowance | Delete tours with Mythicshot or the API (see [The tour API](../README.md#the-tour-api)), or raise or remove the `STORAGE_ALLOWANCE_BYTES` var in `wrangler.deploy.jsonc` and run `npm run setup:cloudflare -- update`, which keeps the var. A workspace's own allowance is set on the dashboard's Admin page, which needs an admin, so it cannot be set here |
| Read the audit record | It stays empty: everything it records needs an admin or a sign-in |

The var `INVITE_CONTACT`, who to ask for an invite, works here: the sign-in page shows it, and `update` keeps it; so does `SUPPORT_CONTACT`, who an account writes to, named at the end of the notice after many deletions (an email address or an `https://` address, such as `"SUPPORT_CONTACT": "support@example.com"`; anything else is left out), as it keeps `SITE_HOST` and `STORAGE_ALLOWANCE_BYTES`. So does the var `DOWNLOAD_URL`, the `https://` address of the page the desktop app is downloaded from, which the dashboard's Account and Connections pages link to: add it by hand to `vars` in `wrangler.deploy.jsonc`, such as `"DOWNLOAD_URL": "https://downloads.example.com/mythicshot/"`, and run `npm run setup:cloudflare -- update`. A value that cannot be used closes nothing: the link is left out, and the Worker's log shows `download page: off, because DOWNLOAD_URL is not a usable https address.` once per instance. The three sign-in lifetimes, `SESSION_MAX_DAYS`, `CONNECTION_IDLE_DAYS` and `CONNECTION_MAX_DAYS`, are kept the same way, each a whole number of days from 1 to 3650 or `"off"`, such as `"CONNECTION_MAX_DAYS": "365"`; a value that cannot be used closes nothing, the default applies and the Worker's log names the setting once per instance. Nobody can sign in on this install in this version, so they change nothing yet, and the setup token is never touched by them. Their meaning is in [Settings](../README.md#settings) in the README.

The var `HELP_URL`, the `https://` address of your help or FAQ page, works the same way: the account menu under the username at the top right of the dashboard then has a "Help" item that opens it in a new tab. Add it by hand to `vars` in `wrangler.deploy.jsonc`, such as `"HELP_URL": "https://www.example.com/help/"`, and run `npm run setup:cloudflare -- update`, which keeps it. A value that cannot be used closes nothing: the item is left out, and the Worker's log shows `help page: off, because HELP_URL is not a usable https address.` once per instance.

The var `HOME_URL`, your site's home page, works here too: the mark and the name "Mythicshot" at the top of the dashboard, the sign-in pages and the invite page become one link to it, in the same tab (see [The brand and the home page](../README.md#the-brand-and-the-home-page) in the README). Add it by hand to `vars` in `wrangler.deploy.jsonc`, such as `"HOME_URL": "https://www.example.com/"`, and run `npm run setup:cloudflare -- update`, which keeps it. As with `DOWNLOAD_URL`, a value that cannot be used closes nothing: the mark and the name are no link, and the Worker's log shows `home page: off, because HOME_URL is not a usable address. The site runs; the logo is not a link.` once per instance.

The var `SOURCE_URL` is the `https://` address of the source code of the copy the Worker runs: every sign-in page, every dashboard page and the API documentation end with the line "Mythicshot <version> · Source code", whose link leads to it, and to the product's own repository without it (see [Settings](../README.md#settings) in the README). An install that runs a changed copy adds it by hand to `vars` in `wrangler.deploy.jsonc`, such as `"SOURCE_URL": "https://code.example.com/our-copy"`, and runs `npm run setup:cloudflare -- update`, which keeps it. Unlike the vars above, a value that cannot be used is refused, as a storage allowance that cannot be read is: every path answers 500 `misconfigured` until it is fixed, and the Worker's log shows `source code: SOURCE_URL is not a usable https address. Write the address of this copy's source code, or leave it out for the default.`

The var `CREDIT_LINE` set to `off` (any case) turns the credit line off for the whole site: no tour page, restricted tour page or shared image or clip page shows "Made with Mythicshot", whatever a workspace's plan or switch says (see [The credit line and the trial stamp](../README.md#the-credit-line-and-the-trial-stamp) in the README). Unset, empty or anything else, the line shows. Add it by hand to `vars` in `wrangler.deploy.jsonc`, such as `"CREDIT_LINE": "off"`, and run `npm run setup:cloudflare -- update`, which keeps it. It never stops the site and does not touch the trial stamp. A workspace switching its own line off, or on again, on the Settings page leaves a row `credit_line_changed` in the audit record, with the account, the workspace and the new value of the switch (`{"hidden":1}` or `{"hidden":0}`) and nothing more, as on the Node target; without an admin nobody can sign in to a Cloudflare install's dashboard, so the row stays as unused as the switch. The same goes for the workspace's brand on its shared pages (see [Your brand on shared pages](../README.md#your-brand-on-shared-pages)): a change of its link or colour leaves `brand_changed`, a logo sent or replaced `brand_logo_set`, a logo removed `brand_logo_removed`, a change of the own stamp's choice or corner (see [Your own stamp](../README.md#your-own-stamp)) `brand_stamp_changed`, each with the account and the workspace and nothing more. The logo is a file in the private bucket under `brand/`, served only by the Worker with a check on every request; migration 0032 must be applied (`npm run setup:cloudflare -- update` does it) before the Settings page can store a brand, and until then every page is served as before; migration 0033 (the own stamp) the same way, and until it is applied the pages show the brand without a stamp.

The var `SIGNUP` set to `open`, exactly, lets anyone make an account from the sign-in page with an email address, at most `SIGNUP_DAILY_LIMIT` new accounts a day (UTC; 200 unless set, as `"200"` or `200`; `0` closes sign-up while the page keeps its open wording, and `"invite"` brings back the invite-only page), as [Open sign-up](../README.md#open-sign-up) in the README describes. Add them by hand to `vars` in `wrangler.deploy.jsonc`, such as `"SIGNUP": "open"`, and run `npm run setup:cloudflare -- update`, which keeps both and applies migrations 0044 and 0046 first. Unset, empty or `"invite"` is invite-only, the default; a value that cannot be used is invite-only (or 200) and the Worker's log says `signup: invite-only, because SIGNUP is neither invite nor open. The site runs; nobody can sign up without an invite.` or `signup: SIGNUP_DAILY_LIMIT is not a whole number from 0 to 100000, so it is 200. The site runs.` once per instance. The optional var `SIGNUP_NEXT_URL`, an `https://` address such as the app's download page, is where a brand-new account made by sign-up lands once; a value that cannot be used is left out with the line `signup: SIGNUP_NEXT_URL is not a usable address, so new accounts land on the dashboard as before. The site runs.` once per instance, and `update` keeps it with the other two. The per-network limit uses the connecting address Cloudflare gives. Nobody can sign in on this install in this version (it has no admin), so it changes nothing yet.

The var `EMBEDDING` set to `on`, exactly, switches embedding on, so a public tour can be shown inside another website and the dashboard offers "Embed…"; without it (the default) a tour's page may be framed by your own dashboard alone, so add it to `vars` in `wrangler.deploy.jsonc` before deploying the version that adds it, or tours already shown inside other websites stop showing there and those sites' visitors see their browser's page for a blocked frame (see [Embedding a tour in another website](../README.md#embedding-a-tour-in-another-website) in the README).

## Mail

A Worker sends the same mails as the Node target, through the same kind of mail server, once mail is switched on: sign-in links, the link and notice of an email change, invites, links for viewers of a restricted tour or item, the notice of a new connection of Mythicshot, the low storage mails and, from the scheduled handler, the billing warnings. Mail is off until it is switched on; without the settings below, nothing changes. What each mail says, and the limits on how many go out, are the Node target's, in [Mail](../README.md#mail) in the README.

Nothing in this section has been tried against a real mail server from a real Worker: see [To try in the rehearsal](#to-try-in-the-rehearsal) below.

### Switch mail on

The settings are the Node target's, with the same names. Add the vars by hand to `vars` in `wrangler.deploy.jsonc`, each value in quotes, with your own sender, mail server and mailbox in place of the examples:

```jsonc
"MAIL_MODE": "smtp",
"MAIL_FROM": "no-reply@example.com",
"SMTP_HOST": "mail.example.com",
"SMTP_PORT": "465",
"SMTP_USER": "no-reply@example.com"
```

Then set the mailbox's password as a Worker secret. The command asks for it and does not show it as you type:

```sh
npx wrangler secret put SMTP_PASSWORD --config wrangler.deploy.jsonc
```

Run `npm run setup:cloudflare -- update`, which deploys and keeps the mail vars as you wrote them. Links in the mails use the app address with two addresses, or `SITE_HOST` on one address, as on Node.

> [!WARNING]
> Never put `SMTP_PASSWORD` or `SMTP2_PASSWORD` in `vars`: vars are plain text in the file and in the dashboard. Set them only with `wrangler secret put`.

If one is written there anyway, in `wrangler.deploy.jsonc` or in the checked-in `wrangler.jsonc`, every run of `npm run setup:cloudflare` says so, naming the setting and the file and never the value, and a run that writes `wrangler.deploy.jsonc` (setup or `update`, without `--dry-run`) leaves it out; one in `wrangler.jsonc` is never copied into it. Change the mailbox password at your provider, since the old one has been readable, and set the new one as a secret.

To switch mail off again, set `"MAIL_MODE": "off"` (or remove the line) and run `update`; the secret can stay, or be removed with `npx wrangler secret delete SMTP_PASSWORD --config wrangler.deploy.jsonc`.

### Ports

| `SMTP_PORT` | What the Worker does |
|---|---|
| unset, empty or `"465"` | TLS from the first byte, as on Node. Use this when your mail server offers it |
| `"587"` | STARTTLS: it greets the server in plain text, asks it to start TLS, and sends the sign-in only over TLS. A server that does not offer TLS there gets nothing more |
| `"25"` | Refused: the platform blocks outgoing connections to port 25. Mail stays off, and the log says `mail: off, because SMTP_PORT is 25, which the hosting platform blocks. Use 465, or 587 for STARTTLS. The site runs; sign-in mails are not sent.` |
| any other | TLS from the first byte, as on Node |

The platform is expected to check the mail server's certificate against `SMTP_HOST`, and this app has no setting to switch that off. That is expected, not yet confirmed: it is among the items in [To try in the rehearsal](#to-try-in-the-rehearsal).

### A second mail server

Optionally, a second mail server takes over when the first cannot be used, so that one provider being down does not stop sign-in. It has four settings like the first server's, `SMTP2_HOST`, `SMTP2_PORT`, `SMTP2_USER` and `SMTP2_PASSWORD`, and the same sender (`MAIL_FROM`):

```jsonc
"SMTP2_HOST": "backup-mail.example.com",
"SMTP2_PORT": "587",
"SMTP2_USER": "no-reply@example.com"
```

```sh
npx wrangler secret put SMTP2_PASSWORD --config wrangler.deploy.jsonc
```

Each mail is tried on the first server once. The second is tried, once, only when the first could not be reached, did not start TLS, refused the sign-in or refused the sender. It is never tried for a recipient the first server refused or did not answer for, nor once the mail itself had been handed over, so a mail is never sent twice by this. A second server whose settings cannot be used leaves mail on through the first, and the log says `mail: the second mail server is not used, because SMTP2_HOST is missing or not usable. Mail goes through the first one only.` (naming the setting). To change provider later, change the vars and the secret and run `update`; nothing else changes. The Node target does not read these four.

### What the log says

The Worker's log lines are kept by Cloudflare: `wrangler.jsonc` switches on the Worker's logs (`observability`), so they can be read later in the dashboard, under the Worker's Observability (or Logs) page, as well as live with `npx wrangler tail --config wrangler.deploy.jsonc`. The platform's own line for every request is left out, and none of the app's lines holds an address, a code or a secret. **Unconfirmed:** how long Cloudflare keeps them on your plan; check it in the dashboard before relying on them.

A mail that the person was told is on its way (a sign-in link, an email change's link or notice, a viewer link) and that the mail server did not take also leaves a row `mail_not_sent` in the audit record, with which mail and the reason word, never the address; the same row is written on the Node target. The audit record is in the database, so it lasts whatever happens to the logs.

A mail setting that cannot be used never closes the site: mail stays off, and the Worker's log shows one line once per instance that names the setting and never a value, the same lines as on Node, such as `mail: off, because SMTP_HOST is missing or not usable. The site runs; sign-in mails are not sent.` A value written without quotes (a number in the JSON) is a value that cannot be used. A mail that the server did not take is one line with a fixed reason (`connect`, `tls`, `auth`, `refused` or `timeout`), such as `mail: a sign-in mail could not be sent (auth)`, as on Node.

### How sending fits the requests

The mails that Node sends after the answer are sent after the answer here too, kept alive with `waitUntil`: asking for a sign-in link answers the same, at once, whether the address has an account or not and however slow the mail server is. Invites wait for the mail server before they answer, as on Node. Each mail is one connection, one mail at a time per request, and every wait is shorter than on Node (5 s to connect, 10 s for each reply, 12 s for a whole mail per server). All the mails one request sends after its answer share one bound of 24 seconds, one mail tried on both servers, so they end within the 30 seconds the platform gives work after the answer; a mail with no time left is not sent, and leaves its line and its audit row. A connection that does not open within its 5 seconds is closed, so a mail server that never answers cannot use up the six connections one invocation may hold open. The scheduled handler's sweeps are not held to that bound: each of their mails has its own time. Each mail counts as one call against the request's budget of 40, as on Node.

### Removal warnings once mail is on

> [!WARNING]
> An install that has a Cron Trigger for the scheduled handler and `"BILLING_REMOVAL": "on"` starts sending the billing removal warnings as soon as mail settings are added, and removal of the content of the workspaces whose warnings went out follows on their removal day, as on Node, with their accounts kept and removed 24 months later after four more warnings unless they subscribe (see [Removal after 90 days](../README.md#removal-after-90-days) and [What the removal keeps](../README.md#what-the-removal-keeps) in the README). Apply migration 0047 first (`npm run setup:cloudflare -- update` does it): before it the sweep sends and removes nothing.

Until now a Worker could send no warning, so nothing on such an install was ever removed. Before you add the mail settings to an install that bills, decide whether removal should run: if not, remove `BILLING_REMOVAL` (or set it to anything but `on`) first, and run `update`.

### Clear an unconfirmed claim

A low storage mail or a billing warning that was handed to the mail server and then failed, or whose sending was cut off, may have arrived, so the sweep never sends it again by itself: its claim stays unconfirmed, and each sweep's summary in the Worker's log lists the workspace by its id once the claim is an hour old. On Node the admin clears it with `storage-sweep --clear-claim` or `billing-sweep --clear-claim`. A Worker has no command line, and no address of the site may do this, so on Cloudflare the same clearing runs from your computer, in the checkout you set the install up from, against the install's database through Wrangler, as the other database steps of this runbook do:

```sh
node scripts/claims-cloudflare.ts storage <workspace id>
node scripts/claims-cloudflare.ts billing <workspace id>
```

It runs the app's own clearing, with the Node command's words: `Cleared 1 unconfirmed storage mail; the next check or sweep sends it again if it is still due.`, or `That workspace has no unconfirmed storage mail. Nothing was changed.`, and records `storage_mail_claim_cleared` or `billing_warning_claim_cleared` in the audit record. Only a claim more than an hour old is cleared, on Cloudflare as on Node: a younger one may belong to a mail still on its way, and clearing it could send the mail twice, so the command says `That workspace's unconfirmed storage mail is less than an hour old and may still be on its way. Nothing was changed; run this again later.` Each step is one `npx wrangler d1 execute` on the database `wrangler.deploy.jsonc` names under the binding `DB`, with `--remote` and your own Wrangler login.

A clearing is two statements in one call: first its audit row, written only while the claims counted just before are still there, then the delete, which runs only right after that row was written. **Unconfirmed:** that D1 runs the two together, all or nothing. If it does not, the worst half-done state is the audit row with nothing cleared, never claims deleted without their row; the command then says `Wrangler could not finish the query on the install's database, so it may have been partly done: at worst a record of the clearing with nothing cleared. Run the same command again to see what is left.`, and running it again clears what is left, with a row of its own.

### Check the settings

The check connects to each mail server, starts TLS, signs in and says goodbye; it sends no mail. It runs in the Worker's scheduled handler, for the name `mail-check`, which no Cron Trigger sends: no request or address reaches it. Run the Worker on your computer with its scheduled handler exposed, with the password in `.dev.vars` beside `wrangler.deploy.jsonc` (a line `SMTP_PASSWORD="<password>"`, deleted afterwards):

```sh
npx wrangler dev --test-scheduled --config wrangler.deploy.jsonc
```

and, in a second terminal:

```sh
curl "http://localhost:8787/__scheduled?cron=mail-check"
```

The first terminal then shows one line per server, such as `mail check: the first mail server took the sign-in; nothing was sent.` or `mail check: the first mail server did not take the sign-in (auth); nothing was sent.`, after any line about the settings. This connection leaves from your computer, so it checks the settings and the mail server, not the platform's way out (see below).

### To try in the rehearsal

Nothing in this section has run against a real mail server from a real Worker: the tests drive the whole conversation over sockets that live in memory. Try each of these in the move's rehearsal, before relying on mail, and watch `npx wrangler tail --config wrangler.deploy.jsonc` while you do:

1. That a deployed Worker can reach the mail server on port 465 and on port 587. The platform's documentation names only port 25 as blocked; it does not say that the others are open.
2. On port 465, three bad certificates are refused: one for another host name, one that has expired, and one signed by no trusted authority. Use a test server of your own for these.
3. The same three bad certificates on port 587, after STARTTLS.
4. An `SMTP_HOST` written as an address (such as `192.0.2.10`) rather than a name: whether the platform connects and how it checks the certificate then.
5. A server that sends plain text after its yes to STARTTLS and before TLS: the mail must not be sent (the line says `tls`).
6. A first server that never answers (an address that drops every packet): the mail goes through the second server within the 24 seconds, and the first socket is closed.
7. A first server that refuses the connection, and one that refuses the sign-in: each time the second server sends the mail, once.
8. The real time the platform gives work after the answer (`waitUntil`) and the CPU time a request with a TLS connection in it uses on your plan: a mail on a slow server must not be cut off.
9. Whether the log lines are kept and can be read in the dashboard later, and for how long.
10. Whether `npx wrangler dev --remote --test-scheduled --config wrangler.deploy.jsonc` runs the mail check from Cloudflare's network with the deployed secrets.
11. Your mail provider's limit on sign-ins at once from one mailbox: several requests at once each open their own connection.
12. A sweep cut off by the scheduled handler's time limit in the middle of its mails: the claims it leaves, and clearing one with `node scripts/claims-cloudflare.ts`.
13. A deploy with no mail settings opens no socket at all: ask for a sign-in link and check the log and the dashboard show no connection.

## Troubleshooting by symptom

| Symptom | Likely cause | What to do |
|---|---|---|
| The command says Wrangler is not signed in | No `wrangler login` yet on this computer, or it expired | Run `npx wrangler login`, then the same command again. |
| `wrangler login` cannot reach its callback | Signing in on a remote machine | Use `npx wrangler login --device`. |
| The deploy stops asking for a `workers.dev` subdomain | The account has none registered yet | Register one in the dashboard under Workers & Pages, then run the command again. |
| The deploy fails and the command says Cloudflare would not attach the address | Most often, the domain is not an active zone on this account | The command has already taken the address out of `wrangler.deploy.jsonc`. Run the same command again to finish on the address you had before (or `workers.dev`), and run it with `--domain` again once the zone is active. |
| The deploy fails for another reason while a new address waits | A network problem, an unregistered `workers.dev` subdomain, or anything else Wrangler reports | The address stays confirmed but not attached. Fix what Wrangler reported and run the same command again; `--no-domain` gives up on the address. |
| The command stops about `account_id` | `wrangler.jsonc` or `wrangler.deploy.jsonc` sets an `account_id` that conflicts with `CLOUDFLARE_ACCOUNT_ID`, with the other file, or with your login | Remove the hand-added `account_id`, or make the values agree. |
| The command stops asking for `--replace-existing-domain` or `--adopt-existing` | A new own address, or a same-named database, bucket or Worker, needs a confirmation `--yes` does not give | Read what it printed; pass the flag only if you accept it, or choose another hostname or `--name`. |
| The command stops listing several accounts | The login can use more than one account | Set `CLOUDFLARE_ACCOUNT_ID` to the one to use, as in [Modes and options](#modes-and-options). |
| Something that was at the hostname stopped working after you attached it | Attaching an address replaces its DNS record or Worker domain | Choose another hostname with `--domain`, then restore the old record in the dashboard's DNS settings. |
| "Please enable R2 through the Cloudflare Dashboard" (code 10042) | R2 is not enabled on the account yet | In the dashboard, open R2 object storage and enable it, then run the command again. |
| The command stopped half-way | A Cloudflare call failed | Fix what it reported and run the same command again; it reuses what was made. |
| Requests fail with a database or bucket error | The migrations were not applied, or `wrangler.deploy.jsonc` was edited by hand | Run `npm run setup:cloudflare -- status`, then the setup again. |
| A script or the recorder gets error 1010 on the `workers.dev` address | The Browser Integrity Check refused its User-Agent | Use your own domain, or a client that sends a descriptive User-Agent. |
| Visitors get error 1027 | The Free plan's 100,000 requests a day are used up | Wait for midnight UTC, move to the Workers Paid plan, or serve images from [a separate address](#optional-later-step-a-separate-address-for-images). |
| `/setup` shows `{"error":"not_found"}` before anyone finished it | `SETUP_CODE` is not set or is shorter than 16 characters | Run `npm run setup:cloudflare -- status`; set a code with `--new-setup-code`. |
| `/setup` shows `{"error":"not_found"}` and nobody holds the token | The claim was saved but its answer was lost | See [The token was lost](#the-token-was-lost-before-anyone-saved-it). |
| "That setup code isn't right." | The code typed differs from the secret | Secrets cannot be read back: run the command with `--new-setup-code`. |
| "This site has already been set up." | Someone finished setup first | If nobody holds the token, see [The token was lost](#the-token-was-lost-before-anyone-saved-it). |
| The images address stays Initializing | Not yet connected | In the bucket list, use the menu next to the bucket and choose Retry connection. |
| Every address answers `{"error":"misconfigured"}` with status 500, `/healthz` included | `TOURS_HOST` and `APP_HOST` in `wrangler.deploy.jsonc` are a pair the Worker cannot use | Empty both, then run `npm run setup:cloudflare -- update` ([Two addresses](#two-addresses)). |
| The `workers.dev` address shows an empty page with status 421 while your own address works | Both vars are set, and with two addresses every other host name is refused | To have one address again, empty both vars ([Two addresses](#two-addresses)). |

## Pages this runbook relies on

- [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), for the free address, its format and its limits.
- [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), for attaching your own address, the CNAME restriction and the certificate left behind.
- [Workers routes](https://developers.cloudflare.com/workers/configuration/routing/routes/), for running a Worker on a proxied hostname.
- [Onboard a domain](https://developers.cloudflare.com/fundamentals/manage-domains/add-site/), for moving a domain's DNS to Cloudflare and the DNSSEC warning.
- [Partial (CNAME) setup](https://developers.cloudflare.com/dns/zone-setups/partial-setup/), for keeping DNS elsewhere and its plan requirement.
- [Cloudflare for SaaS: get started](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/getting-started/), [its plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/) and [Workers as your fallback origin](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/advanced-settings/worker-as-origin/), for the advanced third way.
- [Wrangler general commands](https://developers.cloudflare.com/workers/wrangler/commands/general/), for `wrangler login` and `wrangler whoami`.
- [D1 Wrangler commands](https://developers.cloudflare.com/d1/wrangler-commands/), for creating the database, applying migrations, running SQL and exporting.
- [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/), for exports and running SQL files.
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/), for its history and restoring.
- [Create R2 buckets](https://developers.cloudflare.com/r2/buckets/create-buckets/), for the command and the naming rules.
- [R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/), for the lock on the safety copy's prefixes.
- [R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/), for the optional images address and the `r2.dev` limits.
- [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/) and [Workers Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/), for `wrangler secret put` (including piped input), `wrangler secret list` and `wrangler deploy`.
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/), for the free amounts and the paid plan.
- [Workers TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/), for `connect()`, `secureTransport`, `startTls()` and the blocked port 25.
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), for the daily request limit, error 1027, and the subrequests, CPU time and queries allowed per request.

The guided command is [scripts/setup-cloudflare.ts](../scripts/setup-cloudflare.ts), the repository's Worker settings are in [wrangler.jsonc](../wrangler.jsonc), and the migrations in [migrations/](../migrations/).
