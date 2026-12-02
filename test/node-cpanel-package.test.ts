// Runs the cPanel packager (npm run package:cpanel) for real: it compiles the Node build
// into a scratch folder and writes dist/cpanel/demo-platform-<version>-cpanel.tgz. The
// archive is then read back with a small tar reader written here, independent of the
// packager's writer, and with the system's own tar where there is one.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ARCHIVE_TOP_LEVEL, packageCpanel, tarGz, type PackageResult } from "../scripts/package-cpanel.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { FileStore } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";

/** No file is stored or read by the set-up rows the admin test writes. */
const NO_STORE: FileStore = { put: async () => {}, get: async () => null, delete: async () => {} };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p));
/** The sources that run in a browser only, bundled into the player's and the tour editor's generated modules, and never compiled into dist/. */
const BROWSER_ONLY = ["src/player/main.ts", "src/player/draw.ts", "src/editor/main.ts", "src/editor/view.ts", "src/clip/main.ts", "src/clip/worker.ts", "src/image/main.ts", "src/image/picker.ts", "src/draw/render.ts"];
/** The licence's text as committed (test/docs.test.ts pins the same). */
const LICENSE_SHA256 = "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0";
const VERSION = (JSON.parse(read("package.json").toString("utf8")) as { version: string }).version;

type Entry = { path: string; type: "file" | "dir"; mode: number; data: Buffer };

