// node scripts/local-editor-seed.ts --site http://localhost:3000 --setup-code <the site's SETUP_CODE>
//
// A TEST TOOL, for looking at the tour editor (src/dash/editor.ts) in a browser on a scratch site
// on this computer: it claims the fresh site through its setup wizard's own routes (workspace
// "Editor check", owner owner@example.com) and uploads one tour through the API, as the desktop
// app would: two chapters, with cards (one pointing at a picked spot), a spotlight, a text note and
// a bubble note, a cover with a logo, an always-on button and an end card. The pictures are plain
// coloured PNG files made here. It is never shipped (the cPanel archive holds no scripts/ folder)
// and it refuses any site address but http://localhost, a .localhost name or 127.0.0.1. Then make
// the owner the admin and print a sign-in link with the existing server commands (see the steps in
// docs or the card's report): node dist/node/admin.js first-admin, node scripts/local-signin-link.ts.
import { solidPng } from "./rehearse-fixture.ts";

const LOCAL = /^http:\/\/(?:localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1)(?::[0-9]{1,5})?$/;

type Answer = { status: number; json: any };

async function call(site: string, method: string, path: string, opts: { token?: string; json?: unknown; body?: Uint8Array } = {}): Promise<Answer> {
  const headers: Record<string, string> = { origin: site };
  if (opts.token) headers.authorization = "Bearer " + opts.token;
  let body: string | Uint8Array | undefined;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["content-type"] = "application/json";
  } else if (opts.body !== undefined) {
    body = opts.body;
    headers["content-type"] = "application/octet-stream";
  }
  const r = await fetch(site + path, { method, headers, body, redirect: "manual" });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: r.status, json };
}

async function expect(site: string, status: number, method: string, path: string, opts: Parameters<typeof call>[3] = {}): Promise<any> {
  const r = await call(site, method, path, opts);
  if (r.status !== status) throw new Error(`${method} ${path.replace(/[0-9a-f]{24}/g, ":id")} answered ${r.status}${r.json?.error ? ` ${r.json.error}` : ""}`);
  return r.json;
}

type Pic = { name: string; data: Buffer };
const pics = (n: number, from: number): Pic[] =>
  Array.from({ length: n }, (_, i) => ({ name: `step-${String(i + 1).padStart(3, "0")}.png`, data: solidPng(1280, 720, [40 + ((from + i) * 37) % 180, 70 + ((from + i) * 53) % 150, 120 + ((from + i) * 29) % 120]) }));

function manifest(title: string, p: Pic[], first: boolean): Record<string, unknown> {
  const step = (i: number) => ({ image: p[i].name, width: 1280, height: 720, bytes: p[i].data.length, t_ms: 700 * (i + 1) });
  const steps = p.map((_, i) => ({
    ...step(i),
    click: i === 2 ? null : { x: 30 + i * 20, y: 40 + i * 10 },
    spotlight: i === 0 ? { x: 22, y: 30, w: 20, h: 18 } : null,
    notes: i === 0 ? [{ kind: "text", x: 6, y: 8, text: "Start here", size: 4.2, color: "#ffffff" }] : i === 1 ? [{ kind: "bubble", x: 58, y: 62, w: 28, h: 14, tail: { x: 50, y: 50 }, text: "Then pick the customer", size: 3.3, color: "#1a1a1a", fill: "#ffffff" }] : [],
    card:
      i === 0 ? { title: "Unpaid invoices", body: "One click away.\n**Try it**", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" }
      : i === 1 ? { title: "Here", body: "The customer list.", next_label: "Next", anchor: "point", point: { x: 20, y: 50 }, placement: "right" }
      : { title: "Done", body: "", next_label: "Finish", anchor: "none", point: null, placement: "auto" },
    advance: i === 0 ? "anywhere" : "hotspot",
    zoom: null,
  }));
  return {
    version: 3,
    generator: "local editor seed",
    title,
    steps,
    spotlight_dim: 60,
    theme: { card_style: "dark", accent: "#6d4ae8", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true },
    zoom: { enabled: true, percent: 118 },
    cover: first ? { title, body: "A short tour.", button: "Start", logo: "logo.png" } : null,
    cta: first ? { label: "Get the app", url: "https://example.com/" } : null,
    end: first ? { text: "That is the whole tour.", primary: null, secondary: null, replay: true } : null,
    autoplay: { enabled: false, seconds: 5 },
  };
}

async function upload(site: string, token: string, m: Record<string, unknown>, p: Pic[], target: Record<string, unknown>): Promise<{ tour_id: string }> {
  const created = await expect(site, 201, "POST", "/api/v1/uploads", { token, json: { manifest: m, target } });
  const id = created.upload_id as string;
  for (let i = 0; i < p.length; i++) await expect(site, 204, "PUT", `/api/v1/uploads/${id}/steps/${i + 1}`, { token, body: new Uint8Array(p[i].data) });
  if (m.cover !== null) await expect(site, 204, "PUT", `/api/v1/uploads/${id}/logo`, { token, body: new Uint8Array(solidPng(64, 64, [200, 40, 90])) });
  return expect(site, 201, "POST", `/api/v1/uploads/${id}/commit`, { token });
}

async function main(argv: string[]): Promise<number> {
  const at = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const site = at("--site");
  const code = at("--setup-code");
  if (site === null || code === null) {
    console.log("Usage: node scripts/local-editor-seed.ts --site http://localhost:3000 --setup-code <code>");
    return 2;
  }
  if (!LOCAL.test(site)) {
    console.log("Refused: a test tool for a scratch site on this computer: --site must be http://localhost, a .localhost name or 127.0.0.1, with a port.");
    return 1;
  }
  await expect(site, 204, "POST", "/setup/check", { json: { code } });
  const claim = await expect(site, 201, "POST", "/setup/claim", { json: { code, workspace: "Editor check", email: "owner@example.com" } });
  const token = claim.token as string;
  const one = pics(3, 1);
  const t = await upload(site, token, manifest("Send an invoice", one, true), one, { kind: "new" });
  const two = pics(2, 5);
  await upload(site, token, manifest("Get paid", two, false), two, { kind: "chapter", tour_id: t.tour_id });
  console.log(`Seeded one tour. Its editor: ${site}/tours/${t.tour_id}/edit`);
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
