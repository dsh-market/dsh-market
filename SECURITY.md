# Security policy

## Reporting a vulnerability

**Please do not open a public issue for a security problem.** Use GitHub's
private vulnerability reporting instead:

<https://github.com/dsh-market/dsh-market/security/advisories/new>

That form is private between you and the maintainers, and it is the channel
this project checks. A public issue is fine for anything that is not a
security problem — an ordinary bug, a crash, a wrong message.

If the private form is unavailable to you, say so in an issue **without the
details** (no request paths, no payloads, no reproducer) and we will find
another channel first.

## What this project is, and what that means for severity

`dshmarket` is a plugin market that runs *inside* DeepSeek Harness. It is not
a standalone service:

- It holds **no credentials of its own** — no GitHub token, no account. Gist
  backups use a token the user pastes in per action, and nothing is stored.
  The one exception is opt-in: if the user turns on "Remember password" for
  WebDAV backup (off by default), that password is kept in
  `<DSH_HOME>/dsh-market/webdav.json` with mode 0600 — the host offers
  plugins no secret store. It lives outside the profile, so exported backups
  never contain it; it is never kept in browser storage, never logged, and is
  only used for the exact URL and username it was saved for. Turning the
  option off deletes the file. Anything running as the same OS user can read
  it, which is why it is not the default.
- Its HTTP routes are registered with the host's web server and are meant to
  be reachable only where the host is reachable. It does not implement its
  own login.
- It runs shell commands (`pnpm`, `dsh plugin`, `git`) against the user's own
  profile, by design — that is what installing a plugin is.

The most useful reports are about the boundaries: a request that reaches a
mutating route without the host authenticating it; a plugin install that
reads or writes outside the profile it was pointed at; a place where a
plugin's own metadata (its name, its manifest, a URL in its spec) is trusted
for something it should not be.

## Anonymous usage count

The market sends one anonymous count a day. It is on by default and can be
turned off. It is sent from the Node side of the plugin, never from the
browser, and never carries a path, a plugin list, a hostname or a username.

- **Fields**, five, as JSON: `id` (a random 128-bit hex string made on
  first use and kept in `<DSH_HOME>/dsh-market/telemetry.json`), `v` (market
  version), `hv` (DSH version, or null), `kind` (`desktop` or `web`) and
  `region` (the download region, `global` or `china`). On a day the user
  opens the market page, one more post carries the same five plus
  `opened: true`: only that the page was opened, never which tab, search,
  plugin or how long.
- **Endpoint**: `POST https://t.dshmarket.com/v1/ping`, at most once per UTC
  day per install for the count and once more for `opened`, with a 10 second timeout. A failure is not retried before
  the next scheduled check and never surfaces as an error.
- **Retention**: raw daily ping rows older than 60 days are deleted. We do not
  store the sender's IP address.
  For the maintainers' private dashboard, each install id also keeps its
  first day seen and first day the market was opened (to count new users and
  how many come back); that row is deleted once it is over 400 days old with
  no recent ping. Everything else is daily totals with no id.
- **Turn it off**: the "Anonymous usage count" switch in the market's card
  under Settings, which takes effect immediately and deletes nothing else; or
  set `DSH_MARKET_TELEMETRY=0` or `DO_NOT_TRACK=1` in the environment. It is
  also never sent when `CI` is set or under test runs.

## Remote sponsor list updates

The market periodically fetches a signed sponsor list snapshot from the Node
side in the background so sponsor changes do not require a full plugin release:

- **Endpoints**: first `dsh-market-sponsors` on the active npm registry
  (`https://registry.npmjs.org` globally, or
  `https://mirrors.cloud.tencent.com/npm` in the China region; overridden by
  `DSHM_NPM_MIRROR` or enterprise `policy.json` `mirrors.npm`), falling back to
  `https://dshmarket.com/sponsors-market.json` and
  `https://dshmarket.com/sponsors-market.json.sig`.
- **Request properties**: `GET` only, no cookies, no `.npmrc` `Authorization`
  headers, no query parameters or user identifiers, and a fixed
  `User-Agent: dsh-market`. Uses `If-None-Match` (`ETag`) when a cached copy
  exists.
- **Schedule**: once 30 seconds after host startup, then every 6 hours, plus
  a check on market open if the local cache is older than 30 minutes (running
  in parallel with the catalog request under a 300 ms first-paint budget; if
  the refresh finishes later, the browser makes one silent local follow-up to
  `GET /dsh-market/sponsors` and smoothly updates the top-right sponsor bar at
  a safe moment, while "Recently added" updates on the next open).
