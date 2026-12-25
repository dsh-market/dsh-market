#!/usr/bin/env node
/**
 * Operations CLI for managing gradual sponsor rollouts and building/signing/
 * verifying/fetching the remote `dsh-market-sponsors` snapshot
 * (Spec v1.0 §4, §5.5, §6).
 *
 * Every mutating command (`start`, `set`, `promote`, `abort`, `kill`) bumps
 * `revision` by 1 and only edits repository files (`sponsors.json` and
 * `sponsors.canary.json`). README.md, README.zh.md and dshmarket.com ALWAYS
 * render strictly from the stable list in `sponsors.json`.
 *
 * Commands:
 *   start <rolloutId> <pct> [--days 14]     Start a canary rollout (max 30d; refuses if one is active)
 *   set <pct> [--allow-shrink]              Adjust active canary percentage
 *   promote                                 Copy canary into stable & clear rollout
 *   abort                                   Drop active rollout & canary file
 *   kill <pct>                              Set control.applyPercent (0..100)
 *   build --out <file> [--pkg-dir <dir>]    Build & validate sponsors-market.json (+ npm pkg dir)
 *   sign --in <file> --out <sig> [--key-env NAME] [--key-id k1]
 *   verify --in <file> --sig <sig>          Self-verify against built-in public keys
 *   fetch-signed --out-dir <dir> [--version <v>] [--registry <url>] [--retries 5]
 *   ci-check --base <ref> [--allow-shrink]  Validate PR revision monotonicity & no-shrink
 *   check-expiry [--warn-days 3]            Warn when canary.until is within N days
 */

