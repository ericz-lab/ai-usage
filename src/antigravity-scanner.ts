import { constants, Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type AntigravityScan, projectName, type Parsed, type Turn } from "./scanner.ts";
import type { Store } from "./store.ts";

/**
 * Google Antigravity (the app, its IDE and the `agy` CLI) keeps one SQLite
 * database per conversation, `<app dir>/conversations/<id>.db`, whose blobs are
 * undocumented protobuf messages. The fields read here, by number:
 *
 *   gen_metadata.data            1 = chat model { 4 = usage, 19 = model id }
 *   steps.metadata               1 = created, 4 = tool call { 2 = name }, 9 = usage
 *   trajectory_metadata_blob     1 = workspace { 1 = URI, 4 = branch }, 2 = created
 *   usage                        1 = model enum, 2 = uncached input, 3 = output
 *                                (thinking included), 4 = cache write,
 *                                5 = cache read, 7 = message id, 11 = response id
 *   time                         1 = seconds, 2 = nanoseconds
 *
 * A model response is in both tables under one response id: gen_metadata names
 * its model, the step has its time. A context compaction is only a step, so
 * the two are merged by id. Titles and parents are in `<app dir>/conversation_summaries.db`.
 * Older conversations (`.pb`) are encrypted and cannot be read.
 */

type Field = number | Uint8Array;
type Message = Map<number, Field[]>;

/** One protobuf message's fields by number; throws on bytes that are not one. */
export function decodeMessage(bytes: Uint8Array): Message {
  const out: Message = new Map();
  let i = 0;
  const varint = (): number => {
    let value = 0;
    for (let n = 0; n < 10; n++) {
      if (i >= bytes.length) throw new Error("truncated protobuf");
      const b = bytes[i++]!;
      value += (b & 0x7f) * 2 ** (7 * n);
      if (b < 0x80) return value;
    }
    throw new Error("bad protobuf varint");
  };
  while (i < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field === 0) throw new Error("bad protobuf field");
    let value: Field;
    if (wire === 0) value = varint();
    else {
      const size = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (size < 0) throw new Error("bad protobuf wire type");
      if (i + size > bytes.length) throw new Error("truncated protobuf");
      value = bytes.subarray(i, i + size);
      i += size;
    }
    const seen = out.get(field);
    if (seen) seen.push(value);
    else out.set(field, [value]);
  }
  return out;
}

const decoder = new TextDecoder();
const int = (m: Message, field: number): number => {
  const v = m.get(field)?.[0];
  return typeof v === "number" && Number.isSafeInteger(v) ? v : 0;
};
const str = (m: Message, field: number): string => {
  const v = m.get(field)?.[0];
  return v instanceof Uint8Array ? decoder.decode(v) : "";
};
const sub = (m: Message, field: number): Message | null => {
  const v = m.get(field)?.[0];
  return v instanceof Uint8Array ? decodeMessage(v) : null;
};
const time = (m: Message | null): number => (m ? int(m, 1) * 1000 + Math.floor(int(m, 2) / 1e6) : 0);

type Usage = { id: string; modelEnum: number; input: number; output: number; cacheRead: number; cacheWrite: number };

/** Null for a call without a response id or tokens (a failed request records an empty usage). */
function readUsage(m: Message | null): Usage | null {
  if (!m) return null;
  const u: Usage = { id: str(m, 11) || str(m, 7), modelEnum: int(m, 1), input: int(m, 2), output: int(m, 3), cacheRead: int(m, 5), cacheWrite: int(m, 4) };
  return u.id && u.input + u.output + u.cacheRead + u.cacheWrite > 0 ? u : null;
}

/** The model without Antigravity's routing and effort suffixes: `gemini-4-hydrogen-tiered-high` -> `gemini-4-hydrogen`. */
export function antigravityModel(id: string): string {
  return id.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "").replace(/-tiered$/, "") || UNKNOWN_MODEL;
}

const UNKNOWN_MODEL = "antigravity-unknown";

/** What `conversation_summaries.db` knows about one conversation. */
export type Summary = { title: string; parent: string };

/** One conversation database -> the turns and session metadata the store keeps. */
export function parseAntigravityConversation(db: Database, sid: string, summary: Summary = { title: "", parent: "" }): Parsed {
  let cwd = "";
  let branch = "";
  let firstTs = 0;
  const meta = db.query<{ data: Uint8Array | null }, []>("SELECT data FROM trajectory_metadata_blob LIMIT 1").get();
  if (meta?.data) {
    const m = decodeMessage(meta.data);
    const workspace = sub(m, 1);
    if (workspace) {
      const uri = str(workspace, 1);
      try {
        cwd = uri.startsWith("file:") ? fileURLToPath(uri) : "";
      } catch {
        /* a remote or malformed workspace has no local path */
      }
      branch = str(workspace, 4);
    }
    firstTs = time(sub(m, 2));
  }

  const usages = new Map<string, Usage>();
  const models = new Map<string, string>();
  const modelByEnum = new Map<number, string>();
  for (const row of db.query<{ data: Uint8Array | null }, []>("SELECT data FROM gen_metadata ORDER BY idx").all()) {
    const chat = row.data ? sub(decodeMessage(row.data), 1) : null;
    const usage = chat && readUsage(sub(chat, 4));
    if (!usage) continue;
    const id = str(chat, 19);
    usages.set(usage.id, usage);
    if (id) {
      models.set(usage.id, antigravityModel(id));
      modelByEnum.set(usage.modelEnum, antigravityModel(id));
    }
  }

  const steps = new Map<string, { ts: number; tool: string | null }>();
  let current: { ts: number; tool: string | null } | null = null;
  let lastTs = firstTs;
  for (const row of db.query<{ metadata: Uint8Array | null }, []>("SELECT metadata FROM steps ORDER BY idx").all()) {
    if (!row.metadata) continue;
    const m = decodeMessage(row.metadata);
    const ts = time(sub(m, 1));
    if (ts > 0) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      lastTs = Math.max(lastTs, ts);
    }
    const usage = readUsage(sub(m, 9));
    if (usage) {
      usages.set(usage.id, usage);
      current = steps.get(usage.id) ?? { ts, tool: null };
      steps.set(usage.id, current);
    }
    const call = sub(m, 4);
    if (call && current && !current.tool) current.tool = str(call, 2) || null;
  }

  const subagent = summary.parent !== "";
  const turns: Turn[] = [];
  for (const u of usages.values()) {
    const step = steps.get(u.id);
    // A response whose step is not written yet takes the conversation's latest time; the next scan corrects it.
    const ts = step?.ts || lastTs;
    if (ts <= 0) continue;
    turns.push({
      sessionId: sid,
      ts,
      model: models.get(u.id) ?? modelByEnum.get(u.modelEnum) ?? UNKNOWN_MODEL,
      input: u.input,
      output: u.output,
      cacheRead: u.cacheRead,
      cacheWrite: u.cacheWrite,
      tool: step?.tool ?? null,
      messageId: `agy:${u.id}`,
      subagent,
      agentId: subagent ? sid : null,
    });
  }
  const topic = summary.title.trim() || null;
  return { turns, sessions: turns.length ? [{ sessionId: sid, cwd, project: cwd ? projectName(cwd) : "unknown", branch, firstTs, lastTs, topic, topicCustom: false }] : [], dispatches: [] };
}

