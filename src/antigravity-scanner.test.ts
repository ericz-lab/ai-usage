import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityModel, decodeMessage, scanAntigravity } from "./antigravity-scanner.ts";
import { Store } from "./store.ts";

// ---- a minimal protobuf writer: numbers are varints, strings and nested messages are length-delimited
type Value = number | string | Uint8Array;
const varint = (n: number): number[] => {
  const out: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
};
const msg = (...fields: [number, Value][]): Uint8Array =>
  new Uint8Array(
    fields.flatMap(([f, v]) => {
      if (typeof v === "number") return [...varint(f * 8), ...varint(v)];
      const b = typeof v === "string" ? new TextEncoder().encode(v) : v;
      return [...varint(f * 8 + 2), ...varint(b.length), ...b];
    }),
  );
const at = (s: number) => msg([1, s], [2, 500_000_000]);
const usage = (id: string, input: number, output: number, cacheRead: number, modelEnum = 1532) => msg([1, modelEnum], [2, input], [3, output], [5, cacheRead], [9, 1], [10, output - 1], [11, id]);

const SID = "conv-1";
const T0 = 1_796_043_000;
const neon = (u: Uint8Array) => msg([1, msg([4, u], [19, "gemini-4-neon"])]);

async function appDir(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "agy-"));
  await mkdir(join(dir, "conversations"));
  return { dir, path: join(dir, "conversations", `${SID}.db`) };
}

/** A WAL-mode conversation, left open so the test decides when the WAL is checkpointed. */
function conversation(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
  db.query("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(msg([1, msg([1, "file:///home/me/work/my%20app"], [4, "main"])], [2, at(T0)]));
  return db;
}
const step = (db: Database, idx: number, m: Uint8Array) => db.query("INSERT INTO steps VALUES (?, ?)").run(idx, m);
const gen = (db: Database, idx: number, m: Uint8Array) => db.query("INSERT INTO gen_metadata VALUES (?, ?)").run(idx, m);

/** Closes the way Antigravity leaves an idle conversation: everything in the main file, still in WAL mode. */
function settle(db: Database) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

function summaries(dir: string, title: string, parent = "") {
  const db = new Database(join(dir, "conversation_summaries.db"), { create: true });
  db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT)");
  db.query("INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?)").run(SID, title, parent);
  db.close();
}

