// The fence for a plan given for free (migration 0050) on every page and answer that decides the stamp,
// the credit line, the own brand, the own stamp, the allowance or whether links are up: every call in
// src/ of the SQL copies of those rules hands them the request's clock, so no page decides as if the
// plan did not exist. TypeScript already refuses a call without the argument (it is required); this
// also refuses one that passes the clock as nothing (null, undefined, false) or reads the billing row
// without the grant's columns, which the type would let through. Node only: it reads the source.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/**
 * Each rule, which argument (counted from 0) carries the clock or the grant's columns, and for
 * linksUpSql the argument that carries the database's level apart from its time (`endAt`).
 */
const RULES: Readonly<Record<string, { clockAt: number; args: number; endAt?: number }>> = {
  creditSql: { clockAt: 3, args: 4 },
  brandSql: { clockAt: 3, args: 4 },
  brandAllowedSql: { clockAt: 1, args: 2 },
  allowanceSqlOf: { clockAt: 1, args: 2 },
  linksUpSql: { clockAt: 2, args: 4, endAt: 3 },
  CONTENT_REMOVED_SQL: { clockAt: 1, args: 2 },
  billingColumnsSql: { clockAt: 1, args: 2 },
};

/** A literal that is no clock or no database level: nothing, a number, or a fixed level. */
const LITERAL = /^(?:null|undefined|false|true|"end"|'end'|-?[0-9][0-9_.e]*)$/;
const IDENT = /^[A-Za-z_$][\w$]*$/;

