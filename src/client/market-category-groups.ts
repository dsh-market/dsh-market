/**
 * "Group by category" (#898, first stage): one click files the plugins that
 * are still under "Ungrouped" into groups named after their catalog category.
 *
 * This is deliberately NOT a background rule. The plan is computed from the
 * list on screen, applied once through the ordinary group route, and never
 * re-applied when a new plugin is installed or after the user moves a plugin
 * by hand. Memberships and names stay ordinary `state.json` groups — nothing
 * here is persisted separately.
 *
 * Themes are left out of the plan: the market's group switch may hold at most
 * one theme, so a "Themes" group would be rejected by the same route that
 * enforces that rule. The category name is looked up in the catalog's own
 * bilingual labels, so a group created in one UI language is recognized by
 * its label aliases after the user switches languages; a group the user
 * renamed matches no label and is therefore never touched or renamed.
 */

import {
  catalogEntryForInstalled,
  pluginCategories,
  type InstalledRepoHints,
  type InstalledRepoIdentities,
  type LocalizedText,
  type RegistryPlugin,
} from './market-data.ts'

/** One group the click will create (+) or merge into (no flag). */
export interface CategoryGroupPlanItem {
  /** Group name, already valid for the group route. */
  name: string
  /** Full member list to store: existing members first, then the additions. */
  members: string[]
  /** True when the group does not exist yet and must be created first. */
  create: boolean
}

export interface CategoryGroupPlanInput {
  /** Names currently under "Ungrouped"; only these are ever considered. */
  ungrouped: readonly string[]
  /** Installed package name → spec, as the /installed route reports it. */
  installed: Record<string, string>
  /** Catalog entries the market already holds. */
  plugins: RegistryPlugin[]
  /** Catalog category labels indexed by id. */
  categories: Record<string, LocalizedText> | undefined
  /** Active UI language ('zh' / 'en' / 'ja' / …). */
  lang: string
  groups: Record<string, readonly string[]>
  groupOrder: readonly string[]
  /** Installed plugins whose catalog category marks them as themes. */
  themes: ReadonlySet<string>
  repoIdentities?: InstalledRepoIdentities
  repoHints?: InstalledRepoHints
}

/** Same alphabet the group route accepts (see src/groups.ts). */
const GROUP_NAME_MAX = 40
const GROUP_NAME_ILLEGAL = /[^\p{L}\p{N}_ -]+/gu

/**
 * Turn a catalog label into a name the group route accepts. Catalog labels
 * are prose ("AI & ML", "Tools / SDK"), while a group name allows only
 * letters, digits, spaces, `_` and `-`; dropping the rest keeps the click
 * from failing on a label the catalog itself thinks is fine.
 */
export function groupNameForLabel(label: string): string | null {
  const cleaned = label
    .replace(GROUP_NAME_ILLEGAL, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, GROUP_NAME_MAX)
    .trim()
  return cleaned === '' ? null : cleaned
}

/** Every non-empty label a category carries, in catalog order. */
function categoryLabels(categories: Record<string, LocalizedText> | undefined, id: string): string[] {
  const labels = categories?.[id]
  if (labels === undefined) return []
  return Object.values(labels).filter((value): value is string => typeof value === 'string' && value.trim() !== '')
}

/**
 * The category's name in the active language, falling back to English and
 * then to whatever the catalog does have. Null means the catalog carries no
 * readable name for the category — the plugins stay ungrouped rather than
 * getting an internal id as a group name.
 */
function categoryLabel(categories: Record<string, LocalizedText> | undefined, id: string, lang: string): string | null {
  const labels = categories?.[id]
  if (labels === undefined) return null
  for (const key of [lang, 'en', ...Object.keys(labels)]) {
    const value = labels[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/**
 * Compute the changes one "Group by category" click would make. Empty means
 * there is nothing to do (no ungrouped plugin has a usable catalog category).
 *
 * Rules, in order:
 * - only names present in `ungrouped` (a plugin the user moved by hand is not
 *   touched);
 * - no catalog entry, an empty category list, a theme, or a category with no
 *   readable label stays ungrouped;
 * - an existing group whose name equals the category's label in ANY catalog
 *   language is merged into (this is what keeps a group created before a UI
 *   language switch from being duplicated); a group the user renamed matches
 *   no label and is left alone;
 * - otherwise the group is created with the label in the active language.
 */
export function planCategoryGroups(input: CategoryGroupPlanInput): CategoryGroupPlanItem[] {
  // Bucket by the normalized label first: two plugins of one category share a
  // bucket, and two categories whose labels normalize to the same string are
  // filed together rather than fighting over one group name.
  const buckets = new Map<string, { members: string[]; categoryIds: string[] }>()
  for (const name of input.ungrouped) {
    if (input.themes.has(name)) continue
    const spec = input.installed[name]
    if (spec === undefined) continue
    const entry = catalogEntryForInstalled(
      input.plugins,
      name,
      String(spec),
      input.repoIdentities?.[name],
      input.repoHints?.[name],
    )
    if (entry === undefined) continue
    const categoryIds = pluginCategories(entry)
    // A multi-category entry is filed under its first catalog category: one
    // click files each plugin once, the way the Discover card reads it.
    const categoryId = categoryIds[0]
    if (categoryId === undefined) continue
    const label = categoryLabel(input.categories, categoryId, input.lang)
    if (label === null) continue
    const groupName = groupNameForLabel(label)
    if (groupName === null) continue
    const bucket = buckets.get(groupName)
    if (bucket === undefined) {
      buckets.set(groupName, { members: [name], categoryIds: [categoryId] })
    } else {
      bucket.members.push(name)
      if (!bucket.categoryIds.includes(categoryId)) bucket.categoryIds.push(categoryId)
    }
  }

  const plans = new Map<string, CategoryGroupPlanItem>()
  for (const [bucketName, bucket] of buckets) {
    const aliases = new Set<string>()
    for (const categoryId of bucket.categoryIds) {
      for (const label of categoryLabels(input.categories, categoryId)) {
        const normalized = groupNameForLabel(label)
        if (normalized !== null) aliases.add(normalized)
      }
    }
    // Exact name first (the label in the active language), then any label
    // alias, in the user's own group order so the choice is stable.
    const existingName = Object.hasOwn(input.groups, bucketName)
      ? bucketName
      : input.groupOrder.find(name => aliases.has(name) && Object.hasOwn(input.groups, name))
    const target = existingName ?? bucketName
    const planned = plans.get(target)
    if (planned === undefined) {
      const members = existingName === undefined ? [] : [...(input.groups[existingName] ?? [])]
      for (const member of bucket.members) if (!members.includes(member)) members.push(member)
      plans.set(target, { name: target, members, create: existingName === undefined })
    } else {
      for (const member of bucket.members) if (!planned.members.includes(member)) planned.members.push(member)
    }
  }
  return [...plans.values()]
}
