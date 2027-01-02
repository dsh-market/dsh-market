// Smart HTTP prefixes the first ID with a flush and each ref with a
// four-hex-digit packet length. Never take a suffix of a longer ID (#1556).
// undefined means invalid data (try another route), null means absent ref.
export function advertisedCommit(body: string, ref?: string): string | null | undefined {
  if (!body.includes('# service=git-upload-pack')) return undefined
  const lines = /(?:^|\s)(?:0000)?(?:[0-9a-f]{4})?([0-9a-f]{64}|[0-9a-f]{40}) (HEAD|refs\/(?:heads|tags)\/[^\s\0]+)(?=\s|\0|$)/gu
  let valid = false
  let tag: string | null = null
  for (const [, id, name] of body.matchAll(lines)) {
    valid = true
    if (name === (ref === undefined ? 'HEAD' : `refs/heads/${ref}`)) return id!
    if (ref === undefined) continue
    // Prefer the commit behind an annotated tag over the tag object (#597).
    if (name === `refs/tags/${ref}^{}`) tag = id!
    else if (name === `refs/tags/${ref}`) tag ??= id!
  }
  return valid ? tag : undefined
}
