/**
 * Dialog: preview installed plugins against a chosen DSH version (#1451).
 */

import { useEffect, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import { api, type HostCompatibility, type Translate } from './market-data.ts'

type HostVersionsReply = { current: string | null; versions: string[] }
type PreviewReply = {
  currentHostVersion: string | null
  targetHostVersion: string
  plugins: Record<string, HostCompatibility>
}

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

function PreviewList({
  title,
  names,
  plugins,
  t,
}: {
  title: string
  names: string[]
  plugins: Record<string, HostCompatibility>
  t: Translate
}) {
  if (names.length === 0) return null
  return (
    <section className={css.hostPreviewSection}>
      <h3 className={css.hostPreviewSectionTitle}>{title} ({names.length})</h3>
      <ul className={css.hostPreviewList}>
        {names.map(name => (
          <li key={name} className={css.hostPreviewRow}>
            <span className={css.hostPreviewName}>{name}</span>
            <span className={css.hostPreviewMeta}>{bucketLabel(plugins[name]!, t)}</span>
          </li>
        ))}
      </ul>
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
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const [preview, setPreview] = useState<PreviewReply | null>(null)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setError(false)
    setPreview(null)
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
        const initial = body.current !== null && list.includes(body.current)
          ? body.current
          : (list[0] ?? '')
        setTarget(initial)
      })
      .catch(() => {
        if (cancelled) return
        if (currentHost !== null) {
          setVersions([currentHost])
          setTarget(currentHost)
        } else {
          setError(true)
        }
      })
    return () => { cancelled = true }
  }, [open, currentHost])

  useEffect(() => {
    if (!open || target === '') return
    let cancelled = false
    setLoading(true)
    setError(false)
    void fetch(api(`/dsh-market/installed-compatibility?hostVersion=${encodeURIComponent(target)}`), { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json() as Promise<PreviewReply>
      })
      .then(body => {
        if (cancelled) return
        setPreview(body)
        setLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setPreview(null)
        setLoading(false)
        setError(true)
      })
    return () => { cancelled = true }
  }, [open, target])

  const names = preview === null ? [] : Object.keys(preview.plugins).sort()
  const incompatible = names.filter(name => preview!.plugins[name]!.status === 'incompatible')
  const unknown = names.filter(name => preview!.plugins[name]!.status === 'unknown')
  const compatible = names.filter(name => preview!.plugins[name]!.status === 'compatible')

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('hostPreviewTitle')}
      footer={<Button variant="primary" onClick={onClose}>{t('hostPreviewClose')}</Button>}
    >
      <div className={css.hostPreviewBody}>
        <p className={css.hostPreviewHint}>{t('hostPreviewHint')}</p>
        <label className={css.hostPreviewTarget}>
          <span>{t('hostPreviewTarget')}</span>
          <select
            className={css.hostPreviewSelect}
            value={target}
            disabled={versions.length === 0}
            onChange={event => setTarget(event.target.value)}
          >
            {versions.map(version => (
              <option key={version} value={version}>
                {currentHost === version
                  ? t('hostPreviewCurrent').replace('{0}', version)
                  : version}
              </option>
            ))}
          </select>
        </label>
        {loading && <p className={css.hostPreviewStatus}>{t('hostPreviewLoading')}</p>}
        {error && <p className={css.hostPreviewError}>{t('hostPreviewFailed')}</p>}
        {!loading && !error && preview !== null && names.length === 0 && (
          <p className={css.hostPreviewStatus}>{t('hostPreviewEmpty')}</p>
        )}
        {!loading && !error && preview !== null && names.length > 0 && (
          <>
            <p className={css.hostPreviewSummary}>
              {t('hostPreviewSummary')
                .replace('{0}', preview.targetHostVersion)
                .replace('{1}', String(incompatible.length))
                .replace('{2}', String(unknown.length))
                .replace('{3}', String(compatible.length))}
            </p>
            <PreviewList title={t('hostPreviewIncompatible')} names={incompatible} plugins={preview.plugins} t={t} />
            <PreviewList title={t('hostPreviewUnknown')} names={unknown} plugins={preview.plugins} t={t} />
            <PreviewList title={t('hostPreviewCompatible')} names={compatible} plugins={preview.plugins} t={t} />
          </>
        )}
      </div>
    </Modal>
  )
}
