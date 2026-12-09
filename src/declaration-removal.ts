export type DeclarationRemovalVerdict = 'remove' | 'not-declared' | 'still-loadable'

export function classifyDeclarationRemoval(input: { declared: boolean; loadable: boolean }): DeclarationRemovalVerdict {
  if (!input.declared) return 'not-declared'
  return input.loadable ? 'still-loadable' : 'remove'
}

export const DECLARATION_REMOVAL_COPY = {
  remove: {
    en: 'Removed both profile declarations. Patch rows were kept. If DSH fails to start after a restart, check for leftover rows in cordis.patch.yml.',
    zh: '已移除两处声明。补丁行未清。重启后若启动失败，请检查 cordis.patch.yml 中的残留行。',
  },
  'not-declared': {
    en: 'Nothing to remove. The profile has no declaration for this plugin. Refresh the installed list.',
    zh: '无法移除。配置中没有这条声明。请刷新已安装列表。',
  },
  'still-loadable': {
    en: 'The declaration was kept. This plugin can still load. Choose Uninstall from its menu.',
    zh: '声明已保留。插件仍可加载。请在菜单中选择「卸载」。',
  },
} as const satisfies Record<DeclarationRemovalVerdict, { en: string; zh: string }>
