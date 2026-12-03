# Development, Custom Hosts & Private Deployments

[中文](DEVELOPMENT.zh.md)

This guide is for developers embedding `dsh-market` into a custom or forked DeepSeek Harness (DSH) app, running a private enterprise plugin market, or developing on this repository directly.

**Most enterprise and custom-app requirements need zero fork.** Install the standard `dshmarket` package and ship one `policy.json` file. For ordinary users with no policy file, nothing changes.

- [1. Zero-fork customization recipes (`policy.json`)](#1-zero-fork-customization-recipes-policyjson)
  - [Recipe A: Use the public Awesome catalog, hide unsuitable plugins & sponsors](#recipe-a-use-the-public-awesome-catalog-hide-unsuitable-plugins--sponsors)
  - [Recipe B: Public Awesome catalog + internal enterprise catalog side by side](#recipe-b-public-awesome-catalog--internal-enterprise-catalog-side-by-side)
  - [Recipe C: Replace the public catalog completely (intranet / air-gapped)](#recipe-c-replace-the-public-catalog-completely-intranet--air-gapped)
- [2. Policy loading precedence & `cordis.yml` options](#2-policy-loading-precedence--cordisyml-options)
- [3. Integrating into a custom DSH host / Desktop app](#3-integrating-into-a-custom-dsh-host--desktop-app)
- [4. Environment variables reference](#4-environment-variables-reference)
- [5. Building your own catalog (`plugins.json`) & offline bundles](#5-building-your-own-catalog-pluginsjson--offline-bundles)
- [6. Local development, testing & when you do need to fork](#6-local-development-testing--when-you-do-need-to-fork)

---

## 1. Zero-fork customization recipes (`policy.json`)

Every field in `policy.json` is optional. See [ENTERPRISE.md](ENTERPRISE.md) for the complete field reference, private `.npmrc` setup, internal Git, and offline bundle details.

### Recipe A: Use the public Awesome catalog, hide unsuitable plugins & sponsors

Keep the 14,000+ community plugins from `awesome-dsh-plugin.com`, hide specific plugins/scopes/authors, turn off the sponsor bar and sponsor pinned plugins, and disable anonymous telemetry:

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

- `deny` supports `*` globs against entry `name`, `npm` package name (e.g. `@scope/*`), or GitHub `owner/repo` (any pattern containing `/` that does not start with `@`).
- `deny` always wins over `allow`, hides matching entries from Discover/search/AI recommendations, and blocks `/install`, `/update`, `/migrate-source`, and `/find-compatible` with `403`.
- `sponsors: false` hides both the top-right sponsor bar/popover and sponsor-pinned cards in **Recently added** (ordinary users keep defaults unchanged).

### Recipe B: Public Awesome catalog + internal enterprise catalog side by side

Overlay your company's internal plugin catalog on top of the public Awesome catalog. When users open the market, internal plugins appear first with a source tag, override public entries with the same npm name or repo URL, and participate in AI search and `/find-plugin`:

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

- `headers` values expand `${ENV}` at request time on the server only; tokens never enter logs, diagnostics, or the browser, and custom headers are stripped on cross-origin redirects.
- `selfUpdate: false` hides the market's own update banner/button and blocks self-update requests with `403`, so employees cannot overwrite a vetted or bundled `dshmarket` build.
- `submitUrl` points the header's **Submit a plugin** button at your internal submission page (or set `"submitUrl": false` to hide it).

### Recipe C: Replace the public catalog completely (intranet / air-gapped)

For environments that must not contact external public catalogs, GitHub, or giscus:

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

- When `publicCatalog` is `false`, the public Awesome catalog and its npm fallback package (`dsh-plugin-catalog`) are never requested, and the default GitHub **Submit a plugin** link is automatically hidden unless you explicitly set `submitUrl`.
- `catalogs[].file` can point either to a standalone `plugins.json` file or to an unpacked offline bundle directory (`plugins.json` + `tarballs/*.tgz`).
- **Fail-closed safety**: if `policy.json` is invalid JSON, or if `allow` / `deny` is not a string array, the market keeps browsing working but refuses every install, update, migration, and compatibility lookup until the file is fixed.

---

## 2. Policy loading precedence & `cordis.yml` options

The market looks for `policy.json` in this order (first existing file wins, re-checked when file mtime/size changes):

1. Environment variable `DSH_MARKET_POLICY` (absolute path)
2. System admin location: `/etc/dsh-market/policy.json` (macOS/Linux) or `%ProgramData%\dsh-market\policy.json` (Windows)
3. Plugin config `policy` in `cordis.yml` (absolute path — ideal for custom DSH Desktop apps shipping a bundled default policy while still letting IT admins override via #1 or #2)
4. `<DSH_HOME>/dsh-market/policy.json`

### `cordis.yml` plugin configuration (`Config`)

Defined in [src/index.ts](src/index.ts):

```yaml
plugins:
  dshmarket:
    profile: web                     # Override target profile name (auto-detected by default)
    policy: /opt/my-dsh/policy.json  # Absolute path to a bundled policy.json (optional)
    findPluginCommand: true          # Set false to omit /find-plugin from the slash menu
    allowRestart: true               # Allow the Restart button in dsh web
    maxSnapshots: 10                 # Profile snapshot retention count
    region: china                    # Optional initial region: global | china
    channel: stable                  # Optional market update channel: stable | beta | dev
    buildEnv:                        # Optional env vars passed to plugin build scripts
      NODE_OPTIONS: "--max-old-space-size=4096"
```

---

## 3. Integrating into a custom DSH host / Desktop app

If you are building a custom DSH wrapper, Electron/Tauri Desktop client, or enterprise platform, `dsh-market` already exposes clean host contracts:

| Integration area | Contract & source |
|---|---|
| **Profile & runtime detection** | Provide `profileContext` (`{ name, dir, installAnchor?, packageManager? }`) on the Cordis host context so `dsh-market` targets the launched profile and locates the bundled runtime automatically ([src/index.ts](src/index.ts)). |
| **Custom Desktop shell** | Provide `desktopProfiles` (`{ current: { name, dir }, pluginActivation? }`) + `desktopPnpm` to route package operations through your shell's own pnpm runtime and activation replay ([src/index.ts](src/index.ts)). |
| **Official Desktop manager** | Profiles named `desktop` automatically route installs, updates, and rollbacks through the host's `pluginManager` service (`installBundle` / `updateBundle` / `listBundles`) ([src/official-desktop.ts](src/official-desktop.ts)). |
| **Host HTTP request gate** | On `dsh web`, every `/dsh-market/*` route respects `connection.admit` / `trustedHosts` from the host ([src/http.ts](src/http.ts)). |
| **Programmatic update API** | Plugin-owned settings pages or host UIs can call the versioned, capability-gated Update API v1 instead of scraping internal routes. See [UPDATE-API-V1.md](UPDATE-API-V1.md). |
| **Theme & visual integration** | The panel consumes host `--dsw-alias-*` design tokens and exposes stable `data-dsh-market-root` / `[data-dshm-stuck]` hooks. See [THEMING.md](THEMING.md). |
| **Security & privacy boundary** | Only entries from loaded catalogs can be installed; credentials never leave the server; telemetry is an optional anonymous daily ping. See [SECURITY.md](SECURITY.md). |

---

## 4. Environment variables reference

Policy `mirrors` and `policy.json` fields always outrank environment variables where both exist.

| Variable | Effect |
|---|---|
| `DSH_MARKET_POLICY` | Absolute path to `policy.json` (highest precedence) |
| `DSHM_REGISTRY_URL` | Replace the public catalog URL (e.g. an internal mirror of `awesome-dsh-plugin.com/plugins.json`) |
| `DSHM_NPM_MIRROR` | Override the npm registry used by the market and pnpm |
| `DSHM_GITHUB_PROXY` | Override the HTTPS prefix proxy for unauthenticated GitHub reads |
| `DSHM_UPDATES_ORIGIN` | Override the `updates.json` origin used for release notes |
| `DSH_MARKET_TELEMETRY` | Set to `0` to disable anonymous daily usage counting |
| `DSH_MARKET_TELEMETRY_URL` | Point anonymous usage pings at your own collector endpoint |
| `DSH_MARKET_INSTALL_TIMEOUT_MS` | Override install/update command timeout in ms (default `900000` / 15 min) |
| `DSH_MARKET_HOT_MOUNT_TIMEOUT_MS` | Override live hot-mount wait timeout in ms (default `10000`) |

---

## 5. Building your own catalog (`plugins.json`) & offline bundles

You can generate a compliant `plugins.json` from a minimal list of internal npm packages or Git repos:

```sh
git clone https://github.com/dsh-market/dsh-market && cd dsh-market
npm ci
node scripts/make-catalog.mjs entries.json -o plugins.json --label "Acme Internal"
```

Minimal `plugins.json` shape (identical to `awesome-dsh-plugin.com/plugins.json`):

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

For air-gapped machines without npm access, pack the catalog and its tarballs into one `.tgz` archive:

```sh
node scripts/offline-pack.mjs --catalog plugins.json --out acme-offline.tgz
```

Either import `acme-offline.tgz` in **Market Settings → Advanced → Plugin catalogs**, or unpack it to a fixed directory and point `policy.json`'s `catalogs[].file` at it.

---

## 6. Local development, testing & when you do need to fork

### Repository layout

- `src/` — Node.js / Cordis server plugin: HTTP routes (`routes.ts`), policy (`policy.ts`), catalogs (`catalogs.ts`, `registry.ts`, `catalog-npm.ts`), installs/updates/hot-mount (`install.ts`, `updates.ts`, `hot.ts`, `official-desktop.ts`), security & redaction (`http.ts`, `log-redaction.ts`).
- `src/client/` — React frontend panel bundled into `client/client.js`.
- `scripts/` — Build, catalog generator (`make-catalog.mjs`), offline packer (`offline-pack.mjs`), sponsor sync (`sponsors.mjs`), preflight checks (`preflight.mjs`).
- `tests/` — Unit, flow, client jsdom, and real-host E2E tests (see [TESTING.md](TESTING.md) and [AGENTS.md](AGENTS.md)).

### Common commands

```sh
npm ci                                            # Install lockfile-exact dependencies
npm run typecheck                                 # Typecheck server, client, and tests
npm run build                                     # Build client bundle + server artifacts
NODE_OPTIONS=--no-experimental-webstorage npm test # Run full unit + client test suite
node scripts/preflight.mjs                        # Verify package publish invariants
```

Real-host E2E tests against a local DSH CLI binary:

```sh
DSHM_E2E_DSH=/path/to/dsh npm run test:e2e
```

### If you maintain a fork

Before forking, check if `policy.json` + `THEMING.md` already covers everything you need — staying on upstream `dshmarket` keeps you compatible with new DSH host releases automatically. If you do fork for deep branding or custom UI changes, the main touchpoints are:

- `sponsors.json` + `node scripts/sponsors.mjs` — replaces or clears compiled sponsor metadata (`src/client/sponsors.generated.ts`) and README sponsor tables.
- `src/regions.ts` — default public catalog URL (`CATALOG_OFFICIAL`), catalog npm package (`CATALOG_PACKAGE`), and regional mirrors.
- `src/client/locales.ts` & `src/client/MarketLogo.tsx` — UI copy and market logo.
- `src/telemetry.ts` — default telemetry endpoint (can also be overridden or disabled without forking via `policy.json` or `DSH_MARKET_TELEMETRY=0`).
