import { existsSync } from "node:fs";
import type { SpacePricing } from "./space-pricing.ts";
import type { Config } from "./config.ts";
import type { Limits } from "./limits.ts";
import { exportAnswer, type Peers } from "./peers.ts";
import { PRICING_AS_OF } from "./pricing.ts";
import type { ScanResult } from "./scanner.ts";
import type { Shared } from "./shared.ts";
import { RANGES, type Range, summary, validTz } from "./stats.ts";
import type { Store } from "./store.ts";
import { widgetPayload } from "./widget.ts";

/**
 * The service. Contract (ai-space docs/app-spec.md, "service"): read PORT,
 * bind 127.0.0.1 only, answer GET /healthz with 200, log to stdout, exit on
 * SIGTERM within 10 s.
 *
 *   GET  /                       the dashboard
 *   GET  /healthz                200 once the store is open
 *   GET  /api/status             machine name, sources, files, turns, sessions, last scan, shared store and peers
 *   GET  /api/summary            ?range=7d&models=a,b&machines=x,y&tz=Asia/Tokyo -> stats.ts Summary
 *                                (scans first when the last scan is stale; `machines` uses the names the page shows)
 *   POST /api/refresh            scan now, sync the shared store (or pull every peer), re-read the plan limits; returns what changed
 *   GET  /api/export?since=<ms>  this machine's own rows from `since` on, for a hub that pulls them (`&gzip=1`: packed,
 *                                marked `x-ai-usage-gzip: 1`); also reachable by this app's counterparts (space.release.yaml)
 *   GET  /api/limits             plan usage limits (session, weekly): the newest snapshot per account, this machine's and the shared store's
 *   GET  /api/widget             ai-space panel card (widget.ts): items (today, last 7 days, top model, plan limits),
 *                                state blocks, and views for today, 7 days and 30 days
 *
 * Reads trust loopback; there is no token (the edge holds the login, and a
 * peer's export is reached through the space's authenticated peer channel).
 *
 * A collector (USAGE_ROLE=collector) serves only /healthz, /api/status,
 * /api/refresh and /api/export: it scans and publishes (turns and plan limits),
 * and the page, the summary, the limits and the widget answer 404 with a line saying where the dashboard is.
 */

/** The release, equal to package.json and space.release.yaml (src/release.test.ts checks). */
export const VERSION = "0.2.2";

