import { describe, expect, test } from "bun:test";

import type { Config } from "./config.ts";
import { GZIP_MARK, MAX_UNPACKED, Peers, exportAnswer, unpack } from "./peers.ts";
import { createApp } from "./server.ts";
import { type Export, Store, type TurnRow } from "./store.ts";

// The pull path without a shared store: USAGE_PEERS, the Space's counterparts (service tokens) and
// its app proxy, merged by machine name. A scripted fetch plays the Space and the other machines.

const H = 3_600_000;
const NOW = Date.parse("2026-12-15T10:00:00Z");
const API = "http://127.0.0.1:8700";
const SERVICE = `${API}/api/service`;

const turn = (id: string, ts = NOW - H): TurnRow => ({ machine: "", session_id: `s-${id}`, ts, model: "claude-sonnet-5", input: 1, output: 1, cache_read: 0, cache_write: 0, tool: null, message_id: id, subagent: 0, agent_id: null, service_tier: null });
const exportOf = (...ids: string[]): Export & { ok: true; machine: string } => ({ ok: true, machine: "x", sessions: [], turns: ids.map((id) => turn(id)), agents: [] });

type Script = {
  counterparts?: () => Response;
  apps?: () => Response;
  /** The token answer for a space; `n` counts the requests for it. */
  token?: (space: string, n: number) => Response;
  /** A counterpart's export, by connection, with the token it was sent. */
  service?: (conn: string, token: string | null, url: URL) => Response;
  proxy?: (peer: string) => Response;
  direct?: (url: string) => Response;
};

function space(script: Script) {
  const calls: { method: string; url: string; auth: string | null; service: string | null; body?: unknown }[] = [];
  const tokenAsks = new Map<string, number>();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization"), service: headers.get("x-space-service"), body });
    if (url === `${API}/api/app/counterparts`) return script.counterparts?.() ?? new Response("not found", { status: 404 });
    if (url === `${API}/api/apps?all=1`) return script.apps?.() ?? Response.json({ apps: [] });
    if (url === `${API}/api/service-tokens`) {
      const s = (body as { space: string }).space;
      const n = (tokenAsks.get(s) ?? 0) + 1;
      tokenAsks.set(s, n);
      return script.token?.(s, n) ?? Response.json({ ok: true, url: `${SERVICE}/conn-${s}/ai-usage`, token: `tok-${s}-${n}`, expiresAt: new Date(NOW + 10 * 60_000).toISOString(), road: "channel" });
    }
    if (url.startsWith(`${SERVICE}/`)) {
      const conn = url.slice(SERVICE.length + 1).split("/")[0]!;
      return script.service?.(conn, headers.get("x-space-service"), new URL(url)) ?? exportAnswer(exportOf(`${conn}-1`), new URL(url).searchParams.get("gzip") === "1");
    }
    const proxy = url.match(/\/api\/peers\/([^/]+)\/apps\/ai-usage\/proxy\/api\/export/);
    if (proxy) return script.proxy?.(decodeURIComponent(proxy[1]!)) ?? Response.json(exportOf(`proxy-${proxy[1]}`));
    if (script.direct) return script.direct(url);
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
  return { fetchFn, calls, tokenAsks };
}

const counterpartList = (...c: { name: string; space: string; online?: boolean; protocol?: number }[]) => () => Response.json({ ok: true, counterparts: c.map((x) => ({ protocol: 1, online: true, connection: `c-${x.space}`, version: "0.2.2", asOf: new Date(NOW).toISOString(), road: "channel", ...x })) });
const appsList = (...peers: string[]) => () => Response.json({ apps: [{ name: "ai-usage" }, ...peers.map((peer) => ({ name: "ai-usage", peer })), { name: "notes", peer: "box" }] });

function peersWith(s: ReturnType<typeof space>, extra: Partial<ConstructorParameters<typeof Peers>[0]> = {}) {
  const store = new Store(":memory:");
  const lines: string[] = [];
  const clock = { now: NOW };
  const peers = new Peers({ store, spaceApiUrl: `${API}/`, spaceToken: "app-t", fetch: s.fetchFn, now: () => clock.now, log: (l) => lines.push(l), ...extra });
  return { store, peers, lines, clock };
}

