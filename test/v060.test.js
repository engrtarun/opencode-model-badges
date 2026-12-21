// v0.6.0 integration tests through the real plugin entry point:
//   #9  ↻ retry countdown + timer-driven reload only while marks are live
//   #6  provider/tier-wide limit marks with running > retry > exhausted priority
//   #6  hot-reloaded model-badges.json config
//   #1  TUI bridge (status snapshot + JSONL toast events)
//   AutoBG thresholds from config
import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAutoBg } from "../autobg.ts"
import { formatCountdown, pickBadge, stripBadge } from "../lib.ts"

register("./fixtures/plugin-loader.js", import.meta.url)
const { default: plugin } = await import("../index.ts")

const EVENTS_PATH = join(tmpdir(), "opencode-model-badges-events.jsonl")
const STATUS_PATH = join(tmpdir(), "opencode-model-badges-status.json")

const flush = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < 25; i++) await Promise.resolve()
}

let cfgSeq = 0

async function setup(t, opts = {}) {
  const {
    list = [{ id: "s1", model: { providerID: "provider", id: "a" } }],
    models = [
      { providerID: "provider", id: "a", name: "A" },
      { providerID: "provider", id: "b", name: "B" },
      { providerID: "provider", id: "c", name: "C" },
      { providerID: "other", id: "b", name: "Other B" },
    ],
    config = null,
    configMtime = 100,
    mockDate = false,
    mockDateBase = 1_700_000_000_000,
  } = opts

  if (mockDate) t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: mockDateBase })
  else t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })

  delete process.env.MODEL_BADGES_DEBUG
  delete process.env.MODEL_BADGES_CONFIG
  globalThis.__abgLog = []
  globalThis.__abgWrites = []
  globalThis.__abgFiles = {}
  globalThis.__abgMtimes = {}

  const cfgPath = join(tmpdir(), `model-badges-v060-config-${process.pid}-${++cfgSeq}.json`)
  const setConfig = (next, mtime) => {
    globalThis.__abgFiles[cfgPath] = JSON.stringify(next)
    globalThis.__abgMtimes[cfgPath] = mtime
  }
  if (config !== null) {
    setConfig(config, configMtime)
    process.env.MODEL_BADGES_CONFIG = cfgPath
  }

  let connected
  const connection = new Promise((resolve) => { connected = resolve })
  let stream
  const body = new ReadableStream({ start(controller) { stream = controller } })
  const fetchCalls = []
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const u = String(url)
    fetchCalls.push({ url: u, method: init.method ?? "GET" })
    if (u === "http://opencode.test/api/event") {
      init.signal?.addEventListener("abort", () => stream.error(new Error("fixture aborted")), { once: true })
      connected()
      return { ok: true, status: 200, body }
    }
    if (u.startsWith("http://opencode.test/api/session/") && u.endsWith("/background")) {
      return { ok: true, status: 204 }
    }
    return { ok: false, status: 404 }
  })

  const modelMap = new Map(models.map((m) => [`${m.providerID}/${m.id}`, { ...m }]))
  let transform
  let reloadCount = 0
  const ctx = {
    session: { list: async () => ({ data: list }) },
    model: {
      transform: async (fn) => { transform = fn },
      reload: async () => {
        reloadCount++
        transform?.({
          list: () => [...modelMap.values()],
          update: (providerID, id, edit) => {
            const m = modelMap.get(`${providerID}/${id}`)
            if (m) edit(m)
          },
        })
      },
    },
  }

  let dispose
  try {
    dispose = await plugin.setup(ctx)
  } catch (e) {
    // let t.after clean globals even if setup failed
    throw e
  }
  t.after(async () => {
    try {
      await dispose?.()
    } catch {}
    await flush()
    delete process.env.MODEL_BADGES_CONFIG
    delete globalThis.__abgFiles
    delete globalThis.__abgMtimes
    delete globalThis.__abgLog
    delete globalThis.__abgWrites
  })
  await connection
  await flush()

  const tick = async (ms) => {
    t.mock.timers.tick(ms)
    await flush()
  }
  const emit = async (type, data, extra = {}) => {
    const frame = { id: "evt_" + Math.random().toString(16).slice(2), type, created: Date.now(), data, ...extra }
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
    await flush()
  }
  const name = (key) => modelMap.get(key)?.name
  const logEntries = (file) => globalThis.__abgLog.filter((x) => x.file === file)
  const statusWrites = () => globalThis.__abgWrites.filter((x) => x.file === STATUS_PATH)

  return {
    ctx,
    fetchCalls,
    tick,
    emit,
    name,
    cfg: () => ctx.badgesConfig?.(),
    reloads: () => reloadCount,
    resetReloads: () => { reloadCount = 0 },
    setConfig,
    cfgPath,
    eventsPath: EVENTS_PATH,
    statusPath: STATUS_PATH,
    logEntries,
    statusWrites,
  }
}

