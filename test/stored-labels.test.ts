// Serving never passes on a label stored with an object (Plan 7a, card U2, item 4). A client that
// writes straight to the store can attach three labels without signing them (the second trial of
// 2026-11-30): cache-control, content-encoding and content-disposition. Every place a stored file's
// bytes reach a viewer or a member sets its headers from the app's own records: the row's type or
// the key's, the route's own cache rule, the route's own file name. This file pins that, route by
// route: each answer is taken once as today's files give it, then every object in both stores is
// given the hostile labels in place (its bytes and type unchanged), and each answer must come back
// the same, status, every header and every byte, with none of the three values in it.
//
// Runs on the Worker's local bindings (all three labels), on the Node target's folders (the one
// label the folder store keeps, cache-control) and on the stand-in for R2 (cache-control and
// content-disposition; an object with content-encoding is refused by the Node R2 store before it
// is read, test/node-direct-store.test.ts). No network.
import { HOSTILE_LABELS, makeDeps, plantLabels, seedAccount, storedMeta } from "#harness";
import { describe, expect, it } from "vitest";
import { hashToken } from "../src/auth.ts";
import { EXPORT_PATH } from "../src/export.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { VIEWER_CODE_MS } from "../src/viewers.ts";
import { BRAND_LOGO_PATH } from "../src/workspace-brand.ts";
import { PART_BYTES } from "../src/limits.ts";
import { PRIVATE_CACHE, PUBLIC_CACHE } from "../src/publish.ts";
import { ORIGIN, gif, png, send, uploadTour, type Call } from "./bundle.ts";
import { manifestOf } from "./isolation-world.ts";
import { filesOf } from "./zip-reader.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2026, 10, 30, 12);
const JSON_HEADERS = { "content-type": "application/json" };
const LISTED = "mara@example.com";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";

const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

type Session = { cookie: string; csrf: string };
const pageHeaders = (s: Session) => ({ cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin" });

/** What a client can see of an answer: status, every header (sorted) and every byte. */
const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: [...c.bytes] });

/**
 * A one-address site with one of every stored file a request can reach: a published public tour
 * with a logo (its draft steps and its public pictures), a restricted tour with a listed address,
 * a public shared image with a preview, a restricted one, and the workspace's own logo.
 */
