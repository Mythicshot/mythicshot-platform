// Small helpers the API routes share: JSON answers, reading a request body with a hard byte cap, one
// more header on an answer, and the checks in front of a request that has no session yet.
import { sameOriginChange, sessionHost } from "./sessions.ts";
import type { Deps } from "./ports.ts";

/** The longest body the two sign-in requests read: an address is at most 254 characters, a code 44. */
export const MAX_BODY_BYTES = 2048;

const API_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** A JSON answer. Never put a request header, a token or a stored secret in `body`. */
export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: API_HEADERS });
}

/** `{"error":"<code>","detail":"<text>"}`. The detail is fixed text or a field path, never request content. */
export function apiError(status: number, error: string, detail: string): Response {
  return json(status, { error, detail });
}

export function noContent(): Response {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

/**
 * The request body's bytes, or "too_large" as soon as more than `max` bytes would be
 * read. A declared Content-Length over the cap is refused before reading anything; a
 * body without one is read only until it passes the cap, and the rest of the stream is
 * cancelled, so a hostile client can never make the server hold more than `max` bytes.
 */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | "too_large"> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) {
    await req.body?.cancel().catch(() => {});
    return "too_large";
  }
  if (req.body === null) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

/** A copy of the answer with one more header. */
export function withHeader(res: Response, name: string, value: string): Response {
  const headers = new Headers(res.headers);
  headers.set(name, value);
  return new Response(res.body, { status: res.status, headers });
}

/**
 * What stands in front of both sign-in requests, decided from the request alone before
 * anything is counted or looked up: the address takes sessions, the request comes from a
 * page of this address, and its body is labelled JSON and is a JSON object of at most
 * MAX_BODY_BYTES. Answers that object, or the refusal.
 *
 * `onHost` says which address takes the request: the address that takes sessions unless
 * given. The viewer routes (src/viewers.ts) pass the one that takes the viewer cookie.
 * `maxBytes` is MAX_BODY_BYTES unless given (the brand's link may be 2,000 characters long,
 * src/workspace-brand.ts).
 */
export async function ownJsonBody(
  req: Request,
  deps: Deps,
  needs: string,
  onHost: (req: Request, deps: Deps) => boolean = sessionHost,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<Record<string, unknown> | Response> {
  // The host gate answers this for the other address already. Checked again here: no
  // link is asked for, and nobody signed in, on an address that does not take the cookie.
  if (!onHost(req, deps)) return json(404, { error: "not_found" });
  if (!sameOriginChange(req)) return apiError(403, "bad_origin", "this request must come from the site's own pages");
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return apiError(400, "bad_request", needs);
  const bytes = await readCapped(req, maxBytes);
  if (bytes === "too_large") return apiError(400, "bad_request", needs);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return apiError(400, "bad_request", needs);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return apiError(400, "bad_request", needs);
  return body as Record<string, unknown>;
}
