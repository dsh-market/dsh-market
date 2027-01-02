/**
 * The Market settings section: Discover / Favorites / Themes / Installed tabs over the
 * /dsh-market/* host routes, with install/update/uninstall flows and the
 * pending-restart bookkeeping in sessionStorage.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import css from './Market.module.css'
import { api } from './market-data.ts'
import {
  applySponsorSlot,
  armSponsorsApplyOnNextOpen,
  disarmSponsorsApplyOnNextOpen,
  fetchLateSponsorsUpdate,
} from './sponsors-store.ts'
import { Diagnostics } from './Diagnostics.tsx'
import { useMarketState } from './market-state.tsx'
import { useMarketSync } from './market-sync.ts'
import { useMarketInstall } from './market-install.ts'
import { useMarketOperations } from './market-operations.ts'
import { useMarketGroupsBackup } from './market-groups-backup.ts'
import { useMarketRender } from './market-render.tsx'
import { MarketHead } from './MarketHead.tsx'
import { BackupTab, BlockedTab, DiscoverTab, FavoritesTab, MarketGoneNotice, ThemesTab } from './MarketTabs.tsx'
import { InstalledTab } from './InstalledTab.tsx'
import { MarketDialogs } from './MarketDialogs.tsx'
import { ShareDialog } from './ShareDialog.tsx'
import type { MarketSectionProps } from './market-types.ts'

export { GithubRoutedImg, OwnerAvatar, resetThemePreviewCache } from './MarketImages.tsx'
export { resetMarketPortalHost } from './MarketLayout.tsx'
export { MarketLogo } from './MarketLogo.tsx'
export { resetHostCompatibilityCache } from './market-state.tsx'
export type { MarketSectionProps } from './market-types.ts'

/**
 * Tell the Node side the page was opened. The server keeps the first one of
 * each UTC day for the anonymous count and drops the rest; this only avoids
 * repeating the call within a day, so a window left open overnight still
 * reports the next time the page is shown. A failure changes nothing the user
 * can see.
 */
let openedReportedOn = ''
function reportOpened(): void {
  const day = new Date().toISOString().slice(0, 10)
  if (openedReportedOn === day) return
  openedReportedOn = day
  void fetch(api('/dsh-market/telemetry/opened'), { method: 'POST' }).catch(() => {})
}

