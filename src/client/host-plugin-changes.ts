/**
 * Read-only mirror of the host Plugins page's in-flight bundle activity
 * (`ctx.pluginChanges.bundle(packageName)` on dsh 0.2.3+).
 *
 * When a user starts an install, update, toggle, or uninstall from the host's
 * own Plugins page while the market is mounted, observing `pluginChanges` lets
 * the market disable duplicate buttons on that row and refresh its installed
 * state once the host settles — avoiding lock collisions and stale rows.
 *
 * Structured as a store (same pattern as `host-navigation.ts`) because
 * `pluginChanges` arrives via nested `ctx.inject(['pluginChanges'], ...)` and
 * is completely absent on older hosts (< 0.2.3).
 */

import { useEffect, useMemo, useRef, useState } from 'react'

export interface HostBundleObservable {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}

export interface HostPluginChanges {
  bundle(packageName: string): HostBundleObservable
}

export interface HostPluginChangesStore {
  get(): HostPluginChanges | undefined
  subscribe(listener: () => void): () => void
  attach(service: HostPluginChanges): void
}

export function createHostPluginChanges(): HostPluginChangesStore {
  let service: HostPluginChanges | undefined
  const listeners = new Set<() => void>()
  return {
    get: () => service,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    attach: (next) => {
      service = next
      for (const listener of [...listeners]) listener()
    },
  }
}

/**
 * Subscribe to the host's in-flight bundle state for each listed package name.
 * Returns the set of package names currently being modified in the host's
 * Plugins page, and invokes `onSettled` whenever any watched bundle transitions
 * from busy (`true`) back to idle (`false`).
 */
export function useHostBusyBundles(
  store: HostPluginChangesStore | undefined,
  names: readonly string[],
  onSettled?: (packageName: string) => void,
): ReadonlySet<string> {
  const [service, setService] = useState<HostPluginChanges | undefined>(() => store?.get())
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const onSettledRef = useRef(onSettled)
  onSettledRef.current = onSettled

  useEffect(() => {
    if (store === undefined) {
      setService(undefined)
      return
    }
    setService(store.get())
    return store.subscribe(() => { setService(store.get()) })
  }, [store])

  const key = useMemo(() => [...new Set(names)].sort().join('\0'), [names])

  useEffect(() => {
    if (service === undefined || key === '') {
      setBusy(prev => (prev.size === 0 ? prev : new Set()))
      return
    }
    const list = key.split('\0')
    const current = new Map<string, boolean>()
    const unsubs: Array<() => void> = []

    const publish = (): void => {
      const next = new Set<string>()
      for (const [name, active] of current) {
        if (active) next.add(name)
      }
      setBusy(prev => {
        if (prev.size === next.size && [...prev].every(item => next.has(item))) return prev
        return next
      })
    }

    for (const name of list) {
      let observable: HostBundleObservable | undefined
      try {
        observable = service.bundle(name)
      } catch {
        continue
      }
      if (observable === undefined || typeof observable.getSnapshot !== 'function' || typeof observable.subscribe !== 'function') {
        continue
      }
      const initial = Boolean(observable.getSnapshot())
      current.set(name, initial)
      const unsub = observable.subscribe(() => {
        let next = false
        try { next = Boolean(observable!.getSnapshot()) } catch { next = false }
        const prev = current.get(name) === true
        if (prev === next) return
        current.set(name, next)
        publish()
        if (prev && !next) onSettledRef.current?.(name)
      })
      if (typeof unsub === 'function') unsubs.push(unsub)
    }
    publish()

    return () => {
      for (const unsub of unsubs) {
        try { unsub() } catch { /* host disposed */ }
      }
    }
  }, [service, key])

  return busy
}
