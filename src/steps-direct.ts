// A tour's step pictures sent straight to the private store (Plan 7a, card U5): the client asks for a
// signed address for one step of an open upload, writes the picture to the store itself, and says
// when it is done; the server looks at what landed and takes it as if the step had come through
// PUT /api/v1/uploads/:id/steps/:n (src/uploads.ts). The logo stays on that flow (it is tiny). The
// same switch, store, record, limits and answers as a part of an image or clip (src/media-direct.ts,
// whose helpers this file shares): off unless the site sets DIRECT_UPLOADS=on on a store that can sign.
//
// - POST /api/v1/uploads/:id/steps/:n/address {bytes, sha256}: an address for step n. The checks run
//   in this order: the caller's credential; the upload of its own workspace, open and within its age
//   (the classic send does not look at the age, see below); the step number inside the manifest; the
//   switch; the body and the declared length, which must be the manifest's (the classic send checks the
//   length of the bytes it receives). Then where the step stands, from the upload's own row of it:
//   part_held only for a step that needs nothing more (stored, the classic way or straight to storage,
//   or reused by a replace); busy for a classic send's claim still under way, with the seconds until
//   it goes stale (STALE_CLAIM_MS, the classic takeover's rule); a stale claim, whose send died, is
//   released (its row only: a picture it may have written under the classic key is removed by the
//   commit or the abort). Then one read (putStanding) answers, before anything is charged, an address
//   of the step that still works (busy, with the seconds until it stops) and the limits of three
//   addresses an hour per step and 8 open per upload (address_limit, with the real wait). Then the rate limit of step addresses, and recordPut
//   (src/direct-record.ts), which writes the address's row BEFORE anything is signed, with the
//   manifest's own length and type and a claim of the server's. Billing does not gate it, as it does
//   not gate the classic send of a step (only the create). The address is answered to the caller
//   only: never logged, audited or stored, and never cached.
// - POST /api/v1/uploads/:id/steps/:n/landed {address_id}: under a rate limit (a failed lookup counts
//   too). One report at a time looks at the store (leasePut). The look: one ranged read of the first
//   bytes and the checksum the store kept. It must be there, of the declared size, carry no label,
//   have the declared SHA-256, and pass the same picture check as a classic send (stepImageProblem in
//   src/uploads.ts: type, width and height against the manifest, the 2 MB and 4096-pixel limits),
//   reading the whole picture (never more than its size) when the first bytes cannot tell. A store
//   that gives no checksum is answered direct_unavailable. Anything refused is resolved, its object
//   removed (discardPut). What passes is adopted in ONE batch with the step's own upload_step row,
//   written stored under the address's key with the declared and confirmed SHA-256, exactly what a
//   classic send leaves, so the commit (which takes each step's key and hash from that row), a
//   replace's reuse, the publish, the serving and the abort see no difference. Where the step stands
//   is read first, as for an address: a stored or reused step is part_held (the object goes); a classic
//   claim still under way is busy until it goes stale, and the address stays live; a stale one is
//   released. A classic send that claims the step between the look and the batch wins: the batch
//   fails on that row and nothing is taken; the answer is where the step stands then. An upload that
//   is committed, aborted, swept or past its age has the address resolved at once.
//
// Past its age (UPLOAD_MAX_AGE_MS) an upload answers 404 to both requests, though the classic send still
// takes its steps until the next create sweeps it: a client finishes such an upload the classic way.
//
// Every query is scoped by the caller's workspace; an upload of another workspace answers exactly as
// one that never existed, before anything else is read or counted, and an address id is only ever
// looked up within the caller's own upload. Nothing here reads PUBLIC_IMAGE_BASE or writes to the
// public store. A step's key is new for every address (its claim), so the store never overwrites a
// draft key, and a key no table names is never handed out (recordPut).
import type { Hono } from "hono";
import { requireAuth, type Auth } from "./auth.ts";
import { DIRECT_LIFETIME_SECONDS, MAX_INSPECT_BYTES, landedVerdict, type LandedVerdict } from "./direct.ts";
import { LATE_LANDING_MS, MAX_OPEN_PUTS, MAX_PUTS_PER_NUMBER, SIGN_MARGIN_MS, adopt, discardPut, landedGuard, leasePut, putOf, putStanding, recordPut, releasePut, type DirectOwner, type DirectRow } from "./direct-record.ts";
import { apiError, noContent } from "./http.ts";
import { UPLOAD_MAX_AGE_MS } from "./limits.ts";
import type { Manifest, ManifestStep } from "./manifest.ts";
import { ADDRESS_ID, LEASE_MS, MAX_WAIT_SECONDS, SHA256, addressAnswer, addressLimit, badBody, bodyOf, busy, checking, directUploadsOn, readUpTo, sayNoChecksum, tooMany, tryLater, withRetry } from "./media-direct.ts";
import { directObjectsOf, isUniqueViolation, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_STEPS, hitLimit, workspaceKey } from "./rate.ts";
import { STALE_CLAIM_MS, stepImageProblem } from "./uploads.ts";