// ---- pure helpers added in v0.6.0 -----------------------------------------

test("formatCountdown and pickBadge render compact reset countdowns", () => {
  assert.equal(formatCountdown(0), "")
  assert.equal(formatCountdown(59_999), "")
  assert.equal(formatCountdown(60_000), "1m")
  assert.equal(formatCountdown(4 * 60_000), "4m")
  assert.equal(formatCountdown((5 * 60 + 20) * 60_000), "5h 20m")
  assert.equal(formatCountdown(75 * 60_000), "1h 15m")
  assert.equal(formatCountdown(24 * 60 * 60_000), "1d")
  assert.equal(formatCountdown(26 * 60 * 60_000), "1d 2h")

  const now = 1_000_000
  assert.equal(pickBadge(0, 1, false, now + 4 * 60_000, now), " ↻ 4m")
  assert.equal(pickBadge(0, 1, false, now + 20 * 60_000, now), " ↻ 20m")
  assert.equal(pickBadge(0, 1, false, now + 30_000, now), " ↻", "short back-offs keep plain ↻")
  assert.equal(pickBadge(1, 1, false, now + 4 * 60_000, now), " ●", "running beats retrying")
  assert.equal(pickBadge(0, 0, true, now + 4 * 60_000, now), " ✕", "exhausted stays plain ✕")
  assert.equal(stripBadge("A ↻ 4m"), "A")
  assert.equal(stripBadge("A ↻ 5h 20m"), "A")
  assert.equal(stripBadge("A ↻ 2d 3h"), "A")
})

test("AutoBG configure changes the live threshold, warn window and cap", async () => {
  let t = 0
  let fired = 0
  const toasts = []
  const bg = createAutoBg({
    now: () => t,
    toast: (message, variant) => toasts.push({ message, variant }),
    background: async () => { fired++ },
  })
  bg.configure({ thresholdMs: 5_000, warnBeforeMs: 1_000, capMs: 20_000 })
  assert.deepEqual(bg.limits(), { thresholdMs: 5_000, warnBeforeMs: 1_000, capMs: 20_000 })
  bg.start("s1", "c1", "bash")
  t = 4_000
  bg.poll()
  assert.equal(toasts.length, 1, "warn fires at the configured T-1s checkpoint")
  assert.match(toasts[0].message, /AutoBG: 1s/)
  t = 5_000
  bg.poll()
  await flush()
  assert.equal(fired, 1, "fires at the configured 5s threshold")
  bg.configure({ thresholdMs: 1_000, warnBeforeMs: 5_000, capMs: 2_000 })
  assert.deepEqual(bg.limits(), { thresholdMs: 1_000, warnBeforeMs: 1_000, capMs: 2_000 })
})

// ---- #9 countdown + timer-driven reload -----------------------------------

