// ---------------------------------------------------------------------------
// model-badges — live running-session badges on OpenCode model names
// ---------------------------------------------------------------------------
//
// What it shows (suffix on the model name inside the model picker):
//   exactly 1 session running on a model   ->  "Big Pickle ●"        (U+25CF dot)
//   2+ sessions running on the same model  ->  "Big Pickle ● [3]"    (dot + count)
//   model rate-limited (session retrying)  ->  "Big Pickle ↻"        (U+21BB retry arrow)
//   limit exhausted / final failure        ->  "Big Pickle ✕"        (U+2715 cross)
//   nothing running                        ->  no badge at all
//
// v0.6.0 additions:
//   - reset/retry countdown text on ↻ (#9): "↻ 4m", "↻ 5h 20m" (timer-driven
//     reloads only while a mark is live)
//   - provider-wide limit marks (#6): a scoped `action` (free_tier_limit /
//     account_rate_limit) or typed provider limit error marks every model of
//     that provider, clearing as soon as any session on it streams again
//   - multi-server aggregation (#8): MB_CONFIG.extraServiceJson / a
//     path.delimiter-separated OPENCODE_SERVICE_JSON list; counts and marks
//     from every discovered OpenCode server are summed in the picker
//   - file-backed config + hot reload: ~/.config/opencode/model-badges.json
//     (MODEL_BADGES_CONFIG overrides), watched for mtime changes
//   - TUI bridge: tiny JSONL toast records + a status snapshot in the OS temp
//     dir, consumed by the package's ./tui part (real toasts + footer HUD)
//
// Design notes:
//   - Pure Unicode text glyphs (● ↻ ✕) instead of emoji — monochrome,
//     monospace-friendly, and rendered identically by every terminal and
//     font (no Segoe UI Emoji / color-emoji dependency).
//   - Rate-limit visibility: OpenCode core classifies 429s and sets
//     session status to "retry" while it backs off. A retrying session is
//     NOT running — it earns ↻. When the status drops back to idle (the
//     retry policy gave up), the model keeps ✕ until the provider-provided
//     `next` retry epoch (usage-limit resets can be hours away), capped at
//     24h, falling back to RETRY_MARK_DEFAULT_MS when no `next` arrives.
//   - In-process ctx.event.subscribe() delivered ZERO events in practice;
//     this plugin instead consumes the server's SSE stream (GET /api/event)
//     with plain fetch() — no child processes, no terminal flash.
//   - Session liveness = generation-stream events (*.delta, session.step.*,
//     session.tool.*, usage.updated) with a TTL, PLUS explicit tracking
//     of open tool calls by toolCallID so long builds/scripts never lose
//     their badge while the model is silent.
//   - Names are re-derived from the bare name on every transform (badge
//     suffix is stripped first), so badges can never accumulate or go stale.
//
// License: MIT

import { Plugin } from "@opencode/plugin"
import { classifyRetry, countRunningModels, formatCountdown, pickBadge, stripBadge } from "./lib.ts"
import { createAutoBg } from "./autobg.ts"
import { loadConfigFrom, type BadgesConfig } from "./config.ts"

// #2: debug logging is opt-in and off by default. Set MODEL_BADGES_DEBUG=1
// in the environment, "debug": true in model-badges.json, or flip DEBUG to
// true to write debug.log; lines carry the process id.
const DEBUG = false

const MAP_REFRESH_DEBOUNCE_MS = 8_000
const STATUS_DEBOUNCE_MS = 500
// Only generation-stream events prove a session is alive RIGHT NOW.
// (Plain session.updated / title events do NOT — that was an early
// false-positive bug that put ✅ on idle models.)
const GEN_RE = /(\.delta|\.streamed)$|session\.(step|tool)\.|session\.(text|reasoning)\.|usage\.updated/
// Tool calls: during a LONG tool (build/script) the model streams nothing,
// so the activity TTL would expire even though the session IS busy. Open tool
// executions are therefore tracked explicitly via toolCallID: start -> open,
// success/failed -> closed. (Counting events was leaky — one call fires BOTH
// tool.called and tool.input.started — a Set of toolCallIDs is exact.)
const TOOL_START_RE = /session\.tool\.(called|input\.started|started)$/
const TOOL_END_RE = /session\.tool\.(success|failed|errored|error|done|finished|closed)$/
// OpenCode v2 moved execution state out of session.status entirely:
//   session.retry.scheduled { at, attempt, error } — rate-limit back-off
//   session.execution.started|succeeded|failed|interrupted — turn lifecycle
// Both ship `created` stamps and durable envelopes that can REPLAY after a
// reconnect, so liveness marks are gated on arrival freshness.
const V2_RETRY_RE = /^session\.retry\.scheduled$/
const V2_EXEC_RE = /^session\.execution\.(started|succeeded|failed|interrupted)$/
// Frames stamped older than this relative to the current connection are
// history, never liveness (ghost ● guard for replayed session.step.*).
const REPLAY_GATE_MS = 2_000
const RECONNECT_MS = 3_000
const MAP_REFRESH_INTERVAL_MS = 10 * 60_000
const AUTOBG_LOCK_MS = 10_000
const AUTOBG_LOCK_GC_MS = 60_000
const AUTOBG_LOCK_SWEEP_MS = 10 * 60_000
// Countdown text only changes on minute boundaries; a slow 30s tick is enough
// and it exists ONLY while a retry/exhausted/provider mark is live (#9).
const MARK_TICK_MS = 30_000
const CONFIG_CHECK_MS = 2_000

// Scoped limit reasons that apply to a whole provider/tier (#6). A plain
// per-model 429 (no scoped action / typed error) keeps per-model marks.
const SCOPED_LIMIT_RE =
  /free[ _-]?(?:tier|usage)[ _-]?limit|account[ _-]?rate[ _-]?limit|provider\.(?:free|go|chatgpt)-limit|freeusage|gousage|chatgpt.?limit/i

const providerOfKey = (key: string | undefined): string | undefined => {
  if (!key) return undefined
  const i = key.indexOf("/")
  return i > 0 ? key.slice(0, i) : undefined
}

