/**
 * dsh-market host entry: mounts the market's HTTP routes once the profile
 * composes the webServer and shell services.
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dirname, isAbsolute } from 'node:path'
import { createDesktopPluginRuntime, setHostPackageManager, type DesktopPnpmLike, type HostPackageManager } from './dsh-cli.ts'
import { createOfficialDesktopRuntime, type OfficialPluginManagerLike } from './official-desktop.ts'
import { isDshProfileName, profileDir } from './profile.ts'
import { admissionFacts, setRequestGateSource, setTrustedHostsSource } from './http.ts'
import { setLauncherInstallAnchorSource } from './dsh-install.ts'
import { mountMarketRoutes, type HostPluginActivation, type MarketConfig, type MarketHost } from './routes.ts'
import { installDesktopMarketSettings, installMarketSettings } from './settings.ts'
import { observeStartupRepair } from './startup-repair-report.ts'
import type { AgentsServiceLike } from './agents.ts'
import { modelAccess, registerFindPlugin, setModelAccess, type CommandsServiceLike, type LlmLike, type ModelSelectionLike } from './find-plugin.ts'
import { registerMarketActionCards, registerMarketActionCardSkill, type ActionCardsServiceLike, type SkillsServiceLike } from './action-cards.ts'
import { loadRegistry } from './registry.ts'
import { setConfigPolicyPath } from './policy.ts'
import { githubPackageVersionAt } from './github-install-target.ts'
import { activeRegion } from './regions.ts'

export const name = 'dsh-market'

/**
 * How long after the market mounts an interrupted update is repaired.
 *
 * The market mounts while the composition is still starting its entries, and
 * an install at that moment would reconcile the profile underneath the boot.
 * The desktop host's own replay wait is the same order of magnitude (8 s), so
 * this waits that long once, then fixes what a previous start left behind
 * (#928). Nothing happens when the journal is empty, which is the normal case.
 */
const PENDING_UPDATE_REPAIR_DELAY_MS = 8_000

/** Optional cordis.yml configuration; profile defaults to `web`. `findPluginCommand: false` keeps `/find-plugin` out of the slash menu. `policy` names an absolute policy.json path below env and OS admin locations. */
export type Config = Partial<Pick<MarketConfig, 'profile' | 'allowRestart' | 'maxSnapshots' | 'buildEnv'>> & {
  findPluginCommand?: boolean
  policy?: string
}

/** A field the form may edit; newer hosts hand one back as a live reference (#1144). */
const editable = <S>(schema: S): S => (schema as { extra(key: string, value: unknown): S }).extra('volatile', true)
const valueOf = <T>(field: T | undefined): T | undefined =>
  typeof (field as { get?: unknown } | undefined)?.get === 'function' ? (field as unknown as { get(): T }).get() : field

/** dsh 0.1.7+ builds its form from `plugin.Config` and writes `simplify(config)` back, so every field the market reads is named here or the first form save deletes it. Each is loose: an older composition still boots, a mistyped value is dropped, and neither editable field takes a default, so "unconfigured" stays distinguishable (#1144, #229). */
export const Config = z.object({
  profile: z.string().loose(),
  channel: z.string().loose(),
  region: z.string().loose(),
  allowRestart: editable(z.boolean().loose()),
  maxSnapshots: editable(z.number().loose()),
  findPluginCommand: z.boolean().loose(),
  policy: z.string().loose(),
  buildEnv: z.dict(z.any()).loose().extra('default', undefined),
}).loose()

/**
 * Structural subset of the dsh launcher's public `profileContext` service —
 * "present only in a profile launched by dsh", provided on the host context
 * before any config-tree entry mounts.
 *
 * `packageManager` is an optional member of that same public service, not of
 * the third-party `desktopPnpm` contract: a packaged host ships its own
 * runtime and names it here instead of relying on a PATH executable. Typed
 * `unknown` because the launcher owns the shape and the market only reads it
 * after checking every field (#653).
 */
interface ProfileContextLike {
  readonly name: string
  readonly dir: string
  readonly installAnchor?: string
  readonly packageManager?: unknown
}

/** Structural subset of DSH Desktop's public `desktopProfiles` contract. */
interface DesktopProfilesLike {
  readonly current: {
    readonly name: string
    readonly dir: string
  }
  /**
   * A host that owns activation for the whole composition publishes this so
   * the market can ask it to replay instead of mounting a second time (#551).
   * Optional: a host that only knows `current` keeps working unchanged.
   */
  readonly pluginActivation?: HostPluginActivation
}

