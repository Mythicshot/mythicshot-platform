// The two settings of the ideas board (Plan 22, src/ideas.ts): IDEAS_BOARD, whether this install runs the board,
// and IDEAS_URL, where other installs' dashboards link to. Pure, and apart from the board's routes, so the targets'
// settings code and the session's answer read them without the board's module.
import { httpsAddressFrom } from "./https-address.ts";

/** The one line for an IDEAS_BOARD that is neither `on` nor `off`. It names the setting and never repeats the value. */
export const IDEAS_BOARD_UNUSABLE = "ideas board: off, because IDEAS_BOARD is neither on nor off. The site runs without the board.";

/**
 * IDEAS_BOARD: only the exact text `on` switches the board on. Unset, empty and `off` are off and say nothing;
 * anything else is off too, never on, with IDEAS_BOARD_UNUSABLE as the line to write. It never stops the start.
 */
export function ideasBoardSetting(raw: unknown): { on: boolean; problem: string | null } {
  if (raw === "on") return { on: true, problem: null };
  if (raw === undefined || raw === null || raw === "" || raw === "off") return { on: false, problem: null };
  return { on: false, problem: IDEAS_BOARD_UNUSABLE };
}

/** Where the link to the board leads when IDEAS_URL is not set: the product's own board. */
export const IDEAS_URL_DEFAULT = "https://app.mythicshot.com/ideas";

/** The longest IDEAS_URL used, in characters. */
export const IDEAS_URL_MAX = 300;

/** The one line for an IDEAS_URL that cannot be used. It names the setting and never repeats the value. */
export const IDEAS_URL_UNUSABLE = "ideas link: off, because IDEAS_URL is not a usable https address or off. The site runs; the dashboard shows no link to the ideas board.";

/**
 * IDEAS_URL: where the dashboard's link to the ideas board leads. Unset or empty (spaces only included), as every
 * setting of this app reads empty as not set (the Docker stack passes each one it names as empty when .env has no
 * line for it): `url` IDEAS_URL_DEFAULT, `set` false. Exactly `off`: no link (`url` null). A strict https address of
 * at most IDEAS_URL_MAX characters (httpsAddressFrom, as DOWNLOAD_URL): that address, as URL writes it. Anything
 * else: no link, and `problem` is the one fixed line for the target to write. It never stops the start.
 */
export function ideasUrlSetting(raw: unknown): { url: string | null; set: boolean; problem: string | null } {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return { url: IDEAS_URL_DEFAULT, set: false, problem: null };
  if (raw === "off") return { url: null, set: true, problem: null };
  const url = httpsAddressFrom(raw, { maxChars: IDEAS_URL_MAX, strict: true });
  return url === null ? { url: null, set: true, problem: IDEAS_URL_UNUSABLE } : { url, set: true, problem: null };
}

/**
 * The config's key for IDEAS_URL (config.ideasUrl): none while the setting is not set (the default link), null for no
 * link, else the address.
 */
export function ideasUrlConfig(raw: unknown): { ideasUrl?: string | null } {
  const read = ideasUrlSetting(raw);
  return read.set ? { ideasUrl: read.url } : {};
}

/** The link the dashboard shows for the config: the default board unless the config names another address, or null for none. */
export function ideasLinkOf(config: { ideasUrl?: string | null }): string | null {
  if (config.ideasUrl === undefined) return IDEAS_URL_DEFAULT;
  if (config.ideasUrl === null) return null;
  return ideasUrlSetting(config.ideasUrl).url;
}
