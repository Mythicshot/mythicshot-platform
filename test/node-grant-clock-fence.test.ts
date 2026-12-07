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

/** Each rule, and which argument (counted from 0) carries the clock or the grant's columns. */
const RULES: Readonly<Record<string, { clockAt: number; args: number }>> = {
  creditSql: { clockAt: 3, args: 4 },
  brandSql: { clockAt: 3, args: 4 },
  brandAllowedSql: { clockAt: 1, args: 2 },
  allowanceSqlOf: { clockAt: 1, args: 2 },
  linksUpSql: { clockAt: 2, args: 4 },
  CONTENT_REMOVED_SQL: { clockAt: 1, args: 2 },
  billingColumnsSql: { clockAt: 1, args: 2 },
};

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
  const calls: { where: string; rule: string; args: string[] }[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const rule of Object.keys(RULES)) {
      for (const m of text.matchAll(new RegExp(`\\b${rule}\\(`, "g"))) {
        const before = text.slice(Math.max(0, m.index! - 40), m.index!);
        // The definitions themselves, and words in comments, are no calls.
        if (/(?:function|const)\s+$/.test(before) || /\/\/[^\n]*$/.test(before) || /^\s*\*[^\n]*$/.test(before.split("\n").at(-1) ?? "")) continue;
        calls.push({ where: file.slice(SRC.length).replace(/\\/g, "/"), rule, args: argsAt(text, m.index! + rule.length) });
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
      const clock = c.args[spec.clockAt]!;
      if (/^(?:null|undefined|false|"end"|0)$/.test(clock) && !Object.hasOwn(LITERAL_ALLOWED, label)) problems.push(`${label}: the clock is ${clock}`);
    }
    expect(problems).toEqual([]);
    // Every allowed literal is still a call of the source, so the list cannot hide a new one.
    for (const key of Object.keys(LITERAL_ALLOWED)) expect(calls.map((c) => `${c.where}: ${c.rule}(${c.args.join(", ")})`), key).toContain(key);
  });

  it("the page's lookup reads the credit and the brand at the request's clock", () => {
    const page = readFileSync(join(SRC, "page.ts"), "utf8");
    expect(page).toContain('creditSql(config, "t.workspace_id", column, at)');
    expect(page).toContain('brandSql(config, "t.workspace_id", brand, at)');
    expect(page.match(/pageSql\(deps\.config, \{ now: deps\.now\(\), withEnd \}/g)).toHaveLength(2);
  });
});