interface MarketEffectHost extends MarketHost {
  effect(
    callback: () => (() => void | Promise<void>),
    label: string,
  ): void
}

/**
 * Register the market against the host context.
 * @param ctx - Host context that may acquire webServer and shell services.
 * @param config - Optional profile override from the loader.
 */
/**
 * The profile this host process actually booted (`--profile <name>` on the
 * dsh CLI invocation). Without it the market would default to `web` and
 * installs from a test/secondary profile would mutate the real one.
 */
function argvProfile(): string | undefined {
  const argv = process.argv
  const flag = argv.indexOf('--profile')
  if (flag !== -1 && flag + 1 < argv.length && !argv[flag + 1].startsWith('-')) return argv[flag + 1]
  return undefined
}

/**
 * The profile this process was launched into, as the launcher itself reports
 * it. `argvProfile` only sees a `--profile` flag on this process's argv, and
 * the official desktop host starts a profile through the launcher's node
 * entry rather than the CLI — no flag, no `desktopProfiles` service either,
 * so the market fell back to `web` and every install, update and uninstall
 * landed in the web profile instead of the one the user was looking at
 * (#639).
 *
 * The launcher's `dir` is taken with the name rather than derived from it:
 * the launcher owns where a profile lives, and deriving the path would
 * disagree with it for any profile that does not sit in the default place.
 * A name the market could not use as a directory segment is refused rather
 * than joined into a path.
 */
function launchedProfile(context: ProfileContextLike | undefined): { name: string; dir: string } | undefined {
  if (context === undefined) return undefined
  const name = typeof context.name === 'string' ? context.name.trim() : ''
  const dir = typeof context.dir === 'string' ? context.dir.trim() : ''
  if (!isDshProfileName(name) || dir === '') return undefined
  return { name, dir }
}

/**
 * The launcher's `profileContext` in one line, for the exported log (#744).
 *
 * Only the facts that decide the branch: whether the service is there, and
 * whether its shape is one `launchedProfile` accepts. Never the directory
 * itself — the log already carries the profile path where it is needed.
 */
export function describeProfileContext(value: unknown): string {
  if (value === undefined || value === null) return 'absent'
  const launched = launchedProfile(value as ProfileContextLike)
  if (launched !== undefined) return `present (name ${launched.name})`
  const shape = value as { name?: unknown; dir?: unknown }
  return `present but unusable (name: ${typeof shape.name}, dir: ${typeof shape.dir})`
}

/**
 * The package manager the launcher published for this profile, if any.
 *
 * Every field is checked before use, and one bad field discards the whole
 * invocation rather than half of it: a command without its args or its env
 * is a tool this process still cannot run, which is the very failure being
 * fixed. A host that publishes nothing here keeps the PATH and corepack
 * chain exactly as it was — feature detection, not a hard dependency.
 */
function hostPackageManagerOf(context: ProfileContextLike | undefined): HostPackageManager | null {
  const published = context?.packageManager
  if (published === null || typeof published !== 'object' || Array.isArray(published)) return null
  const { command, args, env } = published as { command?: unknown; args?: unknown; env?: unknown }
  if (typeof command !== 'string' || command.trim() === '') return null
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return null
  if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env))) return null
  // Only string values survive: the child environment is Record<string,
  // string>, and handing a foreign number or object to spawn is a type it
  // coerces or drops without saying so.
  const merged: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries((env ?? {}) as Record<string, unknown>)) {
    if (typeof value === 'string') merged[key] = value
  }
  return { command: command.trim(), args: [...(args as string[])], env: merged }
}

/**
 * Resolve the host's `agents` inventory lazily — at request time, not at
 * market startup, so the guard sees whichever agents exist by the time an
 * update is asked for. Hosts without the service return undefined and the
 * update route stays open (see src/agents.ts).
 */
function agentsLookupOf(ctx: Context): () => AgentsServiceLike | undefined {
  return () => ctx.get('agents') as AgentsServiceLike | undefined
}

/** What an all-interfaces listener reports as its bind host; it names no machine. */
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::', '[::]'])

