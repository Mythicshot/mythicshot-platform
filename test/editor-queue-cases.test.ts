// The editor's saving queue (src/editor/queue.ts) driven through a table of cases against a stand-in
// server that keeps the draft API's own rules (src/draft.ts): the revision guard first, a step's
// card and the settings' theme, zoom, cover, end and autoplay merged one level, every other field
// replaced whole, a chapter's list of steps put whole (404 for a step it does not have, the steps it
// leaves out deleted), and a change that changes nothing answered at the same revision.
//
// Every case: the author makes one change (seven kinds) that is sent at once; it lands with the
// answer lost, or is refused with 409 at once, or gets no answer and its retry 409; meanwhile
// another editor changes nothing or one of nine things, with unrelated changes elsewhere until the
// draft is 1, 2 or 3 revisions past the one sent; and the author has made none, one or several more
// changes waiting. Once the queue has settled, four things must hold:
//   (a) every value the author set is on the server, or its field was named to them, and nothing is
//       named as lost to another editor where no other editor changed anything;
//   (b) no value the other editor set was overwritten without its field being named to the author;
//   (c) the queue is idle, not held or stuck;
//   (d) the page (its own edits, rebuilt from the draft plus the kept writes whenever the queue says
//       so, and left alone when it does not) shows exactly what the server has.
// Pure: no timers (the queue's pauses run at once, in order) and no network.
import { describe, expect, it } from "vitest";
import { createSaver, keyOf, type Answer, type Dropped, type Request, type Snapshot, type Write } from "../src/editor/queue.ts";

const TOUR = "tour_" + "a".repeat(24);
const S1 = "st_" + "1".repeat(24);
const S2 = "st_" + "2".repeat(24);
const S3 = "st_" + "3".repeat(24);
const S4 = "st_" + "4".repeat(24);
const CH = "ch_" + "c".repeat(24);
const CH2 = "ch_" + "d".repeat(24);

type Rec = Record<string, unknown>;
type State = { rev: number; steps: Map<string, Rec>; chapters: Map<string, string[]>; settings: Rec };

const MERGED_STEP = ["card"];
const MERGED_SETTINGS = ["theme", "zoom", "cover", "end", "autoplay"];
const isPlain = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const copy = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
const canon = (v: unknown): string => (Array.isArray(v) ? "[" + v.map(canon).join(",") + "]" : isPlain(v) ? "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}" : JSON.stringify(v ?? null));

