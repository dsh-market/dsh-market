/**
 * One page per catalog category, computed from the snapshot and, where we have
 * it, from the real install tests (site/install-tests.json). Hand-written
 * editorial notes explain what each category covers and what to watch for; all
 * numbers, rankings, and install outcomes are computed from data on every build.
 */
import { TESTED_UI } from './site-tested.mjs'

const fmt = (n) => new Intl.NumberFormat('en-US').format(n)
const pct = (a, b) => (b === 0 ? '0' : (Math.round((a / b) * 1000) / 10).toFixed(1))
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  if (!s.length) return 0
  const mid = s.length >> 1
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}
export const MIN_PER_CATEGORY = 8
const TOP = 15
const RECENT = 10

// Concise, plain-language guidance per category so each category page helps a
// visitor decide what belongs in their profile instead of being a bare table.
const CAT_EDITORIAL = {
  agi: {
    en: 'Experimental plugins exploring multi-agent orchestration, self-reflection loops, autonomous planning, and long-horizon reasoning inside DeepSeek Harness. Many plugins here launch sub-agents or make extra model calls in the background, so check their permission labels and token usage notes before leaving them enabled on daily work.',
    zh: '这里收录探索多智能体协同、自我反思、自主规划与长程推理的实验性插件。这类插件经常在后台自行发起子任务或多次调用模型，建议在日常主力环境启用前先看清权限标签和 token 消耗说明。',
  },
  ui: {
    en: 'Interface upgrades for dsh web and the desktop app: sidebars, split panes, command palettes, keyboard shortcuts, layout tweaks, and status bars. Because two UI plugins can modify the same screen region, install one at a time and keep your profile lean rather than stacking overlapping layout mods.',
    zh: '面向 dsh web 与桌面端的界面增强插件，包括侧边栏、分屏、命令面板、快捷键、布局微调与状态栏。多个 UI 插件可能修改同一块页面区域，建议一次装一个、确认不冲突再叠加。',
  },
  usage: {
    en: 'Token counters, context-window meters, cost estimators, and billing dashboards that track how much each conversation spends across providers. Look for plugins that read local usage logs rather than proxying your prompts through an external server.',
    zh: 'Token 统计、上下文占用条、费用估算与账单面板，帮你看清每次对话花了多少。优先选择直接读取本地用量数据、不把对话额外转发到第三方服务器的插件。',
  },
  theme: {
    en: 'Color schemes, typography presets, and visual themes for DeepSeek Harness. Inside dsh-market, themes switch cleanly with one click and stay active across restarts. A theme normally needs no shell or key access — if one asks to run commands, inspect its repository first.',
    zh: 'DeepSeek Harness 的配色方案、字体排版与视觉主题。在 dsh-market 里安装主题后可以一键互斥切换，重启后仍然保留。纯主题插件通常不需要执行命令或读取密钥，如果权限标签里出现了这些项，安装前请先看源码。',
  },
  model: {
    en: 'Connectors for additional AI model providers, OpenAI-compatible gateways, local inference servers (Ollama, vLLM, LM Studio), and multi-account routing. Network and key-reading labels are completely normal here; verify which API endpoint URLs the plugin contacts before entering credentials.',
    zh: '用于接入更多 AI 模型服务、OpenAI 兼容网关、本地推理服务（Ollama、vLLM、LM Studio）与多账号路由的插件。这类插件出现「会联网」和「会用密钥」属于正常现象，填入密钥前先核对它实际请求的接口地址。',
  },
  identity: {
    en: 'Plugins for agent personas, identity profiles, inter-agent messaging, and team or external channel bridges. Check where profile state is stored and whether any outbound webhooks or third-party chat tokens are required.',
    zh: '用于智能体角色身份、多套人格配置、跨智能体通信与外部渠道桥接的插件。安装前注意查看身份数据存放在本地还是远端，以及是否需要配置外部聊天平台的令牌。',
  },
  session: {
    en: 'Tools for managing chat history: branching conversations, exporting transcripts, full-text search across past sessions, tagging, archiving, and context compaction. Most of these read and write local session files, so taking a quick backup before trying bulk-edit plugins is good practice.',
    zh: '用于管理对话记录的工具：会话分支、记录导出、历史全文检索、标签归档与上下文压缩。这类插件通常会读写本地会话文件，试用带批量修改功能的插件前建议先留一份备份。',
  },
  memory: {
    en: 'Long-term memory systems that carry facts, project conventions, and user preferences across separate DeepSeek Harness sessions. Compare where memories are stored (plain Markdown, local SQLite, vector DB, or cloud sync) and whether retrieval adds extra model calls on each turn.',
    zh: '让 DeepSeek Harness 跨会话记住事实、项目约定和个人偏好的长期记忆插件。挑选时重点看记忆存在哪里（本地 Markdown、SQLite、向量库还是云同步），以及每轮检索会不会额外消耗模型调用。',
  },
  tools: {
    en: 'General-purpose capabilities that extend what your agent can do: file utilities, search connectors, calculators, database clients, MCP bridges, and OS integrations. Because tool plugins often access local files or run shell commands, match their permission labels against the task you expect them to perform.',
    zh: '扩展智能体动手能力的通用工具插件：文件处理、搜索接入、数据库客户端、MCP 桥接与系统集成。工具类插件常见读写文件或执行命令权限，安装前核对权限清单是否与它的用途一致。',
  },
  wsl: {
    en: 'Utilities built specifically for Windows and WSL (Windows Subsystem for Linux) users: path translation, clipboard sharing, browser handoff, and cross-environment shell execution. If you run dsh on macOS or native Linux, you can skip this category.',
    zh: '专为 Windows 与 WSL（Windows 子系统 Linux）环境设计的插件：路径转换、剪贴板互通、浏览器拉起与跨环境命令执行。如果你在 macOS 或原生 Linux 上运行 dsh，可以略过这一分类。',
  },
  browser: {
    en: 'Web browsing, page scraping, headless browser automation, and live web-search plugins for DeepSeek Harness. Check whether a plugin relies on an already-installed Chrome/Chromium binary or downloads its own browser driver during setup.',
    zh: '网页浏览、内容提取、无头浏览器自动化与实时联网搜索插件。安装前可以留意它是否复用本机已有的 Chrome/Chromium，还是会在安装时自行下载浏览器内核。',
  },
  vision: {
    en: 'Image understanding, screenshot capture, OCR, diagram inspection, and multimodal attachment helpers. Keep in mind that sending screenshots or local images to a cloud vision model transmits those files to whichever provider you configured.',
    zh: '图片理解、截图采集、OCR 文字识别、图表分析与多模态附件处理插件。使用云端视觉模型时，你发送的截图与本地图片会上传到所配置的模型服务商。',
  },
  voice: {
    en: 'Speech-to-text dictation, text-to-speech playback, voice wake-up, and audio transcription plugins. Check whether audio is processed locally on your device (for example via Whisper) or streamed to a hosted speech API.',
    zh: '语音输入转文字、语音朗读播报、语音唤醒与音频转写插件。选择时先看清音频是在本机离线识别（例如本地 Whisper），还是发送到云端语音接口处理。',
  },
  docs: {
    en: 'Markdown extensions, LaTeX math, Mermaid diagrams, PDF/DOCX readers, slide exporters, and rich artifact renderers. These plugins focus on reading and displaying structured documents cleanly inside the chat window.',
    zh: 'Markdown 扩展、LaTeX 公式、Mermaid 图表、PDF/DOCX 文档读取、幻灯片导出与富文本渲染插件。它们主要用于在对话窗口里更清晰地读取和展示结构化文档。',
  },
  skill: {
    en: 'Reusable skill packs, prompt libraries, domain playbooks, and slash-command bundles that teach DeepSeek Harness repeatable procedures. Prefer skill packages whose instructions are plain, inspectable Markdown files in their repository.',
    zh: '可复用的技能包、提示词库、领域流程手册与斜杠命令集合，用来让 DeepSeek Harness 稳定执行固定套路。优先选择仓库里指令清晰、可直接阅读的纯 Markdown 技能包。',
  },
  workflow: {
    en: 'Task schedulers, multi-step pipelines, hooks, triggers, and batch automation plugins for running recurring or chained jobs. Review what commands or background schedules a workflow plugin registers before turning it on unattended.',
    zh: '定时任务、多步骤流水线、事件钩子与批量自动化插件，适合周期性或串联式任务。开启无人值守运行前，先确认它注册了哪些命令和触发条件。',
  },
  git: {
    en: 'Diff viewers, commit-message helpers, pull-request reviewers, branch dashboards, and repository-aware coding assistants. These plugins normally run git commands in your workspace — review whether any of them push or force-modify branches automatically.',
    zh: 'Diff 对比、提交信息辅助、PR 代码评审、分支面板与仓库级开发助手。这类插件通常会在你的工作区执行 git 命令，使用前确认它是否会自动执行 push 或改写分支历史。',
  },
  notify: {
    en: 'Desktop alerts, sound cues, and external notification bridges (Slack, Discord, Telegram, WeCom, Feishu, DingTalk, email, webhooks) that ping you when a long-running task finishes or needs input.',
    zh: '桌面弹窗提醒、提示音以及外部消息推送桥接（飞书、企业微信、钉钉、Telegram、Slack、Discord、邮件与 Webhook），方便长任务跑完或需要确认时第一时间通知你。',
  },
  dev: {
    en: 'Developer utilities, runtime inspectors, debug consoles, hot-reload helpers, log viewers, and SDK tooling for building or troubleshooting DeepSeek Harness plugins and local services.',
    zh: '面向开发者的运行时检查器、调试面板、热重载辅助、日志查看器与 SDK 工具，适合用来开发或排查 DeepSeek Harness 插件和本地服务。',
  },
  security: {
    en: 'Guardrails, secret scanners, command allowlists, audit loggers, and permission helpers that add extra visibility or confirmation layers around what agents and tools touch on your machine.',
    zh: '安全护栏、密钥泄露扫描、命令白名单、审计日志与权限辅助插件，为智能体和工具在本机的操作增加一层可见性与拦截保护。',
  },
  remote: {
    en: 'Mobile-friendly web clients, remote access tunnels, LAN/Tailscale companions, and cross-device control plugins for using your DeepSeek Harness instance from a phone, tablet, or second laptop. Always check authentication before exposing a local instance beyond localhost.',
    zh: '移动端适配界面、远程访问通道、局域网/Tailscale 伴侣与跨设备控制插件，让你在手机、平板或另一台电脑上使用本地 DeepSeek Harness。暴露到本机以外前务必确认鉴权方式。',
  },
  market: {
    en: 'Plugin storefronts, index managers, update checkers, backup utilities, and profile management tools — including dsh-market itself — that make discovering and maintaining other DSH plugins easier.',
    zh: '插件市场、索引源管理、更新检查、备份恢复与配置管理工具（包括 dsh-market 自身），用于更省心地发现和维护其他 DSH 插件。',
  },
  fun: {
    en: 'Lighthearted companions, mini-games, pets, status widgets, celebrations, and creative experiments built by the DeepSeek Harness community. Great for personalizing your workspace when you want a break from serious tooling.',
    zh: '社区打造的趣味伴侣、小游戏、桌面宠物、彩蛋挂件与创意实验插件。在严肃工具之外，给工作台添一点轻松和个性。',
  },
}

