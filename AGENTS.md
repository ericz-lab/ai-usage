# ai-usage - agent guide

Read this before touching code. Users read [README.md](README.md). This repository is an ai-space app; the contract is ai-space `docs/app-spec.md` (spec 1) and `space.yaml` is what a git deployment reads; the installation package is declared by `space.release.yaml` (spec 2, below). It is also a default app of ai-space: a fresh space clones and installs it on `init`, so it must always run with no `.env` and no configuration.

## Rules

1. **Transcripts, session logs and the Space model ledger are the truth; usage.db is a cache.** Everything can be rebuilt by scanning those sources again. Never write to transcript directories, DeepSeek Harness session logs, Antigravity databases or the Space ledger.
2. **Count once.** One API response is logged several times while it streams, all with the same `message.id`; the last record wins (`turns` is unique by message id and upserts). Rows pulled from peers keep their ids, so a row has one identity across machines.
3. **Estimate, do not invent.** A model without a listed price shows n/a, never zero; a group with one unpriced member has a null `cost` and shows its `pricedCost` as a floor (`≥`), so one new model never hides a day. GPT rates and their date come only from ai-space (`/api/model/pricing`), cached in usage.db; so do Claude and DeepSeek prices per model id (its optional `anthropic` and `deepseek` sections, from ai-space's price module), a Claude id it does not list yet takes the newest listed price of its family, with the tables in `src/pricing.ts` only for other ids it does not list and for an older Space. The fallback Anthropic and DeepSeek prices and the Gemini prices carry their date (`PRICING_AS_OF`).
4. **The viewer's day.** Days and hours are computed in the time zone the page sends (`tz`); "today" is the viewer's today. The math lives in `src/stats.ts` only.
5. **Loopback only, no token.** The service binds `127.0.0.1:${PORT}`; exposure and login are the space's job. A peer's export is reached through the space's authenticated peer channel, never by exposing this port.
6. **Configuration is environment.** `.env.example` lists every variable; real values live in `.env` (ignored) or in the `space.env` ai-space writes.

## Stack and runtime model

- Bun + TypeScript, React 19 for the page, no other dependency. `src/index.ts` is the entry point (`Bun.serve` with the HTML import of `web/index.html`, `bun:sqlite`).
- A scan runs on boot, every `USAGE_SCAN_INTERVAL` seconds, on `POST /api/refresh`, and before any read when the last scan is older than a minute. Claude/Codex transcripts are incremental: each file is tracked by size, mtime and the byte offset consumed, and only appended bytes are read (a partial last line waits until the file has been quiet for ten seconds). A full first scan of a year of transcripts takes well under a second per hundred megabytes. DeepSeek Harness logs are compressed frames, so a changed log is parsed whole and upserted by message id (`deepseek-scanner.ts`).
- The shared store (`src/shared.ts`) is on when `BLOB_URL` is an s3 prefix: after a scan, publish this machine's rows (`<machine>/turns/<utc day>.jsonl`, `sessions.jsonl`, `agents.jsonl`, `manifest.json` with content hashes) and pull every other machine's changed files, at most every `USAGE_SYNC_INTERVAL` seconds unless the Refresh button forces it. State lives in `meta` (`shared:published`, `shared:seen:<machine>`, `shared:machine:<machine>`, `shared:last`).
- Plan limits (`src/limits.ts`): every five minutes, with the CLI's OAuth login (`~/.claude/.credentials.json`, or the macOS keychain item `Claude Code-credentials`), `GET https://api.anthropic.com/api/oauth/usage`; the token is read, never refreshed (a refresh would rotate the CLI's refresh token). The snapshot is kept in memory and, with a shared store, put at `<machine>/limits.json` outside the manifest; the dashboard reads each known machine's file (cached 60 s) and keeps the newest per account (`accountUuid` from `~/.claude.json`).
- Space ledger (`src/space-ledger.ts`): read the local `space.db` in readonly mode. Import only `origin=run` calls from runtime names whose configured kind is `codex-cli`; these completions use `--ephemeral`. The insert-id cursor and source anchor are checkpointed atomically with normalized rows. Late completions with older timestamps are still imported. Missing usage is skipped; failed calls with recorded usage count. IDs include the originating Space machine, call id and start time. Each call is a synthetic session under `ai-space/<app>`, with its tag/runtime/backend as topic. Shared-store exports treat these as local rows.
- Codex history (`src/codex-scanner.ts`): native and archived session JSONL; normalize inclusive input into uncached/cache-read/cache-write categories, never add reasoning output twice. The parser state (model, session and cumulative baseline) is stored under `codex-file:<path>` atomically with the file cursor. Session/message IDs are namespaced and stable across archive moves and shared-store copies. Copied child history is excluded by explicit ordinals, otherwise by the fork timestamp. `turns.service_tier` is nullable for old rows and exports.
- DeepSeek Harness history (`src/deepseek-scanner.ts`): `$DSH_HOME/sessions/**/session*.jsonl(.zstd)`, one log per conversation; `assistant/message` carries the model and the four token kinds, `session` the cwd and creation time, `session/title` the topic. A changed file is decompressed and parsed whole (zstd frames are not appendable text), which is idempotent because turns upsert by message id; unchanged size+mtime skips it. A partial zstd frame is reported and retried next scan. `delegationDepth > 0` marks subagent work. `USAGE_DEEPSEEK=none` skips the source; the Space ledger stays Codex-only so these calls are not counted twice.
- Antigravity history (`src/antigravity-scanner.ts`): `~/.gemini/antigravity{,-cli,-ide}/conversations/*.db`, undocumented protobuf in SQLite (field numbers in the file header). Usage is merged from `gen_metadata` (model) and `steps` (time; compactions are only here) by response id, with message id `agy:<response id>`. Changes are detected by size and mtime of the file plus its WAL, and by the title and parent kept under `antigravity-file:<path>`. Open with `immutable=1` when the WAL is empty: a plain read-only open of a WAL database creates `-shm`/`-wal` beside it. A parse error is in `last.antigravity.error`, and the file is retried. `.pb` conversations are encrypted.
- Codex plan limits (`src/codex-limits.ts`, scheduled by `Limits` with `provider: "codex"`): read `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`), call `https://chatgpt.com/backend-api/wham/usage` with the bearer token and account header, publish `<machine>/limits-codex.json`. Never refresh or rewrite credentials. Provider snapshots and status remain separate; older snapshots without a provider are Claude.
- `USAGE_ROLE=collector` (`config.ts`): the shared store is publish-only and `server.ts` registers no page, summary or widget route (they answer 404 with a line). Status, refresh, export and healthz stay.
- Without a shared store, peers are pulled after every scan (`src/peers.ts`; with a shared store nothing is pulled, counterparts included). Three sources, merged by machine name, the first that lists a name wins: `USAGE_PEERS` (direct URLs), then `GET /api/app/counterparts` (this app as the same signed package on the Space's connections; 404 = none), then `GET /api/apps?all=1` (entries named `ai-usage` with a `peer`, reached through the GET-only proxy `/api/peers/<peer>/apps/ai-usage/proxy`, for machines where ai-usage is still a spec-1 source app). A list that fails keeps its last good answer and never empties the others. Each pull asks `/api/export?since=` from the newest row held for that machine minus two days; results are upserted and the outcome kept in `meta` (`peer:<name>`, with `via`: direct, counterpart or proxy); a token or Space error is that peer's `error`.
- Counterpart pulls: `POST /api/service-tokens { space }` with the app token gives `{ url, token, expiresAt }`; the token is kept per space until 60 s before `expiresAt` (one request in flight per space) and renewed once on a 401. The pull is `GET ${url}/api/export?since=…&gzip=1` with `X-Space-Service`; the export answers gzipped above 1 KB with `x-ai-usage-gzip: 1` (no `Content-Encoding`, the hops may decode that), unpacked with `gunzipSync` capped at 512 MB. A first pull of a busy machine (since=0) is tens of MB of JSON and a few MB packed over a channel of ~60 KB/s, so the wait is 10 minutes for the request and its body (the proxy and direct pulls keep 60 s). An offline counterpart is recorded, not asked. `counterparts.paths` in `space.release.yaml` is `[/api/export]` only (the platform matches the path without the query). Operator step, once per connection on each machine: `space connection same-app <connection id> on`.
- Runs as the user-level systemd unit `ai-usage` from `~/.ai-space/apps/ai-usage`, port 8880, health `GET /healthz`; as a package, a background child of the Space on the port it assigns.

## Directory map

```
space.yaml           * the manifest: identity, service, widget, storage
space.release.yaml   * the package's spec-2 declaration: the same components, launch and build
src/index.ts         * entry point: serve, scan, today, stats
src/scanner.ts       * Claude parser and incremental scanSources for both CLIs
src/space-ledger.ts    readonly import of ephemeral Codex calls from the Space ledger
src/codex-scanner.ts   Codex session metadata, token_count deltas and saved parser state
src/deepseek-scanner.ts DeepSeek Harness zstd/JSONL session logs -> turns and topics
src/antigravity-scanner.ts Antigravity/agy conversation databases (protobuf in SQLite) -> turns and topics
src/store.ts         * bun:sqlite schema, upserts, the queries stats needs, export/import for peers
src/stats.ts         * summary(): one window, one model and machine filter, one time zone -> everything the page shows
src/server.ts        * routes: /api/summary, /api/status, /api/refresh, /api/export, /api/limits, /api/widget, /healthz, /icon.png
src/widget.ts        * the panel card: items, blocks and the today / 7 days / 30 days views, from summary()
src/shared.ts        * the shared store: object-store interface (S3 and in-memory), publish, pull
src/limits.ts          plan usage limits: read the CLI's login, fetch /api/oauth/usage, publish and merge snapshots
src/codex-limits.ts    native Codex login and subscription-window parsing
src/peers.ts           peer discovery (USAGE_PEERS, counterparts, proxy) and pulls, service tokens, export packing (the fallback without a shared store)
src/pricing.ts         fallback Claude family and DeepSeek rates, Gemini rates, catalogue-based GPT and Claude costOf, shortModel, modelRank
src/space-pricing.ts   versioned ai-space GPT (and Claude, DeepSeek) pricing client, validation and persistent cache
src/testing-pricing.ts synthetic GPT catalogue used only by tests
src/config.ts          environment -> config (PORT, DATABASE_URL, USAGE_*, DSH_HOME)
web/index.html         theme and language before first paint, the kit's layer order, the /_space/* loaders
web/App.tsx          * the page: filter column (a drawer below 960 px), then three levels (cost tile with the daily chart beside plan limits; Breakdown; Details, the tables one tab at a time); filters in the URL, open tabs, folded filter groups, language and theme in localStorage, 60 s refresh
web/charts.tsx         inline-SVG charts (stacked daily bars with average and today, hourly bars, ranked bars), tooltip, legend
web/api.ts             the JSON types as the page sees them, formatting helpers
web/i18n.ts            English and Chinese; every visible string goes through t()
web/kit.css            copy of ai-space's Space Tiles kit (src/web/ui-kit/kit.css); never edit, re-copy it
web/styles.css         this app's rules in layer `app` on the kit's tokens: the left column's rows (sliding range wash, machine dots, folding), series slots, chart geometry, table columns and their stacked phone form, tooltip
deploy/app.service     user-level systemd unit template (@DIR@ substituted)
deploy/app.plist       macOS launchd agent template (@DIR@, @BUN@ substituted)
deploy/install.sh      dependencies, unit or agent, start, health check; what ai-space runs after cloning
deploy/post-receive    bare-repository hook for git-push deploys
scripts/pack.ts        the packages locally: ai-space's `space app release`
.github/workflows/release.yml  a `v*` tag: build, sign, GitHub release, catalog pull request
icon.png               panel icon, 256x256, rounded square on a transparent ground
.env.example           every variable the service reads
```

## Conventions

- Tests sit next to the code (`src/*.test.ts`), use `:memory:` databases, temporary directories and a scripted `fetch`; no network, no real transcripts.
- Widget contract: `GET /api/widget` -> `{ ok: true, items: [{ text, url, time }], asOf, staleAfter, blocks, views }`, built by `widgetPayload()` in `src/widget.ts` from stats.ts `summary()`. `items` stays for older panels; `blocks` (ai-space docs/app-spec.md, "Blocks") is built by `widgetBlocks()`: today's cost (delta vs the 7 full days before today, only when history reaches back that far), 7-day cost bars (a day with an unpriced model shows its priced part, a day without turns is null), Codex weekly percent used, today's tokens and sessions, top model. `views` (the widget interactions contract) are `today` (equal to `blocks`), `7d` and `30d`; a range view (`rangeBlocks()`) is the range's cost (delta vs the same number of days before it, only when history reaches the first of them), its daily cost bars, its tokens and sessions, then the Codex quota and the range's top model.
- Shared-store contract: a machine's directory is its name; `manifest.json` lists `files: { path: { hash, rows } }`; hashes are `Bun.hash` of the file text. A reader skips a file whose hash it already imported. Only this machine's own rows are published, never rows pulled from others.
- Export contract: `GET /api/export?since=<ms>[&gzip=1]` -> `{ ok, machine, sessions, turns, agents }` with the store's row shapes (gzipped with `x-ai-usage-gzip: 1` when asked and over 1 KB); only rows scanned here (`machine = ''`), never rows pulled from elsewhere, so a chain of hubs cannot double count.
- Series colours: a model's slot is its index in `summary.seriesOrder`: the models used in the window across every model and machine, most tokens first, then the rest of the all-time list. Filters never repaint; changing the range may. Past eight slots everything folds into "other" (before, slots followed all-time turns, so a new model such as Gemini always fell into "other").
- The page is Space Tiles (ai-space `docs/ui-kit.md`): `web/kit.css` in layer `kit`, the space's `/_space/ui.css` in layer `space` (added by the head script), `web/styles.css` in layer `app`. The kit's accent marks only the tile-title square, today in the daily chart, focus and the selected item; it never colours a series, a button or a checkbox. No ink button on this screen. The accent is the panel's (ai-space `docs/ui-kit.md#accent`): the manifest's `url` carries `accent={accent}` next to `lang={lang}`, and a head script before first paint keeps a valid `?accent=<light>.<dark>` under `space.accent` (else uses the saved one) and sets `--accent` in an unlayered `<style>`.
- **System bar.** Inside ai-space the page's header folds away and the panel's one bar stands over it.
  Every control in the header the person needs carries `data-space-item` (`="main"` for the main
  action, `="back"` for the way out of what is open), or it cannot be reached there; the logo, the name,
  中 / EN and the theme button do not. Keep the `bar.js` line in `<head>` and the `space-bar` listener in
  `web/App.tsx` (docs/app-spec.md#the-system-bar in ai-space).
- Series slots (`--s1`…`--s8`, `--s-other` in `web/styles.css`): the kit's ink, mid grey and amber, then steel blue, deep teal (sky in dark), plum (mauve), olive (sage), oxblood (brick), and a pale grey for "other". Light and dark are separate steps, each checked as a set against its tile surface with the dataviz palette validator (Machado 2009 protan/deutan simulation, OKLab ΔE×100): all pairs ≥ 8.6 under protan/deutan in both themes; unsimulated, all pairs ≥ 15 in light, adjacent slots ≥ 15 and all pairs ≥ 14.6 in dark. Ink and grey are neutral by the kit's rule, so the validator's lightness-band and chroma checks fail for them by design. Re-run the validator if a slot changes.
- English in code, comments, docs and commits; the page is bilingual. Commit messages follow Conventional Commits.

## Commands

```bash
bun install
bun src/index.ts                  # serve on 127.0.0.1:8880
bun src/index.ts scan|today|stats [range]
bun run check                     # typecheck + tests
bash deploy/install.sh            # install the user unit on a server
space app deploy ai-usage --rev origin/main   # on a host whose checkout is a clone, after git fetch
```

## Environment

| Variable | Meaning | Default |
| --- | --- | --- |
| `PORT` | port on 127.0.0.1 | 8880 |
| `DATABASE_URL` | `sqlite://<path>` of the cache (ai-space sets it) | `$SPACE_APP_DATA_DIR/usage.db`, else `data/usage.db` |
| `USAGE_SPACE_DB` | Space ledger path; `none` disables import | `SPACE_DB`, else workspace `data/space.db` |
| `USAGE_CODEX_RUNTIMES` | explicit comma-separated Codex runtime names, including retired names | discover `kind: codex-cli` in workspace `runtimes.yaml` |
| `SPACE_HOME` | workspace containing `runtimes.yaml` | infer from `SPACE_APP_DATA_DIR`, else `~/.ai-space` |
| `CODEX_HOME` | Codex CLI directory containing `auth.json`, `sessions` and `archived_sessions` | `~/.codex` |
| `DSH_HOME` | DeepSeek Harness directory containing `sessions` | `~/.dsh` |
| `USAGE_DEEPSEEK` | `none` skips the Harness session logs | scan `$DSH_HOME/sessions` |
| `USAGE_ANTIGRAVITY` | `none` skips the Antigravity conversations | scan `~/.gemini/antigravity{,-cli,-ide}` |
| `USAGE_SOURCES` | comma-separated Claude/Codex transcript directories (not DeepSeek or Antigravity) | Claude projects/Xcode plus Codex sessions/archived_sessions |
| `USAGE_SCAN_INTERVAL` | seconds between scans | 300 |
| `USAGE_ROLE` | `dashboard` (everything) or `collector` (scan and publish only; no page, no pulls) | dashboard |
| `USAGE_SYNC_INTERVAL` | seconds between shared-store syncs | 1800 |
| `USAGE_LIMITS` | providers whose plan limits are polled: `claude`, `codex`, comma-separated, or `none` | claude,codex |
| `USAGE_MACHINE` | this machine's name on the dashboard and in the shared store | `SPACE_NAME`, else the hostname |
| `BLOB_URL`, `S3_*` | the shared store (ai-space sets them from `storage.blobs`) | none = local only |
| `USAGE_PEERS` | `name=url,...` of ai-usage instances reachable directly | none |
| `SPACE_API_URL` | the space's API, for peer discovery, counterparts and service tokens, and GPT prices (ai-space sets it) | pricing defaults to loopback:8700 |

## Known pitfalls

- A dispatch record (`toolUseResult` with `agentId` and `agentType`) is not always present; a subagent seen only through its `subagents/agent-<id>.jsonl` file gets type `subagent`, and its project comes from the session of its turns.
- A DeepSeek Harness log being written can end in a partial zstd frame. `scanDeepseekSessions` reports it in `last.deepseek.error` and leaves the file's state untouched, so the next scan retries; a later success clears the error. The harness's title-generation request is not an `assistant/message` and carries no usage, so it is not counted.
- `startOfDay` works from the zone's wall clock; on a DST transition day the boundary may be an hour off. Nothing else depends on it.
- The space's `GET /api/apps?all=1` lists peer apps only once the hub has a snapshot of the peer; right after a boot the first pull may find no peers and the next one (five minutes later) does.
- Two machines with the same `USAGE_MACHINE` overwrite each other's directory in the shared store; names must be unique. Renaming a machine leaves its old directory behind (delete it by hand), and readers relabel the rows on the next pull because turns are keyed by message id.
- The usage endpoint is undocumented and rate limited (429 when polled hard); keep the five-minute interval. Its `limits` array is what the page shows; older answers without it fall back to `five_hour` / `seven_day` / `seven_day_<model>`.
- `SPACE_APP_URL_AI_USAGE` is read by ai-space, not by this service: the tile's link changes, the service does not care.

## Usage measurement

App pages load `/_space/usage.js` at runtime through the Space router. It records visible, recently active time without page content or credentials. Refresh existing tabs after deployment; earlier unmeasured time cannot be recovered. Direct-port access has no Space heartbeat endpoint. `usage.test.ts` checks every application page loader; run it with `bun test usage.test.ts`.

## Installation package

The app ships through the ai-space app catalog as a signed package (ai-space docs/app-catalog.md). `space.release.yaml` is its spec-2 declaration: `space.yaml` stays spec 1 for the git deployment, and the components of the two must be the same (`src/release.test.ts`). Its `build:` section says how a checkout becomes the package: `bun install --frozen-lockfile`, then `bun run build` bundles `src/index.ts` and the page into `dist/` (`dist/index.js` is the launch entry; it chdirs to its own directory, serves its hashed favicon itself and applies `PACKAGE_DEFAULTS` from `src/config.ts`, the literal `service.env` of `space.yaml`, under the variables it is given), and the package carries `dist` and `icon.png`; the source package adds the source. It runs in `background` mode so scans and shared-store syncs keep their clock.

As a package it still reads the Space user's own session logs (`~/.claude/projects`, `~/.codex`, `~/.dsh`, `~/.gemini`; the Space passes no `HOME`, so the home comes from the account) and the workspace ledger it finds from `SPACE_APP_DATA_DIR`. Machine settings of a package install (`USAGE_SOURCES`, `USAGE_LIMITS`, `USAGE_MACHINE`, ...) go in `<workspace>/data/ai-usage/.env`.

`bun run pack [-- --out DIR] [--sign-key FILE]` runs ai-space's `space app release` on this tree and writes `ai-usage-<version>.spaceapp` and `ai-usage-<version>-source.spaceapp`; the tree itself is never changed. To release: raise `version` in `space.release.yaml`, `package.json` and `VERSION` in `src/server.ts` together, commit, and push the tag `v<version>`: `.github/workflows/release.yml` builds, signs with the `SPACE_SIGN_KEY` secret, attaches both packages to the GitHub release and, with `CATALOG_TOKEN`, proposes the catalog entry. Install with `space app install ai-usage`, upgrade with `space app upgrade ai-usage`. A machine is served by the git deployment or by a package, never both.
