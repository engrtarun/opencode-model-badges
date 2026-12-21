// v0.6.0 protocol contract + multi-server aggregation (#7, #8).
// Runs the real plugin against loopback HTTP/SSE fake OpenCode servers — no
// mocked fetch, no mocked streams. Verifies auth, SSE framing, paginated
// /api/session, cross-server count aggregation, per-server marks and
// background routing.
import test from "node:test"
import assert from "node:assert/strict"
import { register } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startFakeOpenCode } from "./helpers/fake-opencode.js"

register("./fixtures/plugin-loader.js", import.meta.url)
const { default: plugin } = await import("../index.ts")

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (cond, timeout = 5000) => {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > timeout) return false
    await sleep(20)
  }
  return true
}
const auth = (password) => "Basic " + Buffer.from("opencode:" + password).toString("base64")

test("protocol harness: auth gate, paginated sessions and SSE frames over real HTTP", async (t) => {
  const fake = await startFakeOpenCode({
    password: "secret-1",
    pageSize: 1,
    sessions: [
      { id: "s-a", model: { providerID: "p", id: "a" } },
      { id: "s-b", model: { providerID: "p", id: "b" } },
    ],
  })
  t.after(() => fake.close())

  const denied = await fetch(`${fake.url}/api/session`)
  assert.equal(denied.status, 401)
  const page1 = await (await fetch(`${fake.url}/api/session?limit=100`, { headers: { Authorization: auth("secret-1") } })).json()
  assert.deepEqual(page1.data.map((s) => s.id), ["s-a"])
  assert.equal(page1.cursor.next, "1")
  const page2 = await (
    await fetch(`${fake.url}/api/session?limit=100&cursor=${page1.cursor.next}`, { headers: { Authorization: auth("secret-1") } })
  ).json()
  assert.deepEqual(page2.data.map((s) => s.id), ["s-b"])
  assert.equal(page2.cursor.next, undefined)

  const ac = new AbortController()
  const res = await fetch(`${fake.url}/api/event`, { headers: { Authorization: auth("secret-1") }, signal: ac.signal })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
  await waitFor(() => fake.sseClientCount === 1)
  fake.emit("ping", { ok: true })
  const reader = res.body.getReader()
  let text = ""
  while (!text.includes('"ok":true')) {
    const { value, done } = await reader.read()
    if (done) break
    text += new TextDecoder().decode(value)
  }
  assert.match(text, /data: .*"type":"ping".*"ok":true/)
  ac.abort()
  await sleep(20)
  await waitFor(() => fake.sseClientCount === 0)
})

