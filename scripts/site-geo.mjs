/**
 * GEO / AEO structured data helpers for dshmarket.com:
 * - Authoritative first-party DSH host compatibility matrix (derived from CI web-e2e)
 * - Bilingual FAQ blocks + matching Schema.org FAQPage JSON-LD for high-intent guides
 * - Zero-backend share bar (pure URL copy, no cookies or browser storage)
 */

export const HOST_COMPAT_MATRIX = [
  {
    line: '0.4.0-rc.2 (latest) / 0.4.0-rc.1 / 0.4.0-alpha',
    status: { en: 'Tested (Ubuntu + Windows + live host)', zh: '已实测通过（Linux + Windows + 真实宿主）' },
    pluginsTab: { en: 'Yes (plugins.tab + sidebar)', zh: '支持（插件页签 + 侧边栏）' },
    inPlace: { en: 'Yes (Desktop updateBundle)', zh: '支持（桌面端原地更新）' },
    minMarket: '1.89.2+',
  },
  {
    line: '0.3.0-rc.5 / 0.3.0-rc.4 / 0.3.0-rc.1–3 / 0.3.0-alpha.1',
    status: { en: 'Tested (Ubuntu CI)', zh: '已实测通过（CI 全绿）' },
    pluginsTab: { en: 'Yes (plugins.tab)', zh: '支持（插件 → 插件市场）' },
    inPlace: { en: 'Yes (Desktop updateBundle)', zh: '支持（桌面端原地更新）' },
    minMarket: '1.88.1+',
  },
  {
    line: '0.2.2-rc.5',
    status: { en: 'Tested (CI E2E green)', zh: '已实测通过（CI 全绿）' },
    pluginsTab: { en: 'Yes (plugins.tab + add menu)', zh: '支持（页签 + 添加菜单）' },
    inPlace: { en: 'Yes (with journal repair)', zh: '支持（含断电/失败修复）' },
    minMarket: '1.66+',
  },
  {
    line: '0.2.1-rc / 0.2.3-alpha',
    status: { en: 'Tested (CI E2E green)', zh: '已实测通过（CI 全绿）' },
    pluginsTab: { en: 'Yes (plugins.tab)', zh: '支持（插件 → 插件市场）' },
    inPlace: { en: 'Yes (when host exposes manager)', zh: '支持（宿主提供管理器时）' },
    minMarket: '1.66+',
  },
  {
    line: '0.1.7-rc.2 / 0.2.0-rc.2',
    status: { en: 'Tested (CI E2E green)', zh: '已实测通过（CI 全绿）' },
    pluginsTab: { en: 'Settings → Plugins tab', zh: '设置 → 插件页签' },
    inPlace: { en: 'CLI / remove-and-install', zh: '命令行 / 卸载重装路径' },
    minMarket: '1.40+',
  },
  {
    line: '0.1.0-rc.8 – 0.1.2-alpha.2',
    status: { en: 'Legacy floor (Ubuntu + Windows)', zh: '最低兼容线（Linux + Windows）' },
    pluginsTab: { en: 'Settings → Market', zh: '设置 → 插件市场' },
    inPlace: { en: 'CLI / remove-and-install', zh: '命令行 / 卸载重装路径' },
    minMarket: '1.0+',
  },
]

