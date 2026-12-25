# ai-usage

**What Claude Code, Codex, DeepSeek Harness and Antigravity (`agy`) spent, on this machine and the others, from each tool's own session logs.**

Claude Code writes a JSONL transcript for every session under `~/.claude/projects`, whatever the plan: each model response carries its model and the four token counts (input, output, cache write, cache read). ai-usage reads those files, keeps the numbers in a small SQLite cache and shows them as a dashboard: tokens and cost estimates by day, by hour, by model, by project and branch, by session, by subagent type, and by machine.

Codex history comes from `~/.codex/sessions` and `~/.codex/archived_sessions` (or the same directories under `CODEX_HOME`). Its token records feed the same charts, filters, project/session tables, widget and shared-store sync. No subscription login is needed to read local history. ai-space Codex tasks that use ephemeral CLI sessions (translation, summaries, and similar calls) are imported from the local Space usage ledger.

DeepSeek Harness history comes from `~/.dsh/sessions` (or `$DSH_HOME/sessions`): one log per conversation, zstd-compressed by default and plain JSONL when the harness's compression is off. Each assistant step records its model and token counts, so DeepSeek usage appears in the same models, projects, sessions and cost views as the other runtimes. The harness's title-generation request is logged without token usage and is not counted.

It is an [ai-space](https://github.com/ericz-lab/ai-space) app and ships with it as a default app: a fresh space installs it on `init`. It also runs on its own with `bun src/index.ts`.

> **Works best with [ai-space](https://github.com/ericz-lab/ai-space) · 配合 ai-space 使用效果更佳.** On its own it is a complete dashboard for one machine. In a space it also gets the panel widget, the shared bucket and credentials for multi-machine sync without any configuration, GPT prices from the space's catalogue, and the usage of the space's own Codex tasks.

The idea and the transcript format notes come from [phuryn/claude-usage](https://github.com/phuryn/claude-usage), which does the same for one machine in Python. ai-usage adds the multi-machine part and the ai-space integration.

## What it shows

- **Range**: 5 hours (a subscription's rolling window), today, 7, 30, 90 days, all time; in the viewer's time zone.
- **Filters**: models (colours follow the model, not its rank, so a filter never repaints the survivors) and machines.
- **Plan usage limits**: Claude and Codex subscription usage, with session/weekly percentages and reset times. Codex also shows model-specific windows when supplied by the API. Each provider refreshes every five minutes; shared storage keeps the newest reading per provider/account.
- **Tiles**: tokens (with the subagents' share), estimated cost, sessions, turns, per-day average.
- **Charts**: daily usage stacked by model, hourly distribution (average per active day), by model, by machine, top projects, subagents by type. Every mark has a tooltip.
- **Tables**: cost by model with the four token kinds, sessions (project, topic, model, last active, duration, turns, tokens, cost), subagent dispatches, cost by project, cost by project and branch. Sortable, one table at a time behind tabs, the long ones fold.
- **Widget**: an ai-space panel card with today, the last seven days, the top model and the plan limits, switchable between today, 7 days and 30 days.
- English and Chinese (`?lang=`), light and dark (`?theme=`, else the OS setting).

## Multi-machine

Every machine runs the same ai-usage over its own transcripts. They share data through **one S3 prefix** (Cloudflare R2 or any S3-compatible bucket): each instance publishes its own rows under `<prefix>/<machine>/` (one file per day of turns, plus sessions and agents, and a manifest of content hashes) and reads every other machine's files whose hash changed. Machines never need to reach each other, only the bucket; a laptop behind NAT that is online an hour a day takes part like a server. Every view is computed once over one local cache with a machine filter, on whichever machine you open.

- **Inside ai-space** nothing is configured: `space.yaml` declares `storage.blobs: s3`, the space hands the prefix (`s3://<bucket>/ai-usage/`) and credentials over, and every space that shares the bucket shares the data. A space without S3 gets a file store and that instance stays local.
- **A machine outside a space** (a laptop) sets `BLOB_URL`, `S3_*` and `USAGE_MACHINE` in its `.env` to join the same prefix; `deploy/install.sh` installs a launchd agent on macOS so it publishes whenever the machine is awake.

A machine that only feeds the others sets `USAGE_ROLE=collector`: it scans and publishes, never pulls, and serves no page (the dashboard lives on the machine that has one; in ai-space every panel's tile points there through `SPACE_APP_URL_<NAME>`). The default role, `dashboard`, does everything.

Sync runs every 30 minutes (`USAGE_SYNC_INTERVAL`) and on the Refresh button. Publishing rewrites only the files whose content changed (today's, and any day still receiving final tallies); pulling downloads only what changed. A machine that was off for a month catches up in one round.

Without a bucket the older path still works: `USAGE_PEERS=box2=http://127.0.0.1:18880` names ai-usage instances reachable directly, or, inside a space, the instance pulls the ai-usage of the machines its space is connected to. Where ai-usage is installed as a package, its copies find each other as counterparts and read each other's export with a short-lived service token; turn on same-app access once per connection, on each machine (`space connection same-app <connection id> on`). Where it is still a git deployment, the pull goes through the space's peer proxy as before. A machine reachable several ways is pulled once: `USAGE_PEERS` first, then the counterpart, then the proxy. Each instance's `GET /api/export` only ever hands out its own rows, so nothing is counted twice.

## Cost estimates

Claude models are priced per model id at the Anthropic list prices ai-space serves with its GPT prices (`/api/model/pricing`, from ai-space's price module: its published catalogue and models.dev, refreshed daily), long-context prices included; the date shows in the footer. A Claude id ai-space does not list, or any Claude model when ai-space is unreachable and nothing is cached, falls back to the family table below, the Anthropic API list prices as of June 2026 (`src/pricing.ts`), per million tokens:

| Family | Input | Output | Cache write | Cache read |
| --- | --- | --- | --- | --- |
| fable, mythos | $10 | $50 | $12.50 | $1.00 |
| opus | $5 | $25 | $6.25 | $0.50 |
| sonnet | $3 | $15 | $3.75 | $0.30 |
| haiku | $1 | $5 | $1.25 | $0.10 |

DeepSeek models are priced per model id at the DeepSeek list prices ai-space serves (`/api/model/pricing`, `deepseek`); a DeepSeek id ai-space does not list, or an older ai-space, falls back to DeepSeek's list prices at peak, per million tokens:

| Model | Input | Output | Cache write | Cache read |
| --- | --- | --- | --- | --- |
| `deepseek-flash`, `deepseek-v4-flash` | $0.30 | $1.20 | $0.30 | $0.006 |
| `deepseek-v4-pro` | $1.32 | $3.96 | $1.32 | $0.044 |

Gemini models use the Gemini API's paid-tier Standard prices (read 2026-12-25), per million tokens; output includes thinking:

| Model | Input | Output | Cache read |
| --- | --- | --- | --- |
| `gemini-4-carbon` | $4.00 | $20.00 | $0.20 |
| `gemini-4-neon` | $3.00 | $15.00 | $0.15 |
| `gemini-helium` (`gemini-4-helium` in Antigravity's log) | $1.50 | $7.50 | $0.075 |
| `gemini-4-hydrogen` | $1.50 | $7.50 | $0.075 |

A Claude model ai-space does not list yet takes the price of the newest listed model of its family. Otherwise a model is priced by the family name its id contains (Anthropic) or by its id (DeepSeek, Gemini); anything else (local models, `<synthetic>`, unknown ids) shows as n/a, never as zero. A day, project or session with such a model in it shows the priced part as a floor (`≥ $12.30`). On a Pro or Max plan the figure is what the same usage would cost on the API, not a bill. DeepSeek's off-peak discount is not modelled: the session log does not retain per-request billing windows, so the estimate stays at peak rates.

## Run

```bash
bun install
bun src/index.ts                 # http://127.0.0.1:8880
bun src/index.ts scan            # read new transcript lines and session logs into the cache (and pull the peers), then exit
bun src/index.ts today           # today's usage by model, in the terminal
bun src/index.ts stats 30d       # totals, models, machines and projects for a range
```

Environment (`.env.example` lists everything): `PORT`, `DATABASE_URL` or `SPACE_APP_DATA_DIR` for the cache, `USAGE_SOURCES` for other transcript directories, `DSH_HOME` for the DeepSeek Harness directory (default `~/.dsh`), `USAGE_DEEPSEEK=none` to skip its logs, `USAGE_ANTIGRAVITY=none` to skip Antigravity, `USAGE_SCAN_INTERVAL`, `USAGE_SYNC_INTERVAL`, `USAGE_MACHINE` (else `SPACE_NAME`, else the hostname), `BLOB_URL` and `S3_*` for the shared store, `USAGE_PEERS`, `SPACE_API_URL` (set by ai-space).

## Inside ai-space

`space.yaml` declares the service (port 8880, `/healthz`), the widget, a SQLite database and the shared store (`blobs: { backend: s3, fallback: file }`). ai-space installs it as a default app on `init`: clone into `~/.ai-space/apps/ai-usage`, then `deploy/install.sh` (dependencies, a user-level systemd unit, start). On a machine with a hostname, set `SPACE_APP_URL_AI_USAGE=https://usage.<domain>` (an override without a query keeps the manifest's `?lang={lang}&accent={accent}`) in the workspace `.env` so the panel tile opens the public address; the manifest itself names loopback, which is right on a laptop. Git-push deploys work like any other app with `deploy/post-receive`.

### As a package

On a Space that installs apps from the app catalog, from the panel, or:

```sh
space app install ai-usage            # the signed package
space app install ai-usage --source   # cloned to <workspace>/app-src/ai-usage and built on your machine
```

The package runs as a background child of the Space on the port it assigns and reads the session logs of the account the Space runs as. Settings such as `USAGE_SOURCES`, `USAGE_LIMITS` or `USAGE_MACHINE` go in `<workspace>/data/ai-usage/.env`.

## API

| Route | |
| --- | --- |
| `GET /api/summary?range=7d&models=a,b&machines=x,y&tz=Asia/Tokyo` | everything the page shows |
| `GET /api/status` | machine, role, sources, counts, last scan, shared store, peers |
| `POST /api/refresh` | scan now, sync the shared store (or pull the peers), re-read the plan limits |
| `GET /api/limits` | plan usage limits: the newest reading per account |
| `GET /api/export?since=<ms>` | this machine's own rows, for a peer pull (`&gzip=1`: gzipped, marked `x-ai-usage-gzip: 1`; the only path open to counterparts) |
| `GET /api/widget` | the panel card; its day is this machine's zone unless `tz` says otherwise |
| `GET /healthz` | 200 |

Reads trust loopback; there is no token. Exposure is the space's job (a tunnel with a login in front).

## Not captured

Sessions that run server-side and write no local transcript (Claude's cloud sessions), calls made through the Anthropic API directly, DeepSeek Harness title generation, and Antigravity conversations in its older encrypted `.pb` format. Calls an app makes through ai-space's model service on this machine do write transcripts (they run the CLI) and are counted; the space's own model ledger stays the place to see them by app and purpose.

## License

MIT.

## Codex subscription usage

The integration follows [CodexBar's OAuth usage source](https://github.com/steipete/CodexBar/blob/main/docs/codex.md): read `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) and request `https://chatgpt.com/backend-api/wham/usage` with the access token and `ChatGPT-Account-Id`. Log in with `codex login` on the machine running ai-usage. API-key-only authentication does not provide subscription limits.

Credentials are read on each poll and never refreshed or rewritten. If the token expires, renew it through Codex; `/api/status` exposes `codexLimits` with the latest result. Failed requests retain the last successful snapshot and its original timestamp. No token is returned by the API or published to shared storage. Codex snapshots use `<machine>/limits-codex.json`; Claude keeps `<machine>/limits.json`, so older collectors remain compatible. Each provider/account is deduplicated independently. Collector instances publish both providers without serving the dashboard.

The usage endpoint is undocumented; unexpected responses appear as an unavailable reading rather than invented usage.

## Codex historical tokens and costs

The parser follows [CodexBar's local history approach](https://github.com/steipete/CodexBar/blob/main/docs/codex.md): `session_meta` identifies the session/project/branch, `turn_context` selects the model, and `event_msg` / `token_count` supplies per-request and cumulative usage. Repeated cumulative snapshots and the duplicate `token_usage_record` representation are not counted again. Input already includes cached tokens, so cache reads/writes are split out; reasoning tokens already belong to output. Explicit child history ordinals (or fork timestamps for older logs) exclude inherited context. Unattributed models remain `codex-unknown` and unpriced.

Only appended bytes are parsed after the initial scan. Model and counter state survive service restarts; incomplete trailing lines wait until settled. Stable session/event IDs prevent archive moves, copied files and shared-store imports from counting usage again. Only normalized usage and session metadata are shared, not prompt or response bodies. Explicit `USAGE_SOURCES` replaces the default directories; include both Codex directories if you use this setting.

GPT rates are maintained by **ai-space**, in its `src/space/model/gpt-prices.json`. ai-usage reads `GET /api/model/pricing` from `SPACE_API_URL` (default `http://127.0.0.1:8700`), sending its `SPACE_APP_TOKEN` as a bearer token (the space refuses an app's reads without it), on boot, during scans and before summary/widget reads, at most once a minute. Refresh forces a new fetch. There is no embedded GPT price table in this app.

The catalogue specifies its version, verification date, USD unit size, model rates, long-context thresholds/multipliers and optional Fast multiplier. The same rates power ai-space's Model usage. A successful response is cached in usage.db per source URL and survives restarts. On a timeout, invalid response or older ai-space without this endpoint, the last valid catalogue remains usable. With no valid catalogue, GPT costs show n/a; scanning and Claude costs still work. `/api/status` exposes `gptPricing` (source URL, date, fetch time, live/cached/unavailable state and error).

Costs use the current catalogue, including for historical rows. Input categories stay separate; long-context rules apply per recorded request, and explicit priority/fast tiers use the catalogue multiplier. Unknown models, unsupported tiers or unavailable cache-write prices stay unpriced. These are API-equivalent estimates, not subscription fees or invoices; tool and regional charges are not inferred.

## DeepSeek Harness history

The harness writes one log per conversation under `$DSH_HOME/sessions/<cwd encoded>/<session>/session.v4.jsonl`, zstd-compressed (`.zstd`) by default and plain JSONL with compression off. The `session` event supplies the id, cwd and creation time; `session/title` supplies the topic; every `assistant/message` event carries the model, the message id and `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`.

Compressed logs are published in frames rather than appended as text, so a changed file is decompressed and parsed whole. Turns are upserted by message id, which makes the repeated work idempotent; unchanged files (same size and mtime) are skipped. A file caught mid-write can end in a partial zstd frame: that file is reported in `last.deepseek.error` and retried on the next scan. A session created by a delegated agent carries `delegationDepth > 0` and is marked as subagent work.

`DSH_HOME` moves the harness directory (default `~/.dsh`); `USAGE_DEEPSEEK=none` turns the scan off. DeepSeek calls made by ai-space's own runtime are transcript-backed too, so the Space ledger import deliberately stays Codex-only and does not count them twice. The harness's title-generation request is not an `assistant/message` and carries no usage, so it is not counted.

## Antigravity (agy) history

The Antigravity app, its IDE and the `agy` CLI keep one SQLite database per conversation, `conversations/<id>.db`, under `~/.gemini/antigravity`, `~/.gemini/antigravity-ide` and `~/.gemini/antigravity-cli`. Their blobs are undocumented protobuf; `src/antigravity-scanner.ts` lists the fields it reads. Each model response records its uncached input, cached input and output (thinking included). `gen_metadata` names the model and the matching step has the time; a context compaction is recorded only as a step, so the two are merged by response id and each response counts once. Titles and subagent parents come from `conversation_summaries.db`.

Model ids lose Antigravity's routing and effort suffixes (`gemini-4-hydrogen-tiered-high` becomes `gemini-4-hydrogen`), so a Claude model used through Antigravity is counted with the same model used in Claude Code. A changed conversation is read whole. New rows can sit in the WAL, so its size and time are part of the change check; a database with nothing in its WAL is opened as immutable, which creates no files beside it. Older `.pb` conversations are encrypted and are not counted. Antigravity's plan quota is not read. `USAGE_ANTIGRAVITY=none` turns the scan off.

## ai-space Codex tasks

ai-space executes one-shot Codex completions with `--ephemeral`, so they have no session JSONL to scan. ai-usage also opens the **local** Space `model_calls` ledger read-only and imports those calls, including all retained history on first run. This needs no changes to ai-space and no additional dependencies.

The default ledger is `$SPACE_DB`, otherwise `<workspace>/data/space.db`. The workspace is `$SPACE_HOME`, inferred from `SPACE_APP_DATA_DIR` when running as an app, or `~/.ai-space`. Override with `USAGE_SPACE_DB=/path/to/space.db`; `USAGE_SPACE_DB=none` disables it. A missing ledger is silently skipped so standalone installations still work. `USAGE_SOURCES` controls transcript directories only.

Runtime names are discovered from entries with `kind: codex-cli` in `<workspace>/runtimes.yaml`. `USAGE_CODEX_RUNTIMES=codex,retired-codex` overrides discovery and can include retired names; only list runtimes that actually used the Codex CLI. Only `origin=run` rows are imported: imported history, persistent agent tasks and other runtime kinds are excluded to avoid counting transcript-backed usage twice. Calls without token counts are skipped; failed calls with recorded consumption still count.

Each call appears as a session under project `ai-space/<app>`; the session topic identifies the task tag (for example `translate`), runtime and execution backend. An SSH call belongs to the Space machine that requested it and holds the ledger, even when another machine supplied the Codex login. The existing model/machine filters, charts, cost estimates, export and shared-store sync all include these rows.

Space already separates input and cached tokens, so these counts are imported directly. Costs remain API-equivalent estimates using the dashboard price table; the ledger does not preserve per-internal-request context sizes or Fast tier, so exact CLI billing cannot be reconstructed. IDs include the source machine, ledger call id and start time; repeated scans and shared-store imports cannot duplicate a call. The cursor follows insertion IDs, allowing late-finishing calls with older start timestamps to be backfilled. A source anchor detects ledger replacement or retention changes and allows safe replay. Keep machine names unique and retain the authoritative ledger if you need to rebuild this history.

Imports run alongside transcript scans on boot, scheduled refresh, manual Refresh and CLI `scan`/`today`/`stats`. `/api/status` exposes the latest import count or error in `last.ledger`. No prompts, responses, credentials or ledger error text are imported into usage rows.
