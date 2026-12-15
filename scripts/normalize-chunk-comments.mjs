/**
 * Rolldown chunk markers differ by builder OS: Linux emits
 * `//#region path` … `//#endregion`; macOS emits only `// path`. Collapse to
 * the shorter form so CI (ubuntu) and a contributor Mac commit the same
 * client/client.js (#1423 follow-up).
 */
export function normalizeChunkComments(code) {
  const lines = code.split('\n')
  const out = []
  for (const line of lines) {
    const region = /^(\s*)\/\/#region\s+(.*)$/.exec(line)
    if (region !== null) {
      out.push(`${region[1]}// ${region[2]}`)
      continue
    }
    if (/^\s*\/\/#endregion\s*$/.test(line)) continue
    out.push(line)
  }
  return out.join('\n')
}
