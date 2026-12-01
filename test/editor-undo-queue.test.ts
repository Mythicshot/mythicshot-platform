// An Undo (and a Redo) of the tour editor driven the way src/editor/main.ts drives it (the history of
// src/editor/history.ts recorded where an edit joins the queue, an undo applied as new edits of the
// whole values before, each through the same change() into the real createSaver of
// src/editor/queue.ts) against a stand-in server that keeps the draft API's revision guard, while the
// first write's answer is lost, or the first write is refused with 409 for an unrelated change made
// elsewhere. The server must end with the value the author last chose, the other editor's change
// kept, and nothing named to the author as lost or replaced.
import { describe, expect, it } from "vitest";
import { createHistory, fieldKey } from "../src/editor/history.ts";
import { createSaver, type Answer, type Dropped, type Request, type Snapshot, type Target } from "../src/editor/queue.ts";

const TOUR = "tour_" + "a".repeat(24);
type Rec = Record<string, unknown>;
const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const SETTINGS: Target = { kind: "settings" };

/** The stand-in server: the settings alone, the revision guard first, theme merged one level, a change that changes nothing answered at the same revision. */
function server() {
  const s = { rev: 5, settings: { theme: { accent: "#000000", hotspot: "pulse" }, cta: null as unknown, spotlight_dim: 60 } as Rec };
  const snap = (): Snapshot => ({ revision: s.rev, values: new Map(Object.entries(copy(s.settings)).map(([k, v]) => [`settings.${k}`, v])), steps: new Set(), chapters: new Set() });
  const serve = (r: Request): Answer => {
    if (r.body.revision !== s.rev) return { status: 409, data: { error: "tour_changed" } };
    const next = copy(s.settings);
    for (const [k, v] of Object.entries(r.body)) if (k !== "revision") next[k] = k === "theme" ? { ...(next.theme as Rec), ...(v as Rec) } : copy(v);
    if (JSON.stringify(next) === JSON.stringify(s.settings)) return { status: 200, data: { revision: s.rev, settings: copy(s.settings) } };
    s.settings = next;
    s.rev++;
    return { status: 200, data: { revision: s.rev, settings: copy(s.settings) } };
  };
  return { s, snap, serve };
}

/** The page's part that matters here, as main.ts has it: its draft, the history with its shadow, change(), undo and redo. */
function page(srv: ReturnType<typeof server>, first: (r: Request) => Promise<Answer>) {
  const draft: { settings: Rec } = { settings: copy(srv.s.settings) };
  const history = createHistory();
  let shadow = new Map<string, unknown>(Object.entries(copy(draft.settings)).map(([k, v]) => [fieldKey(SETTINGS, k), v]));
  let replaying = false;
  const dropped: Dropped[] = [];
  let sent = 0;
  const saver = createSaver(TOUR, srv.snap(), {
    send: (r) => (sent++ === 0 ? first(r) : Promise.resolve(srv.serve(r))),
    wait: (_ms, then) => void Promise.resolve().then(then),
    read: () => Promise.resolve(srv.snap()),
    resolved: (kept, d, snap) => {
      dropped.push(...d);
      // Rebuilt from the draft read again plus the writes still on their way, as rebuildAfterResolve does.
      draft.settings = Object.fromEntries([...snap.values].map(([k, v]) => [k.slice(9), copy(v)]));
      for (const w of kept) for (const [k, v] of Object.entries(w.body)) draft.settings[k] = k === "theme" ? { ...(draft.settings.theme as Rec), ...(v as Rec) } : copy(v);
      // The history keeps only what still applies (cutAfter), and starts again from the draft.
      if (history.undoBroken(new Map(Object.entries(draft.settings).map(([k, v]) => [fieldKey(SETTINGS, k), v])))) history.cut();
      shadow = new Map(Object.entries(copy(draft.settings)).map(([k, v]) => [fieldKey(SETTINGS, k), v]));
    },
    refused: (d) => void dropped.push(d),
  });
  const change = (body: Rec) => {
    const before: Rec = {};
    const after: Rec = {};
    for (const f of Object.keys(body)) {
      const k = fieldKey(SETTINGS, f);
      before[f] = copy(shadow.get(k));
      after[f] = copy(draft.settings[f]);
      shadow.set(k, copy(draft.settings[f]));
    }
    if (!replaying) history.record(SETTINGS, before, after, Date.now());
    saver.add({ target: SETTINGS, body: copy(body) });
  };
  const edit = (body: Rec) => {
    for (const [k, v] of Object.entries(body)) draft.settings[k] = k === "theme" ? { ...(draft.settings.theme as Rec), ...(v as Rec) } : copy(v);
    change(body);
  };
  const replay = (which: "undo" | "redo") => {
    const e = which === "undo" ? history.undo() : history.redo();
    if (e === null) throw new Error("nothing to " + which);
    replaying = true;
    for (const p of which === "undo" ? [...e.parts].reverse() : e.parts) {
      const values = which === "undo" ? p.before : p.after;
      for (const [k, v] of Object.entries(values)) draft.settings[k] = copy(v);
      change(copy(values));
    }
    replaying = false;
  };
  return { saver, edit, undo: () => replay("undo"), redo: () => replay("redo"), dropped, draft };
}

