/**
 * pnpm compatibility layer — everything the market needs to know about how
 * different pnpm majors behave inside a dsh profile directory, kept pure and
 * separately testable (test/unit + test/integration exercise this module
 * against real pnpm 9/10/11).
 *
 * Verified behavior matrix (2026-08, pnpm 9.15.9 / 10.28.2 / 11.21.0):
 * - workspace root, `add` without -w:  pnpm 9 fails ERR_PNPM_ADDING_TO_ROOT;
 *   pnpm 10/11 succeed.
 * - `add -w` where NO pnpm-workspace.yaml exists: ALL majors fail with
 *   "--workspace-root may only be used inside a workspace".
 * - modules dir built by pnpm 9, then pnpm 10/11 mutate it: a modules-layout
 *   compatibility error (public-hoist-pattern on Unix; virtual-store path
 *   length can be the first mismatch pnpm reports on Windows).
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHINA_NPM_REGISTRY } from './regions.ts'
import { classifyPeer } from './compatibility.ts'
import { strictPublishTime } from './release-candidates.ts'

/**
 * Decide the argv for a `dsh plugin <add|remove> …` call in the given profile.
 *
 * pnpm 9 refuses to add at a workspace root without -w (#17, #20); every
 * pnpm major refuses -w when the directory is NOT a workspace. So the flag
 * is injected exactly when the profile has a pnpm-workspace.yaml.
 * @param profileDir - resolved profile directory (owns pnpm-workspace.yaml, or not).
 * @param pluginArgs - the raw args, e.g. ['add', 'dshmarket@latest'].
 * @returns args with -w injected when — and only when — the profile is a workspace root.
 */
export function pluginArgsFor(profileDir: string, pluginArgs: string[]): string[] {
  if (pluginArgs[0] !== 'add' && pluginArgs[0] !== 'remove') return pluginArgs
  if (!existsSync(join(profileDir, 'pnpm-workspace.yaml'))) return pluginArgs
  return [pluginArgs[0], '-w', ...pluginArgs.slice(1)]
}

/** One recognized pnpm failure, with a bilingual explanation for the UI. */
/**
 * The namespace whose packages the dsh runtime provides rather than npm.
 *
 * A peer dependency on one of these is a statement about the host, not a
 * package to download — and several of them are never published at all.
 */
export const HOST_NAMESPACE_RE = /^@deepseek-ai\//

export interface PnpmFailure {
  code: 'adding-to-root' | 'not-a-workspace' | 'hoist-pattern-diff' | 'pnpm-missing' | 'release-age-violation'
    | 'ignored-builds' | 'git-prepare-not-allowed' | 'git-prepare-failed' | 'tarball-url-mismatch'
    | 'fetch-404' | 'no-matching-version' | 'exact-version-missing' | 'transient-network' | 'fetch-timeout'
    | 'unexpected-store' | 'patch-failed' | 'unused-patch' | 'missing-tarball-integrity' | 'windows-file-locked'
    | 'profile-file-locked'
    | 'pnpm-unusable' | 'missing-local-dependency' | 'unparseable-build-key' | 'native-oom' | 'ssh-auth-failed' | 'git-network-failed'
    | 'host-incompatible-install'
    | 'lockfile-broken' | 'lockfile-outdated' | 'pnpm-stalled' | 'profile-write-lock'
  /** Bilingual, actionable message shown to the user instead of the raw wall of text. */
  message: string
  /** True when re-running `pnpm install` in the profile is the documented recovery. */
  recoverable: boolean
  /**
   * Show this message INSTEAD of the captured output, not after it.
   *
   * Normally the raw text is worth keeping: it is pnpm's own account of what
   * happened, and the explanation sits under it. Set only where the captured
   * bytes carry nothing a user can read — cmd.exe writes its errors in the
   * OEM code page, which arrives here as replacement characters, so pasting
   * them under an explanation adds noise and hides the explanation (#502).
   */
  replaceOutput?: boolean
  /**
   * The package pnpm could not resolve, when the failure names one.
   *
   * Exposed because the NAME alone does not say what went wrong: the same
   * 404 is a ghost entry the user must delete when the package is a direct
   * dependency of the profile, and an unpublished host peer the market can
   * retry around when it is not (#289). Only a caller holding the profile
   * manifest can tell those apart, so the classifier reports the fact and
   * leaves the judgement to it.
   */
  pkg?: string
}

/**
 * Momentary network failures — worth exactly one automatic retry (#83).
 * pnpm 5xx fetch codes, its meta-fetch give-up, and the raw socket errors
 * that surface through dsh's wrapper. Permanent shapes (404, auth) are
 * deliberately absent: retrying those just doubles the wait for bad news.
 */
export function isTransientPnpmFailure(output: string): boolean {
  // pnpm 11's undici reports connection failures through its own codes
  // (`UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_SOCKET`, …) instead of the older
  // `ETIMEDOUT`/`ECONNRESET` pair. They are the same momentary shape and
  // deserve the same #83 retry; without them a direct Release-asset download
  // that times out is reported as a permanent failure (#1325).
  return /ERR_PNPM_FETCH_5\d\d|ERR_PNPM_META_FETCH_FAIL|FetchError|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED|socket hang up|network timeout|fetch failed/i.test(output)
}

/**
 * China download route reset a package tarball mid-download (#926).
 *
 * Same-argv retry (#83) hits the same host again, so the generic "try again
 * shortly" advice is wrong. Matched on ONE line: the China npm registry
 * tarball URL and the reset must appear together — a China-mirror `.tgz`
 * mention plus an unrelated `ECONNRESET` elsewhere (e.g. codeload) must not
 * push the user to switch Download region.
 */
function isGithubReleaseAssetDownload(output: string): boolean {
  return /https:\/\/github\.com\/[^\s"'<>]+\/releases\/download\/[^\s"'<>]+/i.test(output)
}

function isChinaMirrorTarballReset(output: string): boolean {
  const hostPath = CHINA_NPM_REGISTRY.replace(/^https?:\/\//i, '')
  const escaped = hostPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(
    `${escaped}/\\S+/-/\\S+\\.tgz[^\\n]*(?:ECONNRESET|socket hang up)`,
    'i',
  ).test(output)
}

/**
 * The package a tarball URL belongs to: `…/@types/retry/-/retry-0.12.0.tgz`
 * → `@types/retry`, `…/lodash/-/lodash-4.17.21.tgz` → `lodash`. Scoped names
 * arrive percent-encoded often enough to be worth decoding first. `undefined`
 * when the URL is not a tarball path, so the caller keeps the segment it had.
 */
function tarballOwner(output: string): string | undefined {
  const url = /GET\s+(\S+)/.exec(output)?.[1]
  if (url === undefined) return undefined
  const marker = url.replace(/%2[Ff]/g, '/').indexOf('/-/')
  if (marker === -1) return undefined
  // The segment before `/-/` is the name; the one before THAT is the scope
  // only when it starts with `@` — which is what keeps a registry mounted
  // under a path prefix (`…/api/npm/npm-remote/lodash/-/…`) from being read
  // as `npm-remote/lodash`.
  const segments = url.replace(/%2[Ff]/g, '/').slice(0, marker).split('/').filter(Boolean)
  const name = segments.at(-1)
  if (name === undefined) return undefined
  const scope = segments.at(-2)
  return scope !== undefined && scope.startsWith('@') ? `${scope}/${name}` : name
}

/**
 * pnpm's per-request fetch timeout: the abort surfaces as a DOMException
 * ("The operation was aborted due to timeout", code 23) through undici —
 * pnpm logs it as `GET … error (23)` before giving up. This is the failure
 * shape for large tarballs (github: sources download the WHOLE repo, even
 * for a `#path:` subdirectory plugin) on slow networks: pnpm's default
 * 60-second limit is simply not enough, so a plain retry fails again at the
 * same limit. The market's recovery re-runs once with a longer
 * fetchTimeout (see withHoistRecovery).
 */
export function isFetchTimeoutFailure(output: string): boolean {
  return /operation was aborted due to timeout|TimeoutError|error \(23\)/i.test(output)
}

/**
 * Add human diagnostics decoded from pnpm's NDJSON reporter to its raw output.
 *
 * Mutating market commands always use `--reporter=ndjson`, so an error's
 * message normally arrives as a JSON string: quotes are escaped and embedded
 * newlines are `\n`. Matching only the raw stream therefore misses the exact
 * production form even when it works against pnpm's pretty reporter.
 */
function withDecodedPnpmDiagnostics(output: string): string {
  const messages: string[] = []
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const event = JSON.parse(trimmed) as { message?: unknown; diagnostic?: unknown; err?: unknown }
      if (typeof event.message === 'string') messages.push(event.message)
      if (typeof event.diagnostic === 'string') messages.push(event.diagnostic)
      if (typeof event.err === 'object' && event.err !== null) {
        const message = (event.err as Record<string, unknown>).message
        if (typeof message === 'string') messages.push(message)
      }
    } catch {
      // Human reporter output and truncated NDJSON remain available verbatim.
    }
  }
  return messages.length === 0 ? output : `${output}\n${messages.join('\n')}`
}

/**
 * Every package pnpm named as having no lockfile integrity, in order.
 *
 * Two shapes, because pnpm 11 rewrote this diagnostic and the market has to
 * read both (verified against 10.28.2 / 11.21.0 / 11.22.0):
 *
 * - Up to pnpm 11.20, one package per error, quoted with its full URL:
 *   `Cannot install package "name@https://…": its lockfile entry has no
 *   "integrity" field`.
 * - From pnpm 11.21, a supply-chain policy pass verifies the WHOLE lockfile
 *   up front and reports every violator at once, as indented
 *   `  name@version <reason>` lines under an `N lockfile entries failed
 *   verification:` header (pnpm's own `formatEntry`; the mixed-code variant
 *   inserts `[MISSING_TARBALL_INTEGRITY]` before the reason).
 *
 * Only the first shape was recognized, so on current pnpm the market fell
 * back to a message that said an entry was bad without saying which one —
 * and since pnpm refuses even to uninstall the offender, naming it is the
 * whole of the user's recovery path (#422).
 *
 * The name is still never guessed. A candidate counts only when it carries a
 * version-shaped suffix, which is what keeps a bare URL out and stops
 * `alias@npm:real@1.0.0` from being read as `real` — `:` and `/` are absent
 * from the version character class, and the lookbehind rejects a name that
 * is really the tail of a longer token.
 * @param diagnostic - decoded pnpm output.
 * @returns the distinct package names, or an empty array when none is unambiguous.
 */
function integrityViolators(diagnostic: string): string[] {
  const NAME = String.raw`(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*`
  const found: string[] = []
  const add = (name: string | undefined): void => {
    if (name !== undefined && !found.includes(name)) found.push(name)
  }
  add(new RegExp(String.raw`Cannot (?:install|fetch) package\s+"(${NAME})@https?:\/\/[^"\s]+"(?: from the lockfile)?:\s*(?:its lockfile entry|it) has no "integrity" field`, 'i')
    .exec(diagnostic)?.[1])
  const listed = new RegExp(
    String.raw`(?<![\w./:@-])(${NAME})@[A-Za-z0-9._+-]+(?:\s+\[MISSING_TARBALL_INTEGRITY\])? has no "integrity" field`,
    'gi',
  )
  for (const match of diagnostic.matchAll(listed)) add(match[1])
  return found
}

const GIT_PROXY_ERROR_RE = /over proxy\s+\S+|Could(?:n't| not) resolve proxy|Received HTTP code \d+ from proxy after CONNECT|Proxy CONNECT aborted/i
const GIT_NETWORK_ERROR_RE = /Failed to connect to\b|Could(?:n't| not) connect to server|Could(?:n't| not) resolve host|Connection timed out|Operation timed out|Timed out|Connection was reset|Connection refused|Network is unreachable|Recv failure:|Empty reply from server|OpenSSL SSL_connect|gnutls_handshake|schannel:|SSL_ERROR_SYSCALL|SSL connection timeout|Failed receiving HTTP2 data|HTTP\/2 stream \d+ was not closed cleanly/i
const SAFE_HOST_PORT_RE = /^[A-Za-z0-9._:\[\]-]+$/

function sanitizeHostPort(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const host = new URL(trimmed).host
      return host !== '' && SAFE_HOST_PORT_RE.test(host) ? host : undefined
    } catch {
      return undefined
    }
  }
  const withoutUserinfo = trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed
  const hostPort = (withoutUserinfo.split('/')[0] ?? '').replace(/\.+$/, '')
  return hostPort !== '' && SAFE_HOST_PORT_RE.test(hostPort) ? hostPort : undefined
}