test("multi-server: sums running counts, paginates extra sessions, routes marks and background POSTs per server", async (t) => {
  const primary = await startFakeOpenCode({
    password: "primary-pass",
    sessions: [{ id: "s1", model: { providerID: "p", id: "a" } }],
  })
  const extra = await startFakeOpenCode({
    password: "extra-pass",
    pageSize: 1,
    sessions: [
      { id: "e1", model: { providerID: "p", id: "a" } },
      { id: "e2", model: { providerID: "p", id: "b" } },
    ],
  })

  const tag = `${process.pid}-${Date.now()}`
  const cfgPath = join(tmpdir(), `mb-proto-cfg-${tag}.json`)
  const svc1 = join(tmpdir(), `mb-proto-svc1-${tag}.json`)
  const svc2 = join(tmpdir(), `mb-proto-svc2-${tag}.json`)
  const previous = {}
  for (const k of ["MODEL_BADGES_CONFIG", "OPENCODE_SERVICE_JSON", "MODEL_BADGES_DEBUG"]) previous[k] = process.env[k]
  for (const k of [
    "__abgLog",
    "__abgWrites",
    "__abgMkdirs",
    "__abgStat",
    "__abgUnlinked",
    "__abgLock",
    "__abgReaddir",
    "__abgFiles",
    "__abgMtimes",
    "__abgStrictFiles",
  ]) {
    previous[k] = globalThis[k]
  }

  process.env.MODEL_BADGES_CONFIG = cfgPath
  process.env.OPENCODE_SERVICE_JSON = svc1
  delete process.env.MODEL_BADGES_DEBUG
  globalThis.__abgLog = []
  globalThis.__abgWrites = []
  globalThis.__abgMkdirs = []
  globalThis.__abgStat = {}
  globalThis.__abgUnlinked = []
  globalThis.__abgLock = {}
  globalThis.__abgReaddir = []
  globalThis.__abgFiles = {
    [svc1]: JSON.stringify({ url: primary.url, password: primary.password }),
    [svc2]: JSON.stringify({ url: extra.url, password: extra.password }),
    [cfgPath]: JSON.stringify({
      extraServiceJson: [svc2],
      autobg: { enabled: true, thresholdMs: 50, warnBeforeMs: 10, capMs: 5_000 },
    }),
  }
  globalThis.__abgMtimes = {}
  globalThis.__abgStrictFiles = true

  const modelMap = new Map([
    ["p/a", { providerID: "p", id: "a", name: "A" }],
    ["p/b", { providerID: "p", id: "b", name: "B" }],
  ])
  const primaryListCalls = []
  let transform
  let reloads = 0
  const ctx = {
    session: {
      list: async (input = {}) => {
        primaryListCalls.push(input)
        return {
          data: [{ id: "s1", model: { providerID: "p", id: "a" } }],
          cursor: {},
        }
      },
    },
    model: {
      transform: async (fn) => {
        transform = fn
      },
      reload: async () => {
        reloads++
        transform?.({
          list: () => [...modelMap.values()],
          update: (providerID, id, edit) => edit(modelMap.get(`${providerID}/${id}`)),
        })
      },
    },
  }

  let dispose
  t.after(async () => {
    try {
      await dispose?.()
    } catch {}
    await sleep(30)
    await primary.close()
    await extra.close()
    for (const k of Object.keys(previous)) {
      if (k.startsWith("__abg")) {
        if (previous[k] === undefined) delete globalThis[k]
        else globalThis[k] = previous[k]
      } else if (previous[k] === undefined) delete process.env[k]
      else process.env[k] = previous[k]
    }
  })

  dispose = await plugin.setup(ctx)
  const name = (k) => modelMap.get(k)?.name
  const extraList = () => extra.requests.filter((r) => r.method === "GET" && r.path === "/api/session")
  const primaryList = () => primary.requests.filter((r) => r.method === "GET" && r.path === "/api/session")

  assert.ok(await waitFor(() => primary.sseClientCount === 1), "primary SSE connected")
  assert.ok(await waitFor(() => extra.sseClientCount === 1), "extra SSE connected")
  assert.ok(await waitFor(() => extraList().length >= 2), "extra session list followed pagination")
  assert.ok(await waitFor(() => primaryListCalls.length >= 1), "primary session list used ctx.session")
  assert.ok(await waitFor(() => reloads >= 1), "initial map loaded before events")
  assert.equal(primaryList().length, 0, "idx 0 uses ctx.session, never raw /api/session")
  assert.deepEqual(
    extraList().slice(0, 2).map((r) => r.query),
    [
      { limit: "100" },
      { limit: "100", cursor: "1" },
    ],
  )
  assert.ok(extraList().every((r) => r.headers.authorization === auth(extra.password)))
  assert.ok(primary.sseClientCount === 1 && extra.sseClientCount === 1)

  // Running counts from two servers on the same model sum to [2]; the extra
  // session IDs (e1/e2) never collide with primary session IDs.
  primary.emit("session.execution.started", { sessionID: "s1" })
  extra.emit("session.execution.started", { sessionID: "e1" })
  extra.emit("session.execution.started", { sessionID: "e2" })
  assert.ok(await waitFor(() => name("p/a") === "A ● [2]"), `expected A ● [2], got ${name("p/a")}`)
  assert.ok(await waitFor(() => name("p/b") === "B ●"), `expected B ●, got ${name("p/b")}`)

  // Marks over the extra server's SSE stream land on the shared picker.
  extra.emit("session.status", {
    sessionID: "e2",
    status: { type: "retry", attempt: 1, message: "rate limit exceeded", next: Date.now() + 245_000 },
  })
  assert.ok(await waitFor(() => name("p/b") === "B ↻ 4m"), `expected B ↻ 4m, got ${name("p/b")}`)
  assert.equal(name("p/a"), "A ● [2]", "another server's mark never touches p/a")

  // AutoBG on an extra-server session calls the extra server's raw background
  // endpoint; the primary server must not receive it.
  extra.emit("session.tool.input.started", { sessionID: "e1", id: "call-1", name: "bash" })
  const extraBg = () =>
    extra.requests.filter((r) => r.method === "POST" && r.path === "/api/session/e1/background")
  assert.ok(await waitFor(() => extraBg().length === 1, 4000), "background POST went to the extra server")
  assert.equal(extraBg()[0].headers.authorization, auth(extra.password))
  assert.equal(
    primary.requests.filter((r) => r.method === "POST" && r.path.endsWith("/background")).length,
    0,
    "primary server got no background POST",
  )

  await dispose()
  dispose = undefined
  assert.ok(await waitFor(() => primary.sseClientCount === 0 && extra.sseClientCount === 0), "dispose closes both SSE streams")
})
