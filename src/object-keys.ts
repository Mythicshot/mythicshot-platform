// The names of the two kinds of object a client may one day write straight to the private store
// (Plan 7a, card U2): a tour's draft step picture and a part of a shared item. The names and the
// patterns that match them are built here from the same pieces, so the patterns a signed upload
// address may name (src/direct.ts) cannot drift from the names the routes give. Imports nothing,
// so any file may import it in any order.
//
// - A step: `u/<upload id>/step-NNN.<png|jpg>` (stepKey, today's name), and with a claim of its
//   own `u/<upload id>/step-NNN.<claim>.<png|jpg>` (claimedStepKey), for an upload sent straight
//   to the store: a new claim gives every try its own key, which a write that may never replace
//   an object needs.
// - A part: `m/<item id>/part-NNN.<claim>` (partKey), as src/media.ts names every part today.
// The upload id is newId("up"), the item id newId("med"), a claim 24 lower-case hex characters
// (src/auth.ts, src/media.ts), and NNN the number padded to three digits.

/** A step picture's file type, as src/sniff.ts names it. */
export type StepType = "png" | "jpg";

/** The pieces both the names and the patterns are made of. */
const STEP_PREFIX = "u/";
const STEP_NAME = "/step-";
const PART_PREFIX = "m/";
const PART_NAME = "/part-";
const NUMBER_DIGITS = 3;
const STEP_TYPES: readonly StepType[] = ["png", "jpg"];
/** newId("up"), newId("med") and a claim, as patterns (src/auth.ts: 24 lower-case hex characters). */
const UPLOAD_ID_SOURCE = "up_[0-9a-f]{24}";
const ITEM_ID_SOURCE = "med_[0-9a-f]{24}";
const CLAIM_SOURCE = "[0-9a-f]{24}";
const NUMBER_SOURCE = `[0-9]{${NUMBER_DIGITS}}`;

function number(n: number): string {
  return String(n).padStart(NUMBER_DIGITS, "0");
}

/** A draft step picture's key, as an upload of today names it. */
export function stepKey(uploadId: string, n: number, type: StepType): string {
  return `${STEP_PREFIX}${uploadId.toLowerCase()}${STEP_NAME}${number(n)}.${type}`;
}

/** A draft step picture's key under a claim of its own: what an upload sent straight to the store will name. */
export function claimedStepKey(uploadId: string, n: number, claim: string, type: StepType): string {
  return `${STEP_PREFIX}${uploadId.toLowerCase()}${STEP_NAME}${number(n)}.${claim}.${type}`;
}

/** A part of a shared item, under its claim. */
export function partKey(itemId: string, n: number, claim: string): string {
  return `${PART_PREFIX}${itemId}${PART_NAME}${number(n)}.${claim}`;
}

/** Every key claimedStepKey gives, and nothing else. */
export const CLAIMED_STEP_KEY: RegExp = new RegExp(`^${STEP_PREFIX}${UPLOAD_ID_SOURCE}${STEP_NAME}${NUMBER_SOURCE}\\.${CLAIM_SOURCE}\\.(?:${STEP_TYPES.join("|")})$`);

/** Every key partKey gives, and nothing else. */
export const PART_KEY: RegExp = new RegExp(`^${PART_PREFIX}${ITEM_ID_SOURCE}${PART_NAME}${NUMBER_SOURCE}\\.${CLAIM_SOURCE}$`);

/** The file type a claimed step key names, or null for any other key. */
export function claimedStepType(key: string): StepType | null {
  if (!CLAIMED_STEP_KEY.test(key)) return null;
  return key.endsWith(".png") ? "png" : "jpg";
}

// ---------------------------------------------------------------------------------------------
// The only keys a DirectStore takes (src/ports.ts): minted here, and only here, from a record of
// the caller's own workspace. A route may name no other object to be signed, looked at or removed.

/** The brand of a DirectKey. Never exported: nothing outside this file can name it. */
declare const DIRECT_KEY_BRAND: unique symbol;

/**
 * A key a direct write, look or removal may name: a claimed step key or a part key, made by
 * directStepKey or directPartKey from a record the caller read for its own workspace. It is a
 * string at run time; the brand only stops a plain string, or a key of another kind, from being
 * handed to a DirectStore. No file under src/ but this one may make one (test/node-direct-store.test.ts
 * fences it), and the adapters check the pattern again.
 */
export type DirectKey = string & { readonly [DIRECT_KEY_BRAND]: true };

const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;
const UPLOAD_ID = new RegExp(`^${UPLOAD_ID_SOURCE}$`);
const ITEM_ID = new RegExp(`^${ITEM_ID_SOURCE}$`);
const CLAIM = new RegExp(`^${CLAIM_SOURCE}$`);

/**
 * One step of an upload, as the caller read it. MUST come from a query filtered by the caller's
 * own workspace (`... WHERE upload.id = ? AND upload.workspace_id = ?` with the authenticated
 * workspace), never from a request alone: the key names that upload's object, and a key of
 * another workspace's upload would let one workspace write into another's.
 */
export type WorkspaceStep = { workspaceId: string; uploadId: string; n: number; claim: string; type: StepType };

/** One part of a shared item, as the caller read it. MUST come from a query filtered by the caller's own workspace, as WorkspaceStep. */
export type WorkspacePart = { workspaceId: string; mediaId: string; n: number; claim: string };

function mint(key: string): DirectKey {
  return key as DirectKey;
}

function whole(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 999;
}

/** The key of one claimed step, from a record of the caller's workspace. Throws Error("direct: bad key") for anything that would not be one. */
export function directStepKey(r: WorkspaceStep): DirectKey {
  if (!WORKSPACE_ID.test(r.workspaceId) || !UPLOAD_ID.test(r.uploadId) || !whole(r.n) || !CLAIM.test(r.claim) || !STEP_TYPES.includes(r.type)) throw new Error("direct: bad key");
  const key = claimedStepKey(r.uploadId, r.n, r.claim, r.type);
  if (!CLAIMED_STEP_KEY.test(key)) throw new Error("direct: bad key");
  return mint(key);
}

/** The key of one part, from a record of the caller's workspace. Throws Error("direct: bad key") for anything that would not be one. */
export function directPartKey(r: WorkspacePart): DirectKey {
  if (!WORKSPACE_ID.test(r.workspaceId) || !ITEM_ID.test(r.mediaId) || !whole(r.n) || !CLAIM.test(r.claim)) throw new Error("direct: bad key");
  const key = partKey(r.mediaId, r.n, r.claim);
  if (!PART_KEY.test(key)) throw new Error("direct: bad key");
  return mint(key);
}
