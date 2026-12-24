/**
 * An optional, explicit model read of the update notes shown in the dialog.
 *
 * Opening the notes never calls a model. The person chooses once per click,
 * sees what is sent, and may leave the original notes untouched. The reply is
 * advice about text only: it cannot install an update or change its eligibility.
 */
import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { api } from './market-data.ts'
import { readMarketJson } from './client-version.ts'
import { openModelSettings } from './model-settings.ts'
import { UPDATE_REVIEW_MAX_NOTES_CHARS, updateReviewNotesText } from '../update-review-notes.ts'
import type {
  UpdateReview as UpdateReviewResult,
  UpdateReviewCategory,
  UpdateReviewErrorCode,
  UpdateReviewImportance,
  UpdateReviewPoint,
  UpdateReviewVerdict,
} from '../update-review.ts'
import type { ResolvedNotes } from './MarketNotes.tsx'

type ReviewLang = 'zh' | 'en' | 'ja' | 'ru'
type ClientErrorCode = UpdateReviewErrorCode | 'stale-server' | 'bad-reply' | 'network' | 'update-changed' | 'unknown'

type State =
  | { phase: 'idle' }
  | { phase: 'loading'; key: string }
  | { phase: 'done'; key: string; review: UpdateReviewResult }
  | { phase: 'error'; key: string; code: ClientErrorCode }

const SERVER_ERROR_CODES: readonly ClientErrorCode[] = [
  'no-model', 'notes-unavailable', 'notes-too-long', 'not-eligible', 'up-to-date',
  'model-failed', 'timeout', 'invalid-output', 'stale-server', 'bad-reply',
]
const VERDICTS: readonly UpdateReviewVerdict[] = ['no-concerns', 'attention', 'hold', 'unknown']
const CATEGORIES: readonly UpdateReviewCategory[] = ['breaking', 'compatibility', 'security', 'behavior', 'other']
const IMPORTANCES: readonly UpdateReviewImportance[] = ['high', 'medium', 'low']
const NO_RETRY = new Set<ClientErrorCode>(['notes-unavailable', 'notes-too-long', 'not-eligible', 'up-to-date', 'update-changed'])

