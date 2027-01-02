import { useMemo, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { IconCheckOutline16, IconCopyOutline16 } from './icons.ts'
import {
  api, isInstalled, pluginName,
  type InstalledMap, type InstalledRepoHints, type InstalledRepoIdentities, type RegistryPlugin, type Translate,
} from './market-data.ts'
import type { InstallOutcome } from './market-install.ts'

type ShareMode = 'send' | 'receive'
type InstallProgress = { done: number; total: number; current: string } | null
type InstallStop = { plugin: RegistryPlugin; outcome: Exclude<InstallOutcome, 'done'>; done: number; total: number } | null
const SHARE_PLUGIN_LIMIT = 32

type Props = {
  open: boolean
  onClose: () => void
  plugins: RegistryPlugin[]
  installed: InstalledMap
  repoIdentities: InstalledRepoIdentities
  repoHints: InstalledRepoHints
  busy: boolean
  doInstall: (plugin: RegistryPlugin) => Promise<InstallOutcome>
  t: Translate
}

/** Keep the server's specific reason, but always end with a next step. */
function shareErrorText(t: Translate, code: unknown): string {
  switch (code) {
    case 'share-empty': return `${t('shareErrEmpty')}${t('shareErrNext')}`
    case 'share-too-many': return `${t('shareErrTooMany')}${t('shareErrNext')}`
    case 'share-too-long': return `${t('shareErrTooLong')}${t('shareErrNext')}`
    case 'share-damaged': return `${t('shareErrDamaged')}${t('shareErrNext')}`
    case 'share-unsupported': return `${t('shareErrUnsupported')}${t('shareErrNext')}`
    case 'share-missing': return `${t('shareErrMissing')}${t('shareErrNext')}`
    case 'share-invalid-list': return `${t('shareErrDamaged')}${t('shareErrNext')}`
    default: return t('shareFailed')
  }
}

function readCode(body: unknown): unknown {
  return typeof body === 'object' && body !== null && 'code' in body ? (body as { code?: unknown }).code : undefined
}

export function ShareDialog(props: Props) {
  const { open, onClose, plugins, installed, repoIdentities, repoHints, busy, doInstall, t } = props
  const [mode, setMode] = useState<ShareMode>('send')

  // Only public catalog plugins the user has installed. Private sources never
  // travel in a code: whoever opens it might not be able to reach them.
  const shareable = useMemo(
    () => plugins
      .filter(plugin => plugin.source === undefined
        && isInstalled(plugin, installed, repoIdentities, plugins, repoHints))
      .sort((a, b) => pluginName(a.name, a.npm).localeCompare(pluginName(b.name, b.npm))),
    [plugins, installed, repoIdentities, repoHints],
  )

  const [selected, setSelected] = useState<Set<string>>(() => new Set(shareable.slice(0, SHARE_PLUGIN_LIMIT).map(plugin => plugin.url)))
  const [code, setCode] = useState('')
  const [generating, setGenerating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const [codeInput, setCodeInput] = useState('')
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState<string | null>(null)
  const [resolved, setResolved] = useState<RegistryPlugin[] | null>(null)
  const [missing, setMissing] = useState(0)

  const [installBusy, setInstallBusy] = useState(false)
  const [installProgress, setInstallProgress] = useState<InstallProgress>(null)
  const [installNotice, setInstallNotice] = useState<string | null>(null)
  const [installStop, setInstallStop] = useState<InstallStop>(null)
  const [locallyDone, setLocallyDone] = useState<Set<string>>(() => new Set())

  const selectedUrls = shareable.filter(plugin => selected.has(plugin.url)).map(plugin => plugin.url)
  const selectableCount = Math.min(shareable.length, SHARE_PLUGIN_LIMIT)
  const allSelected = selectableCount > 0 && selectedUrls.length === selectableCount
  const isHere = (plugin: RegistryPlugin) => locallyDone.has(plugin.url)
    || isInstalled(plugin, installed, repoIdentities, plugins, repoHints)
  const pending = (resolved ?? []).filter(plugin => !isHere(plugin))

  const clearGenerated = () => {
    setCode('')
    setCreateError(null)
    setCopied(false)
  }

  const toggle = (url: string) => {
    clearGenerated()
    if (!selected.has(url) && selected.size >= SHARE_PLUGIN_LIMIT) {
      setCreateError(t('shareErrTooMany'))
      return
    }
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(url)) next.delete(url)
      else next.add(url)
      return next
    })
  }

  const toggleAll = () => {
    clearGenerated()
    if (allSelected) {
      setSelected(new Set())
      return
    }
    const chosen = shareable.slice(0, SHARE_PLUGIN_LIMIT).map(plugin => plugin.url)
    setSelected(new Set(chosen))
    if (chosen.length < shareable.length) setCreateError(t('shareErrTooMany'))
  }

  const generate = () => {
    if (selectedUrls.length === 0) {
      setCreateError(t('sharePickOne'))
      return
    }
    setGenerating(true)
    clearGenerated()
    fetch(api('/dsh-market/share'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'create', urls: selectedUrls }),
    })
      .then(async response => {
        const body: unknown = await response.json().catch(() => null)
        if (!response.ok || typeof body !== 'object' || body === null
          || (body as { ok?: unknown }).ok !== true
          || typeof (body as { code?: unknown }).code !== 'string') {
          throw { shareCode: readCode(body) }
        }
        setCode((body as { code: string }).code)
      })
      .catch((error: unknown) => {
        const failureCode = typeof error === 'object' && error !== null && 'shareCode' in error
          ? (error as { shareCode?: unknown }).shareCode : undefined
        setCreateError(shareErrorText(t, failureCode))
      })
      .finally(() => setGenerating(false))
  }

  const copy = () => {
    if (code === '') return
    const done = () => { setCopied(true); setTimeout(() => setCopied(false), 1600) }
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(code).then(done).catch(() => {
        if (fallbackCopy(code)) done()
        else setCreateError(t('shareCopyFailed'))
      })
    } else if (fallbackCopy(code)) done()
    else setCreateError(t('shareCopyFailed'))
  }

  const changeCode = (value: string) => {
    setCodeInput(value)
    setResolveError(null)
    setResolved(null)
    setMissing(0)
    setInstallNotice(null)
    setInstallStop(null)
    setLocallyDone(new Set())
  }

  const resolve = () => {
    if (codeInput.trim() === '') {
      setResolveError(t('shareErrEmptyInput'))
      return
    }
    setResolving(true)
    setResolveError(null)
    setResolved(null)
    setMissing(0)
    setInstallNotice(null)
    setInstallStop(null)
    setLocallyDone(new Set())
    fetch(api('/dsh-market/share'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resolve', code: codeInput }),
    })
      .then(async response => {
        const body: unknown = await response.json().catch(() => null)
        if (!response.ok || typeof body !== 'object' || body === null
          || (body as { ok?: unknown }).ok !== true
          || !Array.isArray((body as { plugins?: unknown }).plugins)) {
          throw { shareCode: readCode(body) }
        }
        const result = body as { plugins: RegistryPlugin[]; missing?: unknown }
        setResolved(result.plugins)
        setMissing(typeof result.missing === 'number' ? result.missing : 0)
      })
      .catch((error: unknown) => {
        const failureCode = typeof error === 'object' && error !== null && 'shareCode' in error
          ? (error as { shareCode?: unknown }).shareCode : undefined
        setResolveError(shareErrorText(t, failureCode))
      })
      .finally(() => setResolving(false))
  }

  /** Install in order, stopping at the first request that needs the user or a refresh. */
  const installMany = async (list: RegistryPlugin[]) => {
    if (installBusy || list.length === 0) return
    setInstallBusy(true)
    setInstallNotice(null)
    setInstallStop(null)
    let done = 0
    const total = list.length
    for (const plugin of list) {
      setInstallProgress({ done, total, current: pluginName(plugin.name, plugin.npm) })
      let outcome: InstallOutcome
      try {
        outcome = await doInstall(plugin)
      } catch {
        outcome = 'stopped'
      }
      if (outcome === 'done' || outcome === 'refresh') {
        done += 1
        setLocallyDone(prev => {
          const next = new Set(prev)
          next.add(plugin.url)
          return next
        })
        if (outcome === 'done') continue
      }
      setInstallStop({ plugin, outcome, done, total })
      setInstallProgress(null)
      setInstallBusy(false)
      return
    }
    setInstallProgress(null)
    setInstallNotice(t('shareInstallDone').replace('{0}', String(done)))
    setInstallBusy(false)
  }

  const resultCount = resolved?.length ?? 0
  const foundAllRendered = resolved !== null && resolved.length === 0 && missing > 0
  const installLocked = installBusy || busy
  const stoppedQueued = installStop?.outcome === 'queued'
  const stoppedRemaining = installStop
    ? installStop.outcome === 'refresh'
      ? Math.max(0, installStop.total - installStop.done)
      : Math.max(0, installStop.total - installStop.done - 1)
    : 0
  const stoppedRefresh = installStop?.outcome === 'refresh'
  const requestClose = () => { if (!installBusy) onClose() }

  return (
    <Modal
      open={open}
      onClose={requestClose}
      title={t('shareTitle')}
      footer={<Button variant="ghost" onClick={requestClose} disabled={installBusy}>{t('shareClose')}</Button>}
    >
      <div className={css.shareDialog}>
        <div className={css.shareTabs} role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'send'} className={`${css.shareTab} ${mode === 'send' ? css.shareTabOn : ''}`} onClick={() => setMode('send')}>
            {t('shareSendTab')}
          </button>
          <button type="button" role="tab" aria-selected={mode === 'receive'} className={`${css.shareTab} ${mode === 'receive' ? css.shareTabOn : ''}`} onClick={() => setMode('receive')}>
            {t('shareReceiveTab')}
          </button>
        </div>

        {mode === 'send' ? (
          <>
            <p className={css.shareHint}>{t('shareSendDesc')}</p>
            {shareable.length === 0 ? (
              <p className={css.shareMuted}>{t('shareCandidatesEmpty')}</p>
            ) : (
              <>
                <label className={`${css.groupAddPick} ${css.shareAll}`}>
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={generating} />
                  <span className={css.nm}>{t('shareSelectAll')}</span>
                </label>
                <p className={css.shareMuted} role="status">
                  {t('shareSelected').replace('{0}', String(selectedUrls.length)).replace('{1}', String(SHARE_PLUGIN_LIMIT))}
                </p>
                <div className={css.shareList}>
                  {shareable.map(plugin => (
                    <label key={plugin.url} className={css.groupAddPick}>
                      <input type="checkbox" checked={selected.has(plugin.url)} onChange={() => toggle(plugin.url)} disabled={generating} />
                      <span className={css.nm}>{pluginName(plugin.name, plugin.npm)}</span>
                    </label>
                  ))}
                </div>
                <div className={css.shareActions}>
                  <Button variant="primary" onClick={generate} disabled={generating || selectedUrls.length === 0}>
                    {generating ? t('shareGenerating') : t('shareGenerate')}
                  </Button>
                </div>
              </>
            )}
            {createError !== null && <p className={css.shareError}>{createError}</p>}
            {code !== '' && (
              <>
                <p className={css.shareHint}>{t('shareCodeHint')}</p>
                <textarea className={css.shareCode} readOnly value={code} rows={4} onFocus={event => event.currentTarget.select()} aria-label={t('shareCodeLabel')} />
                <div className={css.shareActions}>
                  <Button variant="outline" onClick={copy}>
                    {copied ? <IconCheckOutline16 /> : <IconCopyOutline16 />}
                    {copied ? t('shareCopied') : t('shareCopy')}
                  </Button>
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <p className={css.shareHint}>{t('shareReceiveDesc')}</p>
            <label className={css.shareLabel} htmlFor="dshm-share-code-input">{t('shareCodeLabel')}</label>
            <textarea
              id="dshm-share-code-input"
              className={css.shareCode}
              value={codeInput}
              rows={4}
              placeholder={t('shareCodePlaceholder')}
              onChange={event => changeCode(event.target.value)}
              disabled={resolving || installBusy}
            />
            <div className={css.shareActions}>
              <Button variant="primary" onClick={resolve} disabled={resolving || installBusy || codeInput.trim() === ''}>
                {resolving ? t('shareResolving') : t('shareResolve')}
              </Button>
            </div>
            {resolveError !== null && <p className={css.shareError}>{resolveError}</p>}

            {resolved !== null && (
              <div className={css.shareResult}>
                {foundAllRendered ? (
                  <p className={css.shareMuted}>{t('shareAllMissing')}</p>
                ) : (
                  <>
                    <p className={css.shareResultTitle}>{t('shareResultTitle').replace('{0}', String(resultCount))}</p>
                    {missing > 0 && <p className={css.shareMuted}>{t('shareMissing').replace('{0}', String(missing))}</p>}
                    <div className={css.shareList}>
                      {resolved.map(plugin => {
                        const here = isHere(plugin)
                        return (
                          <div key={plugin.url} className={css.shareResultRow}>
                            <span className={css.shareResultName}>{pluginName(plugin.name, plugin.npm)}</span>
                            {here ? (
                              <span className={css.shareHere}>{t('shareAlreadyInstalled')}</span>
                            ) : (
                              <Button variant="outline" onClick={() => void installMany([plugin])} disabled={installLocked}>
                                {t('install')}
                              </Button>
                            )}
                          </div>
                        )
                      })}
                    </div>
                    {pending.length > 0 && (
                      <div className={css.shareActions}>
                        <Button variant="primary" onClick={() => void installMany(pending)} disabled={installLocked}>
                          {t('shareInstallAll').replace('{0}', String(pending.length))}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {installProgress !== null && (
              <p className={css.shareMuted} role="status">
                {t('shareInstalling').replace('{0}', String(installProgress.done)).replace('{1}', String(installProgress.total)).replace('{2}', installProgress.current)}
              </p>
            )}
            {installNotice !== null && <p className={css.shareSuccess} role="status">{installNotice}</p>}
            {installStop !== null && (
              stoppedRefresh ? (
                <p className={css.shareSuccess} role="status">
                  {t(stoppedRemaining > 0 ? 'shareInstallRefresh' : 'shareInstallRefreshSingle')
                    .replace('{0}', pluginName(installStop.plugin.name, installStop.plugin.npm))
                    .replace('{1}', String(stoppedRemaining))}
                </p>
              ) : (
                <p className={css.shareError} role="status">
                  {t(stoppedQueued ? 'shareInstallQueued' : 'shareInstallStopped')
                    .replace('{0}', pluginName(installStop.plugin.name, installStop.plugin.npm))
                    .replace('{1}', String(stoppedRemaining))}
                </p>
              )
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

/** Clipboard API can be unavailable on a plain-HTTP local page. */
function fallbackCopy(text: string): boolean {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}