export type ServerOptions = {
  pricing?: SpacePricing;
  store: Store;
  config: Config;
  /** How this machine is named on the dashboard. */
  machine: string;
  scan: () => Promise<ScanResult>;
  /** The shared store, when BLOB_URL is an s3 prefix; it wins over peers. */
  shared?: { url: string; shared: Shared };
  /** Direct or space-discovered peers; used when there is no shared store. */
  peers?: Peers;
  /** Plan usage limits (limits.ts); omitted = the card stays empty. */
  limits?: Limits;
  codexLimits?: Limits;
  /** The page module (Bun HTML import); omitted in tests. */
  page?: unknown;
  /** Reads run a scan first when the last one is older than this. */
  freshMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

const list = (v: string | null) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function createApp(opts: ServerOptions) {
  const { store, config, machine } = opts;
  const snapshots = async () => (await Promise.all([opts.limits?.snapshots() ?? [], opts.codexLimits?.snapshots() ?? []])).flat();
  const now = opts.now ?? Date.now;
  const freshMs = opts.freshMs ?? 60_000;
  const log = opts.log ?? ((l: string) => console.log(`[ai-usage] ${l}`));
  let inflight: Promise<ScanResult> | null = null;
  let last: ScanResult | null = null;

  /** One scan at a time; callers arriving during a scan share it. */
  const scan = (): Promise<ScanResult> => {
    if (!inflight)
      inflight = Promise.all([opts.scan(), opts.pricing?.refresh()])
        .then(([r]) => r)
        .then((r) => {
          last = r;
          if (r.newFiles || r.updatedFiles) log(`scan: ${r.files} files, ${r.newFiles} new, ${r.updatedFiles} updated, ${r.turns} turns, ${r.ms} ms`);
          return r;
        })
        .finally(() => {
          inflight = null;
        });
    return inflight;
  };
  /** Scan here, then sync the shared store (throttled unless forced) or pull the peers; their failures are recorded, not thrown. */
  const refresh = async (force = true): Promise<ScanResult> => {
    await opts.pricing?.refresh(force);
    const r = await scan();
    if (force) await Promise.all([opts.limits?.tick(true), opts.codexLimits?.tick(true)]);
    if (opts.shared) await opts.shared.shared.sync(force);
    else if (opts.peers?.enabled) await opts.peers.pullAll();
    return r;
  };
  const lastScanAt = (): number => Number(store.getMeta("last_scan") ?? 0);
  const ensureFresh = async (): Promise<void> => {
    await opts.pricing?.refresh();
    if (now() - lastScanAt() > freshMs) await scan();
  };

  /** The page names this machine; the store calls it ''. */
  const toStore = (names: string[]) => names.map((n) => (n === machine ? "" : n));
  const fromStore = (name: string) => name || machine;

  const status = () => ({
    ok: true,
    version: VERSION,
    machine,
    role: config.role,
    pricingAsOf: `${PRICING_AS_OF} / OpenAI ${opts.pricing?.catalog?.asOf ?? "unavailable"}`,
    gptPricing: opts.pricing?.state() ?? null,
    sources: [...config.sources, ...(config.deepseek && existsSync(config.deepseek.dir) ? [config.deepseek.dir] : []), ...(config.antigravity?.dirs.filter((d) => existsSync(d)) ?? [])],
    deepseek: config.deepseek ? { dir: config.deepseek.dir, found: existsSync(config.deepseek.dir) } : null,
    antigravity: config.antigravity ? { dirs: config.antigravity.dirs.filter((d) => existsSync(d)) } : null,
    ...store.counts(),
    lastScan: lastScanAt() || null,
    scanning: inflight !== null,
    last,
    shared: opts.shared ? { url: opts.shared.url, lastSyncAt: opts.shared.shared.lastSyncAt(), machines: opts.shared.shared.machines() } : null,
    peers: opts.shared ? [] : (opts.peers?.states() ?? []),
    peersEnabled: !opts.shared && (opts.peers?.enabled ?? false),
    limits: opts.limits?.state() ?? null,
    codexLimits: opts.codexLimits?.state() ?? null,
  });

  const routes: Record<string, unknown> = {
    "/healthz": () => new Response("ok"),
    "/api/status": { GET: () => json(status()) },
    "/api/summary": {
      GET: async (req: Request) => {
        const u = new URL(req.url);
        const range = (u.searchParams.get("range") ?? "7d") as Range;
        if (!RANGES.includes(range)) return json({ ok: false, error: `range must be one of ${RANGES.join(", ")}` }, 400);
        await ensureFresh();
        const s = summary(store, { pricing: opts.pricing?.catalog, range, models: list(u.searchParams.get("models")), machines: toStore(list(u.searchParams.get("machines"))), tz: validTz(u.searchParams.get("tz") ?? undefined), now: now() });
        return json({
          ok: true,
          ...s,
          machines: s.machines.map((m) => ({ ...m, machine: fromStore(m.machine) })),
          selectedMachines: s.selectedMachines.map(fromStore),
          byMachine: s.byMachine.map((m) => ({ ...m, machine: fromStore(m.machine) })),
          byProject: s.byProject.map((p) => ({ ...p, machine: fromStore(p.machine) })),
          byBranch: s.byBranch.map((b) => ({ ...b, machine: fromStore(b.machine) })),
          sessions: s.sessions.map((x) => ({ ...x, machine: fromStore(x.machine) })),
          dispatches: s.dispatches.map((d) => ({ ...d, machine: fromStore(d.machine) })),
        });
      },
    },
    "/api/refresh": {
      POST: async (req: Request, server: { timeout(request: Request, seconds: number): void }) => {
        // A first history sync can take minutes; keep this response open while it runs.
        server.timeout(req, 0);
        const scanned = await refresh(true);
        return json({ ...status(), scan: scanned });
      },
    },
    "/api/export": {
      GET: async (req: Request) => {
        const q = new URL(req.url).searchParams;
        const since = Number(q.get("since") ?? 0);
        if (!Number.isFinite(since) || since < 0) return json({ ok: false, error: "since must be a millisecond timestamp" }, 400);
        await ensureFresh();
        // `gzip=1` (asked on the counterpart path only): the rows come gzipped, marked by `x-ai-usage-gzip: 1`.
        return exportAnswer({ ok: true, machine, ...store.exportSince(since) }, q.get("gzip") === "1");
      },
    },
    "/api/limits": { GET: async () => json({ ok: true, snapshots: await snapshots(), local: opts.limits?.state() ?? null, codexLocal: opts.codexLimits?.state() ?? null }) },
    "/api/widget": {
      GET: async (req: Request) => {
        try {
          await ensureFresh();
          const tz = validTz(new URL(req.url).searchParams.get("tz") ?? undefined);
          return json(widgetPayload(store, { pricing: opts.pricing?.catalog, plans: await snapshots(), codexPolled: opts.codexLimits !== undefined, now: now(), tz, lastScanAt: lastScanAt() }));
        } catch (e) {
          return json({ ok: false, error: (e as Error).message });
        }
      },
    },
  };
  if (config.role === "collector") {
    const off = () => new Response(`ai-usage on ${machine} is a collector: it scans and publishes; open the dashboard on the machine that has one.\n`, { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    delete routes["/api/summary"];
    delete routes["/api/widget"];
    delete routes["/api/limits"];
    routes["/"] = off;
    routes["/api/summary"] = off;
    routes["/api/widget"] = off;
    routes["/api/limits"] = off;
    return { routes, scan, refresh, status };
  }
  if (opts.page) routes["/"] = opts.page;
  routes["/icon.png"] = () => new Response(Bun.file(new URL("../icon.png", import.meta.url)), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });

  return { routes, scan, refresh, status };
}
