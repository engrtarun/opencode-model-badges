const stub = (source) => ({
  url: `data:text/javascript,${encodeURIComponent(source)}`,
  shortCircuit: true,
})

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@opencode/plugin") {
    return stub("export const Plugin = { define: plugin => plugin }")
  }
  if (specifier === "@opencode/plugin/tui") {
    return stub("export const Plugin = { define: plugin => plugin }")
  }
  if (specifier === "node:fs" && context.parentURL?.endsWith("/index.ts")) {
    // The plugin must never read service credentials or write the user's debug log in tests.
    // __abgFiles lets a test provide virtual files (config.json, service.json)
    // by exact path; __abgMtimes steers their mtimeMs for hot-reload checks.
    const lockScript = `
      export const readFileSync = (file) => {
        const files = globalThis.__abgFiles
        if (files && Object.prototype.hasOwnProperty.call(files, file)) return files[file]
        if (globalThis.__abgStrictFiles) {
          const e = new Error("ENOENT: no such file: " + file)
          e.code = "ENOENT"
          throw e
        }
        return JSON.stringify({url: "http://opencode.test", password: "fixture-only"});
      };
      export const writeFileSync = (file, data) => {
        (globalThis.__abgWrites ||= []).push({ file, data });
      };
      export const appendFileSync = (file, line) => { (globalThis.__abgLog ||= []).push({ file, line }); };
      export const mkdirSync = (dir) => { (globalThis.__abgMkdirs ||= []).push(dir); };
      // fire-lock stubs — globalThis.__abgLock steers the two behaviours:
      //   held=false          -> "wx" create succeeds (fresh lock acquired)
      //   held=true, fresh    -> EEXIST on create; statSync reports a lock
      //                          younger than 10s -> the fire must stand down
      //   held=true, stale    -> EEXIST on create; statSync reports >10s -> takeover
      export const openSync = (file, flags) => {
        const st = globalThis.__abgLock
        if (st && st.held) {
          const e = new Error("EEXIST: file already exists")
          e.code = "EEXIST"
          throw e
        }
        return 3
      }
      export const writeSync = () => {}
      export const closeSync = () => {}
      export const statSync = (file) => {
        const overrides = globalThis.__abgStat
        if (overrides && Object.prototype.hasOwnProperty.call(overrides, file)) {
          return { mtimeMs: overrides[file] }
        }
        const files = globalThis.__abgFiles
        if (files && Object.prototype.hasOwnProperty.call(files, file)) {
          const mtimes = globalThis.__abgMtimes
          return { mtimeMs: mtimes && typeof mtimes[file] === "number" ? mtimes[file] : 1 }
        }
        return {
          mtimeMs: Date.now() - ((globalThis.__abgLock && globalThis.__abgLock.existingAgeMs) || 0),
        }
      }
      export const readdirSync = () => globalThis.__abgReaddir || []
      export const unlinkSync = (file) => { (globalThis.__abgUnlinked ||= []).push(file); }
    `
    return stub(lockScript)
  }
  return nextResolve(specifier, context)
}