import { execFileSync } from 'node:child_process'
import { createPrivateKey, sign as cryptoSign } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { linkFor, sanitizeSvg } from './sponsors.mjs'
import { absoluteTarballUrl, fileFromTarball, SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES } from '../src/tarball.ts'
import { getSponsorPublicKeys, hasRealSponsorPublicKeys } from '../src/sponsors-keys.ts'
import {
  MAX_CANARY_WINDOW_MS,
  MAX_PAYLOAD_BYTES,
  MAX_PINNED_ITEM_LENGTH,
  MAX_REVISION,
  MIN_REVISION,
  ROLLOUT_ID_RE,
  SPONSORS_SCHEMA_ID,
  SPONSORS_SIG_PREFIX,
  validateSponsorsPayload,
  verifySignedSponsorsPayload,
} from '../src/sponsors-verify.ts'

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAY_MS = 86_400_000
const DEFAULT_CANARY_DAYS = 14
const MAX_CANARY_DAYS = 30
const DEFAULT_WARN_DAYS = 3
const SPONSORS_PKG_NAME = 'dsh-market-sponsors'
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'
const DEFAULT_REPOSITORY = {
  type: 'git',
  url: 'git+https://github.com/dsh-market/dsh-market.git',
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function isValidCalendarDate(dateText) {
  if (!DATE_RE.test(dateText)) return false
  const [y, m, d] = dateText.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function assertUntilPresent(entry, sourceLabel) {
  if (!Object.prototype.hasOwnProperty.call(entry, 'until') || entry.until === undefined) {
    throw new Error(`${sourceLabel}: entry "${entry?.id ?? '?'}" is missing required field "until" (use null or "YYYY-MM-DD")`)
  }
  if (entry.until !== null && (typeof entry.until !== 'string' || !isValidCalendarDate(entry.until))) {
    throw new Error(`${sourceLabel}: entry "${entry?.id ?? '?'}" has invalid "until" (${String(entry.until)})`)
  }
}

function parsePercent(raw, label = 'percent') {
  if (raw === undefined || !/^\d+$/.test(String(raw))) {
    throw new Error(`${label} must be an integer between 0 and 100`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error(`${label} must be an integer between 0 and 100`)
  }
  return value
}

function parsePositiveInt(raw, label, max) {
  if (raw === undefined || !/^\d+$/.test(String(raw))) {
    throw new Error(`${label} must be an integer between 1 and ${max}`)
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${label} must be an integer between 1 and ${max}`)
  }
  return value
}

function readStableDoc(rootDir) {
  const filePath = path.join(rootDir, 'sponsors.json')
  const parsed = readJson(filePath)
  if (Array.isArray(parsed) || parsed === null || typeof parsed !== 'object') {
    throw new Error('sponsors.json must be an object with "revision" and "sponsors"')
  }
  if (
    typeof parsed.revision !== 'number'
    || !Number.isInteger(parsed.revision)
    || parsed.revision < MIN_REVISION
    || parsed.revision > MAX_REVISION
  ) {
    throw new Error(`sponsors.json: "revision" must be an integer between ${MIN_REVISION} and ${MAX_REVISION}`)
  }
  if (!Array.isArray(parsed.sponsors)) {
    throw new Error('sponsors.json: "sponsors" must be an array')
  }
  for (const entry of parsed.sponsors) assertUntilPresent(entry, 'sponsors.json')
  return { filePath, doc: parsed }
}

function readCanaryDoc(rootDir) {
  const filePath = path.join(rootDir, 'sponsors.canary.json')
  if (!fs.existsSync(filePath)) {
    throw new Error('sponsors.canary.json is required before running this command')
  }
  const parsed = readJson(filePath)
  const sponsors = Array.isArray(parsed) ? parsed : parsed?.sponsors
  if (!Array.isArray(sponsors)) {
    throw new Error('sponsors.canary.json must be an array or an object with a "sponsors" array')
  }
  for (const entry of sponsors) assertUntilPresent(entry, 'sponsors.canary.json')
  const pinned = Array.isArray(parsed) ? undefined : parsed.pinned
  if (pinned !== undefined) {
    if (!Array.isArray(pinned)) throw new Error('sponsors.canary.json: "pinned" must be an array of strings')
    for (let i = 0; i < pinned.length; i += 1) {
      if (typeof pinned[i] !== 'string' || pinned[i].trim() === '' || pinned[i].length > MAX_PINNED_ITEM_LENGTH) {
        throw new Error(`sponsors.canary.json: pinned[${i}] must be a non-empty string`)
      }
    }
  }
  return { filePath, sponsors, pinned }
}

function readRootRepository(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json')
  try {
    const pkg = readJson(pkgPath)
    if (pkg?.repository !== undefined) return pkg.repository
  } catch { /* fixture root without package.json falls back to canonical repo */ }
  return DEFAULT_REPOSITORY
}

function inlineImageFromRoot(rootDir, relFile) {
  const full = path.isAbsolute(relFile) ? relFile : path.join(rootDir, relFile)
  const lower = relFile.toLowerCase()
  if (lower.endsWith('.svg')) {
    const cleaned = sanitizeSvg(fs.readFileSync(full, 'utf8'), relFile)
    return `data:image/svg+xml;base64,${Buffer.from(cleaned, 'utf8').toString('base64')}`
  }
  if (lower.endsWith('.png')) {
    return `data:image/png;base64,${fs.readFileSync(full).toString('base64')}`
  }
  if (lower.endsWith('.webp')) {
    return `data:image/webp;base64,${fs.readFileSync(full).toString('base64')}`
  }
  throw new Error(`${relFile}: unsupported sponsor image format (only .png, .webp, and .svg are allowed)`)
}

function buildRowsFromRoot(rootDir, entries, sourceLabel) {
  return entries.map(s => {
    assertUntilPresent(s, sourceLabel)
    return {
      id: s.id,
      name: s.name,
      scope: s.scope,
      url: new URL(linkFor(s, 'market')).href,
      until: s.until,
      plugins: s.plugins ?? [],
      pluginUrl: new URL(linkFor(s, 'plugin')).href,
      ...(s.markWidth ? { markWidth: Number(s.markWidth) } : {}),
      mark: s.mark?.startsWith('data:') ? s.mark : inlineImageFromRoot(rootDir, s.mark ?? s.logo),
      ...(s.markDark
        ? { markDark: s.markDark.startsWith('data:') ? s.markDark : inlineImageFromRoot(rootDir, s.markDark) }
        : {}),
      ...(s.pluginLogo
        ? { pluginLogo: s.pluginLogo.startsWith('data:') ? s.pluginLogo : inlineImageFromRoot(rootDir, s.pluginLogo) }
        : {}),
    }
  })
}

function nextRevision(current) {
  const next = current + 1
  if (next > MAX_REVISION) throw new Error(`revision ${next} exceeds maximum ${MAX_REVISION}`)
  return next
}

function flagValue(args, name) {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  if (idx + 1 >= args.length) throw new Error(`missing value for ${name}`)
  return args[idx + 1]
}

/**
 * Assemble and strictly validate a `dsh-market/sponsors/v1` payload from
 * `rootDir/sponsors.json` (and `rootDir/sponsors.canary.json` when a rollout
 * is active).
 */
export function buildSponsorsPayloadFromDir(rootDir, nowMs = Date.now()) {
  const { doc } = readStableDoc(rootDir)
  const issuedAt = new Date(nowMs).toISOString()

  const stablePinned = Array.isArray(doc.pinned) ? [...doc.pinned] : []
  const stableRows = buildRowsFromRoot(rootDir, doc.sponsors, 'sponsors.json')

  let canary = null
  if (doc.rollout !== undefined && doc.rollout !== null) {
    const canaryDoc = readCanaryDoc(rootDir)
    const untilMs = Date.parse(doc.rollout.until)
    if (Number.isNaN(untilMs)) {
      throw new Error(`sponsors.json: rollout.until is invalid (${String(doc.rollout.until)})`)
    }
    if (untilMs - nowMs > MAX_CANARY_WINDOW_MS) {
      throw new Error('sponsors.json: rollout.until exceeds the 30-day maximum window from issuedAt')
    }
    canary = {
      rolloutId: doc.rollout.id,
      percent: doc.rollout.percent,
      until: doc.rollout.until,
      sponsors: buildRowsFromRoot(rootDir, canaryDoc.sponsors, 'sponsors.canary.json'),
      pinned: canaryDoc.pinned !== undefined ? [...canaryDoc.pinned] : stablePinned,
    }
  }

  const applyPercent = doc.control?.applyPercent ?? 100
  const revokedKeys = Array.isArray(doc.revokedKeys) ? [...doc.revokedKeys] : []
  const rawPayload = {
    schema: SPONSORS_SCHEMA_ID,
    revision: doc.revision,
    issuedAt,
    control: { applyPercent },
    revokedKeys,
    stable: {
      sponsors: stableRows,
      pinned: stablePinned,
    },
    canary,
  }
  const rawJson = `${JSON.stringify(rawPayload, null, 2)}\n`
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_PAYLOAD_BYTES) {
    throw new Error(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`)
  }
  const checked = validateSponsorsPayload(rawJson)
  if (!checked.ok) {
    throw new Error(`sponsors payload validation failed: ${checked.error}`)
  }
  return { rawJson, payload: checked.value }
}

/**
 * Sign a raw `sponsors-market.json` buffer with a domain-separated Ed25519
 * signature (`dsh-market/sponsors/v1\0` + rawBytes).
 */
export function signSponsorsPayloadBytes(rawBytes, privateKeyPem, keyId = 'k1') {
  const key = createPrivateKey(privateKeyPem)
  const message = Buffer.concat([SPONSORS_SIG_PREFIX, rawBytes])
  const sig = cryptoSign(null, message, key).toString('base64')
  return { alg: 'ed25519', keyId, sig }
}

/**
 * Pure CI guard comparing base vs head `sponsors.json` (Spec §4.1, §5.2):
 * - When sponsor inputs changed, `head.revision` must be strictly greater than `base.revision`.
 * - When `base` and `head` share the same `rollout.id`, `percent` must not shrink
 *   unless `allowShrink` is explicitly true.
 */
export function checkSponsorsDiff(baseDoc, headDoc, options = {}) {
  const changed = options.changed ?? true
  const allowShrink = options.allowShrink === true
  if (!changed) {
    return { ok: true, changed: false }
  }
  if (headDoc === null || typeof headDoc !== 'object' || Array.isArray(headDoc)) {
    throw new Error('HEAD sponsors.json must be an object with "revision" and "sponsors"')
  }
  if (typeof headDoc.revision !== 'number' || !Number.isInteger(headDoc.revision) || headDoc.revision < MIN_REVISION) {
    throw new Error(`HEAD sponsors.json has invalid revision (${String(headDoc.revision)})`)
  }

  if (baseDoc !== null && typeof baseDoc === 'object' && !Array.isArray(baseDoc)
    && typeof baseDoc.revision === 'number' && Number.isInteger(baseDoc.revision)) {
    if (headDoc.revision <= baseDoc.revision) {
      throw new Error(
        `sponsors.json revision must strictly increase on sponsor changes (base=${baseDoc.revision}, head=${headDoc.revision})`,
      )
    }
    const baseRollout = baseDoc.rollout
    const headRollout = headDoc.rollout
    if (baseRollout && headRollout && baseRollout.id === headRollout.id
      && typeof baseRollout.percent === 'number' && typeof headRollout.percent === 'number'
      && headRollout.percent < baseRollout.percent && !allowShrink) {
      throw new Error(
        `rollout "${headRollout.id}" shrank from ${baseRollout.percent}% to ${headRollout.percent}% without allow-shrink approval`,
      )
    }
  }
  return {
    ok: true,
    changed: true,
    baseRevision: typeof baseDoc?.revision === 'number' ? baseDoc.revision : null,
    headRevision: headDoc.revision,
  }
}

/**
 * Download the already-signed `dsh-market-sponsors` tarball from an npm
 * registry and write its exact raw `sponsors-market.json` and `.sig` bytes
 * into `outDir` (never re-building or re-serializing, so `issuedAt` and raw
 * bytes stay identical between npm and `dshmarket.com`).
 */
export async function fetchSignedSponsorsFromNpm(options = {}) {
  const registry = (options.registry ?? DEFAULT_NPM_REGISTRY).replace(/\/+$/u, '')
  const version = (options.version ?? 'latest').trim() || 'latest'
  const outDir = options.outDir
  const retries = options.retries ?? 5
  const retryDelayMs = options.retryDelayMs ?? 3000
  const fetchImpl = options.fetch ?? fetch
  const keyring = options.keyring ?? getSponsorPublicKeys()
  if (!outDir) throw new Error('fetch-signed requires --out-dir <dir>')

  let lastError = 'failed to fetch signed sponsors package'
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const metaUrl = `${registry}/${encodeURIComponent(SPONSORS_PKG_NAME)}/${encodeURIComponent(version)}`
      const metaRes = await fetchImpl(metaUrl, {
        headers: { accept: 'application/json', 'user-agent': 'dsh-market' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!metaRes.ok) throw new Error(`HTTP ${String(metaRes.status)} reading ${metaUrl}`)
      const meta = await metaRes.json()
      const tarball = typeof meta?.dist?.tarball === 'string' ? meta.dist.tarball : null
      if (tarball === null) throw new Error(`${SPONSORS_PKG_NAME}@${version} metadata missing dist.tarball`)
      const tarUrl = absoluteTarballUrl(tarball, registry)
      const tarRes = await fetchImpl(tarUrl, {
        headers: { 'user-agent': 'dsh-market' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!tarRes.ok) throw new Error(`HTTP ${String(tarRes.status)} reading ${tarUrl}`)
      const tarBuf = Buffer.from(await tarRes.arrayBuffer())
      const rawBytes = fileFromTarball(tarBuf, 'package/sponsors-market.json', SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES)
      const sigBytes = fileFromTarball(tarBuf, 'package/sponsors-market.json.sig', SPONSORS_MAX_TARBALL_DECOMPRESSED_BYTES)
      if (rawBytes === null) throw new Error('tarball missing package/sponsors-market.json')
      if (sigBytes === null) throw new Error('tarball missing package/sponsors-market.json.sig')

      const checked = validateSponsorsPayload(rawBytes)
      if (!checked.ok) throw new Error(`invalid payload in tarball: ${checked.error}`)

      const sigObj = JSON.parse(sigBytes.toString('utf8'))
      let verifiedSignature = false
      if (hasRealSponsorPublicKeys(keyring)) {
        const verified = verifySignedSponsorsPayload(rawBytes, sigObj, keyring)
        if (!verified.ok) throw new Error(`signature check failed: ${verified.error}`)
        verifiedSignature = true
      }

      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, 'sponsors-market.json'), rawBytes)
      fs.writeFileSync(path.join(outDir, 'sponsors-market.json.sig'), sigBytes)
      return {
        command: 'fetch-signed',
        version: typeof meta?.version === 'string' ? meta.version : version,
        revision: checked.value.revision,
        bytes: rawBytes.byteLength,
        verifiedSignature,
        outDir,
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      if (attempt < retries && retryDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, retryDelayMs))
      }
    }
  }
  throw new Error(lastError)
}

/**
 * Run a single synchronous `sponsors-rollout` CLI command against `rootDir`.
 * Returns a structured summary object (also convenient for unit testing).
 */
export function runRolloutCommand(argv, options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT
  const nowMs = options.nowMs ?? Date.now()
  const env = options.env ?? process.env
  const cmd = argv[0]
  const rest = argv.slice(1)

  if (cmd === 'start') {
    const rolloutId = rest[0]
    const pctRaw = rest[1]
    if (typeof rolloutId !== 'string' || !ROLLOUT_ID_RE.test(rolloutId)) {
      throw new Error('rolloutId must be 3..64 lowercase ASCII letters, digits, "." or "-" (starting with a letter or digit)')
    }
    const percent = parsePercent(pctRaw, 'pct')
    const daysRaw = flagValue(rest, '--days')
    const days = daysRaw === undefined ? DEFAULT_CANARY_DAYS : parsePositiveInt(daysRaw, '--days', MAX_CANARY_DAYS)
    // Verify canary file exists & parses before mutating sponsors.json.
    readCanaryDoc(rootDir)

    const { filePath, doc } = readStableDoc(rootDir)
    if (doc.rollout !== undefined && doc.rollout !== null) {
      throw new Error(
        `an active rollout ("${doc.rollout.id}" at ${doc.rollout.percent}%) already exists — use \`set <pct>\`, \`promote\`, or \`abort\` first`,
      )
    }
    const originalText = fs.readFileSync(filePath, 'utf8')
    const until = new Date(nowMs + days * DAY_MS).toISOString()
    doc.revision = nextRevision(doc.revision)
    doc.rollout = { id: rolloutId, percent, until }
    // Validate full assembled payload; revert sponsors.json if canary is invalid.
    writeJson(filePath, doc)
    try {
      buildSponsorsPayloadFromDir(rootDir, nowMs)
    } catch (error) {
      fs.writeFileSync(filePath, originalText, 'utf8')
      throw error
    }
    return { command: 'start', revision: doc.revision, rollout: doc.rollout }
  }

  if (cmd === 'set') {
    const percent = parsePercent(rest[0], 'pct')
    const allowShrink = rest.includes('--allow-shrink')
    const { filePath, doc } = readStableDoc(rootDir)
    if (doc.rollout === undefined || doc.rollout === null) {
      throw new Error('no active rollout in sponsors.json — run `start` first')
    }
    if (percent < doc.rollout.percent && !allowShrink) {
      throw new Error(
        `refusing to shrink rollout "${doc.rollout.id}" from ${doc.rollout.percent}% to ${percent}% without --allow-shrink`,
      )
    }
    doc.revision = nextRevision(doc.revision)
    doc.rollout = { ...doc.rollout, percent }
    writeJson(filePath, doc)
    return { command: 'set', revision: doc.revision, rollout: doc.rollout }
  }

  if (cmd === 'promote') {
    const canary = readCanaryDoc(rootDir)
    const { filePath, doc } = readStableDoc(rootDir)
    doc.revision = nextRevision(doc.revision)
    doc.sponsors = canary.sponsors
    if (canary.pinned !== undefined) {
      doc.pinned = canary.pinned
    }
    delete doc.rollout
    writeJson(filePath, doc)
    fs.rmSync(canary.filePath, { force: true })
    return { command: 'promote', revision: doc.revision, sponsorsCount: doc.sponsors.length }
  }

  if (cmd === 'abort') {
    const { filePath, doc } = readStableDoc(rootDir)
    const hadRollout = doc.rollout !== undefined && doc.rollout !== null
    delete doc.rollout
    doc.revision = nextRevision(doc.revision)
    writeJson(filePath, doc)
    const canaryPath = path.join(rootDir, 'sponsors.canary.json')
    const removedCanary = fs.existsSync(canaryPath)
    if (removedCanary) fs.rmSync(canaryPath, { force: true })
    return { command: 'abort', revision: doc.revision, hadRollout, removedCanary }
  }

  if (cmd === 'kill') {
    const percent = parsePercent(rest[0], 'pct')
    const { filePath, doc } = readStableDoc(rootDir)
    doc.revision = nextRevision(doc.revision)
    doc.control = { ...(doc.control ?? {}), applyPercent: percent }
    writeJson(filePath, doc)
    return { command: 'kill', revision: doc.revision, applyPercent: percent }
  }

  if (cmd === 'build') {
    const outFile = flagValue(rest, '--out')
    const pkgDir = flagValue(rest, '--pkg-dir')
    if (!outFile) throw new Error('build requires --out <file>')
    const { rawJson, payload } = buildSponsorsPayloadFromDir(rootDir, nowMs)
    const resolvedOut = path.isAbsolute(outFile) ? outFile : path.join(rootDir, outFile)
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true })
    fs.writeFileSync(resolvedOut, rawJson, 'utf8')
    const bytes = Buffer.byteLength(rawJson, 'utf8')

    let pkgVersion = null
    if (pkgDir) {
      const resolvedPkg = path.isAbsolute(pkgDir) ? pkgDir : path.join(rootDir, pkgDir)
      fs.mkdirSync(resolvedPkg, { recursive: true })
      pkgVersion = `1.0.${payload.revision}`
      const pkgJson = {
        name: SPONSORS_PKG_NAME,
        version: pkgVersion,
        description: 'Signed sponsor list snapshot for dsh-market (data only)',
        license: 'MIT',
        repository: readRootRepository(rootDir),
        files: ['sponsors-market.json', 'sponsors-market.json.sig'],
      }
      writeJson(path.join(resolvedPkg, 'package.json'), pkgJson)
      fs.writeFileSync(path.join(resolvedPkg, 'sponsors-market.json'), rawJson, 'utf8')
    }
    return { command: 'build', revision: payload.revision, bytes, outFile: resolvedOut, pkgVersion }
  }

  if (cmd === 'sign') {
    const inFile = flagValue(rest, '--in')
    const outFile = flagValue(rest, '--out')
    const keyEnv = flagValue(rest, '--key-env') ?? 'SPONSORS_SIGNING_PRIVATE_KEY'
    const keyId = flagValue(rest, '--key-id') ?? 'k1'
    if (!inFile || !outFile) throw new Error('sign requires --in <file> --out <sigFile>')
    const pem = env[keyEnv]
    if (!pem || !pem.trim()) {
      throw new Error(`signing key environment variable ${keyEnv} is not set`)
    }
    const resolvedIn = path.isAbsolute(inFile) ? inFile : path.join(rootDir, inFile)
    const resolvedOut = path.isAbsolute(outFile) ? outFile : path.join(rootDir, outFile)
    const rawBytes = fs.readFileSync(resolvedIn)
    const checked = validateSponsorsPayload(rawBytes.toString('utf8'))
    if (!checked.ok) throw new Error(`refusing to sign invalid payload: ${checked.error}`)
    const sigObj = signSponsorsPayloadBytes(rawBytes, pem, keyId)
    writeJson(resolvedOut, sigObj)
    return { command: 'sign', keyId, bytes: rawBytes.byteLength, outFile: resolvedOut }
  }

  if (cmd === 'verify') {
    const inFile = flagValue(rest, '--in')
    const sigFile = flagValue(rest, '--sig')
    if (!inFile || !sigFile) throw new Error('verify requires --in <file> --sig <sigFile>')
    const resolvedIn = path.isAbsolute(inFile) ? inFile : path.join(rootDir, inFile)
    const resolvedSig = path.isAbsolute(sigFile) ? sigFile : path.join(rootDir, sigFile)
    const rawBytes = fs.readFileSync(resolvedIn)
    const sigObj = readJson(resolvedSig)
    const keyring = options.keyring ?? getSponsorPublicKeys()
    const result = verifySignedSponsorsPayload(rawBytes, sigObj, keyring)
    if (!result.ok) {
      throw new Error(`signature self-check failed: ${result.error}`)
    }
    return {
      command: 'verify',
      revision: result.value.payload.revision,
      keyId: result.value.keyId,
      bytes: rawBytes.byteLength,
    }
  }

  if (cmd === 'ci-check') {
    const baseRef = flagValue(rest, '--base')
    const allowShrink = rest.includes('--allow-shrink')
    if (!baseRef) throw new Error('ci-check requires --base <git-ref>')
    const diffOut = execFileSync(
      'git',
      ['diff', '--name-only', baseRef, '--', 'sponsors.json', 'sponsors.canary.json', 'assets/partners'],
      { cwd: rootDir, encoding: 'utf8' },
    ).trim()
    const changed = diffOut !== ''
    if (!changed) {
      return { command: 'ci-check', ok: true, changed: false }
    }
    // Always validate full HEAD payload when sponsor files changed.
    buildSponsorsPayloadFromDir(rootDir, nowMs)
    const { doc: headDoc } = readStableDoc(rootDir)
    let baseDoc = null
    try {
      const baseText = execFileSync('git', ['show', `${baseRef}:sponsors.json`], { cwd: rootDir, encoding: 'utf8' })
      baseDoc = JSON.parse(baseText)
    } catch { /* sponsors.json did not exist in base */ }
    const checked = checkSponsorsDiff(baseDoc, headDoc, { changed: true, allowShrink })
    return { command: 'ci-check', ...checked }
  }

  if (cmd === 'check-expiry') {
    const warnDaysRaw = flagValue(rest, '--warn-days')
    const warnDays = warnDaysRaw === undefined ? DEFAULT_WARN_DAYS : parsePositiveInt(warnDaysRaw, '--warn-days', 30)
    const { doc } = readStableDoc(rootDir)
    if (doc.rollout === undefined || doc.rollout === null) {
      return { command: 'check-expiry', active: false, warn: false }
    }
    const untilMs = Date.parse(doc.rollout.until)
    const remainingMs = untilMs - nowMs
    const remainingHours = Math.round(remainingMs / 3_600_000)
    const warn = Number.isNaN(untilMs) || remainingMs <= warnDays * DAY_MS
    return {
      command: 'check-expiry',
      active: true,
      rolloutId: doc.rollout.id,
      until: doc.rollout.until,
      remainingHours,
      warn,
    }
  }

  throw new Error(
    `unknown command "${cmd ?? ''}". Expected one of: start, set, promote, abort, kill, build, sign, verify, fetch-signed, ci-check, check-expiry`,
  )
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const run = async () => {
    if (argv[0] === 'fetch-signed') {
      const rest = argv.slice(1)
      const outDir = flagValue(rest, '--out-dir')
      const version = flagValue(rest, '--version') ?? 'latest'
      const registry = flagValue(rest, '--registry') ?? DEFAULT_NPM_REGISTRY
      const retriesRaw = flagValue(rest, '--retries')
      const retries = retriesRaw === undefined ? 5 : parsePositiveInt(retriesRaw, '--retries', 20)
      const result = await fetchSignedSponsorsFromNpm({ outDir, version, registry, retries })
      console.log(JSON.stringify(result))
      return
    }
    const result = runRolloutCommand(argv)
    if (result.command === 'check-expiry' && result.warn) {
      console.log(
        `::warning title=Sponsor canary expiring soon::Rollout "${result.rolloutId}" expires at ${result.until} (~${result.remainingHours}h remaining). Run promote or abort.`,
      )
    }
    console.log(JSON.stringify(result))
  }
  run().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