/** True when `name` is declared at the top level of `text` (a module-level value: a clock captured at load). */
function moduleLevel(text: string, name: string): boolean {
  return new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${name}\\b`, "m").test(text);
}

/**
 * What is wrong with a time expression, or null: it must be a call made at the call site (deps.now(),
 * Math.floor(now)) or a name threaded in (a parameter or a local), never a literal number and never a
 * value fixed when the module loads.
 */
function badTime(text: string, expr: string): string | null {
  if (LITERAL.test(expr)) return `the time is ${expr}`;
  if (IDENT.test(expr) && moduleLevel(text, expr)) return `the time ${expr} is fixed when the module loads`;
  const names = expr.match(/[A-Za-z_$][\w$]*/g) ?? [];
  for (const n of names) if (/^[A-Z][A-Z0-9_]+$/.test(n) && moduleLevel(text, n)) return `the time reads ${n}, fixed when the module loads`;
  return null;
}

/**
 * What is wrong with a database level (withEnd), or null: never a literal that leaves the grant out
 * (true reads it in full, and on a database before 0050 the statement's own fallback runs), never a
 * module-level value.
 */
function badLevel(text: string, expr: string): string | null {
  if (expr !== "true" && LITERAL.test(expr)) return `the database level is ${expr}`;
  if (IDENT.test(expr) && moduleLevel(text, expr)) return `the database level ${expr} is fixed when the module loads`;
  return null;
}

/** The properties of an object literal written `{ a: x, b }`, by name. */
function propsOf(literal: string): Map<string, string> | null {
  const inner = literal.slice(1, -1);
  const out = new Map<string, string>();
  for (const part of argsAt(`(${inner})`, 0)) {
    const m = /^([A-Za-z_$][\w$]*)\s*(?::\s*([\s\S]+))?$/.exec(part);
    if (m === null) return null;
    out.set(m[1]!, (m[2] ?? m[1]!).trim());
  }
  return out;
}

/** What is wrong with a clock argument (a GrantAt, a level or a time, by the rule), or null. */
function badClock(text: string, rule: string, expr: string): string | null {
  if (rule === "linksUpSql") return badTime(text, expr);
  if (rule === "billingColumnsSql" || rule === "CONTENT_REMOVED_SQL") return badLevel(text, expr);
  if (LITERAL.test(expr)) return `the clock is ${expr}`;
  if (expr.startsWith("{")) {
    const props = propsOf(expr);
    if (props === null || !props.has("now") || !props.has("withEnd") || props.size !== 2) return `the clock ${expr} is not { now, withEnd }`;
    return badTime(text, props.get("now")!) ?? badLevel(text, props.get("withEnd")!);
  }
  if (IDENT.test(expr) && moduleLevel(text, expr)) return `the clock ${expr} is fixed when the module loads`;
  return null;
}

/**
 * Calls whose clock argument is a literal on purpose, each with its reason. The fallbacks below are
 * the second half of a pair whose first half reads the grant: they run only on a database before
 * migration 0050, which has no grant to read.
 */
const LITERAL_ALLOWED: Readonly<Record<string, string>> = {
  'connect.ts: CONTENT_REMOVED_SQL("w", false)': "the fallback of the line above it, on a database before migration 0050 (isBeforeGrantedPlan)",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}

/** The arguments of the call whose "(" is at `open`, split at the top level. */
function argsAt(text: string, open: number): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let quote: string | null = null;
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      cur += ch;
      if (ch === "\\") {
        cur += text[++i] ?? "";
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if ("([{".includes(ch)) depth++;
    if (")]}".includes(ch)) {
      if (depth === 0) {
        out.push(cur.trim());
        return out.filter((a, n) => a !== "" || n < out.length - 1);
      }
      depth--;
    }
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  throw new Error("unclosed call");
}

describe("every call of a plan-dependent rule hands it the clock", () => {
  const calls: { where: string; rule: string; args: string[]; text: string }[] = [];
  /** Every use of a rule's name that is not a direct call, an import of its own name, its definition or a comment: an alias or a value passed on, which would let a call escape this fence. */
  const aliases: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    const where = file.slice(SRC.length).replace(/\\/g, "/");
    for (const rule of Object.keys(RULES)) {
      for (const m of text.matchAll(new RegExp(`\\b${rule}\\b`, "g"))) {
        const at = m.index!;
        const before = text.slice(Math.max(0, at - 40), at);
        const lineStart = text.lastIndexOf("\n", at) + 1;
        const line = text.slice(lineStart, text.indexOf("\n", at) === -1 ? text.length : text.indexOf("\n", at));
        // Words in comments and in strings of text are no uses.
        if (text.slice(lineStart, at).includes("//") || /^\s*(?:\*|\/\*\*)/.test(line)) continue;
        const after = text.slice(at + rule.length);
        if (after.startsWith("(")) {
          // The definitions themselves are no calls.
          if (/(?:function|const)\s+$/.test(before)) continue;
          calls.push({ where, rule, args: argsAt(text, at + rule.length), text });
          continue;
        }
        // Its definition (`export const X =`, `export function X<`), an import or export of its own name (never `as` another).
        if (/(?:function|const)\s+$/.test(before)) continue;
        if (/^\s*(?:as\b)/.test(after)) {
          aliases.push(`${where}: ${line.trim()}`);
          continue;
        }
        if (/^\s*import\b|^\s*export\s*\{|^\s*\}?\s*from\b/.test(line) || /^\s+[A-Za-z_$, ]*$/.test(line) && /\bimport\s*\{[^}]*$/.test(text.slice(Math.max(0, lineStart - 2000), lineStart))) continue;
        if (/^\s*(?:type\s+)?[A-Za-z_$]+,?\s*$/.test(line) && /\bimport\s*\{[^}]*$/.test(text.slice(Math.max(0, lineStart - 2000), lineStart))) continue;
        // `typeof rule` in a type and a property named so are not the function itself.
        if (/typeof\s+$/.test(before) || /\.\s*$/.test(before) || /^\s*:/.test(after)) continue;
        aliases.push(`${where}: ${line.trim()}`);
      }
    }
  }

  it("finds the calls: the pages, the item pages, the restricted page, the logo, /api/v1/me, the uploads' stamp, the draft preview, the allowance", () => {
    const files = new Set(calls.map((c) => c.where));
    for (const f of ["page.ts", "access.ts", "media.ts", "tours.ts", "uploads.ts", "draft-view.ts", "workspace-brand.ts", "usage.ts", "viewing.ts", "publish.ts", "connect.ts"]) expect(files, f).toContain(f);
    expect(calls.length).toBeGreaterThan(25);
  });

  it("each passes every argument, and the clock as a value, never as nothing", () => {
    const problems: string[] = [];
    for (const c of calls) {
      const spec = RULES[c.rule]!;
      const label = `${c.where}: ${c.rule}(${c.args.join(", ")})`;
      if (c.args.length < spec.args) {
        problems.push(`${label}: ${c.args.length} of ${spec.args} arguments`);
        continue;
      }
      if (Object.hasOwn(LITERAL_ALLOWED, label)) continue;
      const bad = badClock(c.text, c.rule, c.args[spec.clockAt]!) ?? (spec.endAt === undefined ? null : badLevel(c.text, c.args[spec.endAt]!));
      if (bad !== null) problems.push(`${label}: ${bad}`);
    }
    expect(problems).toEqual([]);
    // Every allowed literal is still a call of the source, so the list cannot hide a new one.
    for (const key of Object.keys(LITERAL_ALLOWED)) expect(calls.map((c) => `${c.where}: ${c.rule}(${c.args.join(", ")})`), key).toContain(key);
  });

  it("no rule is called through another name or passed on as a value", () => {
    expect(aliases).toEqual([]);
  });

  it("the checks catch what they are for: a literal time, a fixed level, a clock fixed at load, an alias", () => {
    const text = "const NOW = Date.now();\nconst AT = { now: 1, withEnd: true };\nfunction f(at: GrantAt) {}\n";
    expect(badClock(text, "creditSql", "{ now: deps.now(), withEnd: false }")).toBe("the database level is false");
    expect(badClock(text, "creditSql", "{ now: 0, withEnd }")).toBe("the time is 0");
    expect(badClock(text, "creditSql", "{ now: NOW, withEnd }")).toBe("the time NOW is fixed when the module loads");
    expect(badClock(text, "creditSql", "{ now: NOW + 1, withEnd }")).toBe("the time reads NOW, fixed when the module loads");
    expect(badClock(text, "creditSql", "AT")).toBe("the clock AT is fixed when the module loads");
    expect(badClock(text, "creditSql", "{ now: deps.now(), withEnd, extra: 1 }")).toMatch(/is not \{ now, withEnd \}/);
    expect(badClock(text, "linksUpSql", "1700000000000")).toBe("the time is 1700000000000");
    expect(badClock(text, "billingColumnsSql", '"end"')).toBe('the database level is "end"');
    expect(badClock(text, "creditSql", "{ now: deps.now(), withEnd }")).toBeNull();
    expect(badClock(text, "creditSql", "at")).toBeNull();
    expect(badClock(text, "linksUpSql", "Math.floor(now)")).toBeNull();
  });

  it("the page's lookup reads the credit and the brand at the request's clock", () => {
    const page = readFileSync(join(SRC, "page.ts"), "utf8");
    expect(page).toContain('creditSql(config, "t.workspace_id", column, at)');
    expect(page).toContain('brandSql(config, "t.workspace_id", brand, at)');
    expect(page.match(/pageSql\(deps\.config, \{ now: deps\.now\(\), withEnd \}/g)).toHaveLength(2);
  });
});