/** Lets every promise and queued pause run until the queue is idle. */
async function settle(p: { saver: { busy: () => boolean } }): Promise<void> {
  for (let i = 0; i < 200 && p.saver.busy(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(p.saver.busy()).toBe(false);
}

/** The first write held until the test lets it answer. */
function held() {
  let answer: (a: Answer) => void = () => undefined;
  let request: Request | null = null;
  const first = (r: Request) => {
    request = r;
    return new Promise<Answer>((res) => (answer = res));
  };
  return { first, release: (a: Answer) => answer(a), request: () => request };
}

const naming = (d: Dropped[]) => d.filter((x) => x.why !== "missing");

describe("Undo through the history and change() into the real queue", () => {
  it("the first write landed but its answer was lost: the undo brings the original value back, and nothing is named", async () => {
    const srv = server();
    const h = held();
    const p = page(srv, h.first);
    p.edit({ theme: { accent: "#111111" } });
    // The author undoes while the first write is still on its way.
    p.undo();
    // It landed; its answer never came.
    srv.serve(h.request()!);
    h.release({ status: 0, data: null });
    await settle(p);
    expect((srv.s.settings.theme as Rec).accent).toBe("#000000");
    expect(naming(p.dropped)).toEqual([]);
    expect((p.draft.settings.theme as Rec).accent).toBe("#000000");
  });

  it("the first write was refused with 409 for an unrelated change made elsewhere: the undo still ends on the original value, the other change kept, nothing named", async () => {
    const srv = server();
    const h = held();
    const p = page(srv, h.first);
    p.edit({ theme: { accent: "#111111" } });
    p.undo();
    // Another editor changed the always-on button in between.
    srv.serve({ method: "PATCH", path: "", body: { revision: srv.s.rev, cta: { label: "Go", url: "https://example.com" } } });
    h.release(srv.serve(h.request()!));
    await settle(p);
    expect((srv.s.settings.theme as Rec).accent).toBe("#000000");
    expect(srv.s.settings.cta).toEqual({ label: "Go", url: "https://example.com" });
    expect(naming(p.dropped)).toEqual([]);
  });

  for (const how of ["lost", "refused"] as const) {
    it(`Undo then Redo under the same conditions (${how}) ends with the edited value, nothing named`, async () => {
      const srv = server();
      const h = held();
      const p = page(srv, h.first);
      p.edit({ theme: { accent: "#111111" } });
      p.undo();
      p.redo();
      if (how === "lost") {
        srv.serve(h.request()!);
        h.release({ status: 0, data: null });
      } else {
        srv.serve({ method: "PATCH", path: "", body: { revision: srv.s.rev, cta: { label: "Go", url: "https://example.com" } } });
        h.release(srv.serve(h.request()!));
      }
      await settle(p);
      expect((srv.s.settings.theme as Rec).accent).toBe("#111111");
      expect(naming(p.dropped)).toEqual([]);
      if (how === "refused") expect(srv.s.settings.cta).toEqual({ label: "Go", url: "https://example.com" });
    });
  }
});