/**
 * The deployment's declared authorities, read from the host (#729).
 *
 * DSH's own /api fence accepts loopback, the listener's bind IP literal, or an
 * authority the operator declared (`dsh web --trusted-host <name>`). The
 * market's routes are `exact` registrations on the bare webServer, and exact
 * matches win over that fence's prefix, so they never pass through it — and a
 * loopback-only rule of its own made every mutating route 403 on any deployment
 * reached by a name. The source below therefore mirrors the host's fence: the
 * declared `trustedHosts` plus the listener's own bind host from `webServer`.
 *
 * The `connection` service is optional: a host without it leaves the fence
 * exactly as it was, which is the behaviour every release so far has had.
 * @returns a restore function for the effect that installed it.
 */
export function useTrustedHosts(ctx: Context): () => void {
  // Resolved per request, not at mount -- the same reason `agentsLookupOf` is
  // lazy. The host provides `connection` only after its own async init
  // (`HostConnectionService` is constructed behind `await BrowserAuth.create`),
  // and the market mounts on `webServer` + `loader`, which are ready first: a
  // mount-time read therefore sees no service on a web host, and the [] fallback
  // then narrows the fence to loopback for the life of the process -- every
  // mutating route 403 on a deployment that is reached by a name, while loopback
  // keeps working (#729).
  //
  // Exported for the spec that covers this wiring; the fence it feeds is tested
  // through `sameOrigin` in tests/http.spec.ts.
  let warned = false
  const previous = setTrustedHostsSource(() => {
    const connection = ctx.get('connection') as { trustedHosts?: unknown } | undefined
    if (connection === undefined && !warned) {
      // The silent version of this is what hid #729: "no service" and "no
      // authorities declared" produced the same fence.
      warned = true
      console.warn('dsh-market: the host connection service is not available; the origin fence accepts loopback only')
    }
    const hosts = Array.isArray(connection?.trustedHosts)
      ? connection.trustedHosts.filter((entry): entry is string => typeof entry === 'string')
      : []
    // The host's own fence accepts the listener's bind IP independently of the
    // declared trustedHosts list, so a deployment reached through its own bind
    // address passed /api yet still 403s here. Mirror that acceptance as a
    // port-less entry, with the same normalization the host applies (the zone
    // id is an interface selector, not address text; a bare IPv6 literal needs
    // brackets to survive the canonical-form parse). The webserver config
    // already rejects anything that is not a concrete, non-wildcard IP literal
    // at load, so the value is safe to trust.
    const bindHost = (ctx.get('webServer') as { host?: unknown } | undefined)?.host
    // Older hosts bind the all-interfaces literal itself, which no browser
    // sends as a Host and which names no machine in particular: not an
    // authority to trust. Newer ones refuse to load with it.
    if (typeof bindHost === 'string' && bindHost !== '' && !WILDCARD_BIND_HOSTS.has(bindHost)) {
      const zoneAt = bindHost.indexOf('%')
      const address = zoneAt === -1 ? bindHost : bindHost.slice(0, zoneAt)
      const entry = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address
      if (!hosts.includes(entry)) hosts.push(entry)
    }
    return hosts
  })
  // The gate below calls `connection.admit`, which verifies the browser login
  // through `connection.authentication`. Cordis resolves a service property
  // through the context the service was READ from, not the one that provided
  // it: reading the connection from this plugin's own context — which
  // declares `webServer` and `loader`, never the registry — made `admit`
  // throw `cannot get property "connection.authentication" without inject`.
  // The fence turns any throw into 403, so every route answered 403 for every
  // browser, signed in or not, on every host that replaced `requestRejection`
  // with `admit` (#1299).
  //
  // Declaring the registry is what makes that read legal, and the declared
  // scope is what the call has to be made from. A host that has no registry —
  // every release before `admit` existed — leaves the scope cold, and the
  // source below then reads the connection from here exactly as it always
  // did: `requestRejection` needs no such declaration. A host that has one
  // makes both branches reachable, which is the whole point.
  let gateCtx: Context | undefined
  const gateScope = ctx.inject(['connection', 'connection.authentication'], (loginCtx: Context) => {
    gateCtx = loginCtx
    return () => { if (gateCtx === loginCtx) gateCtx = undefined }
  })
  // The same service carries the host's request gate (#603): its fence plus
  // its browser login, the check its own API runs. Read per request for the
  // same reason as the authorities above.
  const previousGate = setRequestGateSource(() => {
    const connection = (gateCtx ?? ctx).get('connection') as { requestRejection?: unknown; admit?: unknown } | undefined
    // Fail closed while the host's async `connection` service is still
    // initializing (or has been disposed). Every supported DSH host —
    // including 0.1.0-rc.8 — registers `connection` once started; only a
    // mounted `connection` without `requestRejection` or `admit` means a
    // legacy host with no browser login.
    if (connection === undefined) return () => 503
    const gate = connection.requestRejection
    if (typeof gate === 'function') {
      return request => (gate as (request: unknown) => number | undefined).call(connection, request)
    }
    // DSH 0.2.3 removed requestRejection for `admit(request)`: the Host/Origin
    // fence, then the registered credential providers, answering `{ peer }` or
    // `{ rejection: status }` (#1289). Without this the gate quietly became a
    // no-op on those hosts.
    const admit = connection.admit
    return typeof admit === 'function'
      ? (request => {
        const answer = (admit as (facts: unknown) => { rejection?: unknown } | undefined).call(connection, admissionFacts(request))
        return typeof answer?.rejection === 'number' ? answer.rejection : answer === undefined ? 403 : undefined
      })
      : undefined
  })
  // The setter returns the PREVIOUS source, not a restore closure — the same
  // contract as setBuildEnvSource in dsh-cli.ts.
  return () => {
    setTrustedHostsSource(previous)
    setRequestGateSource(previousGate)
    // The scoped fiber holds the only declaration that made the gate readable;
    // keeping it alive after the source is pulled back would leave a dependency
    // on a host that may never provide it.
    void Promise.resolve(gateScope.dispose()).catch(() => {})
    gateCtx = undefined
  }
}

