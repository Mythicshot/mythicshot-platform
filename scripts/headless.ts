// A small headless-browser driver for the clip editor's checks (scripts/clip-browser-check.ts,
// scripts/clip-e2e.ts): an installed Chrome or Edge through the DevTools protocol, or Firefox
// through WebDriver BiDi, each started with --headless and a throwaway profile in the OS temp
// folder (prefix dp-), never a window. No dependency: Node's own WebSocket and fetch. Not part of
// the app or of the test suite; a bundled Chromium would not do, since it has no H.264.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type BrowserName = "chrome" | "edge" | "firefox";

const PATHS: Record<BrowserName, string[]> = {
  chrome: ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  edge: ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/microsoft-edge"],
  firefox: ["C:/Program Files/Mozilla Firefox/firefox.exe", "/usr/bin/firefox", "/Applications/Firefox.app/Contents/MacOS/firefox"],
};

export function browserPath(name: BrowserName): string | null {
  return PATHS[name].find((p) => existsSync(p)) ?? null;
}

export type Page = {
  /** Evaluates an expression in the page (a promise is awaited) and answers its value, which must be JSON. */
  evaluate<T = unknown>(expression: string): Promise<T>;
  navigate(url: string): Promise<void>;
  /** Sets a cookie for `url`'s host: secure, HTTP-only, SameSite=Lax, as the site's session cookie is. */
  setCookie(name: string, value: string, url: string): Promise<void>;
  /** Chrome and Edge only: the page's size, and a PNG of what it shows. */
  setViewport?(width: number, height: number): Promise<void>;
  screenshot?(): Promise<Buffer>;
  /** Chrome and Edge only: downloads saved into `dir` without asking (never the user's own Downloads folder). */
  allowDownloads?(dir: string): Promise<void>;
  /** The browser's own process id, for measuring its memory. */
  pid: number | undefined;
  /** The profile folder, which names every process of this browser on its command line. */
  profile: string;
  close(): Promise<void>;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => T | null | Promise<T | null>, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await wait(100);
  }
}

/** A JSON-RPC connection over a WebSocket: id-matched answers. */
function rpc(url: string) {
  const ws = new WebSocket(url);
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: unknown; type?: string; message?: string };
    if (typeof m.id !== "number") return;
    const p = pending.get(m.id);
    if (p === undefined) return;
    pending.delete(m.id);
    if (m.error !== undefined && m.type !== "success") p.reject(new Error(JSON.stringify(m.error) + (m.message ? `: ${m.message}` : "")));
    else p.resolve(m.result);
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error(`could not connect to ${url}`)));
  });
  return {
    opened,
    send<T = unknown>(method: string, params: unknown = {}, extra: Record<string, unknown> = {}): Promise<T> {
      const id = next++;
      ws.send(JSON.stringify({ id, method, params, ...extra }));
      return new Promise<T>((resolve, reject) => pending.set(id, { resolve: resolve as (v: unknown) => void, reject }));
    },
    close: () => ws.close(),
  };
}

function kill(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
    setTimeout(resolve, 5000);
  });
}

function removeProfile(dir: string): void {
  for (let i = 0; i < 10; i++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows keeps a file open for a moment after the browser exits.
    }
  }
}

/** Starts a headless browser on about:blank and answers the page. */
export async function launch(name: BrowserName): Promise<Page> {
  const exe = browserPath(name);
  if (exe === null) throw new Error(`${name} is not installed where this script looks`);
  const profile = mkdtempSync(join(tmpdir(), `dp-w4a-${name}-`));
  return name === "firefox" ? launchFirefox(exe, profile) : launchChromium(exe, profile);
}