export const CAT_UI = {
  en: {
    title: (c) => `Best ${c} Plugins for DeepSeek Harness (DSH) — Ranked by Installs · dsh-market`,
    desc: (c, n) => `Explore ${n} ${c} plugins for DeepSeek Harness (DSH), ranked by 30-day installs with capability labels and real-host install test results.`,
    h1: (c) => `${c} Plugins for DeepSeek Harness (DSH)`,
    lede: (c, n, date) => `${n} plugins in the "${c}" category, as of ${date}. Ranked by data, not by opinion.`,
    aboutH: 'What belongs in this category',
    statsH: 'This category in numbers',
    stat: {
      share: (k, pctv) => `<b>${k}</b> entries, ${pctv}% of the catalog.`,
      recent: (k) => `<b>${k}</b> were added in the last 30 days.`,
      median: (m, k) => `The median plugin here has <b>${m}</b> downloads over 30 days (${k} publish a count). Counts include automated traffic, so read them as relative size.`,
      none: (k, pctv) => `<b>${k}</b> scanned plugins (${pctv}%) showed no file, network, command or key use in a static scan. Not detected is not the same as safe.`,
      keys: (k, pctv) => `<b>${k}</b> (${pctv}% of scanned) both use the network and read keys, which is normal for anything that calls a model.`,
    },
    topH: 'Most downloaded',
    topP: 'Downloads over the last 30 days (npm + npmmirror). Plugins that are not on npm have no count and are not ranked here.',
    newH: 'Newest in the catalog',
    newP: '"Added" is the day an entry joined the catalog, not the day the plugin was written.',
    cols: { plugin: 'Plugin', dl: 'Downloads', does: 'What the code does', test: 'Install test', added: 'Added' },
    noneScanned: 'not scanned yet',
    noneDetected: 'nothing detected',
    testedNote: (host, date) => `"Install test" is the result of installing the plugin on a clean DSH ${host} on ${date}; a dash means we have not tested it yet. <a href="__TESTED__">How we test</a>.`,
    more: 'Every plugin in this category is in the market itself. Open the market inside DeepSeek Harness to search, compare, and install in one click.',
    guides: 'Related reading',
  },
  zh: {
    title: (c) => `DSH「${c}」类插件排行：下载最多、最新收录与权限实测 — dsh-market`,
    desc: (c, n) => `DeepSeek Harness（DSH）「${c}」分类下的 ${n} 个插件：按近 30 天下载量排序，附静态权限标签与真实宿主安装实测结果。`,
    h1: (c) => `${c}：DeepSeek Harness（DSH）插件`,
    lede: (c, n, date) => `截至 ${date}，「${c}」分类下有 ${n} 个插件。按数据排序，不按个人喜好。`,
    aboutH: '这个分类适合什么场景',
    statsH: '这个分类的数字',
    stat: {
      share: (k, pctv) => `共 <b>${k}</b> 个条目，占目录的 ${pctv}%。`,
      recent: (k) => `近 30 天新增 <b>${k}</b> 个。`,
      median: (m, k) => `这里的中位数插件近 30 天有 <b>${m}</b> 次下载（${k} 个公布了数字）。数字含自动流量，请当作相对大小来看。`,
      none: (k, pctv) => `已扫描的插件里有 <b>${k}</b> 个（${pctv}%）在静态扫描中没发现读写文件、联网、运行命令或用密钥。没发现不等于安全。`,
      keys: (k, pctv) => `<b>${k}</b> 个（占已扫描的 ${pctv}%）既联网又读密钥，调用模型的插件都是这样，属于正常情况。`,
    },
    topH: '下载最多的',
    topP: '数字是近 30 天的下载量（npm 与 npmmirror）。没发布到 npm 的插件没有数字，不在这里排名。',
    newH: '最新收录的',
    newP: '「收录」指条目进入目录的那一天，不是插件写成的那一天。',
    cols: { plugin: '插件', dl: '下载量', does: '代码会做什么', test: '安装实测', added: '收录日期' },
    noneScanned: '还没扫描',
    noneDetected: '没发现',
    testedNote: (host, date) => `「安装实测」是 ${date} 在干净的 DSH ${host} 上安装这个插件的结果；横线表示我们还没测。<a href="__TESTED__">我们怎么测的</a>。`,
    more: '这个分类下的全部插件都在市场里，打开 DeepSeek Harness 里的 dsh-market 就能搜索、对比并一键安装。',
    guides: '相关阅读',
  },
}