const card0 = { title: "T0", body: "B0", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" };
const note = (text: string, x = 10) => ({ kind: "text", x, y: 10, text, size: 4, color: "#ffffff" });
const stepOf = (c: unknown, notes: unknown[]): Rec => ({ card: c, notes, click: { x: 10, y: 10 }, zoom: null, advance: "hotspot" });

function initial(): State {
  return {
    rev: 5,
    steps: new Map([
      [S1, stepOf(card0, [note("A")])],
      [S2, stepOf(null, [])],
      [S3, stepOf(null, [])],
      [S4, stepOf(null, [])],
    ]),
    chapters: new Map([
      [CH, [S1, S2, S3]],
      [CH2, [S4]],
    ]),
    settings: { theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse" }, cta: null, autoplay: { enabled: false, seconds: 5 }, spotlight_dim: 60 },
  };
}

const cloneState = (s: State): State => ({ rev: s.rev, steps: new Map([...s.steps].map(([k, v]) => [k, copy(v)])), chapters: new Map([...s.chapters].map(([k, v]) => [k, [...v]])), settings: copy(s.settings) });
const mergeInto = (merged: string[], f: string, cur: unknown, v: unknown) => (merged.includes(f) && isPlain(v) ? { ...(isPlain(cur) ? cur : {}), ...v } : copy(v));

/** A write put on a state as the server puts it (no guard): what the page does with its own edits and with kept writes. */
function apply(s: State, w: { target: Write["target"]; body: Rec }): void {
  const t = w.target;
  if (t.kind === "settings") {
    for (const f of Object.keys(w.body)) s.settings[f] = mergeInto(MERGED_SETTINGS, f, s.settings[f], w.body[f]);
  } else if (t.kind === "step") {
    const st = s.steps.get(t.stepId);
    if (st) for (const f of Object.keys(w.body)) st[f] = mergeInto(MERGED_STEP, f, st[f], w.body[f]);
  } else {
    const have = s.chapters.get(t.chapterId) ?? [];
    const keep = (w.body.steps as string[]).filter((id) => have.includes(id));
    for (const id of have) if (!keep.includes(id)) s.steps.delete(id);
    s.chapters.set(t.chapterId, keep);
  }
}

function snapOf(s: State): Snapshot {
  const values = new Map<string, unknown>();
  for (const [id, st] of s.steps) for (const f of Object.keys(st)) values.set(`step:${id}.${f}`, copy(st[f]));
  for (const f of Object.keys(s.settings)) values.set(`settings.${f}`, copy(s.settings[f]));
  for (const [ch, ids] of s.chapters) values.set(`steps:${ch}`, [...ids]);
  return { revision: s.rev, values, steps: new Set(s.steps.keys()), chapters: new Set(s.chapters.keys()) };
}

function stateOf(snap: Snapshot): State {
  const s: State = { rev: snap.revision, steps: new Map(), chapters: new Map(), settings: {} };
  for (const id of snap.steps) s.steps.set(id, {});
  for (const [k, v] of snap.values) {
    const m = /^step:(st_[0-9a-f]{24})\.([a-z_]+)$/.exec(k);
    if (m) s.steps.get(m[1])![m[2]] = copy(v);
    else if (k.startsWith("settings.")) s.settings[k.slice(9)] = copy(v);
    else if (k.startsWith("steps:")) s.chapters.set(k.slice(6), [...(v as string[])]);
  }
  return s;
}

const err = (status: number, error: string, detail?: string): Answer => ({ status, data: { error, ...(detail ? { detail } : {}) } });

/** The stand-in server: the draft API's rules for one request. */
function serve(s: State, r: Request): Answer {
  const b = r.body;
  if (b.revision !== s.rev) return err(409, "tour_changed");
  const before = canon([[...s.steps], [...s.chapters], s.settings]);
  const body = { ...b };
  delete body.revision;
  let data: Rec;
  const step = /\/steps\/(st_[0-9a-f]{24})$/.exec(r.path);
  const chapter = /\/chapters\/(ch_[0-9a-f]{24})\/steps$/.exec(r.path);
  if (r.method === "PATCH" && step) {
    if (!s.steps.has(step[1])) return err(404, "not_found", "no such step");
    apply(s, { target: { kind: "step", stepId: step[1] }, body });
    data = { step: { id: step[1], ...copy(s.steps.get(step[1])!) } };
  } else if (r.method === "PATCH" && r.path.endsWith("/settings")) {
    apply(s, { target: { kind: "settings" }, body });
    data = { settings: copy(s.settings) };
  } else if (r.method === "PUT" && chapter) {
    const have = s.chapters.get(chapter[1]);
    if (!have) return err(404, "not_found", "no such chapter");
    for (const id of body.steps as string[]) if (!have.includes(id)) return err(404, "not_found", "no such step");
    apply(s, { target: { kind: "steps", chapterId: chapter[1] }, body });
    data = { chapter: { id: chapter[1], steps: s.chapters.get(chapter[1])!.map((id) => ({ id })) } };
  } else return err(400, "bad_request");
  if (canon([[...s.steps], [...s.chapters], s.settings]) !== before) s.rev++;
  return { status: 200, data: { revision: s.rev, ...data } };
}

/** What another editor does, through the same server rules, at the revision it reads. */
function otherSends(s: State, w: { target: Write["target"]; body: Rec }): boolean {
  const t = w.target;
  const path = t.kind === "step" ? `/api/v1/tours/${TOUR}/steps/${t.stepId}` : t.kind === "steps" ? `/api/v1/tours/${TOUR}/chapters/${t.chapterId}/steps` : `/api/v1/tours/${TOUR}/settings`;
  return serve(s, { method: t.kind === "steps" ? "PUT" : "PATCH", path, body: { revision: s.rev, ...w.body } }).status === 200;
}

// A value somewhere in the draft: a step's field (or a merged field's key), a settings field (or key), a chapter's list, or a step that is gone.
type Path = { t: "step"; id: string; f: string; k?: string } | { t: "settings"; f: string; k?: string } | { t: "steps"; ch: string } | { t: "gone"; id: string };
type Intent = { p: Path; v: unknown };

function valueAt(s: State, p: Path): unknown {
  if (p.t === "gone") return !s.steps.has(p.id);
  if (p.t === "steps") return s.chapters.get(p.ch);
  const holder = p.t === "step" ? s.steps.get(p.id) : s.settings;
  if (!holder) return undefined;
  const v = holder[p.f];
  return p.k === undefined ? v : isPlain(v) ? v[p.k] : undefined;
}

function named(dropped: readonly Dropped[], p: Path): boolean {
  return dropped.some((d) => {
    const t = d.target;
    const fieldNamed = (f: string, k?: string) => d.fields.length === 0 || d.fields.some((x) => x === f || (k !== undefined && x === `${f}.${k}`) || (k === undefined && x.startsWith(f + ".")));
    if (p.t === "step") return (t.kind === "step" && t.stepId === p.id && fieldNamed(p.f, p.k)) || (t.kind === "steps" && d.fields.includes(p.id));
    if (p.t === "settings") return t.kind === "settings" && fieldNamed(p.f, p.k);
    if (p.t === "steps") return t.kind === "steps" && t.chapterId === p.ch;
    return t.kind === "steps" && (d.fields.length === 0 || d.fields.includes(p.id));
  });
}

const KINDS = ["card", "notes", "click", "theme", "cta", "reorder", "removal"] as const;
const FIRSTS = ["landed_lost", "direct_409", "lost_then_409"] as const;
const OTHERS = ["nothing", "other_key", "same_key", "other_field", "other_step", "replaced_whole", "removed_step", "removed_other_step", "reordered"] as const;
const FRESH = [1, 2, 3] as const;
const WAITING = ["none", "same_field", "elsewhere", "several"] as const;
type Kind = (typeof KINDS)[number];

const stepW = (stepId: string, body: Rec) => ({ target: { kind: "step" as const, stepId }, body });
const settingsW = (body: Rec) => ({ target: { kind: "settings" as const }, body });
const stepsW = (steps: string[], known: string[]) => ({ target: { kind: "steps" as const, chapterId: CH }, body: { steps, known } });

/** The author's first change, a later change of the same field, and what each means on the server. */
function authored(kind: Kind, n: 1 | 2): { w: { target: Write["target"]; body: Rec }; intent: Intent[]; removes?: string } {
  const v = n === 1 ? "U1" : "U2";
  switch (kind) {
    case "card":
      return { w: stepW(S1, { card: { title: v } }), intent: [{ p: { t: "step", id: S1, f: "card", k: "title" }, v }] };
    case "notes": {
      const notes = n === 1 ? [note("A"), note("U1", 40)] : [note("A"), note("U1", 40), note("U2", 70)];
      return { w: stepW(S1, { notes }), intent: [{ p: { t: "step", id: S1, f: "notes" }, v: notes }] };
    }
    case "click": {
      const click = n === 1 ? { x: 20, y: 20 } : { x: 30, y: 30 };
      return { w: stepW(S1, { click }), intent: [{ p: { t: "step", id: S1, f: "click" }, v: click }] };
    }
    case "theme": {
      const accent = n === 1 ? "#111111" : "#222222";
      return { w: settingsW({ theme: { accent } }), intent: [{ p: { t: "settings", f: "theme", k: "accent" }, v: accent }] };
    }
    case "cta": {
      const cta = { label: v, url: "https://u.example/" };
      return { w: settingsW({ cta }), intent: [{ p: { t: "settings", f: "cta" }, v: cta }] };
    }
    case "reorder": {
      const steps = n === 1 ? [S2, S1, S3] : [S3, S2, S1];
      return { w: stepsW(steps, n === 1 ? [S1, S2, S3] : [S2, S1, S3]), intent: [{ p: { t: "steps", ch: CH }, v: steps }] };
    }
    case "removal":
      return n === 1 ? { w: stepsW([S1, S3], [S1, S2, S3]), intent: [{ p: { t: "gone", id: S2 }, v: true }], removes: S2 } : { w: stepsW([S1], [S1, S3]), intent: [{ p: { t: "gone", id: S3 }, v: true }], removes: S3 };
  }
}

/** What the other editor does for this kind of the author's change, or null where it means nothing for it. */
function otherOf(kind: Kind, o: (typeof OTHERS)[number]): { w: { target: Write["target"]; body: Rec }; intent: Intent[] } | null {
  const onStep = kind === "card" || kind === "notes" || kind === "click";
  const onSettings = kind === "theme" || kind === "cta";
  switch (o) {
    case "nothing":
      return null;
    case "other_key":
      if (kind === "card") return { w: stepW(S1, { card: { body: "O" } }), intent: [{ p: { t: "step", id: S1, f: "card", k: "body" }, v: "O" }] };
      if (kind === "theme") return { w: settingsW({ theme: { hotspot: "dot" } }), intent: [{ p: { t: "settings", f: "theme", k: "hotspot" }, v: "dot" }] };
      return null;
    case "same_key":
      if (kind === "card") return { w: stepW(S1, { card: { title: "O" } }), intent: [{ p: { t: "step", id: S1, f: "card", k: "title" }, v: "O" }] };
      if (kind === "theme") return { w: settingsW({ theme: { accent: "#999999" } }), intent: [{ p: { t: "settings", f: "theme", k: "accent" }, v: "#999999" }] };
      return null;
    case "other_field":
      if (onStep) return { w: stepW(S1, { zoom: true }), intent: [{ p: { t: "step", id: S1, f: "zoom" }, v: true }] };
      if (onSettings) return { w: settingsW({ spotlight_dim: 40 }), intent: [{ p: { t: "settings", f: "spotlight_dim" }, v: 40 }] };
      // A field of a step in the chapter (the one the author removes).
      return { w: stepW(S2, { zoom: true }), intent: [{ p: { t: "step", id: S2, f: "zoom" }, v: true }] };
    case "other_step":
      return { w: stepW(S3, { zoom: true }), intent: [{ p: { t: "step", id: S3, f: "zoom" }, v: true }] };
    case "replaced_whole":
      if (kind === "notes") return { w: stepW(S1, { notes: [note("X", 60)] }), intent: [{ p: { t: "step", id: S1, f: "notes" }, v: [note("X", 60)] }] };
      if (kind === "click") return { w: stepW(S1, { click: { x: 70, y: 70 } }), intent: [{ p: { t: "step", id: S1, f: "click" }, v: { x: 70, y: 70 } }] };
      if (kind === "cta") return { w: settingsW({ cta: { label: "O", url: "https://o.example/" } }), intent: [{ p: { t: "settings", f: "cta" }, v: { label: "O", url: "https://o.example/" } }] };
      return null;
    case "removed_step":
      if (onStep) return { w: stepsW([S2, S3], []), intent: [{ p: { t: "gone", id: S1 }, v: true }] };
      if (onSettings) return null;
      return { w: stepsW([S1, S3], []), intent: [{ p: { t: "gone", id: S2 }, v: true }] };
    case "removed_other_step":
      return { w: stepsW([S1, S2], []), intent: [{ p: { t: "steps", ch: CH }, v: [S1, S2] }] };
    case "reordered":
      return { w: stepsW([S3, S1, S2], []), intent: [{ p: { t: "steps", ch: CH }, v: [S3, S1, S2] }] };
  }
}

type Case = { kind: Kind; first: (typeof FIRSTS)[number]; other: (typeof OTHERS)[number]; fresh: number; waiting: (typeof WAITING)[number] };

/** Runs one case; answers what broke (empty: nothing), or null when the case cannot happen (the other editor's changes already go past the revision asked for). */
async function runCase(c: Case): Promise<string[] | null> {
  const server = cloneState(initial());
  let page = cloneState(server);
  const waits: (() => void)[] = [];
  const dropped: Dropped[] = [];
  const problems: string[] = [];
  const mine: Intent[] = [];
  const theirs: Intent[] = [];
  const first = authored(c.kind, 1);
  const other = otherOf(c.kind, c.other);
  let sent = 0;
  let invalid = false;
  let r0 = 0;
  let filler = 0;

  // The other editor, then unrelated changes elsewhere until the draft is `fresh` past the revision sent.
  const others = () => {
    if (other !== null && otherSends(server, other.w)) theirs.push(...other.intent);
    const need = r0 + c.fresh - server.rev;
    if (need < 0) invalid = true;
    for (let i = 0; i < need; i++) {
      const v = ++filler % 2 === 1 ? "anywhere" : "hotspot";
      otherSends(server, stepW(S4, { advance: v }));
    }
    if (filler > 0) theirs.push({ p: { t: "step", id: S4, f: "advance" }, v: filler % 2 === 1 ? "anywhere" : "hotspot" });
  };

  const s = createSaver(TOUR, snapOf(server), {
    send: (r) => {
      sent++;
      if (sent > 1) return Promise.resolve(serve(server, r));
      r0 = r.body.revision as number;
      if (c.first === "landed_lost") {
        serve(server, r);
        others();
        return Promise.resolve({ status: 0, data: null });
      }
      others();
      return Promise.resolve(c.first === "direct_409" ? serve(server, r) : { status: 0, data: null });
    },
    wait: (_ms, then) => void waits.push(then),
    read: () => Promise.resolve(snapOf(server)),
    resolved: (kept, d, snap, _why, rebuild) => {
      dropped.push(...d);
      if (rebuild) {
        page = stateOf(snap);
        for (const w of kept) apply(page, w);
      }
    },
    refused: (d) => problems.push("refused " + JSON.stringify(d)),
  });

  const author = (a: ReturnType<typeof authored>) => {
    apply(page, a.w);
    if (a.removes) s.removeStep(a.removes);
    s.add(copy(a.w) as Write);
    mine.push(...a.intent);
  };
  author(first);
  if (c.waiting === "same_field" || c.waiting === "several") author(authored(c.kind, 2));
  if (c.waiting === "elsewhere" || c.waiting === "several") author({ w: stepW(S4, { zoom: true }), intent: [{ p: { t: "step", id: S4, f: "zoom" }, v: true }] });
  if (c.waiting === "several") author({ w: settingsW({ autoplay: { enabled: true } }), intent: [{ p: { t: "settings", f: "autoplay", k: "enabled" }, v: true }] });

  for (let round = 0; round < 400; round++) {
    for (let i = 0; i < 30; i++) await Promise.resolve();
    const next = waits.shift();
    if (next) next();
    else if (!s.busy()) break;
  }
  if (invalid) return null;

  // Later intents of the same place replace earlier ones.
  const last = (list: Intent[]) => [...new Map(list.map((x) => [JSON.stringify(x.p), x])).values()];
  for (const x of last(mine)) if (canon(valueAt(server, x.p)) !== canon(x.v) && !named(dropped, x.p)) problems.push(`(a) yours lost unnamed: ${JSON.stringify(x.p)} = ${canon(x.v)}, server ${canon(valueAt(server, x.p))}`);
  for (const x of last(theirs)) if (canon(valueAt(server, x.p)) !== canon(x.v) && !named(dropped, x.p)) problems.push(`(b) theirs overwritten unnamed: ${JSON.stringify(x.p)} = ${canon(x.v)}, server ${canon(valueAt(server, x.p))}`);
  // Naming a change as dropped or replaced is only true when another editor changed that place (or removed its step, or the chapter).
  for (const d of dropped) if (!theirs.some((x) => named([d], x.p) || (x.p.t === "gone" && d.target.kind === "step" && d.target.stepId === x.p.id))) problems.push(`(a) named without another editor's change there: ${JSON.stringify(d)}`);
  if (s.state() !== "idle" || s.busy() || s.why() !== "") problems.push(`(c) not idle: ${s.state()} ${s.why()} ${s.pending().map((w) => keyOf(w.target)).join(",")}`);
  const a = snapOf(page);
  const b = snapOf(server);
  if (canon(Object.fromEntries(a.values)) !== canon(Object.fromEntries(b.values))) problems.push(`(d) page differs from server: page ${canon(Object.fromEntries(a.values))} server ${canon(Object.fromEntries(b.values))}`);
  return problems;
}

describe("editor queue: the case table against the draft API's rules", () => {
  for (const kind of KINDS) {
    it(`${kind}: every first attempt, other editor, revision and waiting change keeps the rule`, async () => {
      let ran = 0;
      const broken: string[] = [];
      for (const first of FIRSTS)
        for (const otherKind of OTHERS) {
          if (otherKind !== "nothing" && otherOf(kind, otherKind) === null) continue;
          for (const fresh of FRESH)
            for (const waiting of WAITING) {
              const c: Case = { kind, first, other: otherKind, fresh, waiting };
              const got = await runCase(c);
              if (got === null) continue;
              ran++;
              if (got.length > 0) broken.push(`${first} / ${otherKind} / +${fresh} / waiting ${waiting}: ${got.join(" | ")}`);
            }
        }
      // CASES_OUT=<file> writes every broken case there, for looking into a failure.
      if (process.env.CASES_OUT) (await import("node:fs")).appendFileSync(process.env.CASES_OUT, [`${kind} ${ran} ${broken.length}`, ...broken.map((b) => kind + ": " + b), ""].join("\n"));
      expect(ran).toBeGreaterThan(50);
      expect(broken.slice(0, 8), `${broken.length} of ${ran} cases broke`).toEqual([]);
    });
  }
});
