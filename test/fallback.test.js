import test, { after } from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TMP = mkdtempSync(join(tmpdir(), "model-badges-fallback-"))
const STATE_DIR = join(TMP, "state")
mkdirSync(STATE_DIR, { recursive: true })
const CONFIG = join(TMP, "fallback.json")
const SERVICE = join(TMP, "service.json")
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
    fallbackModels: ["p/a", "p/b"],
  }),
)
writeFileSync(SERVICE, JSON.stringify({ url: "http://opencode.test", password: "fixture-pass" }))
process.env.T9_FALLBACK_CONFIG = CONFIG
process.env.T9_FALLBACK_STATE_DIR = STATE_DIR
process.env.OPENCODE_SERVICE_JSON = SERVICE
process.env.T9_FALLBACK_LOG = join(STATE_DIR, "fallback.log")

register("./fixtures/plugin-loader.js", import.meta.url)
const { default: plugin } = await import("../fallback.ts")

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (cond, timeout = 2500) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) return false
    await wait(20)
  }
  return true
}

async function setup(t, opts = {}) {
  const fetchCalls = []
  const calls = {
    interrupt: [],
    wait: [],
    switchModel: [],
    prompt: [],
    hookDispose: 0,
  }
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
    const entry = {
      url: u,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    fetchCalls.push(entry)
    return { ok: true, status: 200 }
  })

  const hooks = {}
  const promptThrows = new Map()
  const session = {
    get: async () => ({ model: { providerID: "p", id: "a" } }),
    context: async () => [
      { id: "m-user", type: "user", text: "fix the bug" },
      { id: "m-assistant", type: "assistant", text: "partial work" },
    ],
    interrupt: async (input) => { calls.interrupt.push(input) },
    wait: async (input) => { calls.wait.push(input) },
    switchModel: async (input) => { calls.switchModel.push(input) },
    prompt: async (input) => {
      calls.prompt.push(input)
      const n = (promptThrows.get(input.sessionID) ?? 0) + 1
      promptThrows.set(input.sessionID, n)
      if (opts.ownHook && typeof hooks.prompt === "function") {
        // simulate the host firing the prompt hook during our re-send
        hooks.prompt({ sessionID: input.sessionID, prompt: { text: input.text } })
      }
      if (opts.failFirstPrompt && opts.failFirstPrompt === input.sessionID && n === 1) {
        throw new Error("rejected while interrupted turn settles")
      }
    },
    hook: async (name, cb) => {
      hooks[name] = cb
      return { dispose: async () => { calls.hookDispose++ } }
    },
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

  return { fetchCalls, calls, hooks, emit, fail, dispose }
}

after(() => {
  delete process.env.T9_FALLBACK_CONFIG
  delete process.env.T9_FALLBACK_STATE_DIR
  delete process.env.OPENCODE_SERVICE_JSON
  delete process.env.T9_FALLBACK_LOG
  rmSync(TMP, { recursive: true, force: true })
})

test("fallback switches model, reverts the partial turn via HTTP, and resumes the mid-run session", async (t) => {
  const h = await setup(t)
  await h.fail("s1")
  assert.ok(await waitFor(() => h.calls.prompt.length > 0), "resumed prompt arrived")

  assert.deepEqual(h.calls.interrupt, [{ sessionID: "s1" }])
  assert.deepEqual(h.calls.switchModel, [
    { sessionID: "s1", model: { providerID: "p", id: "b" } },
  ])
  assert.deepEqual(h.calls.prompt, [{ sessionID: "s1", text: "Continue from where you left off." }])

  const stage = h.fetchCalls.find((c) => c.url.endsWith("/api/session/s1/revert/stage"))
  assert.ok(stage, "revert stage route was called")
  assert.equal(stage.method, "POST")
  assert.equal(stage.headers.Authorization, "Basic " + Buffer.from("opencode:fixture-pass").toString("base64"))
  assert.deepEqual(stage.body, { messageID: "m-assistant", files: false })
  const commit = h.fetchCalls.find((c) => c.url.endsWith("/api/session/s1/revert/commit"))
  assert.ok(commit, "revert commit route was called")
  assert.equal(commit.method, "POST")
})

test("azumag #44: a real user prompt cancels an in-flight fallback before it switches", async (t) => {
  const h = await setup(t)
  await h.fail("s2")
  assert.ok(await waitFor(() => h.calls.interrupt.length > 0), "fallback started")
  h.hooks.prompt({ sessionID: "s2", prompt: { text: "never mind, do this instead" } })
  await wait(800)
  assert.equal(h.calls.switchModel.length, 0, "cancelled fallback never switches the model")
  assert.equal(h.calls.prompt.length, 0, "cancelled fallback never re-prompts")
  assert.equal(h.fetchCalls.filter((c) => c.url.includes("/revert/")).length, 0)
})

test("azumag #44: an empty internal resume prompt does not cancel the fallback", async (t) => {
  const h = await setup(t)
  await h.fail("s3")
  assert.ok(await waitFor(() => h.calls.interrupt.length > 0), "fallback started")
  h.hooks.prompt({ sessionID: "s3", prompt: { text: "   " } })
  assert.ok(await waitFor(() => h.calls.prompt.length > 0), "fallback still re-prompts")
  assert.deepEqual(h.calls.switchModel, [{ sessionID: "s3", model: { providerID: "p", id: "b" } }])
})

test("azumag #44: plugin unload cancels pending fallback work and releases state", async (t) => {
  const h = await setup(t)
  await h.fail("s4")
  assert.ok(await waitFor(() => h.calls.interrupt.length > 0), "fallback started")
  await h.dispose()
  await wait(700)
  assert.equal(h.calls.switchModel.length, 0)
  assert.equal(h.calls.prompt.length, 0)
})

test("HyeokjaeLee #12/#13: a re-prompt rejected while settling is retried once; own prompt does not cancel it", async (t) => {
  const h = await setup(t, { failFirstPrompt: "s5", ownHook: true })
  await h.fail("s5")
  assert.ok(await waitFor(() => h.calls.prompt.length >= 2), "bounded retry re-sent the prompt")
  assert.equal(h.calls.prompt.length, 2)
  assert.deepEqual(h.calls.prompt[0], { sessionID: "s5", text: "Continue from where you left off." })
  assert.deepEqual(h.calls.prompt[1], { sessionID: "s5", text: "Continue from where you left off." })
})