describe("discovery", () => {
  test("three sources merged by name: USAGE_PEERS, then counterparts, then the proxy", async () => {
    const s = space({
      counterparts: counterpartList({ name: "lan", space: "sp-lan" }, { name: "box", space: "sp-box" }, { name: "new", space: "sp-new" }),
      apps: appsList("lan", "box", "old"),
      direct: (url) => (url.startsWith("http://lan.direct/") ? Response.json(exportOf("lan-1")) : new Response("?", { status: 500 })),
    });
    const { store, peers } = peersWith(s, { direct: [{ name: "lan", url: "http://lan.direct" }] });
    const found = await peers.discover();
    expect(found).toEqual([
      { name: "lan", url: "http://lan.direct" },
      { name: "box", space: "sp-box", online: true },
      { name: "new", space: "sp-new", online: true },
      { name: "old", url: `${API}/api/peers/old/apps/ai-usage/proxy` },
    ]);
    const states = await peers.pullAll();
    expect(states.map((x) => [x.name, x.ok, x.via])).toEqual([
      ["box", true, "counterpart"],
      ["lan", true, "direct"],
      ["new", true, "counterpart"],
      ["old", true, "proxy"],
    ]);
    // A machine listed twice is pulled once, the way that wins: never through the proxy, no token for a USAGE_PEERS name.
    expect(s.calls.some((c) => c.url.includes("/peers/box/") || c.url.includes("/peers/lan/"))).toBe(false);
    expect([...s.tokenAsks.keys()].sort()).toEqual(["sp-box", "sp-new"]);
    expect(store.machines()).toEqual([
      { machine: "box", turns: 1 },
      { machine: "lan", turns: 1 },
      { machine: "new", turns: 1 },
      { machine: "old", turns: 1 },
    ]);
    store.close();
  });

  test("no double count when the same machine is a counterpart and a proxy peer, pull after pull", async () => {
    // Both roads would answer the same rows (each machine exports only what it scanned); only one is taken.
    const rows = exportOf("box-a", "box-b");
    const s = space({ counterparts: counterpartList({ name: "box", space: "sp-box" }), apps: appsList("box"), service: () => exportAnswer(rows, true), proxy: () => Response.json(rows) });
    const { store, peers } = peersWith(s);
    await peers.pullAll();
    await peers.pullAll();
    expect(store.machines()).toEqual([{ machine: "box", turns: 2 }]);
    expect(store.counts().turns).toBe(2);
    expect(s.calls.filter((c) => c.url.includes("/proxy/"))).toEqual([]);
    store.close();
  });

  test("a Space without the counterparts route (404) is no counterparts, not an error", async () => {
    const s = space({ apps: appsList("old") });
    const { store, peers, lines } = peersWith(s);
    const states = await peers.pullAll();
    expect(states.map((x) => [x.name, x.ok, x.via])).toEqual([["old", true, "proxy"]]);
    expect(lines.filter((l) => l.includes("discovery failed"))).toEqual([]);
    store.close();
  });

  test("one source failing keeps the others, and its own last good list", async () => {
    let cpDown = false;
    let appsDown = true;
    const s = space({
      counterparts: () => (cpDown ? new Response("boom", { status: 500 }) : counterpartList({ name: "box", space: "sp-box" })()),
      apps: () => (appsDown ? new Response("boom", { status: 502 }) : appsList("old")()),
      direct: () => Response.json(exportOf("lan-1")),
    });
    const { store, peers, lines } = peersWith(s, { direct: [{ name: "lan", url: "http://lan.direct" }] });
    expect((await peers.pullAll()).map((x) => [x.name, x.ok])).toEqual([["box", true], ["lan", true]]);
    expect(lines.some((l) => /proxy discovery failed: .*502/.test(l))).toBe(true);
    // Now the counterparts list fails and the proxy list answers: box is still known from the last good counterparts list.
    cpDown = true;
    appsDown = false;
    const names = (await peers.discover()).map((p) => p.name);
    expect(names).toEqual(["lan", "box", "old"]);
    expect(lines.some((l) => /counterparts discovery failed: .*500/.test(l))).toBe(true);
    store.close();
  });

  test("counterparts of another protocol are left out; an offline one is recorded without a token", async () => {
    const s = space({ counterparts: counterpartList({ name: "future", space: "sp-f", protocol: 2 }, { name: "asleep", space: "sp-a", online: false }) });
    const { store, peers } = peersWith(s);
    const states = await peers.pullAll();
    expect(states.map((x) => [x.name, x.ok, x.via])).toEqual([["asleep", false, "counterpart"]]);
    expect(states[0]!.error).toMatch(/offline/);
    expect(s.tokenAsks.size).toBe(0);
    store.close();
  });
});

