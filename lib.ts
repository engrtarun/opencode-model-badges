// ---------------------------------------------------------------------------
// lib — pure helpers for the badge system, extracted from the plugin so they
// can be exercised by `npm test` without loading the OpenCode runtime.
//
// The v0.1.x suffix regex was double-escaped and never stripped
// already-rendered badges, and a single session could be double-counted when
// its busy status and a fresh activity event overlapped — both found
// independently by @xmejl (PR #5). Ported here to the v0.2.x system:
// ● (running), ● [N] (multi), ↻ (rate-limited), ✕ (limit exhausted).
//
// License: MIT
// ---------------------------------------------------------------------------

const MIN_MULTI = 2

// Strips every badge we may have appended, so names can never accumulate:
// "X ● [3] ✅ ✔️ [4] ↻ ✕" is impossible. (Legacy ✅/✔️/⭐ kept so an old
// build's names get cleaned up by a newer one on the first transform.)
export const SUFFIX_RE =
  /(?:\s+(?:✅(?:\s*\d+x)?|⭐|✔️\s*\[\d+\]|●(?:\s*\[\d+\])?|↻(?:\s+\d+[smhd](?:\s+\d+[smh])?)?|✕))+\s*$/u

export function stripBadge(name: string): string {
  return name.replace(SUFFIX_RE, "")
}