const UPLOAD_ID = /^up_[0-9a-f]{24}$/;
const STEP_NUMBER = /^[1-9][0-9]{0,2}$/;
/** The words of address_limit for a step. */
const STEP_WORDS = { one: "step", owner: "upload" };

const noUpload = () => apiError(404, "not_found", "no such upload");
const noStep = () => apiError(404, "not_found", "no such step");
const unavailable = () => apiError(409, "direct_unavailable", "this server does not take step pictures straight to storage; send the step through the server");
const superseded = () => apiError(409, "superseded", "this send did not take its place (it took too long, or a newer send replaced it); send the step again, through the server or with a new address");
const stepHeld = (n: number) => apiError(409, "part_held", `step ${n} is stored already (sent, or reused by the replace); it needs nothing more`);
/** A classic send of the step is under way: busy until its claim goes stale (at least a second). */
const claimBusy = (staleAt: number, now: number) =>
  withRetry(apiError(429, "busy", "a send of this step through the server is under way; ask again after retry-after, when it has finished or can be taken over, or send the step through the server then"), Math.max(1, (staleAt - now) / 1000));
const noAddress = () => apiError(404, "no_address", "no such address for this step");

/** The step number of the path, or 0. */
const stepNumber = (nText: string) => (STEP_NUMBER.test(nText) ? Number(nText) : 0);

/**
 * Where step n stands in its upload's own row of it: none; stored (sent either way, or reused by a
 * replace: it needs nothing more); or claimed by a classic send not yet stored, which goes stale at
 * `staleAt` (claimed_at + STALE_CLAIM_MS, the classic takeover's rule; a claim with no time is stale).
 */
type StepState = { kind: "none" } | { kind: "stored" } | { kind: "claimed"; staleAt: number };

/** The caller's upload, open and within its age, with where its step n stands. */
type OpenUpload = { id: string; manifest: Manifest; step: StepState };

/**
 * The upload of the caller's own workspace, or null when it is another workspace's, gone (committed,
 * aborted, swept), closing or past its age, with where its step n stands. One call; none for an id that
 * is not one.
 */
async function uploadOf(deps: Deps, auth: Auth, id: string, n: number): Promise<OpenUpload | null> {
  if (!UPLOAD_ID.test(id)) return null;
  const row = await deps.db.first<{ id: string; manifest: string; closing_at: number | null; created_at: number; step: string | null }>(
    `SELECT u.id, u.manifest, u.closing_at, u.created_at,
            (SELECT json_object('stored', s.stored_at IS NOT NULL, 'claimed_at', s.claimed_at) FROM upload_step s WHERE s.upload_id = u.id AND s.n = ?) AS step
       FROM upload u WHERE u.id = ? AND u.workspace_id = ?`,
    [n, id, auth.workspaceId],
  );
  if (row === null || row.closing_at !== null || row.created_at < deps.now() - UPLOAD_MAX_AGE_MS) return null;
  let step: StepState = { kind: "none" };
  if (row.step !== null) {
    const s = JSON.parse(row.step) as { stored: number; claimed_at: number | null };
    step = s.stored === 1 ? { kind: "stored" } : { kind: "claimed", staleAt: s.claimed_at === null ? 0 : s.claimed_at + STALE_CLAIM_MS };
  }
  return { id: row.id, manifest: JSON.parse(row.manifest) as Manifest, step };
}

