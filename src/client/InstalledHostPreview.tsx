/**
 * Dialog: preview installed plugins against a chosen DSH version (#1451).
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { IconChevronDownOutline14, IconChevronRightOutline14 } from './icons.ts'
import {
  defaultHostPreviewTarget,
  groupHostPreviewVersions,
  incompatibleUpdateKind,
  incompatibleUpdateSummary,
  splitHostPreviewVersions,
  type IncompatibleUpdateKind,
} from '../host-preview-versions.ts'
import { HOVER_TIP_DELAY_MS } from './MarketCardParts.tsx'
import { heldUpdateBeside } from './market-helpers.ts'
import { api, type HostCompatibility, type Translate } from './market-data.ts'

type HostVersionsReply = { current: string | null; versions: string[]; registryReached?: boolean }
type PreviewPlugin = HostCompatibility & {
  installedVersion: string | null
  updateChecked?: boolean
  updateVersion: string | null
  afterUpdate: HostCompatibility | null
  heldUpdate?: { latest: string; until: string; estimated?: true } | null
}
type PreviewReply = {
  currentHostVersion: string | null
  targetHostVersion: string
  plugins: Record<string, PreviewPlugin>
}

type PreviewTone = 'bad' | 'unknown' | 'ok'

function bucketLabel(item: HostCompatibility, t: Translate): string {
  if (item.status === 'incompatible') {
    return item.requirement !== null
      ? t('hostPreviewRequirement').replace('{0}', item.requirement)
      : t('hostPreviewIncompatible')
  }
  if (item.basis === 'undeclared') return t('hostPreviewUndeclared')
  if (item.basis === 'unavailable') return t('hostPreviewUnavailable')
  return item.requirement !== null
    ? t('hostPreviewRequirement').replace('{0}', item.requirement)
    : t('hostPreviewUnknown')
}

function VersionPick({
  version,
  selected,
  onPick,
}: {
  version: string
  selected: boolean
  onPick: (version: string) => void
}) {
  return (
    <button
      type="button"
      className={selected ? `${css.hostPreviewPick} ${css.hostPreviewPickOn}` : css.hostPreviewPick}
      aria-pressed={selected}
      onClick={() => onPick(version)}
    >
      {version}
    </button>
  )
}

function sectionClass(tone: PreviewTone): string {
  if (tone === 'bad') return `${css.hostPreviewSection} ${css.hostPreviewSectionBad}`
  if (tone === 'unknown') return `${css.hostPreviewSection} ${css.hostPreviewSectionUnknown}`
  return `${css.hostPreviewSection} ${css.hostPreviewSectionOk}`
}

function titleClass(tone: PreviewTone): string {
  if (tone === 'bad') return `${css.collapseTitle} ${css.hostPreviewTitleBad}`
  if (tone === 'unknown') return `${css.collapseTitle} ${css.hostPreviewTitleUnknown}`
  return `${css.collapseTitle} ${css.hostPreviewTitleOk}`
}

function rowClass(tone: PreviewTone): string {
  if (tone === 'bad') return `${css.hostPreviewRow} ${css.hostPreviewRowBad}`
  if (tone === 'unknown') return `${css.hostPreviewRow} ${css.hostPreviewRowUnknown}`
  return `${css.hostPreviewRow} ${css.hostPreviewRowOk}`
}

function nameClass(tone: PreviewTone): string {
  if (tone === 'bad') return `${css.hostPreviewName} ${css.hostPreviewNameBad}`
  if (tone === 'unknown') return `${css.hostPreviewName} ${css.hostPreviewNameUnknown}`
  return `${css.hostPreviewName} ${css.hostPreviewNameOk}`
}

function incompatibleUpdateLabel(kind: IncompatibleUpdateKind, t: Translate): string {
  if (kind === 'fix') return t('hostPreviewFixYes')
  if (kind === 'fix-held') return t('hostPreviewFixHeld')
  if (kind === 'still-bad') return t('hostPreviewFixStillBad')
  if (kind === 'update-unknown') return t('hostPreviewFixUnsure')
  if (kind === 'no-update') return t('hostPreviewFixNo')
  return t('hostPreviewFixUnchecked')
}

function pluginSideText(item: PreviewPlugin, t: Translate, tone: PreviewTone): string {
  const parts: string[] = []
  if (item.installedVersion !== null) parts.push(item.installedVersion)
  if (tone === 'bad') {
    const kind = incompatibleUpdateKind(item)
    parts.push(incompatibleUpdateLabel(kind, t))
    if (kind === 'fix-held' && item.heldUpdate != null) {
      parts.push(heldUpdateBeside(item.heldUpdate, t).label)
    }
    return parts.join(' · ')
  }
  if (item.updateVersion !== null) {
    parts.push(t('hostPreviewHasUpdate'))
    if (item.afterUpdate?.status === 'compatible') parts.push(t('hostPreviewAfterOk'))
    else if (item.afterUpdate?.status === 'incompatible') parts.push(t('hostPreviewAfterBad'))
    else if (item.afterUpdate !== null) parts.push(t('hostPreviewAfterUnknown'))
  }
  return parts.join(' · ')
}

function incompatibleSectionNote(
  names: string[],
  plugins: Record<string, PreviewPlugin>,
  t: Translate,
): string | null {
  const kinds = names.map(name => incompatibleUpdateKind(plugins[name]!))
  const summary = incompatibleUpdateSummary(kinds)
  if (summary === 'fix') {
    const ready = t('hostPreviewFixCount').replace('{0}', String(kinds.filter(kind => kind === 'fix').length))
    return kinds.some(kind => kind === 'fix-held') ? `${ready} ${t('hostPreviewHeldNote')}` : ready
  }
  if (summary === 'held') return t('hostPreviewHeldNote')
  if (summary === 'none') return t('hostPreviewFixNone')
  if (summary === 'unknown') return t('hostPreviewFixUnknown')
  if (summary === 'partial-unknown') return t('hostPreviewFixPartial')
  return null
}

function PreviewPlaceholder({ t }: { t: Translate }) {
  return (
    <div className={css.hostPreviewResults} aria-busy="true" aria-live="polite">
      <p className={css.hostPreviewLoading}>{t('hostPreviewLoading')}</p>
    </div>
  )
}

function PreviewList({
  title,
  names,
  plugins,
  t,
  tone,
  defaultOpen,
  note,
}: {
  title: string
  names: string[]
  plugins: Record<string, PreviewPlugin>
  t: Translate
  tone: PreviewTone
  defaultOpen: boolean
  note?: string | null
}) {
  const [open, setOpen] = useState(defaultOpen)
  if (names.length === 0) return null
  return (
    <section className={sectionClass(tone)}>
      <button
        type="button"
        className={css.collapseHead}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className={css.collapseIcon}>
          {open ? <IconChevronDownOutline14 size={14} /> : <IconChevronRightOutline14 size={14} />}
        </span>
        <span className={titleClass(tone)}>{title}</span>
        <span className={css.diagCount}>({names.length})</span>
      </button>
      {note != null && note !== '' && <p className={css.hostPreviewNote}>{note}</p>}
      {open && (
        <ul className={css.hostPreviewList}>
          {names.map(name => {
            const item = plugins[name]!
            const side = pluginSideText(item, t, tone)
            const kind = tone === 'bad' ? incompatibleUpdateKind(item) : null
            const held = kind === 'fix-held' && item.heldUpdate != null
              ? heldUpdateBeside(item.heldUpdate, t)
              : null
            return (
              <li key={name}>
                <div className={rowClass(tone)}>
                  <Tooltip
                    label={[bucketLabel(item, t), side, held?.title].filter(Boolean).join('\n')}
                    side="top"
                    delayMs={HOVER_TIP_DELAY_MS}
                    portal
                    maxWidth={320}
                  >
                    <span className={css.hostPreviewRowMain} tabIndex={0}>
                      <span className={nameClass(tone)}>{name}</span>
                      <span className={kind === 'fix' || kind === 'fix-held' ? `${css.hostPreviewMeta} ${css.hostPreviewMetaFix}` : css.hostPreviewMeta}>
                        {side}
                      </span>
                    </span>
                  </Tooltip>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

export function InstalledHostPreviewDialog({
  open,
  onClose,
  t,
  currentHost,
}: {
  open: boolean
  onClose: () => void
  t: Translate
  currentHost: string | null
}) {
  const [versions, setVersions] = useState<string[]>([])
  const [target, setTarget] = useState(currentHost ?? '')
  const [bucket, setBucket] = useState<'current' | 'updatable' | 'history'>('current')
  const [error, setError] = useState(false)
  const [versionsFailed, setVersionsFailed] = useState(false)
  const [preview, setPreview] = useState<PreviewReply | null>(null)
  const previewCache = useRef(new Map<string, PreviewReply>())

  useEffect(() => {
    if (!open) {
      previewCache.current.clear()
      return
    }
    let cancelled = false
    setError(false)
    setVersionsFailed(false)
    setPreview(null)
    setBucket('current')
    void fetch(api('/dsh-market/host-versions'), { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<HostVersionsReply>
      })
      .then(body => {
        if (cancelled) return
        const list = body.versions.length > 0
          ? body.versions
          : body.current !== null ? [body.current] : []
        setVersions(list)
        setVersionsFailed(body.registryReached === false)
        const next = defaultHostPreviewTarget(list, body.current ?? currentHost)
        setTarget(next)
        const running = body.current ?? currentHost
        setBucket(running !== null && next !== running ? 'updatable' : 'current')
      })
      .catch(() => {
        if (cancelled) return
        if (currentHost !== null) {
          setVersions([currentHost])
          setTarget(currentHost)
          setVersionsFailed(true)
        } else {
          setError(true)
        }
      })
    return () => { cancelled = true }
  }, [open, currentHost])

  useEffect(() => {
    if (!open || target === '') return
    const cached = previewCache.current.get(target)
    if (cached !== undefined) {
      setPreview(cached)
      setError(false)
      return
    }
    let cancelled = false
    setError(false)
    void fetch(api(`/dsh-market/installed-compatibility?hostVersion=${encodeURIComponent(target)}`), { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<PreviewReply>
      })
      .then(body => {
        previewCache.current.set(target, body)
        if (cancelled) return
        setPreview(body)
      })
      .catch(() => {
        if (cancelled) return
        setPreview(null)
        setError(true)
      })
    return () => { cancelled = true }
  }, [open, target])

  const shown = preview !== null && preview.targetHostVersion === target ? preview : null
  const names = shown === null ? [] : Object.keys(shown.plugins).sort()
  const incompatible = names.filter(name => shown!.plugins[name]!.status === 'incompatible')
  const unknown = names.filter(name => shown!.plugins[name]!.status === 'unknown')
  const compatible = names.filter(name => shown!.plugins[name]!.status === 'compatible')
  const pending = open && !error && shown === null
  const split = useMemo(
    () => splitHostPreviewVersions(versions, currentHost),
    [versions, currentHost],
  )
  const historyGroups = useMemo(() => groupHostPreviewVersions(split.history), [split.history])
  const pick = (version: string) => {
    setTarget(version)
    const cached = previewCache.current.get(version)
    if (cached !== undefined) {
      setPreview(cached)
      setError(false)
    }
    if (split.current !== null && version === split.current) setBucket('current')
    else if (split.updatable.includes(version)) setBucket('updatable')
    else setBucket('history')
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      className={css.hostPreviewModal}
      contentClassName={css.hostPreviewContent}
      title={t('hostPreviewTitle')}
      footer={<Button variant="primary" onClick={onClose}>{t('hostPreviewClose')}</Button>}
    >
      <div className={css.hostPreviewBody}>
        <p className={css.hostPreviewHint}>{t('hostPreviewHint')}</p>
        <div className={css.hostPreviewTarget}>
          <div className={css.hostPreviewTabs} role="tablist" aria-label={t('hostPreviewTarget')}>
            <button
              type="button"
              role="tab"
              aria-selected={bucket === 'current'}
              className={bucket === 'current' ? `${css.hostPreviewTab} ${css.hostPreviewTabOn}` : css.hostPreviewTab}
              disabled={split.current === null}
              onClick={() => {
                setBucket('current')
                if (split.current !== null) pick(split.current)
              }}
            >
              {t('hostPreviewCurrent')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bucket === 'updatable'}
              className={bucket === 'updatable' ? `${css.hostPreviewTab} ${css.hostPreviewTabOn}` : css.hostPreviewTab}
              disabled={split.updatable.length === 0}
              onClick={() => {
                setBucket('updatable')
                if (split.updatable[0] !== undefined) pick(split.updatable[0])
              }}
            >
              {t('hostPreviewUpdatable')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={bucket === 'history'}
              className={bucket === 'history' ? `${css.hostPreviewTab} ${css.hostPreviewTabOn}` : css.hostPreviewTab}
              disabled={split.history.length === 0}
              onClick={() => {
                setBucket('history')
                if (split.history[0] !== undefined) pick(split.history[0])
              }}
            >
              {t('hostPreviewHistory')}
            </button>
          </div>
          {bucket === 'current' && split.current !== null && (
            <p className={css.hostPreviewCurrentVersion}>{split.current}</p>
          )}
          {bucket === 'updatable' && (
            split.updatable.length === 0
              ? <p className={css.hostPreviewBucketEmpty}>{t('hostPreviewNoUpdate')}</p>
              : (
                  <div className={`${css.hostPreviewPanel} ${css.hostPreviewBucketList}`}>
                    <div className={css.hostPreviewPickRow}>
                      {split.updatable.map(version => (
                        <VersionPick key={version} version={version} selected={target === version} onPick={pick} />
                      ))}
                    </div>
                  </div>
                )
          )}
          {bucket === 'history' && (
            <div className={`${css.hostPreviewPanel} ${css.hostPreviewHistory}`}>
              {historyGroups.map(group => (
                <section key={group.line} className={css.hostPreviewPickGroup}>
                  <h3 className={css.hostPreviewPickLine}>{group.line}</h3>
                  <div className={css.hostPreviewPickRow}>
                    {group.versions.map(version => (
                      <VersionPick key={version} version={version} selected={target === version} onPick={pick} />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
        {versionsFailed && <p className={css.hostPreviewError}>{t('hostPreviewVersionsFailed')}</p>}
        {pending && <PreviewPlaceholder t={t} />}
        {error && <p className={css.hostPreviewError}>{t('hostPreviewFailed')}</p>}
        {!pending && !error && shown !== null && names.length === 0 && (
          <p className={css.hostPreviewStatus}>{t('hostPreviewEmpty')}</p>
        )}
        {!pending && !error && shown !== null && names.length > 0 && (
          <div className={css.hostPreviewResults}>
            <div className={css.hostPreviewFolds} key={shown.targetHostVersion}>
              <PreviewList
                title={t('hostPreviewIncompatible')}
                names={incompatible}
                plugins={shown.plugins}
                t={t}
                tone="bad"
                defaultOpen
                note={[
                  incompatibleSectionNote(incompatible, shown.plugins, t),
                  incompatible.some(name => incompatibleUpdateKind(shown.plugins[name]!) === 'fix')
                    ? t('hostPreviewFixAfterUpgrade')
                    : null,
                ].filter(Boolean).join(' ') || null}
              />
              <PreviewList
                title={t('hostPreviewUnknown')}
                names={unknown}
                plugins={shown.plugins}
                t={t}
                tone="unknown"
                defaultOpen
              />
              <PreviewList
                title={t('hostPreviewCompatible')}
                names={compatible}
                plugins={shown.plugins}
                t={t}
                tone="ok"
                defaultOpen={false}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