- **Verification & local bucketing**: every payload is verified offline against
  built-in Ed25519 public keys with strict schema and anti-rollback checks, and
  cached at `<DSH_HOME>/dsh-market/sponsors-cache/v1.json`. Gradual rollout
  bucketing uses a local-only random seed in
  `<DSH_HOME>/dsh-market/sponsors-rollout.json` (mode `0600`, independent of
  `telemetry.json`); the seed and bucket are computed strictly on this machine
  and are never sent over the network or returned in any HTTP response.
- **Local-only render fault reporting**: if the sponsor bar hits an unexpected
  UI error, the browser sends a same-origin `POST /dsh-market/sponsors/fault`
  to the local host only to pause remote sponsor updates for 24 hours; nothing
  is sent externally.
- **Turn it off**: set `DSH_MARKET_SPONSORS=0` in the environment to stay on
  the built-in snapshot, or set `sponsors: false` in `policy.json` to disable
  sponsor display and all sponsor requests completely. Remote sponsor fetches
  are also automatically disabled when `policy.publicCatalog` is `false`, when
  `policy.mirrors.catalog` is set, when running in offline/private-only catalog
  mode, when `DSHM_REGISTRY_URL` is set, or when `DSH_MARKET_SPONSORS_FILE` is
  set.

## Sponsored carousel click pings

When you click a sponsored plugin card in the **Recently added** strip
(its title/description, **Install**, or GitHub icon), the browser sends a
background `GET` request (`credentials: 'omit'`, `referrerPolicy: 'no-referrer'`,
`mode: 'no-cors'`) to that sponsor's own carousel tracking URL
(`trackSponsoredCarouselClick`). It is triggered only by an explicit click on a
sponsored tile — never on page load, hover, or scroll — and carries no
credentials, cookies, or personal identifiers (trial and standard lists may use
different group-level `utm_content` tags such as `canary` or `stable`, which
identify only the list variant and never an individual user). Because the
request goes directly from the browser to the sponsor's endpoint, the sponsor
will see the request's source IP address. When an organization sets
`sponsors: false` in `policy.json`, sponsored tiles and click pings are both
disabled.

## AI search, `/find-plugin`, AI recommendations and update review

Each of these optional features calls the model **you** configured in DSH,
through DSH's own model service, with your API key; the market runs no model
and has no server of its own in this path. For AI search, `/find-plugin` and
AI recommendations, what goes to that model: your request, and short catalog
entries (name, author, npm package name when available, categories, description,
download and star counts) for the candidates.

Your installed and favorited plugins (names and descriptions) are added only
in two cases: when you click *Let AI guess what you'd like*, for that one
call, or after you click *Allow* under an AI result, which keeps the choice in
`<DSH_HOME>/dsh-market/ai-consent.json` until you click *Stop* under a later
result. Nothing of this runs on its own: AI search runs on Enter with its
switch on, `/find-plugin` when you send it, recommendations when you click.

### Model review of an update

The optional **Ask a model to review** button in the What changed dialog sends
only when you click it. Each click is consent for that one call; it neither
reads nor stores the AI recommendation consent. The call contains the plugin
name, the installed and target versions, the output language, fixed
instructions, and the readable release notes or commit messages (with short
commit hashes) for the offered update range. A release held back as newer than
the offered target is not sent. It does not send profile paths, other plugins,
favorites, your personal plugin notes, credentials or your identity. The update
text comes from outside the market and is passed as untrusted data; the prompt
tells the model to ignore instructions inside it and to answer in a fixed JSON
shape, and an answer that does not match is rejected rather than guessed. The
model has no tools in this path. A successful answer may be kept in process
memory for up to an hour for an identical request; failures and timeouts are
not kept. This review is read-only advice from the notes, not a compatibility
check or a guarantee of safety, and it never installs, updates or changes what
may be installed.

## Private catalogs and the policy file

An organization can add catalogs and set a read-only policy file
([ENTERPRISE.md](ENTERPRISE.md)). This does not widen what a web page can do:
the install route still accepts only entries from catalogs the server itself
loaded (the union of the public catalog, policy catalogs and the user's own),
filtered by the policy's `allow`; a source sent in a request body is never
installed. Adding or removing a catalog requires a same-origin request.
Catalog `headers` (with `${ENV}` expanded at request time) and `.npmrc`
credentials are used only for requests to their own host, and are masked in
logs and exported logs and never sent to the browser. An offline bundle is
unpacked only after every member passes a layout check (no `..`, absolute
paths, links or devices; only `plugins.json` and `tarballs/*.tgz`; size and
count caps), and its install paths resolve on the server, inside the bundle.
A policy file that is not valid JSON pauses all installs rather than being
read as no policy.

## Supported versions

The latest published version on npm is the one that gets fixes. There are no
maintained back-branches.