async function site() {
  // A site that can mail links, which a restricted tour or item needs.
  const made = await makeDeps({ siteHost: "tours.example.com" });
  const { deps } = made;
  deps.now = () => T0;
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps, { username: "alpha" });
  const signed = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), FIREFOX, null);
  if (signed === null) throw new Error("the sign-in was refused");
  const session: Session = { cookie: `${SESSION_COOKIE}=${signed.secret}`, csrf: await csrfFor(signed.secret) };

  const publish = async (tourId: string) => {
    let r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token: a.token });
    for (let i = 0; r.status === 202 && i < 60; i++) r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: r.json.publish_id }) });
    expect(r.status, r.text).toBe(200);
  };
  const pub = await uploadTour(deps, a.token, manifestOf([300, 301], "Labels public", true), { kind: "new" }, 3);
  await publish(pub.tour_id);
  const step = (await deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position LIMIT 1", [pub.tour_id]))!.id;
  const publicPicture = (await deps.db.first<{ key: string }>("SELECT image_key AS key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key LIMIT 1", [pub.tour_id]))!.key;

  const restricted = await uploadTour(deps, a.token, manifestOf([310], "Labels restricted", true), { kind: "new" }, 4);
  const access = await send(deps, "PUT", `/api/v1/tours/${restricted.tour_id}/access`, { headers: { ...JSON_HEADERS, ...pageHeaders(session) }, body: JSON.stringify({ access: "people", viewers: [LISTED] }) });
  expect(access.status, access.text).toBe(200);
  await publish(restricted.tour_id);
  const slug = (await deps.db.first<{ slug: string }>("SELECT slug FROM tour WHERE id = ?", [restricted.tour_id]))!.slug;
  const restrictedPicture = (await deps.db.first<{ key: string }>("SELECT image_key AS key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key LIMIT 1", [restricted.tour_id]))!.key;
  const tourCode = "dpv_" + hex(20);
  await deps.db.run("INSERT INTO viewer_code (id, email, slug, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", ["vco_" + hex(12), LISTED, slug, await hashToken(tourCode), T0, T0 + VIEWER_CODE_MS]);
  const tv = await send(deps, "POST", "/api/v1/view/complete", { headers: { ...JSON_HEADERS, origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": FIREFOX }, body: JSON.stringify({ code: tourCode }) });
  expect(tv.status, tv.text).toBe(200);
  const tourViewer = tv.headers.getSetCookie()[0].split(";")[0];

  const share = async (title: string) => {
    const file = png(40, 30, 3000, title.length);
    const created = await send(deps, "POST", "/api/v1/media", { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: 40, height: 30, title }) });
    expect(created.status, created.text).toBe(201);
    const id = created.json.id as string;
    expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file })).status).toBe(204);
    expect((await send(deps, "PUT", `/api/v1/media/${id}/preview`, { token: a.token, body: png(20, 15, 400, 2) })).status).toBe(204);
    const done = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token });
    expect(done.status, done.text).toBe(200);
    return { id, link: done.json.link_id as string };
  };
  const image = await share("Labels image");
  const hidden = await share("Labels restricted image");
  const ia = await send(deps, "PUT", `/api/v1/media/${hidden.id}/access`, { headers: { ...JSON_HEADERS, ...pageHeaders(session) }, body: JSON.stringify({ access: "people", viewers: [LISTED] }) });
  expect(ia.status, ia.text).toBe(200);
  const mediaCode = "dpi_" + hex(20);
  await deps.db.run("INSERT INTO media_viewer_code (id, email, path, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", ["vcm_" + hex(12), LISTED, `/i/${hidden.link}`, await hashToken(mediaCode), T0, T0 + VIEWER_CODE_MS]);
  const mv = await send(deps, "POST", "/api/v1/media-view/complete", { headers: { ...JSON_HEADERS, origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": FIREFOX }, body: JSON.stringify({ code: mediaCode }) });
  expect(mv.status, mv.text).toBe(200);
  const mediaViewer = mv.headers.getSetCookie()[0].split(";")[0];

  // A clip of two parts, so an answer reads a later part through rangeStream.
  const clipFile = gif(64, 48, PART_BYTES + 100_000, 5);
  const clipMade = await send(deps, "POST", "/api/v1/media", { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ kind: "clip", content_type: "image/gif", bytes: clipFile.length, width: 64, height: 48, duration_ms: 3000, title: "Labels clip" }) });
  expect(clipMade.status, clipMade.text).toBe(201);
  expect(clipMade.json.parts).toBe(2);
  for (let n = 0; n < 2; n++) expect((await send(deps, "PUT", `/api/v1/media/${clipMade.json.id}/parts/${n}`, { token: a.token, body: clipFile.subarray(n * PART_BYTES, (n + 1) * PART_BYTES) })).status).toBe(204);
  const clipDone = await send(deps, "POST", `/api/v1/media/${clipMade.json.id}/commit`, { token: a.token });
  expect(clipDone.status, clipDone.text).toBe(200);
  const clip = clipDone.json.link_id as string;

  const logo = await send(deps, "PUT", BRAND_LOGO_PATH, { headers: { ...pageHeaders(session), "content-type": "application/octet-stream" }, body: png(300, 60, 3000, 9) });
  expect(logo.status, logo.text).toBe(200);
  const logoHash = (await deps.db.first<{ hash: string }>("SELECT brand_logo_hash AS hash FROM workspace WHERE id = ?", [a.workspaceId]))!.hash;

  /** Every serving place, as a client asks it. */
  const asks: { name: string; method?: string; path: string; headers?: Record<string, string>; token?: boolean; etagOf?: string }[] = [
    { name: "a member's draft step picture", path: `/api/v1/tours/${pub.tour_id}/steps/${step}/image`, token: true },
    { name: "a public tour's picture", path: `/${publicPicture}` },
    { name: "a restricted tour's picture", path: `/t/${slug}/${restrictedPicture}`, headers: { cookie: tourViewer } },
    { name: "a member's item preview", path: `/api/v1/media/${image.id}/preview`, token: true },
    { name: "a shared image's file", path: `/i/${image.link}.png` },
    { name: "a shared image's file, one range", path: `/i/${image.link}.png`, headers: { range: "bytes=10-99" } },
    { name: "a shared image's file, HEAD", method: "HEAD", path: `/i/${image.link}.png` },
    { name: "a shared image's download", path: `/i/${image.link}/download` },
    { name: "a shared image's preview", path: `/i/${image.link}/preview` },
    { name: "a restricted image's file", path: `/i/${hidden.link}.png`, headers: { cookie: mediaViewer } },
    { name: "a restricted image's download", path: `/i/${hidden.link}/download`, headers: { cookie: mediaViewer } },
    { name: "a restricted image's preview", path: `/i/${hidden.link}/preview`, headers: { cookie: mediaViewer } },
    { name: "the workspace logo for viewers", path: `/brand/logo/${logoHash}.png` },
    { name: "the workspace logo for viewers, its other path", path: `/s/logo/${logoHash}.png` },
    { name: "the workspace logo on the Settings page", path: BRAND_LOGO_PATH, headers: pageHeaders(session) },
    { name: "a clip of two parts, whole", path: `/r/${clip}.gif` },
    { name: "a clip of two parts, a range in its second part", path: `/r/${clip}.gif`, headers: { range: `bytes=${PART_BYTES + 10}-${PART_BYTES + 5000}` } },
    { name: "a clip of two parts, a range across both", path: `/r/${clip}.gif`, headers: { range: `bytes=${PART_BYTES - 50}-${PART_BYTES + 50}` } },
    { name: "a clip's download", path: `/r/${clip}/download` },
    { name: "a shared image's file, a range past its end (416)", path: `/i/${image.link}.png`, headers: { range: "bytes=999999-" } },
    { name: "a shared image's file, 304", path: `/i/${image.link}.png`, etagOf: "a shared image's file" },
    { name: "the workspace logo for viewers, 304", path: `/brand/logo/${logoHash}.png`, headers: { "if-none-match": `"${logoHash}"` } },
    { name: "a shared image's preview, HEAD", method: "HEAD", path: `/i/${image.link}/preview` },
    { name: "a restricted image's file, HEAD", method: "HEAD", path: `/i/${hidden.link}.png`, headers: { cookie: mediaViewer } },
  ];
  return { ...made, a, session, asks };
}

