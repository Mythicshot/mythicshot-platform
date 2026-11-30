// Writing straight to the private store (Plan 7a, card U2): what both targets' DirectStore share,
// with no platform API, so the same rules hold on Node and in a Worker.
//
// - directPresign: a signed upload address (src/presign.ts) where a route decides only the key,
//   the byte count, the SHA-256 and the content type, and everything else is fixed here: the
//   private bucket and no other, the claimed step and part key patterns (src/object-keys.ts),
//   at most PART_BYTES, the four content types a step or a part may have (a step's must be its
//   key's), 120 seconds, and the server's own clock.
// - landedVerdict: whether what landed is what was declared, from one look at it (inspect).
// - labelsOf: the labels an S3 answer's headers carry, for the Node adapter.
// - directSettings: the Worker's four signing settings, checked.
//
// Nothing here logs, and nothing it throws names a value: the secret goes only into the signing
// (presignPut), through reveal().
import { PART_BYTES } from "./limits.ts";
import { CLAIMED_STEP_KEY, PART_KEY, claimedStepType } from "./object-keys.ts";
import type { DirectPut, DirectPutArgs, Inspected, StoredLabel } from "./ports.ts";
import { PresignError, presignPut, type PresignCredentials } from "./presign.ts";

/** How long an upload address lives, in seconds. */
export const DIRECT_LIFETIME_SECONDS = 120;
/** The most bytes one direct write may declare: a part's length, which is also a step picture's most (STEP_IMAGE_RULE). */
export const DIRECT_MAX_BYTES = PART_BYTES;
/** The content types a direct write may declare: a step's two, and those of an item's parts (src/media.ts). */
export const DIRECT_CONTENT_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "video/mp4"];
/** The only keys a direct write, look or removal may name. */
export const DIRECT_KEY_PATTERNS: readonly RegExp[] = [CLAIMED_STEP_KEY, PART_KEY];
/**
 * The storage calls one look is counted as in the call budget: one ranged read, and on the Worker
 * one look at the head more when that read fails, which only an empty object should make it do
 * (src/cloudflare/files.ts). Counted at the most, so the budget never underestimates it.
 */
export const DIRECT_INSPECT_CALLS = 2;
/** The most first bytes one look reads. */
export const MAX_INSPECT_BYTES = 65_536;
/** Every label, in the order Inspected.labels lists them. */
export const STORED_LABELS: readonly StoredLabel[] = ["cache-control", "content-encoding", "content-disposition", "content-language", "expires", "metadata"];

/** Where a target signs: its key pair, its account and its private bucket. */
export type DirectSigning = { credentials: PresignCredentials; accountId: string; bucket: string };

/** True for a key a direct write, look or removal may name. */
export function isDirectKey(key: unknown): key is string {
  return typeof key === "string" && DIRECT_KEY_PATTERNS.some((p) => p.test(key));
}

/** Throws Error("direct: bad key") for any other key; never names it. */
export function checkDirectKey(key: unknown): asserts key is string {
  if (!isDirectKey(key)) throw new Error("direct: bad key");
}

/** Throws Error("direct: bad length") unless 1 to MAX_INSPECT_BYTES. */
export function checkWantBytes(wantBytes: unknown): asserts wantBytes is number {
  if (typeof wantBytes !== "number" || !Number.isInteger(wantBytes) || wantBytes < 1 || wantBytes > MAX_INSPECT_BYTES) throw new Error("direct: bad length");
}

/**
 * An address for one write of exactly what the route declared, at `now` (the server's own clock).
 * Only the four fields of `args` are read. Throws PresignError only.
 */
export async function directPresign(signing: DirectSigning, args: DirectPutArgs, now: number): Promise<DirectPut> {
  const { key, bytes, sha256, contentType } = args;
  // A step's type is its key's: a .png key never takes a JPEG, and the other way round.
  const stepType = typeof key === "string" ? claimedStepType(key) : null;
  if (stepType !== null && contentType !== (stepType === "png" ? "image/png" : "image/jpeg")) throw new PresignError("contentType");
  // The declared SHA-256 is hex only here: a route passes what the client declared, as text.
  if (typeof sha256 !== "string") throw new PresignError("sha256");
  const signed = await presignPut({
    credentials: signing.credentials,
    accountId: signing.accountId,
    bucket: signing.bucket,
    allowedBuckets: [signing.bucket],
    key,
    allowedKeys: DIRECT_KEY_PATTERNS,
    bytes,
    maxBytes: DIRECT_MAX_BYTES,
    sha256,
    contentType,
    allowedContentTypes: DIRECT_CONTENT_TYPES,
    expiresIn: DIRECT_LIFETIME_SECONDS,
    now,
  });
  return { url: signed.url, headers: { ...signed.headers }, expiresAt: signed.expiresAt };
}

/** Why what landed is not what was declared, or "ok". */
export type LandedVerdict = "ok" | "missing" | "wrong_size" | "checksum" | "labelled";

/**
 * Whether the object found is the one declared: it exists, has the declared size, carries no
 * label, and the store's checksum is the declared SHA-256. A store that gave no checksum is
 * "checksum": the content is then not confirmed, so it is not taken. The picture check of the
 * first bytes is the route's, not this.
 */
// The checksum is compared plainly, not in constant time: neither the declared SHA-256 (the
// client's own) nor the stored one is a secret, so its timing tells nobody anything.
export function landedVerdict(inspected: Inspected | null, declared: { bytes: number; sha256: string }): LandedVerdict {
  if (inspected === null) return "missing";
  if (inspected.size !== declared.bytes) return "wrong_size";
  if (inspected.labels.length > 0) return "labelled";
  const want = typeof declared.sha256 === "string" ? declared.sha256.toLowerCase() : "";
  if (inspected.sha256 === null || !/^[0-9a-f]{64}$/.test(want) || inspected.sha256 !== want) return "checksum";
  return "ok";
}

