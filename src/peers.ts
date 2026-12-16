import { gunzipSync } from "node:zlib";

import type { Export, Store } from "./store.ts";

/**
 * Other machines' usage, pulled into this store so every view is computed one
 * way. Three ways to find a peer's ai-usage, merged by machine name:
 *
 *   - by URL: USAGE_PEERS=name=http://host:port,... names ai-usage instances
 *     reachable directly (an ssh tunnel, a LAN). For a standalone setup. A name
 *     here wins over the other two.
 *   - as a counterpart (the app installed as a package, spec 2): `GET
 *     /api/app/counterparts` lists this app on the machines of the Space's
 *     connections; a pull asks `POST /api/service-tokens` for a short-lived token
 *     and reads `${url}/api/export` with `X-Space-Service`. Wins over the proxy.
 *   - through the GET-only app proxy (the app a spec-1 source app there):
 *     `GET /api/apps?all=1` lists the ai-usage of every peer, and `GET
 *     /api/peers/<peer>/apps/ai-usage/proxy/api/export` reaches it.
 *
 * A machine reachable several ways is pulled once, by the way that wins, and
 * every way returns only the rows that machine scanned itself, so nothing is
 * counted twice (turns are keyed by message id in any case). One source failing
 * keeps its last good list and never drops the others.
 *
 * A pull asks for rows since the newest turn already held for that machine,
 * minus an overlap that covers usage still being written when it was last
 * read. Rows are upserted, so the overlap costs nothing but bytes.
 */

export const APP_NAME = "ai-usage";
/** The counterpart protocol this app speaks (`counterparts.protocol` in space.release.yaml). */
export const PROTOCOL = 1;
const OVERLAP_MS = 2 * 86_400_000;
const META_PREFIX = "peer:";

/**
 * A packed export on the counterpart path (`?gzip=1`). A marker header, not `Content-Encoding`:
 * the platform's hops between the machines may or may not decode that, and the bytes must arrive
 * as they were sent.
 */
export const GZIP_MARK = "x-ai-usage-gzip";
/** Below this an export goes plain: packing would gain nothing. */
export const GZIP_MIN = 1024;
/** What a packed export may unpack to (a year of a busy machine's turns is ~150 MB of JSON); past it the pull fails. */
export const MAX_UNPACKED = 512 * 1024 * 1024;

/** `/api/export`'s JSON, packed when the caller asked for it (`gzip`) and it is worth it. */
export function exportAnswer(body: unknown, gzip: boolean): Response {
  const text = JSON.stringify(body);
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  if (!gzip || text.length <= GZIP_MIN) return new Response(text, { headers });
  headers.set(GZIP_MARK, "1");
  return new Response(Bun.gzipSync(new TextEncoder().encode(text)), { headers });
}

/** A packed export's text, at most MAX_UNPACKED bytes of it (node:zlib stops inflating there). */
export function unpack(bytes: ArrayBuffer, max = MAX_UNPACKED): string {
  try {
    return new TextDecoder().decode(gunzipSync(new Uint8Array(bytes), { maxOutputLength: max }));
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new Error(`packed export larger than ${Math.round(max / 1024 / 1024)} MB unpacked`);
    throw new Error(`packed export does not unpack (${(e as Error).message})`);
  }
}

/** A peer by URL: USAGE_PEERS, or the app proxy of the Space. */
export type PeerSource = { name: string; url: string };
/** A peer as a counterpart: the other Space's id, for a service token. */
export type CounterpartSource = { name: string; space: string; online: boolean };
export type Peer = PeerSource | CounterpartSource;
export type PeerState = { name: string; lastPullAt: number | null; ok: boolean; error: string | null; turns: number; via?: "direct" | "proxy" | "counterpart" };

const isCounterpart = (p: Peer): p is CounterpartSource => "space" in p;

