/**
 * Reusable adapter around DSH 0.2.3+'s `directory.browser` Slot Component
 * Factory (`@deepseek-ai/dsh-host-directory-picker-auto`), which drives the
 * native OS folder chooser on Desktop or the in-app directory browser on Web.
 *
 * Older hosts (< 0.2.3) never register `directory.browser` and pass no
 * `renderFactorySlot`, so `available` stays false and callers fall back to a
 * plain path input without showing a broken button.
 */

import { useEffect, useState, type ReactNode } from 'react'

export interface DirectoryPickerOwnerProps {
  open: boolean
  busy: boolean
  onPicked: (path: string) => void
  onCancel: () => void
  onError: (message: string) => void
}

export type RenderFactorySlot = (
  name: string,
  props: DirectoryPickerOwnerProps,
  options?: { fallback?: ReactNode },
) => ReactNode

export interface HostDirectoryPicker {
  /** Whether the host currently provides the `directory.browser` factory. */
  isAvailable(): boolean
  /** Re-render hook when `directory.browser` registers or withdraws. */
  subscribe(listener: () => void): () => void
  /** Render the host's directory picker flow for one owner conversation. */
  render(props: DirectoryPickerOwnerProps): ReactNode
}

export interface SlotsFactorySurface {
  factoryOf?(name: string): unknown
  subscribeFactory?(name: string, listener: () => void): () => void
}

const FACTORY_NAME = 'directory.browser'
const pickerCache = new WeakMap<RenderFactorySlot, WeakMap<SlotsFactorySurface, HostDirectoryPicker>>()
const unkeyedPickerCache = new WeakMap<RenderFactorySlot, HostDirectoryPicker>()

/**
 * Wrap the host's slot registry + a mounted slot's `renderFactorySlot` into a
 * single nullable capability. Cached per `(slots, renderFactorySlot)` so
 * re-renders of a slot do not re-subscribe `useDirectoryPickerAvailable`.
 * Returns undefined when `renderFactorySlot` is absent (hosts before 0.2.3).
 */
export function createHostDirectoryPicker(
  slots: SlotsFactorySurface | undefined,
  renderFactorySlot: RenderFactorySlot | undefined,
): HostDirectoryPicker | undefined {
  if (typeof renderFactorySlot !== 'function') return undefined
  if (slots !== undefined) {
    const bySlot = pickerCache.get(renderFactorySlot)
    const existing = bySlot?.get(slots)
    if (existing !== undefined) return existing
  } else {
    const existing = unkeyedPickerCache.get(renderFactorySlot)
    if (existing !== undefined) return existing
  }
  const adapter: HostDirectoryPicker = {
    isAvailable: () => typeof slots?.factoryOf === 'function' ? slots.factoryOf(FACTORY_NAME) != null : true,
    subscribe: (listener) => {
      if (typeof slots?.subscribeFactory === 'function') {
        return slots.subscribeFactory(FACTORY_NAME, listener)
      }
      return () => {}
    },
    render: (props) => renderFactorySlot(FACTORY_NAME, props, { fallback: null }),
  }
  if (slots !== undefined) {
    let bySlot = pickerCache.get(renderFactorySlot)
    if (bySlot === undefined) {
      bySlot = new WeakMap()
      pickerCache.set(renderFactorySlot, bySlot)
    }
    bySlot.set(slots, adapter)
  } else {
    unkeyedPickerCache.set(renderFactorySlot, adapter)
  }
  return adapter
}

/** Reactive boolean for whether a "Choose folder" button should be offered. */
export function useDirectoryPickerAvailable(picker: HostDirectoryPicker | undefined): boolean {
  const [available, setAvailable] = useState<boolean>(() => picker?.isAvailable() === true)
  useEffect(() => {
    if (picker === undefined) {
      setAvailable(false)
      return
    }
    setAvailable(picker.isAvailable())
    return picker.subscribe(() => { setAvailable(picker.isAvailable()) })
  }, [picker])
  return available
}
