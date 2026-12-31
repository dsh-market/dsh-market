/**
 * Named plugin presets — issue #98 (phase 3), the "save different plugin
 * combinations" product shape. A preset captures the community-bundle order
 * and the disabled-plugin list of the profile at save time; applying one
 * replays the composition under the candidate order (trialValidate), refuses
 * on failure, auto-snapshots the profile (createProfileSnapshot), and only
 * then writes the bundle order and disable list.
 *
 * Presets persist in `<profile>/.dsh-market/presets.json` (market-owned
 * state, like snapshots) — deliberately separate from state.json, whose
 * shape routes.ts owns.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomicSync } from './atomic-write.ts'
import { readMarketState, writeMarketState } from './hot.ts'
import { applyBundleOrder, isHostProvidedBundle, mergeOrder, readBundleRules, readBundleStack, validateOrder } from './order.ts'
import { createProfileSnapshot, restoreSnapshot, DEFAULT_MAX_SNAPSHOTS } from './snapshot.ts'
import { trialValidate, trialValidatePreset, type TrialDiff, type TrialIssue } from './trial.ts'
import { findDshInstallDir } from './dsh-install.ts'
import { readInstalled, readInstalledManifest, declaredBundlePatchFiles } from './profile.ts'
import { NPM_NAME_RE } from './sources.ts'
import { parsePatchFile } from './check.ts'
import { planPresetSwitchPatch, publishPresetSwitchPatch, foreignRowIds, carrierRowIds } from './patch.ts'
import { packageOfEntryName } from './entry-identity.ts'
import { logEvent } from './log.ts'

/** Group-style name rule: letters/digits (incl. CJK), spaces, _, -; ≤ 40 chars, at least one non-space. */
const PRESET_NAME_RE = /^[\p{L}\p{N}_ -]{1,40}$/u

/**
 * The market's own package names. The toggle route refuses to disable them;
 * a preset must never carry them in its disabled list either — otherwise
 * applying a preset (or importing one) could disable the very page doing the
 * applying (issue #98 analysis: applyPreset self-disable guard). They are
 * filtered at save/import time and again at apply time (defense in depth).
 */
const MARKET_SELF_NAMES = new Set(['dsh-market', 'dshmarket'])

/** Maximum presets stored per profile (quota — issue #98 analysis). */
export const MAX_PRESETS = 50

/** Drop the market's own names from a raw disabled list (strings only). */
function sanitizeDisabled(disabled: unknown): string[] {
  if (!Array.isArray(disabled)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of disabled) {
    if (typeof item !== 'string' || item === '') continue
    if (MARKET_SELF_NAMES.has(item)) continue
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

export interface Preset {
  name: string
  /** Community-bundle order this preset restores. */
  bundleOrder: string[]
  /** Installed community bundles (including stack-disabled ones); absent in older presets. */
  bundleSet?: string[]
  /** Disabled plugin names this preset restores. */
  disabled: string[]
  createdAt: number
}

export interface PresetResult {
  ok: boolean
  error?: string
  /** Set when applyPreset auto-created a pre-change snapshot. */
  snapshot?: string
}

function presetsFile(profileDir: string): string {
  return join(profileDir, '.dsh-market', 'presets.json')
}

// Listing, preview and apply can use the readable entries. Saving or deleting
// replaces the whole file, so either must stop if any entry would be lost.
function readPresetFile(profileDir: string): { presets: Preset[]; error?: string } {
  const file = presetsFile(profileDir)
  const invalid = 'Invalid data in presets.json. No presets changed. Check the file and retry. / presets.json 格式有误。组合未更改。请检查文件后重试。'
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as { presets?: unknown } | null
    if (!Array.isArray(value?.presets)) return { presets: [], error: invalid }
    const presets = value.presets.filter((preset): preset is Preset =>
      preset !== null && typeof preset === 'object'
      && typeof (preset as Preset).name === 'string'
      && Array.isArray((preset as Preset).bundleOrder)
      && Array.isArray((preset as Preset).disabled),
    )
    return presets.length === value.presets.length ? { presets } : { presets, error: invalid }
  } catch (error) {
    if (error instanceof SyntaxError) return { presets: [], error: invalid }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      // A dangling link also reads as ENOENT. Only initialize a missing file.
      try {
        if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return { presets: [] }
      } catch { /* absence could not be confirmed */ }
    }
    return { presets: [], error: 'Could not read presets.json. No presets changed. Check file access and retry. / 无法读取 presets.json。组合未更改。请检查文件权限或占用情况后重试。' }
  }
}

