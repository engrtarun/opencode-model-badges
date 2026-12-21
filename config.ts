// ---------------------------------------------------------------------------
// config — file-backed tuning for model-badges (v0.6.0)
//
// Every knob lives in ~/.config/opencode/model-badges.json (MODEL_BADGES_CONFIG
// overrides the path; its mtime is watched for hot reload — no source edit and
// no OpenCode restart). Pure helpers only, so `npm test` can exercise the
// sanitizer and loader without the OpenCode runtime.
//
// License: MIT
// ---------------------------------------------------------------------------

export const CONFIG_DEFAULTS = {
  activityTtlMs: 15_000,
  toolMaxMs: 10 * 60_000,
  retryMarkDefaultMs: 10 * 60_000,
  retryMarkMaxMs: 24 * 60 * 60_000,
  showCountdown: true,
  providerWideLimits: true,
  debug: false,
  tuiBridge: true,
  autobg: {
    enabled: true,
    thresholdMs: 60_000,
    warnBeforeMs: 15_000,
    capMs: 10 * 60_000,
  },
  extraServiceJson: [] as string[],
}

export type BadgesConfig = typeof CONFIG_DEFAULTS

const positive = (v: unknown, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback)

export const sanitizeConfig = (raw: unknown): BadgesConfig => {
  const out: BadgesConfig = {
    ...CONFIG_DEFAULTS,
    autobg: { ...CONFIG_DEFAULTS.autobg },
    extraServiceJson: [],
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  const r = raw as Record<string, unknown>
  out.activityTtlMs = positive(r.activityTtlMs, out.activityTtlMs)
  out.toolMaxMs = positive(r.toolMaxMs, out.toolMaxMs)
  out.retryMarkDefaultMs = positive(r.retryMarkDefaultMs, out.retryMarkDefaultMs)
  out.retryMarkMaxMs = positive(r.retryMarkMaxMs, out.retryMarkMaxMs)
  out.showCountdown = bool(r.showCountdown, out.showCountdown)
  out.providerWideLimits = bool(r.providerWideLimits, out.providerWideLimits)
  out.debug = bool(r.debug, out.debug)
  out.tuiBridge = bool(r.tuiBridge, out.tuiBridge)
  const ab = r.autobg
  if (ab && typeof ab === "object" && !Array.isArray(ab)) {
    const a = ab as Record<string, unknown>
    out.autobg.enabled = bool(a.enabled, out.autobg.enabled)
    out.autobg.thresholdMs = positive(a.thresholdMs, out.autobg.thresholdMs)
    out.autobg.warnBeforeMs = positive(a.warnBeforeMs, out.autobg.warnBeforeMs)
    out.autobg.capMs = positive(a.capMs, out.autobg.capMs)
    if (out.autobg.warnBeforeMs > out.autobg.thresholdMs) out.autobg.warnBeforeMs = out.autobg.thresholdMs
  }
  const extra = r.extraServiceJson
  if (Array.isArray(extra)) {
    out.extraServiceJson = extra
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim())
      .filter((x) => x.length > 0)
  }
  return out
}

// Minimal fs slice: lets tests feed a fake filesystem without temp dirs.
export type ConfigFs = {
  statSync(path: string): { mtimeMs?: number }
  readFileSync(path: string, encoding: "utf8"): string
}

export type LoadedConfig = {
  cfg: BadgesConfig
  path?: string
  mtimeMs: number
}

// Reads the first candidate containing a valid config object. Files that are
// actually service.json payloads (they carry a `url`) are skipped so sharing a
// directory with OpenCode's runtime state can never poison the config.
export function loadConfigFrom(
  fsLike: ConfigFs,
  candidates: readonly string[],
  defaults: BadgesConfig = sanitizeConfig(undefined),
): LoadedConfig {
  for (const p of candidates) {
    if (!p) continue
    try {
      const st = fsLike.statSync(p)
      const parsed = JSON.parse(fsLike.readFileSync(p, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("url" in parsed)) {
        return { cfg: sanitizeConfig(parsed), path: p, mtimeMs: st?.mtimeMs ?? 0 }
      }
    } catch {}
  }
  return { cfg: defaults, mtimeMs: 0 }
}
