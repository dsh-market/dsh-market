import { useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { hostUpdateBlockedText, offeredUpdateVersion, type Translate } from './market-data.ts'
import type { UpdateNotificationSnapshot } from './update-notifications.ts'
import { UPDATE_CHECK_INTERVAL_HOURS, isUpdateCheckIntervalHours, type UpdateCheckIntervalHours } from '../update-notification-settings.ts'
import { HostSwitch } from './optional-primitives.ts'
import { hostBlockedNotificationNames, notificationNames } from './update-notifications.ts'
import css from './Market.module.css'

/** The same snapshot that drives the sidebar; actions keep their existing owner. */
export function UpdateNotificationsPanel({ snapshot, t, busy, onCheck, onEnabled, onIntervalHours, onAutoUpdate, onUpdate, onOpenHost }: {
  snapshot: UpdateNotificationSnapshot
  t: Translate
  busy: boolean
  onCheck(): Promise<unknown>
  onEnabled(enabled: boolean): Promise<unknown>
  onIntervalHours(intervalHours: UpdateCheckIntervalHours): Promise<unknown>
  onAutoUpdate?: (enabled: boolean) => Promise<unknown>
  onUpdate(name: string, selectedCompatibleVersion: string | null): void
  onOpenHost?: (name: string) => void
}) {
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    setPending(true)
    setFailed(false)
    try { await action() } catch { setFailed(true) } finally { setPending(false) }
  }
  const auto = snapshot.autoUpdate
  const outcome = auto?.lastOutcome
  const outcomeText = outcome === undefined || outcome === null ? null : (
    outcome.status === 'installed' ? t('autoUpdateInstalled')
      : outcome.status === 'restart-required' ? t('autoUpdateRestart')
        : outcome.status === 'deferred' ? t('autoUpdateDeferred')
          : outcome.status === 'stale' ? t('autoUpdateStale')
            : t('autoUpdateFailed')
  ).replace('{0}', outcome.name).replace('{1}', outcome.from ?? '—').replace('{2}', outcome.to)
  const entries = notificationNames(snapshot).map(name => [name, snapshot.updates[name]] as const)
  // These are informational, not actionable reminders or part of the count.
  const waiting = hostBlockedNotificationNames(snapshot).map(name => [name, snapshot.updates[name]] as const)
  // `stale` alone does not mean a check failed: the monitor also raises it when
  // the local inventory changed under the last result (another client installed
  // or removed a plugin), and that path clears no error. Reporting it as
  // "information unavailable" told users a check had failed when nothing had.
  const failedNotice = failed || (snapshot.stale && snapshot.error !== null)
  const changedNotice = !failedNotice && snapshot.stale
  const state = failedNotice ? t('updateChecksFailed')
    : changedNotice ? t('updateChecksChanged')
      : snapshot.checking || pending ? t('updateChecksChecking')
        : snapshot.checkedAt === null ? t('updateChecksPending')
          : entries.length > 0 ? t('updateChecksFound').replace('{0}', String(entries.length))
            : t('updateChecksNone')

  return <details className={css.updateChecks} data-dsh-market-update-checks>
    <summary>{t('updateChecksTitle')} <span className={css.updateChecksSummary}>{state}</span></summary>
    <div className={css.updateChecksControls}>
      {HostSwitch !== null
        ? <span className={css.updateChecksToggle}>
            <HostSwitch checked={snapshot.enabled} disabled={pending} label={t('updateChecksAutomatic')}
              onChange={next => { void run(() => onEnabled(next)) }} />
            <span>{t('updateChecksAutomatic')}</span>
          </span>
        : <label><input type="checkbox" checked={snapshot.enabled} disabled={pending}
            onChange={event => { const next = event.target.checked; void run(() => onEnabled(next)) }} /> {t('updateChecksAutomatic')}</label>}
      {snapshot.intervalHours !== null && <label className={css.updateChecksInterval}>{t('updateChecksInterval')}
        <select aria-label={t('updateChecksInterval')} value={snapshot.intervalHours} disabled={pending}
          onChange={event => {
            const next = Number(event.target.value)
            if (isUpdateCheckIntervalHours(next)) void run(() => onIntervalHours(next))
          }}>
          {UPDATE_CHECK_INTERVAL_HOURS.map(hours => <option key={hours} value={hours}>
            {t(hours < 24 ? 'updateChecksEveryHours' : 'updateChecksEveryDays').replace('{0}', String(hours < 24 ? hours : hours / 24))}
          </option>)}
        </select>
      </label>}
      <Button variant="ghost" size="sm" disabled={pending || snapshot.checking}
        onClick={() => { void run(onCheck) }}>{t('updateChecksNow')}</Button>
    </div>
    <p className={css.updateChecksHint}>{t(snapshot.intervalHours === null ? 'updateChecksLegacyHint' : 'updateChecksHint')}</p>
    {auto !== undefined && onAutoUpdate !== undefined && <>
      <div className={css.updateChecksControls}>
        {HostSwitch !== null
          ? <span className={css.updateChecksToggle}>
              <HostSwitch checked={auto.enabled} disabled={pending} label={t('autoUpdateLabel')}
                onChange={next => { void run(() => onAutoUpdate(next)) }} />
              <span>{t('autoUpdateLabel')}</span>
            </span>
          : <label><input type="checkbox" checked={auto.enabled} disabled={pending}
              onChange={event => { const next = event.target.checked; void run(() => onAutoUpdate(next)) }} /> {t('autoUpdateLabel')}</label>}
      </div>
      <p className={css.updateChecksHint}>{t('autoUpdateHint')}</p>
      {auto.running
        ? <p role="status" className={css.updateChecksHint}>{t('autoUpdateRunning')}</p>
        : auto.pendingRestart && <p role="status" className={css.updateChecksHint}>{t('autoUpdateRestart').replace('{0}', outcome?.name ?? '').replace('{1}', outcome?.to ?? '')}</p>}
      {!auto.running && !auto.pendingRestart && outcomeText !== null && <p role="status" className={css.updateChecksHint}>{outcomeText}</p>}
      {auto.retryAt !== null && <p className={css.updateChecksHint}>{t('autoUpdateRetryAt').replace('{0}', new Date(auto.retryAt).toLocaleString())}</p>}
    </>}
    {(failedNotice || changedNotice) && <p role="status" className={css.updateChecksHint}>{t(failedNotice ? 'updateChecksFailedHint' : 'updateChecksChangedHint')}</p>}
    {snapshot.lastSuccessAt !== null && <p className={css.updateChecksHint}>
      {t('updateChecksLastSuccess').replace('{0}', new Date(snapshot.lastSuccessAt).toLocaleString())}
    </p>}
    {entries.length > 0 && <ul className={css.updateChecksList}>
      {entries.map(([name, status]) => <li key={name}>
        <div className={css.updateChecksPackage}>
          <b>{name}</b>
          <span>{status.version ?? status.current ?? '—'} → {offeredUpdateVersion(status)}</span>
          {status.kind === 'generation' && <span>{t('hostUpdateHint')}</span>}
        </div>
        {status.kind === 'generation'
          ? onOpenHost !== undefined && <Button variant="ghost" size="sm" onClick={() => onOpenHost(name)}>{t('updateChecksOpenHost')}</Button>
          : <Button variant="ghost" size="sm" disabled={busy || snapshot.disabled.includes(name)}
              onClick={() => onUpdate(name, status.compatibleVersion ?? null)}>{t(status.restoreRequired ? 'restoreOnline' : 'update')}</Button>}
      </li>)}
    </ul>}
    {waiting.length > 0 && <ul className={css.updateChecksList}>
      {waiting.map(([name, status]) => <li key={name}><div className={css.updateChecksPackage}>
        <b>{name}</b>
        <span>{hostUpdateBlockedText(status.hostUpdateBlocked!, t)}</span>
      </div></li>)}
    </ul>}
  </details>
}