describe("scanAntigravity", () => {
  test("merges both tables by response id, counts step-only compactions once and skips failed calls", async () => {
    const { dir, path } = await appDir();
    const db = conversation(path);
    gen(db, 0, neon(usage("r1", 100, 20, 30)));
    gen(db, 1, msg([1, msg([4, msg([1, 1532])])])); // a failed call: a model enum and nothing else
    step(db, 0, msg([1, at(T0 + 1)]));
    step(db, 1, msg([1, at(T0 + 2)], [9, usage("r1", 100, 20, 30)]));
    step(db, 2, msg([1, at(T0 + 3)], [4, msg([1, "call"], [2, "run_command"])]));
    step(db, 3, msg([1, at(T0 + 9)], [9, usage("r2", 7, 8, 500)]));
    settle(db);
    summaries(dir, "Fix the build");

    const store = new Store(":memory:");
    const r = await scanAntigravity(store, [dir, join(dir, "missing")]);
    expect(r).toMatchObject({ dirs: [join(dir, "conversations")], files: 1, newFiles: 1, turns: 2, sessions: 1, error: null });
    const turns = store.turnsBetween(0, Number.MAX_SAFE_INTEGER);
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ session_id: SID, ts: (T0 + 2) * 1000 + 500, model: "gemini-4-neon", input: 100, output: 20, cache_read: 30, cache_write: 0, tool: "run_command", message_id: "agy:r1", subagent: 0 });
    expect(turns[1]).toMatchObject({ ts: (T0 + 9) * 1000 + 500, model: "gemini-4-neon", cache_read: 500, message_id: "agy:r2" });
    expect(store.sessionsSince(0)[0]).toMatchObject({ cwd: "/home/me/work/my app", project: "work/my app", branch: "main", first_ts: T0 * 1000 + 500, topic: "Fix the build" });
    store.close();
  });

  test("an idle database is read without creating files beside it, and skipped until its title changes", async () => {
    const { dir, path } = await appDir();
    const db = conversation(path);
    gen(db, 0, neon(usage("r1", 1, 2, 3)));
    step(db, 0, msg([1, at(T0)], [9, usage("r1", 1, 2, 3)]));
    settle(db);
    for (const f of await readdir(join(dir, "conversations"))) if (f !== `${SID}.db`) await Bun.file(join(dir, "conversations", f)).delete();

    const store = new Store(":memory:");
    expect(await scanAntigravity(store, [dir])).toMatchObject({ newFiles: 1, error: null });
    expect(await readdir(join(dir, "conversations"))).toEqual([`${SID}.db`]);
    expect(await scanAntigravity(store, [dir])).toMatchObject({ files: 1, newFiles: 0, updatedFiles: 0 });

    summaries(dir, "Named later", "parent-1");
    expect(await scanAntigravity(store, [dir])).toMatchObject({ updatedFiles: 1 });
    expect(store.sessionsSince(0)[0]!.topic).toBe("Named later");
    expect(store.turnsBetween(0, Number.MAX_SAFE_INTEGER)).toMatchObject([{ subagent: 1, agent_id: SID }]);
    store.close();
  });

  test("rows that are still in the WAL are read", async () => {
    const { dir, path } = await appDir();
    const db = conversation(path);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const store = new Store(":memory:");
    expect(await scanAntigravity(store, [dir])).toMatchObject({ newFiles: 1, turns: 0 });
    gen(db, 0, neon(usage("r1", 1, 2, 3)));
    expect(await scanAntigravity(store, [dir])).toMatchObject({ updatedFiles: 1, turns: 1, error: null });
    expect(store.turnsBetween(0, Number.MAX_SAFE_INTEGER)[0]!.ts).toBe(T0 * 1000 + 500);
    // The step arrives: the same turn, now with its own time.
    step(db, 0, msg([1, at(T0 + 5)], [9, usage("r1", 1, 2, 3)]));
    await scanAntigravity(store, [dir]);
    expect(store.turnsBetween(0, Number.MAX_SAFE_INTEGER).map((t) => t.ts)).toEqual([(T0 + 5) * 1000 + 500]);
    db.close();
    store.close();
  });

  test("a broken file is reported and retried, and the others are still read", async () => {
    const { dir, path } = await appDir();
    const db = conversation(path);
    gen(db, 0, neon(usage("r1", 1, 2, 3)));
    settle(db);
    const broken = join(dir, "conversations", "a-broken.db");
    await writeFile(broken, "not a database");
    const store = new Store(":memory:");
    const r = await scanAntigravity(store, [dir]);
    expect(r.error).toContain("a-broken.db");
    expect(r.turns).toBe(1);
    expect(store.fileState(broken)).toBeNull();
    store.close();
  });
});

test("model ids lose the routing and effort suffixes", () => {
  expect(antigravityModel("gemini-4-hydrogen-tiered-high")).toBe("gemini-4-hydrogen");
  expect(antigravityModel("claude-opus-5-5-medium")).toBe("claude-opus-5-5");
  expect(antigravityModel("gemini-4-neon")).toBe("gemini-4-neon");
});

test("decodeMessage rejects truncated and malformed bytes", () => {
  expect(() => decodeMessage(new Uint8Array([0x0a, 5, 1]))).toThrow(/truncated/);
  expect(() => decodeMessage(new Uint8Array([0x0b]))).toThrow(/wire type/);
  expect(decodeMessage(msg([4, 512_364])).get(4)).toEqual([512_364]);
});