describe("service tokens", () => {
  test("the pull reads the counterpart's export with the token, packed; the token is kept until shortly before it expires", async () => {
    const s = space({ counterparts: counterpartList({ name: "box", space: "sp-box" }) });
    const { store, peers, clock } = peersWith(s);
    await peers.pullAll();
    await peers.pullAll();
    const ask = s.calls.find((c) => c.url === `${API}/api/service-tokens`)!;
    expect(ask).toMatchObject({ method: "POST", auth: "Bearer app-t", body: { space: "sp-box" } });
    const pulls = s.calls.filter((c) => c.url.startsWith(`${SERVICE}/`));
    expect(pulls.map((c) => [c.service, c.auth])).toEqual([
      ["tok-sp-box-1", null],
      ["tok-sp-box-1", null],
    ]);
    expect(pulls[0]!.url).toBe(`${SERVICE}/conn-sp-box/ai-usage/api/export?since=0&gzip=1`);
    expect(Number(new URL(pulls[1]!.url).searchParams.get("since"))).toBe(NOW - H - 2 * 86_400_000);
    expect(s.tokenAsks.get("sp-box")).toBe(1);
    // Within a minute of expiresAt a new one is asked for.
    clock.now = NOW + 9 * 60_000 + 1;
    await peers.pullAll();
    expect(s.tokenAsks.get("sp-box")).toBe(2);
    store.close();
  });

  test("a 401 gets a new token once and retries; a second 401 is that peer's error", async () => {
    let refuse = 1;
    const s = space({
      counterparts: counterpartList({ name: "box", space: "sp-box" }),
      service: (_c, token, url) => (token === "tok-sp-box-1" || refuse-- > 1 ? Response.json({ ok: false, error: "token expired" }, { status: 401 }) : exportAnswer(exportOf("b-1"), url.searchParams.get("gzip") === "1")),
    });
    const { store, peers } = peersWith(s);
    expect((await peers.pullAll()).map((x) => [x.name, x.ok, x.turns])).toEqual([["box", true, 1]]);
    expect(s.tokenAsks.get("sp-box")).toBe(2);
    expect(s.calls.filter((c) => c.url.startsWith(`${SERVICE}/`)).map((c) => c.service)).toEqual(["tok-sp-box-1", "tok-sp-box-2"]);
    // Every token refused: one renewal, then the error is recorded and the earlier pull time kept.
    refuse = 99;
    const [st] = await peers.pullAll();
    expect(s.tokenAsks.get("sp-box")).toBe(3);
    expect(st).toMatchObject({ name: "box", ok: false, lastPullAt: NOW, turns: 0, via: "counterpart" });
    expect(st!.error).toBe("counterpart answered 401: token expired");
    store.close();
  });

  test("a refused token is recorded as that peer's error; the other peers still pull", async () => {
    const s = space({
      counterparts: counterpartList({ name: "box", space: "sp-box" }, { name: "ok", space: "sp-ok" }),
      token: (sp, n) => (sp === "sp-box" ? Response.json({ ok: false, error: "same-app access is off on this connection" }, { status: 403 }) : Response.json({ ok: true, url: `${SERVICE}/conn-${sp}/ai-usage`, token: `tok-${sp}-${n}`, expiresAt: new Date(NOW + 600_000).toISOString() })),
    });
    const { store, peers } = peersWith(s);
    const states = await peers.pullAll();
    expect(states.map((x) => [x.name, x.ok])).toEqual([["box", false], ["ok", true]]);
    expect(states[0]!.error).toBe("no service token: same-app access is off on this connection");
    // An older Space's 502 without a body still says what failed.
    const s2 = space({ counterparts: counterpartList({ name: "box", space: "sp-box" }), token: () => new Response("bad gateway", { status: 502 }) });
    const p2 = peersWith(s2);
    expect((await p2.peers.pullAll())[0]!.error).toBe("no service token: space answered 502 to /api/service-tokens");
    store.close();
    p2.store.close();
  });

  test("requests for one space share one token request", async () => {
    const s = space({});
    const { store, peers } = peersWith(s);
    const tokenFor = (peers as unknown as { tokenFor(space: string): Promise<{ token: string }> }).tokenFor.bind(peers);
    const [a, b] = await Promise.all([tokenFor("sp-x"), tokenFor("sp-x")]);
    expect(a.token).toBe("tok-sp-x-1");
    expect(b.token).toBe("tok-sp-x-1");
    expect(s.tokenAsks.get("sp-x")).toBe(1);
    store.close();
  });
});

