# Runbook: Docker on Debian

> [!WARNING]
> Draft: this runbook has not yet been run end to end on a real server. It is written from the code in this repository and from the vendors' documentation. Steps that could not be confirmed from either are marked **Unconfirmed**.

This runbook puts the platform on one Debian server with any DNS provider. `install.sh` installs Docker, writes the settings, starts the app behind Caddy and gets the HTTPS certificate. The DNS record, the firewall, the domain itself, backups kept off the server and keeping Debian patched stay yours.

There are two routes to the server, chosen when you install. The direct route, steps 1 to 6 below, needs ports 80 and 443 open to the server. The tunnel route needs no open port at all, which suits a server at home behind a router: it is described in [Behind a Cloudflare Tunnel](#behind-a-cloudflare-tunnel) and replaces steps 2, 3 and 6.

Examples use `tours.example.com` for the platform's address, `203.0.113.10` and `2001:db8::10` for the server's addresses, and `you` for your login on the server. The optional second address of [Two addresses](#two-addresses) is `app.example.com`. Put your own in their place.

## Contents

- [What you need before you start](#what-you-need-before-you-start)
- [1. What to have ready](#1-what-to-have-ready)
- [2. Create the DNS record](#2-create-the-dns-record)
- [3. Open ports 80 and 443](#3-open-ports-80-and-443)
- [4. Build the app image and copy it to the server](#4-build-the-app-image-and-copy-it-to-the-server)
- [5. Run install.sh](#5-run-installsh)
- [6. The HTTPS certificate](#6-the-https-certificate)
- [7. The setup wizard and Mythicshot](#7-the-setup-wizard-and-mythicshot)
- [8. Update](#8-update)
- [9. Back up and restore](#9-back-up-and-restore)
- [10. Move to a new server](#10-move-to-a-new-server)
- [11. Uninstall](#11-uninstall)
- [Behind a Cloudflare Tunnel](#behind-a-cloudflare-tunnel)
- [Two addresses](#two-addresses)
- [Billing prices](#billing-prices)
- [Accounts and mail](#accounts-and-mail)
- [Troubleshooting by symptom](#troubleshooting-by-symptom)
- [Pages this runbook relies on](#pages-this-runbook-relies-on)

## What you need before you start

1. A server running Debian 13 or 12 that you can log in to over SSH with `sudo`, with a public IPv4 address or a router that can forward ports to it. [Step 1](#1-what-to-have-ready) has the details.
2. A domain is required: one hostname for the platform, such as `tours.example.com`, at any DNS provider, where you can add an A record. Unlike the Cloudflare route, there is no free address to start on.
3. A computer with Docker and a copy of this repository, to build the app image.
4. About 30 minutes, plus however long your DNS provider takes to publish the new record. **Unconfirmed:** the timing is an estimate, not measured on a real server.

## 1. What to have ready

1. A server running Debian 13 "trixie", the [current stable release](https://www.debian.org/releases/). Debian 12 "bookworm" also works: the script prints a notice and goes on. Any other system is refused unless you add `--force`.
2. A public IPv4 address for the server, or a router in front of it that can forward ports to it. A public IPv6 address is optional.
3. A domain name and a login at the company that runs its DNS. You need one hostname for the platform, such as `tours.example.com`.
4. Root access over SSH: a login with `sudo`, or the root account itself. If you log in as root, leave out `sudo` in the commands below.
5. A computer with Docker and a copy of this repository. The app image is not published anywhere yet, so you build it yourself in [step 4](#4-build-the-app-image-and-copy-it-to-the-server).

Nothing else may listen on ports 80 and 443 on the server. The script checks this and stops if something does.

Items 2 and 3 and the two ports are for the direct route. For the tunnel route, read [What to have ready for the tunnel](#what-to-have-ready-for-the-tunnel) instead.

**How to tell it worked:** on the server, this prints a line naming Debian GNU/Linux 13 (trixie), or 12 (bookworm).

```sh
grep PRETTY_NAME /etc/os-release
```

## 2. Create the DNS record

1. On the server, list its addresses.

```sh
ip -o addr show scope global
```

2. At your DNS provider, create an A record for the hostname that points at the server's public IPv4 address.

| Type | Name | Value | TTL |
|---|---|---|---|
| A | `tours` (the part before your domain) | `203.0.113.10` | the provider's default |
| AAAA (only if the server has a public IPv6 address) | `tours` | `2001:db8::10` | the provider's default |

3. If the server only has private addresses (such as `192.168.1.20`), it is behind a router. Point the A record at the router's public address instead, and forward the ports in [step 3](#3-open-ports-80-and-443) on the router to the server.

> [!WARNING]
> Create the AAAA record only if ports 80 and 443 are open over IPv6 too. A wrong AAAA record can stop the certificate from being issued.

**How to tell it worked:** on the server, this prints the address you entered. A new record can take a few minutes, or up to its TTL, to show up.

```sh
getent ahosts tours.example.com
```

`install.sh` runs the same check. If the record is missing or wrong, it prints the record to create and goes on; the certificate is issued as soon as the record works.

## 3. Open ports 80 and 443

Open these to the server on every firewall in front of it: your hosting provider's firewall, a router's port forwarding, or both.

| Port | Protocol | Why |
|---|---|---|
| 80 | TCP | The certificate authority checks the server here |
| 443 | TCP | HTTPS |
| 443 | UDP | HTTP/3, optional |

The script cannot see a firewall outside the server, so it cannot check this step.

> [!WARNING]
> Docker's page warns that ports a container publishes bypass the rules of a firewall running on the server itself, so a rule there does not keep ports 80 and 443 closed.

**How to tell it worked:** after [step 5](#5-run-installsh), the check in [step 6](#6-the-https-certificate) works from another network, such as a phone off Wi-Fi.

## 4. Build the app image and copy it to the server

Do this on your computer, in the folder holding this repository.

1. Find the server's architecture. On the server, this prints `amd64` or `arm64`.

```sh
dpkg --print-architecture
```

2. Build the image. When your computer has the same architecture as the server:

```sh
docker build -t demo-platform:latest .
```

When the server's architecture differs, build for it instead (here for `amd64`). **Unconfirmed:** this needs your Docker to run the other architecture's build steps under emulation; [Docker's build page](https://docs.docker.com/reference/cli/docker/buildx/build/) says it uses emulation when it is set up, and has you check with `docker buildx inspect --bootstrap`.

```sh
docker buildx build --platform linux/amd64 --load -t demo-platform:latest .
```

3. Save the image to a file.

```sh
docker save -o demo-platform.tar demo-platform:latest
```

4. Copy the image file and the install script to your home folder on the server.

```sh
scp demo-platform.tar deploy/install.sh you@203.0.113.10:
```

**How to tell it worked:** on the server, `ls` in your home folder shows `demo-platform.tar` and `install.sh`.

## 5. Run install.sh

1. Read the script before you run it as root. It explains its safety rules at the top.

```sh
less install.sh
```

2. If you like, see every command it would run without changing anything. A dry run asks the same questions.

```sh
sudo bash install.sh --dry-run
```

3. If Docker is not on the server yet, run the script once to install it. It asks its questions, installs Docker from Docker's own apt repository, and then stops with "the app image demo-platform:latest is not on this server and could not be pulled; nothing was written". That is expected: Docker stays installed and nothing of the platform is written yet. If Docker is already installed, skip this.

```sh
sudo bash install.sh
```

4. Load the image you copied.

```sh
sudo docker load -i demo-platform.tar
```

5. Run the script.

```sh
sudo bash install.sh
```

### What it asks

Each question allows three tries.

| Prompt | What to answer |
|---|---|
| `How do visitors reach this server?` then `Choice [1]:` | Press Enter, or type `1`, for the direct route of steps 1 to 6. Type `2` for the tunnel route. `--direct` or `--tunnel` answers this for you. |
| `Domain name for the platform (for example tours.example.com):` | The hostname from [step 2](#2-create-the-dns-record). Lowercase letters, digits, hyphens and dots; no IP address. |
| `Email for the certificate authority (expiry notices):` | Direct route only. An address that reaches you. Caddy gives it to the certificate authority as the contact for the certificate. |
| `Tunnel token from the Cloudflare dashboard (what you paste is not shown):` | Tunnel route only. See [Run install.sh with --tunnel](#run-installsh-with---tunnel). |
| `Data folder, new or empty [/opt/demo-platform/data]:` | Press Enter for the default. Any other folder must be new or empty and outside the system folders, such as `/srv/demo-platform`. |
| `Continue? [y/N]` | Type `y` after checking the summary it shows. `--yes` answers this for you. |

### What it does

In this order, saying each step before doing it:

1. Refuses to run unless it is root on Debian 13 or 12 (any system with `--force`).
2. Asks the questions above. On a later run it reads the answers from `/opt/demo-platform/.env` and asks nothing.
3. Checks Docker: it stops if Docker is a snap, if Compose is older than 2.20.0 or if the Docker daemon does not answer. When Docker is installed, it also checks that the app image is on the server, and tries to pull it if not.
4. Checks that nothing else listens on ports 80 and 443, and whether the domain points at this server. The tunnel route skips both checks, because it publishes no port and its DNS record is managed at Cloudflare.
5. Only if `docker compose version` failed in step 3: stops if Debian's own Docker packages are installed, otherwise installs Docker Engine and the Compose plugin from [Docker's apt repository](https://docs.docker.com/engine/install/debian/), checking the repository key's fingerprint first, and then checks the app image.
6. Creates `/opt/demo-platform` (root only) with `caddy/` and `backups/` inside, and the data folder, owned by id 1001 with mode 700. Existing folders are left as they are.
7. Writes `/opt/demo-platform/.env` (mode 600, root only) only if it does not exist yet: `DOMAIN`, `ACME_EMAIL`, `DATA_DIR`, `APP_IMAGE` and a new `SETUP_CODE` of 32 random hex characters. On the tunnel route it writes `DEPLOY_MODE=tunnel` and `TUNNEL_TOKEN` instead of `ACME_EMAIL`. With `--app-domain=<name>` it also writes `APP_DOMAIN`.
8. Writes `docker-compose.yml` and `caddy/Caddyfile`, in the form for the route and for the one or two addresses recorded in `.env`. A file that already exists and differs is first saved as `<name>.bak-<date>-<time>`.
9. Starts the stack and waits up to 120 seconds for the app to report healthy and, on the tunnel route, for the tunnel to connect to Cloudflare.

If a run fails, it puts back the files it replaced and removes the files it created. It never removes the data folder, `.env` or a backup.

### What it prints

At the end of the first run:

```text
The platform is running at https://tours.example.com

  Open:        https://tours.example.com/setup
  Setup code:  <your setup code>
```

This is the only time the setup code is printed. Later runs say it did not change.

> [!WARNING]
> Whoever enters the setup code first becomes the owner of the platform, so keep it private until you have finished [step 7](#7-the-setup-wizard-and-mythicshot).

### Running it again

`sudo bash install.sh` is safe to run again. It reads `.env`, asks nothing, keeps the setup code and the data, rewrites the stack files only if they changed, and starts anything that is not running.

To use an image with another name than `demo-platform:latest`, set `APP_IMAGE` on the first run, from a root shell (`sudo -i`):

```sh
APP_IMAGE=demo-platform:v2 bash install.sh
```

### Commands and options

| Command | What it does |
|---|---|
| `sudo bash install.sh install` | Install or repair. The default when no command is given. |
| `sudo bash install.sh update` | Back up, pull newer images and restart. See [step 8](#8-update). With [two addresses](#two-addresses) it then checks both. |
| `sudo bash install.sh backup` | Write a backup archive. See [step 9](#9-back-up-and-restore). |
| `sudo bash install.sh status` | Show the containers, the app's health check and the data folder's size. With [two addresses](#two-addresses) it also asks each address for its role, and ends with exit code 1 when one reports the wrong role. |
| `sudo bash install.sh uninstall` | Stop and remove the containers. See [step 11](#11-uninstall). |

| Option | What it does |
|---|---|
| `--tunnel` | Only with `install`: use the tunnel route. See [Behind a Cloudflare Tunnel](#behind-a-cloudflare-tunnel). |
| `--direct` | Only with `install`: use the direct route without being asked. |
| `--new-token` | Only with `install`, on a tunnel install: ask for the tunnel token again and replace it once the new one has connected. See [The tunnel token](#the-tunnel-token). |
| `--app-domain=<name>` | Only with `install`: a second address, for the app, as in `--app-domain=app.example.com`. The domain asked for stays the address of the tours. It is taken on a first install only; an existing install adds one line to `.env` by hand. See [Two addresses](#two-addresses). |
| `--img-domain=<name>` | Only with `install`, and only beside `--app-domain`: a third address, for shared images and clips, as in `--img-domain=img.example.com`. It is written to `.env` as `IMG_HOST`, on a first install only; an existing install adds that line by hand. See [A third address for images and clips](#a-third-address-for-images-and-clips). |
| `--dry-run` | Print every command and file write without doing any. |
| `--yes` or `-y` | Answer "continue?" questions with yes. It never skips the typed domain name that `--delete-data` asks for. |
| `--force` | Try on a system other than Debian 13 or 12. |
| `--delete-data` | Only with `uninstall`: also delete the data folder, after you type the domain name. |
| `--help` or `-h` | Print the usage text. |

**How to tell it worked:** this shows both containers running and the app `healthy`.

```sh
sudo bash install.sh status
```

## 6. The HTTPS certificate

Caddy, the front server in the stack, gets the certificate and renews it by itself, as described on [Caddy's automatic HTTPS page](https://caddyserver.com/docs/automatic-https). It needs three things: the domain's A (or AAAA) record points at the server, ports 80 and 443 reach it from outside, and its certificate folder survives restarts (the stack keeps it in `/opt/demo-platform/caddy-data`).

If an attempt fails, Caddy tries again on its own, waiting longer each time, up to one day between tries. It also sends one week of HSTS, so browsers keep to HTTPS for the platform's address.

**How to tell it worked:** from your computer, this prints `{"ok":true}` without a certificate error.

```sh
curl https://tours.example.com/healthz
```

When it does not work:

1. Check the record with `getent ahosts tours.example.com` on the server, as in [step 2](#2-create-the-dns-record).
2. Check the ports from another network, as in [step 3](#3-open-ports-80-and-443).
3. Read Caddy's log. Open a root shell first, because `/opt/demo-platform` is readable by root only.

```sh
sudo -i
```

```sh
cd /opt/demo-platform
```

```sh
docker compose logs caddy
```

> [!WARNING]
> Never delete `/opt/demo-platform/caddy-data`: it holds the certificate's private key, and getting many new certificates in a row runs into the certificate authority's rate limits.

## 7. The setup wizard and Mythicshot

1. Open `https://tours.example.com/setup` in a browser.
2. **Step 1 of 4:** enter the setup code the installer printed, and press Continue. "That setup code isn't right." means it does not match `SETUP_CODE` in `.env`.
3. **Step 2:** enter a workspace name (1 to 80 characters) and the owner's email, and press Continue.
4. **Step 3:** the API token is shown once. Copy it into your password manager, tick "I've saved the token", and press Continue.
5. **Step 4:** in Mythicshot, open Settings › Output › Tour publishing, paste the server address and the token, and press Test connection. The wizard changes to "Mythicshot is connected." Press Finish.

After that, every setup address answers "not found". That is on purpose: setup can be done once.

> [!WARNING]
> The API token works like a password: anyone holding it can upload to and unpublish every tour in the workspace.

**How to tell it worked:** opening `https://tours.example.com/setup` again shows `{"error":"not_found"}`.

### The setup code

The installer generates the setup code. Never invent one yourself: if you ever need a new code, generate it, for example with `openssl rand -hex 16` (in Debian's `openssl` package). The app refuses a code shorter than 16 characters and then keeps setup closed.

To see the code again, from a root shell in `/opt/demo-platform`:

```sh
grep '^SETUP_CODE=' .env
```

### If the token was lost before anyone saved it

If the wizard saved the workspace but the token never reached you (the page was closed or the connection dropped after step 2), setup is closed and nobody holds a token. These steps clear the half-finished setup so the wizard can run again. They delete nothing once the token has been used, a tour or upload exists, or there is more than one workspace.

What they remove is everything of that half-finished site: the workspace, its token and its owner's account. From the version with sign-in on, that can include the first admin's account with its sessions and sign-in codes, so the site has no admin again until one is made after the new setup. This is the only way back to the setup step, and no tour can be lost by it, because the steps do nothing once a tour or an upload exists.

Use the SQL on this page, not the SQL of an older copy of this runbook. On a database this version has updated, the older SQL fails at `DELETE FROM user`, and can leave the token deleted with setup still closed; the SQL below also clears that state.

1. Open a root shell and go to the install folder.

```sh
sudo -i
```

```sh
cd /opt/demo-platform
```

2. Create `/root/reset-setup.sql` with exactly this content.

```sh
nano /root/reset-setup.sql
```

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

3. Back up first, as in [step 9](#9-back-up-and-restore).

```sh
bash /home/you/install.sh backup
```

4. Run the file against the database inside the app container. The image has no database tool, so this uses Node's built-in SQLite module. **Unconfirmed in the container:** the same command was checked with Node against a local database file, and the SQL is checked by this repository's tests on both targets.

```sh
docker compose exec -T app node -e 'const fs = process.getBuiltinModule("node:fs"); const { DatabaseSync } = process.getBuiltinModule("node:sqlite"); const db = new DatabaseSync("/data/db.sqlite", { timeout: 5000 }); db.exec(fs.readFileSync(0, "utf8")); console.log(db.prepare("SELECT count(*) AS workspaces FROM workspace").get()); db.close();' < /root/reset-setup.sql
```

It prints `[Object: null prototype] { workspaces: 0 }` when setup was cleared. `{ workspaces: 1 }` at the end means one of the conditions above held and nothing was deleted.

5. Give the install a new setup code, because the old one may have been seen. This generates it and writes it to `.env`. If `openssl` is missing, install it first with `apt-get install openssl`.

```sh
sed -i "s/^SETUP_CODE=.*/SETUP_CODE=$(openssl rand -hex 16)/" .env
```

6. Restart the app with the new code, and read it.

```sh
docker compose up -d --force-recreate --wait app
```

```sh
grep '^SETUP_CODE=' .env
```

7. Run the wizard again from [step 7](#7-the-setup-wizard-and-mythicshot).

## 8. Update

The app image is loaded by hand, so `update` does not pull it: load the new image first.

1. On your computer, build and save the new image as in [step 4](#4-build-the-app-image-and-copy-it-to-the-server), and copy `demo-platform.tar` to the server.
2. Load it on the server.

```sh
sudo docker load -i demo-platform.tar
```

> [!warning] Tours embedded in other websites stop showing unless `EMBEDDING=on` is set first
> From the version that adds the `EMBEDDING` setting, a tour shown inside another website stops showing there unless `EMBEDDING=on` is in the settings before the update: that site's visitors see their browser's page for a blocked frame in its place, with no message or fallback of ours. Add `EMBEDDING=on` to `.env` before step 3 to keep them; on a tunnel install set up before that version, run `sudo bash install.sh install` once instead of `update`, since `update` does not rewrite the stack file and the setting would not reach the app.

3. Run the update. It pulls a newer Caddy image if the stack file names one, writes a backup, then restarts on the new images and waits for the app to report healthy. It changes no file. The app applies any new database migrations as it starts.

```sh
sudo bash install.sh update
```

To also pick up a newer stack file or Caddyfile, copy the new `install.sh` to the server and run `sudo bash install.sh` again. It saves each changed file as `.bak-<date>-<time>` before replacing it.

Keeping Debian and Docker patched is yours to do, for example with `apt-get update` and `apt-get upgrade`.

**How to tell it worked:** the run ends with `==> Updated`, and `sudo bash install.sh status` shows the app `healthy`.

### Going back to an earlier version

Going back below the version that keeps accounts after removing their content (migration 0047), on a site with billing: stop the billing sweep first (turn the `billing-sweep` job off on the Admin page's scheduled jobs card, or remove its crontab entry) and switch removal off (BILLING_REMOVAL unset or anything but `on`). An older version's sweep mails its own three warnings, which say the account is closed, to every workspace whose content this version removed, and starts deleting those accounts: the database refuses that delete for 730 days after the content's removal (`content_kept_account`, from a trigger of migration 0047), so the older sweep stops with an error at the first one. An older sweep deletes the account together with the content on the removal day, and it reads a workspace whose content this version removed as still on its trial or ended clock with its warnings cleared, so it would send the three warnings again and then delete the account (whose dormant clock would have run 24 months). The older version ignores `content_removed_at`, `keeps_account` and the table `dormant_warning`; coming forward again, the next sweep goes on from them.

Going back below the version that finds prices by their lookup keys, on a site with billing: older versions need `STRIPE_PRICE_ID` (with `STRIPE_PRICE_ID_YEARLY` and `STRIPE_PRICE_ID_PERSONAL` for the plans they sell) and check each price's amount against the one their pages state (7.00 USD a month, 70.00 USD a year, 36.00 USD a year). Before going back, set those settings to the ids of the prices that carry the lookup keys; a price of another amount is not sold by the older version.

Going back below the version with the Personal plan on a site that sells it: remove `STRIPE_PRICE_ID_PERSONAL` first, restart and wait 35 minutes, so every Personal checkout has expired. The older version reads a Personal subscriber as a monthly Essentials one: 5 GB, and the monthly price in the plan's title, while Stripe keeps charging the Personal price. Coming forward again, a Personal subscriber the older version took a notice for reads as Essentials (the larger allowance) until the next notice or read-back from Stripe stores its plan again.

Going back below 0.1.76 on a site that sells the yearly price: remove `STRIPE_PRICE_ID_YEARLY` first, restart and wait 35 minutes, so every checkout made for a plan has expired. The older version offers the open pending checkout again whatever its plan, so a person who chose monthly could be shown a yearly checkout still open. Yearly subscribers keep paying their yearly price at Stripe; the older version's Account page shows them the monthly price in the plan's title.

Going back to a version before 0.1.38 is refused once a tour is restricted: on cPanel, `cpanel.sh` refuses it (unless `--no-restricted-tours-checked-by-hand` states that someone checked by hand, and only when it cannot read the database). On this route nothing checks it for you before you start an earlier image: only the database stands in the way, whose triggers make an earlier version's publish or rename of a restricted tour fail instead of making it public. Version 0.1.38 brings who may view a tour. A version before it does not know that setting, so once any tour has been made `people` or `me`, or is being changed to or from that, never start an earlier image on the same data: it could show that tour to anyone.

> [!WARNING]
> Do not go back to an earlier version once a tour is restricted; restore the backup taken before the update instead, which loses everything done on the site since it was taken.

That backup is the one `install.sh update` wrote before the update (see [step 9](#9-back-up-and-restore)). Restoring it brings back the tours, links, accounts and settings as they were at that moment; tours uploaded, published, changed or deleted since, who may view them, sign-ins and dashboard changes since are lost. Find out first whether any tour is restricted, from a root shell in `/opt/demo-platform`:

```sh
docker compose exec -T app node -e 'const { DatabaseSync } = process.getBuiltinModule("node:sqlite"); const db = new DatabaseSync("/data/db.sqlite", { readOnly: true }); console.log(db.prepare("SELECT (SELECT count(*) FROM tour WHERE access <> ?) + (SELECT count(*) FROM access_switch) AS n").get("public").n); db.close();'
```

It prints a number: anything but `0` means restore, not go back.

The same holds for a version before 0.1.47 once a shared image or clip is restricted to people or to its owner: such a version does not know who may view an item. It answers a restricted item's link as one that does not exist, but it could show the item to anyone through another link it would give its owner. Nothing on this route checks it for you: before you go back below 0.1.47, count the shared items whose setting is not `public`:

```sh
docker compose exec -T app node -e 'const { DatabaseSync } = process.getBuiltinModule("node:sqlite"); const db = new DatabaseSync("/data/db.sqlite", { readOnly: true }); console.log(db.prepare("SELECT count(*) AS n FROM media WHERE access <> ?").get("public").n); db.close();'
```

Anything but `0` means restore, not go back. An older version also cannot fully delete an item whose list of addresses holds one, whether the item is restricted now or was before (the list is kept when an item goes back to public): its delete stops serving the item and removes its files, but answers `500 cleanup_pending` every time and leaves the item's row, which 0.1.47 or later removes at the workspace's next share or when the delete is sent again.

Never start an image older than 0.1.71 while `.env` says `FILE_STORE=r2`: such a version knows only files on disk and would find none of the site's files, and nothing on this route checks it for you. Bring the files back first, as [Keep the files on R2](#keep-the-files-on-r2) describes under the way back (the reverse copy with the app stopped, then `FILE_STORE='disk'`), check the site, and only then go back. Do not restore a database backup instead: the files deleted from R2 since it was taken would be missing.

Going back below the version that keeps the last published version for 30 days (`POST /api/v1/tours/{id}/go-back`, migration 0042): an older version never serves a kept version, but it does not remove one either. Its unpublish, delete and account removal leave a kept version's pictures in storage, and its delete of a tour that keeps one is refused by the database every time. So remove every kept version first; the pictures this frees are deleted by the older version's own clean-up at each workspace's next request. It also forgets which steps the web editor marked as hiding something: after coming forward again, publish such a tour once with `keep_previous` false. Nothing checks it for you on this route. Before you start the older image, from a root shell in `/opt/demo-platform`:

```sh
docker compose exec -T app node - <<'EOF'
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const db = new DatabaseSync("/data/db.sqlite");
db.exec("INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after) SELECT k.image_key, k.tour_id, 'rollback', 'retired', 0, 0 FROM kept_object k WHERE NOT EXISTS (SELECT 1 FROM snapshot_object s WHERE s.image_key = k.image_key) AND NOT EXISTS (SELECT 1 FROM public_object p WHERE p.image_key = k.image_key) GROUP BY k.image_key; DELETE FROM kept_object; DELETE FROM kept_version; DELETE FROM publish_forget;");
console.log(db.prepare("SELECT (SELECT count(*) FROM kept_version) + (SELECT count(*) FROM kept_object) + (SELECT count(*) FROM publish_forget) AS n").get().n);
db.close();
EOF
```

It prints a number, which must be `0`. Run it again right after the older image has started: a publish this version finished in between may have kept a version.

Going back below 0.1.51 has one more catch for tours whose first publish was started with a list and never finished: a change to the list made by the older version does not end the token's comparison of that list, so do not run an older version while such a publish is unfinished, and after coming forward again save each unpublished restricted tour's setting once in the dashboard (see [Who may view a tour](../README.md#who-may-view-a-tour) in the README).

### Make yourself the admin

The version with accounts brings sign-in with a link sent instead of a password, and the dashboard behind it. An updated site keeps working exactly as before, its tours, links and tokens unchanged, and nobody can sign in until the site has an admin. The admin is made once, by a command run in the app container, with the settings the app itself runs with; there is no web page for it, and the setup code plays no part in it.

1. From a root shell in `/opt/demo-platform`, run the command with your own email address and the username you want. The account that set up the site becomes the admin, with that address in place of the one typed in the setup wizard; should its workspace hold several accounts, the oldest of them.

```sh
docker compose exec app node dist/node/admin.js first-admin --email you@example.com --username yourname
```

It prints `The admin account "yourname" was created.`, says that your tours, their links and your tokens stay exactly as they are, and ends with `Open this link within 15 minutes to sign in:` and a link on the app address, or on the one address with `SITE_HOST` set in `.env`; without either it prints only the part after the address, for you to put your site's address in front of.

If it says `The admin was made, but no link was made. To get one, add the line RECOVERY_LINKS=on to the site's settings file, run the command again with --email alone, then remove the line.`, the admin exists and only the link is missing: get one as in step 3, where the settings file is `.env`.

2. Open the link in your browser and press "Sign in". It works once and for 15 minutes; the press lands you on the dashboard's Tours page, `/tours`. Run the first command again and it says `This site already has an admin. Nothing was changed.`

> [!WARNING]
> The link signs in whoever opens it first, like a password for 15 minutes: open it in your own browser and never paste it into a chat, a ticket or a file.

Signing in normally is by a link sent by mail from the sign-in page, and needs no shell. Making the admin is a one-time act, and the command is not a standing way in.

3. A new link is a recovery tool. If the first link was not used in time, or later whenever someone cannot get a mailed link because mail is not set up or does not arrive, turn the recovery setting on for one run: add the line `RECOVERY_LINKS=on` to `.env`, recreate the app container so that it sees the line, ask for the link, then remove the line again and recreate the container once more. Each recreate restarts the app for a moment. Without the line the command says that recovery links are off and makes nothing; with it, it prints the link here only, never mails it, records it in the audit, and ends by reminding you to remove the line.

```sh
nano .env
```

```sh
docker compose up -d --force-recreate --wait app
```

```sh
docker compose exec app node dist/node/admin.js signin-link --email you@example.com
```

Then remove the `RECOVERY_LINKS=on` line from `.env` with `nano .env` and run `docker compose up -d --force-recreate --wait app` again.

> [!WARNING]
> Removing `RECOVERY_LINKS=on` from `.env` is not enough: the gate stays open until the app container is recreated with `--force-recreate`, because the command reads the environment the app started with.

The line must be in `.env` and the container recreated: the command reads the setting from the app's own process in the container, so passing it to `docker compose exec` with `-e` does not work. Whoever can run Docker commands on the server controls the site anyway, so this setting is about not leaving a door open, not about stopping the server's owner.

The recovery setting keeps the command from being a standing way in to the site. It is not a defence against someone who already controls the server: whoever can change `.env` or the data folder can change the site directly.

The command also has `mail-check`, which says whether mail is set up without showing any setting, `change-email`, which changes an account's address while mail is off, and `audit`, which shows the last sign-ins and admin changes; `--help` lists them, and [Accounts and mail](#accounts-and-mail) uses each. Its usage text names it the way `DEMO_PLATFORM_ADMIN_NAME` says when a wrapper sets that, as `cpanel.sh admin` does; nothing else reads it. `cpanel.sh admin` also sets `DEMO_PLATFORM_ADMIN_FROM` to the folder it was run in, so a file named by a relative path (`terms publish terms.txt`) is found there; the command reads it only for that, and only when it is an absolute path. It runs beside the app without a restart and changes only the database: making the admin is one step that is written whole or not at all, and the link and its record in the audit follow it. It applies no database update itself.

> [!WARNING]
> Never open the database with the server's `sqlite3` tool: an older one cannot read the platform's tables, so use the app's own commands, which run on the app's Node.js.

### Publish the site's terms

To ask everyone to agree to the site's terms before they use the dashboard (see [The site's terms](../README.md#the-sites-terms) in the README), write them in a plain-text file in the format of [docs/terms-example.txt](terms-example.txt) and hand it to the server command on standard input, from the stack's folder: `docker compose exec -T app node dist/node/admin.js terms publish - < terms.txt`. It prints `Published version 1 of the terms, …` and everyone, you included, is asked at their next sign-in or dashboard request; a file that breaks a rule is refused with one line naming the line, and nothing changes. `terms list` and `terms show <id>` read what was published. Connected computers keep working, and a site with no terms asks nothing.

### If the setup did not finish

The command says `This site's setup did not finish. Follow "If the setup did not finish" in the hosting guide, then run this again.` when the setup record names a workspace that has no account in it, for example after a manual change to the data or after an older version of the platform, so the site has nobody to make admin. Restoring a backup from before that change is the first choice, as in [step 9](#9-back-up-and-restore). While no tour or upload exists and the token was never used, the steps in [If the token was lost before anyone saved it](#if-the-token-was-lost-before-anyone-saved-it) clear that half-finished setup instead, and the wizard can run again.

## 9. Back up and restore

### Back up

```sh
sudo bash install.sh backup
```

It makes a consistent copy of the database inside the running app container, then writes `/opt/demo-platform/backups/demo-platform-<date>-<time>.tar.gz` (mode 600) holding `db.sqlite`, `drafts/` and `public/`. It never removes an older backup, so delete old ones yourself when the disk fills.

The archive does not hold `.env` or the certificate. Neither is needed to restore: `install.sh` writes a new `.env` on a new server, and Caddy gets a new certificate. Because `.env` is left out, no backup archive holds the setup code or, on the tunnel route, the tunnel token.

> [!WARNING]
> A backup on the same server is lost with the server: copy every archive somewhere else.

> [!WARNING]
> A backup holds the owner's email, the token hashes and every draft image: keep it as private as a password.

### Copy a backup off the server

1. On the server, copy the archive to your home folder and make it yours (use the real file name).

```sh
sudo install -m 600 -o you /opt/demo-platform/backups/demo-platform-20261117-093000.tar.gz /home/you/
```

2. On your computer, fetch it.

```sh
scp you@203.0.113.10:demo-platform-20261117-093000.tar.gz .
```

3. On the server, remove the copy in your home folder.

```sh
rm /home/you/demo-platform-20261117-093000.tar.gz
```

### Restore

**Unconfirmed:** this procedure follows from how `install.sh` writes the archive and how the stack mounts the data folder, and has not yet been run on a server. The commands assume the default data folder `/opt/demo-platform/data`; use `DATA_DIR` from `.env` if yours differs.

1. Open a root shell and go to the install folder.

```sh
sudo -i
```

```sh
cd /opt/demo-platform
```

2. Stop the stack.

```sh
docker compose stop
```

3. Move the current data folder aside. Nothing is deleted: it stays as `data-before-restore`.

```sh
mv /opt/demo-platform/data /opt/demo-platform/data-before-restore
```

4. Create an empty data folder owned by id 1001.

```sh
install -d -m 0700 -o 1001 -g 1001 /opt/demo-platform/data
```

5. Unpack the archive into it (use the real file name).

```sh
tar -xzf /opt/demo-platform/backups/demo-platform-20261117-093000.tar.gz -C /opt/demo-platform/data
```

6. Make sure every file belongs to id 1001.

```sh
chown -R 1001:1001 /opt/demo-platform/data
```

7. Start the stack again on the restored folder.

```sh
docker compose up -d --force-recreate --wait
```

**How to tell it worked:** `sudo bash install.sh status` shows the app `healthy`, and Mythicshot's Test connection works with the token from before. Once you are sure, delete `data-before-restore` yourself.

### Keep the files on R2

From version 0.1.71 the files can be kept in two Cloudflare R2 buckets instead of `drafts/` and `public/` in the data folder; [Files on R2](../README.md#files-on-r2) in the README says what the six settings mean and why the copy is made with the app stopped. The admin commands run in a one-off container of the app's service, with the same data folder and the same environment as the app, while the app itself is stopped. **Unconfirmed:** the `docker compose stop`, `docker compose run` and `docker compose start` commands below have not been run on a server; they follow from how the stack is defined. From a root shell in the stack's folder:

1. Update to 0.1.71 or later. Nothing changes yet.
2. Add the five R2 settings to `.env` as root, each on a line of its own and in single quotes (Compose reads the file): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_PRIVATE_BUCKET` and `R2_PUBLIC_BUCKET`. The direct route hands the app the whole `.env`; the tunnel route's stack file passes each of the six on by name. While the files are on disk a mistyped value does not stop the app, which says it in its log; check them at once, in step 3.
3. Check the key and the buckets, and mark each bucket with its role: `docker compose run --rm --no-deps app node dist/node/admin.js r2-check`. The last line must be `R2 check passed: both buckets are marked with their roles and can be written, read and deleted with this key.`
4. Stop the app with `docker compose stop app`, then copy: `docker compose run --rm --no-deps app node dist/node/admin.js files-copy --from disk --to r2 --app-is-stopped`. It prints counts only and ends with `Done: every file of the source is at the destination, checked by size and SHA-256.`; it removes nothing, so run it again until it does.
5. Look at the public files' lines: `extra at the destination` must be `0` and the prefix line must name `p/` and nothing else. A run that leaves extra files in the public bucket ends with `Not done:` and says how to see and remove them.
6. Add `FILE_STORE='r2'` to `.env` and start the app again on it with `docker compose up -d --force-recreate --wait`, then check a public tour, a restricted tour, a shared image, an upload, a delete and the data download.

The way back: `docker compose stop app`, then `docker compose run --rm --no-deps app node dist/node/admin.js files-copy --from r2 --to disk --app-is-stopped` while `.env` still says `FILE_STORE='r2'`, then `FILE_STORE='disk'` (or no such line) and `docker compose up -d --force-recreate --wait`. `sudo bash install.sh status` says `files: on R2 (FILE_STORE=r2 in .env), not in the data folder; a backup does not hold them` while they are, and `files: may be on R2 (.env's FILE_STORE is not plainly disk or r2); a backup holds the data folder's drafts and public folders all the same` for a value it cannot read plainly.

A later version will let Mythicshot send its files straight to the private bucket with short-lived addresses the site signs with this same key: no setting to add here. The Cloudflare version's four optional signing settings, `R2_ACCOUNT_ID`, `R2_PRIVATE_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, are in [the Cloudflare runbook](runbook-cloudflare.md#signing-settings-for-uploads-straight-to-storage); unused until that version.

With `FILE_STORE='r2'`, the daily `storage-sweep` also cleans up upload addresses that were handed out and never used: at most 1,000 a run, each file removed in two passes an hour apart, counts only, and `--dry-run` counts what is due and changes nothing ([Upload addresses: the record and the clean-up](../README.md#upload-addresses-the-record-and-the-clean-up) in the README). With the files on disk it makes no call. It is noted as the timer job `direct-sweep`, recorded but not yet watched by the monitor. No version hands out an address yet, so it finds nothing. Going back to 0.1.91 keeps the table `direct_put`, which that version ignores: an account deleted there leaves its rows behind. A write that lands after the second pass leaves a file no row names; an operator's listing that compares the bucket with every table that names a file is a known follow-up, not built.

`install.sh` takes `FILE_STORE` and the five R2 settings out of its own environment before it runs Compose, because Compose prefers the shell's variables over `.env`. A `docker compose` command you type yourself does not: if your shell has any of the six exported, unset them first, or the app would start on those values instead of the ones in `.env`.

**Before giving the public bucket its own address:**

- `R2_PUBLIC_BUCKET` in the settings file, not a bucket's name, decides which bucket holds the public pictures: in the Cloudflare dashboard, confirm that exactly that bucket gets public access, and that the private bucket has no public address of any kind.
- Once the public address exists, `<that address>/r2-check/role.txt` must read `demo-platform bucket role: public`.
- The last copy toward R2 showed `extra at the destination: 0` for the public files, and only `p/` in their prefix line.
- `FILE_STORE` and the R2 settings belong in `.env` only: never in the hosting panel's own environment screen or in an exported shell variable, since the update script and the admin commands read that file only.
- Never use `--remove-extra` toward R2 after the site has served from R2, unless the way-back copy to disk completed first.
- Keep your own copy of both buckets: R2 has no bin.

> [!WARNING]
> With `FILE_STORE=r2`, `sudo bash install.sh backup` and the backup `update` takes hold the database only, and say so. R2 has no bin to recover a deleted file from: keep a copy of the two buckets yourself.

> [!WARNING]
> Restoring an older database after files were deleted from R2 leaves tours pointing at pictures that are gone. The way back from R2 is the reverse copy and `FILE_STORE=disk`, not a database restore.

## 10. Move to a new server

1. On the old server, make a backup and copy it off, as in [step 9](#9-back-up-and-restore).
2. Prepare the new server with [step 1](#1-what-to-have-ready), open its ports as in [step 3](#3-open-ports-80-and-443), and copy the image and the script to it as in [step 4](#4-build-the-app-image-and-copy-it-to-the-server).
3. Run `sudo bash install.sh` on the new server with the same domain name, as in [step 5](#5-run-installsh). It warns that the domain points at another server and goes on. Its setup code is never used, because the restored database already has a workspace.
4. Copy the backup archive to the new server's `/opt/demo-platform/backups/` and restore it, as in [step 9](#9-back-up-and-restore).
5. Change the A (and AAAA) record to the new server's address.
6. **Unconfirmed:** Caddy may be waiting between retries after its failed attempts while the record still pointed at the old server. Restarting it makes it try again now, from a root shell in `/opt/demo-platform`:

```sh
docker compose restart caddy
```

7. When `curl https://tours.example.com/healthz` answers from the new server and Mythicshot connects, uninstall the old server as in [step 11](#11-uninstall).

Lowering the record's TTL a day before the move makes the change reach everyone sooner.

## 11. Uninstall

```sh
sudo bash install.sh uninstall
```

It asks "Stop and remove the containers? [y/N]" (`--yes` answers for you) and runs `docker compose down --remove-orphans`, which removes the containers and the stack's network. It then prints where the data, the settings and the backups are.

What stays on the server:

| What | Where |
|---|---|
| The data folder: database, drafts and published images | `/opt/demo-platform/data`, or the folder you chose |
| The settings, with the setup code and, on the tunnel route, the tunnel token | `/opt/demo-platform/.env` |
| The backups | `/opt/demo-platform/backups` |
| The stack file, the Caddyfile and any `.bak-*` copies | `/opt/demo-platform` |
| The certificate and its key, and Caddy's settings | `/opt/demo-platform/caddy-data` and `/opt/demo-platform/caddy-config` |
| The app and Caddy images, and the cloudflared image on the tunnel route | Docker's image store |
| Docker itself, its apt source and key | as installed by Docker's packages |

Run `sudo bash install.sh` again to start the platform on the same data.

To also delete the data folder, add `--delete-data`. The script then asks you to type the domain name, and `--yes` does not skip that. It refuses if the folder holds anything the platform did not make.

```sh
sudo bash install.sh uninstall --delete-data
```

> [!WARNING]
> `--delete-data` permanently removes every tour, image and token on the server; make and copy off a backup first.

To start again from scratch after deleting the data, move the old settings aside first, or the script keeps asking for the deleted folder:

```sh
sudo mv /opt/demo-platform/.env /opt/demo-platform/.env.old
```

To remove Docker too, follow the uninstall section of [Docker's Debian page](https://docs.docker.com/engine/install/debian/).

## Behind a Cloudflare Tunnel

Use this route when the server cannot take connections from the internet: a server at home, behind a router you cannot or do not want to forward ports on. A small program in the stack, cloudflared, connects out from the server to Cloudflare, and visitors reach the platform through that connection. It replaces [step 2](#2-create-the-dns-record), [step 3](#3-open-ports-80-and-443) and [step 6](#6-the-https-certificate); every other step stays as written.

**Unconfirmed:** this route has not yet been run against a real tunnel. The stack, with a made-up token and no way out to the internet, is checked by this repository's tests; the parts that need Cloudflare are listed under [What is not yet confirmed](#what-is-not-yet-confirmed).

| | Direct route | Tunnel route |
|---|---|---|
| Ports open to the server | 80 and 443 | none |
| Ports the stack publishes on the server | 80 and 443 | none |
| HTTPS certificate | Caddy gets it on the server | Cloudflare's, at its edge; none on the server |
| DNS record | an A record you create, at any DNS provider | managed at Cloudflare, which must run the domain's DNS |
| Containers | app, caddy | app, caddy, cloudflared |
| Secrets in `.env` | the setup code | the setup code and the tunnel token |

Shared images and clips: from 0.1.47 their pages and files are sent with `Cache-Control: no-cache`, so a cache in front of the site (a tunnel's or a CDN's edge, a proxy) asks the site before it serves one again, and restricting, deleting or disabling an item takes effect at the next request on the site. A copy such a cache stored under 0.1.46 or earlier can still be served for up to an hour after the update (a page for up to a minute); purge the cache after the update if an item must stop being seen at once. A browser that already loaded a file keeps it.

> [!WARNING]
> A CDN or proxy rule in front of the site that overrides its cache headers, such as a "cache everything" rule with a lifetime of its own, would go on serving an image or clip after it is restricted. No such rule may cover `/i/` and `/r/`.

### What to have ready for the tunnel

1. Items 1, 4 and 5 of [step 1](#1-what-to-have-ready): the Debian server, root access, and a computer to build the image on.
2. A Cloudflare account with your domain added to it, so that Cloudflare runs the domain's DNS. [Cloudflare's tunnel page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) names this as the prerequisite for a published application.
3. Outbound connections from the server to Cloudflare on port 7844, TCP and UDP, as [Cloudflare's firewall page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/) lists. A home router normally allows this already. No inbound port is needed.

**How to tell it worked:** the domain shows as active in Cloudflare's dashboard, and on the server `grep PRETTY_NAME /etc/os-release` names Debian 13 or 12.

### Create the tunnel and copy its token

These are the steps of [Cloudflare's tunnel page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) as read on 2026-11-17; the dashboard's wording may have changed since.

1. In Cloudflare's dashboard, go to Networking › Tunnels and select Create a tunnel.
2. Enter a name for the tunnel, such as `tours`, and select Create Tunnel.
3. The dashboard shows an installation command for the operating system you pick. Do not run it: `install.sh` runs cloudflared for you. The command ends in one long word that starts with `eyJ`. That word is the tunnel token.
4. Copy the token into your password manager. To see it again later, [Cloudflare's token page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/) says to open the tunnel, and on its Overview tab select Add a replica, which shows the installation command again.

> [!WARNING]
> The tunnel token works like a password: Cloudflare's page says anyone who has it can run the tunnel, and so receive the visitors meant for your platform. Never paste it into a chat, a ticket or a command line.

**How to tell it worked:** the tunnel is listed under Networking › Tunnels. It shows as not connected until [the installer has run](#run-installsh-with---tunnel).

### Add the published application

1. Go to Networking › Tunnels and select your tunnel.
2. On the Routes tab, select Add route, then choose Published application.
3. Enter the subdomain, such as `tours`, and pick your domain from the Domain list, so that the hostname reads `tours.example.com`.
4. In Service URL, enter exactly this:

```text
http://caddy:80
```

5. Select Add route.

The service URL is an address inside the stack, not on your network: `caddy` is the name of the stack's front server on the stack's own private network, where cloudflared runs too. It is plain HTTP on purpose; see [How the tunnel route is wired](#how-the-tunnel-route-is-wired). The installer prints the same hostname and service URL at the end of every run.

Leave the route's other settings as they are. In particular leave HTTP Host Header empty: the platform's setup wizard needs the hostname the visitor typed.

**Unconfirmed:** Cloudflare's pages do not say in words that adding the published application also creates the hostname's DNS record. If `tours.example.com` does not resolve afterwards, create the record by hand as [Cloudflare's DNS page for tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/) describes.

**How to tell it worked:** the route is listed on the tunnel's Routes tab with the hostname and the service URL above.

### Run install.sh with --tunnel

1. Build the image and copy it and the script to the server, as in [step 4](#4-build-the-app-image-and-copy-it-to-the-server).
2. Follow [step 5](#5-run-installsh), adding `--tunnel` to each run of the script.

```sh
sudo bash install.sh install --tunnel
```

3. At `Domain name for the platform`, enter the hostname of the published application, such as `tours.example.com`. It must be the same name: the stack answers for that hostname only.
4. At `Tunnel token from the Cloudflare dashboard (what you paste is not shown):`, paste the token and press Enter. Nothing appears while you paste. Pasting the whole installation command works too: the script keeps its last word. If what you paste has a line break in it, the script takes none of it, says so and asks again; paste the token as one line.
5. Answer the data folder question and `Continue?` as on the direct route.

The script checks only the token's shape: one word of 100 to 2,048 letters, digits and `+ / - _ =` that starts with `eyJ`. Whether Cloudflare accepts it shows when the stack starts. The script never prints the token, never puts it on a command line and writes it to `/opt/demo-platform/.env` only.

If Docker was not installed yet, the first run installs it and stops, as [step 5](#5-run-installsh) describes. Nothing is written by that run, so the next run asks its questions, the token included, again.

### If the tunnel does not connect

A token of the right shape can still be wrong: cut off, from a deleted tunnel, or refreshed since you copied it. The run then fails after showing cloudflared's log lines and what they mean. Run the script again, without any option:

```sh
sudo bash install.sh
```

Until the tunnel has connected once, every run asks for the token again and nothing else: paste the right one, or press Enter to keep the one already stored when the token was not the cause. A token in the `TUNNEL_TOKEN` environment variable is taken instead of asking. The run starts by saying so: `The last install here did not finish: its tunnel never connected to Cloudflare, so the site cannot be reached yet`.

While the tunnel has never connected there is no working token to protect, so the token you give is saved to `.env` before the stack starts and cloudflared always runs on the token `.env` holds. If it does not connect, the message ends with the command to run next. If you give no usable answer, `.env` is left as it was.

The script marks this state with the file `/opt/demo-platform/.tunnel-pending`. Only an install run whose tunnel connects removes it. `sudo bash install.sh update` leaves the file where it is, whether or not the update itself works: it says at the start that the install was never finished, and its last line, `this install is still not finished`, repeats that `sudo bash install.sh install` is the command that finishes it.

By the time cloudflared fails, the app has usually started and written its database, so the failed run keeps `/opt/demo-platform/.env` and the data folder. The setup code in it has not been shown to anyone: it is printed once, at the end of the first run whose tunnel connects.

To skip the token prompt, for example when a script feeds the other answers, put the token in the `TUNNEL_TOKEN` environment variable of the root shell that runs the installer. Read it at a hidden prompt so that it reaches neither the screen nor the shell's history, and remove it afterwards.

```sh
sudo -i
```

```sh
read -rs TUNNEL_TOKEN
```

```sh
export TUNNEL_TOKEN
```

```sh
bash /home/you/install.sh install --tunnel
```

```sh
unset TUNNEL_TOKEN
```

> [!WARNING]
> Do not type the token after `TUNNEL_TOKEN=` on a command line: the line stays in the shell's history and shows in the server's process list while it runs.

### What the tunnel route prints

At the end of the first run whose tunnel connects:

```text
The platform is running and its tunnel is connected to Cloudflare.

In Cloudflare's dashboard, the tunnel needs one published application (skip this if it is there already):
  Hostname:     tours.example.com
  Service URL:  http://caddy:80
No port is published on this server; it is reached only through the tunnel, at https://tours.example.com

  Open:        https://tours.example.com/setup
  Setup code:  <your setup code>
```

The setup code is printed this once, as on the direct route. The token is never printed. Go on with [step 7](#7-the-setup-wizard-and-mythicshot).

**How to tell it worked:** on the server, this shows three containers and both the app and the tunnel `healthy`. For the tunnel, healthy means cloudflared holds a connection to Cloudflare.

```sh
sudo bash install.sh status
```

From your computer, this prints `{"ok":true}`.

```sh
curl https://tours.example.com/healthz
```

On the server, this prints nothing, because nothing listens on ports 80 and 443.

```sh
sudo ss -Hltn 'sport = :80 or sport = :443'
```

### How the tunnel route is wired

A request travels: visitor, over HTTPS, to Cloudflare; down the tunnel to cloudflared; over plain HTTP to Caddy at `caddy:80`; to the app at `app:3000`. The last two hops never leave the stack's private network on the server, and no container publishes a port.

cloudflared talks to Caddy and not straight to the app, for three reasons.

1. The hostname check stays in the stack. Caddy answers only for the hostname in `DOMAIN` (with [two addresses](#two-addresses), also for the one in `APP_DOMAIN`), as it does on the direct route. A request for any other hostname the tunnel is given does not reach the app.
2. The same headers are set on both routes. Caddy adds the one-week HSTS header, so browsers keep to HTTPS for the platform's address. It also sends a visitor who arrived at Cloudflare over plain HTTP on to HTTPS, using the `X-Forwarded-Proto` header that, by [Cloudflare's headers page](https://developers.cloudflare.com/fundamentals/reference/http-headers/), Cloudflare sets itself and overwrites if a visitor sent one.
3. The app is the same on both routes. It has exactly one neighbour, Caddy, and needs no setting that says which route is in use.

The hop from cloudflared to Caddy is plain HTTP because it stays inside one machine: a certificate there would protect nothing, and with no open port Caddy could not get one from a certificate authority anyway. Caddy's automatic HTTPS is switched off on this route.

What the app sees:

- The `Host` header is the hostname the visitor typed. cloudflared replaces it only when a route's HTTP Host Header setting is filled in, which [Cloudflare's origin settings page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/origin-parameters/) lists as empty by default, and Caddy passes it on unchanged. The setup wizard's same-origin check compares it with the page's own address, so it keeps working. With [two addresses](#two-addresses), the `Host` header is also the one thing that decides which of the two a request is for.
- No forwarded address, scheme or host name is trusted, because the app still reads none: not `X-Forwarded-For`, not `X-Forwarded-Proto`, not `X-Forwarded-Host`, `Forwarded` or `X-Original-Host`, not Cloudflare's own visitor-address header. It sets no cookies and builds no links from such headers; the one address it builds with two addresses, the redirect from the app address to the tours address, takes its host name from the settings. A visitor who forges one of them gains nothing. Caddy, as on the direct route, does not trust the forwarded headers it receives and writes its own for the app.

The tunnel token reaches cloudflared as the `TUNNEL_TOKEN` environment variable, which [Cloudflare's run parameters page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/run-parameters/) gives as the variable for the token. Docker Compose fills it in from `.env` when it starts the container. The token is not in `docker-compose.yml`, not on cloudflared's command line, which is `tunnel --no-autoupdate --metrics 127.0.0.1:20241 run`, and not in the environment of the app or of Caddy. `--no-autoupdate` is the same page's parameter that stops cloudflared from updating itself: the image is pinned by its digest, and [step 8](#8-update) is how it changes.

### The tunnel token

| Where | Holds the token? |
|---|---|
| `/opt/demo-platform/.env` (mode 600, root only) | Yes. It is the only file that does. |
| The cloudflared container's environment, which `docker inspect` shows to root | Yes |
| `docker-compose.yml`, the Caddyfile and their `.bak-*` copies | No |
| Backup archives in `/opt/demo-platform/backups` | No: `.env` is not in them |
| The script's output, a dry run's output and `sudo bash install.sh status` | No |
| cloudflared's log lines, as the script shows them when a start fails | No: the script masks the token in them before printing |

> [!WARNING]
> Anyone who can read `/opt/demo-platform/.env`, or run `docker` on the server, can read the token. Keep both to root, and never copy `.env` into a backup, a ticket or a repository.

Because no backup holds the token, keep it in your password manager, or read it from the dashboard again as in [Create the tunnel and copy its token](#create-the-tunnel-and-copy-its-token).

To replace the token on a working install, for example after refreshing it in the dashboard, run the installer with `--new-token`. [Cloudflare's token page](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/) says that after a refresh cloudflared can no longer make new connections with the old token.

```sh
sudo bash install.sh install --new-token
```

It asks for the token at the same hidden prompt, with the same shape check (Enter keeps the stored one), or takes it from the `TUNNEL_TOKEN` environment variable. It then restarts cloudflared with the new token while `.env` still holds the old one, and waits up to 120 seconds for the tunnel to connect.

> [!WARNING]
> Trying a new token restarts the tunnel, so the site cannot be reached for a moment, and for up to about two minutes if the new token is wrong.

Only once the tunnel has connected does the script rewrite the `TUNNEL_TOKEN` line of `.env`, and it does so at once, before any later step of the run. It keeps no copy of the old file, and the setup code and every other setting stay as they are. The new file is written next to `.env` with the same mode, 600, and takes its place in one step.

If the tunnel does not connect with the new token, or the run is stopped before the token is saved (Ctrl-C, a closed terminal, a failed step), the new token is not saved. `.env` still holds the previous token, and the script prints `the new token was not saved` with the command to try again. The site is started again on the previous token; it was out of reach while the new one was tried. If the platform was not running before the run, for example after `uninstall`, it is stopped again instead. No answer, or three answers that are not tokens, changes nothing and restarts nothing.

A token that was refreshed in the dashboard no longer makes new connections, so if the old token was refreshed, the site stays out of reach after a failed try until a run with the current token succeeds.

A run that is killed outright can leave a file named `.env.new.` and six more characters next to `.env`. The next run removes it without reading it.

`--new-token` needs a tunnel install to work on. On a server with no install it stops before asking anything, with `nothing is installed on this machine` and the command that installs in tunnel mode, `sudo bash install.sh install --tunnel`. On a direct install it stops the same way and says the install is not in tunnel mode.

Without `--new-token`, a run on an install whose tunnel has connected never changes the token, whatever the environment holds.

When you [move to a new server](#10-move-to-a-new-server) on the tunnel route, there is no DNS record to change: install on the new server with the same token and hostname, and restore the backup. Uninstall the old server before you start the new one. While both run, they are two copies of one tunnel, and [Cloudflare's page on tunnel replicas](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/) says a request goes to the geographically closest one, so visitors would land on either server.

After [uninstalling](#11-uninstall), the tunnel and its route stay in your Cloudflare account, and the token in `.env` still runs the tunnel. Delete the tunnel in the dashboard when you no longer need it.

### Switch between the direct and the tunnel route

The route is recorded in `/opt/demo-platform/.env`: the line `DEPLOY_MODE=tunnel` means the tunnel route, and no such line means the direct route. Every later run, and `update`, `backup`, `status` and `uninstall`, read it from there, so `--tunnel` is needed only on the first install.

The script never switches an existing install by itself. `--tunnel` on a direct install, or `--direct` on a tunnel install, stops with the steps below and changes nothing. The switch changes what is open to the internet, so it is done by hand. The data, the setup code, the API token and the backups are all kept.

From direct to tunnel:

1. Create the tunnel and its published application, as in the sections above.
2. Stop the stack. The data folder, `.env` and the backups stay.

```sh
sudo bash install.sh uninstall
```

3. Open a root shell and edit `.env`.

```sh
sudo -i
```

```sh
nano /opt/demo-platform/.env
```

4. Add these two lines, with your token in place of the placeholder, and save. The `ACME_EMAIL` line may stay; the tunnel route ignores it.

```text
DEPLOY_MODE=tunnel
TUNNEL_TOKEN=<your tunnel token>
```

5. Start the platform. The script saves the old stack file and Caddyfile as `.bak-<date>-<time>` and writes the tunnel ones.

```sh
bash /home/you/install.sh install
```

6. Close ports 80 and 443 on the firewall or router, and remove the old A record if Cloudflare did not replace it. The certificate in `/opt/demo-platform/caddy-data` is no longer used.

From tunnel to direct:

1. Do [step 2](#2-create-the-dns-record) and [step 3](#3-open-ports-80-and-443) for the server.
2. Stop the stack with `sudo bash install.sh uninstall`.
3. In a root shell, edit `/opt/demo-platform/.env`: remove the `DEPLOY_MODE` and `TUNNEL_TOKEN` lines, and add a line `ACME_EMAIL=admin@example.com` with your own address if there is none.
4. Run `bash /home/you/install.sh install`. It checks the ports and the DNS record again, as on a first direct install.
5. Delete the tunnel in Cloudflare's dashboard, so the token you removed opens nothing.

If you edit `.env` while the stack is still running, the script stops with "the running stack was written for" the other route and changes nothing. Put `.env` back as it was, run the uninstall, and make the edit again.

**How to tell it worked:** `sudo bash install.sh status` shows the containers of the new route, three with cloudflared or two without, and `curl https://tours.example.com/healthz` prints `{"ok":true}`.

### What is not yet confirmed

Each of these needs a real tunnel, which the tests in this repository do not have.

1. **Unconfirmed:** that cloudflared connects with a real token and turns `healthy`. Its health check is cloudflared's own `ready` command, which was seen to fail while nothing is connected; that it succeeds once connected is from cloudflared's source code.
2. **Unconfirmed:** that a request arrives at Caddy with the visitor's `Host` header. This follows from Cloudflare's origin settings page and from cloudflared's source code. The tests send such a request to `caddy:80` themselves and the wizard's check passes.
3. **Unconfirmed:** that the `X-Forwarded-Proto` header Cloudflare sets reaches Caddy through the tunnel, so that a visitor on plain HTTP is sent on to HTTPS. If it does not, such a visitor is served over plain HTTP between the browser and Cloudflare.
4. **Unconfirmed:** the words Cloudflare adds when it refuses a well-formed token. The script recognises cloudflared's own line, `Register tunnel error from server side`, and shows whatever follows it.
5. **Unconfirmed:** the dashboard steps, which are taken from Cloudflare's pages and not from a session in the dashboard.

## Two addresses

The platform can answer on two names instead of one: the address of the tours, `tours.example.com`, and a second address for the app, `app.example.com`. This is optional, and every step above sets up one address. What each address answers is in [One address or two](../README.md#one-address-or-two) in the README: tours and their pictures on the tours address only, the token API on both, and an empty answer with status 421 for any other name.

**Unconfirmed:** nothing in this section has been run on a real server or against a real tunnel. The script's part is checked by this repository's tests with a stand-in for Docker, and the app's part by tests that send requests under both names.

On this route the second address is one setting: the line `APP_DOMAIN` in `/opt/demo-platform/.env`. `DOMAIN` stays what it is and is from then on the address of the tours. From the two, the stack gives the app its own settings, `TOURS_HOST` and `APP_HOST`, and the Caddyfile the script writes answers for both names. A `TOURS_HOST` or `APP_HOST` line written into `.env` by hand has no effect, and the script warns about it: "has a TOURS_HOST or APP_HOST line, which has no effect on an install made by this script".

> [!WARNING]
> Never change the `DOMAIN` line to make room for a second address: it is the name every published tour link and Mythicshot use, and the app address is always the new name.

The way the stack file derives the two settings was checked on Docker Compose 5.5.1, not on the oldest version the script accepts, so the script checks it itself on whatever Compose is installed. It validates the new stack file before it replaces anything, then has Compose fill the file in and looks at what the app would get as `TOURS_HOST` and `APP_HOST`: both empty with one address, the two names with two. A Compose that cannot read the file, or fills the two settings in differently, stops the run with nothing changed and says "This version of Docker Compose does not read the two-address settings in the stack file the way this script expects"; update Docker Compose and run `install` again.

### What to have ready for two addresses

1. A version of the platform that knows two addresses: the app image and `install.sh` from the same, current copy of this repository. An older app ignores the two settings, and the script's check then fails.
2. A second hostname that nothing else uses, such as `app.example.com`.
3. On the direct route, a DNS record for it that points at the same server, created as in [step 2](#2-create-the-dns-record). The open ports stay the same two, and Caddy gets a certificate for each name by itself, as in [step 6](#6-the-https-certificate).

| Type | Name | Value | TTL |
|---|---|---|---|
| A | `app` (the part before your domain) | `203.0.113.10` | the provider's default |
| AAAA (only if the server has a public IPv6 address) | `app` | `2001:db8::10` | the provider's default |

4. On the tunnel route, no DNS record of your own: add a second published application to the same tunnel instead, as in [Add the published application](#add-the-published-application), with the subdomain `app` and the same service URL, `http://caddy:80`. The tunnel then has a published application for each of the two names.

> [!WARNING]
> On the tunnel route, leave HTTP Host Header empty on both published applications: a name filled in there reaches the platform in place of the one the visitor typed, and that address is then refused or answered in the wrong role.

**How to tell it worked:** on the direct route, `getent ahosts app.example.com` on the server prints the server's address. On the tunnel route, the tunnel's Routes tab lists both hostnames with the same service URL.

### On a first install

Follow [step 5](#5-run-installsh) and add the option to every run of the script.

```sh
sudo bash install.sh install --app-domain=app.example.com
```

On the tunnel route, add it beside `--tunnel`.

```sh
sudo bash install.sh install --tunnel --app-domain=app.example.com
```

1. Answer `Domain name for the platform` with the tours address, `tours.example.com`, as before. The option names the other one.
2. The option must be a hostname in lowercase that differs from the tours address. Otherwise the script stops before it writes anything, for example with "the app address must be a different name than the tours address". With any command but `install` it stops with `--app-domain goes only with install`.
3. Check the summary before `Continue?`: it shows both names.

The script then writes `APP_DOMAIN` into the new `.env`, checks the DNS record of both names on the direct route, writes the Caddyfile for two addresses, starts the stack and checks both addresses, as described under [The check of both addresses](#the-check-of-both-addresses). After the usual closing lines it prints one more.

```text
Tours are at https://tours.example.com; the app address is https://app.example.com. Mythicshot keeps using https://tours.example.com.
```

On the tunnel route the closing lines name both hostnames, under "the tunnel needs two published applications, one for each address".

Open the setup wizard on the tours address, `https://tours.example.com/setup`, and give Mythicshot that address, as in [step 7](#7-the-setup-wizard-and-mythicshot). The wizard is not on the app address.

### On an install that has one address today

The script never rewrites an existing `.env`. Given `--app-domain=app.example.com` on an existing install, it stops with nothing changed and names the line to add: "this install's .env does not hold APP_DOMAIN=app.example.com, and install.sh does not change that file. To add the second address, add that line to /opt/demo-platform/.env as root, then run: sudo bash install.sh install". So the line is added by hand, in this order. Steps 1 to 3 change nothing about how the site answers.

1. Update to the current version first, still with one address: load the new image and run `sudo bash install.sh update` with the new `install.sh`, as in [step 8](#8-update), and see that `sudo bash install.sh status` shows the app `healthy`.
2. Create the DNS record or the second published application, as in [What to have ready for two addresses](#what-to-have-ready-for-two-addresses).
3. Make a backup, as in [step 9](#9-back-up-and-restore).

```sh
sudo bash install.sh backup
```

4. Open a root shell and edit `.env`.

```sh
sudo -i
```

```sh
nano /opt/demo-platform/.env
```

5. Add this one line, with your own name in lowercase, and save. Change nothing else.

```text
APP_DOMAIN=app.example.com
```

> [!WARNING]
> Step 6 restarts the app and Caddy, so the site does not answer for a moment; do it when that is acceptable, and check both addresses right after it.

6. Run the install again. It reads the line, saves the old Caddyfile (and the stack file, if it is an older one) as `.bak-<date>-<time>`, writes the one for two addresses, starts the app with its two settings, restarts Caddy and checks both addresses.

```sh
bash /home/you/install.sh install
```

If the line holds something that cannot be a second address, the run stops first, with `has an APP_DOMAIN that is not a valid host name or is the same as DOMAIN`, and nothing is changed. If the start fails after `APP_DOMAIN` was added by hand, the script puts the old Caddyfile back but never changes `.env`, so remove the `APP_DOMAIN` line (or put the earlier one back) and run `install` again.

`sudo bash install.sh update` writes no file, so it never moves an install between one address and two. When `.env` and the Caddyfile disagree, it stops with nothing changed, saying either "but the Caddyfile here was written for one address, and update does not rewrite it" or "but the Caddyfile here was written for two addresses, and update does not rewrite it". Run `sudo bash install.sh install`, which writes the Caddyfile that matches `.env`.

### The check of both addresses

After every start, by `install` and by `update`, the script asks each address for `/healthz` through whatever is in front of the platform and requires the role the platform reports to be that address's own. When it passes, it says `tours.example.com is the platform's tours address` and `app.example.com is the platform's app address`.

| What the script says | What it means | What to do |
|---|---|---|
| `answered, but the platform running here is older than two addresses` | The address answered without any role: the app is from before two addresses, or the request reached it under a name that is neither of the two | Load the current image and run `sudo bash install.sh update`. If it is current already, something in front of the platform changes the `Host` header: see the row below. |
| `answered, but the platform does not see it as its` tours address, or its app address | The address answered in the other role | Check `DOMAIN` and `APP_DOMAIN` in `.env`, "and that nothing in front of the platform changes the Host header." On the tunnel route, check that each published application has its own hostname and an empty HTTP Host Header. |
| `was not asked` | Direct route only: the name does not resolve to an address of this server, not yet or because the server is behind a router | A warning, not a failure. Open the address in a browser and look for the role yourself. |
| `did not answer` | The certificate for the name is not there yet, or the tunnel has no published application for it | A warning, not a failure. Check the ports or the route, then run `sudo bash install.sh status`. |

A wrong role ends the run with exit code 1. Nothing is undone: the install stays as it is, and a first install has printed its setup code before the check. `sudo bash install.sh status` repeats the check, asking each address once, and ends with exit code 1 on a wrong role too. Without `curl` on the server the script asks nothing and says so.

**How to tell it worked:** from your computer, this prints `{"ok":true,"address":"tours"}`.

```sh
curl https://tours.example.com/healthz
```

And this prints `{"ok":true,"address":"app"}`.

```sh
curl https://app.example.com/healthz
```

### Go back to one address

1. In a root shell, open `/opt/demo-platform/.env` in an editor, remove the `APP_DOMAIN` line and save, as in steps 4 and 5 above.
2. Leave the root shell with `exit` and run the install again. It saves the Caddyfile for two addresses as `.bak-<date>-<time>`, writes the one for one address and starts the app without its two settings, so it answers on every name that reaches it, as before.

```sh
sudo bash install.sh install
```

3. Remove the DNS record or the published application of `app.example.com` when you no longer want it. Its certificate in `/opt/demo-platform/caddy-data` is then no longer used.

The tours address is the same name before and after, so tour links that are already out there and Mythicshot keep working both ways.

**How to tell it worked:** `curl https://tours.example.com/healthz` prints `{"ok":true}` again, without an address, and `sudo bash install.sh status` shows no app address.

### A third address for images and clips

The platform can answer on an optional third name, such as `img.example.com`, for shared images and clips, set with `IMG_HOST` beside the two addresses; what it answers is in [An optional third address for images and clips](../README.md#an-optional-third-address-for-images-and-clips) in the README. It is optional: without it, images and clips answer on the tours address, which is what every step above sets up.

**Unconfirmed:** like the two addresses, the third has not been run on a real server or against a real tunnel; the script's part is checked by this repository's tests with a stand-in for Docker.

On this route the third address is one line in `/opt/demo-platform/.env`, `IMG_HOST`, the app's own setting, and it goes only beside `APP_DOMAIN`. The stack files stay exactly as they are: the direct stack hands the app its whole `.env`, and the tunnel stack passes `IMG_HOST` on. The script writes the name into the Caddyfile itself, as a third name beside the two others, so Caddy gets a certificate for it on the direct route, and answers for it over plain HTTP behind a tunnel.

#### What to have ready for the third address

1. The two addresses working, as in the sections above, and the current app image and `install.sh`. An app from before the img address answers there without a role, and the script's check then fails.
2. A third hostname that nothing else uses, such as `img.example.com`.
3. On the direct route, a DNS record for it that points at the same server, as for the app address in [What to have ready for two addresses](#what-to-have-ready-for-two-addresses), with `img` as the name.
4. On the tunnel route, a third published application on the same tunnel, with the subdomain `img`, the same service URL, `http://caddy:80`, and an empty HTTP Host Header.

#### The third address on a first install

Add `--img-domain` beside `--app-domain` to every run of the script, on either route.

```sh
sudo bash install.sh install --app-domain=app.example.com --img-domain=img.example.com
```

The option must be a hostname in lowercase that differs from the tours address and the app address. Without `--app-domain` the script stops before it asks anything, with "the img address goes only beside an app address: give --app-domain=<name> too"; with the same name as one of the others, it stops before it writes anything, with "the img address must be a different name than the tours address and the app address". The summary before `Continue?` shows the img address, and among the closing lines, right before the setup code, the script prints one more.

```text
Shared images and clips are at https://img.example.com.
```

On the tunnel route the closing lines name the three hostnames, under "the tunnel needs three published applications, one for each address".

#### Add the third address to an install with two

The script never rewrites an existing `.env`. Given `--img-domain=img.example.com` on an existing install, it stops with nothing changed and names the line to add. So the line is added by hand.

1. Make a backup and open `.env` in a root shell, as in steps 3 and 4 of [On an install that has one address today](#on-an-install-that-has-one-address-today).
2. Add this one line below the `APP_DOMAIN` line, with your own name in lowercase, at the start of the line, without quotes, without `export` and without spaces around the `=`, and save. Change nothing else. A quoted value is refused as not a valid host name, and a line written another way stops the run with "Docker Compose hands the app another IMG_HOST than".

```text
IMG_HOST=img.example.com
```

> [!WARNING]
> Step 3 restarts the app and Caddy, so the site does not answer for a moment; do it when that is acceptable.

3. Leave the root shell with `exit` and run the install again. It saves the old Caddyfile as `.bak-<date>-<time>`, writes the one with the third name, restarts Caddy and checks all three addresses. The stack file is not touched.

```sh
sudo bash install.sh install
```

If the line holds something that cannot be the img address, every command stops first with nothing changed, saying "has an IMG_HOST that is not a valid host name or is the same as DOMAIN or APP_DOMAIN"; on an install without `APP_DOMAIN` it says "has an IMG_HOST but no APP_DOMAIN". `sudo bash install.sh update` writes no file: while `.env` holds an `IMG_HOST` that the Caddyfile does not answer for, it stops with nothing changed, saying "but the Caddyfile here does not answer for that name"; run `sudo bash install.sh install`. A third name in the Caddyfile without an `IMG_HOST` line, added by hand or left after the line was removed, does no harm, since the app answers 421 for a name it does not serve: `update` and `status` warn that "the Caddyfile here answers for a third name" and name it, and `update` goes on. `install` would replace such a hand edit with the file for the addresses in `.env` (the edited file is kept as `.bak-<date>-<time>`), so add `IMG_HOST` with that name first if it is meant as the img address. `update` asks Docker Compose which `IMG_HOST` it gives the app only when `.env` mentions `IMG_HOST`; when that rendering fails it stops with "Docker Compose could not be asked which IMG_HOST it gives the app". If the start fails after the line was added or removed, the script puts the earlier Caddyfile back and says so: remove the line again (or put it back), or put right what stopped the start and run `install` again.

#### The check of the third address

After every start, and with `status`, the script asks the img address for `/healthz` as it asks the two others, as in [The check of both addresses](#the-check-of-both-addresses), and requires `"address":"img"`. When it passes it says `img.example.com is the platform's img address`. An answer without any role there says "answered, but the platform running here is older than the img address, or IMG_HOST does not reach the app": load the current image and run `sudo bash install.sh update`. While `.env` and the Caddyfile disagree on the img address, `status` says so ("the Caddyfile here does not answer for IMG_HOST") and does not ask that address. A wrong role says "Check DOMAIN, APP_DOMAIN and IMG_HOST in /opt/demo-platform/.env" and ends the run with exit code 1; an address that was not asked or did not answer is a warning, as for the two others.

**How to tell it worked:** from your computer, this prints `{"ok":true,"address":"img"}`, and the tours and app addresses print their own roles as before.

```sh
curl https://img.example.com/healthz
```

#### Go back to two addresses

1. In a root shell, open `/opt/demo-platform/.env`, remove the `IMG_HOST` line and save.
2. Leave the root shell and run the install again. It saves the Caddyfile with the third name as `.bak-<date>-<time>`, writes the two-address one back, byte for byte as before, restarts Caddy and checks the two addresses only. The app is started without `IMG_HOST`, so shared images and clips answer on the tours address again.

```sh
sudo bash install.sh install
```

3. Remove the DNS record or the published application of `img.example.com` when you no longer want it.

**How to tell it worked:** `sudo bash install.sh status` shows no img address, and the tours and app addresses still report their roles.

### Two addresses on the other routes

The server guides in [docs/hosting](hosting/README.md) install through this runbook, so this section holds for them as it is. The [Fly.io guide](hosting/fly.md) does not use `install.sh`, and its steps for two addresses wait for a later version. Shared cPanel hosting has its own steps, in [A second address for the app](hosting/cpanel.md#14-a-second-address-for-the-app), and so has Cloudflare, in [Two addresses](runbook-cloudflare.md#two-addresses) of that runbook.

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

The monitor's billing-prices check mails "A plan change needs a person" with the workspace's id, and the Admin page counts it in `billing_problems`. Print what the site holds with `docker compose exec app node dist/node/admin.js plan-change show <workspace id>` (on cPanel, `./cpanel.sh admin plan-change show <workspace id>`), then look at that subscription in Stripe.

- Paid without the change (`paid_unapplied`): the subscriber paid for Essentials and is still on Personal. Either give them the plan they paid for: in Stripe, change the subscription's price to the Essentials price WITHOUT proration (Stripe's "Don't prorate" / `proration_behavior=none`); the site then marks the change done by itself at Stripe's notice. Or refund the payment in Stripe (a credit note for the whole of it on that invoice clears the record by itself), then run `plan-change clear <workspace id> --paid-handled` (plain clear refuses while a payment for the change is there, from the card or from credit).
- Stuck (`stuck`): the site could not tell for a day what Stripe holds. Look at the subscription's open invoices in Stripe and void by hand any left by the change (billing reason "Subscription update"; never a renewal), then run `plan-change clear <workspace id>`. Clear refuses while Stripe still holds a pending update: wait for it to end (about a day).
- An overcharge not credited: credit the difference to the customer's balance in Stripe by hand, then run `plan-change clear <workspace id> --paid-handled` (plain clear refuses an overcharge over the cap; `--paid-handled` where nothing paid is involved, with billing off or with no record, prints the usage and exits 2).
- A move down to Personal done with `stuck` (`undo_late`): the subscriber pressed "Keep my current plan" but Stripe changed the price on the day before the release landed. They were charged for Personal. Decide with them (a refund or a move back up), then run `plan-change clear <workspace id>`.
- A payment taken for a change, from the card or from credit: `plan-change clear` refuses until it is refunded or credited in Stripe; then run it with `--paid-handled`, which the audit row records.
- A scheduled move to Personal that waits for a person: `plan-change show <workspace id>` prints the state and a flags line such as "Flags: stuck (the operator was told; from an undo Stripe could not do)." The card shows the move with no undo. `plan-change clear` refuses while Stripe still holds the schedule, so the move is cancelled only after you release the schedule in Stripe (the move then does not happen); to let the move happen, leave the schedule and the record, then clear it after the move. For a schedule made or edited in Stripe (`foreign`) the way out is always to release the schedule in Stripe, then clear: the site never releases it, and clear refuses while it is attached, also after the move. A schedule found edited in Stripe around the move's moment is marked `reshaped` and held the same way (`foreign`, "being checked"): the site never releases it, also after the move; release it in Stripe, then clear. What the card shows depends on where the mark came from (`stuckFrom`): after an undo the site could not do (`undo`, `late`), the move with no undo and "We could not undo this here."; after a schedule edited in Stripe (`foreign`), no date, only "Your move to Mythicshot Personal is being checked." (the site never releases that schedule; a delete still does); after a release that keeps failing while the subscription is cancelling (`release`), the ending subscription's card, not the move; after a day with no answer (`unsure`, also a move still open a day past its moment), "Your last attempt to change plan is still being sorted out." When the schedule edited in Stripe is put back exactly as the site made it, the sweep ends the mark by itself and the undo is back.
- A scheduled move to Personal stuck after an undo the site could not do (`undo_unavailable`; the card says "We could not undo this here."): Stripe holds the schedule on another price than the site knows. Look at the subscription and the schedule in Stripe, release the schedule if the subscriber should keep their plan, then run `plan-change clear <workspace id>`.
- A move to Personal done with `attached`: Stripe changed the price on the day but the site's release of its schedule did not land; the sweep retries it, and after two days the record is marked stuck and mailed. Release the schedule in Stripe (the subscription stays on Personal), then run `plan-change clear <workspace id>` (it refuses while the schedule is still attached).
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
3. Nothing to do on the site: no setting, no restart. Within 10 minutes every page and mail states the new amount, and new checkouts use the new price. A checkout started from a page that still showed the old price is refused (409 prices_changed) and the page opens again with the new amount: nobody is charged an amount they were not shown.

Existing subscribers stay on their old price at Stripe and keep their plan. If they should pay the new price, move their subscriptions in Stripe.

**How to tell it worked:** the Subscribe page shows the new amount within 10 minutes.

### When a price differs from what was shown

The monitor's `billing-prices` check fails (and mails at once) when a checkout was charged at another price than the Subscribe page showed, or a subscription's price of its plan changed from what the site stored. Its line names the workspace's id, the subscription's id and both amounts. Look at the subscription in Stripe: a price changed there without moving its lookup key to it, or a subscription moved to a price the site does not sell the plan at; move the key to the price you mean to sell. Moving subscribers to the price that carries the key raises no alarm. One mail per difference; the check passes again by itself after 20 hours, with no "back to normal" mail. Run the monitor at least every hour, as it is meant to: a difference is mailed only by a run within 20 hours of it (the digest lists it either way).

### When the page says prices can't be loaded

The Subscribe page says "Prices can't be loaded right now. Try again in a few minutes." and shows no payment form while the site cannot read the monthly price: Stripe could not be reached (it asks again after 30 seconds at the earliest), or no active price carries `mythicshot_essentials_monthly` in the key's mode. Everything else keeps working. Look in the app's log for a line that starts with `billing:`: it names the lookup key or the setting, never a value. The Admin page's summary request answers `billing_price: "missing"` when Stripe answered without a monthly price, `"could_not_check"` when it gave no answer.

### Sites that name their prices

`STRIPE_PRICE_ID`, `STRIPE_PRICE_ID_YEARLY` and `STRIPE_PRICE_ID_PERSONAL`, the settings of earlier versions, are optional overrides: a price one of them names is that plan's price, and no lookup is made for it. Without `STRIPE_PLANS` such a site sells exactly the plans it names, as before, though its pages now state the amounts Stripe gives and its key needs Prices: read (above). `STRIPE_PLANS` (such as `monthly,yearly,personal`) lists the plans sold: the ones it lists that no setting names are found by their lookup keys. A price change on a site that names its prices still needs its setting changed. To change prices in Stripe alone, give the prices their lookup keys first, then remove those settings from the site's settings and restart.

## Accounts and mail

What an operator does for the site's accounts: switching mail on, and what to do when mail does not arrive, someone is locked out, an address is wrong or a workspace is over its allowance. How accounts, sign-in, the dashboard and the email change behave is in the README: [Accounts and signing in](../README.md#accounts-and-signing-in), [The dashboard](../README.md#the-dashboard) and [Changing an email address](../README.md#changing-an-email-address).

Every command below runs from a root shell in `/opt/demo-platform`. The server command runs inside the app container with the settings the container was created with, so after a change to `.env` recreate the container first, with this command. The app writes its log lines to the container's log, which `docker compose logs app` shows; no line holds an address, a code or a setting's value.

```sh
docker compose up -d --force-recreate --wait app
```

### Mail

1. Have a mailbox to send from, such as `no-reply@example.com`, its password, and its mail server's host name and port for SMTP over TLS from the first byte (usually 465). Whoever runs the mailbox gives them.
2. Open `.env` with `nano .env` and add the lines of [Switch mail on](../README.md#switch-mail-on) in the README, with your own values. Type the password yourself, in single quotes, such as `SMTP_PASSWORD='<password>'`, and choose one without a single quote in it. Add `SITE_HOST=tours.example.com` with your own domain unless the install has two addresses. On the tunnel route the same lines work: its stack file passes each of them to the app by name.
3. Recreate the app container with the command above, then check the settings as the app now has them.

```sh
docker compose exec app node dist/node/admin.js mail-check
```

It says `Mail is set to SMTP: host, port, user, password and sender are set.` when mail is on. It contacts nothing, so a wrong password shows only in the next step.

4. Send one test mail to an address of yours.

```sh
docker compose exec app node dist/node/admin.js mail-check --send-to you@example.com
```

**How to tell it worked:** it ends with `A test mail was handed to the mail server for you@example.com.`, the mail arrives, and a sign-in link asked for on the sign-in page arrives too.

The backup archives leave `.env` out, so on a new server, after [Move to a new server](#10-move-to-a-new-server), add the mail lines again.

> [!WARNING]
> `.env` now holds the mailbox password: keep the file to root, never copy it into a ticket or a repository, and change the mailbox password if it was ever shown anywhere.

### Mail does not arrive

Go through these in order, and stop at the first one that explains it.

1. Run `docker compose exec app node dist/node/admin.js mail-check`. `Mail is off.` means mail was never switched on. `Mail is off because` names the line of `.env` to put right, or says that no address for links is set. Fix `.env` and recreate the container.
2. Check that the site has an admin and that the address is the account's: links go only to an active account, on a site with an admin. The dashboard's Admin page lists every account's address.
3. Read `docker compose logs app` around the time of the request. `signin: an address asked for more sign-in links than its limit; none was sent` means the address asked more than 3 times in 15 minutes or 10 times that day. `signin: the hourly limit of sign-in mails was reached; none was sent` means the site sent 100 sign-in mails that hour. Both end by themselves.
4. `mail: a sign-in mail could not be sent` with a word in brackets means the mail was not handed over. `auth` is the user or the password. `connect`, `tls` or `timeout` is the host name, the port, or a firewall between the server and the mail server; for `tls`, the mail server's certificate must match the name in `SMTP_HOST`. `refused` is the mail server turning the mail down or breaking off the conversation, and also a mail the app's mail thread could not take: 16 mails were already waiting, it waited 30 seconds, or the thread stopped while it was on its way. `failed` is any other failure. The email-change mails write the same words, in `mail: an email-change mail could not be sent` and `mail: an email-change notice could not be sent`, and so does the invite mail, in `mail: an invite mail could not be sent`; the invite stays, and the admin is told to resend it.
5. `mail: the mail thread could not start` means the part of the app that sends mail did not start, so nothing reached the mail server at all. The reason in brackets says what to do: `it stopped before it was ready` means the thread's file is missing or broken, so rebuild and load the image again as in [step 8](#8-update); `it was started 5 times in the last minute` means the thread keeps stopping, so read the log lines before it for the first failure; `it could not be made` means Node.js could not make a thread at all, which points at the server running out of memory or threads.
6. Send a test mail with `--send-to`, as in step 4 of [Mail](#mail). If it is handed over and still does not arrive, look in the spam folder, and check the sender domain's records, as in [Mail records](../README.md#mail-records) in the README.
7. Meanwhile, the person can sign in with a recovery link, as in the next section.

### Someone is locked out

- **No sign-in mail reaches them.** Print a recovery link as in step 3 of [Make yourself the admin](#make-yourself-the-admin), with their address after `--email`, and hand it to them by a way nobody else reads. Then find out why the mail does not arrive, as above.
- **They asked too often.** An address gets 3 links in 15 minutes and 10 a day, the day counted from midnight UTC. Wait, or print a recovery link.
- **They no longer have the mailbox.** Change their address as in the next section, then let them ask for a link at the new address, or print one.
- **Nobody can sign in at all.** The site may have no admin yet: make one as in [Make yourself the admin](#make-yourself-the-admin).

A person's sessions end only from their own Account page; there is no command for it.

### An account's address is wrong

A signed-in person changes their own address on the Account page while mail is on. When mail is off, or they cannot sign in, the server command changes it directly. It works only while `.env` holds `RECOVERY_LINKS=on`, exactly like a recovery link: add the line with `nano .env`, recreate the container, run the command, then remove the line and recreate the container again.

> [!WARNING]
> Removing `RECOVERY_LINKS=on` from `.env` is not enough: the gate stays open until the app container is recreated with `--force-recreate`, because the command reads the environment the app started with.

```sh
docker compose exec app node dist/node/admin.js change-email --username yourname --email new@example.com
```

It prints `The account "yourname" now signs in with new@example.com.` and `Remove the line RECOVERY_LINKS=on from the settings file now.` Without the line it says `Changing an email address here is off. To do it, add the line RECOVERY_LINKS=on to the site's settings file, run this again, then remove the line.` When it changes nothing it says why in one line: `No account has that username. Nothing was changed.`, `That email address belongs to another account. Nothing was changed.`, `That is already the account's email address. Nothing was changed.` or `That is not an email address. Nothing was changed.` The change ends the account's open sign-in links and is recorded in the audit record as `email_changed_on_server`; the account's sessions stay signed in.

> [!WARNING]
> The command sends no mail, to the old or the new address, and takes effect at once: check the username and the address twice, because a wrong address leaves the account with no way to sign in by mail.

### A workspace is over its allowance

Nothing is deleted or taken offline: the workspace's tours keep playing, and only uploads that need room are refused, as in [Over the allowance](../README.md#over-the-allowance) in the README. The way out is one of these:

1. The person deletes tours they no longer need, on the dashboard's Tours or Storage page. The room is free at once.
2. The admin raises that workspace's allowance on the Admin page (More, Edit workspace, then Change on Storage allowance), or empties it to go back to the standard allowance.
3. To change the standard allowance of every workspace, change or remove the `STORAGE_ALLOWANCE_BYTES` line in `.env` and recreate the container.

> [!WARNING]
> A `STORAGE_ALLOWANCE_BYTES` value that is not whole digits stops the app from starting, so the site cannot be reached until the line is corrected or removed and the container recreated.

An upload that was started and never finished holds its room until it is removed, which happens once it is more than 24 hours old and the workspace starts another upload.

### Link to the app's download page

The dashboard can point signed-in people to the public page the desktop app is downloaded from (see [The app's download page](../README.md#the-apps-download-page) in the README). Add a line to `.env` with that page's `https://` address, then recreate the container as above. Both routes hand it on: the direct stack passes the whole `.env`, and the tunnel stack names `DOWNLOAD_URL` among the settings it passes.

```text
DOWNLOAD_URL=https://downloads.example.com/mythicshot/
```

**How to tell it worked:** the Account page shows the card "Mythicshot for Windows" with "Open the download page". A value that cannot be used never stops the app: the card is not shown, and `docker compose logs app` has the line `download page: off, because DOWNLOAD_URL is not a usable https address. The site runs; the dashboard shows no download link.` To take the link away, remove the line and recreate the container.

### Who an account writes to

The notice an account's owner gets after many deletions in an hour (see [Notice after many deletions](../README.md#notice-after-many-deletions) in the README) can end with who to write to. Add a line to `.env` with an email address or an `https://` address, then `docker compose up -d` to recreate the container:

```text
SUPPORT_CONTACT=support@example.com
```

**How to tell it worked:** the notice's last line ends "…, then write to us: support@example.com". A value that cannot be used never stops the app: the clause is left out.

### Link to your help page

The account menu under the username at the top right of the dashboard can have a "Help" item that opens your help or FAQ page in a new tab (see [The account menu and the help page](../README.md#the-account-menu-and-the-help-page) in the README). Add a line to `.env` with that page's `https://` address, then recreate the container as above. Both routes hand it on: the direct stack passes the whole `.env`, and the tunnel stack names `HELP_URL` among the settings it passes.

```text
HELP_URL=https://www.example.com/help/
```

**How to tell it worked:** pressing the username at the top right shows "Account", "Help" and "Sign out". A value that cannot be used never stops the app: there is no "Help", and `docker compose logs app` has the line `help page: off, because HELP_URL is not a usable https address. The site runs; the account menu shows no Help item.` To take the item away, remove the line and recreate the container.

### Open sign-up

By default the site is invite-only. To let anyone make an account from the sign-in page with their email address (see [Open sign-up](../README.md#open-sign-up) in the README), add these lines to `.env`, then recreate the container as above. Mail must be on, or nobody gets a link.

```text
SIGNUP=open
SIGNUP_DAILY_LIMIT=200
SIGNUP_NEXT_URL=https://www.example.com/download
```

`SIGNUP_NEXT_URL` is optional: the `https://` address a brand-new account made by sign-up lands on once, such as the app's download page; leave it out to keep the dashboard. A value the app cannot use is left out, and `docker compose logs app` shows `signup: SIGNUP_NEXT_URL is not a usable address, so new accounts land on the dashboard as before. The site runs.`

`SIGNUP_DAILY_LIMIT` is the most accounts sign-up makes in a day (UTC); leave it out for 200, or set `0` to close sign-up (the page keeps its open wording; `SIGNUP=invite` brings back the invite-only page). Both routes hand them on: the direct stack passes the whole `.env`, and the tunnel stack names both among the settings it passes. A tunnel install set up before this version runs `sudo bash install.sh install` once before they take effect: `update` does not rewrite the stack file.

**How to tell it worked:** the sign-in page says "Sign in or sign up" and no longer says the site is invite-only. A value the app cannot use never stops it: the site stays invite-only (or the limit is 200), and `docker compose logs app` shows `signup: invite-only, because SIGNUP is neither invite nor open. The site runs; nobody can sign up without an invite.` or `signup: SIGNUP_DAILY_LIMIT is not a whole number from 0 to 100000, so it is 200. The site runs.` To go back to invite-only, remove the line `SIGNUP=open` and recreate the container; accounts made meanwhile stay. Behind a proxy, set `CLIENT_ADDRESS_HEADER`: a sign-up link goes only to a visitor whose network address the site can tell, so without it no sign-up mail is sent, the log says `signup: a sign-up link was asked from a network the site cannot tell, so none was sent. Behind a proxy, set CLIENT_ADDRESS_HEADER.` at most once an hour, and the sign-up page refuses its requests. The stacks this runbook sets up pass it already.

In the log, `signup: a network asked for more sign-up links than its limit; none was sent`, `signup: a mail domain was asked more sign-up links than its daily limit; none was sent` and `signup: the hourly limit of link mails was reached; none was sent` say a limit held a mail back, and `mail: a sign-up mail could not be sent` with a word in brackets is read as the sign-in mail's line below.

### Link the logo to your home page

The mark and the name "Mythicshot" at the top of the dashboard, the sign-in pages and the invite page can be one link to your site's home page (see [The brand and the home page](../README.md#the-brand-and-the-home-page) in the README). Add a line to `.env` with that page's `https://` address, then recreate the container as above. Both routes hand it on: the direct stack passes the whole `.env`, and the tunnel stack names `HOME_URL` among the settings it passes. The address rule is in [Settings](../README.md#settings) in the README.

```text
HOME_URL=https://www.example.com/
```

A tunnel install set up before 0.1.52 runs `sudo bash install.sh install` once before `HOME_URL` takes effect: `update` does not rewrite the stack file, and `install` does (it keeps the old one as a `.bak` copy).

**How to tell it worked:** clicking the mark or the name at the top of the dashboard opens your home page in the same tab. A value the app cannot use never stops the app: the mark and the name are then no link, and `docker compose logs app` has the line `home page: off, because HOME_URL is not a usable address. The site runs; the logo is not a link.` To take the link away, remove the line and recreate the container.

### Point the source code link at your copy

Every sign-in page, every dashboard page and the API documentation end with the line "Mythicshot <version> · Source code", whose link leads to the product's own repository unless `SOURCE_URL` names another address (see [Settings](../README.md#settings) in the README). If the site runs a changed copy, add a line to `.env` with the `https://` address where that copy's code can be had, then recreate the container as above. Both routes hand it on: the direct stack passes the whole `.env`, and the tunnel stack names `SOURCE_URL` among the settings it passes.

```text
SOURCE_URL=https://code.example.com/our-copy
```

A tunnel install set up before 0.1.70 runs `sudo bash install.sh install` once before `SOURCE_URL` takes effect: `update` does not rewrite the stack file, and `install` does (it keeps the old one as a `.bak` copy).

**How to tell it worked:** "Source code" at the foot of the sign-in page opens your address. A value that is not a usable `https://` address keeps the app from starting (the admin command still runs, so the recovery commands stay open): `docker compose logs app` has the line `source code: SOURCE_URL is not a usable https address. Write the address of this copy's source code, or leave it out for the default.`. Fix the line and recreate the container. To go back to the default, remove the line and recreate the container.

### Change how long sign-ins last

A browser session ends 90 days after its sign-in however active it is, and a computer connected by signing in from Mythicshot stops working after 90 days without use; each then signs in again, and nothing is lost. A third limit, off unless set, ends a connection a number of days after it was made. Add a line to `.env` for each limit to change, a whole number of days from 1 to 3650 or `off`, then recreate the container as above. Both routes hand them on: the direct stack passes the whole `.env`, and the tunnel stack names `SESSION_MAX_DAYS`, `CONNECTION_IDLE_DAYS` and `CONNECTION_MAX_DAYS` among the settings it passes. What each means is in [Settings](../README.md#settings) in the README.

```text
SESSION_MAX_DAYS=30
CONNECTION_IDLE_DAYS=off
CONNECTION_MAX_DAYS=365
```

**How to tell it worked:** the Connections page says under each connection from Mythicshot when it expires, and the Account page says when each session ends. A smaller number applies at once to sessions and connections that already exist. A value that cannot be used never stops the app: the default applies, and `docker compose logs app` has one line naming the setting, such as `sign-in lifetimes: SESSION_MAX_DAYS is not a whole number of days from 1 to 3650, 0 or off, so the default of 90 days applies. The site runs.` To go back to the defaults, remove the lines and recreate the container.

### Read the audit record

The audit record lists what was done with accounts: sign-ins, sign-outs, links printed, allowances set, email changes, connections of the app, tokens renamed or revoked, and accounts disabled, enabled or deleted; and, for tours shared with a list of addresses, the links mailed to visitors and their sign-ins. It holds ids, never an email address, a code or a token.

```sh
docker compose exec app node dist/node/admin.js audit --last 50
```

`audit --admin [--workspace <id>] [--csv]` prints every admin action instead, oldest first, each line with who acted (`by=<username>(admin)`, `by=deleted:<username>`, `(app)` after either for an account that acted through a connected app, `by=server` for the site itself or its operator's commands, `by=visitor`, `by=provider` for a payment notice, `by=app` for a connected app an older row did not name the account of), or, with `--csv`, as CSV whose cells a spreadsheet never runs. The Admin page shows the same record read-only, with a CSV file of it.

It prints the last rows, oldest first: 20 without `--last`, and at most 1000. Each row is one line of fields separated by two spaces: the time in UTC, the event, then `account=`, `workspace=` and `subject=` with the ids that are set, and for `allowance_set` the old and the new number of bytes, such as `{"old_bytes":null,"new_bytes":1073741824}`, where `null` stands for the standard allowance. An empty record prints `The audit record is empty.`

| Event | What happened |
|---|---|
| `first_admin` | The first admin was made with `first-admin` |
| `signin_link_sent` | A sign-in link was made to be mailed; the mail itself may still have failed |
| `signin_link_printed` | A link was printed by the server command |
| `signin` | A link was used and a session started; the subject is the session |
| `signout` | A session was ended by its own sign-out |
| `session_revoked` | Another session of the account was ended from the Account page |
| `signout_everywhere` | Every session of the account was ended |
| `allowance_set` | The admin set a workspace's allowance; the subject is the workspace, and the detail has the old and the new number and the admin's username at that moment, such as `{"old_bytes":null,"new_bytes":1073741824,"actor":"alex"}`; when it took a read-only workspace out of read-only it also records `mark_cleared` (the time its content was removed) and `dormant_cleared`, and every allowance change records `warnings_cleared`, the content warnings it started over |
| `plan_granted` | The admin gave a workspace a plan for free, changed its end, or took it back (the Admin page's Edit workspace, or `plan` here); the subject is the workspace, and the detail has the plan and its end before and after, such as `{"plan":"essentials","plan_was":"none","until":1811894400000,"until_was":null,"actor":"alex"}` (`none` for no free plan, `null` for no end; taking it back records the moment). From this command the account is the operator's fixed id and the detail says `"by":"cli"`; giving a plan clears the workspace's content warnings, and `warnings_cleared` says how many |
| `trial_end_set` | The admin set the last day of a workspace's trial; the subject is the workspace, and the detail has the new and the old end (ms), `returning` 1 when the address had a trial before, and `mark_cleared` with the time (ms) its content was removed when the new trial cleared that, with its warnings |
| `workspace_renamed` | The admin renamed a workspace; the subject is the workspace, and the detail has the name before and after, as text, stored as typed (so a name someone typed an email address into holds it). The old name is recorded whole, trimmed of spaces around it; `before_cleaned` 1 when hidden characters inside it were taken out, `before_shortened` 1 when it was longer than the 160 characters the record holds and was cut there, `before_blank` 1 (and before null) when nothing but spaces or hidden characters was left, and `before_withheld` 1 (and before null) when what is left reads like part of a secret |
| `username_changed` | The admin changed an account's username; the subject is the account, and the detail has the username before (`null` for none) and after, and `reserved_allowed` 1 when a name the site holds back was given on purpose |
| `email_change_requested` | The account asked to change its address. It is recorded for every request, whether a link was sent or not, so it does not tell whether the new address was free |
| `email_changed` | The account's address was changed by its confirmed link |
| `email_changed_on_server` | The account's address was changed with `change-email` |
| `connection_confirmed` | The account confirmed a request to connect the app, for its workspace; the subject is the id the app's token will have, and the detail names the request, such as `{"request":"crq_…"}`. The device's name is not recorded: it is the token's name in the token list |
| `connection_refused` | The account refused a request to connect the app; the subject is the request |
| `connection_collected` | The app collected the token of a confirmed request, and the token was made; the subject is the token, and the account is the one that confirmed |
| `connection_mail_not_sent` | The mail telling the confirming account that a computer was connected was not sent; the subject is the token, and the detail names the request and why, such as `{"request":"crq_…","reason":"limit_account"}`: `limit_account` (5 such mails to the account that day), `limit_site` (30 from the site that hour), `no_address` (the account's address cannot be used), or the mail server's word (`connect`, `tls`, `auth`, `refused`, `timeout`) or `failed`. It is not tried again, and the connection itself is not affected |
| `deletion_notice_not_sent` | The notice to a workspace's owner after many deletions in an hour was not sent; the account is the owner, and the detail says why and how many items were counted, such as `{"reason":"refused","count":20}` (a mail client's word, `failed`, `no_address`, or `limit_site` for the site's 30 an hour). Never an address. Not tried again that day |
| `token_renamed` | A token of the workspace was renamed; the subject is the token |
| `token_revoked` | A token of the workspace was revoked; the subject is the token |
| `token_ended_itself` | A token revoked itself (`DELETE /api/v1/token`, as an app disconnecting sends it); the subject is the token, the account is the one the token belongs to (empty when none is recorded), and the detail says a token did it and which, `{"by":"token","token_id":"tok_…"}`; never an account's name |
| `invite_sent` | The admin invited an address; the subject is the invite, and the detail says whether it replaced an open invite to the same address (`replaced` 1 or 0) and the admin's username at that moment, such as `{"replaced":0,"actor":"alex"}`. The address is not recorded |
| `invite_resent` | The admin sent an invite again with a new link; the subject is the invite, and the detail the admin's username at that moment, such as `{"actor":"alex"}` |
| `invite_cancelled` | The admin cancelled an invite; the subject is the invite, and the detail the admin's username at that moment, such as `{"actor":"alex"}` |
| `signup_completed` | Someone followed a sign-up link and made an account (`SIGNUP=open`); the account and the workspace are the new ones. A `signin` row for the new session comes with it. The address is not recorded |
| `invite_accepted` | An invite was accepted and its account made; the account and the workspace are the new ones, and the subject is the invite. A `signin` row for the new session comes with it |
| `account_disabled` | The admin disabled an account; the account is the admin, the subject the disabled account, and the detail the admin's username at that moment, such as `{"actor":"alex"}`. On a site with billing a disable does not cancel the workspace's subscription (it can be undone); only deleting the account does. The billing sweep's own disable when it starts a removal has no account and `{"by":"billing_sweep"}`, no admin action |
| `account_enabled` | The admin enabled a disabled account again; the account is the admin, the subject the enabled account, and the detail the admin's username at that moment (`actor`) and the account's (`username`); `warnings_cleared` and `dormant_cleared` count the workspace's content and dormant account warnings it started over. The billing sweep's own enable at the end of a content removal is under the all-zero id with `{"by":"billing_sweep"}`, no admin action |
| `account_delete_started` | The admin's delete of a disabled account began (its first request, which records the removal): the account is the admin, the subject the account being deleted, and the detail the admin's username and the account's, such as `{"actor":"alex","username":"rook"}`. A delete that never finishes is still in the record |
| `account_deleted` | A delete of a disabled account finished: the account, its workspace and everything in it are gone. The admin's delete: the account is the admin who sent the last delete request, and the detail the admin's username and the deleted account's username, such as `{"actor":"alex","username":"rook"}`. The billing sweep's removal of a dormant account: the all-zero id and `{"by":"billing_sweep","username":"rook"}`, no admin action. The workspace and the subject are the deleted workspace's and account's ids. Nothing else of the person is recorded, and the rows recorded about the account before stay |
| `account_removal_undone` | The admin took back a delete that had removed nothing yet (as when Stripe never answered its cancel), or a removal the billing sweep began: the account is disabled, as before. The account is the admin, the workspace and the subject are the account's, and the detail the admin's username at that moment (`actor`) and the account's (`username`); for the sweep's removal also `by` billing_sweep, `warnings_cleared` and `dormant_cleared` (the warnings it started over), and `files_removed` when the removal had stopped after removing files, such as `{"by":"billing_sweep","files_removed":3,"warnings_cleared":3,"actor":"alex","username":"rook"}`. It is the admin's action, by billing_sweep or not |
| `billing_warning_sent` | On a site with billing: the billing sweep's warning mail before a removal was taken by the mail server. The detail says which (`stage` 30, 7 or 1 days before, or for a dormant account 365, 183, 30 or 7 with `kind` dormant) and of which clock (`kind` trial or ended), and the removal day the mail named (`named`, milliseconds since 1970, UTC midnight; from this version on); the subject is the account it went to. `cleared_by_edit` 1: an admin's edit cleared the mail's claim while it was being sent, so the mail went but the edit's fresh cycle stands and this mail counts for none. Never the address |
| `billing_removal_started` | The billing sweep began removing a workspace whose removal day had come (only with `BILLING_REMOVAL=on`). The detail counts its files, tours and items, and says which clock; an `account_disabled` row with `by` billing_sweep comes just before it |
| `billing_removal_step` | One pass of a removal the billing sweep began; the detail says how many of the workspace's files are left |
| `billing_removal_stopped` | The billing sweep stopped its own removal for good before cancelling or deleting anything, because the workspace went live, took a checkout, left the clock, its removal day was no longer reached (its trial's end was moved later), or a warning of the day the removal started on is no longer recorded (an edit started the warnings over), after the removal started; the detail's `reason` says which (`live`, `checkout`, `left_clock`, `not_due` or `warnings_gone`). The account stays disabled with its removal recorded: look at it in Stripe, then undo the removal (and enable the account) or delete it. A billing problem on the Admin page |
| `billing_price_mismatch` | On a site with billing: a price charged differs from what was shown or stored, recorded once: at a checkout, against the price the Subscribe page showed (`{"kind":"checkout"}`), or for a subscription whose price of its plan changed (`{"kind":"changed"}`); the detail has the amount, currency and period now and before. A price changed in Stripe without moving its lookup key, or a subscription moved to another price; never for an owner moving subscribers to the price sold now. A billing problem on the Admin page, and the monitor's `billing-prices` check fails |
| `billing_checkout_paid_unlinked` | The billing sweep found a checkout record that Stripe says was paid, although no notice ever linked it to the workspace: the removal is held for good and the sweep linked the subscription as the notice would have. Recorded once per checkout. Money was taken: check it in Stripe. A billing problem on the Admin page |
| `billing_warning_claim_cleared` | The admin cleared a workspace's unconfirmed warning claim with `billing-sweep --clear-claim`, so the next sweep sends that mail again; the detail counts the claims cleared |
| `billing_content_removed` | The billing sweep removed a workspace's content and kept its account (migration 0047), recorded under the all-zero account id, which is the sweep's; an `account_enabled` row with `by` billing_sweep follows, unless an admin disabled the account during the removal (its `account_disabled` row) |
| `billing_removal_finished` | The billing sweep's removal of a workspace finished, after `billing_content_removed` (`kept: "account"`) or, for a dormant account removed completely 24 months later, the deletion's own `account_deleted` (`kept: "nothing"`), both under the sweep's all-zero account id; the detail counts the files it held |
| `tour_access_changed` | Who may view a tour changed, or its list of addresses did; the subject is the tour, the account is the one signed in (none when a token made the change), and the detail holds the settings and the list's sizes, such as `{"from":"public","to":"people","viewers_before":0,"viewers":3,"by":"session"}`. Made public from a published tour, it is written when the move of its pictures finishes. No address is recorded |
| `media_access_changed` | Who may view a shared image or clip changed, or its list of addresses did; the subject is the item, the account is the one signed in, and the detail holds the settings and the list's sizes, such as `{"from":"public","to":"people","viewers_before":0,"viewers":3,"by":"session"}`. It takes effect at the next request: nothing moves. No address is recorded |
| `viewer_link_sent` | A link for a visitor to view a tour shared with their address was made to be mailed; the mail itself may still have failed. Only the subject is set, the link's own id: no account, workspace, tour or address is recorded |
| `viewer_signin` | A visitor used such a link and this browser now views tours as that address; the subject is the viewer session. No account, workspace or address is recorded |
| `terms_agreed` | The account agreed to the site's terms; the subject is the version of the terms. No network address or browser is recorded |
| `billing_checkout_started` | On a site with billing: the account pressed Subscribe and a checkout was stored against its workspace. The checkout's client secret is never recorded |
| `billing_changed` | On a site with billing: Stripe's notice changed the workspace's subscription, as read back from Stripe; the detail holds the new status, the one before, whether it is set to end and whether this notice linked it, such as `{"status":"active","was":"none","cancelling":0,"linked":1}` |
| `billing_checkout_mismatch` | On a site with billing: a notice named this workspace's checkout or customer but something else in it did not match (`reference_differs`, `customer_differs` or `customer_taken`); nothing was changed |
| `billing_checkout_unmatched` | On a site with billing: a completed checkout no workspace stored; nothing was granted. With a workspace when the checkout's customer is on its record (a second payment), `{"live":1}` when that workspace already pays |
| `billing_second_subscription` | On a site with billing: a second checkout of a workspace that already has a live subscription was paid; the live one was kept, and the second needs a refund by hand in Stripe |
| `billing_unlinked_subscription` | On a site with billing: Stripe told of a subscription of this workspace's customer that no checkout of it started; it was not linked |
| `billing_payment_failed` | On a site with billing: a payment failed, at the checkout (`{"stage":"checkout"}`), at a renewal (`{"stage":"renewal"}`) or for a change of plan (`{"stage":"plan_change"}`) |
| `billing_cancelled_for_deletion` | On a site with billing: a delete of an account cancelled a subscription of its workspace at Stripe first, at once and without a refund. The admin's delete: the account is the admin and the detail the admin's username at that moment (`actor`). The billing sweep's own removal of a dormant account: the all-zero id and `{"by":"billing_sweep"}`, no admin action. `checkout` 1: the subscription was one a paid checkout of the workspace made, not its own; `missing` 1: Stripe had no such subscription, so nothing was cancelled and the record stored it as ended (only an admin's delete goes on then; the sweep holds the removal), such as `{"checkout":1,"missing":1,"actor":"alex"}`. Written by the request whose own cancel call at Stripe ended the subscription, once; a request that only found it over already writes none. `record_changed` 1: the cancel happened, but the workspace's stored subscription changed before it could be stored (another request, or a notice that stored another subscription), so this row records the cancel on its own and the delete tries again. Its write is tried twice; if both fail, the delete fails for that call and logs `billing: a record of what a deletion did at Stripe could not be written`, and the cancel is in no record: a later call finds the subscription over at Stripe, which it only reads, and claims no cancel |
| `billing_invoices_voided` | On a site with billing: a delete of an account voided its subscription's open invoices at Stripe, so nothing is left to collect; the detail counts them (`count`) with who did it, as for `billing_cancelled_for_deletion` (`actor`, or `by` billing_sweep), such as `{"count":2,"actor":"alex"}`. One row for each call's voids. `count` is a lower bound: a void call that got no answer may still have voided its invoice, and is not counted |
| `action_started` | About to do this (0.1.119): written before an action that deletes or replaces customer data acts where one database write cannot hold the act and its record. The detail names the action (`action`: `subscription_cancel` before a delete cancels a subscription at Stripe, with `checkout` 1 for a paid checkout's; `checkout_expire` before it expires an open checkout; `invoices_void` before it voids open invoices; `plan_change_void` before it voids the invoice of a plan change still open (Plan 14); `schedule_release` before it releases a move to Personal scheduled at Stripe (Plan 14 step 3), at a delete, or on the day of the move once Stripe changed the price (then `by` billing_sweep, stripe_notice or account); `files_copy` before `files-copy` copies or removes files, with `from`, `to` and `remove_extra`) and who (`actor`, or `by` billing_sweep or cli). Its result row follows (`billing_cancelled_for_deletion`, `billing_checkout_expired`, `billing_invoices_voided`, `files_copied`); a started row with no result row after it means the act was started, and either its answer never came or Stripe found nothing to change (the checkout already expired, or paid): look at Stripe (for `files_copy`, at the buckets). If the started row cannot be written, a delete asks Stripe to change nothing (it may still read) and fails for that call; `files-copy` copies anyway, and when its started row or its result row could not be written (or there is no site database) it says so in one line, once, after the copy |
| `billing_checkout_expired` | On a site with billing: a delete of an account expired an open checkout of its workspace at Stripe, so it can no longer be paid; the detail says who did it, as for `billing_cancelled_for_deletion`. Written by the request whose own call expired it, once, whatever another request wrote meanwhile; not written for a checkout Stripe had expired already. Its write is tried twice; if both fail, the delete fails for that call with the same log line as `billing_cancelled_for_deletion`, and the expiry is in no record |
| `billing_stale_confirmed` | On a site with billing: Stripe confirmed a subscription live although its paid period ended more than 3 days ago; it is trusted for a day without asking again |
| `plan_change_requested` | On a site with billing: the account confirmed a change of plan (Plan 14), written before Stripe is asked to change anything: the plan and the plan before (`plan`, `plan_was`), the amount due today and its currency as the preview said, and `again` 1 for a confirmation sent again after its answer was lost. A row with no `plan_change_outcome` after it means the change was asked and its answer never came: look at the subscription in Stripe |
| `plan_change_outcome` | On a site with billing: how a change of plan ended (`outcome`): `changed` (Stripe changed the price; the plan follows its notice), `bank_approval` (the subscriber was sent to Stripe's page to finish the payment), `processing` (the payment was in flight), `card_failed` (with `voided`, or `void_due` 1 when the void is still to be confirmed), `refused` (the subscription or the amount changed since the preview; nothing was charged), `stripe_refused` (Stripe refused the request itself; nothing changed), `no_answer`, `expired` (the bank's approval never came; the invoice was voided), `cleaned_up` (what a change whose answer was lost left open was voided), `paid_unapplied` (an invoice paid without the change: a billing problem, put it right in Stripe), `refunded` (that payment given back in full), `stuck` (no definite answer for a day: a billing problem) and `credited` (a difference credited later); for a move down to Personal (Plan 14 step 3) `scheduled`, `changed` (Stripe changed the price on the day), `schedule_gone` (released, edited or ended in Stripe, or released because the subscription was cancelled), `released` and `failed` (what a lost answer left was released), `released_for_deletion` (a delete released it), `undo_late` (the day came while an undo was open: the move is done, the record waits for a person), `changed_while_stuck` (the day came while the record waited for a person: it still does), `undo_unavailable` (an undo the site could not do: Stripe holds the schedule on another price; for a person), `released_after_change` (the site's schedule released after the day), `schedule_gone_after_change` (that schedule found gone by itself) `schedule_restored` (a schedule edited in Stripe put back as the site made it: the undo is back), `unchecked_released` (a confirmation whose check of the day's amount never got an answer: its schedule released an hour later, the move failed) and `changed_unchecked` (the day came on a move whose amount was never checked: done, for a person). `credit_used` on `paid_unapplied`: credit on the customer paid the change's invoice. `paid_unapplied` with `at_deletion` 1, `amount` and `currency`: a delete found the change's invoice paid (a billing problem; the delete went on); with `several` 1, more than one change invoice was paid in the change's window, their amounts summed. With `credited` (minor units credited back), `credit_failed` 1 or `credit_over_cap` 1 for a payment for more than confirmed. With `plan` and `plan_was`; `bank` 1 when the bank's approval came, `late` 1 for a payment that came after a refused card; `differs` 1 when Stripe's invoice was paid for more than confirmed (a billing problem). By the account (its confirmation, or its own preview's clean-up), under no account from Stripe's notice, or by the billing sweep (the server's id, `by` billing_sweep). Never a Stripe id |
| `plan_change_undone` | On a site with billing: the account pressed "Keep my current plan" and its scheduled move to Mythicshot Personal was released at Stripe (Plan 14 step 3): `plan` personal, `plan_was`, `by` account |
| `plan_change_cleared` | On a site with billing: the operator removed a workspace's plan change with `plan-change clear`, under the operator's fixed id with `by` cli and the state it was in (`state`), and `paid_handled` 1 when it was cleared with `--paid-handled` after a payment for the change was refunded or credited. An admin action |
| `idea_approved` | On a site that runs the ideas board (`IDEAS_BOARD=on`): the admin made a waiting or declined idea public; the subject is the idea, there is no workspace, and the detail has the state before and after and `reason_cleared` 1 when a decline reason was cleared, such as `{"state_before":"waiting","state_after":"public","reason_cleared":0,"actor":"alex"}`. An admin action |
| `idea_declined` | The same board: the admin declined an idea, or changed a declined idea's reason; the detail has the states, `reason_changed` and `reason` (1 when it has one). The reason's text before and after is in the database's `idea_change` table, under this row's id, never in the record; the audit trim deletes those rows with this one. An admin action |
| `idea_hidden` | The same board: the admin hid a public idea (`state_before` public, `state_after` hidden). Nothing is deleted. An admin action |
| `idea_unhidden` | The same board: the admin showed a hidden idea again. An admin action |
| `idea_edited` | The same board: the admin changed an idea's title, description or area; the detail has the area before and after and `title_changed` and `body_changed` (1 when that text changed). The text before and after is in the `idea_change` table, under this row's id; the audit trim deletes those rows with this one. An admin action |
| `idea_status_set` | The same board: the admin set an idea's roadmap status and version; the detail has both before and after, such as `{"status_before":"planned","status_after":"shipped","version_before":"1.4","version_after":"1.4","actor":"alex"}` (`null` for no version). An admin action |
| `idea_merged` | The same board: the admin merged an idea into a public one; the detail has the states, `into` (the kept idea's id), `votes_from_merged` (the votes it had, which moved at most one per account) and `repointed` (ideas merged into it before, now pointing at the kept one). An admin action |
| `billing_answer_refused` | On a site with billing: an answer of Stripe was refused for its shape; the detail names the call and the field, such as `{"call":"checkout_create","field":"client_secret"}`, never the value. A signed notice refused for its shape (`"call":"notice"`) also says what kind it was, when given in the expected shape: its `type`, top-level `object` and `api_version` (written with '.' and '-' as '_', the version after `v_`) and `has_data`, `has_related_object`, `has_context` for the top-level keys it has; never anything from inside it. It is counted in the admin's billing problems: report it, the site may need an update |
| `storage_mail_sent` | A low storage mail was taken by the mail server: the workspace used 80% of its allowance (`{"stage":80}`) or all of it (`{"stage":100}`); the subject is the workspace's account it went to. No address, name or size is recorded |
| `storage_mail_claim_cleared` | The admin cleared a workspace's unconfirmed low storage mail claims with `storage-sweep --clear-claim`, so the next check or sweep sends that mail again if it is still due; the detail counts the claims cleared |
| `mail_not_sent` | A mail the person was told was on its way was not taken by the mail server: the detail names the mail and the mail server's word, such as `{"mail":"signin_link","reason":"timeout"}`. The mail is `signin_link` (the account and subject are the account), `email_change_link` (the account that asked), `email_change_notice` (the account whose address changed; the change stands) or `viewer_link` (the subject is the viewer code); the reason is `connect`, `tls`, `auth`, `refused`, `timeout` or `failed`. No address is recorded, and the mail is not tried again: the person asks again |
| `credit_line_changed` | The account switched its workspace's credit line ("Made with Mythicshot" under its tours and on its image and clip pages) off, or on again, on the Settings page: written only when the stored switch changed. The row holds the account, the workspace and the new value of the switch, `{"hidden":1}` (off) or `{"hidden":0}` (on again), nothing more |
| `brand_changed` | The account changed where its workspace's logo leads or its colour choice on the Settings page ("Your brand on shared pages"): written only when a stored value changed. The row holds the account and the workspace, nothing more |
| `brand_logo_set` | The account sent its workspace's logo, or replaced it, on the Settings page. The row holds the account and the workspace, nothing more: never the picture, its name or its key |
| `brand_logo_removed` | The account removed its workspace's logo on the Settings page: the row stopped naming it first, then its file was deleted (a file that could not be deleted is left as an orphan, counted by nothing, and logged with the workspace's id). The row holds the account and the workspace, nothing more. Going back to 0.1.87 or earlier and deleting an account there leaves that account's logo file under `brand/` in the private store: that version does not know it; delete it by hand, or delete the account after going forward again |
| `brand_stamp_changed` | The account changed its workspace's own stamp on the Settings page ("Your own stamp"): "No stamp" or "Your logo", its corner, or its shape ("Pill" or "Rectangle"); written only when a stored value changed. The row holds the account and the workspace, nothing more |
| `direct_put_unreadable` | The upload clean-up, or a workspace's removal, met a row of upload addresses whose stored file name does not match its own fields (only a hand-written change to the database can make one), deleted it and removed no file for it. The row holds the workspace, the deleted row's id and the stored file name, so the file can be found in the bucket and removed by hand |
| `data_exported` | The account started a download of all its workspace's data (Account, Download all my data): written when the download's one-use address is first opened, before anything is read |
| `billing_risk` | On a site with billing: a refund, a dispute or an early fraud warning on this workspace's customer (`{"kind":"refund"}`, `dispute` or `fraud_warning`); the subscription was read back from Stripe after it |
| `audit_trimmed` | The audit trim (`audit-trim` with `AUDIT_TRIM=on`) deleted rows older than `AUDIT_KEEP_DAYS` days (admin actions, the rows the Admin page's admin filter shows, older than `AUDIT_ADMIN_KEEP_DAYS`: the billing sweep's own rows of the same events, `by` billing_sweep, are not admin actions and are kept for `AUDIT_KEEP_DAYS`); the detail counts them and gives both periods, such as `{"rows":1203,"keep_days":365,"admin_keep_days":2555}`. No workspace is set |
| `warning_cycle_restarted` | The billing sweep started a cycle of warnings over because the newest day it named passed more than 14 days ago without the removal; the detail has the clock (`content` or `dormant`), that day (`named`), the warnings it deleted (`warnings_cleared`) and `reason` (`stale`) |
| `content_mark_cleared` | The billing sweep forgot a content-removed mark that no longer counts: the workspace subscribed, was given a plan for free, or has an allowance set by hand since (whatever its subscription's state); the detail has the mark's time (`mark`), the dormant and content warnings it deleted with it, and `reason` (`subscribed`, `plan` or `allowance`) |
| `terms_published` | A version of the site's terms was published with `terms publish`; the subject is the version, the account the operator's fixed id, and the detail `{"by":"cli"}` |
| `safety_copy_forgotten` | The operator ran `monitor --forget-safety-copy`; under the operator's fixed id, `{"by":"cli"}` |
| `buckets_checked` | The operator ran `r2-check`, which writes and deletes probe files in both buckets; the detail says whether it passed, such as `{"by":"cli","passed":1}` |
| `files_copied` | The operator ran `files-copy` without `--dry-run`; the detail gives the direction and the counts, and `remove_extra` 1 when files at the destination were deleted, such as `{"by":"cli","from":"disk","to":"r2","copied":12,"removed":0,"failed":0,"remove_extra":0}` |
| `mail_check_sent` | The operator ran `mail-check --send-to`; the detail says whether the mail server took the test mail (`taken` 1 or 0), never the address |
| `audit_hold_on` | The operator put the workspace's audit rows on hold with `audit-hold --workspace <id> on`: the trim deletes none of them until the hold is taken off |
| `audit_hold_off` | The operator took the workspace's hold off with `audit-hold --workspace <id> off`; the detail gives how many days it lasted, such as `{"days":40}` |
| `job_schedule_changed` | The admin changed how often a scheduled job runs, or when, on the Admin page's Scheduled jobs card. The row holds the admin's account and, as the detail, the job and its numbers before and after and the admin's username at that moment, such as `{"job":"billing_sweep","on":1,"every_minutes":720,"at_minute":600,"was_every_minutes":1440,"was_at_minute":555,"actor":"alex"}` (minutes; `at_minute` counts from midnight UTC). No workspace is set |
| `job_paused` | The admin turned a scheduled job off on the Scheduled jobs card; the detail as for `job_schedule_changed`. A paused job does no work until it is turned on: a paused billing sweep sends no warning and removes nothing |
| `job_resumed` | The admin turned a paused scheduled job on again; the detail as for `job_schedule_changed` |
| `job_run_queued` | The admin pressed Run now for a scheduled job; the detail names the job and the admin's username at that moment, such as `{"job":"storage_sweep","actor":"alex"}`. The next tick runs it |
| `job_trial_queued` | The admin asked for a trial run of a scheduled job, which changes nothing; the detail names the job and the admin's username at that moment, as for `job_run_queued`. The next tick runs it and records what it would do |
| `jobs_started` | The admin pressed Start on the Scheduled jobs card, once a timer had ticked: from then on the tick runs the scheduled jobs and the separate commands no longer do. The admin's account, and the detail the admin's username at that moment, such as `{"actor":"alex"}` |
| `jobs_stopped` | The operator ran `jobs-stop`, the way back from Start: the tick only notes that it ran and the separate commands run their jobs again. Recorded under the operator's fixed id (all zeros), no detail |

The counts `warnings_cleared` and `dormant_cleared` in an admin's edit (`allowance_set`, `plan_granted`, `trial_end_set`, `account_enabled`, `account_removal_undone`) are recorded only when above 0; the billing sweep's own rows (`content_mark_cleared`, `warning_cycle_restarted`) always record theirs, 0 too.

Who acted, in the viewer, the CSV file and `audit --admin`: for an admin's action (the rows that record `actor`) the admin's username at that moment and whether an admin did it, as the row records it; for every other row of an account, its username now, not at the time, and the admin column empty, since the row does not say.

A row of the audit record never changes once written: migration 0050 adds a trigger that refuses any change of a row (the audit trim's deletes stay possible, and each trim run is recorded).

Migration 0050 numbers the whole audit table in one statement (the `seq` of every row, in the order of `at` and `id`) and then builds four indexes on it. On Node this runs at the app's start, before it answers. On D1 it runs as one migration with `wrangler d1 migrations apply`; how long it takes there for a large table has not been measured. Before applying it to a site whose audit table is large, take a backup (`wrangler d1 export`), apply it at a quiet time, and if D1 refuses it for its size, keep the backup and ask before trimming anything: the migration changes no row but the new number.

## Troubleshooting by symptom

| Symptom | Likely cause | What to do |
|---|---|---|
| The app log says `client address: requests come from a private or local address, which is how a proxy in front of the app looks; set CLIENT_ADDRESS_HEADER to the header your proxy writes the visitor's address in, or the limits per network (signing in, connecting the app) cannot tell visitors apart` | Caddy hands requests to the app from the stack's private network, so the app sees Caddy's address, not the visitor's, and the limits per network on signing in and on connecting Mythicshot cannot tell visitors apart | Add `CLIENT_ADDRESS_HEADER=` with the name of the header the proxy in front writes the visitor's address in to `.env`, then run `sudo bash install.sh` again. **Unconfirmed:** which header that is on your route; set only one your own proxy writes on every request, or a visitor could choose the address. Without it the site still works, and only that limit is not applied. |
| `ERROR: this needs root` | Run without `sudo` | Run `sudo bash install.sh`. |
| `ERROR: this system is ... Use --force to try anyway.` | Not Debian 13 or 12 | Use Debian 13. `--force` tries anyway, untested. |
| `Docker is installed as a snap` | A snap of Docker cannot use `/opt/demo-platform` | Remove the snap (its images and containers go with it) and run the script again. |
| `these packages conflict with Docker's own` | Debian's own Docker packages are installed | Remove the packages it names, as Docker's page says, and run again. |
| `Docker Compose ... is too old` | Compose older than 2.20.0 | Update Docker from Docker's apt repository. |
| `Docker is installed but its daemon does not answer` | The Docker service is stopped | `sudo systemctl start docker`, then run again. |
| `the app image demo-platform:latest is not on this server` | The image was not loaded | Load it with `sudo docker load -i demo-platform.tar` ([step 4](#4-build-the-app-image-and-copy-it-to-the-server)). |
| `another program is listening on the ports above` | Another web server holds port 80 or 443 | Stop it or move it to other ports, then run again. |
| `does not resolve yet` or `is not an address of this server` | The DNS record is missing, wrong or not visible yet | Fix the record ([step 2](#2-create-the-dns-record)). The install goes on and the certificate follows. |
| `another run of this script is in progress` | Two runs at once | Wait for the other run to finish. |
| `the data folder ... recorded in .env is missing` | The disk holding it is not mounted, or it was deleted | Mount it. To start over with an empty platform, move `.env` aside as in [step 11](#11-uninstall). |
| `the platform did not start` | The app or Caddy failed to start | The script prints the app's last log lines. From a root shell in `/opt/demo-platform`, `docker compose logs app` shows more. |
| The app log says `data folder /data is missing or not writable` | The data folder is not owned by id 1001 | `sudo chown -R 1001:1001 /opt/demo-platform/data`, then `sudo bash install.sh`. |
| The browser shows a certificate error | Caddy has no certificate yet | Check [step 6](#6-the-https-certificate). |
| `/setup` shows `{"error":"not_found"}` | Setup is already finished, or the code is missing or too short | If nobody holds the token, see [If the token was lost](#if-the-token-was-lost-before-anyone-saved-it). |
| "That setup code isn't right." | The code typed differs from `SETUP_CODE` | Read it again with `grep '^SETUP_CODE=' .env` ([step 7](#the-setup-code)). |
| "This site has already been set up." | Someone finished setup first, possibly in another tab | If nobody holds the token, see [If the token was lost](#if-the-token-was-lost-before-anyone-saved-it). |
| "Something went wrong. Try again." on a setup step | The page's address differs from the one the browser sent, or the server failed | Open the wizard on `https://tours.example.com/setup` itself, not through another address. |
| Mythicshot's Test connection fails | Wrong address or token, or no certificate yet | Check the address is `https://tours.example.com`, then the token, then [step 6](#6-the-https-certificate). |
| `this install is in direct mode` or `this install is in tunnel mode` | `--tunnel` or `--direct` was given against the route recorded in `.env` | Leave the option out, or switch by hand: [Switch between the direct and the tunnel route](#switch-between-the-direct-and-the-tunnel-route). |
| `the running stack was written for` the other mode | `.env` was edited to the other route while the stack runs | Put `.env` back as it was, run `sudo bash install.sh uninstall`, make the edit again, then run `sudo bash install.sh`. |
| `that is not a tunnel token` | What was pasted is not one word starting with `eyJ` | Copy the token again, to its very end ([Create the tunnel and copy its token](#create-the-tunnel-and-copy-its-token)). |
| Tunnel route: `cloudflared could not read the token`, after its log line `Provided Tunnel token is not valid.` | The token has the right shape but is cut off or altered | Copy it again from the dashboard. If the tunnel has never connected, run `sudo bash install.sh` again: it asks for the token again ([If the tunnel does not connect](#if-the-tunnel-does-not-connect)). On an install that worked before, run `sudo bash install.sh install --new-token`. |
| Tunnel route: `Cloudflare refused the tunnel's registration` | The tunnel was deleted, or its token was refreshed after you copied it | Copy the current token from the tunnel's page, then as in the row above: run the script again, with `--new-token` if the install worked before. |
| `what was pasted had more than one line` | The token was copied with a line break in it | Paste it as one line. Nothing of the paste was kept or shown. |
| `--new-token is for an install in tunnel mode` | `--new-token` on a direct install | Leave the option out. Nothing was changed. |
| `nothing is installed on this machine` | `--new-token` on a server that has no install | Nothing was changed. Install first: `sudo bash install.sh install --tunnel`. |
| `the new token was not saved` | With `--new-token`, the tunnel did not connect on the new token, or the run was stopped before it had | The site is started again on the previous token, which is still in `.env`; it was out of reach while the new one was tried. Copy the current token from the tunnel's page and run `sudo bash install.sh install --new-token` again ([The tunnel token](#the-tunnel-token)). |
| `this install is still not finished`, at the end of `update` | The tunnel had never connected when the platform was installed | Run `sudo bash install.sh install`: it asks for the token again and prints the setup code once the tunnel connects ([If the tunnel does not connect](#if-the-tunnel-does-not-connect)). |
| Tunnel route: `cloudflared could not reach Cloudflare` | Outbound port 7844 or DNS is blocked on the server's network | Allow outbound TCP and UDP port 7844 ([What to have ready for the tunnel](#what-to-have-ready-for-the-tunnel)), then run again. |
| Tunnel route: the tunnel is `healthy` but the address shows a Cloudflare error page | The tunnel has no published application for the hostname, or its service URL is wrong | Check the route: hostname `tours.example.com`, service URL `http://caddy:80` ([Add the published application](#add-the-published-application)). |
| Tunnel route: the address shows an empty page | The hostname of the published application differs from `DOMAIN` in `.env` or, for the second of two addresses, from `APP_DOMAIN` | Make the two the same: change the route's hostname in the dashboard to the one in `.env`. |
| `this install's .env does not hold APP_DOMAIN=app.example.com` | `--app-domain=<name>` was given on an existing install, whose `.env` the script never rewrites | Nothing was changed. Add the line by hand: [On an install that has one address today](#on-an-install-that-has-one-address-today). |
| `has an APP_DOMAIN that is not a valid host name or is the same as DOMAIN` | The `APP_DOMAIN` line in `.env` is mistyped, or names the tours address | Nothing was changed. Correct the line, or remove it for one address, then run `sudo bash install.sh`. |
| A warning that `.env` has a `TOURS_HOST` or `APP_HOST` line | The line was added by hand; on this route it has no effect | Remove it. The second address is the `APP_DOMAIN` line only ([Two addresses](#two-addresses)). |
| `the Caddyfile here was written for` one address, or for two addresses, at the start of `update` | `.env` and the Caddyfile disagree about the second address, and `update` writes no file | Nothing was changed. Run `sudo bash install.sh install`. |
| `the Caddyfile here does not answer for that name`, at the start of `update` | `.env` holds an `IMG_HOST` that the Caddyfile does not answer for, and `update` writes no file | Nothing was changed. See [A third address for images and clips](#a-third-address-for-images-and-clips), then run `sudo bash install.sh install`. |
| A warning that `the Caddyfile here answers for a third name`, from `update` or `status` | The Caddyfile has a third name that `.env` does not hold as `IMG_HOST`: added by hand, or left after the line was removed | Nothing to fix for the site to work: the app does not answer for that name, and `update` goes on. To remove it, run `sudo bash install.sh install`; to use it as the img address, add the `IMG_HOST` line first. |
| `Docker Compose could not be asked which IMG_HOST it gives the app` | `.env` mentions `IMG_HOST`, and `docker compose config` failed | Nothing was started. The message names the command that shows why; fix that, then run `update` again. |
| `Docker Compose hands the app another IMG_HOST than` | The `IMG_HOST` line has `export` in front, blanks before it or around the `=` | Nothing was changed. Write it as `IMG_HOST=img.example.com` at the start of the line, then run `sudo bash install.sh install`. |
| After an `install` run that was stopped (Ctrl-C, a lost SSH connection) once it had written the Caddyfile, a name it added or removed is still answered the old way | The new Caddyfile is on disk, but Caddy was not restarted to read it, and a later run finds the file up to date and does not restart Caddy either | From a root shell in `/opt/demo-platform`, run `docker compose restart caddy`. |
| `the platform running here is older than two addresses` | The app image is from before two addresses, or the `Host` header is changed on the way | See [The check of both addresses](#the-check-of-both-addresses). |
| `the platform does not see it as its` tours or app address | An address reaches the platform under the other name | See [The check of both addresses](#the-check-of-both-addresses). |
| With two addresses, `/setup` on the app address shows `{"error":"not_found"}` | The setup wizard is on the tours address only | Open `https://tours.example.com/setup`. |
| The log says `email: the hourly limit of email-change mails was reached; no email-change link was sent` | The site mailed 30 email-change links in this hour | Nothing to fix: the next hour sends again. The person asks for the change again then. |
| The log says `email: an email-change link could not be made; none was sent` | Writing the change to the database failed, so no link was mailed | Read the log lines around it for the database's trouble, then let the person ask again. |
| The log says `email: mail is off, so no notice of an email change was sent` | Mail was switched off between the request and the confirm, so the old address was not told | Switch mail on again ([Mail](#mail)); tell the account's owner yourself if it matters. |

## Pages this runbook relies on

- [Debian releases](https://www.debian.org/releases/), for the current stable and oldstable releases.
- [Install Docker Engine on Debian](https://docs.docker.com/engine/install/debian/), for the supported releases, the apt repository, the conflicting packages, the firewall warning and uninstalling.
- [docker image save](https://docs.docker.com/reference/cli/docker/image/save/) and [docker image load](https://docs.docker.com/reference/cli/docker/image/load/), for moving the image as a file.
- [docker buildx build](https://docs.docker.com/reference/cli/docker/buildx/build/), for building for another architecture.
- [docker compose down](https://docs.docker.com/reference/cli/docker/compose/down/), for what uninstall removes.
- [Caddy: Automatic HTTPS](https://caddyserver.com/docs/automatic-https), for what the certificate needs and how failures are retried.
- [Cloudflare: Create a tunnel (dashboard)](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/), for creating the tunnel, the installation command that holds the token, and adding a published application with its service URL.
- [Cloudflare: Tunnel permissions](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/remote-tunnel-permissions/), for what the token allows, where the dashboard shows it again and what refreshing it does.
- [Cloudflare: Run parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/run-parameters/), for the token's environment variable, `--no-autoupdate` and `--metrics`.
- [Cloudflare: Origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/origin-parameters/), for the HTTP Host Header setting and its empty default.
- [Cloudflare: Tunnel with firewall](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/), for outbound port 7844 and needing no inbound port.
- [Cloudflare: Tunnel availability](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/), for how requests are shared between two copies of one tunnel.
- [Cloudflare: DNS records for tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/), for creating the hostname's record by hand.
- [Cloudflare: HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/), for the forwarded headers Cloudflare sets and which of them it overwrites.

The script itself is [deploy/install.sh](../deploy/install.sh), and the stack it writes is [deploy/docker-compose.yml](../deploy/docker-compose.yml) with [deploy/caddy/Caddyfile](../deploy/caddy/Caddyfile) on the direct route, or [deploy/tunnel/docker-compose.yml](../deploy/tunnel/docker-compose.yml) with [deploy/tunnel/caddy/Caddyfile](../deploy/tunnel/caddy/Caddyfile) on the tunnel route. With two addresses the Caddyfile is [deploy/caddy/Caddyfile.two](../deploy/caddy/Caddyfile.two) or [deploy/tunnel/caddy/Caddyfile.two](../deploy/tunnel/caddy/Caddyfile.two) instead.
