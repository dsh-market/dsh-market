<p align="center">
  <img src="assets/logo.svg" width="96" alt="dsh-market logo">
</p>

# dsh-market

English | [中文](README.zh.md)

[![npm](https://img.shields.io/npm/v/dshmarket)](https://www.npmjs.com/package/dshmarket)
[![downloads](https://img.shields.io/npm/dm/dshmarket)](https://www.npmjs.com/package/dshmarket)
[![stars](https://img.shields.io/github/stars/dsh-market/dsh-market?style=flat)](https://github.com/dsh-market/dsh-market)
[![license](https://img.shields.io/github/license/dsh-market/dsh-market)](LICENSE)

The plugin market inside DeepSeek Harness: browse 12,000+ community plugins, install with one click, keep them updated.

![dsh-market](assets/demo-en.png)

One-click themes: install, switch live, no restart.

<!-- sponsors:start -->
## Sponsors

> [Want to appear here?](mailto:sponsor@dshmarket.com?subject=dsh-market%20Sponsorship)

<details open>
<summary>Click to collapse</summary>

<table>
<tr>
<td width="180" align="center"><a href="https://modelgo.ai/?utm_source=dsh-market&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-market&ad_group_id=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/partners/modelgo-dark.svg"><img src="assets/partners/modelgo.svg" alt="ModelGo" width="150" height="150"></picture></a></td>
<td>Thanks to <strong>ModelGo</strong> for sponsoring this project!<br>ModelGo provides an enterprise-grade AI model API: one API key reaches the latest mainstream models, including Claude, GPT, Gemini and DeepSeek. <strong>Sign up now for 40% off DeepSeek V4.1 Flash, and get up to $25 extra on your first top-up!</strong> Try it: <a href="https://modelgo.ai/?utm_source=dsh-market&utm_medium=sponsorship&utm_content=readme&campaign_id=dsh-market&ad_group_id=readme">ModelGo website</a></td>
</tr>
<tr>
<td width="180" align="center"><a href="https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=dsh-market&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme"><img src="assets/partners/qiniu.png" alt="Qiniu Cloud" width="150"></a></td>
<td>Thanks to <strong>Qiniu Cloud</strong> for sponsoring this project!<br>Qiniu Cloud (02567.HK) runs an enterprise MaaS platform: one place to call 150+ leading models from around the world, compatible with the major model vendors' protocols, covering text, image, audio, video and file processing. It serves more than 1.8 million enterprise developers. <strong>New enterprise users get 20 million tokens free. Year-end offer: new users can <a href="https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=dsh-market&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme">get up to 1 billion free tokens a day</a>.</strong></td>
</tr>
<tr>
<td width="180" align="center"><a href="https://api.fenno.ai/?utm_source=dsh-market&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme"><img src="assets/partners/fenno.png" alt="Fenno.ai" width="150"></a></td>
<td>Thanks to <strong>Fenno.ai</strong> for sponsoring this project!<br>Fenno.ai is an API relay service built for coding, best known for its Codex relay. It puts GPT, Claude, Grok and other coding models behind one API key, speaks both the OpenAI and Anthropic protocols, and plugs straight into Codex, Claude Code, Cline, OpenCode and other popular coding tools. Company-to-company billing and invoicing are available for both mainland China and overseas entities. <strong>New users <a href="https://api.fenno.ai/?utm_source=dsh-market&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme">get $50 of credit for $1.99</a>; invite friends and earn up to 20% back.</strong></td>
</tr>
<tr>
<td width="180" align="center"><a href="https://cheso.ai/agent?channel=dsh-market&source=github-readme"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/partners/cheso-dark.png"><img src="assets/partners/cheso.png" alt="Cheso" width="150"></picture></a></td>
<td>Thanks to <a href="https://cheso.ai/agent?channel=dsh-market&source=github-readme"><strong>Cheso, an AI creative product by Tencent</strong></a>, for sponsoring this project!<br><strong>Cheso</strong> is your AI creative companion, helping you turn ideas, files, and research into stunning presentations, posters, videos, and more. With powerful AI creation and editing capabilities, Cheso makes content creation easier and more efficient, taking you from initial ideas to polished results. Whether you're working on presentations, visual designs, or videos, Cheso empowers you to go beyond the ordinary and create content that stands out.<br><strong><a href="https://cheso.ai/agent?channel=dsh-market&source=github-readme">New users get 2,000 free AI credits and 90% OFF their first month!</a></strong></td>
</tr>
<tr>
<td width="180" align="center"><a href="https://dsh-market.hualong-ai.com/"><img src="assets/partners/hualong.png" alt="HuaLongAI" width="150"></a></td>
<td>Thanks to <strong>HuaLongAI</strong> for sponsoring this project!<br>HuaLongAI is a stable, efficient API relay service focused on Codex, DeepSeek and Claude models: 100% direct from official sources, never diluted, highly available, with average SLA above 99.2%. Billing is transparent, with token-level bills you can verify line by line, and enterprise contracts and invoices are supported. <a href="https://dsh-market.hualong-ai.com/">Sign up here for $2 of free credit</a></td>
</tr>
<tr>
<td width="180" align="center"><a href="https://subrouter.ai/register?aff=DXAy&lang=zh"><img src="assets/partners/subrouter.png" alt="SubRouter" width="150"></a></td>
<td>Special thanks to SubRouter: new users receive one million tokens for signing up. With a single API key, you can call hundreds of models—including Claude, GPT-6.3 Astra, Gemini, DeepSeek, and Grok—at great prices, with no expiration on your balance. Tools such as Claude Code, Cursor, and DeepSeek Harness can be integrated with one click, freeing up more time for creation.<br><a href="https://subrouter.ai/register?aff=DXAy&lang=zh">https://subrouter.ai/register?aff=DXAy&lang=zh</a></td>
</tr>
</table>

</details>
<!-- sponsors:end -->

## Install

- **In the app, no command line (works on DSH Desktop and plain `dsh web`):**
  open the **Plugins** page, click **Add plugin**, type `dshmarket`, click
  **Install**, then **Enable now**. A fresh DSH has this button from the start.
  The package name is `dshmarket`, one word, no hyphen.
- **Command line (`dsh web`):** Run this command, then restart `dsh web`:

  ```sh
  dsh plugin --profile web add dshmarket
  ```

- **Custom profile:** Replace `web` in that command with your host's actual
  profile name: `dsh plugin --profile <profile> add dshmarket`. Follow your
  host's restart instructions.

- **From the GitHub source (no build):** `add github:dsh-market/dsh-market`
  makes pnpm ask before running the package's build scripts. The prebuilt
  tarball attached to the same release installs without that step:

  ```sh
  dsh plugin --profile <profile> add https://github.com/dsh-market/dsh-market/releases/download/v<version>/dshmarket-<version>.tgz
  ```

On a machine with DSH Desktop, running `dsh plugin --profile web add dshmarket`
may report success but installs the market into `profiles/web`, **not** the
profile used by the Desktop app. It will not appear in Desktop. Install through
the app's **Plugins → Add plugin** instead; Desktop's profile is managed by the app.

Once installed, open **Plugins → Plugin Market** (dsh 0.2.1+). On dsh 0.2.0 and earlier it is under **Settings → Plugin Market**.

<details>
<summary>Other entries, older hosts and plugin pages</summary>

Once it is installed, open the **Plugins** page and pick the **Plugin Market**
tab next to **Installed** (dsh 0.2.1 and newer — plain `dsh web` included, no
desktop app needed). The market is also still a section of **Settings → Plugin
Market**, but that entry will be phased out: it is only needed on dsh 0.2.0 and
older, where it is the only way in. If you would rather reach it in one
click from anywhere, the market can also put its own **Plugin Market** row in
the sidebar; turn it on from the market's card under **Plugins**. All three
entries can be switched individually under **Advanced** in that card, and the
market refuses to close the last one. Going the
other way, an installed plugin's **···** menu offers **View in Plugins** on
dsh 0.2.1+: it opens the host's own page for that plugin, which is the only
place its individual rows can be switched one by one.

**Requires dsh web 0.1.0-rc.6 or newer.** On an older host the market
disables itself and says so in the browser console rather than rendering
against primitives that are not there — if the Plugin Market entry never
appears, that is usually why. Worth checking when a desktop build bundles
its own dsh: it may be older than the one `npm` would give you (#139).

</details>

## Guides & Data

Plain-language guides, troubleshooting handbooks, and real-host data at [dshmarket.com](https://dshmarket.com/guides/):

- [All DSH Plugin Guides](https://dshmarket.com/guides/) — install, update, rollback, backup, security, and publishing
- [Real-Host Install Tests](https://dshmarket.com/tested/) — observed install results for top plugins on a clean DSH host
- [DSH Plugin Ecosystem Report](https://dshmarket.com/report/) — catalog growth, categories, download concentration, and capability stats
- [Troubleshooting Install & Startup Errors](https://dshmarket.com/guides/fix-dsh-plugin-errors/) · ["Installed, Not in Effect"](https://dshmarket.com/guides/plugin-states/) · [Why an Update Says "Waiting"](https://dshmarket.com/guides/release-age-wait/) · [Permission Labels](https://dshmarket.com/guides/permission-labels/) · [Desktop App vs `dsh web`](https://dshmarket.com/guides/desktop-vs-web/)

## Features

<table>
<tr>
<td width="50%" valign="top"><b>AI search</b><br>Describe the plugin you want in a sentence; the model you configured in DSH picks from the catalog, and the results are ordinary plugin cards. Off by default; it uses your tokens only when you switch it on and press Enter.<br><br><img src="assets/features/ai-search-en.png" alt="AI search results"></td>
<td width="50%" valign="top"><b>Let AI guess what you'd like</b><br>One click, and your model looks at the plugins you installed and favorited and picks others you may want. The two lists are read, and your tokens spent, only when you click.<br><br><img src="assets/features/recommend-en.png" alt="AI recommendations"></td>
</tr>
<tr>
<td width="50%" valign="top"><b>/find-plugin in the chat</b><br>Say what you need mid-conversation; the model picks a few plugins from the market and says why. Each card offers install in the market, install here, or copy the command.<br><br><img src="assets/features/find-plugin-en.png" alt="/find-plugin result cards"></td>
<td width="50%" valign="top"><b>See what it does before installing</b><br>Every plugin is statically scanned: file access, network, running commands, at a glance. Build scripts do not run by default.<br><br><img src="assets/features/install-en.png" alt="Install confirmation dialog"></td>
</tr>
<tr>
<td width="50%" valign="top"><b>Themes in one click</b><br>Install and it applies; themes are mutually exclusive and your choice survives restarts.<br><br><img src="assets/themes-en.png" alt="Themes tab"></td>
<td width="50%" valign="top"><b>Updates</b><br>Update one plugin or all of them, each with its "What changed"; the market updates itself the same way.<br><br><img src="assets/features/updates-en.png" alt="Update offer on Installed"></td>
</tr>
<tr>
<td width="50%" valign="top"><b>Backup & restore</b><br>Export to a file, WebDAV or a private Gist; restores are validated first and roll back on failure.<br><br><img src="assets/features/backup-en.png" alt="Backup & restore page"></td>
<td width="50%" valign="top"><b>Favorites</b><br>Save plugins to install later; the Favorites tab searches, sorts and installs them, and AI recommendations take them into account.<br><br><img src="assets/features/favorites-en.png" alt="Favorites tab"></td>
</tr>
</table>

## What you get

- **AI search, `/find-plugin` and AI recommendations**: find plugins by describing what you want, or let AI guess from what you have, picked by your own model
- **Model review of an update**: in a pending update's What changed dialog, ask the model you set in DSH to point out changes worth a look. Only a click sends the plugin name, versions and those notes; advice only, never an install or a safety guarantee
- **Browse & search** 12,000+ community plugins, with screenshots and comments
- **One-click install**: most plugins work after a page refresh, no restart
- **Themes**: install and switch with one click
- **Updates**: one click for one plugin or all of them; reminders are off unless you turn them on
- **Ask a model to review an update** — inside the existing **What changed** dialog for a pending update with readable notes, an optional button asks the default model you configured in DSH to read the update notes and point out changes worth a look before you install. The line above it says the plugin name, installed and target versions, and that update's notes will be sent to that model and may use tokens; clicking is the one-time consent for that call and stores no new setting. Nothing is sent when you open the dialog, check for updates or leave the market in the background. The result is plain text beside the original notes and says it is based only on those notes: it is not a compatibility check or a safety guarantee, and never installs, updates or changes what may be installed. With no model set up it points to Settings → Models. A timeout (30 seconds), failure or malformed answer says what happened and can be retried by clicking again; there is no automatic retry
- **Turn plugins on and off** without a restart
- **Groups, favorites and notes** to keep a long list tidy
- **Backup & restore**: export to a file, WebDAV or a private Gist
- **When something breaks**: a diagnostics page, a recovery page if DSH will not start, and a one-click log export

<details>
<summary>Full feature list</summary>

- **AI search** — a switch inside the Discover search box: describe the plugin you want in a sentence and the model you configured in DSH (its default model and API key) picks from the catalog; the picks show as ordinary plugin cards in the model's order. Off by default and remembered; it runs only on Enter, so it spends your tokens only when you ask. With no model or key set up it says so and points at Settings → Models instead of failing
- **`/find-plugin` in the chat** — on DSH 0.2.0+ the market registers a slash command: `/find-plugin plugins that send notifications`. The same recall-then-pick runs on the model of the current chat, and the result draws as cards with *Install in market* (opens that plugin's install dialog), *Install here* (confirms first) and *Copy install command*. The answer is a command result, so it never enters the conversation the model sees. Run on the home screen, where DSH draws no conversation yet, the same cards open in an overlay. A line under the result offers to let AI consider the plugins you installed and favorited; once you allow it (one click, undone the same way), searches leave out what you already have and lean towards what goes with it
- **Let AI guess what you'd like** — a link under Recently added on Discover. Click it and your default model reads the plugins you installed and favorited and picks up to ten others, drawn as ordinary plugin cards; *Show others* asks again without repeating the last set. Nothing is read and no token is spent until you click; the last set is kept on this device. With no model set up, *Set up a model* opens Settings → Models
- **Browse & search** the full community catalog (12,000+ plugins, growing daily) — category filters, star counts, top/new sorting, bilingual descriptions that follow your UI language
- **Host-aware discovery** — cards show the DSH requirement declared by `engines.dsh` or lockstep `@deepseek-ai/dsh-*` peers; the compatibility filter hides only confirmed mismatches with the running host. GitHub-only entries read the linked package's manifest, including monorepo subdirectories; Release downloads read the selected release tag, including the current tag behind `latest/download`. Undeclared, malformed or unavailable requirements stay unknown and visible. Public manifest facts are cached; compatibility is evaluated against the running host
- **Screenshots** — AppStore-style screenshots, auto-carousel when there's more than one, click to preview full-size: author-curated shots show right on the card (zero extra requests); plugins without curated shots fall back to automatic README extraction once you open the install dialog. Images load from GitHub hosting only
- **Comments** — every card opens the plugin's discussion thread in place. It is the same thread its pages on [dshmarket.com](https://dshmarket.com) and the [catalog](https://awesome-dsh-plugin.com) show, so a plugin has one conversation rather than three. Backed by GitHub Discussions through giscus: it loads when you open it, needs a GitHub account only to post, and the note above it says plainly that opening it contacts giscus.app and GitHub. On local dsh web, reading stays embedded while a dedicated GitHub action opens the exact discussion in a new tab for sign-in and posting, so the cross-site return never carries or depends on the host session
- **Favorites** — bookmark plugins and themes from Discover or the Themes tab; a dedicated Favorites tab lists them with search, sort, and install actions. Bookmarks persist in the profile's market state (`state.json`); entries that leave the catalog can be cleared in one click
- **Groups** — organise installed plugins into named groups (rename, delete, and per-group search); a plugin lives in one group and ungrouped is the default. **Collapse all / Expand all** folds the whole list at once. A group carries its own switch: all-on, all-off, or the mixed state its members are really in, so a working set can be switched as a unit without touching the rest. A group holds at most one theme. The grouping itself is local state in the profile's `state.json`
- **Notes** — write your own one-line description for any installed plugin and it replaces the author's on that row, so a shelf of forty plugins answers "why did I install this" in your words. Stored locally beside groups and favorites, never sent anywhere
- **Themes** — a dedicated tab for community themes and skins: install → active immediately, switch with one click (themes are mutually exclusive, your choice survives restarts), uninstall to revert
- **One-click install** — confirm the source, watch live progress; most plugins go live after a page refresh, no restart
- **Backup & restore** — export your profile's plugin list and configuration as readable JSON, import it on another machine, store it on WebDAV with daily auto-backup, or sync through a private GitHub Gist; restores **merge** (plugins installed after the backup are kept), validate before writing, and roll back on failure
- **Updates** — per-plugin update checks (npm version or pinned commit vs HEAD), one-click update, or update everything at once; the market updates itself the same way. A plugin installed from an archive link is updated only through its own source: a catalog entry that merely shares the name is never offered as its update, so updating cannot silently replace it with a different plugin. Each row with an update pending carries a **What changed** link — the release notes, or the commits when the version cannot be aligned to one. A notice you are not acting on can be ignored for the rest of the boot instead of being dismissed again on every reload — scoped to the running host, so a restart brings the reminder back and ignoring it is never the same as turning it off
- **Resilient GitHub routes** — in the China download region, Git refs, README content, and avatars each keep their own fallback order. The market remembers the last working route, switches only after transport/HTTP/payload validation fails, and rejects proxy error pages disguised as HTTP 200. If every built-in route fails, **Settings → Plugins → Plugin configuration → GitHub acceleration** accepts one persistent custom HTTPS prefix; `DSHM_GITHUB_PROXY` remains the operator-owned override
- **Background update reminders** — automatic checks are off by default. When enabled, checks start 30 seconds after the market loads, then repeat every 6 hours, 12 hours, 3 days, or 7 days while Harness is running, even if you stay in chat. The default interval is 6 hours. Supported hosts show a dot on the existing **Plugins** icon for unseen updates. Opening Plugins clears the dot while keeping the update offers available. With browser storage available, seen targets stay quiet across refreshes and restarts of the same profile; a new target can notify again. Older servers remember seen updates for the current boot only. Unsupported hosts keep their original entry without an error or empty placeholder. Review the same results in **Plugin Market → Installed → Update checks**, or change the interval and turn automatic checks on or off there. Choosing an interval does not enable automatic checks. Checks never install or restart anything; failures keep the last confirmed results, and ignored or exempt updates stay quiet. Desktop-managed plugins open their host page. This does not change the host’s own `Updates available` counter.
- **Public update API** — plugin-owned settings pages can use the versioned, capability-gated [update API v1](UPDATE-API-V1.md) (beta) instead of copying package-manager logic or depending on private Market UI responses
- **Uninstall** — two-step confirm; plugins installed this session are removed live
- **Hot disable / enable** — toggles write `- id: …` + `disabled: true|false` into the profile's `cordis.patch.yml` (the official patch layer, mechanism ported from [dsh-plugin-hub](https://github.com/Noob-stupid/dsh-plugin-hub)): DSH's HMR re-composes within ~1s, no restart, and the loader re-applies the choice on every boot; hand-edited patch rows show as badges, host-infrastructure plugins are protected from toggling, and a malformed patch file is never made worse
- **Restart when needed** — pending changes take effect the next time you restart DeepSeek Harness. If the host supports reloading the market or restarting immediately, the banner asks for confirmation first because active sessions may be interrupted. The host restart endpoint accepts only same-origin loopback requests
- **Recovery when a restart does not come back** — DSH's boot is all-or-nothing: one plugin that cannot load stops the whole process, and the market's own UI dies with the host it was serving from. Now that failure prompt offers **Adjust plugins**: the ones DSH blamed are marked red and left unticked, you choose what should be enabled at the next start, the choice is written through the same `cordis.patch.yml` rows the market's own toggles use (plus `dsh.profile.bundles` for a disable-carrier), and the boot is retried. It is served by the detached restart helper on the same address the page was already polling, so it works even though the host is gone — and opening the URL fresh renders a standalone version of the same page. When DSH starts normally, none of it appears
- **Missing tools set up for you** — if a component is missing (pnpm), the market detects it and offers a one-click automatic setup
- **Log export** — one click produces a sanitized plain-text log for bug reports (home paths and credential shapes are masked; nothing is ever sent anywhere). The market's version sits next to the page heading, so a screenshot of a problem already carries it
- **Settings card** — on dsh 0.1.0-rc.7 and newer the market manages *itself* next to every other plugin — under **Settings → Plugins → Plugin configuration** while the host still has a Settings page, and on the market's own card on the **Plugins** page from dsh 0.2.1, where Settings is gone: see the running version, pick a **release channel** (stable, or beta to try builds still being verified — the market only, never your other plugins; a third *dev* channel appears once developer mode is switched on, and carries builds published straight off a branch), update, or remove the market — with an opt-in cleanup that also drops the disable rows it wrote, so plugins it switched off start running again rather than staying off with no UI left to switch them back on
- **Diagnostics** — the plugin load order and conflict surface, one page: bundle stack with official/community badges, duplicate loader entries, dependency version mismatches, multi-version core packages, overrides and invalid config entries, and leftover directories — a package directory an interrupted update left without its `package.json`, and pnpm's own `*_tmp_*` staging directories. Nothing there stops a start, so it is listed rather than warned about, and it is the only place that names what is on disk. Plain-language terms, problem blocks highlighted, everything collapsible
- **Load order** — drag community bundles into the order you want, or take the suggested one derived from the plugins' own before/after rules. Nothing is written until a trial composition passes, and the panel tells you what the new order would change (overrides, invalid or duplicate entries) before you apply it
- **AI fix** — one click copies a diagnostics-driven fix prompt (errors/warnings/order conflicts + conservative scope instructions) to the clipboard; you paste it into a new conversation and decide whether to send. The prompt first asks the agent to detect whether it is itself the harness running this profile — if so it hard-forbids mutating the live composition, upgrading/restarting the harness or core packages, or reinstalling deps, and instead has it write an idempotent `apply` script plus a `rollback` script, have you run them in an external terminal, and paste the output back

</details>

## Speed

Installs prefer repo-verified npm packages, then author-supplied prebuilt GitHub Release tarballs, before falling back to full-repo GitHub source downloads. Prebuilt installs are typically seconds and do not need local build scripts; source-only plugins depend on your connection to GitHub.

## Security

- Installs are restricted to sources listed in the curated [awesome-dsh-plugin](https://awesome-dsh-plugin.com) registry — anything else is rejected
- Build scripts stay blocked by default (pnpm ≥10); allowing one is your explicit per-package choice
- Terminal/CLI-surface plugins are flagged before you install them into the web profile
- The install endpoint accepts same-origin POST only; one anonymous count a day, no personal information, can be turned off in Settings (details in SECURITY.md)
- Backups can contain credentials from your profile config — the UI warns before export and upload; WebDAV sync is https-only, refuses private-network targets, and never stores your password in the browser
- Authenticated Gist requests always go directly to `api.github.com`; bearer tokens are never sent to a public GitHub acceleration service. GitHub source archives also stay on canonical codeload URLs so pnpm's integrity policy remains in force
- The restart endpoint additionally requires a direct loopback client (forwarded requests are rejected) and relaunches the exact DSH entry, arguments, environment, and working directory
- Listing ≠ endorsement: plugins are third-party code, install sources you trust

## Submit your plugin

**This repo is the market app, not the catalog.** The plugin list comes from the curated [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) registry — to get your plugin listed in the market, open a PR **there** (one entry in the list; the site and this market pick it up automatically, usually within a day). Please don't PR plugin entries against this repo.

## Roadmap & feedback

- **Bugs** go in [issues](https://github.com/dsh-market/dsh-market/issues) — attaching the market's "Export log" makes diagnosis roughly ten times faster
- **Feature ideas** go on the [Roadmap](https://github.com/orgs/dsh-market/projects/1). Issues are kept for things that are broken, so a proposal filed as an issue gets moved there and closed; the discussion stays where you wrote it either way
- Every roadmap item welcomes community PRs — say so on the item before starting, so two people don't build it twice

## Advanced

<details>
<summary>Restart and build settings (systemd, pm2, compilers)</summary>

- When the market handles a host restart, its helper launches a detached replacement after you confirm. **When this host is systemd's own service process the restart button is hidden automatically** — the market would otherwise kill the takeover process along with the unit's cgroup and the service would not come back. The pending-change notice stays visible and says so. Detection requires both a systemd marker AND being the unit's main process, because `INVOCATION_ID` is inherited by every descendant of a unit (an ordinary terminal included) and hiding the button for those would be the worse bug. pm2 and launchd are not detected, so those deployments need the explicit setting below. Either flip **Allow restart** off in **Settings → Plugins → Plugin configuration**, or write it into the profile patch — where it has to sit under `config:`, because the loader passes only that sub-object to a plugin and a top-level `allowRestart:` is silently ignored (#227 by @Fantasymax):

  ```yaml
  - id: dsh-market
    name: dshmarket
    config:
      allowRestart: false   # NOT at the top level beside `name:`
  ```

  **On dsh 0.1.7 and newer there is no switch to flip**: the host derives a plugin's settings from its own Config schema and no longer serves a plugin-registered settings namespace, so the market has no control there. The profile patch below is the way on every host.

  `GET /dsh-market/status` reports `"restart": false` once it has taken effect.
- `/find-plugin` is registered in the chat's slash menu by default. To keep the menu short, set `findPluginCommand: false` under the same `config:`; the market's own AI search keeps working. It is read at startup, so restart dsh after changing it:

  ```yaml
  - id: dsh-market
    name: dshmarket
    config:
      findPluginCommand: false
  ```
- Plugins that compile (native modules) build under the environment the dsh process inherited — which a GUI, a systemd/launchd unit, or a Windows Start-menu launch does **not** inherit from your shell. If a plugin needs a newer compiler than the machine's default (`g++` too old while other work depends on that version), pin the build-time variables with `buildEnv` under `config:` — the config equivalent of `CC=... CXX=... dsh` from a terminal, without changing anything globally. Pinned values may override inherited ones but never the `PATH` or `CI` the market computes for its children (issue #336):

  ```yaml
  - id: dsh-market
    name: dshmarket
    config:
      buildEnv:
        CC: /usr/bin/gcc-11     # or CXX, NODE_OPTIONS, ...
        CXX: /usr/bin/g++-11
  ```

  In the UI the same variables are edited live in **Settings → Plugins → Plugin configuration → dshmarket → Build environment** (one `KEY=value` per line; saving applies to the next install without a restart, and saving an empty list goes back to the profile config above). `PATH` and `CI` are always managed by the market and cannot be overridden from either place.
- For terminal-attached launches, the detached replacement keeps running after the original terminal closes

</details>

<details>
<summary>Use this catalog as a DSH index source</summary>

**The same catalog is also a plugin market index.** On dsh 0.2.1+, open **Plugins → Discover → Index sources** and add `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`. That is this list as a format-1 index, served from npm so it loads quickly everywhere — dsh gives a source 15 seconds, and the GitHub Pages copies (`https://awesome-dsh-plugin.com/index.json` and `https://dshmarket.com/index.json`) can exceed that from some networks. The host's Discover tab and the `plugin_market` agent tool then search it.

</details>

<details>
<summary>Where the catalog comes from</summary>

Catalog statistics preserve their source: npm counts cover the stated 30-day window; GitHub-only releases can show lifetime downloads of all public repository Release assets, including packages, checksums and companion files. The counts are never added together or called installations/users. Tooltips include the available collection time; npm-download sorting keeps its existing window. Catalog host declarations are accepted only for the exact pinned install URL, with the existing on-demand manifest lookup retained for older catalogs.

Fetched live on every open from [awesome-dsh-plugin.com/plugins.json](https://awesome-dsh-plugin.com/plugins.json) — curated entries, npm mapping, and star counts refreshed daily by CI, with no stale cache behind it. A failure reports the actual reason and elapsed time, with a Retry button.

There is deliberately no bundled snapshot to fall back on: for a catalog that grows daily, a stale answer is not a degraded one but a wrong one — a plugin published this morning would read as "does not exist".

In the China download region the same catalog is read from npm first, through the same region-aware routes the plugins themselves arrive on: every China mirror already carries it, it comes off the mirror rather than bouncing back to the origin registry, and it carries a version, so a bad catalog build can be rolled back instead of only being fixed forwards. The origin stays last in the list as the route that has always worked. Region detection happens once and the answer is remembered; **Settings → Plugins → Plugin configuration** can override it.

**If that host is unreachable from your network**, point the market at a mirror. Set `DSHM_REGISTRY_URL` in the environment dsh runs in, to anything serving the same `plugins.json` shape:

```sh
DSHM_REGISTRY_URL=https://your-mirror.example/plugins.json dsh web
```

</details>

## Development & Enterprise

Embedding `dsh-market` in a custom DSH app or deploying an internal enterprise plugin market (overlaying or replacing the public catalog, hiding specific plugins or sponsors, private npm/Git, offline bundles, and local development) requires no fork — just one `policy.json`. With nothing configured, nothing changes for ordinary users.

- Developer integration, zero-fork recipes & local development: [DEVELOPMENT.md](DEVELOPMENT.md)
- Full `policy.json`, private npm, internal Git & offline bundle reference: [ENTERPRISE.md](ENTERPRISE.md)

<details>
<summary>Open a plugin in the market from another plugin (Market Jump Protocol)</summary>

Other DSH plugins can jump directly to a plugin's install/detail dialog in any market plugin that implements this protocol — no dependency on `dsh-market` required:

1. **URI link (works in Markdown, chat messages, and React UI):**
   - **Recommended (generic, any market):** `dsh://market/install/<package-or-url>` (or `dsh://market/detail/<package-or-url>`)
   - **Compatibility alias:** `dshmarket://go-install/<package-or-url>`
   - `<package-or-url>` accepts an npm package name (e.g. `dsh-context`, `@scope/pkg` or URL-encoded `%40scope%2Fpkg`), a catalog plugin name, `owner/repo`, or a URL-encoded repository URL.

   ```markdown
   [Install dsh-context](dsh://market/install/dsh-context)
   ```

2. **Generic DOM event (any-market interop):**
   ```ts
   window.dispatchEvent(new CustomEvent('dsh:market:open', {
     cancelable: true,
     detail: { action: 'install', target: 'dsh-context' },
   }))
   ```
   Any market plugin can listen on `window` for `dsh:market:open`, check `if (event.defaultPrevented) return`, and call `event.preventDefault()` to claim it so multiple markets never double-open.

3. **Cordis client service (`dsh-market`):**
   ```ts
   ctx.inject(['market'], (scope) => {
     void scope.market.openPlugin('dsh-context')
     // or: scope.market.openPlugin({ action: 'detail', target: 'dsh-context' })
   })
   ```

</details>

<details>
<summary>Theming the market panel (theme authors)</summary>

The market takes every color from the host's `--dsw-alias-*` design tokens, so a theme re-skins it by overriding tokens — no selector patching of the market's DOM required, and none possible: the panel's class names are build hashes. [THEMING.md](THEMING.md) lists every token the panel and its imported primitives consume, the stable data-attribute hooks (`data-dsh-market-root`, `[data-dshm-stuck]`, the `--dshm-sticky-bg` contract for wallpaper themes), and a worked example. Under-covering the token list is why a theme's gaps show up in the market panel first — segmented tab rows and selected pills in stock colors are a theme-side token gap, not a market bug.

</details>

## Friends

### DSH Desktop (dataelement)

[dsh-desktop](https://github.com/dataelement/dsh-desktop) — a desktop app for DeepSeek Harness: run and manage a local Harness without installing Node.js yourself. Ships with this plugin market preset as the default. [dshdesktop.com](https://dshdesktop.com)

### DeepSeek Harness Desktop (hairyf)

[deepseek-harness-desktop](https://github.com/hairyf/deepseek-harness-desktop) — a native desktop app for DeepSeek Harness built with **Tauri** (Rust + Web): one-click local install and launch with no Node.js setup required. On first run it offers to install this plugin market as a recommended preset.

### DeepSeek Harness Desktop (anywhere-labs)

[deepseek-harness-desktop](https://github.com/anywhere-labs/deepseek-harness-desktop) — an Electron desktop app for DeepSeek Harness built around the idea that everything is a plugin, including the desktop itself: profile switching, a bundled Node and pnpm, and a recoverable install path that snapshots the profile before a change. [dshdesktop.cn](https://dshdesktop.cn)

### DSH App

[dsh-app](https://github.com/RyensX/dsh-app) — a DeepSeek Harness desktop client built on Tauri 2 rather than Electron, so it ships a much smaller binary and uses the system webview. AGPL-3.0.

### Local DSH

[local-dsh](https://github.com/liangchen-harold/local-dsh) — a DeepSeek Harness desktop client that can run the model on your own machine: it bundles llama.cpp next to Node, pnpm and DSH, so a downloaded GGUF model answers without any external API. Built on Tauri; Apple Silicon Macs for now. [localdsh.com](https://localdsh.com)

### dsh desktop (MochiNek0)

[dsh-desktop](https://github.com/MochiNek0/dsh-desktop) — a cross-platform DeepSeek Harness desktop client built on Tauri (Windows, macOS, Linux). It uses the system webview, so the installer is a few megabytes: 2.3 MB on Windows, 5.8 MB on macOS. It starts `dsh web` in the background on launch and embeds it in a native window, sharing sessions and config with the CLI. This market sits first in the recommended list of its built-in plugin panel, one click to install. A Runtime panel enumerates and switches the machine's Node installs and installs or upgrades dsh, no administrator privileges required, and native notifications fire when a turn ends or dsh is waiting on you. [dsh-desktop.cc.cd](https://dsh-desktop.cc.cd/)

### DSH Get

[DSH Get](https://www.dshget.com/) — a searchable web directory for discovering DeepSeek Harness plugins: category filters, bilingual descriptions, install commands and per-plugin detail pages. Its normalized catalog snapshot is public at [bobby-sheng/dshget-data](https://github.com/bobby-sheng/dshget-data).

### modlens

[modlens](https://github.com/liustack/modlens) — the first vision plugin for DeepSeek Harness: bolts visual understanding onto text-only models like DeepSeek and GLM. Paste an image, get structured JSON evidence back — OCR, layout, semantics. Available right in this market:

```sh
dsh plugin --profile web add @liustack/modlens
```

## License

MIT · [dshmarket.com](https://dshmarket.com)
