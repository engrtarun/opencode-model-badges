// ---------------------------------------------------------------------------
// fallback — all-in-one model fallback engine for OpenCode (single file)
// ---------------------------------------------------------------------------
//
// PORTED TO THE V2 PLUGIN API.
//   V1: `export const FallbackPlugin = async ({ client }) => ({ event })`
//   V2: `export default Plugin.define({ id, setup(ctx) })`
//   The V1 shape is rejected by V2 with "Plugin must export a default
//   definition with an id and an effect or setup function."
//
// What it does:
//   A model hits a rate limit / quota / usage wall while the session is
//   running? This plugin aborts the stuck turn, remembers the failure on a
//   per-model cooldown, and transparently re-sends the work on the next
//   healthy model from the configured chain. When the original model
//   recovers, the session automatically goes back to it.
//
// Feature set:
//   - error classification: immediate-fallback classes (usage/quota/limit)
//     vs transient classes (rate limit / 5xx) that first let OpenCode's own
//     retry policy max out (configurable `maxRetries`)
//   - ordered fallback chain per provider/model, cycle or stop mode
//   - per-model cooldown that DOUBLES on consecutive failures (capped)
//   - cooldown persistence across restarts (~/.local/share/opencode/)
//   - fresh-fail replays the last user message; mid-run failures send a
//     configurable continue message instead
//   - optional revert of the incomplete assistant turn to keep history clean
//   - activity-gated auto-recovery
//
// V2 notes (why this file looks different from the V1 original):
//   - `session.status {type:"retry"}` is a V1 shape. V2 moved execution state
//     out of it: `session.retry.scheduled {at, attempt, error}` is the
//     back-off signal, `session.execution.started|succeeded|failed|
//     interrupted` is the turn lifecycle. Both are handled below, next to the
//     V1 frames, so the engine works on either build.
//   - Events come from the server's SSE stream (GET /api/event) instead of
//     `ctx.event.subscribe()`: in-process subscriptions delivered zero events
//     on this build (same finding as the model-badges plugin next door).
//     Credentials come from service.json — no secret is written here.
//   - `session.abort` -> `ctx.session.interrupt`; `session.prompt` body ->
//     `{sessionID, text}`; model selection moved to `ctx.session.switchModel`.
//   - `client.app.log` / `client.tui.showToast` have no V2 server equivalent,
//     so everything goes to fallback.log.
//   - `session.revert` is not in the V2 plugin context. The revert is attempted
//     through the client's `revert.stage` + `revert.commit` when the build
//     exposes it, and otherwise through the server's own HTTP routes
//     (POST /api/session/:id/revert/stage + /revert/commit).
//   - Cancellation (upstream azumag #44): a real user prompt, an interruption,
//     session deletion or plugin unload invalidates the session's in-flight
//     fallback epoch, so work suspended on an await never switches the model
//     or re-prompts after the turn was stopped.
//   - Retryable switch (upstream HyeokjaeLee #12/#13): after switching models
//     the replayed prompt is retried once if the host rejects it while the
//     interrupted turn is still settling — the failed request is not dropped.
//   - v2.6.6 exposes `ctx.session.hook("prompt", ...)`; when present it is the
//     authoritative cancellation signal for real user prompts. Older builds
//     fall back to the SSE interrupt/delete/unload signals.
//
// Config: ~/.config/opencode/fallback.json  (see fallback.example.json)
// If the file is missing the plugin stays passive — it only logs once and
// never touches sessions.
//
// License: MIT
// ---------------------------------------------------------------------------

import { Plugin } from "@opencode/plugin"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { rankFallbacks, type HealthStat } from "./lib.ts"

// ---- tunables ------------------------------------------------------------
const CONFIG_PATHS = [
  process.env.T9_FALLBACK_CONFIG,
  join(homedir(), ".config", "opencode", "fallback.json"),
].filter(Boolean) as string[]

const STATE_DIR = process.env.T9_FALLBACK_STATE_DIR || join(homedir(), ".local", "share", "opencode")
const STATE_FILE = join(STATE_DIR, "model-fallback-state.json")
// NOT inside ~/.config/opencode/plugins: the server watches that directory,
// so every log write would trigger a config reload -> plugin reload -> another
// write. That loop reloaded the whole plugin set every ~1.5s.
const LOG_FILE = process.env.T9_FALLBACK_LOG || join(STATE_DIR, "fallback.log")

