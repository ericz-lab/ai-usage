import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { LedgerConfig } from "./space-ledger.ts";

/**
 * Environment -> config. Everything has a default so `bun src/index.ts` works
 * on a laptop with no .env; ai-space supplies PORT, DATABASE_URL and
 * SPACE_APP_DATA_DIR when it runs the service (docs/app-spec.md there).
 */

/** dashboard: scan, publish, pull, serve the page. collector: scan and publish only; the page and the reads are off. */
export type Role = "dashboard" | "collector";

export type Config = {
  ledger?: LedgerConfig;
  /** DeepSeek Harness session logs (`$DSH_HOME/sessions`); absent when `USAGE_DEEPSEEK=none`. */
  deepseek?: { dir: string };
  /** Antigravity app directories (app, `agy` CLI, IDE), each with `conversations/*.db`; absent when `USAGE_ANTIGRAVITY=none`. */
  antigravity?: { dirs: string[] };
  port: number;
  role: Role;
  /** SQLite file holding the scanned turns; a cache that can be deleted and rebuilt. */
  dbPath: string;
  /** Directories scanned recursively for `*.jsonl` transcripts. */
  sources: string[];
  /** Milliseconds between background scans. */
  scanIntervalMs: number;
  /** Providers whose plan limits are read from their usage endpoint. */
  limits: LimitsProvider[];
};

export type LimitsProvider = "claude" | "codex";

export const DEFAULT_PORT = 8880;

/**
 * The installation package has no `service.env` (spec 2 has no `service`), so the bundle applies
 * the git deployment's literal values itself, under whatever the Space and `data/ai-usage/.env`
 * hand over. They must equal space.yaml's `service.env` (src/release.test.ts checks).
 */
export const PACKAGE_DEFAULTS: Readonly<Record<string, string>> = {
  NODE_ENV: "production",
  // Claude plan limits are off for now; Codex limits still poll chatgpt.com.
  USAGE_LIMITS: "codex",
};

/** Fill the unset variables of `env` with PACKAGE_DEFAULTS; set ones, even empty, are kept. */
export function applyPackageDefaults(env: Record<string, string | undefined> = process.env): void {
  for (const [key, value] of Object.entries(PACKAGE_DEFAULTS)) if (env[key] === undefined) env[key] = value;
}

/** Claude Code, its Xcode integration, and native/archived Codex sessions. */
export function defaultSources(home = homedir(), env: Record<string, string | undefined> = process.env): string[] {
  const codex = expandHome(env.CODEX_HOME?.trim() || join(home, ".codex"), home);
  return [join(home, ".claude", "projects"), join(home, "Library", "Developer", "Xcode", "CodingAssistant", "ClaudeAgentConfig", "projects"), join(codex, "sessions"), join(codex, "archived_sessions")];
}

export function expandHome(p: string, home = homedir()): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

/** `DATABASE_URL` (sqlite:///abs/path or sqlite://rel/path) wins; else the data directory; else ./data. */
export function dbPathFrom(env: Record<string, string | undefined>, cwd = process.cwd()): string {
  const url = (env.DATABASE_URL ?? "").trim();
  if (url) {
    const m = url.match(/^sqlite:\/\/(.+)$/);
    if (!m) throw new Error(`DATABASE_URL must be sqlite://<path>, got ${url}`);
    return resolve(cwd, m[1]!);
  }
  return resolve(cwd, env.SPACE_APP_DATA_DIR ?? "data", "usage.db");
}

export function loadConfig(env: Record<string, string | undefined> = process.env, home = homedir()): Config {
  const port = Number(env.PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`PORT must be a port number, got ${env.PORT}`);
  const sources = (env.USAGE_SOURCES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => resolve(expandHome(s, home)));
  const role = (env.USAGE_ROLE ?? "dashboard").trim().toLowerCase();
  if (role !== "dashboard" && role !== "collector") throw new Error(`USAGE_ROLE must be dashboard or collector, got ${env.USAGE_ROLE}`);
  const interval = Number(env.USAGE_SCAN_INTERVAL ?? 300);
  if (!Number.isFinite(interval) || interval < 10) throw new Error(`USAGE_SCAN_INTERVAL must be at least 10 seconds, got ${env.USAGE_SCAN_INTERVAL}`);
  const limitsText = (env.USAGE_LIMITS ?? "claude,codex").trim().toLowerCase();
  const limits = limitsText === "none" ? [] : limitsText.split(",").map((s) => s.trim()).filter(Boolean);
  for (const l of limits) if (l !== "claude" && l !== "codex") throw new Error(`USAGE_LIMITS must list claude and/or codex, or be none, got ${env.USAGE_LIMITS}`);
  const spaceHome = resolve(expandHome(env.SPACE_HOME?.trim() || (env.SPACE_APP_DATA_DIR ? dirname(dirname(env.SPACE_APP_DATA_DIR)) : join(home, ".ai-space")), home));
  const ledgerPath = env.USAGE_SPACE_DB?.trim() || env.SPACE_DB?.trim() || join(spaceHome, "data", "space.db");
  const deepseekOff = (env.USAGE_DEEPSEEK ?? "").trim().toLowerCase() === "none";
  const dshHome = resolve(expandHome(env.DSH_HOME?.trim() || join(home, ".dsh"), home));
  const antigravityOff = (env.USAGE_ANTIGRAVITY ?? "").trim().toLowerCase() === "none";
  return {
    ledger: {
      dbPath: ledgerPath === "none" ? null : resolve(expandHome(ledgerPath, home)),
      runtimesPath: join(spaceHome, "runtimes.yaml"),
      ...(env.USAGE_CODEX_RUNTIMES !== undefined ? { runtimeNames: env.USAGE_CODEX_RUNTIMES.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    },
    ...(deepseekOff ? {} : { deepseek: { dir: join(dshHome, "sessions") } }),
    ...(antigravityOff ? {} : { antigravity: { dirs: ["antigravity", "antigravity-cli", "antigravity-ide"].map((d) => join(home, ".gemini", d)) } }),
    port,
    role,
    dbPath: dbPathFrom(env),
    sources: sources.length ? sources : defaultSources(home, env),
    scanIntervalMs: interval * 1000,
    limits: limits as LimitsProvider[],
  };
}
