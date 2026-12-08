/**
 * Native DSH Action Card body for `dsh_market_install_plugin`
 * (`@deepseek-ai/dsh-client-ui-action-cards`, dsh 0.2.2+ / 0.2.3-alpha).
 *
 * Renders inside the host's shared action-card frame directly below an
 * assistant answer: shows the host-rendered summary, the package identifier,
 * persistent installation state, and plain Install / Not now controls.
 */

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { localizeBilingual, type Translate } from './market-data.ts'
import type { HostNavigationStore } from './host-navigation.ts'

export const MARKET_INSTALL_ACTION = 'dsh_market_install_plugin'

export interface ActionCardProposalView {
  readonly cardId: string
  readonly turn: number
  readonly action: string
  readonly title: string
  readonly brief: string
  readonly details: Readonly<Record<string, unknown>>
}

export interface ActionCardDecisionView {
  readonly cardId: string
  readonly action: string
  readonly phase: string
  readonly data?: Readonly<Record<string, unknown>>
}

export type ActionCardActionResult =
  | { readonly status: 'accepted' }
  | { readonly status: 'settled'; readonly decision: ActionCardDecisionView }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'unconfirmed'; readonly reason: string }

export interface ActionCardBodyProps {
  readonly proposal: ActionCardProposalView
  readonly decision: ActionCardDecisionView | undefined
  readonly sessionId: string
  readonly summary: ReactNode
  readonly fallback: ReactNode
  readonly act: (verb: string, payload?: Readonly<Record<string, unknown>>) => Promise<ActionCardActionResult | undefined>
  readonly t: Translate
}

export interface ClientActionCardsRegistry {
  register(descriptor: {
    readonly action: string
    readonly locale: string
    readonly Body: (props: ActionCardBodyProps) => ReactNode
  }): () => void
}

function parseDetails(raw: Readonly<Record<string, unknown>> | undefined): { name: string; reason?: string } | null {
  if (raw === undefined || raw === null || typeof raw !== 'object') return null
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name === '' || name.length > 214) return null
  const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : undefined
  return { name, ...(reason === undefined ? {} : { reason }) }
}

const OPEN_PHASES = new Set(['failed', 'unconfirmed'])

export function MarketActionCardBody(props: ActionCardBodyProps & { navigation?: HostNavigationStore; lang?: string }): ReactNode {
  const { proposal, decision, summary, fallback, act, t, navigation, lang = 'zh' } = props
  const details = parseDetails(proposal.details)
  const [pending, setPending] = useState<'install' | 'dismiss' | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [hostNav, setHostNav] = useState(() => navigation?.get())

  useEffect(() => {
    if (navigation === undefined) {
      setHostNav(undefined)
      return
    }
    setHostNav(navigation.get())
    return navigation.subscribe(() => { setHostNav(navigation.get()) })
  }, [navigation])

  useEffect(() => {
    setRefusal(null)
  }, [decision?.phase])

  const run = useCallback(async (verb: 'install' | 'dismiss') => {
    setPending(verb)
    setRefusal(null)
    try {
      const result = await act(verb)
      if (result === undefined) {
        setRefusal(t('actionCardUnavailable'))
      } else if (result.status === 'refused') {
        setRefusal(result.reason === 'not-in-catalog'
          ? t('actionCardNotInCatalog')
          : result.reason === 'access-denied'
            ? t('actionCardAccessDenied')
            : t('actionCardUnavailable'))
      } else if (result.status === 'unconfirmed') {
        setRefusal(t('actionCardUnconfirmed'))
      }
    } catch {
      setRefusal(t('actionCardUnavailable'))
    } finally {
      setPending(null)
    }
  }, [act, t])

  if (details === null) return fallback

  const phase = decision?.phase
  const data = decision?.data ?? {}
  const resolvedName = typeof data.name === 'string' && data.name !== '' ? data.name : details.name
  const restartRequired = data.restartRequired === true
  const rawFailedDetail = typeof data.error === 'string' && data.error.trim() !== '' ? data.error.trim() : null
  const lowerLang = lang.toLowerCase()
  const bilingualLang: 'zh' | 'en' = lowerLang.startsWith('zh') ? 'zh' : 'en'
  const failedDetail = rawFailedDetail !== null ? localizeBilingual(rawFailedDetail, bilingualLang) : null
  const sep = lowerLang.startsWith('zh') || lowerLang.startsWith('ja') ? '：' : ': '

  const canAct = phase === undefined || OPEN_PHASES.has(phase)
  const isInstalling = pending === 'install' || phase === 'installing'
  const isInstalled = phase === 'installed' || phase === 'already-installed'

  let statusText: string | null = null
  if (phase === 'installed') {
    statusText = restartRequired ? t('actionCardRestartRequired') : t('actionCardInstalled')
  } else if (phase === 'already-installed') {
    statusText = t('actionCardAlreadyInstalled')
  } else if (phase === 'dismissed') {
    statusText = t('actionCardDismissed')
  } else if (phase === 'failed') {
    statusText = failedDetail !== null ? `${t('actionCardFailed')}${sep}${failedDetail}` : t('actionCardFailed')
  } else if (phase === 'unconfirmed') {
    statusText = t('actionCardUnconfirmed')
  }

  const displayedStatus = (canAct ? refusal : null) ?? statusText

  return (
    <div className={css.actionCardBody}>
      {summary}
      <div className={css.actionCardMeta}>
        <code className={css.actionCardPkg}>{resolvedName}</code>
        {details.reason !== undefined && <span className={css.actionCardReason}>{details.reason}</span>}
      </div>
      <div className={css.actionCardFooter}>
        <span className={css.actionCardScope}>{t('actionCardSource')}</span>
        <div className={css.actionCardActions}>
          {canAct && (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={pending !== null || isInstalling}
                onClick={() => { void run('dismiss') }}
              >{t('actionCardDismiss')}</Button>
              <Button
                variant="primary"
                size="sm"
                disabled={pending !== null || isInstalling}
                onClick={() => { void run('install') }}
              >{isInstalling ? t('actionCardInstalling') : phase === 'failed' ? t('actionCardRetry') : t('actionCardInstall')}</Button>
            </>
          )}
          {!canAct && isInstalling && (
            <Button variant="primary" size="sm" disabled>{t('actionCardInstalling')}</Button>
          )}
          {isInstalled && hostNav !== undefined && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => { hostNav.openBundle(resolvedName) }}
            >{t('openInHostPage')}</Button>
          )}
        </div>
      </div>
      {displayedStatus !== null && (
        <div className={css.actionCardStatus} role="status">
          {displayedStatus}
        </div>
      )}
    </div>
  )
}
