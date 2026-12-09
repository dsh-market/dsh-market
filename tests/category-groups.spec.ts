import { describe, expect, it } from 'vitest'

import {
  groupNameForLabel,
  planCategoryGroups,
  type CategoryGroupPlanInput,
} from '../src/client/market-category-groups.ts'
import type { RegistryPlugin } from '../src/client/market-data.ts'

function plugin(name: string, category: string | string[]): RegistryPlugin {
  return {
    name,
    owner: 'owner',
    url: `https://github.com/owner/${name}`,
    category,
    description: {},
    install: name,
    added: '2026-01-01',
  }
}

function input(overrides: Partial<CategoryGroupPlanInput> = {}): CategoryGroupPlanInput {
  return {
    ungrouped: [],
    installed: {},
    plugins: [],
    categories: {},
    lang: 'zh',
    groups: {},
    groupOrder: [],
    themes: new Set<string>(),
    ...overrides,
  }
}

describe('groupNameForLabel (#898)', () => {
  it('drops characters the group route would reject', () => {
    expect(groupNameForLabel('AI & ML')).toBe('AI ML')
    expect(groupNameForLabel('工具 / SDK')).toBe('工具 SDK')
    expect(groupNameForLabel('  spaced  out  ')).toBe('spaced out')
  })

  it('returns null for names that clean to nothing', () => {
    expect(groupNameForLabel('   ')).toBeNull()
    expect(groupNameForLabel('!!!')).toBeNull()
  })

  it('caps the name at the route limit', () => {
    const name = groupNameForLabel('x'.repeat(80))
    expect(name).not.toBeNull()
    expect(name!.length).toBe(40)
  })
})

describe('planCategoryGroups (#898)', () => {
  const categories = {
    ui: { zh: '界面', en: 'UI' },
    tools: { zh: '工具', en: 'Tools' },
  }

  it('files ungrouped plugins under their localized category', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['a', 'b'],
      installed: { a: '^1.0.0', b: '^2.0.0' },
      plugins: [plugin('a', 'ui'), plugin('b', 'ui')],
      categories,
    }))
    expect(plan).toEqual([{ name: '界面', members: ['a', 'b'], create: true }])
  })

  it('merges into an existing group with the same name', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['a'],
      installed: { a: '^1.0.0' },
      plugins: [plugin('a', 'ui')],
      categories,
      groups: { 界面: ['existing'] },
      groupOrder: ['界面'],
    }))
    expect(plan).toEqual([{ name: '界面', members: ['existing', 'a'], create: false }])
  })

  it('recognizes a group created under another UI language', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['a'],
      installed: { a: '^1.0.0' },
      plugins: [plugin('a', 'ui')],
      categories,
      groups: { UI: ['existing'] },
      groupOrder: ['UI'],
    }))
    expect(plan).toEqual([{ name: 'UI', members: ['existing', 'a'], create: false }])
  })

  it('never touches a group the user renamed', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['a'],
      installed: { a: '^1.0.0' },
      plugins: [plugin('a', 'ui')],
      categories,
      groups: { 我的界面: [] },
      groupOrder: ['我的界面'],
    }))
    expect(plan).toEqual([{ name: '界面', members: ['a'], create: true }])
  })

  it('leaves themes out of the plan', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['skin', 'a'],
      installed: { skin: '^1.0.0', a: '^1.0.0' },
      plugins: [plugin('skin', 'theme'), plugin('a', 'ui')],
      categories: { ...categories, theme: { zh: '主题', en: 'Themes' } },
      themes: new Set(['skin']),
    }))
    expect(plan).toEqual([{ name: '界面', members: ['a'], create: true }])
  })

  it('keeps plugins without a usable catalog category ungrouped', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['missing', 'unknown-cat', 'a'],
      installed: { missing: '^1.0.0', 'unknown-cat': '^1.0.0', a: '^1.0.0' },
      plugins: [plugin('unknown-cat', 'not-in-categories'), plugin('a', 'ui')],
      categories,
    }))
    expect(plan).toEqual([{ name: '界面', members: ['a'], create: true }])
  })

  it('files a multi-category plugin under its first catalog category', () => {
    const plan = planCategoryGroups(input({
      ungrouped: ['a'],
      installed: { a: '^1.0.0' },
      plugins: [plugin('a', ['tools', 'ui'])],
      categories,
    }))
    expect(plan).toEqual([{ name: '工具', members: ['a'], create: true }])
  })

  it('makes no plan when there is nothing to file', () => {
    expect(planCategoryGroups(input())).toEqual([])
  })
})