test("#9 retry countdown ticks via a timer only while marks are live and clears at the epoch", async (t) => {
  const h = await setup(t, { mockDate: true })
  await h.tick(500)
  const at = Date.now() + 245_000
  await h.emit("session.retry.scheduled", {
    sessionID: "s1",
    at,
    attempt: 1,
    error: { message: "rate limit exceeded" },
  })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ↻ 4m")

  h.resetReloads()
  await h.tick(30_000)
  assert.equal(h.name("provider/a"), "A ↻ 3m", "countdown refreshed without any event")
  assert.equal(h.reloads(), 1, "one timer-driven reload")

  // Keep ticking the 30s countdown until the epoch passes (mock timers fire
  // one scheduled timeout per tick call).
  for (let i = 0; i < 8; i++) await h.tick(30_000)
  assert.equal(h.name("provider/a"), "A", "mark resets cleanly once the epoch passes")
  await h.tick(1_000) // flush any one-off status debounce scheduled at expiry

  h.resetReloads()
  await h.tick(300_000)
  assert.equal(h.name("provider/a"), "A")
  assert.equal(h.reloads(), 0, "no countdown timer remains once every mark is gone")
})

// ---- #6 provider/tier-wide marks ------------------------------------------

test("#6 v1 scoped action marks every model of the provider, preserves running priority and clears on sibling activity", async (t) => {
  const h = await setup(t, {
    mockDate: true,
    list: [
      { id: "s1", model: { providerID: "provider", id: "a" } },
      { id: "s2", model: { providerID: "provider", id: "b" } },
    ],
  })
  await h.tick(500)
  await h.emit("session.execution.started", { sessionID: "s2" })
  await h.tick(500)
  assert.equal(h.name("provider/b"), "B ●")

  const next = Date.now() + 245_000
  await h.emit("session.status", {
    sessionID: "s1",
    status: {
      type: "retry",
      attempt: 1,
      message: "Free tier limit reached",
      next,
      action: { reason: "free_tier_limit", provider: "provider" },
    },
  })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ↻ 4m")
  assert.equal(h.name("provider/b"), "B ●", "a running session on the provider keeps ●")
  assert.equal(h.name("provider/c"), "C ↻ 4m", "sibling with no session inherits the provider mark")
  assert.equal(h.name("other/b"), "Other B", "other providers untouched")

  await h.emit("session.status", { sessionID: "s1", status: { type: "idle" } })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ✕")
  assert.equal(h.name("provider/b"), "B ●")
  assert.equal(h.name("provider/c"), "C ✕", "provider mark transitions to exhausted")

  // Any session on that provider streaming again clears the provider-wide mark.
  await h.emit("session.text.delta", { sessionID: "s2", delta: "hello" })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ✕", "the originally limited session keeps its own mark")
  assert.equal(h.name("provider/b"), "B ●")
  assert.equal(h.name("provider/c"), "C", "sibling clears as soon as the provider streams")
  assert.equal(h.name("other/b"), "Other B")
})

test("#6 v2 typed provider limits (provider.free-limit) apply provider-wide", async (t) => {
  const h = await setup(t, {
    mockDate: true,
    list: [{ id: "s1", model: { providerID: "provider", id: "a" } }],
  })
  await h.tick(500)
  const at = Date.now() + 125_000
  await h.emit("session.retry.scheduled", {
    sessionID: "s1",
    at,
    attempt: 1,
    error: { name: "provider.free-limit", message: "Free usage limit reached" },
  })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ↻ 2m")
  assert.equal(h.name("provider/b"), "B ↻ 2m")
  assert.equal(h.name("other/b"), "Other B")

  await h.emit("session.execution.failed", { sessionID: "s1", error: { kind: "provider_error" } })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ✕")
  assert.equal(h.name("provider/b"), "B ✕")
  assert.equal(h.name("other/b"), "Other B")
})

// ---- #6 config hot reload --------------------------------------------------

test("config file hot reload applies showCountdown without restart", async (t) => {
  const h = await setup(t, {
    mockDate: true,
    config: { showCountdown: false },
    configMtime: 100,
  })
  await h.tick(500)
  assert.equal(h.cfg().showCountdown, false)

  const at = Date.now() + 245_000
  await h.emit("session.retry.scheduled", {
    sessionID: "s1",
    at,
    attempt: 1,
    error: { message: "rate limit exceeded" },
  })
  await h.tick(500)
  assert.equal(h.name("provider/a"), "A ↻", "countdown disabled by the initial config")

  h.setConfig({ showCountdown: true }, 200)
  await h.tick(2_000)
  assert.equal(h.cfg().showCountdown, true, "config watcher reloaded the file")
  assert.equal(h.name("provider/a"), "A ↻ 4m", "new config applied live")
})