export function MarketSection(props: MarketSectionProps) {
  useEffect(reportOpened, [])
  const c1 = useMarketState({ props })
  const c2 = useMarketSync({ props, ...c1 })
  const c3 = useMarketInstall({ props, ...c1, ...c2 })
  const c4 = useMarketOperations({ props, ...c1, ...c2, ...c3 })
  const c5 = useMarketGroupsBackup({ props, ...c1, ...c2, ...c3, ...c4 })
  const c6 = useMarketRender({ props, ...c1, ...c2, ...c3, ...c4, ...c5 })
  const c = { props, ...c1, ...c2, ...c3, ...c4, ...c5, ...c6 }
  const [shareOpen, setShareOpen] = useState(false)
  const {
    bodyRef, marketGone, rootRef, setAssignFor, setGroupMenuFor, setInstalledMenuName,
    setPluginMenuUrl, setShowTop, surface, t, tab, themeSnap, themesFullscreen,
  } = c

  // Phase 2 safe-moment sponsor lifecycle (§7.1, §11):
  // - On mount (opening/reopening the market panel), run in `useLayoutEffect`
  //   so any pending sponsor snapshot commits synchronously before paint for
  //   BOTH `bar` and `strip` without triggering a fade-out animation. On
  //   unmount (closing the panel), arm immediate adoption for the next open's
  //   first page-0 response.
  // - While mounted (active session): `strip` ("Recently added") NEVER hot-swaps
  //   (Phase 3 cancelled). Returning to Discover or becoming visible again after
  //   >= 30 minutes triggers one silent `GET /dsh-market/sponsors` check; any
  //   resulting update hot-swaps ONLY the top-right `bar` at a safe moment.
  useLayoutEffect(() => {
    const appliedBar = applySponsorSlot('bar')
    const appliedStrip = applySponsorSlot('strip')
    if (appliedBar || appliedStrip) {
      disarmSponsorsApplyOnNextOpen()
    }
    return () => {
      armSponsorsApplyOnNextOpen()
    }
  }, [])

  const previousTabRef = useRef(tab)
  useEffect(() => {
    const previousTab = previousTabRef.current
    previousTabRef.current = tab
    if (previousTab !== 'discover' && tab === 'discover') {
      void fetchLateSponsorsUpdate()
    }
  }, [tab])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void fetchLateSponsorsUpdate()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => { document.removeEventListener('visibilitychange', onVisibilityChange) }
  }, [])

  return (
    <div
      ref={rootRef}
      className={`${css.root} notranslate`}
      data-dsh-market-root
      data-dsh-market-text-size={c.textSize === 'default' ? undefined : c.textSize}
      data-dsh-market-plugins-tab={surface === 'plugins' ? 'true' : undefined}
      /* Browser page translation is the one reported cause of the blank
         market (#293 by @apdc111, and the same shape in #286 / #241, none of
         which ever reproduced in an untranslated browser). Chrome and Edge
         translate by REPLACING text nodes underneath React's feet; React then
         tries to remove a node its parent no longer has, throws
         NotFoundError, and the whole section unmounts — leaving the panel
         blank, with the export-log button gone too, which is why every
         request for a log from that state came back empty.

         `translate="no"` is scoped to this subtree, so the host page around
         it still translates. The cost is that machine translation stops
         inside the market; that is a fair trade against a page that cannot
         render at all, and the market already ships its own 中文 and English
         rather than relying on the browser for them. `notranslate` is the
         same instruction for engines that predate the attribute. */
      translate="no"
      data-dsh-market-tab={tab}
      data-dsh-market-fullscreen={tab === 'themes' && themesFullscreen ? 'true' : undefined}
    >
      <MarketHead c={c} onShare={() => setShareOpen(true)} />
      <div
        className={css.body}
        ref={bodyRef}
        onScroll={surface === 'plugins' && !themesFullscreen ? undefined : e => {
          const show = e.currentTarget.scrollTop > 400
          setShowTop(prev => (prev === show ? prev : show))
          // Card menus are portaled to document.body and re-pinned to their
          // trigger on every scroll, so nothing here clips them: a trigger
          // scrolled under the sticky header or out of the list drags its
          // menu out over the header and past the panel edge.
          setPluginMenuUrl(null)
          setInstalledMenuName(null)
          setGroupMenuFor(null)
          setAssignFor(null)
        }}
      >
        {/* Everything below reaches the host through the market's own routes;
            with those gone (#962) every control here would fail on click, so
            the body says the one thing that is both true and actionable
            instead of leaving a page of dead buttons. */}
        {marketGone
          ? <MarketGoneNotice c={c} />
          : tab === 'backup'
          ? <BackupTab c={c} />
          : tab === 'discover'
          ? <DiscoverTab c={c} />
          : tab === 'favorites'
            ? <FavoritesTab c={c} />
          : tab === 'themes' && themeSnap !== null
            ? <ThemesTab c={c} />
            : tab === 'diagnostics'
            ? <Diagnostics t={t} />
            : tab === 'blocked'
              ? <BlockedTab c={c} />
            : <InstalledTab c={c} />}
      </div>
      <MarketDialogs c={c} />
      {shareOpen && (
        <ShareDialog
          open
          onClose={() => setShareOpen(false)}
          plugins={c.data?.plugins ?? []}
          installed={c.catalogInstalled}
          repoIdentities={c.repoIdentities}
          repoHints={c.repoHints}
          busy={c.busyUrl !== null}
          doInstall={c.doInstall}
          t={t}
        />
      )}
    </div>
  )
}
