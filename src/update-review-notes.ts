/**
 * The read-only text a person sees for an update, limited to the offered range.
 *
 * This is shared by the server (what may be sent to the model) and the dialog
 * (whether offering a model review makes sense). It has no runtime imports so
 * the client bundle can use the exact same rule as the server.
 */
import type { UpdateNotes } from './changelog.ts'

/** How many characters of update notes may be sent to a model. Never truncate silently. */
export const UPDATE_REVIEW_MAX_NOTES_CHARS = 12_000

/**
 * The readable body of the notes inside the offered update range. Metadata-only
 * answers (npm timestamps, a repository link, an empty release) yield '' so they
 * are never sent to a model as though they described a change.
 */
export function updateReviewNotesText(notes: UpdateNotes): string {
  const blocks: string[] = []
  const cleaned = (body: string | undefined): string => (body ?? '').replace(/\r\n/g, '\n').trim()
  const addRelease = (item: { version?: string; tag?: string | null; name?: string | null; body: string }): boolean => {
    const body = cleaned(item.body)
    if (body === '') return false
    const label = item.version ?? item.tag ?? 'Release'
    const title = typeof item.name === 'string' && item.name.trim() !== '' && item.name.trim() !== label ? `${label} — ${item.name.trim()}` : label
    blocks.push(`## ${title}\n${body}`)
    return true
  }
  // Mirror what UpdateNotesContent actually shows within the offered range.
  // The snapshot release may carry a body for an item in history (same tag),
  // and the commits list can accompany a release or history. The release
  // labelled "newer than target" is held back and must never be sent.
  const versionOf = (value: string | null | undefined): string | undefined => value?.replace(/^v(?=\d)/i, '')
  const release = notes.kind === 'release' ? notes.release : undefined
  const snapshotRelease = notes.kind === 'release' && notes.beyondTarget === undefined ? release : undefined
  const snapshotBody = cleaned(snapshotRelease?.body)
  const rawHistory = notes.history?.items ?? []
  const history = snapshotBody !== ''
    ? rawHistory.map(item => cleaned(item.body) === '' && item.tag !== null && item.tag === snapshotRelease?.tag
      ? { ...item, body: snapshotBody } : item)
    : rawHistory
  for (const item of history) addRelease({ version: item.version, tag: item.tag, name: item.name, body: item.body })
  const matchesSnapshot = (item: typeof rawHistory[number]): boolean => snapshotRelease !== undefined
    && ((snapshotRelease.tag !== null && snapshotRelease.tag === item.tag) || versionOf(snapshotRelease.tag) === versionOf(item.version))
  const legacyRelease = rawHistory.some(matchesSnapshot) ? undefined : snapshotRelease
  if (legacyRelease !== undefined && cleaned(legacyRelease.body) !== '') {
    addRelease({ tag: legacyRelease.tag, name: legacyRelease.name, body: legacyRelease.body })
  }
  const commits = notes.kind === 'commits' || (notes.kind === 'release' && (notes.commits?.items.length ?? 0) > 0)
    ? notes.commits : undefined
  const messages = (commits?.items ?? [])
    .map(item => ({ sha: item.sha, message: cleaned(item.message) }))
    .filter(item => item.message !== '')
  if (messages.length > 0) {
    blocks.push('## Commits\n' + messages.map(item => `- ${item.sha.length > 12 ? item.sha.slice(0, 12) : item.sha}: ${item.message}`).join('\n'))
  }
  if (blocks.length === 0) return ''
  if (notes.history?.partial === true) blocks.push('Partial coverage: some release notes in this range were missing or empty.')
  if (commits !== undefined && !commits.found && messages.length > 0) blocks.push('Partial coverage: only the visible commit tail was available.')
  return blocks.join('\n\n').replace(/\r\n/g, '\n').trim()
}