describe("serving never passes on a label stored with an object", () => {
  it("every serving place answers the same, header for header and byte for byte, after the hostile labels are planted on every object", SLOW, async () => {
    const s = await site();
    const { deps } = s;
    const before: Record<string, ReturnType<typeof seen>> = {};
    const etags: Record<string, string> = {};
    const ask = (q: (typeof s.asks)[number]) =>
      send(deps, q.method ?? "GET", q.path, { ...(q.token ? { token: s.a.token } : {}), headers: { ...(q.headers ?? {}), ...(q.etagOf === undefined ? {} : { "if-none-match": etags[q.etagOf] }) } });
    for (const q of s.asks) {
      const r = await ask(q);
      const want = q.name.endsWith("(416)") ? 416 : q.name.endsWith(", 304") ? 304 : null;
      if (want === null) expect(r.status, `${q.name}: ${r.text.slice(0, 200)}`).toBeLessThan(300);
      else expect(r.status, q.name).toBe(want);
      const etag = r.headers.get("etag");
      if (etag !== null) etags[q.name] = etag;
      before[q.name] = seen(r);
    }
    expect(before["a clip of two parts, a range in its second part"].status).toBe(206);
    // "Download all my data": every stored file of the workspace, read back into one zip.
    const exportFiles = async () => {
      const asked = await send(deps, "POST", EXPORT_PATH, { headers: pageHeaders(s.session) });
      expect(asked.status, asked.text).toBe(200);
      const file = await send(deps, "GET", asked.json.url, { headers: { cookie: s.session.cookie } });
      expect(file.status).toBe(200);
      return { headers: [...file.headers.entries()].sort(), files: [...filesOf(file.bytes).entries()].map(([name, bytes]) => [name, [...bytes]] as const).sort() };
    };
    const exportBefore = await exportFiles();

    let planted: string[] = [];
    const keys = { drafts: await s.draftKeys(), pub: await s.publicKeys() };
    expect(keys.drafts.length).toBeGreaterThan(5);
    expect(keys.pub.length).toBeGreaterThan(0);
    for (const which of ["drafts", "pub"] as const) {
      for (const key of keys[which]) if (!key.startsWith("r2-check/")) planted = await plantLabels(s, which, key);
    }
    expect(planted).toContain("cache-control");

    for (const q of s.asks) {
      const r = await ask(q);
      expect(seen(r), q.name).toEqual(before[q.name]);
      for (const label of planted) {
        const value = HOSTILE_LABELS[label as keyof typeof HOSTILE_LABELS];
        for (const [name, v] of r.headers.entries()) expect(v, `${q.name}: ${name}`).not.toBe(value);
      }
      // No answer is ever marked compressed or named as the hostile file.
      expect(r.headers.get("content-encoding"), q.name).toBe(null);
      expect(r.headers.get("content-disposition") ?? "", q.name).not.toContain("x.html");
    }
    // The export, made again at the same moment, holds the same files, its headers the same.
    const exportAfter = await exportFiles();
    expect(exportAfter).toEqual(exportBefore);
  });
});

