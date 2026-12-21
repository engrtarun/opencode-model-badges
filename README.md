# ● opencode-model-badges

> **Live session badges on every model name — right inside the OpenCode model picker.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode](https://img.shields.io/badge/OpenCode-plugin-7c3aed.svg)](https://opencode.ai)
[![Version](https://img.shields.io/badge/version-0.6.0-green.svg)](https://github.com/engrtarun/opencode-model-badges/releases)
[![tests](https://github.com/engrtarun/opencode-model-badges/actions/workflows/test.yml/badge.svg)](https://github.com/engrtarun/opencode-model-badges/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.6-green.svg)](package.json)
[![Zero-child-process](https://img.shields.io/badge/child%20processes-0-brightgreen.svg)](#-how-it-works)
[![SSE](https://img.shields.io/badge/events-SSE%20stream-orange.svg)](#-how-it-works)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Discussions](https://img.shields.io/badge/community-discussions-8957e5.svg)](https://github.com/engrtarun/opencode-model-badges/discussions)

<p align="center">
  <img src="docs/demo.gif" width="760" alt="live demo: running ● / ● [N] sessions, instant badge move on model switch (session.model.updated), rate-limited ↻, limit exhausted ✕">
</p>

Do you run 5-7 chat sessions at once and lose track of which model is busy and which is idle? This plugin appends a **live badge** to every model name in the picker:

```
┌─ model picker ────────────────────────────────┐
│  MiMo-V2.6-Flash Free ● [3]   ← 3 sessions    │
│  DeepSeek V4.1 Flash Free ●   ← 1 session     │
│  GLM-5.3 Flash Free ↻         ← rate-limited  │
│  Big Pickle ✕                 ← limit used up │
└───────────────────────────────────────────────┘
```

| Badge | Meaning |
| :---- | :----- |
| *(nothing)* | No session is currently running on that model |
| `●` | Exactly **1** chat session is running |
| `● [N]` | **N (2+)** sessions are running on the same model in parallel |
| `↻` | **Rate-limited** — the model hit a rate/usage limit; OpenCode is retrying with back-off. When the server reports a retry/reset epoch (`next` / `at`), the badge carries a live countdown: `↻ 4m`, `↻ 5h 20m` (v0.6.0, [#9](https://github.com/engrtarun/opencode-model-badges/issues/9)) |
| `✕` | **Rate/usage limit exhausted** — the retry policy gave up on a limit; shown until the provider's reset epoch (default 10 min, capped 24 h). Plain transport failures (502 storms, timeouts) never earn `✕` [#10]. Scoped provider/tier limits (free tier, account rate limit) put `✕` on every model of that provider (v0.6.0, [#6](https://github.com/engrtarun/opencode-model-badges/issues/6)) |

> **Only currently running sessions are counted — never history.** A model earns a badge only while it is actively working.

**Community:** questions, ideas, show-and-tell → [Discussions](https://github.com/engrtarun/opencode-model-badges/discussions). The **v0.7.0 roadmap vote** (12 candidate features) lives in [discussion #38](https://github.com/engrtarun/opencode-model-badges/discussions/38) — react with 👍 on the feature comments.

---

## 📦 Install

**Option A — one command (recommended):**

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main/install.ps1 | iex
```

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/engrtarun/opencode-model-badges/main/install.sh | sh
```

Or copy the files yourself:

```powershell
# Windows
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.config\opencode\plugins\model-badges" | Out-Null
Copy-Item index.ts, lib.ts, autobg.ts, config.ts, tui.tsx, tui-runtime.ts, package.json "$env:USERPROFILE\.config\opencode\plugins\model-badges\"
```

```bash
# macOS / Linux
mkdir -p ~/.config/opencode/plugins/model-badges
cp index.ts lib.ts autobg.ts config.ts tui.tsx tui-runtime.ts package.json ~/.config/opencode/plugins/model-badges/
```

The installer scripts create `~/.config/opencode/plugins/model-badges/`, download the 7 runtime files (`index.ts`, `lib.ts`, `autobg.ts`, `config.ts`, `tui.tsx`, `tui-runtime.ts`, `package.json`) and print the reload step. Set `MODEL_BADGES_REPO` / `MODEL_BADGES_DIR` to override the download source or target folder.

**Option B — config reference** (add to your `opencode.jsonc`):

```jsonc
{
  "plugin": ["C:/path/to/opencode-model-badges/index.ts"]
}
```

**Reload:** just touch the `LastWriteTime` of `opencode.jsonc` (or restart OpenCode) — the plugin loads instantly:

```powershell
(Get-Item "$env:USERPROFILE\.config\opencode\opencode.jsonc").LastWriteTime = Get-Date
```

**Uninstall:** delete the `plugins\model-badges` folder — done. No config entries, no registry, no background service.

---

## 🚀 Use cases

- **Multi-agent workflows** — 5-7 agents run on different models in parallel; open the picker and instantly see each model's load.
- **Free-model rotation** — a free model got rate-limited? It shows `↻` (retrying) or `✕` (limit used up) — switch to a healthy free one immediately.
- **Stuck session detection** — a session building for 10 minutes keeps its `●` on the same model (tool-call aware).
- **Fair model choice** — when opening a new session, pick a model that is not already overloaded.
- **Live status board** — the model picker doubles as a dashboard; no separate monitoring tool needed.
- **AutoBG hands-free** — a 1-minute tool run (build / script / download) moves itself to background — the foreground stays yours.

---

## 🛰️ AutoBG — long sessions move themselves to background (v0.4.2, retimed in v0.4.3)

A session whose **tool call** (`bash` / scripts / MCP) keeps the foreground blocked longer than **1 minute** is moved to background automatically — exactly what Ctrl+B does, exactly when you'd have wanted to press it:

- **T-15s:** one toast when a toast surface is available — `AutoBG: 15s — "bash" moves to background automatically` (you see it coming). On v0.6.0 the package's [`./tui` part](#-tui-companion-tui--real-toasts--footer-hud-v060) turns these into real OpenCode toasts + a footer HUD via the bridge files
- **T=0:** the session runs the same operation Ctrl+B runs (`POST /api/session/{id}/background`) and pushes `AutoBG: moved to background (ran 1m01s)` to the toast surface — the tool **keeps running** in background (backgrounding never kills tools, that's the engine's own contract)
- **Scope is tools-only:** a model thinking/writing for 10 minutes is never touched — only open tool calls count (`session.tool.input.started → success/failed` on both v1 and v2 event vocabularies)
- **Won't touch:** subagent children (`parentID`, #12 guard), sessions not yet visible in the model map, already-ended tools (<60s), and one-shot per session turn (turn end re-arms it)
- **Cross-process safe (v0.4.3+):** running several OpenCode processes at once? An NTFS-atomic lock file (`.autobg-fire-<sid>.lock`, 10s TTL) means only the FIRST process posts the move — the rest stand down. Abandoned locks older than 60s are swept at setup and every 10 minutes, so stale `.autobg-fire-*.lock` files cannot pile up in the plugins folder
- **10-minute zombie cap:** a tool whose end event was missed stands down silently instead of firing on a stale clock

Thresholds default to `THRESHOLD_MS = 60_000` / `WARN_BEFORE_MS = 15_000` at the top of `autobg.ts` and are **hot-reloadable** from `model-badges.json` (`autobg.thresholdMs`, `autobg.warnBeforeMs`, `autobg.capMs`, `autobg.enabled`). **Toast honesty:** OpenCode v2.6.6 server plugins (`@opencode/plugin`) expose no toast API — toasts live only in TUI/GUI plugin parts. The package's `./tui` part (`tui.tsx`) reads the bridge files in the OS temp dir and shows the real toasts + footer HUD; if that part is not loaded, AutoBG still performs the background move silently and the toast text goes to the opt-in debug log (`MODEL_BADGES_DEBUG=1`, see FAQ). A legacy/injected `client.tui.showToast` is still used when present. The background move itself never depends on the toast.

---

## 🖥️ TUI companion `./tui` — real toasts + footer HUD (v0.6.0)

The server part cannot render UI or call toasts on OpenCode v2.6.6. The package therefore exports a **TUI part** (`"./tui": "./tui.tsx"`, plugin id `model-badges-tui`):

- **What it does:** tails `opencode-model-badges-events.jsonl` (toast records) and `opencode-model-badges-status.json` (counts, retries, exhausted list, provider limits) in the OS temp dir — written by the server part only when `tuiBridge` is on (default).
- **Toasts:** calls `context.ui.toast.show({ title, message, variant, sessionID })` for AutoBG warnings/moves, rate-limit events and provider-wide limits. Records are deduped by id and truncated/rotated files are detected by prefix hash.
- **Footer HUD:** registers a `home.footer.status` slot rendering a compact line like `● 2 · ↻ 1 (4m) · ✕ 1` — disable with `hud: false` in the TUI part options, or `tuiBridge: false` in `model-badges.json`.
- **Paths:** `MODEL_BADGES_TUI_EVENTS` / `MODEL_BADGES_TUI_STATUS` override the bridge paths (same env vars for both parts); TUI options `eventsFile`, `statusFile`, `pollMs` (default 500 ms) also work.
- **Optional peers:** the TUI part imports `solid-js` and `@opencode/plugin/tui` — both are optional peer dependencies provided by OpenCode when the TUI part is loaded. The server part needs neither.

---

## 🧠 Health-aware fallback ordering (v0.6.0, feature 5)

`fallback.ts` now keeps a small persistent per-model health score (Bayesian success rate with a mild average-latency penalty; decays after 200 samples so stale history ages out). When a fallback is needed, healthy chain candidates are ranked by health score instead of static ring order — a model that keeps failing drops behind reliable ones, and cooldowns are still skipped. The stats persist with the existing cooldown state in `~/.local/share/opencode/model-fallback-state.json`. Set `"healthOrdering": false` in `fallback.json` to keep the legacy static chain order.

---

## ⚙️ How it works

```
┌────────────────────────┐   SSE stream (fetch, localhost)   ┌─────────────────────┐
│  OpenCode server       │ ────────────────────────────────▶ │  model-badges plugin │
│  GET /api/event        │   session.status / *.delta /      │                     │
│                        │   session.tool.* / usage.updated  │  runningCount map   │
└────────────────────────┘                                   └──────────┬──────────┘
                                                                         │ ctx.model.transform()
                                                              ┌──────────▼──────────┐
                                                              │  model name + badge  │
                                                              │  "DeepSeek ●"        │
                                                              └─────────────────────┘
```

- **Events:** the server's SSE endpoint (`/api/event`) is read with plain `fetch()` — **no child processes, no terminal flash, no external dependencies**.
- **Liveness logic (four layers, combined):**
  1. **Authoritative** — `session.status` events (`busy` / `retry` / `idle`).
  2. **Activity TTL** — generation-stream events (`.delta`, `session.step.*`, `session.tool.*`, `usage.updated`) keep a badge alive for 15 seconds.
  3. **Tool-call tracking** — during a long build/script the model goes silent; open tool calls are tracked by `toolCallID` so the badge survives (max 10-minute safety cap).
  4. **Rate-limit tracking** — a session whose status is `retry` is blocked, not running: the model earns `↻`. If the retry policy gives up (status drops to idle), the model keeps `✕` until the provider-provided `next` epoch (`retry-after`), capped at 24 h, default window 10 min. The back-off **reason** is honoured (#10): the event's own `message`/`error` text decides — explicit rate-limit vocabulary (or typed `provider.free-limit` classes) earns `✕`, transport wording (502/gateway/timeout/network) earns nothing at all, and unrecognised wording stays permissive (it can still mark `✕`).
- **Accuracy safety:** stale "idle" and "retry" marks are overridden by fresh activity, deleted sessions have all state cleaned, and a 10-minute safety refresh catches missed events.
- **Model switches:** when an event carries the selected model, its session's badge moves immediately without listing sessions again. Incomplete model events refresh the paginated map after the normal 0.5-second debounce; bulk session updates keep their 8-second debounce.
- **Multi-instance scope (#8):** the plugin attaches to one OpenCode server per process, discovered through `service.json` (`OPENCODE_SERVICE_JSON` overrides the first candidate). Each server's picker reflects **that server's** sessions — badges are per-instance, and sessions from other OpenCode windows/processes are not aggregated yet.
- **OpenCode v1 + v2 channels:** the same badge contract covers both event vocabularies — v1's `session.status` / `session.idle`, and v2's `session.model.selected` / `session.retry.scheduled` / `session.execution.*` (a model switch moves its badge instantly on both). Durable v2 frames replayed after a reconnect may fix bookkeeping but never paint liveness — no ghost ● on sessions that idled before the connection.
- **Badge hygiene:** names are rebuilt from the bare name every transform (old suffix stripped, new suffix appended) — double badges or stuck badges are impossible.
- **Countdown ticker (#9, v0.6.0):** a `↻ 4m` countdown is recomputed from the provider's retry/reset epoch on a single `setTimeout` that ticks at most every 30 s and is rescheduled **only while a retry/exhausted/provider mark is live** — no marks, no timer. It fires just past the nearest expiry so a mark clears cleanly on time. Flip `showCountdown` in the config file to keep plain `↻`.
- **Provider-wide limits (#6, v0.6.0):** when a retry carries a scoped limit reason (`free_tier_limit`, `account_rate_limit`, `freeusage`, `provider.free-limit`, …), the mark applies to **every model of that provider** — running sessions still win priority, sibling marks clear as soon as any session on the provider streams again. Set `providerWideLimits: false` for strict per-model marks.
- **Multi-server aggregation (#8, v0.6.0):** `OPENCODE_SERVICE_JSON` may list several `service.json` paths (path-delimiter separated), or add extra paths in `extraServiceJson` in the config file. The first discovered server stays the primary (`ctx.session.list`); every extra server gets its own SSE `/api/event` stream and paginated `/api/session` listing. Session keys are namespaced per server, so equal raw session IDs on two servers never collide, and running/marks counts are summed into the shared picker. An unreachable server never blocks or blanks the healthy ones.
- **TUI companion `./tui` (#1, v0.6.0):** server plugins on OpenCode v2.6.6 have no toast API, so the package also exports a TUI part (`tui.tsx`). The server part writes tiny JSONL toast records + a status snapshot into the OS temp dir (never inside the watched plugins folder); the TUI part tails them, calls the real `context.ui.toast.show(...)` and renders a compact `home.footer.status` HUD slot. Disable with `tuiBridge: false`. The server part still works alone.
- **Config file + hot reload (#6, v0.6.0):** drop a JSON config at `~/.config/opencode/model-badges.json` (or `MODEL_BADGES_CONFIG`, path-delimiter separated). The plugin watches its mtime (checked every 2 s) and applies changes without restarting OpenCode — including AutoBG thresholds and `extraServiceJson`. Files that are actually `service.json` payloads (they carry a `url`) are skipped, so sharing a folder is safe.
- **Debug logging (#2):** off by default — no directory writes, no `debug.log` touching the plugins folder. Set `MODEL_BADGES_DEBUG=1` in OpenCode's environment (or `"debug": true` in `model-badges.json`) to opt in. Log lines carry `pid=<process id>` so logs from several OpenCode processes can be told apart; the folder is created lazily on the first line.
- **Tuning:** constants at the top of `index.ts` — `ACTIVITY_TTL_MS`, `STATUS_DEBOUNCE_MS`, `TOOL_MAX_MS`, `MIN_MULTI`, `RETRY_MARK_DEFAULT_MS`, `RETRY_MARK_MAX_MS` — or override at runtime in `model-badges.json`.

### `model-badges.json` (all optional, hot reloaded)

Copy [`model-badges.example.json`](model-badges.example.json) to `~/.config/opencode/model-badges.json`:

```json
{
  "activityTtlMs": 15000,
  "toolMaxMs": 600000,
  "retryMarkDefaultMs": 600000,
  "retryMarkMaxMs": 86400000,
  "showCountdown": true,
  "providerWideLimits": true,
  "debug": false,
  "tuiBridge": true,
  "autobg": { "enabled": true, "thresholdMs": 60000, "warnBeforeMs": 15000, "capMs": 600000 },
  "extraServiceJson": []
}
```

Invalid values fall back to the defaults; AutoBG enforces `warnBeforeMs <= thresholdMs`. Config is re-checked on a 2 s interval and applied on mtime change — no restart needed.

---

## ❓ FAQ

**Q. Why isn't the badge instant?**
Updates are pushed after a ~0.5s debounce. Updating per-token would reload the picker constantly and make it flicker — this is the sweet spot.

**Q. Why plain Unicode glyphs instead of emoji?**
`● ↻ ✕` are text glyphs, not emoji — they render monochrome and identical in every terminal and font (no color-emoji dependency, no Segoe UI surprises on Linux/SSH), and they align cleanly in monospace. Names carrying the legacy `✅` / `✔️ [N]` / `⭐` badges from v0.1.0 are still recognized and cleaned up on the first refresh.

**Q. Does history count?**
No — only *currently running* sessions count. Old sessions never earn a badge.

**Q. How long does the `✕` stay?**
Until the provider-provided reset epoch (from `retry-after` / `next`) if the event carried one, capped at 24 hours — otherwise a fixed 10-minute window. A scoped provider/tier limit (`free_tier_limit`, `account_rate_limit`, …) puts `✕` on every model of that provider for the same window, clearing as soon as any session on the provider streams again. Any fresh activity (or a new run) replaces it with the normal badges.

**Q. How do I change the AutoBG threshold or other knobs without editing source?**
Create `~/.config/opencode/model-badges.json` (example: [`model-badges.example.json`](model-badges.example.json)) — it is hot-reloaded on save (mtime checked every 2 s). `MODEL_BADGES_CONFIG` overrides the path. Knobs: `activityTtlMs`, `toolMaxMs`, `retryMarkDefaultMs`, `retryMarkMaxMs`, `showCountdown`, `providerWideLimits`, `debug`, `tuiBridge`, `autobg.*` and `extraServiceJson`.

**Q. I run several OpenCode windows — do badges add up?**
Yes, in v0.6.0 (#8): add each server's `service.json` path to `extraServiceJson` in `model-badges.json` (or pass a path-delimiter-separated list in `OPENCODE_SERVICE_JSON`). The first server stays the primary (`ctx.session.list`); every extra server is read via its own SSE stream + paginated `/api/session`, and counts/marks are summed in the shared picker. A dead server is skipped without blanking the others.

**Q. How do I debug?**
Debug logging is **opt-in** (#2). Start OpenCode with `MODEL_BADGES_DEBUG=1` (or set `"debug": true` in `model-badges.json`) and read `~/.config/opencode/plugins/model-badges/debug.log`. Each line carries `pid=<process id>` plus state snapshots like `map: sessions=… running=[…] retry=[…] exhausted=[…]`. With the flag unset, nothing is written and the folder is never created.

**Q. Does it work with any provider/model?**
Yes — the plugin only transforms model *names*, so any provider is supported.

---

## 🧯 #2: `fallback` — all-in-one model fallback engine (same repo, second plugin)

Rate/usage limit aaya? This plugin aborts the stuck turn, puts the failed model on a doubling cooldown, and transparently re-sends the work on the next healthy model — your session, context and agent keep flowing. When the original model recovers, the next prompt goes back to it.

```
big-pickle ✕ (limit)  →  auto  →  glm-5.3-flash-free ✅  →  auto  →  back to big-pickle 🔄
```

- **Config:** `~/.config/opencode/fallback.json` — the chain is the full free pool (`big-pickle`, `glm-5.3-flash-free`, `deepseek-v4.1-flash-free`, `mimo-v2.6-flash-free`, `beam-free`, `flint-40b-free`, `nemotron-3.5-super-vl-free`). Delete lines to shrink it. See [`fallback.example.json`](fallback.example.json).
- **V2 plugin API:** exports `Plugin.define({ id: "fallback", setup(ctx) })` and consumes the server's SSE stream (`GET /api/event`, credentials from `service.json`) — no `client.app.log` / `client.tui` or in-process `event.subscribe()` dependency.
- **Modes:** `cycle` (wrap the chain) / `stop` (log and give up); transient errors (429/5xx) first let OpenCode's own retry policy take `maxRetries` swings, immediate classes (usage/quota) switch at once.
- **Mid-run failures** send a configurable continue message (the assistant already produced work) instead of replaying the prompt; `revertOnFallback` keeps history clean by staging + committing a revert of the incomplete assistant turn with `files: false` — via `ctx.session.revert` when the build exposes it, otherwise directly through `POST /api/session/:id/revert/stage` + `/revert/commit` using `service.json`.
- **Cancellation (upstream azumag #44):** a real user prompt (via the `ctx.session.hook("prompt", …)` hook on v2.6.6, with SSE interrupt/delete as fallback), a non-fallback interruption, session deletion or plugin unload invalidates that session's in-flight fallback epoch. Work suspended on an await never switches the model, reverts, or re-prompts after the turn was stopped; empty internal resume prompts leave it running.
- **Retryable switch (upstream HyeokjaeLee #12/#13):** if the host rejects the re-prompt while the interrupted turn is still settling, the fallback retries that re-send once instead of dropping the request.
- **Health-aware ordering (v0.6.0):** persisted per-model success rate + latency stats rank healthy candidates above unhealthy ones; `healthOrdering: false` restores the static ring. See above.
- **State survives restarts** — cooldowns + health persist in `~/.local/share/opencode/model-fallback-state.json`; the engine logs to `~/.local/share/opencode/fallback.log` (kept out of `plugins/` so log writes don't trigger plugin reloads). A per-session claim lock (`model-fallback-claim-<sid>.lock`) makes extra live plugin instances spectators instead of double-firing.
- **Install:** the badge plugin already comes from the installer above (under `plugins\model-badges\`). The fallback engine is a separate optional plugin at the top level of `plugins\`:

```powershell
Copy-Item fallback.ts "$env:USERPROFILE\.config\opencode\plugins\"
Copy-Item fallback.example.json "$env:USERPROFILE\.config\opencode\fallback.json"
```

```bash
cp fallback.ts ~/.config/opencode/plugins/
cp fallback.example.json ~/.config/opencode/fallback.json
```

- **Upstream watch (no submodules, no Watch needed):** [`upstream.json`](upstream.json) records feature sources + snapshot SHAs of 12 community repos; [`tools/upstream-check.mjs`](tools/upstream-check.mjs) runs daily on cron (`.github/workflows/upstream-check.yml`) and opens a tracking issue here the moment any upstream moves. The engine is an independent implementation — the manifest is traceability, not vendored code.

### Feature provenance (12 repos distilled)

chain cycles · cycle/stop modes · doubling cooldown · persistent cooldown state · health-aware dynamic ordering (v0.6.0) · cancellation epochs for prompts/interrupts/unloads (azumag #44) · immediate vs transient classification · retry thresholds + retryable switch (HyeokjaeLee #12/#13) · last-user replay · revert of partial turns (peva3) · flow-preserving switch (zaplakhov) · mid-run continue message (renjfk) — deferred ideas (benchmarks, discovery scoring, account balancing, proactive pre-limit switching, quota tools) tracked in issues / `(deferred)` in `upstream.json`. Provider-wide tier marks (#6), cross-instance aggregation (#8) and `↻` countdown text (#9) shipped in v0.6.0.

---

## 🤝 Contributing

Issues and PRs are welcome! `index.ts` is a single file, so it's easy to read. See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow. Good-first-issue ideas live on the [Issues page](https://github.com/engrtarun/opencode-model-badges/issues).

## 📄 License

[MIT](LICENSE) © [engrtarun](https://github.com/engrtarun)

---

Made with ❤️ for OpenCode power users. Star ⭐ if it saved you a "which model is busy right now?" moment!