/**
 * Parse a git HTTP(S) transport failure (`fatal: unable to access '<url>': …`),
 * distinguishing proxy failures from direct network failures (#1090).
 *
 * Only hostnames/proxy addresses are extracted — never URL credentials or paths.
 * HTTP status responses (403/404/500) and generic access lines without a
 * transport error are deliberately left unclassified.
 */
function parseGitNetworkFailure(diagnostic: string): { host?: string; proxy?: string; viaProxy: boolean } | null {
  const match = /fatal:\s+unable to access\s+['"](https?:\/\/[^'"]+)['"]:\s*([^\r\n]+)/i.exec(diagnostic)
  if (match === null) return null
  const reason = match[2]!
  const viaProxy = GIT_PROXY_ERROR_RE.test(reason)
  if (!viaProxy && !GIT_NETWORK_ERROR_RE.test(reason)) return null
  let host: string | undefined
  try {
    const parsed = new URL(match[1]!).hostname
    if (parsed !== '' && SAFE_HOST_PORT_RE.test(parsed)) host = parsed
  } catch {
    // Malformed URL; omit host rather than echoing raw text.
  }
  const rawProxy = viaProxy
    ? /(?:over proxy|Could(?:n't| not) resolve proxy:)\s+([^\s,'";]+)/i.exec(reason)?.[1]
    : undefined
  const proxy = rawProxy === undefined ? undefined : sanitizeHostPort(rawProxy)
  return {
    ...(host === undefined ? {} : { host }),
    ...(proxy === undefined ? {} : { proxy }),
    viaProxy,
  }
}

/**
 * Map a failed pnpm run's combined output to a known failure mode.
 *
 * dsh's own wrapper line ("dsh: pnpm failed in profile directory …") names no
 * cause, so the market must recognize pnpm's real diagnostics itself (#20).
 * @param output - stdout+stderr of the failed run.
 * @param exitCode - the run's exit status, when the caller has it (null when
 *   the process was signalled). Only a
 *   failure whose whole signal IS the status reads it (#502); everything else
 *   is recognized from what pnpm said.
 * @returns the classified failure, or null when unrecognized (raw output is then shown as-is).
 */
/**
 * What the caller knows about the profile a command ran against.
 *
 * Only the diagnose-the-store branch uses it today: the recorded pnpm version
 * and store live in that profile's own `node_modules/.modules.yaml` (#1100).
 */
export interface PnpmFailureContext {
  profileDirectory?: string
}

/**
 * The pnpm that BUILT a profile's node_modules, from the record pnpm leaves
 * there (#1100). The file is a pnpm-internal shape, so it is tried as JSON
 * first and only then is this one scalar read as YAML with a regex. A parse
 * failure answers null, it does not throw.
 *
 * Despite its name the file holds JSON on newer pnpm (measured: 10.34.9,
 * 11.8.0, 12.16.1) and YAML on older pnpm (9.15.9, 10.20.0, 10.28.2).
 */
function recordedPnpmVersion(profileDirectory: string): string | null {
  try {
    const text = readFileSync(join(profileDirectory, 'node_modules', '.modules.yaml'), 'utf8')
    let packageManager: unknown
    try {
      packageManager = (JSON.parse(text) as { packageManager?: unknown } | null)?.packageManager
    } catch {
      const match = /^packageManager:[ \t]*['"]?pnpm@([0-9][^\s'"]*)['"]?[ \t]*$/mu.exec(text)
      return match?.[1] ?? null
    }
    if (typeof packageManager !== 'string') return null
    return /^pnpm@([0-9][^\s'"]*)$/u.exec(packageManager)?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * The store a profile's node_modules is linked to, from the same record as
 * recordedPnpmVersion (#1100). pnpm 12's ndjson stream does not name it.
 */
function recordedStoreDir(profileDirectory: string): string | undefined {
  try {
    const text = readFileSync(join(profileDirectory, 'node_modules', '.modules.yaml'), 'utf8')
    try {
      const storeDir = (JSON.parse(text) as { storeDir?: unknown } | null)?.storeDir
      return typeof storeDir === 'string' ? storeDir : undefined
    } catch {
      return /^storeDir:[ \t]*['"]?([^'"\r\n]+?)['"]?[ \t]*$/mu.exec(text)?.[1]
    }
  } catch {
    return undefined
  }
}

/**
 * Both store paths from pnpm's ndjson stream (#1100). The market always runs
 * mutations with --reporter=ndjson, which carries none of the rendered text:
 * pnpm 11 puts them on the error event, pnpm 12 only says which store it wants
 * on its pnpm:context event.
 */
function storesFromNdjson(output: string): { linked?: string; wanted?: string } {
  const found: { linked?: string; wanted?: string } = {}
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>
      if (event.name === 'pnpm:context' && typeof event.storeDir === 'string') found.wanted ??= event.storeDir
      if (typeof event.expectedStorePath === 'string') found.linked = event.expectedStorePath
      if (typeof event.actualStorePath === 'string') found.wanted = event.actualStorePath
    } catch {
      // Human reporter output and truncated NDJSON.
    }
  }
  return found
}

/** The version segment pnpm appends under any storeDir: `…/store/v11` → `v11`. */
function storeVersionSegment(path: string | undefined): string | undefined {
  return path === undefined ? undefined : /[/\\](v\d+)[/\\]*$/.exec(path)?.[1]
}

/**
 * What the profile's OWN pnpm-workspace.yaml says about the store, and in
 * which spelling.
 *
 * pnpm 11 reads the camelCase key and merely WARNs that it ignores the kebab
 * one. Measured on 11.28.5: with `store-dir:` set, `pnpm store path` printed
 * the default store plus
 * `[WARN] The following settings in pnpm-workspace.yaml were ignored because
 * they are not written in camelCase: "store-dir" (use "storeDir").`
 * The warning goes to pnpm's stderr, which the market does not show here — so
 * a user who spells it the way most pnpm settings are spelled has changed
 * nothing, and the next run fails identically. Naming the spelling is the
 * difference between a fix and a loop.
 */
interface StorePin {
  /** The path the file names, quotes stripped. */
  path: string
  /** False for a spelling this pnpm ignores. */
  honoured: boolean
}

function readStorePin(profileDirectory: string | undefined): StorePin | null {
  if (profileDirectory === undefined) return null
  let yaml: string
  try {
    yaml = readFileSync(join(profileDirectory, 'pnpm-workspace.yaml'), 'utf8')
  } catch {
    return null
  }
  const camel = /^storeDir:[ \t]*['"]?([^'"\r\n]+?)['"]?[ \t]*$/mu.exec(yaml)
  if (camel !== null) return { path: camel[1]!.trim(), honoured: true }
  const kebab = /^store-dir:[ \t]*['"]?([^'"\r\n]+?)['"]?[ \t]*$/mu.exec(yaml)
  return kebab === null ? null : { path: kebab[1]!.trim(), honoured: false }
}

/**
 * The store pnpm takes from the environment, which outranks the profile's
 * own pnpm-workspace.yaml.
 *
 * Measured on pnpm 11.28.5 with a profile pinning one store: setting
 * `PNPM_CONFIG_STORE_DIR` (or the lowercase `pnpm_config_store_dir`) to
 * another path made `pnpm store path` print that other path. `npm_config_
 * store_dir` did NOT — verified twice, with and without a workspace pin — so
 * it is deliberately not read here: naming a variable that changes nothing
 * would send the reader to the wrong place.
 */
function storeFromEnvironment(): { name: string; value: string } | null {
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && value !== '' && /^pnpm_config_store_dir$/iu.test(name)) return { name, value }
  }
  return null
}

/** Two store paths the same, tolerating separator style and Windows case. */
function sameStorePath(left: string, right: string): boolean {
  const normalise = (path: string): string => path.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
  return normalise(left) === normalise(right)
}

/**
 * The way out of ERR_PNPM_UNEXPECTED_STORE, said in terms of the layer that
 * actually decides the store (#244, #715; the layer order below was measured).
 *
 * The old text told every user the same thing: write the recorded store into
 * the profile's pnpm-workspace.yaml. That is right for exactly one of the
 * shapes this error has, and wrong — silently, repeatedly — for the others:
 *
 * - the file may already carry that line, in which case repeating the advice
 *   is a loop (the reporter's profile had it, and the fix that worked was
 *   elsewhere);
 * - it may carry the kebab spelling, which pnpm ignores with a warning;
 * - it may carry a DIFFERENT path from the record, so following "write the
 *   recorded store" means first seeing the two disagree;
 * - an environment variable outranks the file, so on those machines the
 *   advice cannot work at all until the variable is changed;
 * - the recorded store may no longer exist (the drive was moved or removed),
 *   and pinning a dead path is worse than the error it replaces.
 *
 * Each of those is readable from files and the environment the market already
 * has, so the message can name the one that applies — and give a command that
 * proves the result, since this is the branch where "I followed the advice and
 * nothing changed" has been the actual experience.
 */
function storeRelinkAdvice(
  linked: string,
  wanted: string | undefined,
  profileDirectory: string | undefined,
): { zh: string; en: string } {
  const pin = readStorePin(profileDirectory)
  const env = storeFromEnvironment()
  const envWins = env !== null && !sameStorePath(env.value, linked)
  const wantedZh = wanted ?? '（上面列出的那个）'
  const wantedEn = wanted ?? 'the one listed above'
  const paste = `storeDir: '${linked}'`
  const verifyZh = '改完先在 profile 目录里执行 `pnpm store path` 验证：它必须**正好**打印上面第一个路径；打出别的就说明这一行没有生效，先别急着重试。'
  const verifyEn = 'Verify before retrying: run `pnpm store path` in the profile directory — it must print the first path above, exactly. Anything else means that line did not take effect.'
  const envZh = env === null ? '' : `（当前环境里 ${env.name}=${env.value}）`
  const envEn = env === null ? '' : ` (currently ${env.name}=${env.value} in this environment)`
  const ladderZh = 'pnpm 解析 store 的优先级（高→低）：--store-dir 命令行参数 → 环境变量 PNPM_CONFIG_STORE_DIR → profile 的 pnpm-workspace.yaml → 全局 pnpm 配置（`pnpm config get store-dir` 看到的就是它）→ 默认位置。'
  const ladderEn = "The order pnpm resolves a store in (highest first): the --store-dir flag → the environment variable PNPM_CONFIG_STORE_DIR → the profile's pnpm-workspace.yaml → the global pnpm config (what `pnpm config get store-dir` reports) → the default location."

  // The file already names the recorded store and the error is still here:
  // repeating the advice cannot help. Say which layer outranked it. Checked
  // before the "different path" case, because same-path-plus-still-failing is
  // the loop this branch exists to end.
  if (pin !== null && pin.honoured && sameStorePath(pin.path, linked)) {
    const causeZh = envWins
      ? `**上面那个环境变量把它覆盖了**：${env!.name}=${env!.value} 比 profile 文件优先，所以把 storeDir 改多少遍都没有用。`
      : '覆盖它的是更高优先级的一层，而这个文件本身已经没有可改的地方了。'
    const causeEn = envWins
      ? `**The environment variable above overrides it**: ${env!.name}=${env!.value} outranks the profile file, so editing storeDir there changes nothing.`
      : 'A higher-priority layer overrides it, and there is nothing left to change in this file.'
    return {
      zh: `profile 的 pnpm-workspace.yaml 已经写了 storeDir: '${pin.path}'（就是记录里的那个 store），pnpm 却仍然解析到 ${wantedZh}：这说明这一行被更高优先级的东西压住了，再改这个文件不会有任何效果。${causeZh}${ladderZh}把上面那一层改成这个路径，或者去掉它让文件生效${envWins ? `（在这个环境里，去掉 ${env!.name} 往往比改它更省事）` : ''}。${verifyZh}`,
      en: `the profile's pnpm-workspace.yaml already pins storeDir: '${pin.path}' — the recorded store — yet pnpm still resolves ${wantedEn}, so a higher-priority layer overrides the file and editing it cannot help. ${causeEn} ${ladderEn} Change that layer to this path, or remove it so the file applies${envWins ? ` (in this environment, dropping ${env!.name} is usually simpler than rewriting it)` : ''}. ${verifyEn}`,
    }
  }
  // A pin in the file that names something else: the file beats the global
  // config, so the line is the right seat for the fix — but it must be
  // corrected rather than added a second time.
  if (pin !== null && pin.honoured && !envWins) {
    return {
      zh: `profile 的 pnpm-workspace.yaml 里写的是 storeDir: '${pin.path}'，但 node_modules 记录的是上面第一个路径——两处不一致，pnpm 会按文件里的走，于是继续对不上。把这一行改成记录里的那个路径：\n\n  ${paste}\n\n${verifyZh}`,
      en: `the profile's pnpm-workspace.yaml pins storeDir: '${pin.path}' while node_modules records the first path above, so pnpm follows the file and still disagrees with the record. Change that line to the recorded path:\n\n  ${paste}\n\n${verifyEn}`,
    }
  }
  // The file pins something in a spelling this pnpm does not read.
  if (pin !== null && !pin.honoured) {
    return {
      zh: `profile 的 pnpm-workspace.yaml 里写的是 kebab 写法 store-dir: '${pin.path}'——pnpm **不认这个键**（它只在 stderr 留一行 WARN，然后当作没写，pnpm 11.28 实测），所以现在解析到的还是 ${wantedZh}。改成驼峰写法（单引号，Windows 路径在双引号里会被当成转义）：\n\n  ${paste}\n\n${envWins ? `另外，${env!.name}=${env!.value} 的优先级比这个文件更高，它还在的时候这一行同样不起作用。` : ''}${verifyZh}`,
      en: `the profile's pnpm-workspace.yaml spells it the kebab way, store-dir: '${pin.path}' — a key this pnpm does **not** read (it prints one WARN to stderr and behaves as if the line were absent; measured on 11.28.5), so pnpm still resolves ${wantedEn}. Use the camelCase key with single quotes (a Windows path in double quotes is read as escape sequences):\n\n  ${paste}\n\n${envWins ? `Also, ${env!.name}=${env!.value} outranks this file, so the line still would not apply while it is set. ` : ''}${verifyEn}`,
    }
  }
  // Nothing pinned yet: the ordinary case. When the environment is what pnpm
  // obeys, that is the layer to change — the file loses to it unconditionally.
  if (envWins) {
    return {
      zh: `现在生效的是**环境变量**${envZh}，它比 profile 的 pnpm-workspace.yaml 优先——文件里的 storeDir 写了也会被它压住，所以改那个文件没有任何作用。要改的是这一层：把 ${env!.name} 指向上面第一个路径，或者去掉它（让 pnpm 回到全局配置 / 默认位置），然后再验证。${ladderZh}${verifyZh}`,
      en: `the store in effect comes from **the environment**${envEn}, which outranks the profile's pnpm-workspace.yaml — a storeDir written there is overridden, so editing that file cannot work. Change this layer instead: point ${env!.name} at the first path above, or remove it (letting pnpm fall back to the global config / default), then verify. ${ladderEn}${verifyEn}`,
    }
  }
  return {
    zh: `持久的修法：把**记录里的那个** store 写进 profile 的 pnpm-workspace.yaml，顶层、驼峰、单引号（Windows 路径在双引号里会被当成转义，整份文件会读不了）：\n\n  ${paste}\n\n加完不用重装任何东西——包本来就在那个 store 里，直接重试即可（dsh 正在运行可能占用文件，必要时先退出 dsh）。${verifyZh}如果那个路径其实已经不存在了（盘换了、目录被删），写它只会把 profile 钉在一个空 store 上，那就只能改用 pnpm 现在解析出的这个（包要重新下载）。`,
    en: `durable fix: write the store from the RECORD into the profile's pnpm-workspace.yaml, top level, camelCase, single quotes (a Windows path in double quotes is read as escape sequences and the whole file fails to parse):\n\n  ${paste}\n\nNothing has to be reinstalled — the packages are already in that store, so just retry (stop dsh first if it holds the files open). ${verifyEn}If that path no longer exists (the drive changed, the directory was deleted), pinning it would tie the profile to an empty store — adopt the store pnpm now resolves instead (every package is downloaded again).`,
  }
}

/** The DSH version the host's own rejection line names, or null when it is absent. */
function hostVersionInRejection(output: string): string | null {
  return /is incompatible with dsh ([0-9][0-9A-Za-z.+-]*)/.exec(output)?.[1] ?? null
}

/**
 * Read only the publication timestamp immediately following "was published at".
 * The cutoff later in a pnpm refusal is a different timestamp; an invalid
 * calendar date is not evidence of a publication time either.
 */
export function parseReleaseAgePublicationTime(suffix: string): number | null {
  const time = /^[ \t]*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)(?=\s|,|$)/.exec(suffix)?.[1]
  return strictPublishTime(time)
}

/**
 * Diagnostic evidence only: every named refusal must carry a usable publication
 * time. A timestamp for the cutoff (or a different entry) does not establish
 * the publication time of the refused release.
 */
export function releaseAgePublicationTimesKnown(output: string): boolean {
  const entries = [...output.matchAll(/^[ \t]*(?:@[^/\s@]+\/)?[^@\s/]+@\d[^\s]*[ \t]+was published at\b([^\r\n]*)/gim)]
  return entries.length > 0 && entries.every(entry => parseReleaseAgePublicationTime(entry[1] ?? '') !== null)
}

/**
 * Which side of its declared range the host actually sits on (#1210).
 *
 * The host's line carries both facts this needs: the version it rejected
 * against, and `requirements {...}` — the ranges it evaluated. Direction comes
 * from {@link classifyPeer}, the same predicate the pre-flight uses, so the
 * dialog and the pre-flight cannot disagree about which side is behind.
 *
 * null means "not provable from this text" — an unparseable range, no version,
 * or declarations pointing opposite ways. Callers must then name no direction
 * rather than assume the one the branch was originally written for.
 */
function rejectedSide(output: string): 'host-too-old' | 'plugin-too-old' | null {
  const host = hostVersionInRejection(output)
  const raw = /requirements (\{[^}]*\})/.exec(output)?.[1] ?? ''
  if (host === null || raw === '') return null
  let declared: unknown
  try {
    declared = JSON.parse(raw)
  } catch {
    return null
  }
  if (declared === null || typeof declared !== 'object' || Array.isArray(declared)) return null
  const sides = new Set<'host-too-old' | 'plugin-too-old'>()
  for (const [key, value] of Object.entries(declared as Record<string, unknown>)) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const verdict = classifyPeer('', key, value, host, false)
    if (verdict.kind === 'risk') {
      sides.add(verdict.risk.direction === 'belowMin' ? 'host-too-old' : 'plugin-too-old')
    } else if (verdict.kind === 'warning' && verdict.warning.reason === 'aboveMax') {
      // A `^` / `~` ceiling the author never wrote still names the line the
      // host has left behind; the host is above it either way.
      sides.add('plugin-too-old')
    }
  }
  return sides.size === 1 ? [...sides][0] ?? null : null
}