// V2 loads a plugin once per location, so this file can end up with two live
// instances in one server process (global config + project config). Both would
// see the same failure and both would re-prompt the session — a double send.
// A per-session claim file (atomic `wx` create) makes the second instance a
// spectator for that fallback.
const CLAIM_DIR = STATE_DIR
const CLAIM_TTL_MS = 12_000
const claimPath = (sid: string) => join(CLAIM_DIR, `model-fallback-claim-${sid}.lock`)

const claimSession = (sid: string) => {
  const p = claimPath(sid)
  const write = () => writeFileSync(p, `${process.pid}:${Date.now()}`, { flag: "wx" })
  try {
    mkdirSync(CLAIM_DIR, { recursive: true })
    write()
    return true
  } catch {
    try {
      if (Date.now() - statSync(p).mtimeMs > CLAIM_TTL_MS) {
        rmSync(p, { force: true })
        write()
        return true
      }
    } catch {}
    return false
  }
}

// Where the running server publishes its loopback URL + password.
const SERVICE_PATHS = [
  process.env.OPENCODE_SERVICE_JSON,
  join(homedir(), ".local", "state", "opencode", "service.json"),
  join(homedir(), ".config", "opencode", "service.json"),
].filter(Boolean) as string[]

// Vocabulary classes, assembled from the failure strings OpenCode surfaces.
// IMMEDIATE = the account/subscription wall — extra retries on the same
// model are pointless, switch now.
const IMMEDIATE_RE =
  /usage limit reached|usage-limit|quota(?:\s+exceed|\s+exhausted)?|limit will reset|reached your .* limit|free usage|FreeUsageLimitError|GoUsageLimitError|subscription_sharing|RESOURCE_EXHAUSTED|insufficient (?:credits?|balance)|payment required|account.*(limit|quota)/i
// TRANSIENT = worth letting OpenCode's own retry policy take a few swings first.
const TRANSIENT_RE =
  /rate.?limit|too many requests|429|overloaded|temporar|timeout|timed out|connection|network|5\d\d|server error|gateway/i
// IMMEDIATE classification from status codes alone (billing-class walls).
const IMMEDIATE_CODES = new Set([402, 403])
const TRANSIENT_CODES = new Set([408, 425, 429, 500, 502, 503, 504])

const PROMPT_DELAY_MS = 400
const ABORT_SETTLE_MS = 250
const PROMPT_RETRY_MS = 600
const RECONNECT_MS = 3_000
// Frames stamped before the current connection are history replay, never a
// live failure (a reconnect would otherwise re-fire every old 429).
const REPLAY_GATE_MS = 2_000

const DEFAULTS = {
  enabled: true,
  // transient failures are retried by OpenCode itself; fall back only after
  // this many retry attempts have already burned through
  maxRetries: 2,
  // base cooldown for a failed model; doubles on each consecutive failure
  cooldownMs: 60_000,
  cooldownCapMs: 60 * 60_000,
  // "cycle" -> wrap around the chain and retry; "stop" -> give up with a log
  fallbackMode: "cycle",
  // when the original model's cooldown expires and a new prompt starts,
  // put the session back on its original model
  resetOnPrompt: true,
  // try to revert the failed (partial) assistant turn before re-sending
  revertOnFallback: true,
  // sent instead of replaying the user message when the failure happened
  // mid-run (the assistant had already produced output)
  continueMessage: "Continue from where you left off.",
  // dynamic ordering (v0.6.0): rank healthy candidates by persisted health
  // score (success rate + latency) instead of plain chain order
  healthOrdering: true,
  // ordered chain, entries "provider/model" or { providerID, modelID }
  fallbackModels: [] as unknown[],
}