/** 32 bytes as 64 lower-case hex characters. */
export function hexOf(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A base64 SHA-256 (as x-amz-checksum-sha256 carries it) as hex, or null when it is not one. */
export function sha256HexOfBase64(value: string | null): string | null {
  if (value === null || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return null;
  let raw: string;
  try {
    raw = atob(value);
  } catch {
    return null;
  }
  if (raw.length !== 32) return null;
  return hexOf(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
}

/** The labels an S3 answer's headers carry. `names` is every header name of the answer, in lower case. */
export function labelsOf(get: (name: string) => string | null, names: Iterable<string>): StoredLabel[] {
  const found = new Set<StoredLabel>();
  for (const label of STORED_LABELS) if (label !== "metadata" && get(label) !== null) found.add(label);
  for (const name of names) if (name.toLowerCase().startsWith("x-amz-meta-")) found.add("metadata");
  return STORED_LABELS.filter((l) => found.has(l));
}

// ---------------------------------------------------------------------------------------------
// The Worker's signing settings.

/** The Worker's four signing settings, by name: the account and the bucket as vars, the key pair as secrets. */
export const DIRECT_SETTING_NAMES = ["R2_ACCOUNT_ID", "R2_PRIVATE_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;
type DirectSettingName = (typeof DIRECT_SETTING_NAMES)[number];

/** A secret that never prints: JSON and String() give "[hidden]"; only the signer reads it, through reveal(). */
export class HiddenSecret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toJSON(): string {
    return "[hidden]";
  }
  toString(): string {
    return "[hidden]";
  }
}

const SHAPES: Record<DirectSettingName, (v: string) => boolean> = {
  R2_ACCOUNT_ID: (v) => /^[0-9a-f]{32}$/.test(v),
  R2_PRIVATE_BUCKET: (v) => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v),
  R2_ACCESS_KEY_ID: (v) => /^[A-Za-z0-9]{16,128}$/.test(v),
  R2_SECRET_ACCESS_KEY: (v) => v.length <= 256 && /^[\x21-\x7e]+$/.test(v),
};

/**
 * The Worker's signing settings from its env: all four, each of its shape, or none. None (all
 * unset or empty) is { ok: true, signing: null }, the default: the Worker then has no
 * DirectStore and nothing changes. Some but not all, or one of the wrong shape, is a problem:
 * one fixed line that names settings and never a value, and no DirectStore either.
 */
export function directSettings(env: Partial<Record<DirectSettingName, unknown>>): { ok: true; signing: DirectSigning | null } | { ok: false; problem: string } {
  const values: Partial<Record<DirectSettingName, string>> = {};
  for (const name of DIRECT_SETTING_NAMES) {
    const v = env[name];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, problem: `direct uploads: ${name} cannot be used, so uploads go through the server. Fix it, or remove all four of ${DIRECT_SETTING_NAMES.join(", ")}.` };
    const text = v.trim();
    if (text === "") continue;
    if (!SHAPES[name](text)) return { ok: false, problem: `direct uploads: ${name} cannot be used, so uploads go through the server. Fix it, or remove all four of ${DIRECT_SETTING_NAMES.join(", ")}.` };
    values[name] = text;
  }
  const missing = DIRECT_SETTING_NAMES.filter((n) => values[n] === undefined);
  if (missing.length === DIRECT_SETTING_NAMES.length) return { ok: true, signing: null };
  if (missing.length > 0) return { ok: false, problem: `direct uploads: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing, so uploads go through the server. Set all four, or none.` };
  return {
    ok: true,
    signing: {
      credentials: { accessKeyId: values.R2_ACCESS_KEY_ID!, secret: new HiddenSecret(values.R2_SECRET_ACCESS_KEY!) },
      accountId: values.R2_ACCOUNT_ID!,
      bucket: values.R2_PRIVATE_BUCKET!,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The switch.

/** The site setting that lets a site hand out upload addresses at all: exactly `on`. */
export const DIRECT_UPLOADS_SETTING = "DIRECT_UPLOADS";

/** The one line for a DIRECT_UPLOADS that is neither on nor off. It never repeats the value. */
export const DIRECT_UPLOADS_PROBLEM = `direct uploads: ${DIRECT_UPLOADS_SETTING} is neither on nor off, so they stay off and every part goes through the server.`;

/**
 * DIRECT_UPLOADS: on only when it is exactly `on`. Unset, empty or `off` is off and says nothing;
 * anything else is off too, with the one fixed line (`problem`), never on. It never stops a site.
 * On also needs a store that can sign (deps.direct): directUploadsOn.
 */
export function directUploadsSetting(raw: unknown): { on: boolean; problem: string | null } {
  if (raw === undefined || raw === null || raw === "" || raw === "off") return { on: false, problem: null };
  if (raw === "on") return { on: true, problem: null };
  return { on: false, problem: DIRECT_UPLOADS_PROBLEM };
}

/** Whether this isolate has said the line for a DIRECT_UPLOADS that is neither on nor off. */
let switchSaid = false;

/** The Worker's DIRECT_UPLOADS var (directUploadsSetting): true only for exactly `on`; any other value but unset, empty or off says its one line, once per isolate. */
export function directUploadsFromWorkerEnv(env: { DIRECT_UPLOADS?: unknown }): boolean {
  const read = directUploadsSetting(env.DIRECT_UPLOADS);
  if (read.problem !== null && !switchSaid) {
    switchSaid = true;
    console.error(read.problem);
  }
  return read.on;
}