export const GUIDE_FAQS = {
  'best-dsh-plugins': {
    en: [
      {
        q: 'How many DeepSeek Harness plugins should I install at first?',
        a: 'Start with 3 to 5 focused plugins matching your daily workflow (one plugin manager, one session or memory helper, one coding or search tool, and optionally one theme). Installing too many overlapping tool plugins inflates prompt tokens and increases UI slot conflicts.',
      },
      {
        q: 'How can I tell which DSH plugins are genuinely active instead of mirror noise?',
        a: 'Look at 30-day combined npm + npmmirror downloads alongside GitHub stars and recent release dates. Even 0-star npm packages often get 800–2,500 monthly downloads from mirror syncs, so prioritize plugins with several thousand monthly downloads, real stars, and passing install tests.',
      },
      {
        q: 'Do DeepSeek Harness plugins work on DSH 0.3.0-rc.3?',
        a: 'Plugins whose peerDependencies["@deepseek-ai/dsh-settings"] covers ^0.3.0-alpha.1 (including dshmarket@1.88.1+) load cleanly on DSH 0.3.0-rc.1, 0.3.0-rc.2, and 0.3.0-rc.3. Older plugins pinned only to 0.2.x are blocked by the host compatibility gate until updated.',
      },
    ],
    zh: [
      {
        q: '刚开始用 DeepSeek Harness，建议装几个插件？',
        a: '建议先装 3–5 个职责清晰的插件（1 个插件市场管理器、1 个会话或记忆插件、1 个编程或搜索工具，外加可选 1 款主题）。一次装太多功能重叠的工具插件会增加上下文 Token 占用，也更容易引发界面槽位冲突。',
      },
      {
        q: '怎么区分真实热门插件和 npm 镜像底噪下载量？',
        a: '把近 30 天合并下载量（npm + npmmirror）、GitHub Star 和最近发版时间结合起来看。0 Star 的新包也会因镜像同步产生 800–2,500 次月下载，优先选下载量数千以上、有真实 Star 且通过实测的插件。',
      },
      {
        q: 'DSH 插件兼容最新的 DSH 0.3.0-rc.3 吗？',
        a: '只要插件的 peerDependencies["@deepseek-ai/dsh-settings"] 覆盖 ^0.3.0-alpha.1（例如 dshmarket@1.88.1 及以上），即可在 DSH 0.3.0-rc.1 / 0.3.0-rc.2 / 0.3.0-rc.3 正常加载；仍停留在 0.2.x 范围的旧插件会被宿主兼容门槛拦截，需等待作者发新版本。',
      },
    ],
  },
  'fix-dsh-plugin-errors': {
    en: [
      {
        q: 'Why does DSH say "installation rejected: Plugin is incompatible with dsh 0.3.0"?',
        a: 'DSH validates every plugin’s peerDependencies["@deepseek-ai/dsh-settings"] range before installing. Upgrade to a compatible release (for example dsh plugin add dshmarket@1.88.3 for DSH 0.3.0-alpha.1 / 0.3.0-rc.1 / 0.3.0-rc.2 / 0.3.0-rc.3) instead of forcing an older build.',
      },
      {
        q: 'How do I fix EPERM or file-lock errors on Windows when updating plugins?',
        a: 'Quit DeepSeek Harness Desktop completely so no Node.js or Electron process holds open handles inside ~/.dsh/profiles/desktop/node_modules, wait a few seconds, then retry the install or update. dsh-market also automatically cleans stale package.json.lock files left by dead PIDs.',
      },
      {
        q: 'What if a plugin installs without errors but does not show up in the UI?',
        a: 'First verify you installed it into the active profile (desktop vs. web). Then check the Installed tab in dsh-market: client-only plugins need a browser refresh, server plugins need a host restart, and plugins missing from dsh.profile.bundles will not load until re-enabled.',
      },
    ],
    zh: [
      {
        q: '安装插件提示与 DSH 0.3.0 不兼容怎么解决？',
        a: 'DSH 会在安装前校验插件的 peerDependencies["@deepseek-ai/dsh-settings"] 版本范围。请直接升级到适配版（例如 DSH 0.3.0-alpha.1 / 0.3.0-rc.1 / 0.3.0-rc.2 / 0.3.0-rc.3 对应 dshmarket@1.88.1 及以上），不要强行豁免旧版本。',
      },
      {
        q: 'Windows 更新插件报 EPERM 或文件被占用怎么办？',
        a: '请先彻底退出 DSH 桌面端（确保没有残留的 Node/Electron 进程占用 ~/.dsh/profiles/desktop/node_modules），等待几秒后重试；dsh-market 也会在下次启动时自动清理失效 PID 留下的陈旧 package.json.lock。',
      },
      {
        q: '插件提示安装成功，但界面里找不到入口怎么办？',
        a: '先确认是否装错了 profile（桌面端是 desktop，网页端是 web）；再到「已安装」页核对状态：前端插件需刷新页面，服务端插件需重启宿主，如果包不在 dsh.profile.bundles 中则需重新启用。',
      },
    ],
  },
  'desktop-vs-web': {
    en: [
      {
        q: 'Do DSH Desktop and dsh web share installed plugins?',
        a: 'No. DSH Desktop reads ~/.dsh/profiles/desktop/package.json while dsh web reads ~/.dsh/profiles/web/package.json. Installing a plugin with --profile web will not make it appear in the Desktop app.',
      },
      {
        q: 'How do I install dsh-market in DSH Desktop vs. dsh web?',
        a: 'In DSH Desktop, open Settings → Plugins → Add plugin and enter dshmarket (or quit Desktop first and run dsh plugin --profile desktop add dshmarket). In dsh web, run dsh plugin --profile web add dshmarket and restart dsh web.',
      },
    ],
    zh: [
      {
        q: 'DSH 桌面端和 dsh web 共用同一份已装插件吗？',
        a: '不共用。桌面端读取 ~/.dsh/profiles/desktop/package.json，网页端读取 ~/.dsh/profiles/web/package.json。用 --profile web 装的插件不会自动出现在桌面端里。',
      },
      {
        q: '桌面端和 dsh web 分别怎么安装 dsh-market？',
        a: '桌面端直接在「设置 → 插件 → 添加插件」输入 dshmarket（或彻底退出桌面端后执行 dsh plugin --profile desktop add dshmarket）；网页端执行 dsh plugin --profile web add dshmarket 后重启即可。',
      },
    ],
  },
  'dsh-plugin-updates-rollback': {
    en: [
      {
        q: 'What happens if an update fails halfway on DSH Desktop?',
        a: 'dsh-market writes a durable repair record in pending-updates.json before the host swaps versions. If the new version fails to install or activate and the old version is missing from disk, dsh-market automatically reinstalls the previous version on the next startup.',
      },
      {
        q: 'Why does an update stay queued while an agent is running?',
        a: 'Updating a plugin reloads modules inside the running host. To avoid interrupting active tool calls or losing in-flight conversation state, dsh-market waits until active agent turns settle before applying the swap.',
      },
    ],
    zh: [
      {
        q: '桌面端更新插件中途失败了，会不会把原来的插件弄丢？',
        a: 'dsh-market 在更新前会先在 pending-updates.json 写一条持久化修复记录。如果新版本安装失败且旧版本已不在磁盘上，下次重启 DSH 时市场会自动把旧版本装回来。',
      },
      {
        q: '为什么有 Agent 正在运行时，插件更新会进入排队？',
        a: '更新插件会触发宿主模块重载。为避免打断正在执行的工具调用或丢失当前轮次状态，dsh-market 会等活跃会话空闲后再自动执行更新。',
      },
    ],
  },
  'permission-labels': {
    en: [
      {
        q: 'Does "Nothing detected" mean a DSH plugin is guaranteed safe?',
        a: 'No. Static capability scanning inspects known code patterns in the published artifact without running it. Obfuscated code or runtime downloads can evade static rules, so always verify the author and source repository before installing.',
      },
      {
        q: 'Are "Read credentials" and "Network access" always malicious?',
        a: 'Not necessarily. Model provider plugins, cloud sync tools, and GitHub integrations legitimately read API keys or tokens and call HTTPS endpoints. Compare the labels against what the plugin actually claims to do.',
      },
    ],
    zh: [
      {
        q: '能力扫描显示「没有扫描到」是不是就代表绝对安全？',
        a: '不是。静态扫描只在不运行代码的前提下匹配已知特征，无法覆盖混淆代码或运行时动态拉取的逻辑；安装前仍需确认作者与源码仓库是否可信。',
      },
      {
        q: '看到「读取密钥」和「联网」是不是就说明插件有毒？',
        a: '不一定。模型接入、云端同步和 GitHub 类插件本来就需要读取 API Key 并发起 HTTPS 请求。关键是看这些能力与插件声明的用途是否一致。',
      },
    ],
  },
  'dsh-mcp-and-skills-plugins': {
    en: [
      {
        q: 'When should I use a Skill plugin instead of an MCP tool plugin in DSH?',
        a: 'Use a Skill plugin when you want reusable instructions, checklists, or local scripts without adding permanent runtime tools to every prompt. Use an MCP or Tool plugin when the model needs structured, deterministic access to an external service or local database.',
      },
      {
        q: 'How do I add the community catalog to DSH’s built-in Discover tab?',
        a: 'On DSH 0.2.1+, open Plugins → Discover → Index sources and add https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json (or install dshmarket for search, update management, backups, and compatibility checks).',
      },
    ],
    zh: [
      {
        q: '在 DSH 里什么时候该用 Skill（技能包），什么时候该用 MCP 工具插件？',
        a: '只需要沉淀工作方法、检查清单或配套脚本、且不想给每轮对话常驻一堆工具定义时，选 Skill 最轻；需要模型以结构化参数稳定调用外部 API、数据库或本地服务时，选 MCP 或工具插件。',
      },
      {
        q: '怎么把社区目录接到 DSH 自带的「发现」页？',
        a: '在 DSH 0.2.1+ 中打开「插件 → 发现 → 索引源」，添加 https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json 即可；如需更新管理、备份迁移和兼容检测，可直接安装 dshmarket。',
      },
    ],
  },
  'dsh-themes-and-ui-customization': {
    en: [
      {
        q: 'Can I enable two DSH theme plugins at the same time?',
        a: 'Theme plugins override the same CSS custom properties, so enabling two at once causes unpredictable visual clashes. dsh-market treats theme selection as mutually exclusive and switches cleanly with one click.',
      },
      {
        q: 'How do I recover if a UI plugin breaks the DeepSeek Harness layout?',
        a: 'Disable or uninstall the offending UI plugin from Settings → Plugins (or remove it from dsh.profile.bundles in your profile package.json) and reload the browser tab. Pure theme and client UI plugins leave no backend state behind.',
      },
    ],
    zh: [
      {
        q: '可以同时开启两款 DSH 主题插件吗？',
        a: '不建议。主题插件会覆盖同一套 CSS 变量，同时启用容易造成配色混乱。在 dsh-market 的主题页切换时，会自动做互斥切换。',
      },
      {
        q: '如果某个界面插件把页面弄错位了怎么恢复？',
        a: '在「设置 → 插件」里关闭或卸载该插件（或在 profile 的 package.json 里把它从 dsh.profile.bundles 移除）并刷新页面即可；纯前端主题与界面插件不会遗留服务端状态。',
      },
    ],
  },
}