type State = { size: number; mtime: number; live: boolean };

/** Size and time of a database with its WAL: new rows stay in the WAL until a checkpoint, with the main file unchanged. */
async function databaseState(path: string): Promise<State> {
  const main = await stat(path);
  const wal = await stat(`${path}-wal`).catch(() => null);
  return wal?.size ? { size: main.size + wal.size, mtime: Math.max(main.mtimeMs, wal.mtimeMs), live: true } : { size: main.size, mtime: main.mtimeMs, live: false };
}

/**
 * A read-only open of a WAL database still creates `-shm` and `-wal` beside it. With nothing in the WAL the
 * main file is complete, so it is opened as immutable, which creates nothing; with one, SQLite must read it.
 */
function openReadonly(path: string, live: boolean): Database {
  const uri = pathToFileURL(path);
  uri.search = live ? "mode=ro" : "mode=ro&immutable=1";
  return new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

async function readSummaries(path: string): Promise<Map<string, Summary>> {
  const out = new Map<string, Summary>();
  if (!(await Bun.file(path).exists())) return out;
  const db = openReadonly(path, (await databaseState(path)).live);
  try {
    for (const r of db.query<{ id: string; title: string; parent: string }, []>("SELECT conversation_id AS id, title, parent_conversation_id AS parent FROM conversation_summaries").all())
      out.set(r.id, { title: r.title ?? "", parent: r.parent ?? "" });
  } finally {
    db.close();
  }
  return out;
}

export type ScanAntigravityOptions = { now?: () => number; log?: (line: string) => void };

/** Read every changed conversation under the app directories; a missing directory is skipped, a broken file is retried next scan. */
export async function scanAntigravity(store: Store, dirs: string[], opts: ScanAntigravityOptions = {}): Promise<AntigravityScan> {
  const now = opts.now ?? Date.now;
  const started = now();
  const result: AntigravityScan = { dirs: [], files: 0, newFiles: 0, updatedFiles: 0, turns: 0, sessions: 0, ms: 0, error: null };
  const fail = (path: string, e: unknown) => {
    result.error = `Antigravity: ${path}: ${(e as Error).message}`;
    opts.log?.(result.error);
  };

  for (const dir of dirs) {
    const conversations = join(dir, "conversations");
    if (!(await stat(conversations).catch(() => null))?.isDirectory()) continue;
    const paths = (await Array.fromAsync(new Bun.Glob("*.db").scan({ cwd: conversations, absolute: true, onlyFiles: true }))).sort();
    if (!paths.length) continue;
    result.dirs.push(conversations);

    let summaries: Map<string, Summary> | null = null;
    const summariesPath = join(dirname(conversations), "conversation_summaries.db");
    try {
      summaries = await readSummaries(summariesPath);
    } catch (e) {
      fail(summariesPath, e);
    }

    for (const path of paths) {
      result.files++;
      try {
        const sid = basename(path, ".db");
        const state = await databaseState(path);
        const prev = store.fileState(path);
        // The title usually arrives after the conversation's own last write, so a new one also reads the file again.
        const key = `antigravity-file:${path}`;
        const known = store.getMeta(key);
        const summary: Summary = summaries ? (summaries.get(sid) ?? { title: "", parent: "" }) : known ? (JSON.parse(known) as Summary) : { title: "", parent: "" };
        const value = JSON.stringify(summary);
        if (prev && prev.size === state.size && prev.mtime === state.mtime && known === value) continue;
        const db = openReadonly(path, state.live);
        let parsed: Parsed;
        try {
          // One transaction, so the three tables are read at one point in time.
          parsed = db.transaction(() => parseAntigravityConversation(db, sid, summary))();
        } finally {
          db.close();
        }
        store.write(parsed, { path, source: conversations, size: state.size, mtime: state.mtime, offset: state.size }, { key, value });
        if (prev) result.updatedFiles++;
        else result.newFiles++;
        result.turns += parsed.turns.length;
        result.sessions += parsed.sessions.length;
      } catch (e) {
        fail(path, e);
      }
    }
  }
  result.ms = now() - started;
  return result;
}