function readPresets(profileDir: string): Preset[] {
  return readPresetFile(profileDir).presets
}

function writePresets(profileDir: string, presets: Preset[]): void {
  mkdirSync(join(profileDir, '.dsh-market'), { recursive: true, mode: 0o700 })
  writeFileAtomicSync(presetsFile(profileDir), `${JSON.stringify({ presets }, null, 2)}\n`)
}

/** All saved presets, newest first. */
export function listPresets(profileDir: string): Preset[] {
  return readPresets(profileDir).sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Save the current composition state as a named preset. The bundle order is
 * validated against the current community bundles so a stale snapshot can
 * never be stored.
 */
export function savePreset(
  profileDir: string,
  name: unknown,
  bundleOrder: unknown,
  disabled: unknown,
  /** The host's own installation anchor, when it gave one (#781 review). */
  dshInstallDir?: string | null,
): PresetResult {
  if (typeof name !== 'string' || !PRESET_NAME_RE.test(name) || name.trim() === '') {
    return { ok: false, error: 'invalid preset name / 组合名称无效' }
  }
  if (!Array.isArray(bundleOrder) || !bundleOrder.every(item => typeof item === 'string')) {
    return { ok: false, error: 'bundle order must be an array of names / bundle 顺序必须是名称数组' }
  }
  // The stored order must be a permutation of the CURRENT community bundles:
  // a stale snapshot is refused here instead of failing later at apply time
  // (issue #98 review M3 — the comment now matches the implementation).
  const { community } = readBundleStack(profileDir, dshInstallDir)
  const order = bundleOrder as string[]
  if (new Set(order).size !== order.length || order.length !== community.length || order.some(name => !community.includes(name))) {
    return { ok: false, error: 'bundle order must be a permutation of the current community bundles / bundle 顺序必须是当前社区 bundle 的排列' }
  }
  const normalizedDisabled = sanitizeDisabled(disabled)
  const { presets, error } = readPresetFile(profileDir)
  if (error !== undefined) return { ok: false, error }
  if (presets.some(preset => preset.name === name)) {
    return { ok: false, error: 'a preset with this name already exists / 同名组合已存在' }
  }
  // Quota (issue #98 analysis): a bounded store keeps the file small and the
  // list usable; refuse instead of silently trimming.
  if (presets.length >= MAX_PRESETS) {
    return { ok: false, error: `preset quota reached (${MAX_PRESETS}) — delete one first / 组合数量已达上限（${MAX_PRESETS}），请先删除一个` }
  }
  presets.push({
    name,
    bundleOrder: order,
    bundleSet: installedBundleSet(profileDir, order, normalizedDisabled, dshInstallDir),
    disabled: normalizedDisabled,
    createdAt: Date.now(),
  })
  writePresets(profileDir, presets)
  logEvent('info', 'preset', `saved "${name}" (${order.length} bundles, ${normalizedDisabled.length} disabled)`)
  return { ok: true }
}

/** Delete a named preset. */
export function deletePreset(profileDir: string, name: unknown): PresetResult {
  if (typeof name !== 'string') return { ok: false, error: 'invalid preset name / 组合名称无效' }
  const { presets, error } = readPresetFile(profileDir)
  if (error !== undefined) return { ok: false, error }
  const next = presets.filter(preset => preset.name !== name)
  if (next.length === presets.length) return { ok: false, error: 'preset not found / 组合不存在' }
  writePresets(profileDir, next)
  logEvent('info', 'preset', `deleted "${name}"`)
  return { ok: true }
}

/** The concrete change a preset apply would make — computed BEFORE writing. */
export interface PresetChange {
  /** Bundles whose position changes under the preset order. */
  reordered: string[]
  /** Plugins the preset would ENABLE (currently disabled, enabled by the preset). */
  enabled: string[]
  /** Plugins the preset would DISABLE (currently enabled, disabled by the preset). */
  disabled: string[]
  /** True when nothing would change. */
  noop: boolean
}

export interface PresetApplyResult extends PresetResult {
  changes?: PresetChange
  /** Set when the preset order fails trial validation — errors + current-vs-candidate diff (issue #125 review). */
  trial?: { errors: TrialIssue[]; warnings: TrialIssue[]; diff: TrialDiff }
}

/**
 * The preset's bundle set vs the profile's current community bundles —
 * a stale preset (saved before a plugin was installed/uninstalled) can no
 * longer be applied as-is, but its intent (enabled/disabled plugins,
 * relative order) is still previewable.
 */
export interface PresetMismatch {
  /** Bundles in the current profile that the preset does not mention. */
  missing: string[]
  /** Bundles the preset mentions that are not installed anymore. */
  extra: string[]
  /** True when the preset's bundle set differs from the current one. */
  stale: boolean
}

/** Require both a dependency declaration and a real installed bundle. Merely
 * keeping a stale name in state.json is not evidence the package is installed. */
function installedCommunityBundle(profileDir: string, name: string, install: string | null): boolean {
  if (!NPM_NAME_RE.test(name) || MARKET_SELF_NAMES.has(name) || isHostProvidedBundle(name, install)) return false
  if (!Object.hasOwn(readInstalled('desktop', profileDir), name)) return false
  const manifest = readInstalledManifest('desktop', name, profileDir) as { name?: string; dsh?: { bundle?: unknown } } | null
  return manifest !== null && manifest.name === name && manifest.dsh?.bundle !== undefined
}

function installedBundleSet(profileDir: string, community: string[], disabled: Iterable<string>, dshInstallDir?: string | null): string[] {
  const install = dshInstallDir === undefined ? findDshInstallDir() : dshInstallDir
  return [...new Set([...community, ...[...disabled].filter(name => installedCommunityBundle(profileDir, name, install))])]
}

type PresetPlan =
  | { ok: true; bundles: string[]; community: string[]; disabled: string[]; beforeManifest: string | null; beforePatch: string | null; patch: string | null; switches: boolean }
  | { ok: false; error: string; mismatch?: PresetMismatch }

function stalePreset(missing: string[], extra: string[]): PresetPlan {
  const detail = [...missing.map(n => `+${n}`), ...extra.map(n => `-${n}`)].join(' ')
  return { ok: false, mismatch: { missing, extra, stale: true },
    error: `preset is out of date — current profile differs: ${detail} / 组合已过期——当前 profile 的插件列表已变化：${detail}` }
}

/** Only derive rows whose package ownership is proved by its own inserts.
 * A neighbouring package's configuration must never become a switch row. */
function presetSwitchRows(profileDir: string, name: string): Map<string, string> | null {
  const dir = join(profileDir, 'node_modules', name)
  if (foreignRowIds(profileDir, name).length > 0 && carrierRowIds(profileDir, name).length === 0) return null
  const rows = new Map<string, string>()
  const files = declaredBundlePatchFiles(dir)
  const conventional = join(dir, 'cordis.patch.yml')
  if (existsSync(conventional) && !files.includes(conventional)) files.push(conventional)
  for (const file of files) {
    const entries = parsePatchFile(file)
    if (entries === null) return null
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const insert = (entry as { insert?: unknown }).insert
      if (!Array.isArray(insert)) continue
      for (const row of insert) {
        if (row === null || typeof row !== 'object') return null
        const { id, name: moduleName, group } = row as { id?: unknown; name?: unknown; group?: unknown }
        // Complex groups or cross-package inserts must keep the ordinary
        // live-switch path; their offline ownership cannot be inferred here.
        if (group === true || typeof id !== 'string' || typeof moduleName !== 'string'
          || (moduleName !== name && packageOfEntryName(moduleName) !== name)
          || (rows.has(id) && rows.get(id) !== moduleName)) return null
        rows.set(id, moduleName)
      }
    }
  }
  return rows
}