export function faqJsonLd(faqs) {
  if (!faqs || faqs.length === 0) return null
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqs.map(({ q, a }) => ({
      '@type': 'Question',
      name: q,
      acceptedAnswer: { '@type': 'Answer', text: a },
    })),
  }
}

export function faqSectionHtml(loc, faqs, esc) {
  if (!faqs || faqs.length === 0) return ''
  const title = loc.code === 'zh' ? '常见问题（FAQ）' : 'Frequently Asked Questions'
  const rows = faqs.map(({ q, a }) => `  <details class="faq-item" open>
    <summary>${esc(q)}</summary>
    <p>${esc(a)}</p>
  </details>`).join('\n')
  return `\n<section class="faq-box" aria-labelledby="faq-heading">
  <h2 id="faq-heading">${title}</h2>
${rows}
</section>`
}

export function hostCompatTableHtml(loc, esc) {
  const isZh = loc.code === 'zh'
  const heading = isZh ? 'DSH 宿主版本兼容矩阵（CI 真实宿主实测）' : 'DSH Host Compatibility Matrix (CI Verified)'
  const intro = isZh
    ? '以下数据直接来自 dsh-market 每次合入执行的真实 DSH 宿主 web-e2e 矩阵，方便快速核对当前 DSH 版本与入口位置：'
    : 'Measured directly by dsh-market’s CI web-e2e suite against real @deepseek-ai/dsh releases:'
  const headers = isZh
    ? ['DSH 版本线', '实测状态', '市场入口位置', '更新机制', '最低市场版本']
    : ['DSH version line', 'CI test status', 'Market entry seat', 'Update path', 'Min dshmarket']
  const rows = HOST_COMPAT_MATRIX.map((r) => `      <tr><td><code>${esc(r.line)}</code></td><td>${esc(r.status[loc.code])}</td><td>${esc(r.pluginsTab[loc.code])}</td><td>${esc(r.inPlace[loc.code])}</td><td><code>${esc(r.minMarket)}</code></td></tr>`).join('\n')
  return `\n<section aria-labelledby="compat-matrix-heading">
  <h2 id="compat-matrix-heading">${heading}</h2>
  <p>${intro}</p>
  <div class="tablewrap">
    <table>
      <thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </div>
</section>`
}

export function shareBarHtml(loc, url, labelEn, labelZh, esc) {
  const isZh = loc.code === 'zh'
  const btn = isZh ? labelZh : labelEn
  const copied = isZh ? '已复制分享链接' : 'Share link copied'
  const hint = isZh ? '纯静态链接，可直接发给同事或贴进讨论区。' : 'Direct link — easy to drop in a team chat, issue, or post.'
  return `\n<div class="share-bar">
  <button type="button" class="share-btn" data-share-url="${esc(url)}" data-copied="${esc(copied)}">${esc(btn)}</button>
  <span class="share-hint">${esc(hint)}</span>
</div>`
}
