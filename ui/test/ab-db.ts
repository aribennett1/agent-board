// A temp SQLite board for tests that run bin/ab.mjs (ab only stores to SQLite; AB_FILE file mode was retired).
// const db = abDb(); spawn ab with { ...db.env }; db.write(board) seeds the board doc; db.read() returns it as stored.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Board } from "../src/data/types";

// Vite rewrites a static import of node:sqlite (and so of src/db.ts), so load it the way bin/ab.mjs does.
const { DatabaseSync } = createRequire(join(process.cwd(), "package.json"))("node:sqlite");
type Db = InstanceType<typeof DatabaseSync>;
const open = (path: string): Db => new DatabaseSync(path);
// The repo's src/db.ts creates the schema (run in a child node: it is TypeScript the UI's vite cannot load).
const DB_TS = pathToFileURL(join(process.cwd(), "..", "src/db.ts")).href;
const createSchema = (path: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `import { open } from ${JSON.stringify(DB_TS)}; open(${JSON.stringify(path)}).close();`], { stdio: "pipe" });

/** The env for a bin/ab.mjs child on this DB: telemetry off (as test/helpers.ts abEnv), no server; AB_FILE stays empty (a set one exits 2). */
export const dbEnv = (path: string): NodeJS.ProcessEnv => ({ ...process.env, AGENT_BOARD_DB: path, AB_NO_SERVER: "1", AB_FILE: "", AB_TELEMETRY_DISABLE: "1" });

/** The stored board doc of the DB at path, parsed (rows folded as stored, not hydrated). */
export function readDoc(path: string): Board {
  const db = open(path);
  try { return JSON.parse((db.prepare("SELECT json FROM ui_doc WHERE key = 'board'").get() as { json: string }).json); } finally { db.close(); }
}

export function abDb(prefix = "ab-ui-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "board.db");
  createSchema(path);
  const env = dbEnv(path);
  const withDb = <T>(fn: (db: Db) => T): T => {
    const db = open(path);
    try { return fn(db); } finally { db.close(); }
  };
  return {
    dir, path, env,
    /** Store the board doc exactly as given (ui_doc 'board', as ab's docPut does). */
    write: (board: unknown) => withDb((db) => void db.prepare("INSERT INTO ui_doc (key, json, updated_at) VALUES ('board', ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at").run(JSON.stringify(board), new Date().toISOString())),
    /** The stored board doc, parsed (rows folded as stored, not hydrated). */
    read: (): Board => readDoc(path),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