export type PeerOptions = {
  store: Store;
  /** `SPACE_API_URL`, when ai-space runs this service. */
  spaceApiUrl?: string;
  /** `SPACE_APP_TOKEN`: sent to `spaceApiUrl` only, which refuses an app's reads without it under `SPACE_AUTH=builtin`. */
  spaceToken?: string;
  /** `USAGE_PEERS`, parsed. */
  direct?: PeerSource[];
  fetch?: typeof fetch;
  /** Wait for a pull by URL (direct or proxy), and for the Space's own lists. */
  timeoutMs?: number;
  /** Wait for a counterpart pull, the answer's body included: the connection channel may be slow (~60 KB/s) and a first pull large. */
  counterpartTimeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

/** A service token for one counterpart: where to send, what to send, until when (ms). */
type ServiceToken = { url: string; token: string; until: number };
/** A token is used until this long before its `expiresAt`, so it does not run out on the way. */
const TOKEN_MARGIN_MS = 60_000;

/** `name=url,name2=url2`; names are what the machine is called on the dashboard. */
export function parsePeerList(text: string | undefined): PeerSource[] {
  const out: PeerSource[] = [];
  for (const part of (text ?? "").split(",")) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf("=");
    if (eq <= 0) throw new Error(`USAGE_PEERS entry "${p}" must be name=url`);
    const name = p.slice(0, eq).trim();
    const url = p.slice(eq + 1).trim().replace(/\/+$/, "");
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name)) throw new Error(`USAGE_PEERS name "${name}" must be letters, digits, . _ -`);
    if (!/^https?:\/\//.test(url)) throw new Error(`USAGE_PEERS url for "${name}" must start with http:// or https://`);
    out.push({ name, url });
  }
  return out;
}

export class Peers {
  private readonly store: Store;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly counterpartTimeoutMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private inflight: Promise<PeerState[]> | null = null;
  /** Each Space list's last good answer, kept through an outage of that list. */
  private readonly kept: { counterparts?: CounterpartSource[]; proxy?: PeerSource[] } = {};
  private readonly tokens = new Map<string, ServiceToken>();
  private readonly asking = new Map<string, Promise<ServiceToken>>();

