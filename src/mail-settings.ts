// The mail settings, read the same way on both targets: MAIL_MODE, MAIL_FROM and the mail
// server's SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASSWORD, with the address for links from
// the site's own settings. Pure: no network, no log. The Node target (src/node/config.ts) and
// the Worker (src/cloudflare/mail.ts) each make their mailer from what this gives, and say
// its one line at their start; no line ever holds a value.
import { parseEmail } from "./accounts.ts";
import { normaliseHost } from "./hosts.ts";
import { linkOrigin } from "./mail.ts";
import type { Config } from "./ports.ts";
import type { SmtpSettings } from "./smtp-core.ts";

/** The mail settings by name, as a target reads them. A value that is not text is one that cannot be used. */
export type MailVars = Partial<Record<"MAIL_MODE" | "MAIL_FROM" | "SMTP_HOST" | "SMTP_PORT" | "SMTP_USER" | "SMTP_PASSWORD" | "SITE_HOST", unknown>>;

/** The four settings of one mail server, by name. */
export type ServerVars = { host: unknown; port: unknown; user: unknown; password: unknown };

/** The line for a mail setting that is missing or cannot be used. It names the setting and never repeats a value. */
export function mailOffBecause(setting: string): string {
  return `mail: off, because ${setting} is missing or not usable. The site runs; sign-in mails are not sent.`;
}

/** The line for mail switched on at a site that has no address to put in a sign-in link. */
export const NO_LINK_HOST = "mail: off, because no address for sign-in links is set. Set APP_HOST and TOURS_HOST, or SITE_HOST.";

/** The port of SMTP over TLS from the first byte, used when SMTP_PORT is not set. */
export const SMTP_TLS_PORT = 465;

// A mailbox sign-in name or password: at least one character, at most 255, none of them a
// control character (a line break or a NUL could end the line or the field it is sent in).
const NO_CONTROL = /^[^\p{Cc}\p{Zl}\p{Zp}]{1,255}$/u;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * One mail server's host, port and sign-in, checked, or which of the four is missing or
 * not usable: `names` are the settings' names, which the answer gives back. The host is a
 * host name or IPv4 address without a port; the port 1 to 65535, SMTP_TLS_PORT when empty;
 * the user and the password one to 255 characters with no control character. The password
 * is taken exactly as written; the other values are trimmed.
 */
export function serverFrom(vars: ServerVars, names: { host: string; port: string; user: string; password: string }): { ok: true; host: string; port: number; user: string; password: string } | { ok: false; setting: string } {
  // No colon at all in what was written: a port belongs in SMTP_PORT, and one the host
  // rule would drop (`:443`) must not end as a quiet connection on the default port.
  const hostText = text(vars.host);
  const host = hostText.includes(":") ? null : normaliseHost(hostText);
  if (host === null) return { ok: false, setting: names.host };

  const portText = text(vars.port);
  const port = portText === "" ? SMTP_TLS_PORT : /^[1-9][0-9]{0,4}$/.test(portText) ? Number(portText) : 0;
  if (port < 1 || port > 65535) return { ok: false, setting: names.port };

  const user = text(vars.user);
  if (!NO_CONTROL.test(user)) return { ok: false, setting: names.user };

  const password = vars.password;
  if (typeof password !== "string" || !NO_CONTROL.test(password)) return { ok: false, setting: names.password };
  return { ok: true, host, port, user, password };
}

/**
 * The SMTP settings from the mail settings, or why mail is off. Never throws. `problem` is
 * the one fixed line to say at the start, null when mail is off by choice; `setting` is the
 * name of the setting that line names, null when mail is on, is off by choice, or is off
 * because no address for links is set at all.
 *
 * MAIL_MODE is `off` (also when unset or empty; nothing else is then read and nothing is
 * said) or `smtp`. For `smtp` every one of these must be usable, or mail stays off:
 * MAIL_FROM, one plain address; the server's four (serverFrom); and an address for sign-in
 * links from `config` (the app address, else SITE_HOST), without which a mail would have no
 * link to carry. The name this site gives the mail server in EHLO is its own link host.
 */
export function smtpSettingsFrom(vars: MailVars, config: Config): { ok: true; settings: SmtpSettings } | { ok: false; problem: string | null; setting: string | null } {
  const off = (problem: string | null, setting: string | null = null) => ({ ok: false as const, problem, setting });
  const bad = (setting: string) => off(mailOffBecause(setting), setting);

  const mode = text(vars.MAIL_MODE).toLowerCase();
  if (mode === "" || mode === "off") return off(null);
  if (mode !== "smtp") return bad("MAIL_MODE");

  const from = parseEmail(vars.MAIL_FROM);
  if (from === null) return bad("MAIL_FROM");

  const server = serverFrom({ host: vars.SMTP_HOST, port: vars.SMTP_PORT, user: vars.SMTP_USER, password: vars.SMTP_PASSWORD }, { host: "SMTP_HOST", port: "SMTP_PORT", user: "SMTP_USER", password: "SMTP_PASSWORD" });
  if (!server.ok) return bad(server.setting);

  // Last: where a sign-in link points. A SITE_HOST that was written but is not a host
  // name is named as the setting to fix; with nothing written the line says what to set.
  const origin = linkOrigin(config);
  if (origin === null) {
    const written = (config.hosts ?? null) === null && text(vars.SITE_HOST) !== "" && normaliseHost(text(vars.SITE_HOST)) === null;
    return written ? bad("SITE_HOST") : off(NO_LINK_HOST);
  }
  // The name this site gives the mail server is its own link host, without a port.
  const helo = origin.replace(/^https?:\/\//, "").split(":")[0];

  return { ok: true, settings: { host: server.host, port: server.port, user: server.user, password: server.password, from, helo } };
}