async function launchChromium(exe: string, profile: string): Promise<Page> {
  const child = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio", "about:blank"], { stdio: "ignore", windowsHide: true });
  const portFile = join(profile, "DevToolsActivePort");
  const port = await waitFor("the DevTools port", () => (existsSync(portFile) ? (readFileSync(portFile, "utf8").split("\n")[0]?.trim() || null) : null));
  const targets = await waitFor("a page target", async () => {
    const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    return list.find((t) => t.type === "page") ?? null;
  });
  const c = rpc(targets.webSocketDebuggerUrl);
  await c.opened;
  await c.send("Runtime.enable");
  await c.send("Page.enable");
  const evaluate = async <T,>(expression: string): Promise<T> => {
    const r = await c.send<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails !== undefined) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "exception");
    return r.result.value as T;
  };
  return {
    pid: child.pid,
    profile,
    evaluate,
    async navigate(url: string) {
      await c.send("Page.navigate", { url });
      await waitFor("the page to load", async () => ((await evaluate<string>("document.readyState")) === "complete" && (await evaluate<string>("location.href")) === url ? true : null));
    },
    async setCookie(name: string, value: string, url: string) {
      await c.send("Network.enable");
      await c.send("Network.setCookie", { name, value, url, secure: true, httpOnly: true, sameSite: "Lax", path: "/" });
    },
    async setViewport(width: number, height: number) {
      await c.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    },
    async screenshot() {
      const r = await c.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      return Buffer.from(r.data, "base64");
    },
    async allowDownloads(dir: string) {
      try {
        await c.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
      } catch {
        await c.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
      }
    },
    async close() {
      c.close();
      await kill(child);
      removeProfile(profile);
    },
  };
}

async function launchFirefox(exe: string, profile: string): Promise<Page> {
  // A profile that neither checks for updates nor opens a first-run page.
  writeFileSync(
    join(profile, "user.js"),
    ['user_pref("browser.shell.checkDefaultBrowser", false);', 'user_pref("app.update.enabled", false);', 'user_pref("datareporting.policy.dataSubmissionEnabled", false);', 'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);', 'user_pref("browser.aboutwelcome.enabled", false);', 'user_pref("remote.prefs.recommended", true);'].join("\n"),
  );
  const port = 9300 + Math.floor(Math.random() * 500);
  const child = spawn(exe, ["-headless", "-no-remote", "-profile", profile, `--remote-debugging-port=${port}`, "about:blank"], { stdio: "ignore", windowsHide: true, env: { ...process.env, MOZ_HEADLESS: "1" } });
  const c = await waitFor("the BiDi port", async () => {
    try {
      const x = rpc(`ws://127.0.0.1:${port}/session`);
      await x.opened;
      return x;
    } catch {
      return null;
    }
  }, 30_000);
  await c.send("session.new", { capabilities: {} });
  const tree = await c.send<{ contexts: { context: string }[] }>("browsingContext.getTree", {});
  const context = tree.contexts[0].context;
  return {
    pid: child.pid,
    profile,
    async evaluate<T>(expression: string): Promise<T> {
      const r = await c.send<{ type: string; result?: { type: string; value?: unknown }; exceptionDetails?: { text?: string } }>("script.evaluate", {
        expression: `(async () => JSON.stringify(await (${expression})))()`,
        target: { context },
        awaitPromise: true,
        resultOwnership: "none",
      });
      if (r.type !== "success") throw new Error(r.exceptionDetails?.text ?? "exception");
      const v = r.result?.value;
      return (typeof v === "string" ? JSON.parse(v) : undefined) as T;
    },
    async navigate(url: string) {
      await c.send("browsingContext.navigate", { context, url, wait: "complete" });
    },
    async setCookie(name: string, value: string, url: string) {
      await c.send("storage.setCookie", { cookie: { name, value: { type: "string", value }, domain: new URL(url).hostname, path: "/", secure: true, httpOnly: true, sameSite: "lax" } });
    },
    async close() {
      try {
        await Promise.race([c.send("browser.close", {}), wait(3000)]);
      } catch {
        // Already gone.
      }
      c.close();
      await kill(child);
      removeProfile(profile);
    },
  };
}

/**
 * The memory of every process of one browser (those whose command line names its profile), sampled
 * twice a second by one PowerShell loop on Windows: the peak of their summed private bytes. Answers
 * a stop function that ends the loop and gives the peak in bytes (0 where it cannot be measured).
 */
export function watchMemory(profile: string): () => Promise<number> {
  if (process.platform !== "win32") return async () => 0;
  const needle = profile.replaceAll("'", "''");
  const script = `$p=0; while ($true) { $s=(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${needle}*' } | Measure-Object -Property PrivatePageCount -Sum).Sum; if ($s -gt $p) { $p=$s; [Console]::Out.WriteLine($p); [Console]::Out.Flush() }; Start-Sleep -Milliseconds 500 }`;
  const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let peak = 0;
  ps.stdout.on("data", (d: Buffer) => {
    for (const line of d.toString().split(/\r?\n/)) if (/^\d+$/.test(line.trim())) peak = Math.max(peak, Number(line.trim()));
  });
  return async () => {
    await kill(ps);
    return peak;
  };
}