test("config AutoBG thresholds drive AutoBG through the real plugin and TUI bridge records toast events", async (t) => {
  const h = await setup(t, {
    mockDate: true,
    config: { autobg: { enabled: true, thresholdMs: 50, warnBeforeMs: 20, capMs: 5_000 } },
  })
  await h.tick(500)
  await h.emit("session.tool.input.started", { sessionID: "s1", id: "c1", name: "bash" })
  await h.tick(1_000)
  assert.ok(
    h.fetchCalls.some((c) => c.method === "POST" && c.url === "http://opencode.test/api/session/s1/background"),
    "configured sub-minute threshold fired AutoBG",
  )
  const events = h.logEntries(h.eventsPath).map((x) => JSON.parse(x.line))
  assert.ok(events.some((e) => e.title === "AutoBG" && /moved to background/.test(e.message) && e.variant === "success"))
})

// ---- #1 TUI bridge status + events ---------------------------------------

test("TUI bridge writes a status snapshot and JSONL warning events for limits", async (t) => {
  const h = await setup(t, { mockDate: true })
  await h.tick(500)
  globalThis.__abgWrites.length = 0
  globalThis.__abgLog.length = 0

  const next = Date.now() + 245_000
  await h.emit("session.status", {
    sessionID: "s1",
    status: {
      type: "retry",
      attempt: 1,
      message: "Free tier limit reached",
      next,
      action: { reason: "free_tier_limit", provider: "provider" },
    },
  })
  await h.tick(500)

  const events = h.logEntries(h.eventsPath).map((x) => JSON.parse(x.line))
  assert.ok(events.some((e) => e.title === "Provider limit" && /rate-limited/.test(e.message) && e.variant === "warning"))
  const rate = events.find((e) => e.title === "Rate limited")
  assert.ok(rate)
  assert.match(rate.message, /provider\/a backing off — retry in 4m/)
  assert.equal(rate.variant, "warning")
  assert.equal(rate.sessionID, "s1")

  const writes = h.statusWrites()
  assert.ok(writes.length > 0, "status snapshot written")
  const snap = JSON.parse(writes[writes.length - 1].data)
  assert.equal(snap.retrying["provider/a"], 1)
  assert.equal(snap.retryUntil["provider/a"], next)
  assert.deepEqual(snap.providerLimits.map((p) => ({ provider: p.provider, kind: p.kind, until: p.until })), [
    { provider: "provider", kind: "retry", until: next },
  ])

  await h.emit("session.status", { sessionID: "s1", status: { type: "idle" } })
  await h.tick(500)
  const after = h.logEntries(h.eventsPath).map((x) => JSON.parse(x.line))
  assert.ok(after.some((e) => e.title === "Provider limit" && /limit exhausted/.test(e.message)))
  const snap2 = JSON.parse(h.statusWrites().at(-1).data)
  assert.deepEqual(snap2.exhausted, ["provider/a"])
  assert.equal(snap2.providerLimits[0].kind, "exhausted")
})

test("TUI bridge can be disabled via config (no events, no status writes)", async (t) => {
  const h = await setup(t, { mockDate: true, config: { tuiBridge: false } })
  await h.tick(500)
  await h.emit("session.retry.scheduled", {
    sessionID: "s1",
    at: Date.now() + 245_000,
    attempt: 1,
    error: { message: "rate limit exceeded" },
  })
  await h.tick(500)
  assert.equal(h.logEntries(h.eventsPath).length, 0)
  assert.equal(h.statusWrites().length, 0)
  assert.equal(h.name("provider/a"), "A ↻ 4m")
})