/** Reads a .tgz: plain ustar headers only, which is all the packager may write. */
function untar(tgz: Buffer): Entry[] {
  const tar = gunzipSync(tgz);
  const out: Entry[] = [];
  const text = (b: Buffer) => b.toString("utf8").replace(/\0.*$/s, "");
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    expect(text(h.subarray(257, 262)), "ustar magic").toBe("ustar");
    const prefix = text(h.subarray(345, 500));
    const path = (prefix ? prefix + "/" : "") + text(h.subarray(0, 100));
    const size = parseInt(text(h.subarray(124, 136)).trim(), 8);
    const flag = String.fromCharCode(h[156]);
    expect(["0", "5"], `${path}: entry type`).toContain(flag);
    // The header's checksum: the sum of its bytes with the checksum field as spaces.
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    expect(parseInt(text(h.subarray(148, 156)).trim(), 8), `${path}: checksum`).toBe(sum);
    out.push({ path, type: flag === "5" ? "dir" : "file", mode: parseInt(text(h.subarray(100, 108)).trim(), 8), data: Buffer.from(tar.subarray(at + 512, at + 512 + size)) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** Every file under a folder of the repository, as paths from the repository root. */
function walk(rel: string): string[] {
  return readdirSync(join(ROOT, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
}

describe("the cPanel archive", () => {
  let result: PackageResult;
  let entries: Entry[];
  let files: Entry[];
  const decoys = [join(ROOT, "dist", "cpanel", "decoy-earlier-archive.tgz"), join(ROOT, "dist", "decoy-stale-build.js")];

  beforeAll(async () => {
    // Leftovers a real checkout has in dist/: an earlier archive and a stale build file.
    mkdirSync(join(ROOT, "dist", "cpanel"), { recursive: true });
    for (const d of decoys) writeFileSync(d, "decoy\n");
    result = await packageCpanel({ root: ROOT, log: () => {} });
    entries = untar(readFileSync(result.file));
    files = entries.filter((e) => e.type === "file");
  }, 180_000);

  afterAll(() => {
    for (const d of decoys) rmSync(d, { force: true });
  });

  it("is written to dist/cpanel under the version from package.json", () => {
    expect(result.version).toBe(VERSION);
    expect(result.file).toBe(join(ROOT, "dist", "cpanel", `demo-platform-${VERSION}-cpanel.tgz`));
    expect(existsSync(result.file)).toBe(true);
  });

  it("holds exactly the listed top-level entries", () => {
    expect([...ARCHIVE_TOP_LEVEL].sort()).toEqual(["LICENSE", "THIRD-PARTY-NOTICES.md", "VERSION", "app.cjs", "cpanel.sh", "dist", "migrations", "package-lock.json", "package.json"]);
    expect([...new Set(entries.map((e) => e.path.split("/")[0]))].sort()).toEqual([...ARCHIVE_TOP_LEVEL].sort());
    for (const top of ["dist", "migrations"]) expect(entries.find((e) => e.path === `${top}/`)?.type, top).toBe("dir");
    for (const top of ["LICENSE", "THIRD-PARTY-NOTICES.md", "VERSION", "app.cjs", "cpanel.sh", "package-lock.json", "package.json"]) expect(files.some((e) => e.path === top), top).toBe(true);
    // No path is absolute, climbs out of the folder it is unpacked in, or is listed twice.
    for (const e of entries) expect(e.path, e.path).not.toMatch(/^\/|(^|\/)\.\.(\/|$)|\\/);
    expect(new Set(entries.map((e) => e.path)).size).toBe(entries.length);
  });

  it("carries the files of the repository unchanged", () => {
    const get = (p: string) => files.find((e) => e.path === p)?.data;
    expect(get("package.json")?.equals(read("package.json"))).toBe(true);
    expect(get("package-lock.json")?.equals(read("package-lock.json"))).toBe(true);
    expect(get("app.cjs")?.equals(read("deploy/cpanel/app.cjs"))).toBe(true);
    expect(get("cpanel.sh")?.equals(read("deploy/cpanel/cpanel.sh"))).toBe(true);
    expect(get("VERSION")?.toString("utf8")).toBe(`${VERSION}\n`);
    // The licence and the notices travel with every copy, byte for byte, with LF line ends.
    for (const notice of ["LICENSE", "THIRD-PARTY-NOTICES.md"]) {
      expect(get(notice)?.equals(read(notice)), notice).toBe(true);
      expect(get(notice)?.includes(13), notice).toBe(false);
    }
    expect(createHash("sha256").update(get("LICENSE") ?? Buffer.alloc(0)).digest("hex")).toBe(LICENSE_SHA256);
    const migrations = walk("migrations").sort();
    expect(files.filter((e) => e.path.startsWith("migrations/")).map((e) => e.path).sort()).toEqual(migrations);
    for (const m of migrations) expect(get(m)?.equals(read(m)), m).toBe(true);
    // Shell scripts must not carry Windows line ends, wherever the archive was built.
    expect(get("cpanel.sh")?.includes(13)).toBe(false);
    expect(get("app.cjs")?.includes(13)).toBe(false);
  });

  it("the script can be run as unpacked; everything else is a plain file", () => {
    for (const e of entries) {
      if (e.type === "dir") expect(e.mode, e.path).toBe(0o755);
      else expect(e.mode, e.path).toBe(e.path === "cpanel.sh" ? 0o755 : 0o644);
    }
  });

  it("dist holds the fresh Node build and nothing else", () => {
    const dist = files.filter((e) => e.path.startsWith("dist/")).map((e) => e.path);
    // One compiled file for every source file of the Node build, and no other file.
    const sources = walk("src")
      .filter((p) => p.endsWith(".ts") && !p.startsWith("src/cloudflare/") && !BROWSER_ONLY.includes(p) && !p.startsWith("src/player/vendor/") && !p.startsWith("src/docs/client/"))
      .map((p) => p.replace(/^src\//, "dist/").replace(/\.ts$/, ".js"));
    expect(dist.sort()).toEqual(sources.sort());
    expect(dist).toContain("dist/node/entry.js");
    expect(dist).toContain("dist/node/backup.js");
    // The player's script and stylesheet travel inside the build, as text.
    const assets = files.find((e) => e.path === "dist/player/assets.js")?.data.toString("utf8") ?? "";
    expect(assets).toContain("PLAYER_JS");
    expect(assets).toContain("PLAYER_CSS");
    // The start file's import target runs as a module: it imports, and it is not empty.
    expect(files.find((e) => e.path === "dist/node/entry.js")?.data.toString("utf8")).toMatch(/^import /m);
  });

  it("holds no source, test, settings, dependency or leftover file", () => {
    for (const e of entries) {
      const p = e.path;
      expect(p, p).not.toMatch(/(^|\/)(node_modules|src|test|tests|scripts|deploy|\.git|\.wrangler|data|\.data)(\/|$)/);
      // The repository's docs/ folder stays out. dist/docs/ is not it: that is the compiled
      // src/docs/, the documentation page, which the test above holds to the source files.
      expect(p.replace(/^dist\/docs\//, ""), p).not.toMatch(/(^|\/)docs(\/|$)/);
      expect(p, p).not.toMatch(/(^|\/)\.(env|dev\.vars)/);
      expect(p, p).not.toMatch(/\.(ts|map|sqlite|tgz|tar|gz|log)$/);
      expect(p, p).not.toMatch(/^dist\/(cpanel|cloudflare)(\/|$)/);
      expect(p, p).not.toMatch(/decoy/);
    }
    // The archive itself, and an earlier one beside it, are not swallowed into a new one.
    expect(existsSync(decoys[0])).toBe(true);
  });

  it("the system's tar lists the same entries", (ctx) => {
    // Run in the archive's folder with a relative name: GNU tar reads "C:" as a host name.
    const r = spawnSync("tar", ["-tzf", basename(result.file)], { cwd: dirname(result.file), encoding: "utf8", windowsHide: true });
    if (r.error || r.status === null) return ctx.skip("no tar program on this system");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout.split(/\r?\n/).filter(Boolean).sort()).toEqual(entries.map((e) => e.path).sort());
  });

  it("the mail worker ships beside the mailer and runs from the unpacked archive", () => {
    expect(files.map((e) => e.path)).toContain("dist/node/mail-worker.js");
    expect(files.map((e) => e.path)).toContain("dist/node/mail-thread.js");
    const home = mkdtempSync(join(tmpdir(), "dp-cpanel-mail-"));
    try {
      const app = join(home, "apps", "tours");
      for (const e of files) {
        const to = join(app, ...e.path.split("/"));
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, e.data);
      }
      // A send to a port with nothing behind it, from another working folder: `connect` with
      // nothing written can only come from the client inside the worker. A worker file that
      // was not found would end as `refused`, maybe sent.
      const script = [
        `const { workerMailer } = await import(${JSON.stringify(pathToFileURL(join(app, "dist", "node", "mail-thread.js")).href)});`,
        `const m = workerMailer({ host: "127.0.0.1", port: 9, user: "u", password: "made-up-password", from: "no-reply@example.com", helo: "app.example.com" });`,
        `await m.send({ to: "ada@example.com", subject: "Test", text: "x" }).then(() => console.log("sent"), (e) => console.log(e.name, e.reason, e.bodyWritten));`,
      ].join("\n");
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: home, encoding: "utf8", timeout: 60_000, windowsHide: true });
      expect(r.stderr).toBe("");
      expect(r.stdout).toBe("SmtpError connect false\n");
      expect(r.status).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("test_the_archive_holds_the_admin_command", async () => {
    expect(files.map((e) => e.path)).toContain("dist/node/admin.js");
    expect(files.map((e) => e.path)).toContain("migrations/0008_accounts.sql");
    // Unpacked as on the hosting, with its packages, its settings file beside it and a set-up
    // site's database: the shipped startup file runs the shipped command, as cpanel.sh admin does.
    const home = mkdtempSync(join(tmpdir(), "dp-cpanel-admin-"));
    try {
      const app = join(home, "apps", "tours");
      for (const e of entries) {
        const to = join(app, ...e.path.split("/"));
        if (e.type === "dir") {
          mkdirSync(to, { recursive: true });
        } else {
          mkdirSync(dirname(to), { recursive: true });
          writeFileSync(to, e.data);
        }
      }
      symlinkSync(join(ROOT, "node_modules"), join(app, "node_modules"), "junction");
      const data = join(home, "apps", "tours-data");
      mkdirSync(data);
      const db = new NodeDb(join(data, "db.sqlite"));
      try {
        await migrate(db, join(app, "migrations"));
        const deps = { db, drafts: NO_STORE, pub: NO_STORE, config: { publicImageBase: "", setupCode: null }, now: () => Date.now() };
        const w = await workspaceStatements(deps, "Acme", "typed-at-setup@example.com");
        await db.batch([...w.stmts, { sql: "INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, 1)", params: [w.workspaceId] }]);
      } finally {
        db.close();
      }
      writeFileSync(join(home, "apps", "tours-config.env"), `DATA_DIR=${data}\nSETUP_CODE=made-up-setup-code-0123456789abcdef\nTOURS_HOST=tours.example.com\nAPP_HOST=app.example.com\n`);
      const base: Record<string, string> = {};
      for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP"]) if (process.env[k] !== undefined) base[k] = process.env[k] as string;
      const r = spawnSync(process.execPath, ["app.cjs", "admin", "--email", "you@example.com", "--username", "robin"], { cwd: app, env: base, encoding: "utf8", timeout: 60_000, windowsHide: true });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      const out = r.stdout.split("\n");
      expect(out.slice(0, 4)).toEqual(['The admin account "robin" was created.', "Your tours, their links and your tokens stay exactly as they are.", "", "Open this link within 15 minutes to sign in:"]);
      expect(out[4]).toMatch(/^https:\/\/app\.example\.com\/signin\/link#c=dpl_[0-9a-f]{40}$/);
      expect(out.slice(5)).toEqual([""]);
      // Run directly, as in a container, it reads the same settings from the environment.
      const again = spawnSync(process.execPath, ["dist/node/admin.js", "first-admin", "--email", "you@example.com", "--username", "robin"], { cwd: app, env: { ...base, DATA_DIR: data }, encoding: "utf8", timeout: 60_000, windowsHide: true });
      expect(again.stdout).toBe("This site already has an admin. Nothing was changed.\n");
      expect(again.status).toBe(1);

      // The settings file is the command's only source: hosts exported in the shell do not move the link,
      // and its recovery line opens the gate for this run.
      const settings = join(home, "apps", "tours-config.env");
      writeFileSync(settings, `DATA_DIR=${data}\nSITE_HOST=tours.example.com\nRECOVERY_LINKS=on\n`);
      const shell = { ...base, APP_HOST: "app.other.example.com", TOURS_HOST: "tours.other.example.com", SITE_HOST: "site.other.example.com" };
      const recovered = spawnSync(process.execPath, ["app.cjs", "admin", "--email", "you@example.com"], { cwd: app, env: shell, encoding: "utf8", timeout: 60_000, windowsHide: true });
      expect(recovered.stderr).toBe("");
      expect(recovered.stdout.split("\n")).toEqual([
        "Open this link within 15 minutes to sign in:",
        expect.stringMatching(/^https:\/\/tours\.example\.com\/signin\/link#c=dpl_[0-9a-f]{40}$/),
        "Remove the line RECOVERY_LINKS=on from the settings file now.",
        "",
      ]);
      // No DATA_DIR in the file: the shell's does not count.
      writeFileSync(settings, "SITE_HOST=tours.example.com\n");
      const noData = spawnSync(process.execPath, ["app.cjs", "admin", "audit"], { cwd: app, env: { ...shell, DATA_DIR: data }, encoding: "utf8", timeout: 60_000, windowsHide: true });
      expect(noData.stdout).toBe("DATA_DIR is not set, so the site's data is not known. Nothing was changed.\n");
      expect(noData.status).toBe(1);
      // Run directly with the gate in its own environment, with or without the file's extension: refused.
      const off = "Recovery links are off. To get one, add the line RECOVERY_LINKS=on to the site's settings file, run this again, then remove the line.\n";
      for (const script of ["dist/node/admin.js", "dist/node/admin"]) {
        const direct = spawnSync(process.execPath, [script, "--email", "you@example.com"], { cwd: app, env: { ...base, DATA_DIR: data, SITE_HOST: "tours.example.com", RECOVERY_LINKS: "on" }, encoding: "utf8", timeout: 60_000, windowsHide: true });
        expect(direct.stdout, script).toBe(off);
        expect(direct.status, script).toBe(1);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("git ignores the output folder", (ctx) => {
    const r = spawnSync("git", ["check-ignore", "-q", "dist/cpanel/demo-platform-0.0.0-cpanel.tgz"], { cwd: ROOT, windowsHide: true });
    if (r.error || r.status === null || r.status > 1) return ctx.skip("git is not available, or this is not a checkout");
    expect(r.status).toBe(0);
  });

  it("can write somewhere else, and says so", async () => {
    const out = mkdtempSync(join(tmpdir(), "dp-cpanel-pkg-"));
    try {
      const lines: string[] = [];
      const again = await packageCpanel({ root: ROOT, outDir: out, log: (l) => lines.push(l) });
      expect(again.file).toBe(join(out, `demo-platform-${VERSION}-cpanel.tgz`));
      expect(untar(readFileSync(again.file)).map((e) => e.path)).toEqual(entries.map((e) => e.path));
      expect(lines.join("\n")).toContain(again.file);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 180_000);
});

describe("the archive writer", () => {
  it("refuses a path a plain tar header cannot hold, and unsafe paths", () => {
    const f = (path: string) => ({ path, data: Buffer.from("x"), mode: 0o644 });
    expect(() => tarGz([f("a/" + "b".repeat(101))], 0)).toThrow(/too long/);
    expect(() => tarGz([f("../outside")], 0)).toThrow(/unsafe path/);
    expect(() => tarGz([f("/etc/passwd")], 0)).toThrow(/unsafe path/);
    expect(() => tarGz([f("a/b"), f("a/b")], 0)).toThrow(/twice/);
  });

  it("splits a long path between the name and prefix fields, and adds each folder once", () => {
    const long = `${"d".repeat(60)}/${"e".repeat(60)}/file.js`;
    const got = untar(tarGz([{ path: long, data: Buffer.from("hello"), mode: 0o644 }, { path: "top.txt", data: Buffer.alloc(0), mode: 0o755 }], 0));
    expect(got.map((e) => e.path)).toEqual([`${"d".repeat(60)}/`, `${"d".repeat(60)}/${"e".repeat(60)}/`, long, "top.txt"]);
    expect(got[2].data.toString("utf8")).toBe("hello");
    expect(got[3].mode).toBe(0o755);
  });
});