/**
 * Releases a classic send's claim of step n that went stale (its send died), as the classic takeover
 * may: its row only, in one statement that holds the claim still unstored and stale and the upload
 * open. A picture that send may have written under the classic key is not removed here (a new classic
 * send would write the same key): the commit removes it, and an abort or the sweep does too. One call;
 * true when the claim was released.
 */
async function releaseStaleClaim(deps: Deps, auth: Auth, uploadId: string, n: number): Promise<boolean> {
  const freed = await deps.db.run(
    "DELETE FROM upload_step WHERE upload_id = ? AND n = ? AND stored_at IS NULL AND (claimed_at IS NULL OR claimed_at <= ?) AND upload_id IN (SELECT id FROM upload WHERE id = ? AND workspace_id = ? AND closing_at IS NULL)",
    [uploadId, n, deps.now() - STALE_CLAIM_MS, uploadId, auth.workspaceId],
  );
  return freed.changes === 1;
}

/**
 * Where step n stands, answered for both requests: "stored", a busy refusal while a classic claim is
 * under way, or null to go on (no row, or a stale claim now released). A release that finds the row
 * changed reads it once more. At most three calls (the release, the read, a second release).
 */
async function stepGate(deps: Deps, auth: Auth, up: OpenUpload, n: number): Promise<"stored" | Response | null> {
  let step = up.step;
  for (let tries = 0; ; tries++) {
    if (step.kind === "none") return null;
    if (step.kind === "stored") return "stored";
    const now = deps.now();
    if (now < step.staleAt) return claimBusy(step.staleAt, now);
    if (await releaseStaleClaim(deps, auth, up.id, n)) return null;
    const again = tries === 0 ? await uploadOf(deps, auth, up.id, n) : null;
    if (again === null) return claimBusy(now + 1000, now);
    step = again.step;
  }
}

/** The content type of a manifest step, as its image's name says (src/uploads.ts). */
const typeOfStep = (step: ManifestStep) => (step.image.endsWith(".png") ? "image/png" : "image/jpeg");

/** The refusal of an object that is not the one declared, by why. */
function refusalOf(verdict: Exclude<LandedVerdict, "ok">, n: number): Response {
  switch (verdict) {
    case "missing":
      return apiError(409, "not_landed", "nothing arrived for this address; ask for a new address, or send the step through the server");
    case "wrong_size":
      return apiError(400, "bad_image", `step ${n}: image length differs from the manifest's bytes`);
    case "labelled":
      return apiError(400, "labelled", "the step picture was stored with a header the server does not take (such as a cache, encoding or file name header); send it again with only the headers the address gave");
    case "checksum":
      return apiError(400, "bad_checksum", "the step picture's content is not the SHA-256 declared for it");
  }
}

