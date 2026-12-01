// Migration 0041 (replacing a shared item's file, Plan 7d P7) on a database that holds an online item
// at the version before it (Node only: the shared harness always applies every migration to an empty
// database). Two columns with no default but null: every existing row reads null and keeps everything
// else; the statements of the version before still run; a replacement can never be online, a moved
// claim's home is never its own item, a claim is retired only out of current, an item's last replace is
// never itself, and the ids hold only an item id; a second application stops at its first statement.
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const NAME = "0041_media_replace.sql";
const WS = "ws_" + "a".repeat(24);
const MED = "med_" + "c".repeat(24);
const REP = "med_" + "d".repeat(24);
const CLAIM = "e".repeat(24);

describe("migration 0041", () => {
  it("adds media.replaces and last_replace and media_object.home and retired_at, changes no row, lets the version before run on, holds their rules, and cannot run twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "dp-migrate-"));
    try {
      const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
      const at = files.indexOf(NAME);
      expect(at).toBeGreaterThan(0);
      expect(files[at - 1]).toBe("0040_publish_reuse.sql");
      expect(files[at + 1]).toBe("0042_subscription_price.sql");
      const before = join(root, "before");
      const upTo = join(root, "upto");
      await mkdir(before);
      await mkdir(upTo);
      for (const f of files.slice(0, at)) await copyFile(join(MIGRATIONS_DIR, f), join(before, f));
      for (const f of files.slice(0, at + 1)) await copyFile(join(MIGRATIONS_DIR, f), join(upTo, f));
      const db = new NodeDb(join(root, "db.sqlite"));
      try {
        expect(await migrate(db, before)).toEqual(files.slice(0, at));
        await db.run("INSERT INTO workspace (id, name, created_at) VALUES (?, 'Acme', 1)", [WS]);
        const item = (id: string, link: string, state: string) =>
          db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', 100, 1, 10, 10, NULL, 'Old', ?, 1, 2)", [id, WS, link, state]);
        await item(MED, "aaaaaaaaaaaaaaaaaaaa", "online");
        await db.run("INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, 0, ?, NULL, 100, 1, 1, 1)", [MED, CLAIM]);
        const rowsBefore = { media: await db.all("SELECT * FROM media"), objects: await db.all("SELECT * FROM media_object") };

        expect(await migrate(db, upTo)).toEqual([NAME]);
        // Every existing row reads null in the new columns and keeps everything else.
        const media = await db.all<Record<string, unknown>>("SELECT * FROM media");
        const objects = await db.all<Record<string, unknown>>("SELECT * FROM media_object");
        expect(media.map(({ replaces, last_replace, ...rest }) => [replaces, last_replace, rest])).toEqual(rowsBefore.media.map((r) => [null, null, r]));
        expect(objects.map(({ home, retired_at, ...rest }) => [home, retired_at, rest])).toEqual(rowsBefore.objects.map((r) => [null, null, r]));

        // The version before's statements, which never name the columns, still run.
        await item("med_" + "f".repeat(24), "bbbbbbbbbbbbbbbbbbbb", "uploading");
        await db.run("UPDATE media SET state = 'online' WHERE id = ?", ["med_" + "f".repeat(24)]);

        // A replacement names an item id, never its own, and is never online.
        await db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at, replaces) VALUES (?, ?, 'cccccccccccccccccccc', 'image', 'image/png', 50, 1, 5, 5, 'uploading', 3, ?)", [REP, WS, MED]);
        await expect(db.run("UPDATE media SET state = 'online' WHERE id = ?", [REP])).rejects.toThrow(/CHECK/);
        await expect(db.run("UPDATE media SET replaces = id WHERE id = ?", [REP])).rejects.toThrow(/CHECK/);
        await expect(db.run("UPDATE media SET replaces = 'med_nope' WHERE id = ?", [REP])).rejects.toThrow(/CHECK/);
        // A moved claim's home is an item id other than the item it belongs to.
        await db.run("UPDATE media_object SET home = ? WHERE media_id = ?", [REP, MED]);
        await expect(db.run("UPDATE media_object SET home = media_id WHERE media_id = ?", [MED])).rejects.toThrow(/CHECK/);
        await expect(db.run("UPDATE media_object SET home = 'x' WHERE media_id = ?", [MED])).rejects.toThrow(/CHECK/);
        // A claim is retired only once it is out of current; an item names a replace other than itself as its last.
        await expect(db.run("UPDATE media_object SET retired_at = 5 WHERE media_id = ?", [MED])).rejects.toThrow(/CHECK/);
        await db.run("UPDATE media_object SET current = 0, retired_at = 5 WHERE media_id = ?", [MED]);
        await db.run("UPDATE media SET last_replace = ? WHERE id = ?", [REP, MED]);
        await expect(db.run("UPDATE media SET last_replace = id WHERE id = ?", [MED])).rejects.toThrow(/CHECK/);

        // A second application stops at its first statement.
        const again = join(root, "again");
        await mkdir(again);
        await copyFile(join(MIGRATIONS_DIR, NAME), join(again, "9999_again.sql"));
        await expect(migrate(db, again)).rejects.toThrow(/duplicate column/);
      } finally {
        db.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
