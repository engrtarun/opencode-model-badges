// v0.6.0 config file tests: sanitizing + candidate loading/hot-reload mtime.
// Pure helpers in config.ts — no OpenCode runtime required.
import test from "node:test"
import assert from "node:assert/strict"
import { CONFIG_DEFAULTS, loadConfigFrom, sanitizeConfig } from "../config.ts"

test("config: defaults are safe and complete", () => {
  const cfg = sanitizeConfig(undefined)
  assert.equal(cfg.activityTtlMs, 15_000)
  assert.equal(cfg.toolMaxMs, 600_000)
  assert.equal(cfg.retryMarkDefaultMs, 600_000)
  assert.equal(cfg.retryMarkMaxMs, 86_400_000)
  assert.equal(cfg.showCountdown, true)
  assert.equal(cfg.providerWideLimits, true)
  assert.equal(cfg.tuiBridge, true)
  assert.equal(cfg.autobg.enabled, true)
  assert.equal(cfg.autobg.thresholdMs, 60_000)
  assert.equal(cfg.autobg.warnBeforeMs, 15_000)
  assert.equal(cfg.autobg.capMs, 600_000)
  assert.deepEqual(cfg.extraServiceJson, [])
  assert.notEqual(cfg.autobg, CONFIG_DEFAULTS.autobg, "nested defaults are cloned")
})

test("config: sanitize ignores bad types and clamps invalid knobs", () => {
  const cfg = sanitizeConfig({
    activityTtlMs: -5,
    toolMaxMs: "huge",
    showCountdown: "nope",
    providerWideLimits: false,
    debug: true,
    tuiBridge: false,
    extraServiceJson: [" C:/one/service.json ", "", 42, "C:/two/service.json"],
    autobg: { enabled: false, thresholdMs: 5_000, warnBeforeMs: 9_999, capMs: 0 },
  })
  assert.equal(cfg.activityTtlMs, 15_000)
  assert.equal(cfg.toolMaxMs, 600_000)
  assert.equal(cfg.showCountdown, true)
  assert.equal(cfg.providerWideLimits, false)
  assert.equal(cfg.debug, true)
  assert.equal(cfg.tuiBridge, false)
  assert.deepEqual(cfg.extraServiceJson, ["C:/one/service.json", "C:/two/service.json"])
  assert.equal(cfg.autobg.enabled, false)
  assert.equal(cfg.autobg.thresholdMs, 5_000)
  assert.equal(cfg.autobg.warnBeforeMs, 5_000, "warn-before is clamped to the threshold")
  assert.equal(cfg.autobg.capMs, 600_000, "non-positive cap falls back to the default")
})

test("config: loadConfigFrom picks the first real config and skips service.json payloads", () => {
  const files = new Map([
    ["/a/service.json", { content: JSON.stringify({ url: "http://127.0.0.1:1", password: "x" }), mtimeMs: 10 }],
    ["/b/broken.json", { content: "{ not json", mtimeMs: 20 }],
    ["/c/config.json", { content: JSON.stringify({ showCountdown: false, autobg: { thresholdMs: 1234 } }), mtimeMs: 30 }],
    ["/d/other.json", { content: JSON.stringify({ debug: true }), mtimeMs: 40 }],
  ])
  const fsLike = {
    statSync(p) {
      const f = files.get(p)
      if (!f) {
        const e = new Error("ENOENT")
        e.code = "ENOENT"
        throw e
      }
      return { mtimeMs: f.mtimeMs }
    },
    readFileSync(p) {
      const f = files.get(p)
      if (!f) throw new Error("ENOENT")
      return f.content
    },
  }
  const loaded = loadConfigFrom(fsLike, ["/a/service.json", "/b/broken.json", "/c/config.json", "/d/other.json"])
  assert.equal(loaded.path, "/c/config.json")
  assert.equal(loaded.mtimeMs, 30)
  assert.equal(loaded.cfg.showCountdown, false)
  assert.equal(loaded.cfg.autobg.thresholdMs, 1234)
  assert.equal(loaded.cfg.autobg.warnBeforeMs, 1234, "warn default clamped when only threshold was set")
  assert.equal(loaded.cfg.debug, false)
})

test("config: loadConfigFrom falls back to defaults when nothing valid exists", () => {
  const fsLike = {
    statSync() {
      const e = new Error("ENOENT")
      e.code = "ENOENT"
      throw e
    },
    readFileSync() {
      throw new Error("should not be called")
    },
  }
  const loaded = loadConfigFrom(fsLike, ["/missing.json"])
  assert.equal(loaded.path, undefined)
  assert.equal(loaded.mtimeMs, 0)
  assert.deepEqual(loaded.cfg, sanitizeConfig(undefined))
})