function planPreset(profileDir: string, preset: Preset, dshInstallDir?: string | null): PresetPlan {
  const install = dshInstallDir === undefined ? findDshInstallDir() : dshInstallDir
  const { bundles, community } = readBundleStack(profileDir, install)
  const currentDisabled = readMarketState(profileDir).disabled
  const disabled = sanitizeDisabled(preset.disabled)
  const targetDisabled = new Set(disabled)
  const target = new Set(preset.bundleOrder)
  const current = new Set(community)
  const adding = preset.bundleOrder.filter(name => !current.has(name))
  const removing = community.filter(name => !target.has(name))
  // Only a saved OFF -> ON or ON -> OFF transition of an installed bundle
  // can account for a set difference. Never bypass the stale install guard.
  if (!preset.bundleOrder.every(name => typeof name === 'string') || new Set(preset.bundleOrder).size !== preset.bundleOrder.length) {
    return { ok: false, error: 'duplicate bundle names in preset / 组合包含重复插件' }
  }
  const missing = removing.filter(name => !targetDisabled.has(name) || currentDisabled.has(name)
    || !installedCommunityBundle(profileDir, name, install))
  const extra = adding.filter(name => !currentDisabled.has(name) || targetDisabled.has(name)
    || !installedCommunityBundle(profileDir, name, install))
  // New saves also record the bundle inventory, so uninstalling a package
  // while it is already disabled is detected (old presets have no such data).
  if (Array.isArray(preset.bundleSet)) {
    const inventory = new Set(installedBundleSet(profileDir, community, currentDisabled, install))
    const saved = new Set(preset.bundleSet)
    for (const name of inventory) if (!saved.has(name) && !missing.includes(name)) missing.push(name)
    for (const name of saved) if (!inventory.has(name) && !extra.includes(name)) extra.push(name)
  }
  if (missing.length || extra.length) return stalePreset(missing, extra)
  const switches = adding.length > 0 || removing.length > 0
  const removed = new Set(removing)
  const candidate = mergeOrder([...bundles.filter(name => !removed.has(name)), ...adding], preset.bundleOrder, install)
  if (!candidate.ok) return candidate
  let beforeManifest: string | null = null
  let beforePatch: string | null = null
  if (switches) {
    // The snapshot restore path deliberately refuses symlinks and nonregular
    // targets. Do not start a multi-file transaction that it cannot undo.
    for (const path of ['package.json', 'cordis.patch.yml', '.dsh-market/state.json']) {
      try {
        const entry = lstatSync(join(profileDir, path), { throwIfNoEntry: false })
        if (entry !== undefined && !entry.isFile()) return { ok: false, error: `not a regular profile file: ${path} / 配置文件类型不受支持` }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    try {
      beforeManifest = readFileSync(join(profileDir, 'package.json'), 'utf8')
      const currentManifest = JSON.parse(beforeManifest)
      if (JSON.stringify(currentManifest.dsh?.profile?.bundles) !== JSON.stringify(bundles)) {
        return { ok: false, error: 'plugin list changed; retry / 插件列表已变化，请重试' }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    try {
      beforePatch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { ok: false, error: 'could not read user patch / 无法读取插件设置补丁' }
      }
    }
  }
  let patch = beforePatch
  for (const [names, enabled] of [[removing, false], [adding, true]] as const) {
    for (const name of names) {
      const rows = presetSwitchRows(profileDir, name)
      if (rows === null) return { ok: false, error: `switch ${name} in the Plugins page before applying / 请先在插件页切换 ${name}` }
      const previous = patch ?? ''
      const planned = planPresetSwitchPatch(previous, name, rows, enabled)
      if (!planned.ok) return { ok: false, error: planned.reason }
      if (planned.text !== previous) patch = planned.text
    }
  }
  return { ok: true, bundles: candidate.bundles, community, disabled, beforeManifest, beforePatch, patch, switches }
}

/**
 * Preview what applying a preset would change, WITHOUT writing anything.
 * A true installation mismatch or an invalid load order returns the same
 * refusal as apply. A mere package switch is replayed using the saved order
 * and proposed patch.
 */
export function previewPreset(
  profileDir: string,
  name: unknown,
  /** The host's own installation anchor, when it gave one (#781 review). */
  dshInstallDir?: string | null,
): PresetResult & { changes?: PresetChange; mismatch?: PresetMismatch } {
  if (typeof name !== 'string') return { ok: false, error: 'invalid preset name / 组合名称无效' }
  const preset = readPresets(profileDir).find(item => item.name === name)
  if (preset === undefined) return { ok: false, error: 'preset not found / 组合不存在' }

  const plan = planPreset(profileDir, preset, dshInstallDir)
  if (!plan.ok) return plan
  const trial = plan.switches
    ? trialValidatePreset(profileDir, plan.bundles, plan.patch, dshInstallDir)
    : trialValidate(profileDir, preset.bundleOrder, dshInstallDir === undefined ? {} : { dshInstallDir })
  if (!trial.ok) {
    const first = trial.errors[0]
    return {
      ok: false,
      error: `trial validation failed — ${first?.message ?? 'composition would not boot'} / 试启动校验失败：${first?.message ?? '组合无法启动'}`,
    }
  }

  // Check declared before/after rules against the full candidate stack on
  // both switch and reorder-only previews (#1509, #1507).
  const conflicts = validateOrder(plan.bundles, readBundleRules(profileDir, dshInstallDir, plan.bundles))
  if (conflicts.length > 0) {
    return { ok: false, error: 'the preset order violates declared before/after rules / 组合顺序违反了插件声明的 before/after 规则' }
  }
  return { ok: true, changes: presetChanges(profileDir, preset, plan) }
}

function presetChanges(profileDir: string, preset: Preset, plan: Extract<PresetPlan, { ok: true }>): PresetChange {
  const currentOrder = plan.community.filter(name => preset.bundleOrder.includes(name))
  const targetOrder = preset.bundleOrder.filter(name => plan.community.includes(name))
  const reordered = currentOrder.filter((name, index) => name !== targetOrder[index])
  const currentDisabled = readMarketState(profileDir).disabled
  // The market's own names are never applied (self-disable guard) — exclude
  // them from the diff too, so the preview matches what apply will actually do.
  const presetDisabled = new Set(plan.disabled)
  const enabled = [...currentDisabled].filter(name => !presetDisabled.has(name))
  const disabled = [...presetDisabled].filter(name => !currentDisabled.has(name))
  return {
    reordered,
    enabled,
    disabled,
    noop: reordered.length === 0 && enabled.length === 0 && disabled.length === 0,
  }
}

/**
 * Apply a saved preset: trial-validate the candidate order first (refuse
 * without writing on any boot-breaking issue), auto-snapshot the profile,
 * then write the bundle order, switch rows and the disable list. The response carries the
 * change preview so the UI can report exactly what moved.
 */
export function applyPreset(
  profileDir: string,
  name: unknown,
  maxSnapshots: number = DEFAULT_MAX_SNAPSHOTS,
  /** The host's own installation anchor, when it gave one (#781 review). */
  dshInstallDir?: string | null,
): PresetApplyResult {
  if (typeof name !== 'string') return { ok: false, error: 'invalid preset name / 组合名称无效' }
  const preset = readPresets(profileDir).find(item => item.name === name)
  if (preset === undefined) return { ok: false, error: 'preset not found / 组合不存在' }

  const plan = planPreset(profileDir, preset, dshInstallDir)
  if (!plan.ok) {
    logEvent('warn', 'preset', `apply "${name}" rejected: ${plan.error}`)
    return plan
  }
  const trial = plan.switches
    ? trialValidatePreset(profileDir, plan.bundles, plan.patch, dshInstallDir)
    : trialValidate(profileDir, preset.bundleOrder, dshInstallDir === undefined ? {} : { dshInstallDir })
  if (!trial.ok) {
    const first = trial.errors[0]
    logEvent('warn', 'preset', `apply "${name}" rejected by trial validation: ${first?.message ?? 'unknown'}`)
    return {
      ok: false,
      error: `trial validation failed — ${first?.message ?? 'composition would not boot'} / 试启动校验失败：${first?.message ?? '组合无法启动'}`,
      trial: { errors: trial.errors, warnings: trial.warnings, diff: trial.diff },
    }
  }
  // Before/after rules (review B5): the reorder endpoint refuses rule-violating
  // stacks; the preset path must enforce the same gate before writing.
  const conflicts = validateOrder(plan.bundles, readBundleRules(profileDir, dshInstallDir, plan.bundles))
  if (conflicts.length > 0) {
    logEvent('warn', 'preset', `apply "${name}" rejected by before/after rules: ${conflicts.map(c => c.reason).join('; ')}`)
    return { ok: false, error: 'the preset order violates declared before/after rules / 组合顺序违反了插件声明的 before/after 规则' }
  }

  const changes = presetChanges(profileDir, preset, plan)
  const captured = createProfileSnapshot(profileDir, maxSnapshots)
  if (!captured.ok) {
    logEvent('error', 'preset', `apply "${name}" refused: ${captured.error}`)
    return { ok: false, error: captured.error }
  }
  const snapshot = captured.snapshot
  try {
    if (plan.switches) {
      // Apply the same complete stack and patch that passed the trial. Keep
      // dependencies untouched; a preset is not an install or uninstall.
      const path = join(profileDir, 'package.json')
      const rawManifest = readFileSync(path, 'utf8')
      if (rawManifest !== plan.beforeManifest) return { ok: false, error: 'plugin list changed; retry / 插件列表已变化，请重试' }
      const manifest = JSON.parse(rawManifest)
      if (plan.patch !== plan.beforePatch && plan.patch !== null) {
        const written = publishPresetSwitchPatch(join(profileDir, 'cordis.patch.yml'), plan.beforePatch, plan.patch)
        if (!written.ok) return { ok: false, error: written.reason ?? 'could not write user patch' }
      }
      manifest.dsh.profile.bundles = plan.bundles
      writeFileAtomicSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
    } else {
      const ordered = applyBundleOrder(profileDir, preset.bundleOrder, dshInstallDir)
      if (!ordered.ok) return { ok: false, error: ordered.error }
    }
    const state = readMarketState(profileDir, 'throw')
    state.disabled = new Set(plan.disabled)
    writeMarketState(profileDir, state)
  } catch (error) {
    const restored = restoreSnapshot(profileDir, snapshot.id)
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, error: restored.ok ? detail : `${detail}; ${restored.error}` }
  }
  logEvent('info', 'preset', `applied "${name}" (snapshot ${snapshot.id})`)
  return { ok: true, snapshot: snapshot.id, changes }
}

/*
 * Presets deliberately have NO import/export of their own.
 *
 * They had one on the branch this came from, and it was fine code — but
 * the market already answers "take this configuration elsewhere" under
 * Advanced -> Backup & Restore, which carries the whole profile rather
 * than one slice of it. Two export buttons in two tabs, writing two file
 * formats that overlap, is a question the user has to stop and answer
 * before they can do the thing they came to do.
 *
 * Presets stay the local answer to "switch between combinations I have
 * saved". Moving them to another machine is the backup's job.
 */