  constructor(private readonly opts: PeerOptions) {
    this.store = opts.store;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.counterpartTimeoutMs = opts.counterpartTimeoutMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  private get base(): string | undefined {
    return this.opts.spaceApiUrl?.replace(/\/+$/, "") || undefined;
  }

  /** A GET with the app's token when the URL is the space's own API; a direct peer never sees it. */
  private get(url: string): Promise<Response> {
    const base = this.base;
    const own = !!base && !!this.opts.spaceToken && url.startsWith(`${base}/`);
    return this.fetchFn(url, { signal: AbortSignal.timeout(this.timeoutMs), ...(own ? { headers: { authorization: `Bearer ${this.opts.spaceToken}` } } : {}) });
  }

  get enabled(): boolean {
    return !!this.opts.spaceApiUrl || (this.opts.direct?.length ?? 0) > 0;
  }

  /** `GET /api/app/counterparts`: this app, installed as the same signed package, on the Space's connections. 404 = none. */
  private async counterparts(base: string): Promise<CounterpartSource[]> {
    const r = await this.get(`${base}/api/app/counterparts`);
    if (r.status === 404) return [];
    if (!r.ok) throw new Error(`space answered ${r.status} to /api/app/counterparts`);
    const j = (await r.json()) as { counterparts?: { space?: unknown; name?: unknown; protocol?: unknown; online?: unknown }[] };
    const out: CounterpartSource[] = [];
    for (const c of j.counterparts ?? []) {
      if (typeof c.name !== "string" || !c.name || typeof c.space !== "string" || !c.space) continue;
      if (typeof c.protocol === "number" && c.protocol !== PROTOCOL) continue;
      if (!out.some((o) => o.name === c.name)) out.push({ name: c.name, space: c.space, online: c.online !== false });
    }
    return out;
  }

  /** `GET /api/apps?all=1`: the ai-usage of every peer as the Space's snapshot lists it, reached through the app proxy. */
  private async proxied(base: string): Promise<PeerSource[]> {
    const r = await this.get(`${base}/api/apps?all=1`);
    if (!r.ok) throw new Error(`space answered ${r.status} to /api/apps`);
    const j = (await r.json()) as { apps?: { name?: string; peer?: string }[] };
    const out: PeerSource[] = [];
    for (const a of j.apps ?? [])
      if (a.name === APP_NAME && a.peer && !out.some((o) => o.name === a.peer)) out.push({ name: a.peer, url: `${base}/api/peers/${encodeURIComponent(a.peer)}/apps/${APP_NAME}/proxy` });
    return out;
  }

  /**
   * The peers known right now, by name: USAGE_PEERS first, then the Space's counterparts, then its
   * proxy list (both asked each time). A list that fails keeps its last good answer, else counts as
   * empty; its error is logged and the others go on.
   */
  async discover(): Promise<Peer[]> {
    const found: Peer[] = [...(this.opts.direct ?? [])];
    const base = this.base;
    if (base) {
      const settle = async <T>(which: "counterparts" | "proxy", read: () => Promise<T[]>): Promise<T[]> => {
        try {
          const list = await read();
          (this.kept as Record<string, T[]>)[which] = list;
          return list;
        } catch (e) {
          this.log(`peers: ${which} discovery failed: ${(e as Error).message}`);
          return ((this.kept as Record<string, T[] | undefined>)[which]) ?? [];
        }
      };
      const [counterparts, proxied] = await Promise.all([settle("counterparts", () => this.counterparts(base)), settle("proxy", () => this.proxied(base))]);
      for (const p of [...counterparts, ...proxied]) if (!found.some((f) => f.name === p.name)) found.push(p);
    }
    return found;
  }

  /** Pull every peer once; one pull at a time, callers arriving meanwhile share it. */
  pullAll(): Promise<PeerState[]> {
    if (!this.inflight)
      this.inflight = this.doPullAll().finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private via(p: Peer): NonNullable<PeerState["via"]> {
    return isCounterpart(p) ? "counterpart" : this.opts.direct?.some((d) => d.name === p.name) ? "direct" : "proxy";
  }

  private async doPullAll(): Promise<PeerState[]> {
    const peers = await this.discover();
    for (const p of peers) {
      const via = this.via(p);
      try {
        const n = await this.pull(p);
        this.setState(p.name, { ok: true, error: null, lastPullAt: this.now(), turns: n, via });
        if (n) this.log(`peers: ${p.name}: ${n} turns`);
      } catch (e) {
        const error = String((e as Error).message ?? e).slice(0, 200);
        const prev = this.state(p.name);
        this.setState(p.name, { ok: false, error, lastPullAt: prev?.lastPullAt ?? null, turns: 0, via });
        this.log(`peers: ${p.name}: ${error}`);
      }
    }
    return this.states();
  }

  private async pull(p: Peer): Promise<number> {
    const since = Math.max(0, this.store.latestTurn(p.name) - OVERLAP_MS);
    let j: Partial<Export> & { ok?: boolean; error?: string };
    if (isCounterpart(p)) j = await this.pullCounterpart(p, since);
    else {
      const r = await this.get(`${p.url}/api/export?since=${since}`);
      if (!r.ok) throw new Error(`${p.url} answered ${r.status}`);
      j = (await r.json()) as typeof j;
    }
    if (j.ok !== true) throw new Error(j.error || "not an export");
    if (!Array.isArray(j.sessions) || !Array.isArray(j.turns) || !Array.isArray(j.agents)) throw new Error("export has no rows");
    this.store.import(p.name, { sessions: j.sessions, turns: j.turns, agents: j.agents });
    return j.turns.length;
  }

  /** A service token for `space`, kept until shortly before it expires; one request at a time per space; `fresh` drops the kept one. */
  private tokenFor(space: string, fresh = false): Promise<ServiceToken> {
    if (fresh) this.tokens.delete(space);
    const have = this.tokens.get(space);
    if (have && this.now() < have.until) return Promise.resolve(have);
    const inFlight = this.asking.get(space);
    if (inFlight) return inFlight;
    const p = (async () => {
      const base = this.base!;
      const res = await this.fetchFn(`${base}/api/service-tokens`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.opts.spaceToken ? { authorization: `Bearer ${this.opts.spaceToken}` } : {}) },
        body: JSON.stringify({ space }),
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 30_000)),
      });
      const d = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: unknown; token?: unknown; expiresAt?: unknown; error?: unknown };
      if (!res.ok || d.ok === false || typeof d.url !== "string" || !d.url || typeof d.token !== "string" || !d.token)
        throw new Error(`no service token: ${typeof d.error === "string" && d.error ? d.error : `space answered ${res.status} to /api/service-tokens`}`);
      const expires = typeof d.expiresAt === "string" ? Date.parse(d.expiresAt) : typeof d.expiresAt === "number" ? d.expiresAt : NaN;
      // Without a readable expiry the token is used for a minute; a 401 replaces it sooner anyway.
      const until = Number.isFinite(expires) ? expires - TOKEN_MARGIN_MS : this.now() + 60_000;
      const st = { url: d.url.replace(/\/+$/, ""), token: d.token, until };
      this.tokens.set(space, st);
      return st;
    })().finally(() => this.asking.delete(space));
    this.asking.set(space, p);
    return p;
  }

  /** `GET ${url}/api/export?since=&gzip=1` with a service token, renewed once on a 401; the answer may come packed. */
  private async pullCounterpart(p: CounterpartSource, since: number): Promise<Partial<Export> & { ok?: boolean; error?: string }> {
    if (!p.online) throw new Error(`${p.name} is offline (as the Space last saw it)`);
    // One wait for the request and the body, a retry after a 401 included: a link that stalls halfway is as silent as one that never starts.
    const signal = AbortSignal.timeout(this.counterpartTimeoutMs);
    const send = async (st: ServiceToken) => this.fetchFn(`${st.url}/api/export?since=${since}&gzip=1`, { headers: { "x-space-service": st.token }, signal });
    try {
      let r = await send(await this.tokenFor(p.space));
      // 401: the token expired or was revoked (the export itself never answers 401). Once more with a new one.
      if (r.status === 401) r = await send(await this.tokenFor(p.space, true));
      if (!r.ok) {
        const d = (await r.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(`counterpart answered ${r.status}${typeof d.error === "string" && d.error ? `: ${d.error}` : ""}`);
      }
      const bytes = await r.arrayBuffer();
      const text = r.headers.get(GZIP_MARK) === "1" ? unpack(bytes) : new TextDecoder().decode(bytes);
      return JSON.parse(text) as Partial<Export> & { ok?: boolean; error?: string };
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError" || name === "AbortError") throw new Error(`counterpart did not answer in ${Math.round(this.counterpartTimeoutMs / 1000)} s`);
      throw e;
    }
  }

  state(name: string): PeerState | null {
    const raw = this.store.getMeta(META_PREFIX + name);
    if (!raw) return null;
    try {
      return { name, ...(JSON.parse(raw) as Omit<PeerState, "name">) };
    } catch {
      return null;
    }
  }

  private setState(name: string, s: Omit<PeerState, "name">): void {
    this.store.setMeta(META_PREFIX + name, JSON.stringify(s));
  }

  /** Every peer ever pulled, with its last outcome. */
  states(): PeerState[] {
    return Object.entries(this.store.metaWithPrefix(META_PREFIX))
      .map(([name]) => this.state(name))
      .filter((s): s is PeerState => s !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}
