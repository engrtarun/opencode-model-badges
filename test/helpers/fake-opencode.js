// A real loopback HTTP server speaking the slice of OpenCode v2's protocol the
// plugins depend on: GET /api/event (SSE), GET /api/session (paginated JSON),
// POST /api/session/:id/background and the revert/commit routes.
// Used by protocol.test.js and fallback tests that want the wire contract
// rather than a mocked fetch.
import http from "node:http"

export async function startFakeOpenCode({ password = "fixture-pass", sessions = [], pageSize = 0 } = {}) {
  const clients = new Set()
  const requests = []
  const expectedAuth = "Basic " + Buffer.from("opencode:" + password).toString("base64")

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body,
      })
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "unauthorized" }))
        return
      }
      if (req.method === "GET" && url.pathname === "/api/event") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        })
        res.write(": connected\n\n")
        clients.add(res)
        // IncomingMessage "close" fires right after a GET request's body ends,
        // so it would drop the client immediately. The response stays open until
        // the socket closes — listen there.
        res.on("close", () => clients.delete(res))
        req.on("close", () => {})
        return
      }
      if (req.method === "GET" && url.pathname === "/api/session") {
        const rawCursor = url.searchParams.get("cursor")
        const offset = rawCursor === null ? 0 : Math.max(0, Number(rawCursor) || 0)
        const requested = Number(url.searchParams.get("limit"))
        const limit = pageSize > 0 ? pageSize : Number.isFinite(requested) && requested > 0 ? requested : 100
        const nextOffset = offset + limit
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(
          JSON.stringify({
            data: sessions.slice(offset, nextOffset),
            cursor: nextOffset < sessions.length ? { next: String(nextOffset) } : {},
          }),
        )
        return
      }
      if (req.method === "POST" && /^\/api\/session\/[^/]+\/background$/.test(url.pathname)) {
        res.writeHead(204)
        res.end()
        return
      }
      if (req.method === "POST" && /^\/api\/session\/[^/]+\/revert\/(stage|commit)$/.test(url.pathname)) {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
  })

  await new Promise((resolve, reject) => {
    server.once("listening", resolve)
    server.once("error", reject)
    server.listen(0, "127.0.0.1")
  })
  const addr = server.address()
  const url = `http://127.0.0.1:${addr.port}`

  const write = (text) => {
    for (const client of clients) {
      try {
        client.write(text)
      } catch {}
    }
  }

  return {
    url,
    password,
    requests,
    sessions,
    get sseClientCount() {
      return clients.size
    },
    emit(typeOrFrame, data) {
      const frame =
        typeof typeOrFrame === "string"
          ? { id: "evt_" + Math.random().toString(16).slice(2), type: typeOrFrame, created: Date.now(), data }
          : typeOrFrame
      write(`data: ${JSON.stringify(frame)}\n\n`)
    },
    emitRaw(text) {
      write(text)
    },
    async close() {
      for (const client of [...clients]) {
        try {
          client.end()
        } catch {}
      }
      clients.clear()
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
