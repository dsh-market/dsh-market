// Node 25/26 publish `localStorage` / `sessionStorage` as globals of their own
// (behind `--localstorage-file`). Vitest installs jsdom's window over
// `globalThis`, but Node's accessors win: on Node 26 the spec sees `undefined`
// and on Node 25 an empty stub `{}` without `.getItem`/`.clear`. jsdom still
// built a real `Storage` for the window — it is reachable as `_localStorage` —
// so the repair is to put it back before any spec runs.
//
// Guarded on two counts, because this has to be a no-op everywhere else: the
// global must be missing or lack `getItem` (older Nodes, or Node 25/26 with
// the flag, already work) and the window's own storage must exist (the
// node-environment lane has no jsdom at all).
const scope = globalThis as unknown as Record<string, unknown>
for (const name of ['localStorage', 'sessionStorage']) {
  const current = scope[name] as { getItem?: unknown } | undefined
  if (current !== undefined && typeof current.getItem === 'function') continue
  const built = scope[`_${name}`]
  if (built === undefined) continue
  Object.defineProperty(scope, name, { value: built, configurable: true, writable: true })
}