const VERDICT_KEYS: Record<UpdateReviewVerdict, string> = {
  'no-concerns': 'updateReviewVerdictNoConcerns',
  attention: 'updateReviewVerdictAttention',
  hold: 'updateReviewVerdictHold',
  unknown: 'updateReviewVerdictUnknown',
}
const CATEGORY_KEYS: Record<UpdateReviewCategory, string> = {
  breaking: 'updateReviewCategoryBreaking',
  compatibility: 'updateReviewCategoryCompatibility',
  security: 'updateReviewCategorySecurity',
  behavior: 'updateReviewCategoryBehavior',
  other: 'updateReviewCategoryOther',
}
const IMPORTANCE_KEYS: Record<UpdateReviewImportance, string> = {
  high: 'updateReviewImportanceHigh',
  medium: 'updateReviewImportanceMedium',
  low: 'updateReviewImportanceLow',
}
const ERROR_KEYS: Record<ClientErrorCode, string> = {
  'no-model': 'updateReviewNoModel',
  'notes-unavailable': 'updateReviewErrNotesUnavailable',
  'notes-too-long': 'updateReviewErrNotesTooLong',
  'not-eligible': 'updateReviewErrNotEligible',
  'up-to-date': 'updateReviewErrUpToDate',
  'model-failed': 'updateReviewErrModelFailed',
  timeout: 'updateReviewErrTimeout',
  'invalid-output': 'updateReviewErrInvalidOutput',
  'stale-server': 'updateReviewErrStaleServer',
  'bad-reply': 'updateReviewErrBadReply',
  network: 'updateReviewErrNetwork',
  'update-changed': 'updateReviewErrChanged',
  unknown: 'updateReviewErrUnknown',
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A malformed model reply is not rendered optimistically; the UI treats it as a failed review. */
function readReview(value: unknown): UpdateReviewResult | null {
  if (!isRecord(value) || !Array.isArray(value.points) || value.points.length > 5) return null
  if (typeof value.verdict !== 'string' || !(VERDICTS as readonly string[]).includes(value.verdict)) return null
  if (typeof value.summary !== 'string' || value.summary.trim() === '') return null
  const points: UpdateReviewPoint[] = []
  for (const raw of value.points) {
    if (!isRecord(raw)) return null
    if (typeof raw.category !== 'string' || !(CATEGORIES as readonly string[]).includes(raw.category)) return null
    if (typeof raw.importance !== 'string' || !(IMPORTANCES as readonly string[]).includes(raw.importance)) return null
    if (typeof raw.text !== 'string' || raw.text.trim() === '') return null
    if (raw.quote !== undefined && (typeof raw.quote !== 'string' || raw.quote.trim() === '')) return null
    points.push({
      category: raw.category as UpdateReviewCategory,
      importance: raw.importance as UpdateReviewImportance,
      text: raw.text,
      ...(raw.quote === undefined ? {} : { quote: raw.quote }),
    })
  }
  return { verdict: value.verdict as UpdateReviewVerdict, summary: value.summary, points }
}

function errorCodeOf(code: unknown, status: number): ClientErrorCode {
  if (typeof code === 'string' && (SERVER_ERROR_CODES as readonly string[]).includes(code)) return code as ClientErrorCode
  if (status === 404 || status === 405) return 'stale-server'
  return 'unknown'
}

export function UpdateReview({ notes, name, current, target, lang, t }: {
  notes: ResolvedNotes
  name: string
  current: string | null
  target: string | null
  lang: ReviewLang
  t: (key: string) => string
}) {
  const notesText = updateReviewNotesText(notes)
  // Include the notes text so a refreshed body for the same versions cannot reuse an old review.
  const reviewKey = JSON.stringify([name, current, target, lang, notesText])
  const [state, setState] = useState<State>({ phase: 'idle' })
  const [setupFailed, setSetupFailed] = useState(false)
  const seq = useRef(0)
  const setupSeq = useRef(0)
  const active = useRef<{ key: string; id: number; controller: AbortController } | null>(null)

  useEffect(() => {
    // A different plugin, version, language or notes body is a different question.
    seq.current += 1
    setupSeq.current += 1
    active.current?.controller.abort()
    active.current = null
    setSetupFailed(false)
    setState(old => old.phase === 'idle' ? old : { phase: 'idle' })
    return () => {
      seq.current += 1
      setupSeq.current += 1
      active.current?.controller.abort()
      active.current = null
    }
  }, [reviewKey])

  const visible: State = state.phase !== 'idle' && state.key !== reviewKey ? { phase: 'idle' } : state
  const accessible = notesText !== '' && current !== null && target !== null
  const tooLong = notesText.length > UPDATE_REVIEW_MAX_NOTES_CHARS

  const run = () => {
    if (!accessible || tooLong || current === null || target === null) return
    if (active.current !== null && active.current.key === reviewKey) return
    active.current?.controller.abort()
    setupSeq.current += 1
    const id = ++seq.current
    const controller = new AbortController()
    active.current = { key: reviewKey, id, controller }
    setSetupFailed(false)
    setState({ phase: 'loading', key: reviewKey })
    const isCurrent = () => seq.current === id && !controller.signal.aborted
    const settle = (next: State) => {
      if (!isCurrent()) return
      active.current = null
      setState(next)
    }
    void (async () => {
      let response: Response
      try {
        response = await fetch(api('/dsh-market/update-review'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, lang }),
          signal: controller.signal,
        })
      } catch {
        if (isCurrent()) settle({ phase: 'error', key: reviewKey, code: 'network' })
        return
      }
      if (!isCurrent()) return
      const reply = await readMarketJson<{
        review?: unknown; name?: unknown; current?: unknown; target?: unknown; cached?: unknown
      }>(response)
      if (!isCurrent()) return
      const body: Record<string, unknown> = isRecord(reply.body) ? reply.body : {}
      if (!reply.ok) {
        settle({ phase: 'error', key: reviewKey, code: errorCodeOf(body.code, reply.status) })
        return
      }
      const review = readReview(body.review)
      if (review === null) {
        settle({ phase: 'error', key: reviewKey, code: 'invalid-output' })
        return
      }
      if (body.name !== name || body.current !== current || body.target !== target) {
        settle({ phase: 'error', key: reviewKey, code: 'update-changed' })
        return
      }
      settle({ phase: 'done', key: reviewKey, review })
    })()
  }

  const setup = () => {
    const id = ++setupSeq.current
    setSetupFailed(false)
    void openModelSettings().then(ok => {
      if (!ok && setupSeq.current === id) setSetupFailed(true)
    }).catch(() => {
      if (setupSeq.current === id) setSetupFailed(true)
    })
  }

  if (!accessible) return null

  return (
    <section className={css.updateReviewBlock} aria-labelledby="dshm-update-review-title" data-dshm-update-review={visible.phase}>
      <h3 id="dshm-update-review-title" className={css.updateReviewTitle}>{t('updateReviewTitle')}</h3>
      {visible.phase === 'idle' && (tooLong
        ? <p className={css.updateReviewText}>{t('updateReviewErrNotesTooLong')}</p>
        : (
          <>
            <p className={css.updateReviewText}>{t('updateReviewIntro')}</p>
            <div className={css.updateReviewActions}>
              <Button size="sm" variant="outline" onClick={run}>{t('updateReviewAction')}</Button>
            </div>
          </>
        ))}
      {visible.phase === 'loading' && (
        <p className={css.updateReviewStatus} role="status">{t('updateReviewLoading')}</p>
      )}
      {visible.phase === 'done' && (
        <div className={css.updateReviewResult} aria-live="polite">
          <div className={css.updateReviewVerdictRow}>
            <span className={css.updateReviewVerdict} data-verdict={visible.review.verdict}>
              {t(VERDICT_KEYS[visible.review.verdict])}
            </span>
          </div>
          <p className={css.updateReviewSummary}>{visible.review.summary}</p>
          {visible.review.points.length > 0 && (
            <ul className={css.updateReviewPoints}>
              {visible.review.points.map((point, index) => (
                <li key={index} className={css.updateReviewPoint}>
                  <div className={css.updateReviewPointMeta}>
                    <span className={css.updateReviewPointCategory}>{t(CATEGORY_KEYS[point.category])}</span>
                    <span>{t(IMPORTANCE_KEYS[point.importance])}</span>
                  </div>
                  <p className={css.updateReviewPointText}>{point.text}</p>
                  {point.quote !== undefined && (
                    <div className={css.updateReviewQuote}>
                      <span className={css.updateReviewQuoteLabel}>{t('updateReviewQuoteLabel')}</span>
                      <blockquote>{point.quote}</blockquote>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className={css.updateReviewDisclaimer} role="note">{t('updateReviewDisclaimer')}</p>
        </div>
      )}
      {visible.phase === 'error' && (
        <div className={css.updateReviewError} role="alert">
          <p className={css.updateReviewErrorText}>{t(ERROR_KEYS[visible.code])}</p>
          {visible.code === 'no-model' && (
            <>
              <div className={css.updateReviewErrorActions}>
                <Button size="sm" variant="primary" onClick={setup}>{t('recSetupModel')}</Button>
                <Button size="sm" variant="outline" onClick={run}>{t('recRetry')}</Button>
              </div>
              {setupFailed && <p className={css.updateReviewSetupManual}>{t('updateReviewSetupManual')}</p>}
            </>
          )}
          {visible.code !== 'no-model' && !NO_RETRY.has(visible.code) && (
            <div className={css.updateReviewErrorActions}>
              <Button size="sm" variant="outline" onClick={run}>{t('recRetry')}</Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