/**
 * Feed host detection the install anchor the launcher published.
 *
 * The CLI is located by walking `process.argv[1]` up to its package, and the
 * official Desktop by Electron's resources directory. An embedded host — a
 * packaged app that boots the dsh core tree in-process — has neither, so
 * `dshHostInfo()` answered null there and every host-version surface read
 * "unknown": Discover's compatibility filter (#473), the pre-install refusal
 * (#404), and the exported log's `dsh host:` line (#426). The launcher does
 * publish where its runtime is (`profileContext.installAnchor`), so hand
 * that to detection. Read through a live source, not a mount-time copy:
 * launchers may provide `profileContext` after the market mounts (the same
 * timing problem the origins above handle), and a frozen value would answer
 * "unknown" for the whole session on exactly those hosts.
 *
 * Exported for the specs that cover this wiring.
 * @returns a restore function for the effect that installed it.
 */
export function useLauncherInstallAnchor(ctx: Context): () => void {
  const previous = setLauncherInstallAnchorSource(() => {
    const profileContext = ctx.get('profileContext') as ProfileContextLike | undefined
    const anchor = profileContext?.installAnchor
    return typeof anchor === 'string' ? anchor : null
  })
  return () => {
    setLauncherInstallAnchorSource(previous)
  }
}

/** Wire an optional `policy` path from cordis.yml into policy resolution and restore on dispose. */
export function useConfigPolicyPath(path: unknown): () => void {
  const next = typeof path === 'string' && isAbsolute(path.trim()) ? path.trim() : null
  const previous = setConfigPolicyPath(next)
  return () => {
    setConfigPolicyPath(previous)
  }
}