// Retry countdown (#9): compact human text for a provider reset/retry epoch.
// Seconds are deliberately left out of the badge — 60s is the minimum shown
// (short retry back-offs keep the plain ↻), and hours keep the minute detail.
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return ""
  const totalMin = Math.floor(ms / 60_000)
  if (totalMin < 60) return `${totalMin}m`
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  if (hours < 24) return mins ? `${hours}h ${mins}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const rem = hours % 24
  return rem ? `${days}d ${rem}h` : `${days}d`
}

// Badge priority: actually running wins, then rate-limited, then exhausted.
// `retryUntil` + `now` add the optional reset countdown (#9) when >= 60s away.
export function pickBadge(
  running: number,
  retrying = 0,
  exhausted = false,
  retryUntil?: number,
  now?: number,
): string {
  if (running >= MIN_MULTI) return ` ● [${running}]`
  if (running === 1) return " ●"
  if (retrying > 0) {
    const left = retryUntil !== undefined && now !== undefined ? retryUntil - now : 0
    const countdown = formatCountdown(left)
    return countdown ? ` ↻ ${countdown}` : " ↻"
  }
  if (exhausted) return " ✕"
  return ""
}

// Health scoring for fallback chains (deep feature #5): a small, persistent
// per-model score derived from success rate (Bayesian-smoothed so a single
// sample cannot dominate) and a mild average-latency penalty.
export type HealthStat = {
  samples: number
  successes: number
  totalLatencyMs: number
  lastAt?: number
}

export function healthScore(stat?: HealthStat | null): number {
  if (!stat || !Number.isFinite(stat.samples) || stat.samples <= 0) return 0.5
  const successes = Math.max(0, Math.min(stat.samples, stat.successes || 0))
  const rate = (successes + 1) / (stat.samples + 2)
  const avgLatency = successes > 0 ? (stat.totalLatencyMs || 0) / successes : 0
  const penalty = avgLatency > 0 ? Math.min(avgLatency, 60_000) / 60_000 * 0.15 : 0
  return rate - penalty
}

// Dynamic ordering for fallback chains (deep feature #5): rank healthy
// candidates by their health score (descending), breaking ties by the original
// ring order from `current` so equal/unknown health keeps the v0.5 cycle
// behaviour exactly. `cooling` entries are skipped.
export function rankFallbacks(
  keys: readonly string[],
  current: string,
  health: Readonly<Record<string, HealthStat>> | ReadonlyMap<string, HealthStat> = {},
  cooling: (key: string) => boolean = () => false,
): string[] {
  const idx = keys.indexOf(current)
  const get = (k: string): HealthStat | undefined =>
    typeof (health as Map<string, HealthStat>).get === "function"
      ? (health as Map<string, HealthStat>).get(k)
      : (health as Record<string, HealthStat>)[k]
  const ring = new Map<string, number>()
  for (let i = 0; i < keys.length; i++) {
    const k = keys[(idx + 1 + i) % keys.length]
    if (!ring.has(k)) ring.set(k, i)
  }
  return keys
    .filter((k) => k !== current && !cooling(k))
    .map((k) => ({ k, score: healthScore(get(k)), dist: ring.get(k) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score
      return a.dist - b.dist
    })
    .map((x) => x.k)
}

// ---------------------------------------------------------------------------
// ✕ accuracy (#10): ✕ means a rate/USAGE limit specifically. OpenCode's retry
// policy also backs off on plain transport failures (502s, timeouts, flaky
// upstreams) — a chain that dies retrying those must NOT exhaust the badge.
// Events carry their own reason text (v1 `status.message`, v2 `error` — a
// string or a typed { name: "provider.free-limit", message }). Classify it:
// limit-ish wording may hold the ✕ mark, transport wording never does, and
// unknown wording stays permissive (today's behaviour — better than silence).
// ---------------------------------------------------------------------------
const RATE_LIMIT_RE =
  /rate[ ._-]?limi|too many requests|usage[ ._-]limit|limit[ ._-](?:exceeded|reached)|quota|429|usage limit error|freeusagelimiterror|gousagelimiterror|chatgptlimiterror|provider\.(?:free|go|chatgpt)-limit/i

const TRANSPORT_RE =
  /\b50[2349]\b|bad gateway|service unavailable|gateway timeout|timed?\s?out|network error|fetch failed|econn(?:aborted|refused|reset)|socket hang ?up|\bdns\b|ENOTFOUND|EAI_AGAIN|internal server error/i

export type RetryKind = "rate-limit" | "transport" | "unknown"

export function classifyRetry(text?: string | null): RetryKind {
  if (!text) return "unknown"
  if (RATE_LIMIT_RE.test(text)) return "rate-limit"
  if (TRANSPORT_RE.test(text)) return "transport"
  return "unknown"
}

export type CountState = {
  sessionModels: Map<string, string>
  statusBusy: ReadonlySet<string>
  statusRetry: ReadonlySet<string>
  statusKnown: ReadonlySet<string>
  // mutated: expired retry marks are pruned in place, mirroring the live plugin
  retryMark: Map<string, number>
  lastActivity: ReadonlyMap<string, number>
  toolBusy: ReadonlyMap<string, ReadonlyMap<string, number>>
  now: number
  activityTtlMs: number
  toolMaxMs: number
  // optional per-session retry/reset epoch used for the ↻ countdown (#9)
  retryUntilBySession?: ReadonlyMap<string, number>
}

// Count session IDs before reducing them to model keys — a session with both
// an authoritative busy status and fresh generation activity must never
// become two counts.
export function countRunningModels({
  sessionModels,
  statusBusy,
  statusRetry,
  statusKnown,
  retryMark,
  lastActivity,
  toolBusy,
  now,
  activityTtlMs,
  toolMaxMs,
  retryUntilBySession,
}: CountState): {
  running: Map<string, number>
  retrying: Map<string, number>
  exhausted: Set<string>
  retryingUntil: Map<string, number>
} {
  const running = new Map<string, number>()
  const retrying = new Map<string, number>()
  const exhausted = new Set<string>()
  const retryingUntil = new Map<string, number>()
  const bump = (m: Map<string, number>, k: string | undefined) => {
    if (!k) return
    m.set(k, (m.get(k) ?? 0) + 1)
  }
  const counted = new Set<string>()
  for (const id of statusBusy) {
    counted.add(id)
    bump(running, sessionModels.get(id))
  }
  // Fallback: fresh generation events OR an open (long-running) tool call.
  // Never count a session twice: a busy session can also receive deltas
  // (GEN_RE clears statusKnown so those deltas overrode idle, but statusBusy
  // remains authoritative — count that session once).
  for (const [id, ts] of lastActivity) {
    if (counted.has(id) || statusKnown.has(id)) continue // authoritative status / already counted — trust only it
    const open = toolBusy.get(id)
    const oldest = open && open.size > 0 ? Math.min(...open.values()) : Infinity
    const toolOpen = open !== undefined && open.size > 0 && now - oldest < toolMaxMs
    if (!toolOpen && now - ts > activityTtlMs) continue
    counted.add(id)
    bump(running, sessionModels.get(id))
  }
  // Sessions whose ONLY signal is an open tool (no activity entry yet)
  for (const [id, open] of toolBusy) {
    if (open.size === 0) continue
    if (counted.has(id) || lastActivity.has(id) || statusKnown.has(id)) continue
    if (now - Math.min(...open.values()) >= toolMaxMs) continue
    counted.add(id)
    bump(running, sessionModels.get(id))
  }
  // Retry sessions: rate-limited, backing off — shown as ↻ on the model
  for (const id of statusRetry) {
    const k = sessionModels.get(id)
    if (!k) continue
    retrying.set(k, (retrying.get(k) ?? 0) + 1)
    const until = retryUntilBySession?.get(id)
    if (typeof until === "number" && until > (retryingUntil.get(k) ?? 0)) retryingUntil.set(k, until)
  }
  // Exhausted marks: the mark survives until `until`; it is suppressed
  // wherever the model is actually running or still retrying.
  for (const [id, until] of retryMark) {
    if (now >= until) {
      retryMark.delete(id)
      continue
    }
    const k = sessionModels.get(id)
    if (!k || running.has(k) || retrying.has(k)) continue
    exhausted.add(k)
  }
  return { running, retrying, exhausted, retryingUntil }
}
