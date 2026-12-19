import { describe, expect, it } from 'vitest'
import {
  defaultHostPreviewTarget,
  groupHostPreviewVersions,
  incompatibleUpdateKind,
  incompatibleUpdateSummary,
  splitHostPreviewVersions,
} from '../src/host-preview-versions.ts'

const versions = [
  '0.3.0-rc.4',
  '0.3.0-rc.3',
  '0.3.0-alpha.1',
  '0.2.2-rc.5',
  '0.2.2-alpha.2',
]

describe('host preview version picker (#1451)', () => {
  it('splits current, newer, and older builds', () => {
    expect(splitHostPreviewVersions(versions, '0.3.0-rc.3')).toEqual({
      current: '0.3.0-rc.3',
      updatable: ['0.3.0-rc.4'],
      history: ['0.3.0-alpha.1', '0.2.2-rc.5', '0.2.2-alpha.2'],
    })
    expect(defaultHostPreviewTarget(versions, '0.3.0-rc.3')).toBe('0.3.0-rc.4')
  })

  it('stays on the running host when nothing newer is published', () => {
    expect(splitHostPreviewVersions(versions, '0.3.0-rc.4')).toEqual({
      current: '0.3.0-rc.4',
      updatable: [],
      history: ['0.3.0-rc.3', '0.3.0-alpha.1', '0.2.2-rc.5', '0.2.2-alpha.2'],
    })
    expect(defaultHostPreviewTarget(versions, '0.3.0-rc.4')).toBe('0.3.0-rc.4')
  })

  it('picks the newest earlier build when opening history', () => {
    expect(splitHostPreviewVersions(versions, '0.3.0-rc.4').history[0]).toBe('0.3.0-rc.3')
  })

  it('groups history by release line', () => {
    expect(groupHostPreviewVersions(['0.2.2-rc.5', '0.2.2-alpha.2'])).toEqual([
      { line: '0.2.2', versions: ['0.2.2-rc.5', '0.2.2-alpha.2'] },
    ])
  })

  it('calls out whether an incompatible plugin has a supporting update', () => {
    expect(incompatibleUpdateKind({
      updateChecked: true,
      updateVersion: '1.2.0',
      afterUpdate: { status: 'compatible' },
    })).toBe('fix')
    expect(incompatibleUpdateKind({
      updateChecked: true,
      updateVersion: '1.2.0',
      afterUpdate: { status: 'compatible' },
      heldUpdate: { latest: '1.2.0', until: '2026-12-20T00:00:00.000Z' },
    })).toBe('fix-held')
    expect(incompatibleUpdateKind({
      updateChecked: true,
      updateVersion: '1.2.0',
      afterUpdate: { status: 'incompatible' },
    })).toBe('still-bad')
    expect(incompatibleUpdateKind({
      updateChecked: true,
      updateVersion: null,
      afterUpdate: null,
    })).toBe('no-update')
    expect(incompatibleUpdateKind({
      updateChecked: false,
      updateVersion: null,
      afterUpdate: null,
    })).toBe('unchecked')
    expect(incompatibleUpdateSummary(['fix', 'no-update'])).toBe('fix')
    expect(incompatibleUpdateSummary(['fix-held', 'no-update'])).toBe('held')
    expect(incompatibleUpdateSummary(['no-update', 'still-bad'])).toBe('none')
    expect(incompatibleUpdateSummary(['unchecked', 'unchecked'])).toBe('unknown')
    expect(incompatibleUpdateSummary(['no-update', 'unchecked'])).toBe('partial-unknown')
  })
})
