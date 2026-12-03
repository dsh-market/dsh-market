# 开发者接入与企业私有化部署指南

[English](DEVELOPMENT.md)

本文档面向希望把 `dsh-market` 接入自家应用或魔改版 DeepSeek Harness（DSH）、在企业内部搭建私有插件市场，或参与本仓库二次开发的开发者。

**绝大多数企业私有化和魔改宿主需求都无需 Fork 代码。** 直接安装标准 `dshmarket` 包，再配一份 `policy.json` 即可生效；对于什么都不配置的普通用户，所有行为保持完全不变。

- [1. 零 Fork 私有化配置模板（`policy.json`）](#1-零-fork-私有化配置模板policyjson)
  - [场景 A：接入 Awesome 公开源，但隐藏不合适插件与赞助模块](#场景-a接入-awesome-公开源但隐藏不合适插件与赞助模块)
  - [场景 B：Awesome 公开源 + 叠加企业内部插件源](#场景-bawesome-公开源--叠加企业内部插件源)
  - [场景 C：完全替换公开源（纯内网 / 离线环境）](#场景-c完全替换公开源纯内网--离线环境)
- [2. 策略加载优先级与 `cordis.yml` 配置](#2-策略加载优先级与-cordisyml-配置)
- [3. 接入自定义 DSH 宿主 / 第三方桌面端](#3-接入自定义-dsh-宿主--第三方桌面端)
- [4. 环境变量速查表](#4-环境变量速查表)
- [5. 制作企业插件目录（`plugins.json`）与离线包](#5-制作企业插件目录pluginsjson与离线包)
- [6. 本地开发、测试与 Fork 定制清单](#6-本地开发测试与-fork-定制清单)

---

## 1. 零 Fork 私有化配置模板（`policy.json`）

`policy.json` 中每个字段都是可选的。私有 `.npmrc`、内网 Git、离线包及完整策略说明另见 [ENTERPRISE.zh.md](ENTERPRISE.zh.md)。

### 场景 A：接入 Awesome 公开源，但隐藏不合适插件与赞助模块

继续使用 `awesome-dsh-plugin.com` 的 14,000+ 社区插件，仅屏蔽不适合企业场景的个别插件/组织，并关闭顶部赞助栏、赞助置顶插件与匿名统计：

```json
{
  "publicCatalog": true,
  "deny": [
    "some-unwanted-plugin",
    "@blocked-scope/*",
    "untrusted-github-org/*"
  ],
  "sponsors": false,
  "telemetry": false
}
```

- `deny` 支持 `*` 通配符，可匹配插件条目 `name`、npm 包名（如 `@scope/*`）或 GitHub `owner/repo`（含 `/` 且不以 `@` 开头）。
- `deny` 优先级始终高于 `allow`：命中的插件会在发现页、搜索、AI 推荐中彻底隐藏，同时安装、更新、来源迁移和兼容性搜索接口一律返回 `403`。
- `sponsors: false` 会同时隐藏右上角赞助商条/悬停卡片，以及「最新上架」里的赞助置顶插件和赞助标记；普通用户默认保持原样，完全无感。

### 场景 B：Awesome 公开源 + 叠加企业内部插件源

在保留 Awesome 公开目录的基础上叠加企业内部目录。打开市场后，内部插件会自动排在最前并带来源标签，同名/同仓库插件由私有源覆盖公开源，且 AI 搜索和 `/find-plugin` 也会一并检索内部插件：

```json
{
  "publicCatalog": true,
  "userCatalogs": false,
  "catalogs": [
    {
      "id": "acme-internal",
      "label": { "zh": "Acme 内部插件", "en": "Acme Internal" },
      "url": "https://plugins.acme.internal/plugins.json",
      "headers": {
        "Authorization": "Bearer ${ACME_CATALOG_TOKEN}"
      }
    }
  ],
  "deny": ["@competitor/*"],
  "pins": {
    "dsh-notify-me": "1.21.6"
  },
  "sponsors": false,
  "selfUpdate": false,
  "submitUrl": "https://wiki.acme.internal/dsh-plugins/submit",
  "telemetry": false
}
```

- `headers` 中的 `${ENV}` 仅在服务端发请求时从环境变量展开，不会写入日志、诊断导出或传给浏览器；遇到跨源重定向时会自动剥离自定义请求头。
- `selfUpdate: false` 会关闭插件市场自身的更新提示与按钮，并在服务端拒绝自更新（返回 `403`），避免员工把企业锁定或随包内置的版本覆盖成上游 npm 版。
- `submitUrl` 可把顶部「提交插件」按钮改指企业内部提单/文档地址；设为 `false` 则直接隐藏该按钮。

### 场景 C：完全替换公开源（纯内网 / 离线环境）

适用于不允许访问外部公开目录、GitHub 或 giscus 的隔离网络：

```json
{
  "publicCatalog": false,
  "userCatalogs": false,
  "catalogs": [
    {
      "id": "acme-only",
      "label": { "zh": "企业插件库", "en": "Enterprise Plugins" },
      "file": "/opt/acme/dsh-offline"
    }
  ],
  "allow": ["@acme/*"],
  "sponsors": false,
  "selfUpdate": false,
  "telemetry": false,
  "comments": false,
  "externalImages": false,
  "mirrors": {
    "npm": "https://npm.acme.internal",
    "githubProxy": "https://gh-proxy.acme.internal"
  }
}
```

- 当 `publicCatalog` 为 `false` 时，不会请求 Awesome 公开目录及其 npm 兜底包（`dsh-plugin-catalog`）；未显式配置 `submitUrl` 时，指向外部 GitHub 的「提交插件」链接也会自动隐藏。
- `catalogs[].file` 既可指向单个 `plugins.json` 文件，也可指向解压后的离线包目录（包含 `plugins.json` 与 `tarballs/*.tgz`）。
- **故障安全（Fail-closed）**：如果 `policy.json` 不是合法 JSON，或 `allow` / `deny` 不是字符串数组，市场会保持浏览可用，但暂停所有安装、更新、迁移和兼容性查询，直到管理员修好文件。

---

## 2. 策略加载优先级与 `cordis.yml` 配置

市场按以下顺序查找 `policy.json`，找到第一个即生效（文件修改时间或大小变化时自动热重读）：

1. 环境变量 `DSH_MARKET_POLICY`（绝对路径）
2. 系统管理员目录：macOS / Linux 为 `/etc/dsh-market/policy.json`；Windows 为 `%ProgramData%\dsh-market\policy.json`
3. `cordis.yml` 中的插件配置项 `policy`（绝对路径——方便魔改 DSH 或桌面客户端随包附带默认策略，同时仍允许企业 IT 用第 1、2 级覆盖）
4. `<DSH_HOME>/dsh-market/policy.json`

### `cordis.yml` 插件配置项（`Config`）

定义见 [src/index.ts](src/index.ts)：

```yaml
plugins:
  dshmarket:
    profile: web                     # 指定目标 profile（默认自动识别）
    policy: /opt/my-dsh/policy.json  # 随应用附带的 policy.json 绝对路径（可选）
    findPluginCommand: true          # 设为 false 可从斜杠菜单隐藏 /find-plugin
    allowRestart: true               # 允许在 dsh web 里显示重启按钮
    maxSnapshots: 10                 # profile 快照保留份数
    region: china                    # 可选初始下载区域：global | china
    channel: stable                  # 可选市场更新通道：stable | beta | dev
    buildEnv:                        # 可选：传给插件构建脚本的环境变量
      NODE_OPTIONS: "--max-old-space-size=4096"
```

---

## 3. 接入自定义 DSH 宿主 / 第三方桌面端

如果你在构建自研桌面客户端（Electron / Tauri）或企业内嵌版 DSH，`dsh-market` 已提供以下稳定接入契约：

| 接入点 | 契约与源码位置 |
|---|---|
| **Profile 与运行时识别** | 在 Cordis 宿主上下文提供 `profileContext`（`{ name, dir, installAnchor?, packageManager? }`），市场会自动对齐当前启动的 profile 并识别内置运行时（[src/index.ts](src/index.ts)）。 |
| **第三方桌面壳集成** | 提供 `desktopProfiles`（`{ current: { name, dir }, pluginActivation? }`）与 `desktopPnpm`，包管理操作和激活重放会直接走桌面壳自身运行时（[src/index.ts](src/index.ts)）。 |
| **官方桌面端管理器** | 名为 `desktop` 的 profile 会自动走宿主 `pluginManager` 服务（`installBundle` / `updateBundle` / `listBundles`）（[src/official-desktop.ts](src/official-desktop.ts)）。 |
| **宿主 HTTP 准入门控** | 在 `dsh web` 下，所有 `/dsh-market/*` 路由都会先经过宿主的 `connection.admit` 与 `trustedHosts` 校验（[src/http.ts](src/http.ts)）。 |
| **对外更新接口** | 其他插件或宿主设置页可直接调用带版本号和能力探测的 Update API v1，无需依赖市场内部私有接口，详见 [UPDATE-API-V1.md](UPDATE-API-V1.md)。 |
| **主题与换肤集成** | 市场面板消费宿主的 `--dsw-alias-*` 设计令牌，并提供稳定的 `data-dsh-market-root` / `[data-dshm-stuck]` 挂点，详见 [THEMING.md](THEMING.md)。 |
| **安全与隐私边界** | 仅允许安装已加载目录中的条目，凭据绝不离开服务端，匿名统计可完全关闭，详见 [SECURITY.md](SECURITY.md)。 |

---

## 4. 环境变量速查表

当 `policy.json`（如 `mirrors`）与环境变量同时配置时，策略文件优先级更高。

| 环境变量 | 作用 |
|---|---|
| `DSH_MARKET_POLICY` | 指定 `policy.json` 绝对路径（最高优先级） |
| `DSHM_REGISTRY_URL` | 替换公共目录地址（例如指向内部同步的 `awesome-dsh-plugin.com/plugins.json` 镜像） |
| `DSHM_NPM_MIRROR` | 覆盖市场与 pnpm 使用的 npm 源地址 |
| `DSHM_GITHUB_PROXY` | 覆盖非鉴权 GitHub 读取使用的 HTTPS 前缀代理 |
| `DSHM_UPDATES_ORIGIN` | 覆盖更新日志数据源 `updates.json` 的地址 |
| `DSH_MARKET_TELEMETRY` | 设为 `0` 关闭匿名每日使用计数 |
| `DSH_MARKET_TELEMETRY_URL` | 将匿名计数上报改指你自己的统计服务地址 |
| `DSH_MARKET_INSTALL_TIMEOUT_MS` | 覆盖安装/更新命令超时时间（毫秒，默认 `900000` 即 15 分钟） |
| `DSH_MARKET_HOT_MOUNT_TIMEOUT_MS` | 覆盖热挂载等待超时时间（毫秒，默认 `10000`） |

---

## 5. 制作企业插件目录（`plugins.json`）与离线包

可以用仓库自带脚本把一份简短的内部包清单转成标准 `plugins.json`：

```sh
git clone https://github.com/dsh-market/dsh-market && cd dsh-market
npm ci
node scripts/make-catalog.mjs entries.json -o plugins.json --label "Acme 内部插件"
```

最小可用 `plugins.json` 结构（与 `awesome-dsh-plugin.com/plugins.json` 完全一致）：

```json
{
  "updated": "2026-12-03",
  "label": { "zh": "Acme 内部插件", "en": "Acme Internal" },
  "categories": {
    "internal": { "zh": "企业工具", "en": "Internal Tools" }
  },
  "plugins": [
    {
      "name": "acme-notify",
      "owner": "acme",
      "url": "https://gitlab.acme.internal/dsh/acme-notify",
      "npm": "@acme/dsh-notify",
      "category": "internal",
      "description": { "zh": "企业内部通知", "en": "Internal notifications" },
      "install": "@acme/dsh-notify",
      "added": "2026-12-03"
    }
  ]
}
```

对于完全无法访问 npm 的离线机器，可以把目录和插件包打成一个 `.tgz` 离线包：

```sh
node scripts/offline-pack.mjs --catalog plugins.json --out acme-offline.tgz
```

既可以在「市场设置 → 高级 → 插件目录」里直接导入 `acme-offline.tgz`，也可以由管理员解压到固定目录后用 `policy.json` 的 `catalogs[].file` 指向该目录。

---

## 6. 本地开发、测试与 Fork 定制清单

### 目录结构

- `src/` — Node.js / Cordis 服务端：HTTP 路由（`routes.ts`）、策略（`policy.ts`）、目录与合并（`catalogs.ts`、`registry.ts`、`catalog-npm.ts`）、安装/更新/热挂载（`install.ts`、`updates.ts`、`hot.ts`、`official-desktop.ts`）、准入与脱敏（`http.ts`、`log-redaction.ts`）。
- `src/client/` — React 前端面板，构建产物输出至 `client/client.js`。
- `scripts/` — 构建脚本、目录生成（`make-catalog.mjs`）、离线打包（`offline-pack.mjs`）、赞助配置同步（`sponsors.mjs`）、发版预检（`preflight.mjs`）。
- `tests/` — 单元测试、路由流程测试、前端 jsdom 测试与真机宿主 E2E 测试（规范见 [TESTING.md](TESTING.md)，产品设计约束见 [AGENTS.md](AGENTS.md)）。

### 常用命令

```sh
npm ci                                            # 按 lockfile 安装依赖
npm run typecheck                                 # 服务端、前端与测试全量类型检查
npm run build                                     # 构建前端 bundle 与产物
NODE_OPTIONS=--no-experimental-webstorage npm test # 运行全量单元与前端测试
node scripts/preflight.mjs                        # 发布前打包完整性预检
```

对着本机真实 DSH 宿主跑 E2E 测试：

```sh
DSHM_E2E_DSH=/path/to/dsh npm run test:e2e
```

### 如果确实需要 Fork 维护自研版本

决定 Fork 前建议先确认 `policy.json` + [THEMING.md](THEMING.md) 是否已满足需求——直接跟随上游 `dshmarket` 可以零成本兼容新版 DSH 宿主。如果因深度品牌定制确需 Fork，核心改动点集中在：

- `sponsors.json` + `node scripts/sponsors.mjs` — 替换或清空编译进前端的赞助数据（`src/client/sponsors.generated.ts`）与 README 赞助区。
- `src/regions.ts` — 默认公共目录地址（`CATALOG_OFFICIAL`）、目录 npm 包名（`CATALOG_PACKAGE`）及默认区域镜像。
- `src/client/locales.ts` 与 `src/client/MarketLogo.tsx` — 界面文案与市场 Logo。
- `src/telemetry.ts` — 默认上报地址（不 Fork 也可通过 `policy.json` 或 `DSH_MARKET_TELEMETRY=0` 关闭/改指）。