export function stepsDirectRoutes(app: Hono, deps: Deps): void {
  // An address for one step picture. 200 {address_id, url, headers, expires_at}.
  app.post("/api/v1/uploads/:id/steps/:n/address", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const n = stepNumber(c.req.param("n"));
    const up = await uploadOf(deps, auth, c.req.param("id"), n);
    if (up === null) return noUpload();
    if (n < 1 || n > up.manifest.steps.length) return noStep();
    const signer = deps.direct;
    if (!directUploadsOn(deps) || signer === undefined) return unavailable();
    const declared = up.manifest.steps[n - 1];
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.bytes !== "number" || !Number.isSafeInteger(body.bytes)) return badBody("bytes must be the step picture's length, a whole number");
    if (body.bytes !== declared.bytes) return apiError(400, "bad_image", `step ${n}: image length differs from the manifest's bytes`);
    if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256)) return badBody("sha256 must be the step picture's SHA-256 as 64 hex characters");
    const sha256 = body.sha256.toLowerCase();

    // Where the step stands: stored or reused needs nothing more; a classic send under way is busy.
    const gate = await stepGate(deps, auth, up, n);
    if (gate === "stored") return stepHeld(n);
    if (gate !== null) return gate;

    // What recordPut would refuse, answered with the real wait before anything is charged.
    const owner: DirectOwner = { kind: "upload", id: up.id };
    const heldSql = { sql: "EXISTS (SELECT 1 FROM upload_step h WHERE h.upload_id = ? AND h.n = ?)", params: [up.id, n] };
    const now = deps.now();
    const stand = await putStanding(deps, auth.workspaceId, owner, n, heldSql);
    if (stand === null) return unavailable();
    if (stand.held) return stepHeld(n);
    if (stand.liveUntil !== null) return busy(Math.floor((stand.liveUntil - now) / 1000) + 1, "step");
    if (stand.recent >= MAX_PUTS_PER_NUMBER) return addressLimit(((stand.recentFirst ?? now) + LATE_LANDING_MS - now) / 1000, STEP_WORDS);
    if (stand.open >= MAX_OPEN_PUTS) return addressLimit(((stand.openFirst ?? now) + LATE_LANDING_MS - now) / 1000, STEP_WORDS);

    const limit = await hitLimit(deps, LIMITS_STEPS.address, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(LIMITS_STEPS.address, "asked for step addresses", limit.retryAfterSeconds);

    // The row first, with the manifest's own length and type and the server's claim; only then the
    // address. Held in the same statement: the upload still open and within its age (recordPut holds
    // the open upload, the manifest step and no step the upload holds already).
    const recorded = await recordPut(deps, {
      workspaceId: auth.workspaceId,
      owner,
      n,
      sha256,
      where: { sql: "EXISTS (SELECT 1 FROM upload uo WHERE uo.id = ? AND uo.workspace_id = ? AND uo.closing_at IS NULL AND uo.created_at >= ?)", params: [up.id, auth.workspaceId, deps.now() - UPLOAD_MAX_AGE_MS] },
    });
    if (!recorded.ok) {
      switch (recorded.reason) {
        case "store":
          return tryLater("step");
        case "before":
          return unavailable();
        case "invalid":
          throw new Error("steps-direct: the address row was refused");
        default: {
          // "busy", "owner" or "refused": what the upload has become says which.
          const after = await uploadOf(deps, auth, up.id, n);
          if (after === null) return noUpload();
          if (after.step.kind === "stored") return stepHeld(n);
          if (after.step.kind === "claimed") return claimBusy(after.step.staleAt, deps.now());
          // Changed since the read above (another ask at the same moment): that address's whole life;
          // else the upload's cap of open addresses, reached at the same moment.
          if (recorded.reason === "busy") return busy((DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS) / 1000 + 1, "step");
          return addressLimit(MAX_WAIT_SECONDS, STEP_WORDS);
        }
      }
    }
    if (recorded.bytes !== declared.bytes || recorded.contentType !== typeOfStep(declared)) throw new Error("steps-direct: the recorded step is not the manifest's");
    let signed;
    try {
      signed = await signer.presignPut({ key: recorded.key, bytes: recorded.bytes, sha256, contentType: recorded.contentType });
      if (signed.expiresAt > recorded.expiresAt) throw new Error("outlives its row");
    } catch {
      // No address was handed out: the row can never see a write, and goes now.
      const row = await putOf(deps, auth.workspaceId, owner, recorded.id);
      if (row !== null) await discardPut(deps, row);
      throw new Error("steps-direct: the address could not be signed");
    }
    return addressAnswer({ address_id: recorded.id, url: signed.url, headers: { ...signed.headers }, expires_at: signed.expiresAt });
  });

  // The client says the step picture of that address is written. 204 once it is taken.
  app.post("/api/v1/uploads/:id/steps/:n/landed", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    const n = stepNumber(c.req.param("n"));
    const up = await uploadOf(deps, auth, id, n);
    if (up === null) {
      // An upload of this workspace that is committed, aborted, swept or past its age: its address can
      // never be taken, so it goes now (also when the upload's removal claimed it already). For any other id (another workspace's, one that never existed)
      // the same one read finds nothing.
      if (directUploadsOn(deps) && directObjectsOf(deps) !== undefined && UPLOAD_ID.test(id)) {
        const body = await bodyOf(c.req.raw);
        if (!(body instanceof Response) && typeof body.address_id === "string" && ADDRESS_ID.test(body.address_id)) {
          const left = await putOf(deps, auth.workspaceId, { kind: "upload", id }, body.address_id, {
            sql: "landed_at IS NULL AND removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM upload u WHERE u.id = direct_put.owner_id AND u.workspace_id = direct_put.workspace_id AND u.closing_at IS NULL AND u.created_at >= ?)",
            params: [deps.now() - UPLOAD_MAX_AGE_MS],
          });
          if (left !== null) await discardPut(deps, left);
        }
      }
      return noUpload();
    }
    if (n < 1 || n > up.manifest.steps.length) return noStep();
    const objects = directObjectsOf(deps);
    if (!directUploadsOn(deps) || objects === undefined) return unavailable();
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.address_id !== "string" || !ADDRESS_ID.test(body.address_id)) return badBody("address_id must be the address_id the address was answered with");
    const limit = await hitLimit(deps, LIMITS_STEPS.landed, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(LIMITS_STEPS.landed, "reported step pictures", limit.retryAfterSeconds);

    const owner: DirectOwner = { kind: "upload", id: up.id };
    const row = await putOf(deps, auth.workspaceId, owner, body.address_id);
    if (row === null || row.n !== n) return noAddress();
    // Taken already (the answer was lost): the same answer again.
    if (row.landedAt !== null) return noContent();
    // Refused or cleaned up already.
    if (row.deletedAt !== null) return superseded();
    // The step is stored (it came the classic way, or is reused): this object is not needed, and goes.
    // A classic send under way: busy until it finishes or goes stale, and the address stays live.
    const gate = await stepGate(deps, auth, up, n);
    if (gate === "stored") {
      await discardPut(deps, row);
      return stepHeld(n);
    }
    if (gate !== null) return gate;

    // One report at a time looks at the store.
    const lease = await leasePut(deps, row, LEASE_MS);
    if (lease === "before") return unavailable();
    if (lease === null) {
      const now = await putOf(deps, auth.workspaceId, owner, row.id);
      if (now !== null && now.landedAt !== null) return noContent();
      if (now === null || now.deletedAt !== null) return superseded();
      return checking("step");
    }
    let done = false;
    try {
      const declared = up.manifest.steps[n - 1];
      const inspected = await objects.inspect(row.key, Math.min(MAX_INSPECT_BYTES, row.bytes));
      if (inspected !== null && inspected.size === row.bytes && inspected.labels.length === 0 && inspected.sha256 === null) {
        // The store kept no checksum the server can read: the content cannot be confirmed. Not taken,
        // and the app sends the step through the server; an operator's fault, said once.
        sayNoChecksum();
        done = true;
        await discardPut(deps, row);
        return unavailable();
      }
      const verdict = landedVerdict(inspected, { bytes: row.bytes, sha256: row.sha256 });
      let refusal: Response | null = verdict === "ok" ? null : refusalOf(verdict, n);
      if (refusal === null) refusal = await pictureProblem(deps, n, declared, row, inspected!.head);
      if (refusal !== null) {
        done = true;
        await discardPut(deps, row);
        return refusal;
      }

      let adopted: DirectRow[];
      try {
        adopted = await adopt(deps, auth.workspaceId, owner, [row.id], (rows, at, by) => stepStatements(up.id, rows, at, by, auth.workspaceId));
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // A classic send claimed the step between the look and the batch: the batch changed nothing.
        // Stored: this object goes. Still under way: busy, and the address stays live (the lease is
        // given back below). Gone: the address is resolved.
        const now = await uploadOf(deps, auth, up.id, n);
        if (now !== null && now.step.kind === "claimed") return claimBusy(now.step.staleAt, deps.now());
        if (now !== null && now.step.kind === "none") return claimBusy(deps.now() + 1000, deps.now());
        done = true;
        await discardPut(deps, row);
        return now === null ? noUpload() : stepHeld(n);
      }
      if (adopted.length === 1) {
        done = true;
        return noContent();
      }
      // Not taken by this batch: taken meanwhile by this same address (204), or the upload was
      // committed, aborted or swept meanwhile, or the address is past its time, so it can never be
      // taken and goes.
      const again = await putOf(deps, auth.workspaceId, owner, row.id);
      if (again !== null && again.landedAt !== null) {
        done = true;
        return noContent();
      }
      done = true;
      await discardPut(deps, row);
      const after = await uploadOf(deps, auth, up.id, n);
      if (after === null) return noUpload();
      if (after.step.kind === "stored") return stepHeld(n);
      return superseded();
    } finally {
      // A look that failed gives the lease back, so a retry is not held up.
      if (!done) await releasePut(deps, row, lease);
    }
  });
}

