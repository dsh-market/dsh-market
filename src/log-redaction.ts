import { homedir } from 'node:os'

/** Mask only this user's home prefix, leaving the rest of each path intact. */
export function redactHomePaths(text: string): string {
  const directory = homedir()
  // Detect the home path's syntax rather than the host running the exporter.
  // Windows is case-insensitive and accepts either separator, including mixed
  // paths from pnpm. Repeated separators also cover JSON-escaped NDJSON history.
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(directory)
  const home = directory.replace(windows ? /[\\/]+$/ : /\/+$/, '')
  // A POSIX root home must not turn every absolute path into a home path.
  if (home === '') return text
  const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const path = windows ? home.split(/[\\/]/).map(escape).join('[\\\\/]+') : escape(home)
  // Do not match a home embedded in another path/text, or a sibling such as
  // Alice-other or Alice.backup. File URLs still contain an absolute home;
  // quotes/brackets allow bare homes in log prose.
  const before = String.raw`(?:(?<![\p{L}\p{N}_./\\-])|(?<=\bfile://)|(?<=\bfile:///))`
  // Trimming C:\ leaves C:, but only an absolute path belongs to that root.
  const after = windows && /^[a-z]:$/i.test(home)
    ? String.raw`(?=[\\/])`
    : windows ? String.raw`(?=$|[\\/\s"'\x60<>()[\]{},;:!?])` : String.raw`(?=$|[/\s"'\x60<>()[\]{},;:!?])`
  return text.replace(new RegExp(before + path + after, windows ? 'giu' : 'gu'), '~')
}

// Scheme bounded to 32 chars with a negative lookbehind so long alphanumeric
// spans without `://` never backtrack quadratically. Userinfo stays within
// printable ASCII excluding URL/prose delimiters (brackets, quotes, commas,
// semicolons, backslashes, backticks) so adjacent Markdown links, CSV lists,
// or non-ASCII text followed by an email address are never swallowed.
const URL_USERINFO_PATTERN = /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/)([A-Za-z0-9._~:%!$&*+=^|@-]+)@(?=[^\s/?#@"'<>()\\`,;]+)/g

/**
 * Mask URL userinfo credentials, API tokens, bearer headers, and keyword
 * secrets while leaving line breaks intact so both single-line event logs
 * and multi-line process logs can share one redaction pipeline.
 */
export function redactCredentials(text: string): string {
  return text
    // Redact generic URL userinfo before keyword/token rules so embedded
    // passwords or usernames like `token:...` never leak or swallow the host.
    .replace(URL_USERINFO_PATTERN, '$1***@')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, 'gh*_***')
    // Fine-grained personal access tokens carry an underscore inside the
    // secret (`github_pat_<22>_<59>`), so the classic rule above misses them.
    .replace(/github_pat_[A-Za-z0-9_]{16,}/g, 'github_pat_***')
    .replace(/npm_[A-Za-z0-9]{16,}/g, 'npm_***')
    .replace(/bearer\s+\S+/giu, 'Bearer ***')
    .replace(/(authorization|token|apikey|api-key|password)(["':=\s]+)\S+/giu, '$1$2***')
}
