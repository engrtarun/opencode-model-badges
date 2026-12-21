// ---------------------------------------------------------------------------
// tui-runtime — shared, testable bridge between the server plugin (index.ts)
// and the TUI companion part (tui.tsx).
//
// The server part appends tiny JSONL toast records to the OS temp dir and
// rewrites a small status snapshot there (never inside the watched plugins
// folder, and never credentials). The TUI part tails those files on a slow
// poll and turns them into real `ui.toast.show` calls + a footer HUD line.
//
// License: MIT
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export type TuiVariant = "info" | "success" | "warning" | "error"

export type TuiEventRecord = {
  id?: string
  ts?: number
  title?: string
  message: string
  variant?: TuiVariant
  sessionID?: string
}

export type ProviderLimitSnapshot = {
  provider: string
  kind?: "retry" | "exhausted"
  until: number
  reason?: string
}

export type TuiStatus = {
  updatedAt?: number
  running?: Record<string, number>
  retrying?: Record<string, number>
  retryUntil?: Record<string, number>
  exhausted?: string[]
  providerLimits?: ProviderLimitSnapshot[]
}

export function resolveTuiPaths(env: Record<string, string | undefined> = process.env): {
  eventsFile: string
  statusFile: string
} {
  return {
    eventsFile: env.MODEL_BADGES_TUI_EVENTS || join(tmpdir(), "opencode-model-badges-events.jsonl"),
    statusFile: env.MODEL_BADGES_TUI_STATUS || join(tmpdir(), "opencode-model-badges-status.json"),
  }
}

const sumValues = (m: Record<string, number> | undefined) => {
  let n = 0
  if (!m || typeof m !== "object") return 0
  for (const v of Object.values(m)) if (typeof v === "number" && Number.isFinite(v) && v > 0) n += v
  return n
}

// Compact one-line HUD: "● 2 running · ↻ 1 retry · ✕ 1 exhausted · ⚠ 1 provider"
// Active countdowns keep the retrying/exhausted counts honest even if the last
// snapshot is a few seconds old.
export function formatHudText(status: TuiStatus | undefined | null, now = Date.now()): string {
  if (!status || typeof status !== "object") return ""
  let running = 0
  const r = status.running
  if (r && typeof r === "object") for (const v of Object.values(r)) if (typeof v === "number" && v > 0) running += v
  let retrying = 0
  if (status.retrying && typeof status.retrying === "object") {
    for (const [k, v] of Object.entries(status.retrying)) {
      if (typeof v !== "number" || v <= 0) continue
      const until = status.retryUntil?.[k]
      if (typeof until === "number" && until <= now) continue
      retrying += v
    }
  }
  const exhausted = Array.isArray(status.exhausted) ? status.exhausted.length : 0
  const providers = Array.isArray(status.providerLimits)
    ? status.providerLimits.filter((p) => p && typeof p.until === "number" && p.until > now).length
    : 0
  const parts: string[] = []
  if (running > 0) parts.push(`● ${running} running`)
  if (retrying > 0) parts.push(`↻ ${retrying} retry`)
  if (exhausted > 0) parts.push(`✕ ${exhausted} exhausted`)
  if (providers > 0) parts.push(`⚠ ${providers} provider limit`)
  return parts.join(" · ")
}

export type TuiRuntimeDeps = {
  eventsFile: string
  statusFile: string
  showToast: (record: TuiEventRecord) => unknown
  onStatus?: (status: TuiStatus | undefined, hudText: string) => void
  pollMs?: number
  now?: () => number
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>
  clearIntervalFn?: (timer: ReturnType<typeof setInterval>) => void
  enabled?: () => boolean
}

// Tails the JSONL event file from the point the runtime starts (old records
// from a previous OpenCode run are skipped) and watches the status snapshot.
export function createBadgeTuiRuntime(deps: TuiRuntimeDeps) {
  const pollMs = deps.pollMs ?? 500
  const now = deps.now ?? (() => Date.now())
  const setInt = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms))
  const clearInt = deps.clearIntervalFn ?? ((t) => clearInterval(t))
  const enabled = deps.enabled ?? (() => true)

  let timer: ReturnType<typeof setInterval> | undefined
  let eventsInitialized = false
  let eventOffset = 0
  let consumedHash = 2166136261
  let partial = ""
  const seen = new Set<string>()
  let statusRaw = ""
  let lastStatus: TuiStatus | undefined
  let hudText = ""

  // FNV-1a over the consumed prefix: detects in-place truncation/rotation even
  // when the replacement file happens to be the same size or larger.
  const prefixHash = (buf: Buffer, end: number) => {
    let h = 2166136261
    for (let i = 0; i < end; i++) {
      h ^= buf[i]
      h = Math.imul(h, 16777619)
    }
    return h >>> 0
  }

  const pollEvents = () => {
    let buf: Buffer
    try {
      buf = readFileSync(deps.eventsFile) as Buffer
    } catch {
      // File does not exist yet (or is temporarily unreadable): any future
      // content is new because we have never consumed bytes from it.
      eventsInitialized = true
      eventOffset = 0
      consumedHash = 2166136261
      partial = ""
      return
    }
    if (!eventsInitialized) {
      eventsInitialized = true
      eventOffset = buf.length
      consumedHash = prefixHash(buf, eventOffset)
      return
    }
    if (buf.length < eventOffset || prefixHash(buf, eventOffset) !== consumedHash) {
      eventOffset = 0
      consumedHash = 2166136261
      partial = ""
    }
    if (buf.length === eventOffset) return
    const chunk = buf.subarray(eventOffset).toString("utf8")
    eventOffset = buf.length
    consumedHash = prefixHash(buf, eventOffset)
    partial += chunk
    let nl: number
    while ((nl = partial.indexOf("\n")) >= 0) {
      const line = partial.slice(0, nl).trim()
      partial = partial.slice(nl + 1)
      if (!line) continue
      let rec: TuiEventRecord
      try {
        const parsed = JSON.parse(line) as TuiEventRecord
        if (!parsed || typeof parsed.message !== "string" || !parsed.message) continue
        rec = parsed
      } catch {
        continue
      }
      if (typeof rec.id === "string") {
        if (seen.has(rec.id)) continue
        seen.add(rec.id)
        if (seen.size > 200) {
          const first = seen.values().next().value
          if (typeof first === "string") seen.delete(first)
        }
      }
      try {
        const res = deps.showToast(rec)
        if (res && typeof (res as Promise<unknown>).catch === "function") {
          ;(res as Promise<unknown>).catch(() => {})
        }
      } catch {}
    }
  }

  const pollStatus = () => {
    let raw: string
    try {
      raw = readFileSync(deps.statusFile, "utf8")
    } catch {
      if (statusRaw !== "") {
        statusRaw = ""
        lastStatus = undefined
        hudText = ""
        deps.onStatus?.(undefined, "")
      }
      return
    }
    if (raw === statusRaw) return
    statusRaw = raw
    try {
      const parsed = JSON.parse(raw) as TuiStatus
      const next = formatHudText(parsed, now())
      lastStatus = parsed
      if (next !== hudText) {
        hudText = next
        deps.onStatus?.(parsed, next)
      }
    } catch {}
  }

  const poll = () => {
    if (!enabled()) return
    pollEvents()
    pollStatus()
  }

  const start = () => {
    poll()
    if (!timer) timer = setInt(poll, pollMs)
  }
  const stop = () => {
    if (timer) clearInt(timer)
    timer = undefined
  }

  return {
    poll,
    start,
    stop,
    hud: () => hudText,
    status: () => lastStatus,
    eventOffset: () => eventOffset,
  }
}
