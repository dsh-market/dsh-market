import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MAX_AUTO_REPAIR_ATTEMPTS, PendingUpdateJournal, type RepairReport } from '../src/pending-updates.ts'
import { clearStartupRepairEntry, observeStartupRepair } from '../src/startup-repair-report.ts'

describe('startup repair report', () => {
  it('keeps a completed report across remounts, scoped to the active profile, with no raw errors', () => {
    const directory = join(tmpdir(), randomUUID())
    const active = observeStartupRepair('desktop', directory)
    expect(active.read()).toMatchObject({ checking: true, entries: [] })
    active.finish({
      reinstalled: ['fixed-package'],
      finished: ['@scope/intact-package'],
      failed: [
        { name: 'incomplete-package', reason: 'C:\\private\\location with credentials', cause: 'timeout' },
        { name: 'C:\\private\\invalid-name', reason: 'private details', cause: 'unknown' },
        { name: 'manual-package', reason: 'limit reached', cause: 'abandoned' },
      ],
      abandoned: ['manual-package'],
    })
    expect(active.read()).toEqual({
      id: expect.any(String), revision: 2, checking: false,
      entries: [
        { name: 'fixed-package', state: 'reinstalled' },
        { name: '@scope/intact-package', state: 'verified' },
        { name: 'incomplete-package', state: 'pending', cause: 'timeout' },
        { name: 'manual-package', state: 'abandoned' },
      ],
    })
    const remount = observeStartupRepair('desktop', directory)
    expect(remount.read()).toMatchObject({ id: active.read().id, checking: true, entries: active.read().entries })
    remount.finish({ reinstalled: [], finished: [], failed: [], abandoned: [] })
    expect(remount.read()).toMatchObject({ id: active.read().id, checking: false, entries: active.read().entries })
    for (const other of [
      observeStartupRepair('another', directory),
      observeStartupRepair('desktop', join(directory, 'another-home')),
    ]) {
      other.finish()
      expect(other.read()).toMatchObject({ checking: false, entries: [] })
      expect(other.read().id).not.toBe(remount.read().id)
    }
  })

  it('keeps the newer result for a package if the previous mount finishes late', () => {
    const directory = join(tmpdir(), randomUUID())
    const older = observeStartupRepair('desktop', directory)
    const recent = observeStartupRepair('desktop', directory)
    recent.finish({ reinstalled: ['fixed-package'], finished: [], failed: [], abandoned: [] })
    const ahead = recent.read()
    expect(ahead).toMatchObject({ checking: true, entries: [{ name: 'fixed-package', state: 'reinstalled' }] })

    older.finish({
      reinstalled: [],
      finished: ['other-package'],
      failed: [{ name: 'fixed-package', cause: 'refused', reason: 'old mount failure' }],
      abandoned: [],
    })
    expect(recent.read()).toEqual({
      id: ahead.id, revision: ahead.revision + 1, checking: false,
      entries: [{ name: 'fixed-package', state: 'reinstalled' }, { name: 'other-package', state: 'verified' }],
    })
    older.finish()
    expect(recent.read().revision).toBe(ahead.revision + 1)
  })

  it('drops a failed entry once a later install of that package settles', () => {
    const directory = join(tmpdir(), randomUUID())
    const active = observeStartupRepair('desktop', directory)
    active.finish({
      reinstalled: [], finished: [],
      failed: [{ name: 'example', reason: 'x', cause: 'refused' }, { name: 'other', reason: 'x', cause: 'refused' }],
      abandoned: [],
    })
    clearStartupRepairEntry('desktop', directory, 'example')
    expect(active.read().entries).toEqual([{ name: 'other', state: 'pending', cause: 'refused' }])
  })

  it('keeps a dismissed update out of a late report and leaves its replacement alone', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dshm-dismiss-'))
    try {
      const input = { profile: 'desktop', name: 'example', from: '1.0.0', to: '2.0.0', spec: 'example@2.0.0' }
      const journal = PendingUpdateJournal.forProfile(directory)
      const old = journal.begin(input)
      for (let i = 0; i < MAX_AUTO_REPAIR_ATTEMPTS; i++) journal.bump(old.id)
      const report: RepairReport = { recordIds: new Map([[old.name, old.id]]), reinstalled: [], finished: [], failed: [], abandoned: [] }
      journal.reportAbandoned(old.id, report)
      const shown = observeStartupRepair(input.profile, directory)
      shown.finish(report)
      expect(shown.read().entries).toEqual([{ name: old.name, state: 'abandoned', repairId: old.id }])

      const saved = readFileSync(journal.file)
      writeFileSync(journal.file, '{')
      expect(() => shown.dismiss(old.name, old.id)).toThrow()
      expect(shown.read().entries).toHaveLength(1)
      writeFileSync(journal.file, saved)

      const late = observeStartupRepair(input.profile, directory)
      const pending = observeStartupRepair(input.profile, directory)
      const fresh = journal.begin(input)
      const next = observeStartupRepair(input.profile, directory)
      shown.dismiss(old.name, old.id)
      late.finish(report)
      pending.finish({ ...report, abandoned: [], failed: [{ name: old.name, cause: 'refused', reason: 'previous attempt' }] })
      expect(late.read().entries).toEqual([])
      expect(journal.list().map(entry => entry.id)).toEqual([fresh.id])
      next.finish({ recordIds: new Map([[fresh.name, fresh.id]]), reinstalled: [fresh.name], finished: [], failed: [], abandoned: [] })
      expect(next.read().entries).toEqual([{ name: fresh.name, state: 'reinstalled' }])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