export function categoryItemListLd(loc, { id, plugins, catName, pluginPath, url }) {
  const name = catName(id, loc)
  const items = plugins.filter((p) => p.category === id)
  const top = items
    .filter((p) => typeof p.downloads === 'number' && p.downloads > 0)
    .sort((a, b) => b.downloads - a.downloads)
    .slice(0, TOP)
  const list = top.length ? top : [...items].sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1)).slice(0, TOP)
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: loc.code === 'zh' ? `DSH「${name}」类热门插件` : `Top ${name} plugins for DeepSeek Harness (DSH)`,
    url,
    numberOfItems: list.length,
    itemListElement: list.map((p, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: p.displayName,
      url: pluginPath(loc, p.slug),
    })),
  }
}

export function categoryBody(loc, { id, plugins, registry, catName, esc, pluginPath, tested, capNames }) {
  const t = CAT_UI[loc.code]
  const name = catName(id, loc)
  const date = registry.updated ?? ''
  const items = plugins.filter((p) => p.category === id)
  const out = []
  out.push(`<div class="crumb"><a href="__HOME__">${esc(loc.code === 'zh' ? '首页' : 'Home')}</a> / <a href="__REPORT__">${esc(loc.code === 'zh' ? '分类' : 'Categories')}</a></div>`)
  out.push(`<h1>${esc(t.h1(name))}</h1><p class="lede">${esc(t.lede(name, fmt(items.length), date))}</p>`)

  const editorial = CAT_EDITORIAL[id]?.[loc.code]
  if (editorial) {
    out.push(`<h2>${esc(t.aboutH)}</h2><p>${esc(editorial)}</p>`)
  }

  const cutoff = date ? new Date(Date.parse(date) - 30 * 86400000).toISOString().slice(0, 10) : ''
  const recent = cutoff ? items.filter((p) => String(p.added ?? '') >= cutoff).length : 0
  const dls = items.map((p) => p.downloads).filter((d) => typeof d === 'number' && d > 0)
  const scanned = items.filter((p) => Array.isArray(p.capabilities))
  const none = scanned.filter((p) => p.capabilities.length === 0).length
  const keys = scanned.filter((p) => p.capabilities.includes('network') && p.capabilities.includes('credentials')).length
  const lis = [t.stat.share(fmt(items.length), pct(items.length, plugins.length)), t.stat.recent(fmt(recent))]
  if (dls.length) lis.push(t.stat.median(fmt(median(dls)), fmt(dls.length)))
  if (scanned.length) lis.push(t.stat.none(fmt(none), pct(none, scanned.length)), t.stat.keys(fmt(keys), pct(keys, scanned.length)))
  out.push(`<h2>${esc(t.statsH)}</h2><ul>${lis.map((s) => `<li>${s}</li>`).join('')}</ul>`)

  const results = new Map()
  let host = null
  if (tested) {
    host = Object.keys(tested.hosts).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]
    for (const r of tested.hosts[host]) results.set(r.npm, r)
  }
  const tu = TESTED_UI[loc.code]
  const testCell = (p) => {
    const r = p.npm ? results.get(p.npm) : undefined
    if (!r) return '—'
    return esc(typeof tu.kinds[r.kind] === 'function' ? tu.kinds[r.kind](String(r.requires ?? '?').replace(/^[\^>=~\s]+/, '').replace(/\s.*$/, '')) : (tu.kinds[r.kind] ?? tu.kinds.failed))
  }
  const doesCell = (p) => !Array.isArray(p.capabilities) ? esc(t.noneScanned)
    : p.capabilities.length === 0 ? esc(t.noneDetected)
      : p.capabilities.map((k) => esc(capNames[k] ?? k)).join(loc.code === 'zh' ? '、' : ', ')
  const link = (p) => `<a href="${esc(pluginPath(loc, p.slug))}">${esc(p.displayName)}</a>`

  const top = items.filter((p) => typeof p.downloads === 'number' && p.downloads > 0).sort((a, b) => b.downloads - a.downloads).slice(0, TOP)
  if (top.length) {
    out.push(`<h2>${esc(t.topH)}</h2><p>${esc(t.topP)}</p><div class="tablewrap"><table><tr><th>${esc(t.cols.plugin)}</th><th class="n">${esc(t.cols.dl)}</th><th>${esc(t.cols.does)}</th><th>${esc(t.cols.test)}</th></tr>${top.map((p) => `<tr><td>${link(p)}</td><td class="n">${fmt(p.downloads)}</td><td>${doesCell(p)}</td><td>${testCell(p)}</td></tr>`).join('')}</table></div>`)
    if (tested) out.push(`<p><small>${t.testedNote(esc(host), esc(tested.testedAt))}</small></p>`)
  }
  const fresh = [...items].filter((p) => p.added).sort((a, b) => String(b.added).localeCompare(String(a.added)) || a.displayName.localeCompare(b.displayName)).slice(0, RECENT)
  if (fresh.length) {
    out.push(`<h2>${esc(t.newH)}</h2><p>${esc(t.newP)}</p><div class="tablewrap"><table><tr><th>${esc(t.cols.plugin)}</th><th>${esc(t.cols.added)}</th><th>${esc(t.cols.does)}</th></tr>${fresh.map((p) => `<tr><td>${link(p)}</td><td>${esc(String(p.added))}</td><td>${doesCell(p)}</td></tr>`).join('')}</table></div>`)
  }
  out.push(`<p>${esc(t.more)}</p><h2>${esc(t.guides)}</h2><ul><li><a href="__GUIDE_choosing-plugins-by-workflow__">${esc(loc.code === 'zh' ? '按使用场景选 DSH 插件' : 'Choosing DeepSeek Harness plugins by workflow')}</a></li><li><a href="__GUIDE_permission-labels__">${esc(loc.code === 'zh' ? '插件页上的权限标签是什么意思' : 'What the permission labels mean')}</a></li><li><a href="__GUIDE_plugin-security-audit__">${esc(loc.code === 'zh' ? '安装前怎么快速检查一个 DSH 插件是否可靠' : 'How to review a DSH plugin before installing it')}</a></li><li><a href="__REPORT__">${esc(loc.code === 'zh' ? 'DSH 插件生态数据报告' : 'The DSH plugin ecosystem in numbers')}</a></li></ul>`)
  return out.join('\n')
}