const internalKey = (serverIdx: number, sid: string): string =>
  serverIdx === 0 ? sid : `${serverIdx}::${sid}`
const keyServerIdx = (key: string): number => {
  const m = /^(\d+)::/.exec(key)
  return m ? Number(m[1]) : 0
}
const rawSidOf = (key: string): string => key.replace(/^\d+::/, "")

type ProviderMark = { until: number; kind: "retry" | "exhausted"; reason?: string }

export default Plugin.define({
  id: "model-badges",
  async setup(ctx) {
    // Hoist node built-ins ONCE at the very top: NO dynamic import() may ever
    // run inside a timer or event callback — under node 22's mocked event
    // loop an import() issued from a timer callback never resolves (stalls),
    // and in production the per-fire Promise.all just wastes microtasks.
    const [fs, os, path] = await Promise.all([
      import("node:fs"),
      import("node:os"),
      import("node:path"),
    ])
    const dataDir = path.join(os.homedir(), ".config", "opencode", "plugins", "model-badges")
    const configCandidates = [
      ...(process.env.MODEL_BADGES_CONFIG
        ? process.env.MODEL_BADGES_CONFIG.split(path.delimiter).filter(Boolean)
        : []),
      path.join(os.homedir(), ".config", "opencode", "model-badges.json"),
      path.join(dataDir, "model-badges.json"),
    ]

    // File-backed config + hot reload (deep feature #6).
    let loaded = loadConfigFrom(fs, configCandidates)
    let cfg: BadgesConfig = loaded.cfg
    let cfgPath = loaded.path
    let cfgMtime = loaded.mtimeMs

    // #2 + #6: debug log is disabled by default. Only resolve/prepare the path
    // when explicitly enabled, and create the directory lazily on the first line.
    const debugFromEnv = () => DEBUG || process.env.MODEL_BADGES_DEBUG === "1"
    let debugEnabled = debugFromEnv() || cfg.debug
    const debugPath = path.join(dataDir, "debug.log")
    let debugDirReady = false
    const dbg = (msg: string) => {
      if (!debugEnabled) return
      try {
        if (!debugDirReady) {
          fs.mkdirSync(dataDir, { recursive: true })
          debugDirReady = true
        }
        fs.appendFileSync(debugPath, `${new Date().toISOString()} pid=${process.pid} ${msg}\n`)
      } catch {}
    }

    // ---- TUI bridge (deep feature #1) --------------------------------------
    // Server plugins cannot show toasts on OpenCode v2.6.6 (no toast API in
    // the server Context). The package's ./tui part owns the real toasts/HUD;
    // this bridge drops tiny JSON/JSONL records into the OS temp dir (never
    // inside the watched plugins folder) which tui.tsx tails.
    const tuiEventsPath =
      process.env.MODEL_BADGES_TUI_EVENTS ?? path.join(os.tmpdir(), "opencode-model-badges-events.jsonl")
    const tuiStatusPath =
      process.env.MODEL_BADGES_TUI_STATUS ?? path.join(os.tmpdir(), "opencode-model-badges-status.json")
    let tuiSeq = 0
    const emitTuiEvent = (
      title: string,
      message: string,
      variant: "info" | "success" | "warning" | "error",
      sessionID?: string,
    ) => {
      if (!cfg.tuiBridge) return
      try {
        const rec = {
          id: `${process.pid}-${Date.now()}-${++tuiSeq}`,
          ts: Date.now(),
          title,
          message,
          variant,
          ...(sessionID ? { sessionID } : {}),
        }
        fs.appendFileSync(tuiEventsPath, JSON.stringify(rec) + "\n")
      } catch {}
    }

    // ---- state ------------------------------------------------------------
    // Internal session key = raw sessionID on the primary server (idx 0) and
    // "<idx>::<sid>" on extra servers, so multi-server maps can never collide
    // while single-server behaviour (incl. toast sessionIDs) stays identical.
    const sessionModels = new Map<string, string>()
    let modelRevision = 0
    const statusBusy = new Set<string>()
    const statusRetry = new Set<string>()
    const statusKnown = new Set<string>()
    // internal sid -> epoch until which the model stays marked "limit
    // exhausted" (✕) after that session's retry status dropped to idle.
    const retryMark = new Map<string, number>()
    // internal sid -> active retry epoch used for the ↻ countdown (#9)
    const retryUntil = new Map<string, number>()
    // providerID -> provider-wide mark (#6)
    const providerMarks = new Map<string, ProviderMark>()
    // internal sid -> providerID that received a scoped limit from this session
    const providerScope = new Map<string, string>()
    // Wall-clock of the last successful SSE connection: durable v2 payloads
    // can replay after a reconnect, so `created` < connectEpoch = history.
    let connectEpoch = Date.now()
    // Recent generation-stream timestamps for sessions whose status is unknown
    const lastActivity = new Map<string, number>()
    // Open tool executions per session: internal sid -> Map<toolCallID, startedAt>
    const toolBusy = new Map<string, Map<string, number>>()
    // model key -> counts aggregated across all discovered servers
    let runningCount = new Map<string, number>()
    let retryCount = new Map<string, number>()
    let retryUntilByModel = new Map<string, number>()
    let exhaustedModels = new Set<string>()

    // ---- multi-server discovery (#8) --------------------------------------
    type Server = { idx: number; url: string; password: string; abort: AbortController }
    let servers: Server[] = []
    let nextServerIdx = 0 // idx 0 = first discovered server (the local ctx.session), extras get 1, 2, …
    const serverByIdx = (idx: number) => servers.find((s) => s.idx === idx)

    const authHeader = (password: string) =>
      "Basic " + Buffer.from("opencode:" + password).toString("base64")

    const serviceCandidatePaths = () => {
      const envPaths = process.env.OPENCODE_SERVICE_JSON
        ? process.env.OPENCODE_SERVICE_JSON.split(path.delimiter).filter(Boolean)
        : []
      return [
        ...envPaths,
        path.join(os.homedir(), ".local", "state", "opencode", "service.json"),
        path.join(os.homedir(), ".config", "opencode", "service.json"),
        ...cfg.extraServiceJson,
      ]
    }

    const discoveredServers = (): { url: string; password: string }[] => {
      const out: { url: string; password: string }[] = []
      const seen = new Set<string>()
      for (const p of serviceCandidatePaths()) {
        if (!p) continue
        try {
          const j = JSON.parse(fs.readFileSync(p, "utf8")) as { url?: unknown; password?: unknown }
          if (typeof j.url !== "string" || !j.url || typeof j.password !== "string" || !j.password) continue
          const url = j.url.replace(/\/+$/, "")
          if (!url || seen.has(url)) continue
          seen.add(url)
          out.push({ url, password: j.password })
        } catch {}
      }
      return out
    }

    // ---- publish TUI status + countdown ticker -----------------------------
    let lastStatusSnapshot = ""
    let lastStatusWrite = 0
    const writeTuiStatus = (now: number, force = false) => {
      if (!cfg.tuiBridge) return
      try {
        const snapshot = JSON.stringify({
          running: Object.fromEntries(runningCount),
          retrying: Object.fromEntries(retryCount),
          retryUntil: Object.fromEntries(retryUntilByModel),
          exhausted: [...exhaustedModels],
          providerLimits: [...providerMarks.entries()]
            .filter(([, m]) => m.until > now)
            .map(([provider, m]) => ({ provider, kind: m.kind, until: m.until, reason: m.reason })),
        })
        if (!force && snapshot === lastStatusSnapshot && now - lastStatusWrite < 10_000) return
        lastStatusSnapshot = snapshot
        lastStatusWrite = now
        fs.writeFileSync(tuiStatusPath, JSON.stringify({ updatedAt: now, ...JSON.parse(snapshot) }))
      } catch {}
    }

    // Countdown ticker (#9): a single setTimeout rescheduled only while a
    // retry/exhausted/provider mark is live. It ticks at most every 30s for
    // the countdown text and fires just past the nearest expiry so a mark
    // clears cleanly on time. No live marks -> no timer at all.
    let markTimer: ReturnType<typeof setTimeout> | undefined
    let markTickAt = 0
    const syncMarkTicker = () => {
      const now = Date.now()
      let earliest = Infinity
      const note = (until: number | undefined) => {
        if (typeof until === "number" && Number.isFinite(until) && until > now && until < earliest) earliest = until
      }
      for (const until of retryMark.values()) note(until)
      for (const until of retryUntil.values()) note(until)
      for (const m of providerMarks.values()) note(m.until)
      if (!Number.isFinite(earliest)) {
        if (markTimer) clearTimeout(markTimer)
        markTimer = undefined
        markTickAt = 0
        return
      }
      const desired = Math.min(now + MARK_TICK_MS, earliest + 50)
      if (markTimer && markTickAt <= desired) return
      if (markTimer) clearTimeout(markTimer)
      markTickAt = desired
      markTimer = setTimeout(() => {
        markTimer = undefined
        markTickAt = 0
        markTick()
      }, Math.max(50, desired - now))
    }
    const pruneMarks = (now: number) => {
      for (const [p, m] of [...providerMarks]) if (now >= m.until) providerMarks.delete(p)
      for (const [sid, until] of [...retryUntil]) {
        if (!statusRetry.has(sid)) {
          retryUntil.delete(sid)
          continue
        }
        if (now >= until) {
          retryUntil.delete(sid)
          // The scheduled retry/reset epoch passed without a follow-up
          // event: when its terminal mark is also expired the retry is stale
          // and must vanish (transport back-offs never set a terminal mark).
          if ((retryMark.get(sid) ?? 0) <= now) statusRetry.delete(sid)
        }
      }
    }

    const recomputeRunning = () => {
      const now = Date.now()
      pruneMarks(now)
      const { running, retrying, exhausted, retryingUntil } = countRunningModels({
        sessionModels,
        statusBusy,
        statusRetry,
        statusKnown,
        retryMark,
        lastActivity,
        toolBusy,
        now,
        activityTtlMs: cfg.activityTtlMs,
        toolMaxMs: cfg.toolMaxMs,
        retryUntilBySession: retryUntil,
      })
      runningCount = running
      retryCount = retrying
      exhaustedModels = exhausted
      retryUntilByModel = retryingUntil
      writeTuiStatus(now)
      syncMarkTicker()
    }

    const reloadModels = () => {
      void ctx.model.reload().catch((e) => dbg(`model reload: ${e}`))
    }

    // Timer-driven countdown refresh (#9): only exists while a mark is live.
    function markTick() {
      recomputeRunning()
      reloadModels()
      dbg("mark tick")
    }

    // ---- provider-wide mark helpers (#6) -----------------------------------
    const setProviderMark = (
      provider: string,
      kind: "retry" | "exhausted",
      until: number,
      reason: string | undefined,
      sid: string | undefined,
      now: number,
    ) => {
      if (!cfg.providerWideLimits || !provider) return
      const prev = providerMarks.get(provider)
      const prevActive = prev && prev.until > now ? prev : undefined
      const nextKind: "retry" | "exhausted" =
        kind === "exhausted" ? "exhausted" : prevActive?.kind === "exhausted" ? "exhausted" : "retry"
      const nextUntil = Math.max(prevActive?.until ?? 0, until)
      if (prevActive && prevActive.kind === nextKind && nextUntil <= prevActive.until) {
        if (sid) providerScope.set(sid, provider)
        return
      }
      providerMarks.set(provider, { until: nextUntil, kind: nextKind, reason: reason ?? prevActive?.reason })
      if (sid) providerScope.set(sid, provider)
      if (!prevActive || prevActive.kind !== nextKind) {
        emitTuiEvent(
          "Provider limit",
          nextKind === "retry"
            ? `${provider} is rate-limited — all its models show ↻`
            : `${provider} limit exhausted — all its models show ✕`,
          "warning",
          sid ? rawSidOf(sid) : undefined,
        )
      }
    }
    const clearProviderForSession = (sid: string): boolean => {
      const prov = providerOfKey(sessionModels.get(sid))
      if (!prov) return false
      const had = providerMarks.delete(prov)
      if (had) {
        for (const [s, p] of [...providerScope]) if (p === prov) providerScope.delete(s)
      }
      return had
    }
    const markProviderExhaustedForSession = (sid: string) => {
      const prov = providerScope.get(sid)
      providerScope.delete(sid)
      if (!prov) return
      const m = providerMarks.get(prov)
      const now = Date.now()
      if (!m || m.until <= now || m.kind === "exhausted") return
      // Keep the provider mark alive for the same reset window the per-model
      // ✕ mark holds (retryMark), even if the retry countdown was shorter.
      const until = Math.max(m.until, retryMark.get(sid) ?? 0)
      providerMarks.set(prov, { ...m, until, kind: "exhausted" })
      emitTuiEvent("Provider limit", `${prov} limit exhausted — all its models show ✕`, "warning", rawSidOf(sid))
    }

    // ---- session -> model map (in-process, paginated) ----
    const processSessionList = (serverIdx: number, list: unknown, seen: Set<string>) => {
      if (!Array.isArray(list)) return
      for (const raw of list) {
        const s = raw as {
          id?: unknown
          model?: { providerID?: unknown; id?: unknown }
          parentID?: unknown
          time?: { busy?: unknown; idle?: unknown }
        }
        if (!s || typeof s.id !== "string" || !s.model) continue
        if (typeof s.model.providerID !== "string" || typeof s.model.id !== "string") continue
        // Subagent sessions are children of the conversation you see — they
        // run on the same model and would inflate the count (#12).
        if (typeof s.parentID === "string") continue
        const sid = internalKey(serverIdx, s.id)
        const key = `${s.model.providerID}/${s.model.id}`
        sessionModels.set(sid, key)
        seen.add(sid)
        // v2 Session.Info carries execution state on the wire — seed the
        // authoritative busy set from it so a badge never flickers off while
        // the SSE stream catches up after a reconnect.
        const ti = s.time
        if (typeof ti?.busy === "number" && (typeof ti.idle !== "number" || ti.busy > ti.idle)) {
          statusKnown.add(sid)
          statusBusy.add(sid)
          statusRetry.delete(sid)
          retryUntil.delete(sid)
        }
      }
    }
    const dropUnseenForServer = (serverIdx: number, seen: Set<string>) => {
      for (const k of [...sessionModels.keys()]) {
        if (keyServerIdx(k) === serverIdx && !seen.has(k)) sessionModels.delete(k)
      }
    }
    const removeServerState = (serverIdx: number) => {
      const keys = new Set<string>()
      for (const map of [sessionModels, statusBusy, statusRetry, statusKnown, retryMark, retryUntil, lastActivity, toolBusy, providerScope]) {
        for (const k of [...map.keys()]) {
          if (keyServerIdx(k) === serverIdx) {
            keys.add(k)
            map.delete(k)
          }
        }
      }
      for (const k of keys) autoBg.clear(k)
    }

    const refreshMap = async () => {
      const revision = modelRevision
      for (const srv of [...servers]) {
        if (srv.abort.signal.aborted) continue
        const seen = new Set<string>()
        // One unreachable/slow server must never block or blank the badges
        // from the healthy ones (#8).
        try {
          if (srv.idx === 0) {
            let cursor: string | undefined
            for (let page = 0; page < 200; page++) {
              const input: { limit: number; cursor?: string } = { limit: 100 }
              if (cursor) input.cursor = cursor
              const res = await ctx.session.list(input)
              // An event is newer than an in-flight list; don't restore its old model.
              if (revision !== modelRevision) {
                schedule(MAP_REFRESH_DEBOUNCE_MS)
                return
              }
              processSessionList(0, res.data, seen)
              cursor = res.cursor?.next
              if (!cursor) break
            }
          } else {
            let cursor: string | undefined
            for (let page = 0; page < 200; page++) {
              const qs = new URLSearchParams({ limit: "100" })
              if (cursor) qs.set("cursor", cursor)
              const res = await fetch(`${srv.url}/api/session?${qs.toString()}`, {
                headers: { Authorization: authHeader(srv.password) },
                signal: srv.abort.signal,
              })
              if (!res.ok) throw new Error(`session list HTTP ${res.status}`)
              const body = (await res.json()) as { data?: unknown; cursor?: { next?: string } }
              if (revision !== modelRevision) {
                schedule(MAP_REFRESH_DEBOUNCE_MS)
                return
              }
              processSessionList(srv.idx, body?.data, seen)
              cursor = body?.cursor?.next
              if (!cursor) break
            }
          }
          dropUnseenForServer(srv.idx, seen)
        } catch (e) {
          if (srv.abort.signal.aborted) continue
          dbg(`map refresh failed server=${srv.idx}: ${e}`)
        }
      }
      recomputeRunning()
      dbg(
        `map: sessions=${sessionModels.size} servers=${servers.length} running=[${[...runningCount].map(([k, n]) => `${k}(${n})`).join(",")}] ` +
          `retry=[${[...retryCount].map(([k, n]) => `${k}(${n})`).join(",")}] ` +
          `exhausted=[${[...exhaustedModels].join(",")}]`,
      )
    }

    // ---- model name transform ----
    await ctx.model.transform((editor) => {
      try {
        const now = Date.now()
        for (const model of editor.list()) {
          const key = `${model.providerID}/${model.id}`
          const base = stripBadge(model.name)
          const n = runningCount.get(key) ?? 0
          let r = retryCount.get(key) ?? 0
          let ex = exhaustedModels.has(key)
          let until = cfg.showCountdown ? retryUntilByModel.get(key) : undefined
          // Provider/tier-wide marks (#6): running always wins (pickBadge
          // priority), then retry, then exhausted — siblings get the mark too.
          const pm = cfg.providerWideLimits ? providerMarks.get(model.providerID) : undefined
          if (pm && pm.until > now) {
            if (pm.kind === "retry") {
              r = Math.max(r, 1)
              if (cfg.showCountdown && (until === undefined || pm.until > until)) until = pm.until
            } else if (r <= 0) {
              ex = true
            }
          }
          const suffix = pickBadge(n, r, ex, until, now)
          const final = base + suffix
          if (final !== model.name) {
            editor.update(model.providerID, model.id, (draft) => {
              draft.name = final
            })
          }
        }
      } catch (e) {
        dbg(`transform: ${e}`)
      }
    })

    // ---- debounced refresh + reload ----
    let timer: ReturnType<typeof setTimeout> | undefined
    let timerDelay = 0
    const run = () => {
      timer = undefined
      void refreshMap()
        .then(() => ctx.model.reload())
        .catch((e) => dbg(`refreshMap: ${e}`))
    }
    // Keep the EARLIEST deadline — status updates must not be pushed back
    const schedule = (delay: number) => {
      const wait = timer ? Math.min(timerDelay, delay) : delay
      if (timer) clearTimeout(timer)
      timerDelay = wait
      timer = setTimeout(run, delay === STATUS_DEBOUNCE_MS ? delay : wait)
    }

    // Initial map refresh + slow safety refresh (guards against missed events)
    schedule(STATUS_DEBOUNCE_MS)
    const safety = setInterval(() => schedule(MAP_REFRESH_DEBOUNCE_MS), MAP_REFRESH_INTERVAL_MS)
    // A v2 back-off whose follow-up execution event was missed (restart,
    // reconnect) must not hold ↻ forever — drop it once its terminal mark expires.
    const sweeper = setInterval(() => {
      const now = Date.now()
      let stale = false
      for (const sid of [...statusRetry]) {
        if ((retryMark.get(sid) ?? 0) <= now) {
          statusRetry.delete(sid)
          retryUntil.delete(sid)
          stale = true
        }
      }
      if (stale) {
        recomputeRunning()
        reloadModels()
        schedule(STATUS_DEBOUNCE_MS)
      }
      sweepStaleFireLocks()
    }, 60_000)

    // ---- AutoBG: auto-move sessions whose tool runs cross 1 minute ----
    // TUI part owns real toasts on v2.6.6 server builds; legacy/injected
    // client.tui.showToast is still used when present (integration tests).
    const bgToast = async (
      message: string,
      variant: "info" | "success" | "warning" | "error" = "info",
      title?: string,
      sessionKey?: string,
    ) => {
      const toastTitle = title ?? "AutoBG"
      const c = ctx as { client?: { tui?: { showToast?: unknown } } }
      const fn = c.client?.tui?.showToast
      if (typeof fn === "function") {
        try {
          await (fn as (b: object) => Promise<unknown>)({ body: { message, variant, title: toastTitle } })
        } catch (e) {
          dbg(`autobg toast failed (${variant}): ${e}`)
        }
      } else {
        dbg(`autobg toast unavailable on this build (${variant}): ${message}`)
      }
      emitTuiEvent(toastTitle, message, variant, sessionKey ? rawSidOf(sessionKey) : undefined)
    }
    // Cross-process fire lock: this machine often runs 6+ OpenCode processes,
    // and every one of them watches the same SSE stream — without a lock each
    // process fires its own POST. An "wx" exclusive create is atomic on NTFS:
    // the first process wins, the rest stand down while the lock is fresh
    // (<10s). Stale locks are taken over on age and swept periodically.
    const acquireFireLock = (sid: string): boolean => {
      const safe = sid.replace(/[^a-zA-Z0-9_.-]/g, "_")
      const lockFile = path.join(dataDir, `.autobg-fire-${safe}.lock`)
      try {
        const fd = fs.openSync(lockFile, "wx")
        fs.writeSync(fd, String(Date.now()))
        fs.closeSync(fd)
        dbg(`autobg lock acquired sid=${sid.slice(0, 12)}`)
        return true
      } catch (e) {
        if ((e as { code?: string }).code !== "EEXIST") {
          dbg(`autobg lock unavailable (${(e as { code?: string }).code ?? String(e)}) — firing anyway`)
          return true
        }
        try {
          const age = Date.now() - fs.statSync(lockFile).mtimeMs
          if (age < AUTOBG_LOCK_MS) {
            dbg(`autobg lock held (age=${Math.round(age / 1000)}s) — another process fired first sid=${sid.slice(0, 12)}`)
            return false
          }
          fs.writeFileSync(lockFile, String(Date.now())) // stale lock: take over
          dbg(`autobg lock stale (age=${Math.round(age / 1000)}s) — took over sid=${sid.slice(0, 12)}`)
          return true
        } catch {
          dbg("autobg lock stat failed — firing anyway")
          return true
        }
      }
    }
    // Sweep abandoned locks (older than AUTOBG_LOCK_GC_MS): run once at setup
    // and on the sweeper's 10-minute cadence. Never touches fresh locks.
    let lastLockSweep = 0
    const sweepStaleFireLocks = (force = false) => {
      const now = Date.now()
      if (!force && now - lastLockSweep < AUTOBG_LOCK_SWEEP_MS) return
      try {
        const names = fs.readdirSync(dataDir)
        lastLockSweep = now
        let freed = 0
        for (const name of names) {
          if (!name.startsWith(".autobg-fire-") || !name.endsWith(".lock")) continue
          const p = path.join(dataDir, name)
          try {
            if (now - fs.statSync(p).mtimeMs > AUTOBG_LOCK_GC_MS) {
              fs.unlinkSync(p)
              freed++
            }
          } catch {}
        }
        if (freed) dbg(`autobg locks swept: ${freed}`)
      } catch {}
    }
    sweepStaleFireLocks(true)
    const postBackground = async (sessionKey: string) => {
      // Lock first: a thrown "held" error keeps the success-toast silent —
      // this process did NOT move the session, another one did.
      if (!acquireFireLock(sessionKey)) throw new Error("fire lock held by another process")
      const serverIdx = keyServerIdx(sessionKey)
      const sid = rawSidOf(sessionKey)
      if (serverIdx === 0) {
        const c = ctx as { client?: { session?: { background?: (b: object) => Promise<unknown> } } }
        if (typeof c.client?.session?.background === "function") {
          return c.client.session.background({ sessionID: sid })
        }
      }
      // Raw v2 route — the exact operation behind Ctrl+B:
      // POST /api/session/{id}/background -> 204
      // IMPORT-FREE at fire time (built-ins are hoisted at setup).
      const srv = serverByIdx(serverIdx)
      const url = srv?.url ?? ""
      const password = srv?.password ?? ""
      if (!url || !password) throw new Error("service.json discovery failed")
      const res = await fetch(`${url}/api/session/${encodeURIComponent(sid)}/background`, {
        method: "POST",
        headers: { Authorization: authHeader(password) },
      })
      if (!res.ok) throw new Error(`background HTTP ${res.status}`)
    }
    const autoBg = createAutoBg({ toast: bgToast, background: postBackground, dbg })
    autoBg.configure(cfg.autobg)
    // (test hooks) let integration tests probe the tracker state directly
    ;(ctx as { autoBgStats?: unknown }).autoBgStats = autoBg.stats
    ;(ctx as { autoBgLimits?: unknown }).autoBgLimits = autoBg.limits
    ;(ctx as { badgesConfig?: unknown }).badgesConfig = () => cfg
    const autoBgPoll = setInterval(() => {
      if (cfg.autobg.enabled) autoBg.poll()
    }, 1_000)

    // ---- session bookkeeping helpers (shared by v1 and v2 event paths) ----
    // No leaks: drop all per-session state for deleted sessions.
    const forgetSession = (sid: string) => {
      toolBusy.delete(sid)
      lastActivity.delete(sid)
      statusBusy.delete(sid)
      statusRetry.delete(sid)
      statusKnown.delete(sid)
      retryMark.delete(sid)
      retryUntil.delete(sid)
      providerScope.delete(sid)
      autoBg.clear(sid)
    }
    // session.model.* — v1 frame: data.model{providerID, id}; v2 frame:
    // session.model.selected { model, previous }. One matcher covers both,
    // and the badge moves the instant the event lands.
    const applyModelEvent = (sid: string, data: Record<string, unknown>) => {
      const model = data.model as { providerID?: unknown; id?: unknown; modelID?: unknown } | undefined
      const modelID = model?.id ?? model?.modelID
      if (typeof model?.providerID === "string" && model.providerID && typeof modelID === "string" && modelID) {
        modelRevision++
        sessionModels.set(sid, `${model.providerID}/${modelID}`)
        recomputeRunning()
        reloadModels()
      } else {
        schedule(STATUS_DEBOUNCE_MS)
      }
    }

    const handleEvent = (serverIdx: number, line: string) => {
      let payload: { type?: string; data?: Record<string, unknown>; created?: unknown } | undefined
      try {
        payload = JSON.parse(line)
      } catch {
        return
      }
      const type = payload?.type
      if (typeof type !== "string") return
      const data = (payload.data ?? payload) as Record<string, unknown>
      const created = typeof payload.created === "number" ? payload.created : Number.NaN
      const rawSid = data.sessionID
      if (typeof rawSid === "string") {
        const sid = internalKey(serverIdx, rawSid)
        // Durable history replay (v2): frames stamped before this connection
        // may still fix bookkeeping (model map, deletions) but must NEVER
        // produce liveness, retry, or busy state — a replayed session.step.*
        // would otherwise paint a ghost ● on a session that idled days ago.
        if (Number.isFinite(created) && connectEpoch - created > REPLAY_GATE_MS) {
          if (type.startsWith("session.model")) {
            applyModelEvent(sid, data)
            return
          }
          if (type === "session.deleted") forgetSession(sid)
          if (type === "session.created" || type === "session.moved") schedule(MAP_REFRESH_DEBOUNCE_MS)
          return
        }
        // ---- tool lifecycle (BEFORE GEN_RE: session.tool.* matches both) ----
        if (TOOL_END_RE.test(type)) {
          const tcid = typeof data.toolCallID === "string" ? data.toolCallID : typeof data.id === "string" ? data.id : undefined
          const open = toolBusy.get(sid)
          if (open) {
            if (typeof tcid === "string") open.delete(tcid)
            else if (open.size > 0) open.delete([...open.keys()][open.size - 1])
          }
          autoBg.end(sid, tcid)
          lastActivity.set(sid, Date.now())
          dbg(`toolEv end ${type} sid=${sid} open=${open?.size ?? 0}`)
          recomputeRunning()
          schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (TOOL_START_RE.test(type)) {
          const tcid = typeof data.toolCallID === "string" ? data.toolCallID : typeof data.id === "string" ? data.id : undefined
          let open = toolBusy.get(sid)
          if (!open) {
            open = new Map<string, number>()
            toolBusy.set(sid, open)
          }
          const key = typeof tcid === "string" ? tcid : `anon:${Date.now()}`
          open.set(key, Date.now())
          statusKnown.delete(sid) // an open tool OVERRIDES any stale idle status
          statusRetry.delete(sid) // a session executing tools is not rate-limited
          retryUntil.delete(sid)
          clearProviderForSession(sid)
          // AutoBG only touches sessions visible in the model map (#12 guard).
          if (sessionModels.has(sid)) {
            autoBg.start(sid, key, data.name ?? data.tool)
          } else {
            dbg(`autobg skip unmapped sid=${sid.slice(0, 12)} (child or pre-map session)`)
          }
          lastActivity.set(sid, Date.now())
          dbg(`toolEv start ${type} sid=${sid} open=${open.size}`)
          recomputeRunning()
          schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (type === "session.status" || type === "session.idle") {
          let stType: string | undefined
          let next: number | undefined
          let stMessage: string | undefined
          let stAction: Record<string, unknown> | undefined
          if (type === "session.status") {
            const st = data.status as
              | { type?: string; next?: unknown; message?: string; action?: unknown }
              | string
              | undefined
            stType = typeof st === "string" ? st : st?.type
            if (typeof st === "object" && st) {
              if (typeof st.next === "number") next = st.next
              if (typeof st.message === "string") stMessage = st.message
              if (st.action && typeof st.action === "object" && !Array.isArray(st.action)) {
                stAction = st.action as Record<string, unknown>
              }
            }
          } else {
            stType = "idle"
          }
          const wasRetry = statusRetry.has(sid)
          statusKnown.add(sid)
          if (stType === "busy") {
            statusBusy.add(sid)
            statusRetry.delete(sid)
            retryUntil.delete(sid)
            clearProviderForSession(sid)
          } else if (stType === "retry") {
            // Rate-limited: OpenCode is backing off. NOT running — ↻ territory.
            const now = Date.now()
            statusRetry.add(sid)
            statusBusy.delete(sid)
            const reason = classifyRetry(stMessage)
            const nextEpoch =
              typeof next === "number" && next > now && next <= now + cfg.retryMarkMaxMs ? next : undefined
            if (nextEpoch !== undefined) retryUntil.set(sid, nextEpoch)
            else retryUntil.delete(sid)
            if (reason !== "transport") {
              const until = Math.max(retryMark.get(sid) ?? 0, nextEpoch ?? now + cfg.retryMarkDefaultMs)
              retryMark.set(sid, until)
            }
            // #6: scoped `action` (free_tier_limit / account_rate_limit) marks
            // every model of action.provider, not just this session's model.
            if (stAction) {
              const actionReason = typeof stAction.reason === "string" ? stAction.reason : ""
              const actionProvider =
                typeof stAction.provider === "string" && stAction.provider
                  ? stAction.provider
                  : providerOfKey(sessionModels.get(sid))
              if (actionProvider && SCOPED_LIMIT_RE.test(actionReason)) {
                const markUntil = retryMark.get(sid) ?? now + cfg.retryMarkDefaultMs
                setProviderMark(actionProvider, "retry", nextEpoch ?? markUntil, actionReason, sid, now)
              }
            }
            if (!wasRetry) {
              const label = sessionModels.get(sid) ?? rawSid
              const cd = nextEpoch ? formatCountdown(nextEpoch - now) : ""
              emitTuiEvent(
                "Rate limited",
                `${label} backing off${cd ? ` — retry in ${cd}` : ""}`,
                "warning",
                rawSid,
              )
            }
            dbg(`statusEv ${type} sid=${sid.slice(0, 12)} st=${stType} reason=${reason}`)
          } else {
            // idle: the retry policy gave up → ✕ mark (already set) survives
            statusBusy.delete(sid)
            statusRetry.delete(sid)
            retryUntil.delete(sid)
            autoBg.clear(sid) // turn over — a fresh long run may fire again
            markProviderExhaustedForSession(sid)
          }
          dbg(`statusEv ${type} sid=${sid} st=${stType} next=${next ?? "-"}`)
          recomputeRunning()
          schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (V2_RETRY_RE.test(type)) {
          // v2 back-off: the same ↻ semantics the v1 retry status carried.
          const err = data.error as string | Record<string, unknown> | undefined
          const errText =
            typeof err === "string"
              ? err
              : Object.values(err ?? {}).filter((x) => typeof x === "string").join(" ")
          const reason = classifyRetry(errText.trim() || undefined)
          const now = Date.now()
          const at = typeof data.at === "number" ? data.at : Number.NaN
          const epoch = Number.isFinite(at) && at > now && at <= now + cfg.retryMarkMaxMs ? at : undefined
          const wasRetry = statusRetry.has(sid)
          if (reason !== "transport") {
            const until = Math.max(retryMark.get(sid) ?? 0, epoch ?? now + cfg.retryMarkDefaultMs)
            retryMark.set(sid, until)
          }
          statusKnown.add(sid)
          statusRetry.add(sid)
          statusBusy.delete(sid)
          if (epoch !== undefined) retryUntil.set(sid, epoch)
          else retryUntil.delete(sid)
          // #6 v2 spelling: typed provider limit errors (provider.free-limit,
          // free_tier_limit, …) are scoped to the session's provider.
          const cleanErr = (typeof err === "string" ? err : typeof err?.name === "string" ? err.name : errText) || ""
          if (SCOPED_LIMIT_RE.test(cleanErr) || SCOPED_LIMIT_RE.test(errText)) {
            const prov = providerOfKey(sessionModels.get(sid))
            const markUntil = retryMark.get(sid) ?? now + cfg.retryMarkDefaultMs
            if (prov) setProviderMark(prov, "retry", epoch ?? markUntil, cleanErr.slice(0, 80), sid, now)
          }
          if (!wasRetry) {
            const label = sessionModels.get(sid) ?? rawSid
            const cd = epoch ? formatCountdown(epoch - now) : ""
            emitTuiEvent("Rate limited", `${label} backing off${cd ? ` — retry in ${cd}` : ""}`, "warning", rawSid)
          }
          dbg(`v2 retry sid=${sid.slice(0, 12)} reason=${reason}`)
          recomputeRunning()
          schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (V2_EXEC_RE.test(type)) {
          if (type.endsWith("started")) {
            statusKnown.add(sid)
            statusBusy.add(sid)
            statusRetry.delete(sid)
            retryUntil.delete(sid)
            clearProviderForSession(sid)
          } else {
            // ended / failed / interrupted: not running. The ✕ mark survives
            // exactly like v1 (retryMark epoch). A failure WITHOUT any
            // back-off event in the chain earns no ✕ at all (#10).
            statusKnown.add(sid)
            statusBusy.delete(sid)
            statusRetry.delete(sid)
            retryUntil.delete(sid)
            autoBg.clear(sid) // turn over — a fresh long run may fire again
            if (type.endsWith("succeeded")) {
              // a successful run clears the exhausted mark; it recovered
              retryMark.delete(sid)
              providerScope.delete(sid)
            } else {
              // failed / interrupted after a scoped back-off transitions the
              // provider-wide ↻ into the exhausted ✕
              markProviderExhaustedForSession(sid)
              if (type.endsWith("failed")) {
                const errObj =
                  data.error && typeof data.error === "object"
                    ? (data.error as Record<string, unknown>)
                    : undefined
                const errTxt = errObj
                  ? Object.values(errObj).filter((x) => typeof x === "string").join(" ")
                  : typeof data.error === "string"
                    ? data.error
                    : ""
                if (errTxt && SCOPED_LIMIT_RE.test(errTxt)) {
                  const now = Date.now()
                  const prov = providerOfKey(sessionModels.get(sid))
                  const until = Math.max(retryMark.get(sid) ?? 0, now + cfg.retryMarkDefaultMs)
                  retryMark.set(sid, until)
                  if (prov) setProviderMark(prov, "exhausted", until, errTxt.slice(0, 80), sid, now)
                }
              }
            }
          }
          dbg(`v2 execution ${type.slice(18)} sid=${sid}`)
          recomputeRunning()
          schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (GEN_RE.test(type)) {
          lastActivity.set(sid, Date.now())
          // Fresh activity = alive RIGHT NOW; it overrides any stale "idle"
          // or "retry" mark, otherwise a session that idled or rate-limited
          // once could never go live again. A streaming session on a limited
          // provider also clears that provider-wide mark (#6).
          statusKnown.delete(sid)
          statusRetry.delete(sid)
          retryUntil.delete(sid)
          const clearedProvider = clearProviderForSession(sid)
          const before = [...runningCount].sort().toString()
          recomputeRunning()
          const after = [...runningCount].sort().toString()
          if (before !== after || clearedProvider) schedule(STATUS_DEBOUNCE_MS)
          return
        }
        if (type.startsWith("session.model")) {
          applyModelEvent(sid, data)
          return
        }
        if (
          type === "session.created" ||
          type === "session.updated" ||
          type === "session.deleted" ||
          type === "session.moved"
        ) {
          if (type === "session.deleted") forgetSession(sid)
          // New/deleted/moved sessions or model switch -> refresh session->model map
          schedule(MAP_REFRESH_DEBOUNCE_MS)
        }
      }
    }

    // ---- SSE streams (auto-reconnect forever, one per discovered server) ---
    const startSse = (srv: Server) => {
      const abort = srv.abort
      void (async () => {
        while (!abort.signal.aborted) {
          try {
            const res = await fetch(`${srv.url}/api/event`, {
              headers: { Authorization: authHeader(srv.password) },
              signal: abort.signal,
            })
            if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
            dbg(`sse connected ${srv.idx === 0 ? "" : srv.url}`.trim())
            if (srv.idx === 0) connectEpoch = Date.now()
            const reader = res.body.getReader()
            const dec = new TextDecoder()
            let buf = ""
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buf += dec.decode(value, { stream: true })
              let nl: number
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl).trim()
                buf = buf.slice(nl + 1)
                if (line.startsWith("data:")) handleEvent(srv.idx, line.slice(5).trim())
              }
            }
            if (!abort.signal.aborted) dbg("sse stream ended")
          } catch (e) {
            if (abort.signal.aborted) return
            dbg(`sse error: ${e}`)
          }
          await new Promise((r) => setTimeout(r, RECONNECT_MS))
        }
      })()
    }

    const syncServers = () => {
      const found = discoveredServers()
      let changed = false
      for (const srv of [...servers]) {
        if (!found.some((f) => f.url === srv.url)) {
          srv.abort.abort()
          servers = servers.filter((s) => s !== srv)
          removeServerState(srv.idx)
          changed = true
          dbg(`server removed: ${srv.url}`)
        }
      }
      for (const f of found) {
        const existing = servers.find((s) => s.url === f.url)
        if (existing) {
          existing.password = f.password
          continue
        }
        const idx = nextServerIdx++
        const srv: Server = { idx, url: f.url, password: f.password, abort: new AbortController() }
        servers.push(srv)
        changed = true
        dbg(`server added idx=${idx} url=${f.url}`)
        startSse(srv)
      }
      recomputeRunning()
      if (changed) schedule(STATUS_DEBOUNCE_MS)
    }

    // ---- config hot reload + extra-server sync -----------------------------
    const applyConfig = (next: BadgesConfig, nextPath: string | undefined, nextMtime: number) => {
      const prevExtra = cfg.extraServiceJson.join("\n")
      const nextExtra = next.extraServiceJson.join("\n")
      cfg = next
      cfgPath = nextPath
      cfgMtime = nextMtime
      autoBg.configure(next.autobg)
      debugEnabled = debugFromEnv() || next.debug
      dbg(`config reloaded${cfgPath ? ` (${cfgPath})` : " (defaults)"}`)
      if (prevExtra !== nextExtra) syncServers()
      recomputeRunning()
      reloadModels()
    }
    const checkConfig = () => {
      const next = loadConfigFrom(fs, configCandidates)
      if (next.path !== cfgPath || next.mtimeMs !== cfgMtime) {
        applyConfig(next.cfg, next.path, next.mtimeMs)
      }
    }
    const configWatcher = setInterval(checkConfig, CONFIG_CHECK_MS)

    // Initial discovery + SSE connections
    syncServers()

    return () => {
      for (const srv of servers) srv.abort.abort()
      servers = []
      clearInterval(safety)
      clearInterval(sweeper)
      clearInterval(autoBgPoll)
      clearInterval(configWatcher)
      if (markTimer) clearTimeout(markTimer)
      markTimer = undefined
      markTickAt = 0
      if (timer) clearTimeout(timer)
      if (cfg.tuiBridge) {
        try {
          fs.writeFileSync(
            tuiStatusPath,
            JSON.stringify({
              updatedAt: Date.now(),
              running: {},
              retrying: {},
              retryUntil: {},
              exhausted: [],
              providerLimits: [],
            }),
          )
        } catch {}
      }
    }
  },
})
