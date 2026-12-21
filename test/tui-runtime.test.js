// v0.6.0 TUI companion runtime tests: JSONL event tailing, status snapshot
// parsing, footer HUD formatting and timer cleanup. Pure logic in
// tui-runtime.ts is tested with real temp files (no OpenCode TUI needed).
import test from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createBadgeTuiRuntime,
  formatHudText,
  resolveTuiPaths,
} from "../tui-runtime.ts"

const TMP = mkdtempSync(join(tmpdir(), "model-badges-tui-"))
test.after(() => rmSync(TMP, { recursive: true, force: true }))

test("resolveTuiPaths honours env overrides and defaults to OS temp files", () => {
  assert.deepEqual(resolveTuiPaths({ MODEL_BADGES_TUI_EVENTS: "/x/e.jsonl", MODEL_BADGES_TUI_STATUS: "/x/s.json" }), {
    eventsFile: "/x/e.jsonl",
    statusFile: "/x/s.json",
  })
  const d = resolveTuiPaths({})
  assert.match(d.eventsFile, /opencode-model-badges-events\.jsonl$/)
  assert.match(d.statusFile, /opencode-model-badges-status\.json$/)
})

test("formatHudText renders live counts and hides expired retries/providers", () => {
  const now = 1_000_000
  assert.equal(formatHudText(undefined, now), "")
  assert.equal(formatHudText({}, now), "")
  const status = {
    running: { "p/a": 2, "p/b": 1, "p/c": 0 },
    retrying: { "p/a": 1, "p/b": 1 },
    retryUntil: { "p/a": now + 60_000, "p/b": now - 1 },
    exhausted: ["p/x", "p/y"],
    providerLimits: [
      { provider: "p", until: now + 60_000 },
      { provider: "q", until: now - 1 },
    ],
  }
  assert.equal(
    formatHudText(status, now),
    "● 3 running · ↻ 1 retry · ✕ 2 exhausted · ⚠ 1 provider limit",
  )
  assert.equal(formatHudText({ running: { a: 1 } }, now), "● 1 running")
})

test("tailer skips pre-existing records, delivers new JSONL events once, handles partials and garbage", () => {
  const eventsFile = join(TMP, "events.jsonl")
  const statusFile = join(TMP, "status.json")
  writeFileSync(eventsFile, JSON.stringify({ id: "old", message: "previous run" }) + "\n")

  const toasts = []
  const states = []
  let intervalFn
  let cleared = null
  const runtime = createBadgeTuiRuntime({
    eventsFile,
    statusFile,
    showToast: (rec) => toasts.push(rec),
    onStatus: (status, hud) => states.push({ status, hud }),
    setIntervalFn: (fn) => {
      intervalFn = fn
      return 77
    },
    clearIntervalFn: (id) => {
      cleared = id
    },
  })

  runtime.start()
  assert.ok(typeof intervalFn === "function", "start installed the poll timer")
  assert.equal(toasts.length, 0, "old record from a previous session is not replayed")

  appendFileSync(
    eventsFile,
    [
      JSON.stringify({ id: "n1", title: "AutoBG", message: "moved", variant: "success", sessionID: "s1" }),
      "not json",
      JSON.stringify({ id: "n1", message: "duplicate id must be dropped" }),
      JSON.stringify({ id: "n2", message: "" }), // empty messages are ignored
      '{"id":"n3","message":"part',
    ].join("\n"),
  )
  intervalFn()
  assert.deepEqual(toasts, [
    { id: "n1", title: "AutoBG", message: "moved", variant: "success", sessionID: "s1" },
  ])
  assert.equal(runtime.eventOffset(), 0 + Buffer.byteLength(
    [
      JSON.stringify({ id: "old", message: "previous run" }),
      JSON.stringify({ id: "n1", title: "AutoBG", message: "moved", variant: "success", sessionID: "s1" }),
      "not json",
      JSON.stringify({ id: "n1", message: "duplicate id must be dropped" }),
      JSON.stringify({ id: "n2", message: "" }),
      '{"id":"n3","message":"part',
    ].join("\n"),
  ))

  appendFileSync(eventsFile, 'ial"}\n')
  intervalFn()
  assert.deepEqual(toasts.map((t) => t.message), ["moved", "partial"])

  // Status snapshot: first write triggers onStatus, unchanged file does not.
  writeFileSync(
    statusFile,
    JSON.stringify({
      running: { "p/a": 1 },
      retrying: { "p/a": 1 },
      retryUntil: { "p/a": Date.now() + 300_000 },
      exhausted: [],
      providerLimits: [{ provider: "p", until: Date.now() + 300_000 }],
    }),
  )
  intervalFn()
  assert.equal(states.length, 1)
  assert.equal(states[0].hud, "● 1 running · ↻ 1 retry · ⚠ 1 provider limit")
  intervalFn()
  assert.equal(states.length, 1, "unchanged status does not spam onStatus")
  assert.equal(runtime.hud(), "● 1 running · ↻ 1 retry · ⚠ 1 provider limit")

  // Removing the status file reports an empty state once.
  rmSync(statusFile)
  intervalFn()
  assert.equal(states.length, 2)
  assert.equal(states[1].hud, "")
  assert.equal(states[1].status, undefined)
  intervalFn()
  assert.equal(states.length, 2)

  runtime.stop()
  assert.equal(cleared, 77, "stop clears the poll timer")
})

test("tailer waits for a file that appears after start and handles truncation", () => {
  const eventsFile = join(TMP, "late-events.jsonl")
  const statusFile = join(TMP, "late-status.json")
  const toasts = []
  const runtime = createBadgeTuiRuntime({
    eventsFile,
    statusFile,
    showToast: (rec) => toasts.push(rec),
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  })
  runtime.poll()
  writeFileSync(eventsFile, JSON.stringify({ id: "a", message: "first" }) + "\n")
  runtime.poll()
  assert.deepEqual(toasts.map((t) => t.message), ["first"])

  // File shrinks (rotation/truncation): offset resets and new content is read.
  writeFileSync(eventsFile, JSON.stringify({ id: "b", message: "rotated" }) + "\n")
  runtime.poll()
  assert.deepEqual(toasts.map((t) => t.message), ["first", "rotated"])
})
