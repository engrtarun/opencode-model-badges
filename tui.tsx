// ---------------------------------------------------------------------------
// model-badges TUI part (`./tui`) — real toasts + footer HUD on OpenCode v2.6+
//
// The server part (index.ts) cannot show toasts on v2.6.6 (the server Context
// has no toast API) and cannot render UI. This part owns both: it tails the
// tiny bridge files the server part writes in the OS temp dir and turns them
// into `context.ui.toast.show(...)` calls plus a `home.footer.status` slot.
//
// License: MIT
// ---------------------------------------------------------------------------

import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import {
  createBadgeTuiRuntime,
  resolveTuiPaths,
  type TuiEventRecord,
  type TuiStatus,
} from "./tui-runtime.ts"

type TuiOptions = {
  eventsFile?: string
  statusFile?: string
  hud?: boolean
  pollMs?: number
}

type TuiContext = {
  options?: unknown
  ui?: {
    toast?: { show?: (input: Record<string, unknown>) => unknown }
    slot?: (input: { append?: string; prepend?: string; render: () => unknown }) => (() => void) | void
  }
  data?: { on?: (type: string, handler: (event: unknown) => void) => (() => void) | void }
  theme?: { text?: { muted?: string; base?: string } }
}

export default Plugin.define({
  id: "model-badges-tui",
  setup(context: TuiContext) {
    const opts = (context.options && typeof context.options === "object" ? context.options : {}) as TuiOptions
    const paths = resolveTuiPaths()
    const [hud, setHud] = createSignal("")

    const showToast = (rec: TuiEventRecord) => {
      const show = context.ui?.toast?.show
      if (typeof show !== "function") return
      const payload: Record<string, unknown> = {
        title: rec.title || "model-badges",
        message: rec.message,
        variant: rec.variant ?? "info",
        duration: rec.variant === "error" ? 8000 : 5000,
      }
      if (rec.sessionID) payload.sessionID = rec.sessionID
      try {
        const res = show(payload)
        if (res && typeof (res as Promise<unknown>).catch === "function") (res as Promise<unknown>).catch(() => {})
      } catch {}
    }

    const runtime = createBadgeTuiRuntime({
      eventsFile: opts.eventsFile || paths.eventsFile,
      statusFile: opts.statusFile || paths.statusFile,
      pollMs: opts.pollMs ?? 500,
      showToast,
      onStatus: (_status: TuiStatus | undefined, text: string) => setHud(text),
    })
    runtime.start()

    let disposeSlot: (() => void) | void
    if (opts.hud !== false && typeof context.ui?.slot === "function") {
      try {
        disposeSlot = context.ui.slot({
          append: "home.footer.status",
          render: () =>
            hud() ? (
              <text fg={context.theme?.text?.muted}>{hud()}</text>
            ) : (
              <text>{""}</text>
            ),
        })
      } catch {}
    }

    return () => {
      runtime.stop()
      try {
        disposeSlot?.()
      } catch {}
    }
  },
})
