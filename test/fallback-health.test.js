// v0.6.0 dynamic fallback ordering: persisted per-model health (success rate
// + latency) ranks healthy chain members instead of static ring order.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { healthScore, rankFallbacks } from "../lib.ts"

const TMP = mkdtempSync(join(tmpdir(), "model-badges-fallback-health-"))
const STATE_DIR = join(TMP, "state")
mkdirSync(STATE_DIR, { recursive: true })
const CONFIG = join(TMP, "fallback.json")
const STATE_FILE = join(STATE_DIR, "model-fallback-state.json")
const SERVICE = join(TMP, "service.json")
writeFileSync(SERVICE, JSON.stringify({ url: "http://opencode.test", password: "fixture-pass" }))
process.env.T9_FALLBACK_CONFIG = CONFIG
process.env.T9_FALLBACK_STATE_DIR = STATE_DIR
process.env.OPENCODE_SERVICE_JSON = SERVICE
process.env.T9_FALLBACK_LOG = join(STATE_DIR, "fallback.log")

register("./fixtures/plugin-loader.js", import.meta.url)
const { default: plugin } = await import("../fallback.ts")

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (cond, timeout = 4000) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) return false
    await wait(20)
  }
  return true
}

function writeConfig(extra = {}) {
  writeFileSync(
    CONFIG,
    JSON.stringify({
      enabled: true,
      maxRetries: 2,
      cooldownMs: 60_000,
      cooldownCapMs: 3_600_000,
      fallbackMode: "cycle",
      resetOnPrompt: true,
      revertOnFallback: true,
      continueMessage: "Continue from where you left off.",
      fallbackModels: ["p/a", "p/b", "p/c"],
      ...extra,
    }),
  )
}

function writeSeedState() {
  writeFileSync(
    STATE_FILE,
    JSON.stringify({
      cooldowns: {},
      health: {
        "p/b": { samples: 10, successes: 1, totalLatencyMs: 0 },
        "p/c": { samples: 10, successes: 10, totalLatencyMs: 1000 },
      },
      stats: { fallbacks: 0, switched: 0 },
    }),
  )
}

async function setup(t) {
  const fetchCalls = []
  const calls = { interrupt: [], switchModel: [], prompt: [] }
  let connected
  const connection = new Promise((resolve) => { connected = resolve })
  let stream
  const body = new ReadableStream({ start(controller) { stream = controller } })
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url)
    if (u.endsWith("/api/event")) {
      init.signal?.addEventListener("abort", () => stream.error(new Error("fixture aborted")), { once: true })
      connected()
      return { ok: true, status: 200, body }
    }
    fetchCalls.push({ url: u, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined })
    return { ok: true, status: 200 }
  })
  const session = {
    get: async () => ({ model: { providerID: "p", id: "a" } }),
    context: async () => [
      { id: "m-user", type: "user", text: "fix the bug" },
      { id: "m-assistant", type: "assistant", text: "partial work" },
    ],
    interrupt: async (input) => { calls.interrupt.push(input) },
    wait: async () => {},
    switchModel: async (input) => { calls.switchModel.push(input) },
    prompt: async (input) => { calls.prompt.push(input) },
    hook: async () => ({ dispose: async () => {} }),
  }
  const dispose = await plugin.setup({ session, event: { subscribe: async function* () {} } })
  t.after(async () => {
    await dispose?.()
    await wait(20)
  })
  await connection
  const emit = async (type, data) => {
    const frame = { type, data, created: Date.now() }
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
    await wait(20)
  }
  const fail = (sid) =>
    emit("session.execution.failed", {
      sessionID: sid,
      error: { message: "Free usage limit reached", status: 429 },
    })
  return { fetchCalls, calls, emit, fail }
}

after(() => {
  delete process.env.T9_FALLBACK_CONFIG
  delete process.env.T9_FALLBACK_STATE_DIR
  delete process.env.OPENCODE_SERVICE_JSON
  delete process.env.T9_FALLBACK_LOG
  rmSync(TMP, { recursive: true, force: true })
})

test("healthScore: Bayesian success rate minus a bounded latency penalty", () => {
  assert.equal(healthScore(undefined), 0.5)
  assert.ok(healthScore({ samples: 10, successes: 10, totalLatencyMs: 0 }) > 0.9)
  assert.ok(healthScore({ samples: 10, successes: 0, totalLatencyMs: 0 }) < 0.2)
  const fast = healthScore({ samples: 10, successes: 10, totalLatencyMs: 10 * 1000 })
  const slow = healthScore({ samples: 10, successes: 10, totalLatencyMs: 10 * 60_000 })
  assert.ok(fast > slow, "slower successful model scores lower")
  const absurd = healthScore({ samples: 10, successes: 10, totalLatencyMs: 10 * 60 * 60 * 1000 })
  assert.ok(absurd >= 11 / 12 - 0.15 - 1e-9, "latency penalty is capped")
})

test("rankFallbacks: ranks healthy models by score, ties keep ring order, cooling is skipped", () => {
  const keys = ["p/a", "p/b", "p/c", "p/d"]
  // no stats -> exact ring order after current
  assert.deepEqual(rankFallbacks(keys, "p/a", {}), ["p/b", "p/c", "p/d"])
  const health = {
    "p/b": { samples: 10, successes: 1, totalLatencyMs: 0 },
    "p/c": { samples: 10, successes: 10, totalLatencyMs: 0 },
    "p/d": { samples: 10, successes: 1, totalLatencyMs: 0 },
  }
  assert.deepEqual(rankFallbacks(keys, "p/a", health), ["p/c", "p/b", "p/d"])
  assert.deepEqual(
    rankFallbacks(keys, "p/a", health, (k) => k === "p/c"),
    ["p/b", "p/d"],
    "cooled models are never candidates",
  )
})

test("fallback picks the healthier chain model over the static next entry", async (t) => {
  writeConfig({ healthOrdering: true })
  writeSeedState()
  const h = await setup(t)
  await h.fail("s-health-1")
  assert.ok(await waitFor(() => h.calls.prompt.length > 0), "fallback re-prompted")
  assert.deepEqual(h.calls.switchModel, [
    { sessionID: "s-health-1", model: { providerID: "p", id: "c" } },
  ])

  // A successful fallback turn on p/c records a health sample and persists it.
  await h.emit("message.part.updated", { sessionID: "s-health-1", part: { type: "text", text: "done" } })
  await h.emit("session.execution.succeeded", { sessionID: "s-health-1" })
  await wait(1650)
  const saved = JSON.parse(readFileSync(STATE_FILE, "utf8"))
  assert.equal(saved.health["p/c"].samples, 11)
  assert.equal(saved.health["p/c"].successes, 11)
  assert.equal(saved.health["p/a"].samples, 1)
  assert.equal(saved.health["p/a"].successes, 0)
})

test("healthOrdering: false keeps the legacy chain ring order", async (t) => {
  writeConfig({ healthOrdering: false })
  writeSeedState()
  const h = await setup(t)
  await h.fail("s-health-2")
  assert.ok(await waitFor(() => h.calls.prompt.length > 0), "fallback re-prompted")
  assert.deepEqual(h.calls.switchModel, [
    { sessionID: "s-health-2", model: { providerID: "p", id: "b" } },
  ])
})
