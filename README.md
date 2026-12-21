# ● opencode-model-badges

> **Live session badges on every model name — right inside the OpenCode model picker.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode](https://img.shields.io/badge/OpenCode-plugin-7c3aed.svg)](https://opencode.ai)
[![Version](https://img.shields.io/badge/version-0.5.0-green.svg)](https://github.com/engrtarun/opencode-model-badges/releases)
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
| `↻` | **Rate-limited** — the model hit a rate/usage limit; OpenCode is retrying with back-off |
| `✕` | **Rate/usage limit exhausted** — the retry policy gave up on a limit; shown until the provider's reset epoch (default 10 min, capped 24 h). Plain transport failures (502 storms, timeouts) never earn `✕` [#10] |

> **Only currently running sessions are counted — never history.** A model earns a badge only while it is actively working.

**Community:** questions, ideas, show-and-tell → [Discussions](https://github.com/engrtarun/opencode-model-badges/discussions). The v0.4 roadmap vote lives in [discussion #16](https://github.com/engrtarun/opencode-model-badges/discussions/16).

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
Copy-Item index.ts, lib.ts, autobg.ts, package.json "$env:USERPROFILE\.config\opencode\plugins\model-badges\"
```

```bash
# macOS / Linux
mkdir -p ~/.config/opencode/plugins/model-badges
cp index.ts lib.ts autobg.ts package.json ~/.config/opencode/plugins/model-badges/
```

The installer scripts create `~/.config/opencode/plugins/model-badges/`, download `index.ts`, `lib.ts`, `autobg.ts` and `package.json`, and print the reload step. Set `MODEL_BADGES_REPO` / `MODEL_BADGES_DIR` to override the download source or target folder.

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

- **T-15s:** one toast when the host exposes a toast API — `AutoBG: 15s — "bash" moves to background automatically` (you see it coming)
- **T=0:** the session runs the same operation Ctrl+B runs (`POST /api/session/{id}/background`) and, when a toast API exists, shows `AutoBG: moved to background (ran 1m01s)` — the tool **keeps running** in background (backgrounding never kills tools, that's the engine's own contract)
- **Scope is tools-only:** a model thinking/writing for 10 minutes is never touched — only open tool calls count (`session.tool.input.started → success/failed` on both v1 and v2 event vocabularies)
- **Won't touch:** subagent children (`parentID`, #12 guard), sessions not yet visible in the model map, already-ended tools (<60s), and one-shot per session turn (turn end re-arms it)
- **Cross-process safe (v0.4.3+):** running several OpenCode processes at once? An NTFS-atomic lock file (`.autobg-fire-<sid>.lock`, 10s TTL) means only the FIRST process posts the move — the rest stand down. Abandoned locks older than 60s are swept at setup and every 10 minutes, so stale `.autobg-fire-*.lock` files cannot pile up in the plugins folder
- **10-minute zombie cap:** a tool whose end event was missed stands down silently instead of firing on a stale clock

Threshold lives at the top of `autobg.ts` (`THRESHOLD_MS = 60_000`, `WARN_BEFORE_MS = 15_000`). **Toast honesty:** OpenCode v2.6.6 server plugins (`@opencode/plugin`) expose no toast API — toasts live only in TUI/GUI plugin parts. On such a build AutoBG performs the background move silently and the toast text goes to the opt-in debug log (`MODEL_BADGES_DEBUG=1`, see FAQ); a legacy/injected `client.tui.showToast` is still used when present. The background move itself never depends on the toast.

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
- **Debug logging (#2):** off by default — no directory writes, no `debug.log` touching the plugins folder. Set `MODEL_BADGES_DEBUG=1` in OpenCode's environment (or set `DEBUG = true` in `index.ts`) to opt in. Log lines carry `pid=<process id>` so logs from several OpenCode processes can be told apart; the folder is created lazily on the first line.
- **Tuning:** constants at the top of `index.ts` — `ACTIVITY_TTL_MS`, `STATUS_DEBOUNCE_MS`, `TOOL_MAX_MS`, `MIN_MULTI`, `RETRY_MARK_DEFAULT_MS`, `RETRY_MARK_MAX_MS`.

---

## ❓ FAQ

**Q. Why isn't the badge instant?**
Updates are pushed after a ~0.5s debounce. Updating per-token would reload the picker constantly and make it flicker — this is the sweet spot.

**Q. Why plain Unicode glyphs instead of emoji?**
`● ↻ ✕` are text glyphs, not emoji — they render monochrome and identical in every terminal and font (no color-emoji dependency, no Segoe UI surprises on Linux/SSH), and they align cleanly in monospace. Names carrying the legacy `✅` / `✔️ [N]` / `⭐` badges from v0.1.0 are still recognized and cleaned up on the first refresh.

**Q. Does history count?**
No — only *currently running* sessions count. Old sessions never earn a badge.

**Q. How long does the `✕` stay?**
Until the provider-provided reset epoch (from `retry-after`) if the event carried one, capped at 24 hours — otherwise a fixed 10-minute window. Any fresh activity (or a new run) replaces it with the normal badges.

**Q. How do I debug?**
Debug logging is **opt-in** (#2). Start OpenCode with `MODEL_BADGES_DEBUG=1` (or set `DEBUG = true` at the top of `index.ts`) and read `~/.config/opencode/plugins/model-badges/debug.log`. Each line carries `pid=<process id>` plus state snapshots like `map: sessions=… running=[…] retry=[…] exhausted=[…]`. With the flag unset, nothing is written and the folder is never created.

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
- **State survives restarts** — cooldowns persist in `~/.local/share/opencode/model-fallback-state.json`; the engine logs to `~/.local/share/opencode/fallback.log` (kept out of `plugins/` so log writes don't trigger plugin reloads). A per-session claim lock (`model-fallback-claim-<sid>.lock`) makes extra live plugin instances spectators instead of double-firing.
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

chain cycles · cycle/stop modes · doubling cooldown · persistent cooldown state · cancellation epochs for prompts/interrupts/unloads (azumag #44) · immediate vs transient classification · retry thresholds + retryable switch (HyeokjaeLee #12/#13) · last-user replay · revert of partial turns (peva3) · flow-preserving switch (zaplakhov) · mid-run continue message (renjfk) — deferred ideas (benchmarks, discovery scoring, account balancing, quota tools, provider-wide tier marks, cross-instance aggregation, ↻ countdown text) tracked in issues / `(deferred)` in `upstream.json`.

---

## 🤝 Contributing

Issues and PRs are welcome! `index.ts` is a single file, so it's easy to read. See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow. Good-first-issue ideas live on the [Issues page](https://github.com/engrtarun/opencode-model-badges/issues).

## 📄 License

[MIT](LICENSE) © [engrtarun](https://github.com/engrtarun)

---

Made with ❤️ for OpenCode power users. Star ⭐ if it saved you a "which model is busy right now?" moment!