describe("packing", () => {
  test("round trip: gzip only when asked and worth it, marked, no Content-Encoding", async () => {
    const big = exportOf(...Array.from({ length: 50 }, (_, i) => `m${i}`));
    const packed = exportAnswer(big, true);
    expect(packed.headers.get(GZIP_MARK)).toBe("1");
    expect(packed.headers.get("content-encoding")).toBeNull();
    const bytes = await packed.arrayBuffer();
    expect(bytes.byteLength).toBeLessThan(JSON.stringify(big).length / 4);
    expect(JSON.parse(unpack(bytes))).toEqual(big);
    expect(exportAnswer(big, false).headers.get(GZIP_MARK)).toBeNull();
    expect(exportAnswer(exportOf(), true).headers.get(GZIP_MARK)).toBeNull();
    expect(() => unpack(bytes, 100)).toThrow(/larger than/);
    expect(() => unpack(new TextEncoder().encode("not gzip").buffer as ArrayBuffer)).toThrow(/does not unpack/);
    expect(MAX_UNPACKED).toBeGreaterThanOrEqual(256 * 1024 * 1024);
  });

  test("/api/export packs on ?gzip=1 and still exports only this machine's own rows", async () => {
    const store = new Store(":memory:");
    store.write(
      { sessions: [], turns: Array.from({ length: 20 }, (_, i) => ({ sessionId: "s1", ts: NOW - i, model: "claude-sonnet-5", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, tool: null, messageId: `own-${i}`, subagent: false, agentId: null })), dispatches: [] },
      { path: "/p/a.jsonl", source: "/p", size: 1, mtime: 1, offset: 1 },
    );
    store.import("pulled", exportOf("theirs-1"));
    const config: Config = { port: 0, role: "dashboard", dbPath: ":memory:", sources: ["/nowhere"], scanIntervalMs: 60_000, limits: [] };
    const app = createApp({ store, config, machine: "here", now: () => NOW, log: () => {}, scan: async () => ({ sources: [], files: 0, newFiles: 0, updatedFiles: 0, turns: 0, sessions: 0, dispatches: 0, ms: 1 }) });
    store.setMeta("last_scan", String(NOW));
    const route = (app.routes["/api/export"] as { GET(req: Request): Promise<Response> }).GET;
    const packed = await route(new Request("http://x/api/export?since=0&gzip=1"));
    expect(packed.headers.get(GZIP_MARK)).toBe("1");
    const body = JSON.parse(unpack(await packed.arrayBuffer())) as Export & { ok: boolean; machine: string };
    expect(body.ok).toBe(true);
    expect(body.machine).toBe("here");
    expect(body.turns.map((t) => t.message_id).sort()).toEqual(Array.from({ length: 20 }, (_, i) => `own-${i}`).sort());
    const plain = await route(new Request("http://x/api/export?since=0"));
    expect(plain.headers.get(GZIP_MARK)).toBeNull();
    expect(((await plain.json()) as Export).turns).toHaveLength(20);
    store.close();
  });
});