/**
 * The picture check from the first bytes looked at; when those cannot tell (a JPEG whose size is
 * further in than they reach), the whole picture is read from the private store, never more than its
 * size, and checked again as a classic send checks it. The refusal, or null. One call at most.
 */
async function pictureProblem(deps: Deps, n: number, declared: ManifestStep, row: DirectRow, head: Uint8Array): Promise<Response | null> {
  const whole = head.byteLength >= row.bytes;
  const first = stepImageProblem(n, declared, head, whole);
  if (first === null || whole) return first;
  const file = await deps.drafts.get(row.key);
  if (file === null) return refusalOf("missing", n);
  const data = await readUpTo(file.body, row.bytes);
  if (data === "too_large" || data.byteLength !== row.bytes) return refusalOf("wrong_size", n);
  return stepImageProblem(n, declared, data);
}

/**
 * The step's own upload_step row for each adopted row, in adopt's batch: stored, under the address's
 * key, with its bytes and the declared SHA-256 the store confirmed, as a classic send leaves it
 * (src/uploads.ts), so the commit and a replace's reuse read it alike. Each holds landedGuard, so none
 * takes effect for a row this batch did not mark, and the mark itself holds the upload open (adopt).
 * A row of that step already there (a classic send under way or done) breaks the batch on its key, so
 * the mark is undone with it: a step is never taken twice, nor into another step.
 */
function stepStatements(uploadId: string, rows: DirectRow[], at: number, by: string, workspaceId: string): Stmt[] {
  return rows.map((r) => {
    const guard = landedGuard(r.id, workspaceId, by);
    return {
      sql: `INSERT INTO upload_step (upload_id, n, image_key, bytes, sha256, claim, claimed_at, stored_at, reused)
            SELECT u.id, ?, ?, ?, ?, ?, ?, ?, 0 FROM upload u WHERE u.id = ? AND u.workspace_id = ? AND u.closing_at IS NULL AND ${guard.sql}`,
      params: [r.n, r.key, r.bytes, r.sha256, r.claim, at, at, uploadId, workspaceId, ...guard.params],
    };
  });
}
