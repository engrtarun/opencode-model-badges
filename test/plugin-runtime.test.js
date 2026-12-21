import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { homedir } from "node:os"
import { join } from "node:path"

register("./fixtures/plugin-loader.js", import.meta.url)
const { default: plugin } = await import("../index.ts")
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const DATA_DIR = join(homedir(), ".config", "opencode", "plugins", "model-badges")

async function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  let connected
  const connection = new Promise((resolve) => { connected = resolve })
  let stream
  const body = new ReadableStream({ start(controller) { stream = controller } })
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    init.signal?.addEventListener("abort", () => stream.error(new Error("fixture aborted")), { once: true })
    connected()
    return { ok: true, status: 200, body }
  })
  let transform
  const ctx = {
    session: { list: async () => ({ data: [] }) },
    model: {
      transform: async (fn) => { transform = fn },
      reload: async () => transform?.({ list: () => [], update: () => {} }),
    },
  }
  const dispose = await plugin.setup(ctx)
  t.after(async () => { dispose(); await flush() })
  await connection
  await flush()
  return { stream, dispose }
}

test("#2: debug log is opt-in — default setup writes nothing and creates no dirs", async (t) => {
  delete process.env.MODEL_BADGES_DEBUG
  globalThis.__abgLog = []
  globalThis.__abgMkdirs = []
  t.after(() => { delete globalThis.__abgLog; delete globalThis.__abgMkdirs })
  await setup(t)
  await flush()
  assert.deepEqual(globalThis.__abgLog, [])
  assert.deepEqual(globalThis.__abgMkdirs, [])
})

test("#2: MODEL_BADGES_DEBUG=1 logs a pid-tagged line lazily after mkdir", async (t) => {
  process.env.MODEL_BADGES_DEBUG = "1"
  globalThis.__abgLog = []
  globalThis.__abgMkdirs = []
  t.after(() => {
    delete process.env.MODEL_BADGES_DEBUG
    delete globalThis.__abgLog
    delete globalThis.__abgMkdirs
  })
  await setup(t)
  await flush()
  const lines = globalThis.__abgLog.map((x) => x.line)
  assert.ok(lines.some((l) => l.includes(`pid=${process.pid}`)), "log lines carry the process id")
  assert.ok(lines.some((l) => l.includes("sse connected")), "setup path logs through dbg")
  assert.deepEqual(globalThis.__abgMkdirs, [DATA_DIR], "debug dir is created once, lazily")
  assert.ok(globalThis.__abgLog.every((x) => x.file === join(DATA_DIR, "debug.log")))
})

test("AutoBG sweeps stale fire locks at setup and leaves fresh/non-lock files alone", async (t) => {
  const oldLock = join(DATA_DIR, ".autobg-fire-old.lock")
  const freshLock = join(DATA_DIR, ".autobg-fire-fresh.lock")
  const oldClaim = join(DATA_DIR, ".model-fallback-claim-old.lock")
  const oldDebug = join(DATA_DIR, "debug.log")
  globalThis.__abgReaddir = [
    ".autobg-fire-old.lock",
    ".autobg-fire-fresh.lock",
    ".model-fallback-claim-old.lock",
    "debug.log",
  ]
  globalThis.__abgStat = {
    [oldLock]: Date.now() - 120_000,
    [freshLock]: Date.now() - 5_000,
    [oldClaim]: Date.now() - 120_000,
    [oldDebug]: Date.now() - 120_000,
  }
  globalThis.__abgUnlinked = []
  t.after(() => {
    delete globalThis.__abgReaddir
    delete globalThis.__abgStat
    delete globalThis.__abgUnlinked
  })
  await setup(t)
  assert.deepEqual(globalThis.__abgUnlinked, [oldLock], "only the stale AutoBG lock is removed")
})
