// @vitest-environment jsdom
/**
 * Regression tests for ScreenshotLightbox image switching, adjacent preloading,
 * thumbnail placeholder + loading state, route fallback, and counter display.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { ScreenshotLightbox, resetMarketPortalHost } from '../../src/client/MarketLayout.tsx'
import { lightboxThumbUrl, resetLoadedThumbUrls } from '../../src/client/MarketImages.tsx'
import { setGithubRoutes, type Translate } from '../../src/client/market-data.ts'
import { en } from '../../src/client/locales.ts'

const SHOT_1 = 'https://raw.githubusercontent.com/alice/dsh-demo/main/assets/shot-1.png'
const SHOT_2 = 'https://raw.githubusercontent.com/alice/dsh-demo/main/assets/shot-2.png'
const SHOT_3 = 'https://raw.githubusercontent.com/alice/dsh-demo/main/assets/shot-3.png'
const SHOT_4 = 'https://raw.githubusercontent.com/alice/dsh-demo/main/assets/shot-4.png'

const t: Translate = (key) => en[key]

class ControlledPreloadImage {
  static instances: ControlledPreloadImage[] = []
  srcValue = ''
  decoding = ''
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  history: string[] = []

  constructor() {
    ControlledPreloadImage.instances.push(this)
  }

  get src(): string {
    return this.srcValue
  }

  set src(value: string) {
    this.srcValue = value
    this.history.push(value)
  }
}

beforeEach(() => {
  ControlledPreloadImage.instances = []
  resetMarketPortalHost()
  resetLoadedThumbUrls()
  setGithubRoutes({ raw: [null], avatar: [null] })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetMarketPortalHost()
  resetLoadedThumbUrls()
  setGithubRoutes({ raw: [null], avatar: [null] })
})

describe('ScreenshotLightbox switching, preloading, and loading placeholder', () => {
  it('immediately clears the previous image and shows the target thumbnail + loading state when switching to a slow next original', () => {
    vi.stubGlobal('Image', ControlledPreloadImage)

    render(
      <ScreenshotLightbox
        shots={[SHOT_1, SHOT_2, SHOT_3]}
        startIndex={0}
        onClose={() => {}}
        t={t}
      />,
    )

    // First image finishes loading.
    const firstImg = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(firstImg).toBeTruthy()
    expect(firstImg.getAttribute('src')).toBe(SHOT_1)
    expect(firstImg.getAttribute('data-state')).toBe('loading')
    expect(document.querySelector('[class*="lightboxCount"]')?.textContent).toBe('1 / 3')

    fireEvent.load(firstImg)
    expect(firstImg.getAttribute('data-state')).toBe('ready')
    expect(document.querySelector('[class*="lightboxThumb"]')).toBeNull()
    expect(document.querySelector('[class*="lightboxStatus"]')).toBeNull()

    // Click "Next" while SHOT_2's original is still slow / pending.
    fireEvent.click(document.querySelector('[class*="lightboxNext"]')!)

    // Previous DOM <img> is unmounted immediately (no stale SHOT_1 frame left on screen).
    const secondImg = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(secondImg).toBeTruthy()
    expect(secondImg).not.toBe(firstImg)
    expect(secondImg.getAttribute('src')).toBe(SHOT_2)
    expect(secondImg.getAttribute('data-state')).toBe('loading')
    expect(secondImg.className).toContain('lightboxImgPending')

    // Target shot's weserv thumbnail placeholder + restrained loading pill appear immediately.
    const thumb = document.querySelector('[class*="lightboxThumb"]') as HTMLImageElement | null
    expect(thumb).toBeTruthy()
    expect(thumb!.getAttribute('src')).toBe(lightboxThumbUrl(SHOT_2))
    const status = document.querySelector('[class*="lightboxStatus"]')
    expect(status?.textContent).toContain(en.lightboxLoading)
    expect(document.querySelector('[class*="lightboxCount"]')?.textContent).toBe('2 / 3')

    // Once SHOT_2's original arrives, placeholder and spinner disappear and full image is ready.
    fireEvent.load(secondImg)
    expect(secondImg.getAttribute('data-state')).toBe('ready')
    expect(secondImg.className).toContain('lightboxImgReady')
    expect(document.querySelector('[class*="lightboxThumb"]')).toBeNull()
    expect(document.querySelector('[class*="lightboxStatus"]')).toBeNull()
  })

  it('preloads adjacent originals (index - 1 and index + 1, wrap-around) using GitHub routes and skips loading state once preloaded', () => {
    vi.stubGlobal('Image', ControlledPreloadImage)
    setGithubRoutes({ raw: ['https://gh-proxy.example', null], avatar: [null] })

    render(
      <ScreenshotLightbox
        shots={[SHOT_1, SHOT_2, SHOT_3, SHOT_4]}
        startIndex={0}
        onClose={() => {}}
        t={t}
      />,
    )

    // At index 0 of 4 shots, adjacent targets are index 1 (SHOT_2) and index 3 (SHOT_4, wrap-around).
    const started = ControlledPreloadImage.instances.map(img => img.src)
    expect(started).toEqual([
      `https://gh-proxy.example/${SHOT_2}`,
      `https://gh-proxy.example/${SHOT_4}`,
    ])

    // Simulate SHOT_2 proxy failure falling back to direct URL, then completing.
    const shot2Preload = ControlledPreloadImage.instances[0]!
    act(() => { shot2Preload.onerror?.() })
    expect(shot2Preload.src).toBe(SHOT_2)
    act(() => { shot2Preload.onload?.() })

    // Because SHOT_2's direct route succeeded and rememberGithubRoute promoted direct first,
    // navigating to SHOT_2 displays it immediately in 'ready' state without loading flash.
    fireEvent.click(document.querySelector('[class*="lightboxNext"]')!)
    const img = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(SHOT_2)
    expect(img.getAttribute('data-state')).toBe('ready')
    expect(document.querySelector('[class*="lightboxThumb"]')).toBeNull()
    expect(document.querySelector('[class*="lightboxStatus"]')).toBeNull()

    // Stepping to index 1 also begins preloading its new neighbor index 2 (SHOT_3).
    expect(ControlledPreloadImage.instances.some(p => p.history.some(u => u.endsWith(SHOT_3)))).toBe(true)
  })

  it('exits loading cleanly with a retry action when all original routes fail', () => {
    vi.stubGlobal('Image', ControlledPreloadImage)
    setGithubRoutes({ raw: ['https://gh-proxy.example', null], avatar: [null] })

    render(
      <ScreenshotLightbox
        shots={[SHOT_1, SHOT_2]}
        startIndex={0}
        onClose={() => {}}
        t={t}
      />,
    )

    let img = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(`https://gh-proxy.example/${SHOT_1}`)

    // First route fails -> falls back to direct URL while staying in loading state.
    fireEvent.error(img)
    img = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(img.getAttribute('src')).toBe(SHOT_1)
    expect(img.getAttribute('data-state')).toBe('loading')

    // Final route fails -> exits loading into error state with Retry button and keeps thumbnail fallback.
    fireEvent.error(img)
    img = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(img.getAttribute('data-state')).toBe('error')
    expect(document.querySelector('[class*="lightboxThumb"]')).toBeTruthy()
    const status = document.querySelector('[class*="lightboxStatus"]')
    expect(status?.textContent).toContain(en.lightboxLoadFailed)

    const retry = document.querySelector('[class*="lightboxRetry"]') as HTMLButtonElement | null
    expect(retry).toBeTruthy()
    fireEvent.click(retry!)

    img = document.querySelector('[class*="lightboxImg"]') as HTMLImageElement
    expect(img.getAttribute('data-state')).toBe('loading')
    fireEvent.load(img)
    expect(img.getAttribute('data-state')).toBe('ready')
    expect(document.querySelector('[class*="lightboxStatus"]')).toBeNull()
  })
})