export function classifyPnpmFailure(output: string, exitCode?: number | null, context?: PnpmFailureContext): PnpmFailure | null {
  // #817: the host's silence watchdog (@deepseek-ai/dsh-plugin-manager,
  // `idleTimeoutMs`, 10 minutes by default) killed pnpm. Checked first: it is
  // the last thing that happened, so whatever pnpm printed before is not the
  // cause. The usual culprit is a dependency's install script downloading a
  // binary from a host this network cannot reach — the reporter's cloudflared
  // postinstall fetching from GitHub Releases — so the last lifecycle line
  // pnpm printed names the package that went quiet.
  const stalled = /printed nothing for (\d+)ms and was terminated/.exec(output)
  if (stalled !== null) {
    const minutes = Math.max(1, Math.round(Number(stalled[1]) / 60000))
    const scripts = [...output.matchAll(/node_modules[\\/]((?:@[^\\/\s]+[\\/])?[^\\/\s]+) (?:pre|post)?install[:$]/g)]
    const culprit = scripts.at(-1)?.[1]?.replace('\\', '/')
    return {
      code: 'pnpm-stalled',
      recoverable: false,
      message: culprit !== undefined
        ? `依赖 ${culprit} 的安装脚本 ${minutes} 分钟没有任何输出，被终止了，什么都没装上。这类脚本通常在从网上下载文件，多半是当前网络连不上下载地址；插件本身没有问题。换个网络或开启代理后重试；仍然不行就联系插件作者。 / the install script of the dependency ${culprit} printed nothing for ${minutes} minutes and was stopped, so nothing was installed. Scripts like this usually download a file, and this network most likely cannot reach where it comes from; the plugin itself is not at fault. Try again on another network or through a proxy, and contact the plugin's author if it still fails.`
        : `pnpm ${minutes} 分钟没有任何输出，被终止了，什么都没装上。通常是网络卡住了。检查网络后重试。 / pnpm printed nothing for ${minutes} minutes and was stopped, so nothing was installed. This usually means the network stalled. Check the connection and try again.`,
    }
  }
  // #914: the host's atomic-write could not take the profile's write lock.
  // Either a concurrent operation is legitimately holding it, or an earlier
  // update was killed hard and left the file behind — on Windows the host
  // cannot always tell a dead PID from a live one, so it never takes over.
  // The market does not delete the file: it belongs to the host, and a wrong
  // deletion races a live operation. Say where it is and what is safe.
  const writerLock = /timed out waiting for the writer lock at "?([^"\n]+)"?/.exec(output)
  if (writerLock !== null) {
    const path = writerLock[1]!.trim()
    return {
      code: 'profile-write-lock',
      recoverable: true,
      message: `profile 的写锁等了太久没等到：${path}。要么另一个插件操作还在跑（等它结束再试），要么某次被中断的更新把锁留在了那里。确认没有安装或更新正在进行后，删掉这个文件再重试即可；市场不会替你去动它。 / the profile's writer lock was never released: ${path}. Either another plugin operation is still running (wait for it), or an interrupted update left the lock behind. Once nothing is installing or updating, delete that file and try again; the market does not remove it for you.`,
    }
  }
  if (output.includes('ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF')
    || output.includes('ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF')) {
    return {
      code: 'hoist-pattern-diff',
      recoverable: true,
      message: 'profile 的 node_modules 是旧版 pnpm 创建的，与当前 pnpm 的默认配置不兼容，需要重建后重试 / this profile\'s node_modules was created by a different pnpm major; it must be rebuilt (pnpm install) before changes can be applied',
    }
  }
  // #244: the store recorded in node_modules/.modules.yaml is not the one
  // this pnpm resolves by default (a pnpm upgrade, or a machine where
  // ~/.pnpm-store predates the %LOCALAPPDATA% default). pnpm 11's
  // checkCompatibility then refuses EVERY add and remove, so nothing in the
  // market works until the profile is relinked.
  //
  // No automatic recovery, deliberately. The reporter established that on
  // pnpm 11 `store-dir` is honoured from NOTHING but the CLI flag — not the
  // project .npmrc, not the user .npmrc, not pnpm-workspace.yaml in either
  // casing — so the only self-heal available is to re-run with
  // --store-dir pointed at whatever .modules.yaml happens to name. That
  // silently adopts a store path which may be stale, wrong, or on a drive
  // that no longer exists, and it relinks the entire node_modules to do it:
  // a repair that goes wrong here leaves a profile in worse shape than the
  // clear error it replaced. The paths are in the message; the choice is
  // the user's.
  //
  // Measured on pnpm 11.28.5 (2026-11), for the #1100 report, the layer order
  // that advice depends on
  // (a scratch workspace and `pnpm store path`, each layer set alone and then
  // against the others, because the previous sentence had not been re-checked
  // since #715 and #244 were filed):
  //   --store-dir  >  PNPM_CONFIG_STORE_DIR  >  pnpm-workspace.yaml `storeDir`
  //                >  the global npmrc `store-dir`  >  the default.
  // Three things follow, and the message now states them instead of assuming
  // the middle layer is always the one that decides:
  // - the camelCase key IS honoured (#715), the kebab `store-dir` is NOT:
  //   pnpm prints `…ignored because they are not written in camelCase` on
  //   stderr and resolves exactly as if the line were absent;
  // - an environment variable outranks the profile file, so a user who
  //   relocated the store that way cannot fix it in the profile at all —
  //   the advice has to name the variable (storeRelinkAdvice does);
  // - a project `.npmrc` is ignored, the global one is not, so "the npmrc"
  //   is the global file and `pnpm config get store-dir` names its value.
  // Each shape also gets a check the user can run (`pnpm store path`), since
  // this branch's real-world failure was "I wrote exactly what it said and
  // the next run failed the same way".
  if (output.includes('ERR_PNPM_UNEXPECTED_STORE')) {
    const ndjson = storesFromNdjson(output)
    // pnpm 12's default reporter wraps long lines, inside the quotes too.
    const rendered = (pattern: RegExp) => pattern.exec(output)?.[1]?.replace(/\s*\n\s*/g, '')
    const linked = rendered(/currently linked from the store at "([^"]+)"/)
      ?? ndjson.linked
      ?? (context?.profileDirectory === undefined ? undefined : recordedStoreDir(context.profileDirectory))
    const wanted = rendered(/wants to use the store at "([^"]+)"/) ?? ndjson.wanted
    const modulesDir = /The dependencies at "([^"]+)"/.exec(output)?.[1]
    const detail = linked !== undefined && wanted !== undefined
      ? `\n  node_modules → ${linked}\n  pnpm 现在想用 / pnpm now wants → ${wanted}`
      : ''
    // DSH Desktop installs market plugins in a staging workspace under
    // $DSH_HOME/profiles/.generations/staging/. When that staging tree
    // carries no pnpm-workspace.yaml of its own, pnpm resolves the
    // workspace root by walking the ancestor chain — and a
    // pnpm-workspace.yaml ABOVE the staging tree (a home folder used as a
    // pnpm workspace is the usual one) claims the install together with
    // ITS store. The profile's own node_modules is not the one that
    // mismatched, so the ordinary profile-relink advice is wrong here.
    // Match only .generations/staging — a .generations/live path is not
    // the disposable staging workspace.
    if (modulesDir !== undefined && /[/\\]\.generations[/\\]staging[/\\]/.test(modulesDir)) {
      return {
        code: 'unexpected-store',
        recoverable: false,
        message: `桌面端的插件安装暂存目录（.generations/staging）被上层的 pnpm workspace 接管（通常是 ~/pnpm-workspace.yaml，它的 node_modules 链到另一个 store），pnpm 因此拒绝在暂存目录里安装。这不是 profile 的 node_modules。处理办法（任选其一）：用那个上层 workspace 自己的 pnpm 大版本重新链接它的 node_modules；或不需要那份祖先 workspace 的话，删掉它的 pnpm-workspace.yaml。暂存目录 → ${modulesDir}${detail} / the desktop client's install staging directory (.generations/staging) was claimed by a pnpm workspace above it (usually ~/pnpm-workspace.yaml, whose node_modules links a different pnpm store), so pnpm refuses to install there. This is not the profile's node_modules. Fix (any one): relink that outer workspace's node_modules with its own pnpm major; or remove that ancestor pnpm-workspace.yaml if you do not need it. Staging directory → ${modulesDir}${detail}`,
      }
    }
    // #1100: a store-format mismatch across pnpm majors. pnpm appends its OWN
    // version segment under whatever `storeDir` says (`/tmp/store-v10` becomes
    // `/tmp/store-v10/v11`), so the advice below — write the recorded store
    // into the profile — cannot work however the path is written. The report
    // measured exactly that, plus a rollback that failed for the same reason.
    // When the two stores end in different segments, name the recorded version
    // and send the user to the right pnpm instead.
    //
    // pnpm's "different major version" sentence cannot decide this: it is
    // printed on a same-major mismatch too (measured on 11.8.0), and the ndjson
    // stream the market reads does not carry it at all. It only decides when a
    // segment cannot be read.
    const linkedSegment = storeVersionSegment(linked)
    const wantedSegment = storeVersionSegment(wanted)
    const acrossMajors = linkedSegment !== undefined && wantedSegment !== undefined
      ? linkedSegment !== wantedSegment
      : /different major version of pnpm/i.test(output)
    if (acrossMajors) {
      const recorded = context?.profileDirectory === undefined
        ? null
        : recordedPnpmVersion(context.profileDirectory)
      const named = recorded === null ? '' : ` ${recorded}`
      return {
        code: 'unexpected-store',
        recoverable: false,
        message: `这个 profile 的 node_modules 是用另一个大版本的 pnpm${named} 建的，而正在跑的这个 pnpm 大版本不同：它会在任何 storeDir 下面再拼自己的版本目录（上面第二个路径末尾那一段），所以**写 storeDir 修不好**，自动回滚也会以同样的方式失败。${detail}\n出路（任选）：\n  1) 用建这份 node_modules 的那个 pnpm 大版本重新执行——${recorded === null ? '版本号写在 profile 的 node_modules/.modules.yaml 里（packageManager）' : `即 pnpm ${recorded}`}，装好后让它排在 PATH 前面；\n  2) 或者留在这个新大版本上，清空 node_modules 重新安装（包会重新下载）。 / this profile's node_modules was built by a different pnpm${named === '' ? '' : ` (${recorded})`} major than the one now running: pnpm appends its own store-version segment under whatever storeDir says (the second path above ends with it), so **writing storeDir cannot fix this**, and the automatic rollback fails the same way.${detail}\nTwo ways out: 1) run the pnpm major that built this node_modules — ${recorded === null ? 'its version is recorded in the profile’s node_modules/.modules.yaml (packageManager)' : `pnpm ${recorded}`} — with it ahead of the current one on PATH; or 2) stay on the new major and reinstall node_modules from scratch (every package is downloaded again).`,
      }
    }
    // The paths pnpm names are the whole diagnosis, so when its wording
    // changes and they cannot be read, say so instead of inventing them — and
    // still leave the reader with the key (`storeDir`) and the check
    // (`pnpm store path`), because an unreadable path is not a missing remedy.
    if (linked === undefined) {
      return {
        code: 'unexpected-store',
        recoverable: false,
        message: `这个 profile 的 node_modules 链接到的 pnpm store，和 pnpm 现在解析出的 store 不是同一个，pnpm 因此拒绝这个 profile 的所有安装与卸载。这次没能从 pnpm 的输出里读出两个路径（它的措辞变了），请按上面的原文核对。修法是在 profile 的 pnpm-workspace.yaml 里用驼峰 \`storeDir\` 指定记录里的那个 store（单引号），改完用 \`pnpm store path\` 验证；注意环境变量 PNPM_CONFIG_STORE_DIR 比这个文件优先，而 kebab 写法 \`store-dir\` 会被 pnpm 忽略。\`pnpm install --store-dir\` 不是修复。 / this profile's node_modules is linked to a different pnpm store than the one pnpm now resolves, so pnpm refuses every install and uninstall for it. This time the two paths could not be read from pnpm's output (its wording changed) — check the text above. The fix is to name the recorded store in the profile's pnpm-workspace.yaml under the camelCase key \`storeDir\` (single-quoted), then verify with \`pnpm store path\`; note that the environment variable PNPM_CONFIG_STORE_DIR outranks that file, and the kebab spelling \`store-dir\` is ignored. \`pnpm install --store-dir\` is not a fix.`,
      }
    }
    const advice = storeRelinkAdvice(linked, wanted, context?.profileDirectory)
    return {
      code: 'unexpected-store',
      recoverable: false,
      message: `这个 profile 的 node_modules 链接到的 pnpm store，和 pnpm 现在解析出的 store 不是同一个，pnpm 因此拒绝这个 profile 的所有安装与卸载。典型触发是把 $DSH_HOME 或 pnpm 的 store 移到另一个盘：搬迁前建的 node_modules 记着旧盘上的 store，而 pnpm 会按新位置另选一个（#244 的另一种触发，见 #715）。${detail}\n${advice.zh}\n注意 \`pnpm install --store-dir <路径>\` **不是修复**：它只对那一次命令生效，也不会改写 node_modules/.modules.yaml 里的记录，所以下一条命令会报同样的错（pnpm 11.7 与 11.22 实测）。想改用 pnpm 现在解析出的那个 store 也行，但那要求清空并重装整个 node_modules（包全部重新下载），代价由你决定。 / this profile's node_modules is linked to a different pnpm store than the one pnpm now resolves, so pnpm refuses every install and uninstall for it. The usual trigger is moving $DSH_HOME or the pnpm store to another drive: a node_modules built before the move records the old disk's store while pnpm selects one for the new location (the other trigger for #244, see #715).${detail}\n${advice.en}\nNote that \`pnpm install --store-dir <path>\` is NOT a fix: it applies to that one command and does not rewrite the record in node_modules/.modules.yaml, so the next command fails exactly the same way (measured on pnpm 11.7 and 11.22). Switching to the store pnpm now resolves is also possible, but it requires purging and reinstalling the whole node_modules (every package re-downloaded) — your call, not the market's.`,
    }
  }
  // #367: pnpm verifies every tarball resolution in the lockfile before it
  // performs ANY add/remove. One old or half-written entry without an
  // integrity hash therefore blocks unrelated plugin operations too.
  //
  // Do not auto-repair this. Computing and writing a hash means choosing to
  // trust the bytes currently served by the URL, which is a supply-chain
  // decision the market cannot safely make for the user. So the ONE thing
  // this message has to get right is WHICH entry to remove — see
  // integrityViolators for why that was previously lost on pnpm 11.
  if (output.includes('ERR_PNPM_MISSING_TARBALL_INTEGRITY')) {
    const named = integrityViolators(withDecodedPnpmDiagnostics(output))
    // Only a single unambiguous name goes in `pkg`: callers treat it as "the
    // package this failure is about", which a list is not.
    const pkg = named.length === 1 ? named[0] : undefined
    const zh = named.length === 0 ? '' : `（${named.join('、')}）`
    const en = named.length === 0 ? '' : ` (${named.join(', ')})`
    return {
      code: 'missing-tarball-integrity',
      recoverable: false,
      pkg,
      message: `profile 的 pnpm-lock.yaml 里有 tarball 依赖${zh}缺少 integrity，pnpm 因此拒绝这个 profile 里的所有安装和卸载——包括卸载它自己，所以装不回来也删不掉。这种条目通常是旧版市场留下的：它把 GitHub 插件写成了带镜像前缀的 tarball 地址，pnpm 认不出那是 GitHub，就要求一个它自己从不为 GitHub 源写入的校验值。新版市场改为交给 pnpm 原生的 GitHub 地址，不会再产生这种条目（#385）。请在 pnpm-lock.yaml 里删掉上面点名的那条依赖记录后重试，市场会用当前方式把它重新装回来；不要删整个 pnpm-lock.yaml，那会让其余插件全部重新解析版本。市场不会自动为未经验证的字节生成校验值 / a tarball dependency${en} in this profile's pnpm-lock.yaml has no integrity, so pnpm refuses every install and uninstall in this profile — including uninstalling that dependency itself, so it can be neither repaired nor removed. Entries like this usually come from an older market version, which installed GitHub plugins from a mirror-prefixed tarball URL: pnpm cannot tell that is GitHub, so it demands a checksum it never writes for GitHub sources. Current versions hand pnpm its own native GitHub target instead and no longer produce such entries (#385). Delete the named dependency's entry from pnpm-lock.yaml and retry — the market will reinstall it the current way. Do not delete the whole pnpm-lock.yaml; that re-resolves the versions of every other plugin too. The market will not generate a checksum for unverified bytes automatically`,
    }
  }
  // #455 by @Asheblog: pnpm 11's supply-chain check compares every lockfile tarball URL
  // against the registry's published metadata. A lockfile generated against
  // registry.npmjs.org fails wholesale when the profile resolves a mirror
  // registry (npmmirror), because the mirror's metadata names its own
  // tarball host. pnpm refuses every operation while the mismatch stands,
  // and the same check runs inside a git-hosted package's own build — which
  // is how a floating github: dependency can break updates of unrelated
  // plugins (the inner failure surfaces as ERR_PNPM_PREPARE_PACKAGE).
  if (output.includes('ERR_PNPM_TARBALL_URL_MISMATCH')) {
    const diagnostic = withDecodedPnpmDiagnostics(output)
    const NAME = String.raw`(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*`
    const named = [...diagnostic.matchAll(new RegExp(String.raw`(?<![\w./:@-])(${NAME})@[A-Za-z0-9._+-]+ has a tarball URL`, 'gi'))]
      .map(match => match[1])
      .filter((name, index, all) => all.indexOf(name) === index)
    const pkg = named.length === 1 ? named[0] : undefined
    const zh = named.length === 0 ? '' : `（${named.join('、')}）`
    const en = named.length === 0 ? '' : ` (${named.join(', ')})`
    return {
      code: 'tarball-url-mismatch',
      recoverable: false,
      ...(pkg === undefined ? {} : { pkg }),
      message: `pnpm-lock.yaml 里有一些条目的 tarball 地址与当前 registry 发布的元数据不一致${zh}，pnpm 11 的供应链检查因此拒绝这个 profile 里的所有操作。这通常发生在镜像 registry（如 npmmirror）与用 npmjs.org 生成的 lockfile 相遇时——例如某个 git 插件仓库自带的 lockfile。可以按 pnpm 的提示执行 pnpm clean --lockfile 后重新安装，或把 registry 切回生成该 lockfile 的源 / some entries in pnpm-lock.yaml have tarball URLs that do not match the current registry's published metadata${en}; pnpm 11's supply-chain check therefore refuses every operation in this profile. This usually happens when a mirror registry (e.g. npmmirror) meets a lockfile generated against npmjs.org — for example a git-hosted plugin repository's own lockfile. Run pnpm clean --lockfile and reinstall as pnpm suggests, or switch the registry back to the source the lockfile was generated against`,
    }
  }
  // #222 by @MicroMilo: a patch in the profile that no longer applies.
  //
  // pnpm exits 1 (verified against 10.29.3) but it has ALREADY written the
  // package — unpatched. So the profile is left holding the pristine version
  // the patch existed to fix, and the damage shows up at the next boot as
  // "failed to load plugins" rather than here, where it happened.
  //
  // Almost always the package moved the file the patch names: the reported
  // case patched `client/client.js` in a package that had started shipping
  // `lib/client.js`. That is not something the market can repair — the patch
  // is the user's, and guessing a new target would be inventing a change
  // they did not write — so it says exactly what is wrong and where.
  if (output.includes('ERR_PNPM_PATCH_FAILED')) {
    const patch = /Could not apply patch (\S+)/.exec(output)?.[1]
    const which = patch === undefined ? '' : `（${patch}）`
    const whichEn = patch === undefined ? '' : ` (${patch})`
    return {
      code: 'patch-failed',
      recoverable: false,
      message: `profile 里的一个 pnpm 补丁打不上了${which}。pnpm 会继续把这个包装上，但装的是没打补丁的原版——通常下次启动才会以「插件加载失败」暴露出来。多半是包升级后挪动了补丁指向的文件（例如补丁改的是 client/client.js，而新版本发的是 lib/client.js）。请更新或删掉这个补丁文件，以及 profile package.json 里 pnpm.patchedDependencies 中对应的那一条 / a pnpm patch in this profile no longer applies${whichEn}. pnpm still installs the package, but unpatched — which usually surfaces at the next boot as "failed to load plugins" rather than here. The usual cause is the package moving the file the patch targets (for example a patch against client/client.js when the release now ships lib/client.js). Update or remove that patch file and its entry under pnpm.patchedDependencies in the profile's package.json`,
    }
  }
  // #740 by @lws2004: the other half of the story above. `patchedDependencies`
  // keys on `pkg@exactVersion`, and once the installed version moves past that
  // key pnpm 12 treats the stale patch as a HARD error: it writes NOTHING at
  // all. So an update of that plugin is refused in full — the version stays
  // where it was, the market's own log holds only exit=1, and the user reads
  // "the update did not apply" for what is really a patch that no longer
  // matches. Unlike ERR_PNPM_PATCH_FAILED there is no unpatched install to
  // discover later, which makes this the more confusing of the two. The patch
  // is the user's, so the market names the entries and says where to fix them
  // rather than guessing a retarget.
  if (output.includes('ERR_PNPM_UNUSED_PATCH')) {
    // `[^\n"]+`: the same sentence also arrives inside the ndjson stream,
    // where it ends at a quote rather than at the line — matching to the line
    // end there captured `"}}` as part of the package name.
    const unused = /The following patches were not used:\s*([^\n"]+)/
      .exec(withDecodedPnpmDiagnostics(output))?.[1]
    const named = unused === undefined
      ? []
      : unused.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
    const which = named.length === 0 ? '' : `（${named.join('、')}）`
    const whichEn = named.length === 0 ? '' : ` (${named.join(', ')})`
    return {
      code: 'unused-patch',
      recoverable: false,
      pkg: named.length === 1 ? named[0] : undefined,
      message: `profile 里的 pnpm 补丁有一条已经用不上了${which}：patchedDependencies 是按「包名@精确版本」钉的，而这次要装的版本已经越过它，pnpm 12 因此判定整条命令失败——它什么都没写，所以看起来像「点了更新没反应」。要么把补丁更新到新版本、并把 profile package.json 里 pnpm.patchedDependencies 的键改成「包名@新版本」，要么在新版本已经自带这个修复时直接删掉这一条和对应的补丁文件 / a pnpm patch in this profile is no longer used${whichEn}: patchedDependencies keys on "package@exactVersion", and the version being installed has moved past that key, so pnpm 12 fails the WHOLE command and writes nothing at all — which is why the update looks like it simply did not apply. Either retarget the patch to the new version and change its pnpm.patchedDependencies key in the profile's package.json to "package@newVersion", or — when the new release already carries that fix — drop the entry and its patch file`,
    }
  }
  if (output.includes('ERR_PNPM_ADDING_TO_ROOT')) {
    return {
      code: 'adding-to-root',
      recoverable: false,
      message: 'pnpm 拒绝在 workspace 根目录安装（缺少 -w）。这是市场的 bug，请升级 dshmarket 到最新版 / pnpm refused to add at a workspace root (missing -w); this is a market bug — please update dshmarket',
    }
  }
  if (/--workspace-root may only be used inside a workspace/i.test(output)) {
    return {
      code: 'not-a-workspace',
      recoverable: false,
      message: 'profile 目录不是 pnpm workspace，却传入了 -w。这是市场的 bug，请升级 dshmarket 到最新版 / -w was passed but the profile is not a pnpm workspace; this is a market bug — please update dshmarket',
    }
  }
  // #39: once a release younger than minimumReleaseAge is in the lockfile
  // (fresh install or a force-update), pnpm 11 verifies the WHOLE lockfile
  // before ANY later mutation — uninstalling even an unrelated plugin fails
  // (MINIMUM_RELEASE_AGE_VIOLATION), and a later add can fail re-resolving
  // the young dep (NO_MATURE_MATCHING_VERSION). Recovery is a one-shot
  // --config.minimum-release-age=0 retry, automated in withHoistRecovery.
  //
  // That gate has a THIRD face, and it is the one that fails AFTER the
  // lockfile check has said yes. pnpm skips that check when the verification
  // cache holds a run whose recorded window is at least as wide as the
  // current one (`canTrustPastCheck`: past >= current, pnpm's own
  // lockfile-verified cache), and the resolver then applies the same policy
  // from scratch. A re-resolved dependency still inside the window comes back
  // as a `policyViolation`, which the CLI only knows how to consume through a
  // handler it never wires on this call path — so it throws
  // RESOLUTION_POLICY_VIOLATIONS_UNHANDLED instead of reporting anything the
  // user can act on. Measured on the bundled pnpm 11.7.0 (DSH Desktop), with
  // a cached pass in place: verification prints "passes supply-chain
  // policies", and the next phase dies with "2 resolution-policy violations
  // were produced but no handleResolutionPolicyViolations callback was wired".
  // Same cause, same cure as the two shapes above — pnpm's hint names
  // `setupPolicyHandlers`, which an integration calling the CLI cannot wire,
  // so the only answer is the one-shot override. Classifying it here is what
  // connects it to that retry; without it the raw internal hint was surfaced.
  // ...unless the lockfile is what is actually wrong (#1075). A profile whose
  // lockfile is missing an entry makes pnpm re-resolve, and the resolver then
  // applies the fresh-release policy from scratch — so the SAME log carries
  // the lockfile's own error AND this policy code as collateral. Waiting or
  // retrying cannot repair a missing lockfile entry, and the one-shot override
  // this branch exists to trigger only lifts the age window, so classifying
  // the pair as a wait names the wrong cause and promises a retry that must
  // fail. The lockfile diagnoses below say what it is and how to repair it.
  const lockfileContradictsItself = output.includes('ERR_PNPM_OUTDATED_LOCKFILE')
    || output.includes('ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY')
    || /Broken lockfile/.test(output)
  if (!lockfileContradictsItself && (output.includes('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION')
    || output.includes('ERR_PNPM_NO_MATURE_MATCHING_VERSION')
    || output.includes('ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED'))) {
    return {
      code: 'release-age-violation',
      recoverable: false,
      message: releaseAgePublicationTimesKnown(output)
        ? 'pnpm 报告有版本还在新版本等待期内，本次改动被拒绝。等安全等待期结束后再试；若仍失败，请导出日志反馈 / pnpm reports a release is still inside the fresh-release wait and refused this change. Try again after the safety wait; if it still fails, export the log for troubleshooting'
        : 'pnpm 的安全等待期校验未通过，本次改动被拒绝。发布时间信息可能缺失，仅等待不一定能解决。请导出日志反馈 / pnpm could not verify the safety wait and refused this change. Publication time may be missing; waiting alone may not help. Export the log for troubleshooting',
    }
  }
  // DSH 0.2.1 enforces the compatibility gate ITSELF, at install time, in the
  // CLI — so the market's own "you insisted, go ahead" path no longer
  // overrides it: the command exits 1 with `dsh: installation rejected:` and
  // names an exact-version exemption the user can grant. Before this branch
  // that wall of text was what the update dialog showed, and it read like a
  // market failure (#404's question, answered by the host).
  if (output.includes('dsh: installation rejected:') && /is incompatible with dsh \d/.test(output)) {
    const requirement = /requirements (\{[^}]*\})/.exec(output)?.[1] ?? ''
    // #1210: which SIDE of the range the host sits on decides what the user can
    // do about it, and both sides land in this one branch. The old text named
    // one direction only ("needs a newer DSH"), so a release whose ceiling is
    // BELOW the running host — @anionex/dsh-vision-toolkit capping at
    // 0.2.2-rc.2 on a 0.2.2-rc.3 host — told the reader to upgrade a host that
    // was already ahead, and pointed the report at the host instead of the
    // plugin. Direction comes from the same predicate the pre-flight uses
    // (`classifyPeer` → belowMin/aboveMax), not from a second one written here.
    const exemption = '确实要装这一个，需要先在宿主的插件管理器（或 dsh 的 allow-version）里为这个具体版本授权，再重试'
    const exemptionEn = 'to install this exact one anyway, grant the host\'s exact-version exemption for it first (plugin manager, or dsh\'s allow-version) and retry'
    const declared = requirement === '' ? '' : `（它声明的需求：${requirement}）`
    const declaredEn = requirement === '' ? '' : ` (it declares ${requirement})`
    const side = rejectedSide(output)
    if (side === 'plugin-too-old') {
      const host = hostVersionInRejection(output) ?? '当前版本'
      return {
        code: 'host-incompatible-install',
        recoverable: false,
        message: `这个插件的兼容上界低于当前运行的 DSH ${host}，宿主在安装时自己拒绝了${declared}——是插件还没适配这个宿主版本，不是宿主落后。等插件发布覆盖 ${host} 的新版本，或改装一个仍覆盖它的旧版插件；${exemption} / this plugin's compatible ceiling is below the running DSH ${host}, and the HOST refused the install itself${declaredEn} — the plugin has not caught up with this host line, the host is not behind. Wait for a plugin release that covers ${host}, or install an older plugin version that still does; ${exemptionEn}`,
      }
    }
    if (side === 'host-too-old') {
      return {
        code: 'host-incompatible-install',
        recoverable: false,
        message: `这个版本要求的 DSH 比当前运行的新，宿主在安装时自己拒绝了${declared}。换一个兼容的版本即可；${exemption} / this release needs a newer DSH than the one running, and the HOST refused the install itself${declaredEn} — not the market's check. Pick a compatible version; ${exemptionEn}`,
      }
    }
    // Neither side is provable from the host's own text (an unparseable range,
    // several declarations pointing opposite ways, or a rejection the two
    // bounds do not explain). Keep the facts and name no direction.
    return {
      code: 'host-incompatible-install',
      recoverable: false,
      message: `宿主在安装时以「与当前运行的 DSH 不兼容」为由拒绝了${declared}。换一个兼容的版本即可；${exemption} / the HOST refused the install as incompatible with the running DSH${declaredEn} — not the market's check. Pick a compatible version; ${exemptionEn}`,
    }
  }
  // #69: pnpm >= 10 blocks dependency build scripts by default. The install
  // route has long surfaced this via the approve-builds banner (#6, #56),
  // but as a hard failure (pnpm 11 exits 1) the raw stack leaked through —
  // and the update route showed it verbatim.
  if (output.includes('ERR_PNPM_IGNORED_BUILDS')) {
    return {
      code: 'ignored-builds',
      recoverable: false,
      message: '有依赖需要执行构建脚本，被 pnpm 默认拦截。点击「允许构建脚本并重试」放行后重试即可 / a dependency needs to run build scripts, which pnpm blocks by default — click "Allow build scripts and retry" to approve and retry',
    }
  }
  // #68: git-hosted packages with a prepare/prepack script are rejected in
  // pnpm's FETCHER, before anything lands in node_modules — so the package
  // the user must approve is not installed yet, and pnpm's own hint names a
  // commit-pinned codeload URL that changes on every push.
  // #701: pnpm 12's native engine (pnpm-native) aborting on an allocation it
  // cannot get — "memory allocation of 5368709120 bytes failed", Windows exit
  // 3221226505 (0xC0000409, how a Rust abort ends there). Reported with an
  // A/B: on pnpm 12.5.1 every run with `autoInstallPeers: false` in the
  // workspace file (DSH writes it into every profile) aborted at ~5 GB peak
  // RSS, every run without it passed at ~80 MB, with free memory to spare.
  // Nothing about the plugin being installed; not something a retry of the
  // same command changes on the reporter's data, so none is attempted.
  //
  // #1466: the exit code is only a fallback for when the abort text was lost.
  // 0xC0000409 also turns up on ordinary failures — the #927 same-argv retry
  // against a mirror that has not synced the exact version ended that way —
  // and when pnpm printed an ERR_PNPM_* code, the named error below is the
  // real cause. Letting the bare code win told a pnpm 11 user to install
  // pnpm 11 and hid the mirror-sync explanation.
  const namedPnpmError = /ERR_PNPM_[A-Z0-9_]+/.test(output)
  if (/memory allocation of \d+ bytes failed/.test(output)
    || (exitCode === 3221226505 && !namedPnpmError)) {
    return {
      code: 'native-oom',
      recoverable: false,
      message: 'pnpm 12 的原生引擎在处理这个 profile 时耗尽了内存并中止——和要安装的插件无关。在 pnpm 修复之前，请改用 pnpm 11（npm install -g pnpm@11）后再试。 / pnpm 12\'s native engine ran out of memory on this profile and aborted — the plugin being installed is not the cause. Until pnpm fixes it, switch to pnpm 11 (npm install -g pnpm@11) and try again.',
    }
  }
  // #698: pnpm 10.26+ and 11.0–11.5 read an allowBuilds key as
  // `name@<version union>`, so a git or archive source there fails the WHOLE
  // workspace file — every pnpm command in the profile, not the one plugin.
  // Named separately from any install failure because the cure is in the
  // profile's own pnpm-workspace.yaml, which withHoistRecovery repairs.
  {
    const found = /ERR_PNPM_INVALID_VERSION_UNION[\s\S]*?Found: \\?"([^"\\]+)\\?"/.exec(output)
    if (found !== null && /@(?:git\+|https?:)/.test(found[1]!.slice(1))) {
      return {
        code: 'unparseable-build-key',
        recoverable: false,
        pkg: found[1],
        message: `这个版本的 pnpm 读不懂 allowBuilds 里的 git 来源键（${found[1]}），整个 profile 的包操作都会因此失败 / this pnpm version cannot read a git-source key in allowBuilds (${found[1]}), which fails every package operation in the profile`,
      }
    }
  }
  // #596: the ssh half of #587. git asks for a passphrase (or a host-key
  // confirmation) on a terminal a spawned child does not have; the market
  // closes that prompt with `BatchMode=yes` so the question becomes a fast
  // failure instead of a fifteen-minute hang. This is that failure, and it
  // needs its own message because git's own words send the reader to the
  // wrong place: `Permission denied (publickey)` reads as "your key is
  // wrong", and the key is usually fine — it wants a passphrase, and the
  // channel that would have asked for it is exactly what was shut.
  if (/Permission denied \(publickey\)|Could not read from remote repository/.test(output)) {
    return {
      code: 'ssh-auth-failed',
      recoverable: false,
      message: 'git 无法在无人值守的情况下完成 SSH 认证。如果你的 SSH key 设了密码，请用 ssh-agent（ssh-add），或自己设置 GIT_SSH_COMMAND 指向你的命令，市场不会覆盖它。 / git could not complete SSH authentication unattended. If your SSH key has a passphrase, use ssh-agent (ssh-add), or set GIT_SSH_COMMAND to your own command — the market leaves yours alone.',
    }
  }
  // #1090: git exited 128 because the remote could not be reached over the
  // configured proxy or network. Classify it directly so the update route does
  // not bury the cause behind an unrelated rollback-unavailable warning, and
  // keep `recoverable: false` so an unreachable local proxy is not blindly
  // retried as a transient npm hiccup.
  if (/fatal:\s+unable to access/i.test(output)) {
    const gitNetwork = parseGitNetworkFailure(withDecodedPnpmDiagnostics(output))
    if (gitNetwork !== null) {
      const zhHost = gitNetwork.host === undefined ? '' : `（${gitNetwork.host}）`
      const enHost = gitNetwork.host === undefined ? '' : ` (${gitNetwork.host})`
      const message = gitNetwork.viaProxy
        ? gitNetwork.proxy !== undefined
          ? `git 无法连接远程仓库${zhHost}：通过代理 ${gitNetwork.proxy} 连接失败，可能是本机代理未启动或地址不可用。请检查代理或网络设置后重试 / git could not reach the remote repository${enHost}: connecting through proxy ${gitNetwork.proxy} failed, likely because the local proxy is not running or is unreachable. Check your proxy or network settings and retry`
          : `git 无法连接远程仓库${zhHost}：通过代理连接失败，可能是代理未启动、拒绝连接或配置有误。请检查代理或网络设置后重试 / git could not reach the remote repository${enHost}: connecting through the proxy failed, likely because the proxy is not running, refused the connection, or is misconfigured. Check your proxy or network settings and retry`
        : `git 无法连接远程仓库${zhHost}：网络连接失败或超时。请检查网络连接或代理设置后重试 / git could not reach the remote repository${enHost}: the network connection failed or timed out. Check your network or proxy settings and retry`
      return {
        code: 'git-network-failed',
        recoverable: false,
        message,
      }
    }
  }
  if (output.includes('ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED')) {
    return {
      code: 'git-prepare-not-allowed',
      recoverable: false,
      message: '这个 git 插件需要在安装时执行构建脚本，被 pnpm 默认拦截。点击「允许构建脚本并重试」放行后重试即可 / this git-hosted plugin needs to run its build script at install time, which pnpm blocks by default — click "Allow build scripts and retry" to approve and retry',
    }
  }
  // #455 by @Asheblog: a git-hosted package with a prepare/prepack script failed its own
  // build. pnpm runs `pnpm install` inside the fetched repository and
  // rethrows the inner failure as ERR_PNPM_PREPARE_PACKAGE with only a
  // one-line summary — the inner diagnostics (which package, which registry)
  // are not propagated, so the user sees "pnpm install Exit status 1" with no
  // cause. The most common cause on pnpm 11 is the repository's own
  // pnpm-lock.yaml failing the supply-chain check against a mirror registry
  // (tarball URLs pointing at registry.npmjs.org while the profile resolves
  // npmmirror); the repository's build script itself failing, or a network
  // problem, are the other ones.
  if (output.includes('ERR_PNPM_PREPARE_PACKAGE')) {
    const diagnostic = withDecodedPnpmDiagnostics(output)
    const named = /Failed to prepare git-hosted package fetched from "https:\/\/codeload\.github\.com\/[^"]+":\s*((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@[A-Za-z0-9._+-]+/i
      .exec(diagnostic)?.[1]
    const zh = named === undefined ? '' : `（${named}）`
    const en = named === undefined ? '' : ` (${named})`
    return {
      code: 'git-prepare-failed',
      recoverable: false,
      ...(named === undefined ? {} : { pkg: named }),
      message: `git 插件${zh}在安装时需要执行它自己仓库里的构建脚本（pnpm install），但构建失败了。最常见的原因是仓库自带的 pnpm-lock.yaml 与你的 registry 不兼容：lockfile 里的 tarball 地址指向 registry.npmjs.org，而你的 registry 是镜像（如 npmmirror），pnpm 11 的供应链检查会拒绝整个 lockfile；也可能是仓库的构建脚本本身报错或网络问题。可以先把这个依赖固定到已知可用的 commit（github:owner/repo#<commit>）再更新其他插件，或临时把 registry 切到 npmjs.org 重试 / a git-hosted plugin${en} failed to run its own build (pnpm install) during install. The most common cause is the repository's pnpm-lock.yaml being incompatible with your registry: its tarball URLs point at registry.npmjs.org while your registry is a mirror (e.g. npmmirror), which pnpm 11's supply-chain check rejects; the repository's build script itself failing, or a network problem, are the other causes. Pin that dependency to a known-good commit (github:owner/repo#<commit>) before updating other plugins, or temporarily switch the registry to npmjs.org and retry`,
    }
  }
  // #65: a dependency that no longer resolves — an unpublished package left
  // in the manifest by an earlier failed operation (pnpm writes package.json
  // before it finishes), or a private-registry package without credentials.
  // pnpm re-resolves EVERY direct dependency on any add, so one ghost entry
  // blocks all later installs, of anything.
  if (output.includes('ERR_PNPM_FETCH_404')) {
    if (/codeload\.github\.com\/[^/\s]+\/[^/\s]+\/tar\.gz\/[0-9a-f]{40}(?:[0-9a-f]{24})?(?=[:\s]|$)/i.test(output)) {
      return {
        code: 'fetch-404',
        recoverable: false,
        message: 'GitHub 找不到这个版本。它可能已被移除。请刷新目录后重试。 / GitHub could not find this version. It may have been removed. Refresh the catalog and try again.',
      }
    }
    const pkg = /GET\s+\S*\/([^/\s]+):/.exec(output)?.[1].replace(/%2[Ff]/g, '/')
    // The URL is either the package itself (`…/@types/retry`) or its tarball
    // (`…/@types/retry/-/retry-0.12.0.tgz`). `pkg` stays the last path segment
    // either way — the install route compares it against the tarball name to
    // tell "this mirror has not synced that release" from a ghost entry — but
    // a `.tgz` file name is not something the user can look up in their
    // package.json, so the sentence names the package in the path above it.
    const owner = pkg === undefined || !/\.tgz$/u.test(pkg) ? undefined : tarballOwner(output)
    const shown = owner ?? pkg
    // A 404 for the DOWNLOAD of a version the registry's document lists is a
    // mirror that has the release's metadata but not its file yet — the
    // Tencent mirror, an hour after dshmarket 1.81.1 was published, refused
    // the market's own update this way. A ghost entry 404s on the package
    // document instead. "Delete that line from package.json" is the wrong
    // advice here: for the market it would delete the market. Same code, so
    // every recovery that keys on `fetch-404` still runs.
    const tarballVersion = owner === undefined || pkg === undefined
      ? undefined
      : pkg.slice(owner.slice(owner.lastIndexOf('/') + 1).length + 1, -'.tgz'.length) || undefined
    if (owner !== undefined && tarballVersion !== undefined) {
      return {
        code: 'fetch-404',
        recoverable: false,
        pkg,
        message: `当前下载线路暂时拿不到 ${owner} ${tarballVersion} 的安装包。常见原因是线路还没同步刚发布的版本，不是你这边的问题。请过一会儿再试；若下载区域是中国大陆，也可改成「全球」后再试 / this download route cannot serve the package file for ${owner} ${tarballVersion} yet. Usually the route has not synced a just-published release; nothing on your side is wrong. Try again in a while; if Download region is China mainland, you can also switch it to Global and retry`,
      }
    }
    const zh = shown === undefined ? '' : `（${shown}）`
    const en = shown === undefined ? '' : ` (${shown})`
    return {
      code: 'fetch-404',
      recoverable: false,
      pkg,
      message: `有一个依赖在 registry 上不存在${zh}，pnpm 因此拒绝任何安装操作。它可能是之前失败操作残留在 profile package.json 里的幽灵依赖（可手动删除该行），也可能是需要登录的私有包 / a dependency cannot be resolved from the registry${en}; pnpm refuses every install while it is present. It may be a ghost entry left in the profile's package.json by an earlier failed operation (remove that line by hand), or a private package needing registry credentials`,
    }
  }
  // #569: a host peer that only ever published pre-releases (e.g.
  // `@deepseek-ai/dsh-tools` with nothing above `-rc.*`) resolves to NO
  // stable version, and pnpm reports ERR_PNPM_NO_MATCHING_VERSION — the
  // package exists, the requested range matches nothing. This is the same
  // unpublished-host-peer shape #289 recovers from, just with a different
  // error code, so the classifier names it separately and the #289 retry
  // shares it via install.ts's gate. Real output (pnpm 12.4.1): see
  // tests/pnpm-compat.spec.ts, which pins this wording.
  //
  // #927: when the request is an EXACT version (name@1.2.3) that this
  // registry cannot see yet — often a mirror whose `/latest` moved ahead of
  // its packument — the generic "withdrawn or never published" sentence is
  // wrong. That shape gets its own code so withHoistRecovery can retry the
  // same argv once (re-fetch packument) and the UI can say "not synced yet".
  if (output.includes('ERR_PNPM_NO_MATCHING_VERSION')) {
    const asked = /No matching version found for\s+((?:@[^/\s]+\/)?[^@\s]+)@([^\s]+)/.exec(output)
    const pkg = asked?.[1]
      ?? /GET\s+\S*\/([^/\s]+):/.exec(output)?.[1].replace(/%2[Ff]/g, '/')
    const requested = asked?.[2]
    const zh = pkg === undefined ? '' : `（${pkg}）`
    const en = pkg === undefined ? '' : ` (${pkg})`
    const hostPeer = pkg !== undefined && HOST_NAMESPACE_RE.test(pkg)
    if (hostPeer) {
      return {
        code: 'no-matching-version',
        recoverable: false,
        pkg,
        message: `插件声明依赖的宿主包${zh}在 registry 上没有满足其版本范围的发布版（宿主运行时会自带它，npm 上不会出现这个版本）。市场会自动重试一次，放行这条 peer 依赖 / a plugin's declared host peer${en} has no published version satisfying its range — the runtime provides it, so npm carries no such version. The market retries once with that peer exempted from auto-install`,
      }
    }
    const exact = requested !== undefined
      && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(requested)
    if (exact) {
      const pin = pkg === undefined ? requested : `${pkg}@${requested}`
      const latest = pkg === undefined
        ? undefined
        : new RegExp(
          `The latest release of\\s+${pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+is\\s+"([^"]+)"`,
          'i',
        ).exec(output)?.[1]
      const latestZh = latest === undefined ? '' : `（它目前看到的最新是 ${latest}）`
      const latestEn = latest === undefined ? '' : ` (it currently reports latest as ${latest})`
      return {
        code: 'exact-version-missing',
        recoverable: false,
        ...(pkg === undefined ? {} : { pkg }),
        message: `当前下载线路暂时找不到精确版本 ${pin}${latestZh}。常见原因是线路还没同步到刚发布的版本，不等于这个版本不存在。已自动重试一次仍失败——请稍后再试；若下载区域是中国大陆，也可改成「全球」后再试 / this download route cannot see the exact version ${pin} yet${latestEn}. Often the route has not synced a just-published release — that does not mean the version is missing from npm. One automatic retry failed too — try again shortly; if Download region is China mainland, you can also switch it to Global and retry`,
      }
    }
    return {
      code: 'no-matching-version',
      recoverable: false,
      ...(pkg === undefined ? {} : { pkg }),
      message: `插件声明的一个依赖版本范围在 registry 上没有可满足的版本${zh}，通常是该版本被弃用或从未发布 / a dependency of this plugin declared a version range with no matching release on the registry${en} — the range resolves to nothing (withdrawn or never published)`,
    }
  }
  // #808 by @Tofu707: the profile's own pnpm-lock.yaml is what is wrong, in
  // two shapes that pnpm reports with two codes and two different repairs, so
  // they are classified apart rather than merged into one answer.
  //
  // `lockfile-outdated` is tested first, because its anchor is a code and
  // nothing else. The sentence pnpm prints here also arrives WRAPPED across
  // lines in the human reporter ("… is not up" / "to date with
  // package.json."), so keying on that sentence instead of the code would miss
  // the form users actually see.
  //
  // The two failures do not happen in a fixed order, so nothing here — and
  // nothing in either message — claims which one a user meets first.
  //
  // `recoverable: false` on both: repeating the same command cannot help, the
  // lockfile has to change first.
  if (output.includes('ERR_PNPM_OUTDATED_LOCKFILE')) {
    return {
      code: 'lockfile-outdated',
      recoverable: false,
      message: 'profile 的 pnpm-lock.yaml 与 package.json 对不上：锁文件里记的 specifier 和 manifest 里声明的不是同一个，pnpm 因此在 frozen-lockfile 这一步直接拒绝，什么都没装。先备份一份 pnpm-lock.yaml，再在 profile 目录里重新生成锁文件（pnpm 最后一行会给出它自己那一版的命令；pnpm install --lockfile-only 也让锁文件与 package.json 对齐）后重试。这与「锁文件里缺条目」是两个不同的报错、对应两种不同的修法，两条命令不要互相套用（#808） / this profile\'s pnpm-lock.yaml does not match package.json: the specifier recorded in the lockfile is not the one the manifest declares, so pnpm refuses at the frozen-lockfile check and installs nothing. Back up pnpm-lock.yaml first, then regenerate the lockfile in the profile directory (pnpm\'s last line names the command for its own version; pnpm install --lockfile-only also realigns the lockfile with package.json) and retry. This is a different error with a different repair from a lockfile that is missing an entry — do not apply one repair to the other',
    }
  }
  // `lockfile-broken` is the lockfile contradicting ITSELF: an importer names
  // a dependency that has no entry under `packages:`. pnpm 11 and 12 word it
  // identically and both carry the code, so the rule keys on the code and on
  // pnpm's own phrase — and deliberately NOT on pnpm's closing `help:` line,
  // which drifts: 11.24.0 offers `pnpm install --no-frozen-lockfile` for this
  // failure while 12.8.1 offers `pnpm install --fix-lockfile` (and for the
  // outdated failure above it offers a third command again, `--lockfile-only`).
  // Measured 2026-10-08 against 11.24.0 and 12.8.1.
  //
  // Both shapes reach here whichever stream pnpm used. Market commands run with
  // `--reporter=ndjson`, and in that same measurement 11.24.0 wrote the error
  // record to stdout as one JSON line while 12.8.1 wrote nothing to stdout at
  // all (0 bytes) and put the error block on stderr as plain text.
  // withDecodedPnpmDiagnostics lifts the message out of the first form, and
  // both forms then carry these two strings verbatim.
  //
  // The missing entry is named in the message but deliberately NOT put in
  // `pkg`: callers read `pkg` as "the package this failure is about" and act on
  // it (the #289 peer retry, the #65 ghost-entry advice), and neither applies —
  // the repair is in the lockfile, not in the manifest entry.
  if (output.includes('ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY') || /Broken lockfile/.test(output)) {
    const broken = /no entry for '?([^'\s]+@[^'\s]+)'? in pnpm-lock\.yaml/i
      .exec(withDecodedPnpmDiagnostics(output))?.[1]
    const zh = broken === undefined ? '' : `（${broken}）`
    const en = broken === undefined ? '' : ` (${broken})`
    return {
      code: 'lockfile-broken',
      recoverable: false,
      message: `profile 的 pnpm-lock.yaml 自相矛盾：有个依赖在 importers 里记着，packages 里却没有它的条目${zh}，pnpm 因此在真正写 node_modules 的那一步拒绝整个命令。先备份一份 pnpm-lock.yaml；可以在 profile 目录先尝试 pnpm install --fix-lockfile，或在 importers 下删掉这个依赖的那条记录（它的名字、specifier、version 三行）再执行 pnpm install --no-frozen-lockfile --lockfile-only。修完后请再跑一次 pnpm install --frozen-lockfile 确认锁文件已恢复一致（--lockfile-only 退出 0 本身不算修好），然后重试。不要删掉整个 pnpm-lock.yaml，那会把其余插件的版本一起重新解析（#808） / this profile's pnpm-lock.yaml contradicts itself: a dependency is recorded in importers but has no entry under packages${en}, so pnpm refuses the whole command at the step that actually writes node_modules. Back up pnpm-lock.yaml first; try pnpm install --fix-lockfile in the profile directory, or remove that dependency's record from importers (its name, specifier and version lines) and run pnpm install --no-frozen-lockfile --lockfile-only. Verify the repair with pnpm install --frozen-lockfile afterward (a 0 exit from --lockfile-only alone does not prove the lockfile is consistent), then retry. Do not delete the whole pnpm-lock.yaml either: that re-resolves every other plugin's version too (#808)`,
    }
  }
  // #786 follow-up: pnpm could not replace one of the profile's own files —
  // `package.json`, `pnpm-lock.yaml` — or the lockfile it keeps INSIDE
  // `node_modules/.pnpm/lock.yaml`. None of these is a package directory.
  //
  // pnpm writes all of them through its bundled `write-file-atomic`, which does
  // ONE rename and no retry (measured on the bundled 11.7.0: the temp name is
  // `<file>.<hash>`, e.g. `pnpm-lock.yaml.3015012533`). Any momentary holder —
  // Defender scanning the just-written file, the Windows indexer, an editor —
  // fails the entire run. Measured on the reporter's own profile: 4 identical
  // `add` runs, the 4th failed this way and an immediate 5th succeeded.
  //
  // The `.pnpm/lock.yaml` shape is the SAME failure, not a lesser one: pnpm's
  // `writeLockfiles` writes the wanted lockfile and the current one through the
  // same write-file-atomic inside one `Promise.all` (pnpm 11.7.0, both the
  // equal-lockfile and the differing one branch). So a lock on the temp name
  // `…\.pnpm\lock.yaml.<hash>` fails the run exactly like a lock on
  // `pnpm-lock.yaml` — and answering it as the package-directory case below
  // would roll the profile's lockfile back over a `node_modules` that already
  // holds the new build, which is the desync this whole branch exists to stop.
  //
  // This must be answered BEFORE the package-directory branch below, whose
  // pattern is broad enough to swallow it: that branch blames the running host
  // for holding the plugin's files open and tells the user to quit DSH, which
  // is wrong here (nothing about the plugin is locked) and is the most
  // expensive advice available for a failure that a plain retry clears.
  //
  // `recoverable: false`, like the other same-argv retries (`transient-network`,
  // `fetch-timeout`): that flag means "re-running `pnpm install` is the
  // documented recovery", and no code reads it to decide a retry — the retry is
  // keyed on this code in `withHoistRecovery`. Marking it true would invite a
  // future reader to rebuild `node_modules` over a one-file rename.
  if (/(?:ERR_PNPM_)?EPERM[^\n]*rename[^\n]*(?:[\\/](?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)\.\d+|[\\/]\.pnpm[\\/]lock\.yaml\.\d+)/i.test(
    withDecodedPnpmDiagnostics(output),
  )) {
    return {
      code: 'profile-file-locked',
      recoverable: false,
      message: 'pnpm 写入 package.json 或 pnpm-lock.yaml 时被 Windows 拒绝了一下——通常是杀毒软件或索引服务正好在读这个刚写完的文件。插件本身没有被占用；市场已经自动重试过一次，还是失败，请再试一次 / Windows briefly refused pnpm\'s write of package.json or pnpm-lock.yaml — usually antivirus or the search indexer reading the file pnpm had just written. Nothing about the plugin is locked; the market already retried once and it still failed, so try again',
    }
  }
  // #389 by @qq1054435284: on Windows, pnpm stages the new version in a
  // sibling `<name>_tmp_<pid>_<n>` directory and renames it over the old one.
  // Windows refuses that rename while any file underneath the target is open,
  // and the process holding them is usually the one asking. POSIX does not
  // have this problem: replacing an open file there leaves the old inode
  // alive for whoever still holds it.
  //
  // Worded for the RENAME, not for an update (#441 by @yandidan1). The
  // reporter met this while INSTALLING — a reinstall of a plugin they had
  // just uninstalled — and was told their update had not applied, that their
  // existing version was intact, and to disable the plugin under Installed,
  // which they had already removed. The package pnpm names here is also not
  // necessarily a plugin: theirs was `node-hid`, a dependency.
  //
  // The native-module sentence is the part that makes the advice usable in
  // that case. Node never unloads a native addon: once a `.node` is loaded
  // there is no dlclose, so disabling the plugin, unmounting it, or
  // uninstalling it cannot release the file — only ending the process does.
  // That is why "uninstall, then install again" fails on Windows for those
  // plugins while it works for every other one.
  //
  // Not retried automatically. A retry from inside the same process cannot
  // win, because that process is the thing holding the handles; retrying
  // would only turn one clear failure into several slow ones. So this names
  // the cause and the ways out instead of guessing.
  // pnpm 12 (the native CLI) says it differently and carries no ERR_PNPM_
  // code: `failed to remove existing directory "…" prior to swap: …` — same
  // refused swap over the open directory, so the same answer.
  //
  // A Windows EPERM on a PROFILE file is NOT this case, and is answered
  // separately just above. pnpm's own write-file-atomic performs one rename
  // with no retry (measured on the bundled 11.7.0), so an antivirus scan, a
  // file indexer, or any process touching pnpm-lock.yaml for an instant fails
  // the whole run — after pnpm has already built and linked the new commit.
  // Reporting that as "the running host holds the plugin's files open" gave the
  // worst available advice (quit DSH), because the interference is momentary
  // and the next attempt succeeds.
  if (/ERR_PNPM_EPERM|EPERM: operation not permitted, rename|failed to remove existing directory .* prior to swap/i.test(output)) {
    // Read through the NDJSON reporter like the integrity classifier does:
    // in production this arrives JSON-escaped, so every separator is doubled
    // and a single-character class silently matches nothing.
    const diagnostic = withDecodedPnpmDiagnostics(output)
    const pkg = /node_modules[\\/]+((?:@[a-z0-9][a-z0-9._-]*[\\/]+)?[a-z0-9][a-z0-9._-]*)_tmp_\d+/i
      .exec(diagnostic)?.[1]?.replace(/\\+/g, '/')
    const zh = pkg === undefined ? '' : `（${pkg}）`
    const en = pkg === undefined ? '' : ` (${pkg})`
    return {
      code: 'windows-file-locked',
      recoverable: false,
      ...(pkg === undefined ? {} : { pkg }),
      message: `Windows 不允许替换正在被打开的文件。pnpm 要用新目录替换${zh === '' ? '一个已装好的包' : ` ${pkg!}`}，而它的文件正被运行中的 DeepSeek Harness 打开着，改名因此失败，这一步没有生效。\n要注意的是：pnpm 在重试改名之前会尽量把目标目录清掉，所以**被占用文件旁边的内容可能已经被删**——不一定只是「没换成」而已。市场遇到这种失败时不再尝试回滚（同一个改名会撞同一批句柄），而是把 package.json 与 pnpm-lock.yaml 恢复成操作前的样子，并检查原构建的入口是否还在——结论以那次检查为准。\n如果这个包带原生模块（.node 文件，例如 node-hid 这类），那么只停用、甚至卸载插件而不退出程序都不够：原生模块一旦被加载，在进程退出前都不会释放。刚卸载完立刻重装同一个插件在 Windows 上失败，通常就是这个原因。\n注意：这个包被锁住的时候，这个配置下**其他**插件的安装也会一起失败，不只是用到它的那一个。\n可行的做法：完全退出 DeepSeek Harness（不是刷新页面），重新启动后再操作一次；或退出后在命令行执行。如果重启后同一个包又被启动时加载、仍然失败，就先停用加载它的插件，再重启，操作完成后再启用它。杀毒软件或文件索引临时占用目录也会报同样的错，若都不适用可稍后重试。 / Windows will not replace a file that is open. pnpm tried to swap a new directory over${en === '' ? ' an installed package' : en}, whose files the running DeepSeek Harness holds open, so the rename failed and this step did not apply. Note that pnpm clears as much of the target directory as it can before retrying the rename, so content BESIDE the file it could not remove may already be gone — this is not always only "the swap did not happen". On this failure the market no longer attempts a rollback (the same rename would meet the same open handles); it restores package.json and pnpm-lock.yaml to how they were and then checks whether the previous build still has a loadable entry — that check is the answer. If that package ships a native module (a .node file, node-hid and friends), disabling the plugin — even uninstalling it — without quitting is not enough: once a native module is loaded it is not released until the process exits, which is the usual reason reinstalling a plugin right after uninstalling it fails on Windows. While that package is locked, every OTHER plugin operation that has to rewrite packages in this profile fails with it, not only the ones that use it. What works: quit DeepSeek Harness completely (not a page refresh), start it again, and repeat the operation; or run it from the command line with the app closed. If the same package is loaded at startup again and the retry still fails, disable the plugin that loads it, restart, update, and enable it again afterwards. Antivirus or a file indexer holding the directory produces the same error, so a later retry is worth trying if neither applies.`,
    }
  }
  // #83: pnpm replays the WHOLE dependency tree on every add/remove, so a
  // moment of network flakiness against ANY already-installed dependency
  // (codeload tarball, registry meta) fails the run — and the market then
  // reported "install failed" for a plugin that was perfectly fine, only for
  // a plain retry to succeed seconds later. withHoistRecovery retries once;
  // this message covers the case where the retry lost too.
  if (isTransientPnpmFailure(output)) {
    // Keep code `transient-network` so withHoistRecovery still does the #83
    // same-argv retry; only the final message changes when that retry lost
    // against the China mirror's tarball host (#926).
    if (isChinaMirrorTarballReset(output)) {
      return {
        code: 'transient-network',
        recoverable: false,
        message: '中国大陆下载线路在拉这个安装包时被断开了。再走同一条线路通常没用。打开设置，把「下载区域」改成「全球」，然后再装一次 / the China mainland download route was interrupted while fetching this package. Trying the same route again usually will not help. Open Settings, switch Download region to Global, and install again',
      }
    }
    // #1325: a Release asset is handed to pnpm as the entry's own URL, so the
    // download goes to github.com directly even when the region has proxies.
    // A transient failure here is therefore not fixed by another attempt on
    // the same route; say what the next step actually is.
    if (isGithubReleaseAssetDownload(output)) {
      return {
        code: 'transient-network',
        recoverable: false,
        message: '下载这个插件的安装包时没能连上 github.com。这个包放在 GitHub Release 上，pnpm 会按条目里的原地址直连下载，市场的下载区域不参与这一步。请换一个能访问 GitHub 的网络，或稍后再试。 / could not reach github.com while downloading this plugin\'s package. The package lives on a GitHub Release, and pnpm downloads it from the entry\'s original address directly — the market\'s Download region does not cover this step. Use a network that can reach GitHub, or try again later.',
      }
    }
    return {
      code: 'transient-network',
      recoverable: false,
      message: '拉取依赖时网络临时失败（不一定是你正在装的插件——安装会重放整个依赖树，任何一个既有依赖抖动都会中断）。已自动重试一次仍失败，请稍后再试 / a transient network failure while fetching dependencies (not necessarily the plugin you are installing — installs replay the whole dependency tree, so any existing dependency can hiccup); one automatic retry failed too — please try again shortly',
    }
  }
  // pnpm's per-request fetch timeout (#…): large tarballs (github: sources
  // fetch the whole repo even for a `#path:` subdirectory) on slow networks
  // blow pnpm's default 60s limit. A plain retry fails again at the same
  // limit, so withHoistRecovery retries with a longer fetchTimeout.
  if (isFetchTimeoutFailure(output)) {
    return {
      code: 'fetch-timeout',
      recoverable: false,
      message: '下载超时：这个插件的安装包较大（github 源会下载整个仓库）或网络较慢，pnpm 默认的单次请求 60 秒限制不够用。市场已用更长的超时自动重试一次；若仍失败，请稍后再试或检查网络 / download timed out: this plugin ships a large tarball (github sources download the whole repository) or your network is slow, and pnpm\'s default 60-second per-request limit was not enough; the market retries once with a longer timeout — if it still fails, try again later or check the network',
    }
  }
  if (output.includes('pnpm not found on PATH')) {
    return {
      code: 'pnpm-missing',
      recoverable: false,
      message: '找不到 pnpm，请先在市场页顶部一键安装组件 / pnpm is not on PATH — use the one-click setup at the top of the market page',
    }
  }
  // Reported by @screamff on #436: a `file:` dependency whose tarball or
  // directory is no longer on disk. pnpm re-resolves every direct dependency
  // before ANY mutation, so one dead local path blocks every install and
  // uninstall in the profile — including uninstalling the market, which is
  // what the reporter was trying to do. Same family as the #65 ghost
  // registry entry; the local form has its own error, and it names the PATH
  // rather than the package, which is why "a plugin is missing" was never a
  // usable description of it.
  //
  // Measured on pnpm 10.28.2 and 11.21.0 (both exit 254): the wording only
  // differs in how the code is bracketed, and both carry the path and the
  // "direct dependency" line. Both are required — an ENOENT from a build
  // script is a different failure and must not wear this explanation.
  const localMiss = /ENOENT: no such file or directory, open '([^']+)'/.exec(output)
  if (localMiss !== null && output.includes('while installing a direct dependency')) {
    return {
      code: 'missing-local-dependency',
      recoverable: false,
      message: `profile 里有一个从本地文件安装的插件，它的文件已经不在了（${localMiss[1]}）。pnpm 在做任何改动前都会重新解析全部直接依赖，所以这一条会挡住这个 profile 里的所有安装和卸载——包括卸载别的插件。请在 profile 的 package.json 的 dependencies 里删掉值等于上面这个路径的那一行（或在市场的「已安装」里卸载它），然后重试。 / a plugin in this profile was installed from a local file that no longer exists (${localMiss[1]}). pnpm re-resolves every direct dependency before making any change, so this one entry blocks every install and uninstall in the profile — including uninstalling other plugins. Remove the dependency whose value is that path from the profile's package.json (or uninstall it from the market's Installed list) and retry.`,
    }
  }
  // #502 by @Ztyss: a pnpm WAS found on PATH and could not be started.
  //
  // Different from `pnpm-missing` in the one way that matters to the user:
  // the market's own setup does not fix it, because as far as PATH is
  // concerned pnpm is already there. The reported case is a `pnpm.cmd`
  // wrapper built out of environment variables that only exist in its
  // installer's own process — expanded in the market's child process it
  // collapses to an empty command, and cmd.exe answers 9009 with its message
  // in the OEM code page, which reaches us as replacement characters. Three
  // updates in a row failed showing the user nothing but that.
  //
  // 9009 is cmd.exe's "command not found" and is language-independent, so it
  // leads; the text forms catch the same failure in a log with no exit code.
  //
  // #509 by @awslmowms added the other way a present pnpm fails to run: the
  // spawn itself is refused, and dsh's wrapper rethrows Node's error
  // verbatim — `EACCES, syscall: 'spawnSync pnpm'` on Ubuntu. Same class
  // (pnpm is there, it will not run, and the market's own setup cannot help)
  // but a different repair, so the message names the reason it was given.
  //
  // Last in the chain deliberately: pnpm's own errors never exit 9009 and
  // never fail to spawn, and anything pnpm actually said has matched above.
  const spawnRefused = /spawnSync pnpm/.test(output)
    ? /EACCES/.test(output) ? 'EACCES' : /ENOENT/.test(output) ? 'ENOENT' : 'unknown'
    : null
  const cmdNotFound = exitCode === 9009
    || /is not recognized as an internal or external command|不是内部或外部命令|不是內部或外部命令/.test(output)
  if (cmdNotFound || spawnRefused !== null) {
    // Each cause gets the repair that fits it. One generic sentence would
    // send the EACCES reporter hunting for a missing wrapper variable and
    // the Windows reporter reaching for chmod.
    const why = spawnRefused === 'EACCES'
      ? {
          zh: '系统拒绝执行它（EACCES，权限不足）。多半是那个文件没有执行权限，或者它所在的分区是以 noexec 挂载的。用 `ls -l $(command -v pnpm)` 看一眼权限位，必要时 `chmod +x`；如果 pnpm 装在 noexec 的分区上，换个位置重装。',
          en: 'the system refused to execute it (EACCES, permission denied). Usually the file has no execute permission, or it lives on a partition mounted noexec. Check the permission bits with `ls -l $(command -v pnpm)` and `chmod +x` if needed; if pnpm sits on a noexec partition, reinstall it elsewhere.',
        }
      : spawnRefused === 'ENOENT'
        ? {
            zh: '要执行的文件已经不在了（ENOENT）。PATH 里那条记录指向的 pnpm 被删掉或改名了，重新装一次 pnpm 即可。',
            en: 'the file it tried to execute is gone (ENOENT). The pnpm that entry on PATH points at has been deleted or renamed; reinstall pnpm.',
          }
        : {
            zh: '命令行没能把它启动起来（退出码 9009）。可能是它其实没装好，也可能它是一个包装脚本、而脚本需要的环境变量在市场启动的子进程里不存在。',
            en: "the command line could not launch it (exit code 9009). Either it is not installed properly, or it is a wrapper script whose required environment variables are missing in the market's child process.",
          }
    return {
      code: 'pnpm-unusable',
      recoverable: false,
      replaceOutput: true,
      message: `找不到能用的 pnpm，插件没有任何改动。系统里确实有一个 pnpm，但${why.zh}\n在终端里执行一次 \`pnpm --version\` 可以确认：那里同样失败，说明要修的是这台机器上的 pnpm；那里正常，说明是启动市场的方式带来的环境差异，改用普通的 \`dsh web\` 启动可以绕开。 / pnpm could not be started, and nothing was changed. A pnpm does exist on PATH, but ${why.en}\nRun \`pnpm --version\` in a terminal to check: failing there too means pnpm itself needs fixing on this machine; working there means the difference comes from how the market was launched, and starting dsh with a plain \`dsh web\` avoids it.`,
    }
  }
  return null
}