export function apply(ctx: Context, config?: Config): void {
  ctx.inject(['webServer', 'loader'], (hostCtx: Context) => {
    const host = hostCtx as unknown as MarketEffectHost
    // Before any branch mounts: policy resolution and host-version detection
    // both need their launcher/config inputs ready before routes serve traffic.
    host.effect(() => useConfigPolicyPath(valueOf(config?.policy)), 'dsh-market: config policy path')
    host.effect(() => useLauncherInstallAnchor(ctx), 'dsh-market: launcher install anchor')
    const desktopProfiles = ctx.get('desktopProfiles') as DesktopProfilesLike | undefined
    if (desktopProfiles === undefined) {
      // An explicit `profile:` in cordis.yml is the operator speaking and
      // still wins; the launcher's own answer comes next, and only then the
      // flag-and-default guesswork. The launcher's directory rides along with
      // its name, and never with somebody else's.
      const profileContext = ctx.get('profileContext') as ProfileContextLike | undefined
      const launched = launchedProfile(profileContext)
      // The official Electron app owns this profile. Its CLI refuses
      // `--profile desktop` (outright up to dsh 0.2.0-rc.1; from rc.2 it
      // admits only Desktop's own carrier, and only with Desktop fully quit —
      // never from inside the running app this market lives in), so use the
      // app's pluginManager service.
      // Looking it up at request time lets the market mount before the
      // service while still failing closed if it never becomes available.
      // The dsh CLI refuses a profile by NAME — `profile.toLowerCase() ===
      // "desktop"` (@deepseek-ai/dsh 0.1.7-alpha.2; from 0.2.0-rc.2 it lets
      // only Desktop's own carrier through, with the app quit) — so from
      // inside a running Desktop a launched profile with that name can never
      // be changed through `dsh plugin`, whatever the install layout. Detection follows the same rule rather than the
      // app.asar anchor shape an earlier draft keyed on: the official desktop
      // host is not published, its layout could not be checked, and a host
      // that missed the anchor test fell straight back to the CLI and failed
      // every install (#702). A third-party shell announces itself through
      // `desktopProfiles`, and this whole block runs only when that service
      // is absent, so this never takes a third-party shell's profile.
      const configured = config?.profile
      const configuredDesktop = configured !== undefined && configured.toLowerCase() === 'desktop'
      const officialElectron = launched !== undefined && launched.name.toLowerCase() === 'desktop'
      // An explicitly configured `profile: desktop` takes this branch too. The
      // CLI refuses that profile by NAME (see above — from inside the running
      // app on every version), so routing it there — which is what
      // an operator's own workaround for a host that hides `profileContext`
      // does (#744) — makes every install fail for certain. The configuration
      // still wins over the launcher for the name; it just cannot win a branch
      // that is guaranteed to fail.
      if (configuredDesktop || (configured === undefined && officialElectron)) {
        const profileName = configured ?? launched!.name
        // The launcher owns where a profile lives — and its directory rides
        // along only when the launcher is the one that named this profile.
        const profileDirectory = launched !== undefined && launched.name.toLowerCase() === profileName.toLowerCase()
          ? launched.dir
          : undefined
        const runtime = createOfficialDesktopRuntime(
          () => hostCtx.get('pluginManager') as OfficialPluginManagerLike | undefined,
          profileName,
          profileDirectory,
          // Hand the invocation to the runtime only. Do not register it
          // globally: other official-desktop installs still go through the
          // manager (#702). The market itself is the one exception (#982).
          hostPackageManagerOf(profileContext),
          {
            // A Git bundle's in-place update names the exact version of the
            // commit it installs; the commit's package.json is the only place
            // that number lives.
            gitVersionAt: spec => githubPackageVersionAt(spec, activeRegion()),
            // dsh 0.2.2+ announces the steps of an in-place update; the page
            // shows which one is running instead of one fixed line.
            watchUpdateSteps: (requestId, listener) => {
              const subscribe = (hostCtx as unknown as {
                on?: (event: string, listener: (progress: { requestId?: string; step?: string }) => void) => () => void
              }).on
              if (typeof subscribe !== 'function') return () => {}
              const dispose = subscribe.call(hostCtx, 'plugin-manager/update-state', progress => {
                if (progress.requestId === requestId && typeof progress.step === 'string') listener(progress.step)
              })
              return typeof dispose === 'function' ? dispose : () => {}
            },
          },
        )
        const resolved: MarketConfig = {
          profile: profileName,
          ...(profileDirectory === undefined ? {} : { profileDirectory }),
          origin: {
            profileSource: configured !== undefined ? 'configured (cordis.yml), official desktop branch' : 'launcher profileContext, official desktop branch',
            launcherAtStart: describeProfileContext(profileContext),
            launcherNow: () => describeProfileContext(ctx.get('profileContext')),
          },
          desktopHost: true,
          allowRestart: false,
          maxSnapshots: valueOf(config?.maxSnapshots),
          // The third construction site, and the one #527's review caught
          // missing: a `buildEnv` configured in cordis.yml was silently
          // dropped on the official desktop host — the very host the feature
          // exists for (a GUI launch inherits no shell environment).
          buildEnv: config?.buildEnv,
          ...(typeof profileContext?.installAnchor === 'string' && isAbsolute(profileContext.installAnchor)
            ? { dshInstallDir: dirname(profileContext.installAnchor) } : {}),
        }
        installDesktopMarketSettings(ctx)
        host.effect(() => {
          const restoreTrustedHosts = useTrustedHosts(ctx)
          const startupRepair = observeStartupRepair(profileName, profileDir(profileName, profileDirectory))
          const disposeRoutes = mountMarketRoutes(host, {
            ...resolved, startupRepair: startupRepair.read, dismissStartupRepair: startupRepair.dismiss,
          }, runtime, agentsLookupOf(ctx))
          let started = false
          const repairTimer = setTimeout(() => {
            started = true
            void runtime.repairPendingUpdates().then(report => {
              startupRepair.finish(report)
              // Exhausted updates are logged once by the journal and remain visible in Tasks.
              const pending = report.failed.filter(entry => entry.cause !== 'abandoned').length
              if (report.reinstalled.length > 0 || pending > 0) {
                console.warn(`dsh-market: ${String(report.reinstalled.length)} interrupted update(s) reinstalled, ${String(pending)} still pending`)
              }
            }, () => { startupRepair.finish() })
          }, PENDING_UPDATE_REPAIR_DELAY_MS)
          repairTimer.unref?.()
          return async () => {
            clearTimeout(repairTimer)
            if (!started) startupRepair.finish()
            const routesDisposed = disposeRoutes()
            restoreTrustedHosts()
            await Promise.all([routesDisposed, runtime.dispose()])
          }
        }, 'dsh-market: official Desktop routes and package operations')
        return
      }
      // The launcher's own package manager, when it publishes one. Registering
      // it here covers both the pnpm probe and every install spawn, since the
      // invocation's environment reaches both through spawnEnv (#653).
      setHostPackageManager(hostPackageManagerOf(profileContext))
      const useLaunchedDir = config?.profile === undefined && launched !== undefined
      const resolved: MarketConfig = {
        profile: config?.profile ?? launched?.name ?? argvProfile() ?? 'web',
        ...(useLaunchedDir ? { profileDirectory: launched.dir } : {}),
        origin: {
          profileSource: config?.profile !== undefined ? 'configured (cordis.yml)'
            : launched !== undefined ? 'launcher profileContext'
            : argvProfile() !== undefined ? '--profile flag'
            : 'default (no configured profile, no launcher profileContext, no --profile flag)',
          launcherAtStart: describeProfileContext(profileContext),
          launcherNow: () => describeProfileContext(ctx.get('profileContext')),
        },
        // Left UNDEFINED when unconfigured, deliberately: `?? true` here
        // would turn "the operator said nothing" into "the operator said
        // yes", and restartAllowed() could no longer tell them apart — which
        // is exactly the distinction supervisor detection needs (#229).
        allowRestart: valueOf(config?.allowRestart),
        maxSnapshots: valueOf(config?.maxSnapshots),
        // Build-time environment (#336); undefined means "inherit", and the
        // settings wiring below is what makes it editable at runtime.
        buildEnv: config?.buildEnv,
      }
      // Web settings may control restart; Desktop only registers the card's
      // namespace below. Both no-op on a host without a settings service.
      installMarketSettings(ctx, resolved)
      host.effect(() => {
        const restoreTrustedHosts = useTrustedHosts(ctx)
        const disposeRoutes = mountMarketRoutes(host, resolved, undefined, agentsLookupOf(ctx))
        return () => {
          const routesDisposed = disposeRoutes()
          restoreTrustedHosts()
          return routesDisposed
        }
      }, 'dsh-market: http routes')
      return
    }

    // Desktop's supported cross-environment contract guarantees that
    // desktopProfiles exists before Loader entries mount, and prescribes this
    // presence check plus a nested desktopPnpm injection:
    // https://github.com/anywhere-labs/deepseek-harness-desktop/blob/4f68147091e585aaa1d815f99d30a657b3842d7c/dsh-plugin-desktop/docs/plugin-services.md#L190-L243
    // Ordinary DSH keeps the existing CLI path above.
    hostCtx.inject(['desktopPnpm'], (desktopCtx: Context) => {
      const current = desktopProfiles.current
      const service = (desktopCtx as unknown as { desktopPnpm: DesktopPnpmLike }).desktopPnpm
      const runtime = createDesktopPluginRuntime(service, current.dir)
      const resolved: MarketConfig = {
        profile: current.name,
        profileDirectory: current.dir,
        origin: {
          profileSource: 'desktop shell (desktopProfiles)',
          launcherAtStart: describeProfileContext(ctx.get('profileContext')),
          launcherNow: () => describeProfileContext(ctx.get('profileContext')),
        },
        // The shell owns the window and the process lifecycle here; the
        // capability bits report that, and an explicit profile directory no
        // longer implies it (#639).
        desktopHost: true,
        // A shell that cannot be asked to replay still replays on its own,
        // shortly after the install lands (#814): wait for it and adopt.
        ...(desktopProfiles.pluginActivation === undefined ? { hostReplayWaitMs: 8000 } : {}),
        // Relaunching a raw Electron process would bypass Desktop's launcher
        // lifecycle. The shell remains responsible for restart in this mode.
        allowRestart: false,
        maxSnapshots: valueOf(config?.maxSnapshots),
        // The operator's pinned build environment applies in Desktop mode
        // too: Desktop's packaged pnpm still runs plugin build scripts.
        buildEnv: config?.buildEnv,
      }
      const desktopHost = desktopCtx as unknown as MarketEffectHost
      installDesktopMarketSettings(desktopCtx)
      desktopHost.effect(() => {
        // Same authority source as the other two branches (#960): this is the
        // branch Desktop actually takes, and without it the fence only ever
        // accepted loopback — every mutating route answered 403 untrusted
        // origin on a LAN, Tailscale or hostname deployment the host itself
        // had declared.
        const restoreTrustedHosts = useTrustedHosts(ctx)
        // The host that publishes `desktopProfiles` is the one that may own
        // activation (#551): hand it the bridge it published, if any, so the
        // market can ask for a replay instead of mounting a second entry.
        const disposeRoutes = mountMarketRoutes(host, resolved, runtime, agentsLookupOf(ctx), desktopProfiles.pluginActivation)
        return async () => {
          const routesDisposed = disposeRoutes()
          restoreTrustedHosts()
          await Promise.all([routesDisposed, runtime.dispose()])
        }
      }, 'dsh-market: Desktop http routes and package operations')
    })
  })

  // The user's own model, for `/find-plugin` and the market's AI search. Both
  // services are read at call time: a host without them answers "no model".
  setModelAccess({
    llm: () => ctx.get('llm') as LlmLike | undefined,
    defaultSelection: () => {
      const config = ctx.get('agentDefaultModel') as { currentSelection(): ModelSelectionLike } | undefined
      try { return config?.currentSelection() } catch { return undefined }
    },
  })

  // Native DSH Action Cards (0.2.2+ / 0.2.3-alpha): lets the assistant offer a
  // clickable community-plugin install card below answers with persistent
  // decision state. Optional nested inject so older hosts ignore it silently.
  ctx.inject(['actionCards'], (cardsCtx: Context) => {
    const actionCards = (cardsCtx as unknown as { actionCards?: ActionCardsServiceLike }).actionCards
    if (typeof actionCards?.register !== 'function') return
    ;(cardsCtx as unknown as MarketEffectHost).effect(
      () => registerMarketActionCards(actionCards, { loadRegistry: () => loadRegistry() }),
      'dsh-market: action cards',
    )
    cardsCtx.inject(['skills'], (skillsCtx: Context) => {
      const skills = (skillsCtx as unknown as { skills?: SkillsServiceLike }).skills
      if (skills === undefined) return
      ;(skillsCtx as unknown as MarketEffectHost).effect(
        () => registerMarketActionCardSkill(actionCards, skills),
        'dsh-market: action card skill',
      )
    })
  })

  // `/find-plugin` in the chat. Only hosts that ship the command registry
  // (dsh-commands) offer it; on an older host this never runs and nothing
  // else depends on it. `findPluginCommand: false` opts out of it entirely,
  // for operators who keep the slash menu short; the market's own AI search is
  // unaffected.
  if (valueOf(config?.findPluginCommand) === false) return
  ctx.inject(['commands'], (commandsCtx: Context) => {
    const commands = (commandsCtx as unknown as { commands: CommandsServiceLike }).commands
    ;(commandsCtx as unknown as MarketEffectHost).effect(
      () => registerFindPlugin(commands, () => loadRegistry(), modelAccess()),
      'dsh-market: /find-plugin command',
    )
  })
}