describe("a copy the app makes of a stored object takes none of its labels", () => {
  it("publishing a tour, and switching it to restricted, write the app's own type and cache line only", SLOW, async () => {
    const made = await makeDeps({ siteHost: "tours.example.com" });
    const { deps } = made;
    deps.now = () => T0;
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const signed = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), FIREFOX, null);
    if (signed === null) throw new Error("the sign-in was refused");
    const session: Session = { cookie: `${SESSION_COOKIE}=${signed.secret}`, csrf: await csrfFor(signed.secret) };
    const tour = await uploadTour(deps, a.token, manifestOf([300, 301], "Copied", true), { kind: "new" }, 6);
    // The draft pictures and the logo, labelled as a client writing straight to the store could label them.
    let planted: string[] = [];
    for (const key of await made.draftKeys()) planted = await plantLabels(made, "drafts", key);
    expect(planted).toContain("cache-control");
    let r = await send(deps, "POST", `/api/v1/tours/${tour.tour_id}/publish`, { token: a.token });
    for (let i = 0; r.status === 202 && i < 60; i++) r = await send(deps, "POST", `/api/v1/tours/${tour.tour_id}/publish`, { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: r.json.publish_id }) });
    expect(r.status, r.text).toBe(200);
    const live = async () => (await deps.db.all<{ key: string }>("SELECT image_key AS key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key", [tour.tour_id])).map((x) => x.key);
    const published = await live();
    expect(published.length).toBe(3);
    const typeOf = (key: string) => (key.endsWith(".png") ? "image/png" : "image/jpeg");
    for (const key of published) {
      expect(key.startsWith("p/")).toBe(true);
      expect(await storedMeta(made, "pub", key), key).toEqual({ contentType: typeOf(key), cacheControl: PUBLIC_CACHE, others: [] });
    }
    // Restricted: the public pictures, labelled in turn, are copied into the private store.
    for (const key of published) await plantLabels(made, "pub", key);
    let switched = await send(deps, "PUT", `/api/v1/tours/${tour.tour_id}/access`, { headers: { ...JSON_HEADERS, ...pageHeaders(session) }, body: JSON.stringify({ access: "people", viewers: [LISTED] }) });
    for (let i = 0; switched.status === 202 && i < 60; i++) switched = await send(deps, "PUT", `/api/v1/tours/${tour.tour_id}/access`, { headers: { ...JSON_HEADERS, ...pageHeaders(session) }, body: JSON.stringify({ access: "people", viewers: [LISTED] }) });
    expect(switched.status, switched.text).toBe(200);
    const moved = await live();
    expect(moved.length).toBe(3);
    for (const key of moved) {
      expect(key.startsWith("v/")).toBe(true);
      expect(await storedMeta(made, "drafts", key), key).toEqual({ contentType: typeOf(key), cacheControl: PRIVATE_CACHE, others: [] });
    }
    // An item's access is a row only: switching it copies nothing (src/media-access.ts), so it has nothing to check here.
  });
});

describe("an object the Node R2 store refuses to read", () => {
  it("is answered with the protective headers, never its bytes (R2 only: the other stores read it)", SLOW, async () => {
    const s = await site();
    const r2 = (s as { r2?: { standIn: { buckets: Map<string, Map<string, { contentEncoding?: string | null }>> }; privateBucket: string } | null }).r2;
    if (r2 === undefined || r2 === null) return;
    for (const obj of r2.standIn.buckets.get(r2.privateBucket)!.values()) obj.contentEncoding = "gzip";
    for (const q of s.asks.filter((x) => ["a shared image's file", "a shared image's preview", "the workspace logo for viewers", "a member's draft step picture"].includes(x.name))) {
      const res = await send(s.deps, "GET", q.path, { ...(q.token ? { token: s.a.token } : {}), headers: q.headers ?? {} });
      expect(res.status, q.name).toBe(500);
      expect(res.headers.get("x-content-type-options"), q.name).toBe("nosniff");
      expect(res.headers.get("content-security-policy"), q.name).toBe("default-src 'none'; sandbox; frame-ancestors 'none'");
      expect(res.headers.get("cache-control"), q.name).toBe("no-store");
      expect(res.headers.get("content-encoding"), q.name).toBe(null);
      expect(res.text).toBe('{"error":"internal"}');
    }
  });
});