const dbg = (msg: string) => {
  try {
    // append without holding the file handle across plugin processes
    // (build the line first so failures can't half-write)
    writeFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`, { flag: "a" })
  } catch {}
}

// A turn's worth of useful cookie-cutter helpers ----------------------------

const modelKey = (m: { providerID: string; modelID: string }) => `${m.providerID}/${m.modelID}`

const parseChain = (raw: unknown) => {
  const out: { providerID: string; modelID: string }[] = []
  if (!Array.isArray(raw)) return out
  for (const e of raw) {
    if (typeof e === "string") {
      const i = e.indexOf("/")
      if (i > 0) out.push({ providerID: e.slice(0, i), modelID: e.slice(i + 1) })
    } else if (
      e &&
      typeof e === "object" &&
      typeof (e as { providerID?: unknown }).providerID === "string" &&
      typeof (e as { modelID?: unknown }).modelID === "string"
    ) {
      out.push(e as { providerID: string; modelID: string })
    }
  }
  return out
}

const classify = (message: unknown, statusCode: unknown) => {
  const code = typeof statusCode === "number" ? statusCode : NaN
  if (IMMEDIATE_CODES.has(code)) return "immediate"
  if (TRANSIENT_CODES.has(code)) return "transient"
  const s = typeof message === "string" ? message : ""
  if (!s) return "unknown"
  if (IMMEDIATE_RE.test(s)) return "immediate"
  if (TRANSIENT_RE.test(s)) return "transient"
  return "unknown" // safety net: treated as retryable
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const num = (v: unknown) => (typeof v === "number" ? v : undefined)

type SessionPromptEvent = {
  sessionID?: string
  prompt?: { text?: string }
}

type HookRegistration = { dispose?: () => Promise<void> | void }

const unwrap = <T,>(v: unknown): T =>
  v && typeof v === "object" && "data" in (v as Record<string, unknown>)
    ? ((v as { data: T }).data)
    : (v as T)

// The slice of the V2 session domain this plugin needs. Declared structurally
// so a build that adds fields never breaks the port.
type SessionApi = {
  get(input: { sessionID: string }): Promise<{ model?: { providerID?: string; id?: string } }>
  context(
    input: { sessionID: string },
  ): Promise<readonly { id?: string; type?: string; text?: string }[]>
  prompt(input: { sessionID: string; text: string }): Promise<unknown>
  switchModel(input: { sessionID: string; model: { providerID: string; id: string } }): Promise<void>
  interrupt(input: { sessionID: string }): Promise<unknown>
  wait?(input: { sessionID: string }): Promise<void>
  revert?: {
    stage?(input: { sessionID: string; messageID: string; files?: boolean }): Promise<unknown>
    commit?(input: { sessionID: string }): Promise<unknown>
  }
  hook?(
    name: "prompt",
    callback: (event: SessionPromptEvent) => Promise<void> | void,
  ): Promise<HookRegistration | void>
}

type FailureInfo = {
  attempt: number
  message: string
  status?: number
  terminal: boolean
}

export default Plugin.define({
  id: "fallback",
  async setup(ctx) {
    const session = ctx.session as unknown as SessionApi

    // One line of evidence in fallback.log: which client methods this build
    // actually exposes. A missing method would otherwise fail silently inside
    // a catch block.
    const probe = ["get", "context", "prompt", "switchModel", "interrupt", "wait", "revert"]
      .map((k) => `${k}=${typeof (session as unknown as Record<string, unknown>)?.[k]}`)
      .join(" ")
    dbg(`session api: ${probe}`)

    // ---- config ------------------------------------------------------------
    const config = { ...DEFAULTS }
    ;(() => {
      for (const p of CONFIG_PATHS) {
        try {
          if (p && existsSync(p)) {
            Object.assign(config, JSON.parse(readFileSync(p, "utf8")))
            break
          }
        } catch (e) {
          dbg(`config read failed for ${p}: ${e}`)
        }
      }
    })()
    if (config.enabled === false) {
      dbg("disabled via config — passive")
      return
    }
    const chain = parseChain(config.fallbackModels)
    if (chain.length === 0) {
      dbg(`no fallbackModels in ${CONFIG_PATHS.find((p) => p && existsSync(p)) ?? "?"} — passive`)
      return
    }
    dbg(`armed: ${chain.map(modelKey).join(" -> ")}`)

    // ---- state ---------------------------------------------------------------
    type Sess = {
      original: string // modelKey the user chose
      current: string // modelKey the turn is actually using
      inFallback: boolean
      transientFails: number
      activity: boolean
      busy: boolean
      startedAt: number
    }
    const sessions = new Map<string, Sess>()
    // modelKey -> { until, fails }
    const cooldowns = new Map<string, { until: number; fails: number }>()
    // modelKey -> rolling health samples (persisted with cooldowns; drives
    // fallback ordering, v0.6.0)
    const health = new Map<string, HealthStat>()
    const stats = { fallbacks: 0, switched: 0 }
    const switching = new Set<string>() // per-session mutex

    // Cancellation (upstream azumag #44): clearing timers is not enough when a
    // handler is suspended on an await. Each session carries an epoch object;
    // a real prompt, a user interruption, deletion or unload drops it, and
    // every in-flight fallback checks its captured epoch after each await.
    const epochs = new Map<string, object>()
    const cleanupTimers = new Set<ReturnType<typeof setTimeout>>()
    const ownInterrupts = new Set<string>()
    // Prompt events fired by our own `session.prompt()` call must not cancel
    // the fallback epoch they belong to (the prompt hook sees them too).
    const ownPrompts = new Map<string, number>()
    let disposed = false
    const epochOf = (sid: string): object => {
      let epoch = epochs.get(sid)
      if (epoch === undefined) {
        epoch = {}
        epochs.set(sid, epoch)
      }
      return epoch
    }
    const isCurrent = (sid: string, epoch: object) => !disposed && epochs.get(sid) === epoch
    const invalidate = (sid: string) => {
      epochs.delete(sid)
    }
    const releaseNow = (sid: string) => {
      switching.delete(sid)
      try {
        rmSync(claimPath(sid), { force: true })
      } catch {}
    }
    const releaseLater = (sid: string) => {
      if (disposed) {
        releaseNow(sid)
        return
      }
      const timer = setTimeout(() => {
        cleanupTimers.delete(timer)
        releaseNow(sid)
      }, 2_500)
      cleanupTimers.add(timer)
    }

    let saveTimer: ReturnType<typeof setTimeout> | undefined
    let lastAttemptAt = 0
    const saveState = () => {
      if (saveTimer) return
      saveTimer = setTimeout(() => {
        saveTimer = undefined
        try {
          mkdirSync(STATE_DIR, { recursive: true })
          writeFileSync(
            STATE_FILE,
            JSON.stringify({
              cooldowns: Object.fromEntries(cooldowns),
              health: Object.fromEntries(health),
              stats,
              savedAt: new Date().toISOString(),
            }),
          )
        } catch (e) {
          dbg(`state save failed: ${e}`)
        }
      }, 1500)
    }
    try {
      if (existsSync(STATE_FILE)) {
        const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as {
          cooldowns?: Record<string, { until: number; fails: number }>
          health?: Record<string, HealthStat>
          stats?: { fallbacks?: number; switched?: number }
        }
        for (const [k, v] of Object.entries(raw.cooldowns ?? {})) {
          if (v && typeof v.until === "number") cooldowns.set(k, { until: v.until, fails: v.fails ?? 0 })
        }
        for (const [k, v] of Object.entries(raw.health ?? {})) {
          if (
            v &&
            typeof v.samples === "number" &&
            typeof v.successes === "number" &&
            typeof v.totalLatencyMs === "number"
          ) {
            health.set(k, { ...v })
          }
        }
        stats.fallbacks = raw.stats?.fallbacks ?? 0
        stats.switched = raw.stats?.switched ?? 0
      }
    } catch (e) {
      dbg(`state load failed: ${e}`)
    }

    const cooled = (key: string, now = Date.now()) => {
      const c = cooldowns.get(key)
      return !c ? 0 : c.until > now ? c.until - now : 0
    }

    const punish = (key: string) => {
      const now = Date.now()
      const prev = cooldowns.get(key)
      const fails = (prev?.fails ?? 0) + 1
      const ms = Math.min(config.cooldownCapMs, config.cooldownMs * 2 ** (fails - 1))
      cooldowns.set(key, { until: now + ms, fails })
      saveState()
      return ms
    }

    const forgive = (key: string) => {
      if (cooldowns.delete(key)) saveState()
    }

    // Health scoring (deep feature #5): success/failure samples + latency for
    // chain models. Bayesian smoothing keeps one bad attempt from burying a
    // model; the signal decays after 200 samples so stale history ages out.
    const recordHealth = (key: string, ok: boolean, latencyMs = 0) => {
      const prev = health.get(key) ?? { samples: 0, successes: 0, totalLatencyMs: 0 }
      const next: HealthStat = {
        samples: prev.samples + 1,
        successes: prev.successes + (ok ? 1 : 0),
        totalLatencyMs: prev.totalLatencyMs + (ok ? Math.max(0, latencyMs) : 0),
        lastAt: Date.now(),
      }
      if (next.samples > 200) {
        next.samples = Math.round(next.samples / 2)
        next.successes = Math.min(next.samples, Math.round(next.successes / 2))
      }
      health.set(key, next)
      saveState()
    }
    const noteSuccess = (sess: Sess | undefined) => {
      if (!sess || !sess.activity) return
      if (sess.inFallback) forgive(sess.current)
      if (chain.some((m) => modelKey(m) === sess.current)) {
        recordHealth(sess.current, true, Date.now() - (sess.startedAt || Date.now()))
      }
    }

    // picks the next healthy entry in the chain relative to `current`
    const pickNext = (current: string) => {
      const now = Date.now()
      const keys = chain.map(modelKey)
      if (config.healthOrdering === false) {
        const idx = keys.indexOf(current)
        const order = keys.map((_, i) => (idx + 1 + i) % keys.length)
        for (const i of order) {
          const k = keys[i]
          if (k === current) continue
          if (!cooled(k, now)) return chain[i]
        }
        return null
      }
      const ranked = rankFallbacks(keys, current, health, (k) => cooled(k, now) > 0)
      const nextKey = ranked[0]
      if (!nextKey) return null
      return chain[keys.indexOf(nextKey)]
    }

    const findSessionModel = async (sid: string): Promise<string | null> => {
      try {
        const info = unwrap<{ model?: { providerID?: string; id?: string } }>(
          await session.get({ sessionID: sid }),
        )
        const model = info?.model
        if (model?.providerID && model?.id) return `${model.providerID}/${model.id}`
      } catch (e) {
        dbg(`session.get failed: ${e}`)
      }
      return null
    }

    // extract the last user text + whether the assistant had already produced work
    const lastUserTurn = async (sid: string) => {
      try {
        const items = unwrap<{ id?: string; type?: string; text?: string }[]>(
          await session.context({ sessionID: sid }),
        )
        if (!items?.length) return null
        let lastUser = -1
        for (let i = 0; i < items.length; i++) if (items[i]?.type === "user") lastUser = i
        if (lastUser < 0) return null
        const userText = str(items[lastUser]?.text)
        const midRun = lastUser < items.length - 1 // assistant work exists after the prompt
        return { userText, midRun }
      } catch (e) {
        dbg(`context failed: ${e}`)
        return null
      }
    }

    // V2's plugin context does not expose `session.revert` (probed at setup:
    // revert=undefined on 2.2.2), but the server routes do exist. Use the
    // client method when a build has it, otherwise call the routes directly
    // with the same service.json credentials the SSE stream uses.
    const revertPartialTurn = async (sid: string) => {
      let messageID: string | undefined
      try {
        const items = unwrap<{ id?: string; type?: string }[]>(
          await session.context({ sessionID: sid }),
        )
        messageID = [...items].reverse().find((m) => m?.type === "assistant")?.id
      } catch (e) {
        dbg(`revert: context failed: ${e}`)
      }
      if (!messageID) return

      const revert = session.revert
      if (revert?.stage && revert.commit) {
        try {
          // files:false — a model failure is not a reason to roll back edits
          await revert.stage({ sessionID: sid, messageID, files: false })
          await revert.commit({ sessionID: sid })
          dbg(`revert: staged+committed via client for ${sid}`)
          return
        } catch (e) {
          dbg(`revert: client path failed: ${e}`)
        }
      }

      const { url, password } = readService()
      if (!url || !password) {
        dbg("revert unavailable — no service.json; keeping the partial turn")
        return
      }
      const auth = "Basic " + Buffer.from("opencode:" + password).toString("base64")
      const base = `${url}/api/session/${encodeURIComponent(sid)}`
      const call = async (path: string, body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
        if (!res.ok) throw new Error(`${path} HTTP ${res.status}`)
      }
      try {
        await call("/revert/stage", { messageID, files: false })
        await call("/revert/commit")
        dbg(`revert: staged+committed via HTTP for ${sid}`)
      } catch (e) {
        dbg(`revert skipped: ${e}`)
      }
    }

    const retryPrompt = (sid: string, text: string, epoch: object) => {
      // Retryable switch (upstream HyeokjaeLee #12/#13): a fallback switch must
      // not drop the failed request if the host rejects the re-send while the
      // interrupted turn is still settling. One bounded retry keeps the request
      // on the new model without looping forever if the session is gone.
      void (async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (!isCurrent(sid, epoch)) return
          ownPrompts.set(sid, (ownPrompts.get(sid) ?? 0) + 1)
          try {
            await session.prompt({ sessionID: sid, text })
            return
          } catch (e) {
            dbg(`re-prompt attempt ${attempt + 1} failed: ${e}`)
          } finally {
            const n = (ownPrompts.get(sid) ?? 1) - 1
            if (n > 0) ownPrompts.set(sid, n)
            else ownPrompts.delete(sid)
          }
          if (attempt === 0 && isCurrent(sid, epoch)) {
            await new Promise((r) => setTimeout(r, PROMPT_RETRY_MS))
          }
        }
      })()
    }

    const attemptFallback = async (sid: string, failedKey: string, reason: string, epoch: object) => {
      // one fallback per session at a time; also don't re-fire for the same
      // retry storm
      if (switching.has(sid) || !isCurrent(sid, epoch)) return
      const now = Date.now()
      if (now - lastAttemptAt < 1_500) return
      // only orchestrate models that are part of the chain — anything else is
      // OpenCode's own retry business
      if (!chain.some((m) => modelKey(m) === failedKey)) return
      // another instance already owns this session's fallback (see CLAIM_TTL_MS)
      if (!claimSession(sid)) {
        dbg(`claim held by another instance — spectator for ${sid}`)
        return
      }
      switching.add(sid)
      lastAttemptAt = now
      recordHealth(failedKey, false)
      const cancelled = (stage: string) => {
        if (isCurrent(sid, epoch)) return false
        dbg(`fallback cancelled (${stage}) for ${sid}`)
        return true
      }
      try {
        const target = pickNext(failedKey)
        if (!target) {
          if (config.fallbackMode === "stop") {
            dbg(`chain exhausted (${reason}) — stopping ${sid}`)
            return
          }
          // cycle mode: everything is cooling — punish harder and let core retry
          punish(failedKey)
          dbg(`models cooling down — ${reason}`)
          return
        }
        const ms = punish(failedKey)
        dbg(
          `fallback ${failedKey} -> ${modelKey(target)} (${reason}); ` +
            `${failedKey} cooling ${Math.round(ms / 1000)}s`,
        )

        // 1. stop the stuck turn (the V2 route takes no body)
        ownInterrupts.add(sid)
        try {
          await session.interrupt({ sessionID: sid })
        } catch (e) {
          dbg(`interrupt: ${e}`)
        }
        if (cancelled("after interrupt")) return
        // let the turn actually settle; wait() is experimental, so it is
        // best-effort with a fixed floor underneath
        try {
          await session.wait?.({ sessionID: sid })
        } catch {}
        await new Promise((r) => setTimeout(r, ABORT_SETTLE_MS))
        if (cancelled("after settle")) return

        // 2. decide what to re-send
        const turn = await lastUserTurn(sid)
        if (cancelled("after context")) return
        if (!turn || !turn.userText) {
          dbg(`${sid}: no user message found to replay`)
          return
        }
        if (config.revertOnFallback) {
          await revertPartialTurn(sid)
          if (cancelled("after revert")) return
        }

        // 3. move the session to the fallback model, then re-send
        await session.switchModel({
          sessionID: sid,
          model: { providerID: target.providerID, id: target.modelID },
        })
        await new Promise((r) => setTimeout(r, PROMPT_DELAY_MS))
        if (cancelled("after switch")) return
        const text = turn.midRun ? config.continueMessage : turn.userText

        const sess = sessions.get(sid)
        if (sess) {
          sess.inFallback = true
          sess.current = modelKey(target)
          sess.busy = true
        }
        stats.fallbacks++
        stats.switched++
        saveState()
        retryPrompt(sid, text, epoch)
        dbg(`↻ ${failedKey} -> ${modelKey(target)}`)
      } catch (e) {
        dbg(`fallback failed: ${e}`)
      } finally {
        ownInterrupts.delete(sid)
        // give the re-sent prompt a beat before allowing the next decision,
        // then hand the claim back so a later failure can fall back again
        releaseLater(sid)
      }
    }

    // A failure arrives from one of several frames; normalise it here.
    const onFailure = async (sid: string, info: FailureInfo) => {
      const epoch = epochOf(sid)
      let sess = sessions.get(sid)
      const current = sess?.current || (await findSessionModel(sid)) || ""
      if (!isCurrent(sid, epoch)) return
      if (!current) return
      if (!sess) {
        sess = {
          original: current,
          current,
          inFallback: false,
          transientFails: 0,
          activity: false,
          busy: false,
          startedAt: Date.now(),
        }
        sessions.set(sid, sess)
      }
      const kind = classify(info.message, info.status)
      dbg(`failure ${sid} ${current} kind=${kind} attempt=${info.attempt} terminal=${info.terminal}`)
      if (!info.terminal && kind !== "immediate" && info.attempt <= config.maxRetries) {
        sess.transientFails++
        return // let OpenCode's own policy keep trying
      }
      await attemptFallback(sid, current, `${kind}: ${info.message.slice(0, 80) || "no message"}`, epoch)
    }

    // Real user prompt = a fresh turn: cancel anything still pending for the
    // previous turn (v2.6.6 exposes this hook; older builds fall back to the
    // SSE interrupt/delete/unload signals). Empty prompts are internal resumes
    // and must keep the current fallback work alive.
    let promptReg: HookRegistration | undefined
    if (typeof session.hook === "function") {
      try {
        promptReg =
          (await session.hook("prompt", (event) => {
            const sid = event?.sessionID
            if (typeof sid !== "string" || !sid) return
            // Ignore the prompt our own fallback re-send is admitting.
            if ((ownPrompts.get(sid) ?? 0) > 0) return
            const text = event.prompt?.text
            if (typeof text === "string" && text.trim().length === 0) return
            invalidate(sid)
            dbg(`prompt cancelled pending work for ${sid}`)
          })) || undefined
      } catch (e) {
        dbg(`prompt hook unavailable: ${e}`)
      }
    } else {
      dbg("prompt hook unavailable (older build) — cancellation uses interrupt/delete/unload")
    }

    // ---- SSE event stream (auto-reconnects forever) -------------------------
    const sse = new AbortController()
    let connectEpoch = Date.now()

    const readService = () => {
      let url = ""
      let password = ""
      for (const p of SERVICE_PATHS) {
        try {
          const j = JSON.parse(readFileSync(p, "utf8")) as { url?: string; password?: string }
          if (!url && j.url) url = j.url
          if (!password && j.password) password = j.password
        } catch {}
      }
      return { url, password }
    }

    const handleEvent = (line: string) => {
      let payload: { type?: string; data?: Record<string, unknown>; created?: unknown } | undefined
      try {
        payload = JSON.parse(line)
      } catch {
        return
      }
      const type = payload?.type
      if (typeof type !== "string") return
      const data = (payload?.data ?? payload) as Record<string, unknown>
      const sid = typeof data.sessionID === "string" ? data.sessionID : undefined
      if (!sid) return

      // durable history replay: bookkeeping only, never a live decision
      const created = typeof payload?.created === "number" ? payload.created : Number.NaN
      // tolerate seconds-or-milliseconds stamps without dropping live frames
      const createdMs = Number.isFinite(created) ? (created > 1e12 ? created : created * 1000) : Number.NaN
      if (Number.isFinite(createdMs) && connectEpoch - createdMs > REPLAY_GATE_MS) {
        if (type === "session.deleted") {
          invalidate(sid)
          sessions.delete(sid)
        }
        return
      }

      try {
        // ---- turn lifecycle -------------------------------------------------
        if (type === "session.execution.started" || type === "session.status") {
          const st = data.status as { type?: string } | string | undefined
          const stType = typeof st === "string" ? st : st?.type
          if (type === "session.execution.started" || stType === "busy") {
            const prev = sessions.get(sid)
            if (!prev || !prev.busy) {
              // a NEW user turn is starting: honour resetOnPrompt and
              // re-anchor the session to its original model when it's healthy
              void (async () => {
                const key = prev?.current || (await findSessionModel(sid)) || ""
                if (!key || disposed) return
                if (prev?.inFallback && config.resetOnPrompt && !cooldowns.has(prev.original)) {
                  try {
                    const [p, m] = prev.original.split("/")
                    await session.switchModel({ sessionID: sid, model: { providerID: p, id: m } })
                    dbg(`reset ${sid} back to ${prev.original}`)
                  } catch (e) {
                    dbg(`reset skipped: ${e}`)
                  }
                }
                sessions.set(sid, {
                  original: prev?.original ?? key,
                  current: prev?.inFallback && config.resetOnPrompt ? prev.original : key,
                  inFallback: false,
                  transientFails: 0,
                  activity: false,
                  busy: true,
                  startedAt: Date.now(),
                })
              })()
            }
            return
          }
          if (stType === "retry") {
            // V1 shape: status carries attempt + message inline
            const attempt = typeof data.attempt === "number" ? data.attempt : 1
            void onFailure(sid, {
              attempt,
              message: str(data.message),
              status: num(data.statusCode),
              terminal: false,
            })
            return
          }
          if (stType === "idle") {
            const sess = sessions.get(sid)
            noteSuccess(sess)
            sessions.delete(sid)
            return
          }
        }

        // ---- V2 retry back-off ----------------------------------------------
        if (type === "session.retry.scheduled") {
          const err = (data.error ?? {}) as Record<string, unknown>
          void onFailure(sid, {
            attempt: typeof data.attempt === "number" ? data.attempt : 1,
            message: str(err.message),
            status: num(err.status) ?? num(err.statusCode),
            terminal: false,
          })
          return
        }

        // ---- turn ended ------------------------------------------------------
        // Our own `session.interrupt` inside a fallback also emits this event;
        // consume that one so it never cancels the fallback it belongs to.
        if (type === "session.execution.interrupted") {
          if (ownInterrupts.delete(sid)) {
            dbg(`turn interrupted by fallback for ${sid}`)
            return
          }
          invalidate(sid)
          const sess = sessions.get(sid)
          if (sess) sess.busy = false
          dbg(`turn interrupted — cancelled pending work for ${sid}`)
          return
        }
        if (type === "session.execution.succeeded" || type === "session.idle") {
          const sess = sessions.get(sid)
          noteSuccess(sess)
          sessions.delete(sid)
          return
        }
        if (type === "session.execution.failed") {
          const err = (data.error ?? {}) as Record<string, unknown>
          void onFailure(sid, {
            attempt: Number.MAX_SAFE_INTEGER, // terminal: core already gave up
            message: str(err.message),
            status: num(err.status) ?? num(err.statusCode),
            terminal: true,
          })
          return
        }

        // ---- V1 terminal failure --------------------------------------------
        if (type === "session.error") {
          const err = (data.error ?? {}) as Record<string, unknown>
          const kind = classify(str(err.message), num(err.statusCode) ?? num(err.status))
          if (kind === "immediate") {
            void onFailure(sid, {
              attempt: Number.MAX_SAFE_INTEGER,
              message: str(err.message),
              status: num(err.statusCode) ?? num(err.status),
              terminal: true,
            })
          }
          return
        }

        // ---- activity --------------------------------------------------------
        if (type === "message.part.updated" || type === "message.updated") {
          const sess = sessions.get(sid)
          if (sess) sess.activity = true
          return
        }
        if (type === "session.deleted") {
          invalidate(sid)
          sessions.delete(sid)
        }
      } catch (e) {
        dbg(`event ${type}: ${e}`)
      }
    }

    void (async () => {
      while (!sse.signal.aborted) {
        try {
          const { url, password } = readService()
          if (!url || !password) throw new Error("service.json discovery failed")
          const auth = "Basic " + Buffer.from("opencode:" + password).toString("base64")
          const res = await fetch(`${url}/api/event`, {
            headers: { Authorization: auth },
            signal: sse.signal,
          })
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
          dbg("sse connected")
          connectEpoch = Date.now()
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
              if (line.startsWith("data:")) handleEvent(line.slice(5).trim())
            }
          }
          if (!sse.signal.aborted) dbg("sse stream ended")
        } catch (e) {
          if (sse.signal.aborted) return
          dbg(`sse error: ${e}`)
        }
        await new Promise((r) => setTimeout(r, RECONNECT_MS))
      }
    })()

    dbg("setup complete — listening on /api/event")

    return async () => {
      // Unload cancels everything before the first await: in-flight fallback
      // handlers fail their epoch check after their current await resumes, and
      // their claims are released now instead of lingering until a timer fires.
      disposed = true
      epochs.clear()
      ownInterrupts.clear()
      ownPrompts.clear()
      sse.abort()
      for (const timer of cleanupTimers) clearTimeout(timer)
      cleanupTimers.clear()
      for (const sid of [...switching]) releaseNow(sid)
      switching.clear()
      if (saveTimer) clearTimeout(saveTimer)
      try {
        await promptReg?.dispose?.()
      } catch {}
      dbg("disposed")
    }
  },
})
