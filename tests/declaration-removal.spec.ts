import { describe, expect, it } from 'vitest'
import { classifyDeclarationRemoval, DECLARATION_REMOVAL_COPY } from '../src/declaration-removal.ts'

describe('classifyDeclarationRemoval', () => {
  it.each([
    [{ declared: true, loadable: false }, 'remove'],
    [{ declared: false, loadable: false }, 'not-declared'],
    [{ declared: false, loadable: true }, 'not-declared'],
    [{ declared: true, loadable: true }, 'still-loadable'],
  ] as const)('classifies %j as %s', (input, verdict) => {
    expect(classifyDeclarationRemoval(input)).toBe(verdict)
  })

  it('treats omitted fields as false at the JavaScript boundary', () => {
    type Input = Parameters<typeof classifyDeclarationRemoval>[0]
    expect(classifyDeclarationRemoval({ loadable: true } as Input)).toBe('not-declared')
    expect(classifyDeclarationRemoval({ declared: true } as Input)).toBe('remove')
    expect(classifyDeclarationRemoval({} as Input)).toBe('not-declared')
  })

  it('explains the next step for each verdict in Chinese and English', () => {
    expect(DECLARATION_REMOVAL_COPY.remove.zh).toMatch(/移除.*cordis\.patch\.yml/)
    expect(DECLARATION_REMOVAL_COPY.remove.en).toMatch(/removed.*cordis\.patch\.yml/i)
    expect(DECLARATION_REMOVAL_COPY['not-declared'].zh).toMatch(/声明.*刷新/)
    expect(DECLARATION_REMOVAL_COPY['not-declared'].en).toMatch(/declaration.*refresh/i)
    expect(DECLARATION_REMOVAL_COPY['still-loadable'].zh).toMatch(/加载.*卸载/)
    expect(DECLARATION_REMOVAL_COPY['still-loadable'].en).toMatch(/load.*uninstall/i)
  })
})
