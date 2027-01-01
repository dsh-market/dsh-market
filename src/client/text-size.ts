import { useSyncExternalStore } from 'react'

export const TEXT_SIZE_KEY = 'dshm-text-size'
type TextSize = 'default' | 'large' | 'larger'

// Settings and the market can be mounted in different parts of the same
// window. A native storage event only reaches *other* windows.
const sizeListeners = new Set<() => void>()
let unsaved: TextSize | undefined

function readSize(): TextSize {
  if (unsaved !== undefined) return unsaved
  try {
    const value = localStorage.getItem(TEXT_SIZE_KEY)
    if (value === 'large' || value === 'larger') return value
  } catch { /* storage unavailable */ }
  return 'default'
}

function subscribeTextSize(notify: () => void) {
  sizeListeners.add(notify)
  const onStorage = (event: StorageEvent) => {
    if (event.key !== TEXT_SIZE_KEY && event.key !== null) return
    unsaved = undefined
    notify()
  }
  window.addEventListener('storage', onStorage)
  return () => {
    sizeListeners.delete(notify)
    window.removeEventListener('storage', onStorage)
  }
}

export function useMarketTextSize(): TextSize {
  return useSyncExternalStore(subscribeTextSize, readSize, () => 'default')
}

export function setMarketTextSize(size: TextSize): void {
  try {
    if (size === 'default') localStorage.removeItem(TEXT_SIZE_KEY)
    else localStorage.setItem(TEXT_SIZE_KEY, size)
    unsaved = undefined
  } catch {
    // A full or disabled store must not prevent a change in this window.
    unsaved = size
  }
  for (const notify of sizeListeners) notify()
}
