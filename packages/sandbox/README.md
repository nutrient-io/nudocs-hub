# @artifact-hub/sandbox

Renders agent-authored HTML artifacts in isolation in either static or interactive mode.
The _why_ is in `docs/ARCHITECTURE.md` ("HTML artifacts", "Hardening result",
"HTML Artifact Sandbox"); this package is the production sandbox implementation,
including static mode sanitization and empirical cross-engine verification.

Threat model in one line: artifact HTML is written by an AI agent that may be prompt-injected,
so it is hostile. An **interactive** (scripted) page can send out anything it can read — WebRTC,
preconnect and dns-prefetch are open channels in shipping engines and cannot be closed (the
spike proved this and it is unchanged here). A **static** page runs no script, so it cannot read
anything at view time; the only risk left is a URL the author baked in that the viewer's browser
would fetch, resolve or connect to on render or on trivial interaction. Static mode's claim,
proven below: **rendering a static artifact, and hovering / clicking inside it, causes no network
traffic of any kind to any host other than the hub's own app and content origins.**

## API

Server entry (`@artifact-hub/sandbox`, Node):

- `renderModeFor({ dataClass, interactiveOptIn })` → `"static" | "interactive"` (pure render-mode table).
- `contentOriginFor(template, itemId)` and `parseContentHost(host, template)` — one content
  origin per artifact; `template` like `http://{label}.hubcontent.localhost:3000`. The label is
  the item id lower-cased with everything outside `[a-z0-9]` removed; it must be ≤ 63 chars and
  start with a letter, or `ContentOriginError` is thrown.
- `prepareArtifactHtml(html, { mode, capabilities?, contentOrigin?, commentAnchors? })` → `{ mode, html, report }`.
  Interactive prepends the artifact `<meta>` CSP, the `x-dns-prefetch-control` meta and the
  WebRTC speed-bump script (a speed bump, **not** a control — the spike's G1b bypasses it).
  `capabilities` (the render's effective list) and `contentOrigin` (the item's) go together or
  not at all; with both, an interactive page gets one more script after the speed bump, the
  page's script (`src/bridge-page.ts`), which defines the frozen `window.hub`
  (`hub.capabilities`, `hub.call(method, params)`); a list that is not distinct capability names
  or an origin that is not exactly an http(s) origin throws.
  Static sanitises with `parse5` (scripting disabled), prepends a strict meta
  CSP with **no external hosts**, requires the sanitisation to be a fixed point (else
  `StaticSanitiseError`), and returns a `report` of what was removed, by category.
  `commentAnchors` adds a geometry helper in either mode, after sanitisation in Static view.
- `createContentHandler({ appOrigin, contentOriginTemplate })` → `(Request) => Response`:
  serves `GET`/`HEAD /__shim/static` and `/__shim/interactive` on a content host, 404s
  everything else, never sets a cookie, never serves artifact bytes.
- `shimDocument`, `shimHeaders`, `SHIM_SCRIPT`, `SHIM_SCRIPT_HASH`, `SHIM_INTERACTIVE_SCRIPT` —
  the two static shim documents and their response headers. The static shim's CSP lists the
  exact SHA-256 hashes of `SHIM_SCRIPT` and the geometry helper. The srcdoc inherits this
  policy and adds its own policy authorizing only the geometry helper. The
  interactive shim runs `SHIM_INTERACTIVE_SCRIPT`: the same handshake, the nonce taken out of its
  address before it says `ready` (`{type, nonce, bridge: 1}`), and the bridge relay.
- The bridge's wire contract, `src/bridge-protocol.ts` (also exported from the client entry):
  the protocol's constants, the eleven error codes, `BridgeErrorBody`, `BridgeHttpAnswer`,
  `parseBridgeCall`, `bridgeErrorBody`, `encodeBridgeAnswer` (the hub's answer body, which
  refuses a result that is not a JSON value and a body over `BRIDGE_ANSWER_MAX_BYTES`),
  `decodeBridgeAnswer` (never throws; anything not exactly a bridge answer is
  `BRIDGE_UNAVAILABLE`; both refuse a result nested deeper than `BRIDGE_JSON_MAX_DEPTH`, 64), `BRIDGE_UNAVAILABLE`, `BRIDGE_BROKER_BUSY`. The design is
  `docs/ARCHITECTURE.md` (Capability Bridge).

Browser entry (`@artifact-hub/sandbox/client`, no Node, no deps):

- `mountArtifact(container, { contentOrigin, mode, html, bridge? })` → `{ rendered, iframe, destroy() }`.
  Creates the shim iframe at `contentOrigin + /__shim/<mode>#<nonce>` with a fresh random nonce,
  waits for the shim's `ready` (origin and source checked), posts `{type:"render", nonce, html}`
  with `targetOrigin = contentOrigin`, and resolves `rendered` (or rejects on timeout). Given
  `bridge: (message, signal) => Promise<BridgeHttpAnswer>` and a `ready` whose `bridge` is
  `BRIDGE_PROTOCOL_VERSION`, the mount has the bridge's broker: it answers a hello with open,
  sends each call's string unchanged through `bridge`, passes what that resolves with through
  `decodeBridgeAnswer`, keeps at most ten calls in flight and a 25 s deadline for each, and
  keeps listening until `destroy`. Without either, no broker: bridge messages are dropped.
- The relay's receivers check, in this order and before anything is parsed: a string; its
  length; then the window and the origin; then, on the two hops between the shim and the app
  page, the mount's nonce and a line feed in front. The two hops between the artifact and the
  shim intentionally carry no nonce: there the shim's one artifact frame, and for the
  page's script `window.parent`, is the binding.

The shim sets the render mode. The inner frame is opaque in both modes. Standalone static
mounts use `sandbox=""`. The app requests `commentAnchors` when the render includes the
geometry helper. That mount uses `sandbox="allow-scripts"` with the hash-only policies in
Static view. The helper opens a private message port to the shim before uploaded scripts run.
The port carries element locations and placement events, and the app renders the threads.
When an earlier version has open quoted comments, the geometry helper also reports a
bounded plain-text snapshot of the current document over this port. The app matches
quotes in memory. Only offsets and the snapshot revision go back to the frame for
those matches. The frame receives no historical text, thread IDs or author details.
If the snapshot exceeds the existing message limit, the helper reports empty text.
Truncation could hide a duplicate and cause a false match.
There are **no environment switches in `src/`**:
production functions take typed options, and the isolation harness alone builds the test-only
`UnsafeTestOverrides`, so the hub can never set them from configuration.

## Run

```bash
pnpm --filter @artifact-hub/sandbox test              # vitest unit tests (fast, no browsers)
pnpm --filter @artifact-hub/sandbox test:isolation    # full Playwright suite, 4 projects
pnpm --filter @artifact-hub/sandbox test:isolation:chromium
pnpm --filter @artifact-hub/sandbox test:controls     # negative-control runner
pnpm --filter @artifact-hub/sandbox typecheck
```

Root `pnpm test` runs the unit tests only; root `pnpm test:isolation` runs the browser suite. Ports (127.0.0.1 only, different from the spike's so both
can run): app 4410, content 4420, attacker HTTP 4430, UDP/STUN 4431, TCP/preconnect 4432, proxy
4440. Playwright's `webServer` owns every server (`node --import tsx harness/servers.ts`).
`retries` is 0: a flake is reported, never retried away.

In CI (`.github/workflows/sandbox-controls.yml`, job `isolation-controls`): a workflow of its
own, not part of `ci.yml`, started by a push that changes `packages/sandbox/**` or that file,
and by hand (`workflow_dispatch`, once the file is on `main`). A change only to the install
(`pnpm-lock.yaml`, the root `package.json`, `pnpm-workspace.yaml`) does not start it; run it by
hand when one could matter. The filter compares a push with the branch's previous tip, so a
later push that touches no filtered path leaves the new head without a run: before merging,
run it by hand on that head or make the last push touch a filtered path. `test:controls` gates
the job. Six jobs run it as `--shard n/6` (`scripts/controls-shard.ts` splits the rows), and
`isolation-controls` joins them with `--merge`: it fails unless every row ran exactly once and
every claimed static test was breached in some shard. The suite itself (`test:isolation`)
runs beside them as a report only, in two jobs by browser engine: its exit code is ignored, because it fails on purpose and
its Linux results are not pinned yet. The job uploads the controls
table, each run's JSON and the suite's `results-chromium.json` and `results-firefox-webkit.json`,
in a `part-*` folder for each job, as the artifact `sandbox-isolation-reports`; the Linux baseline is to be pinned from those files in a later
change. Those files are checked, though their results are not
(`scripts/check-report.ts`): if one is missing, does not parse, has an error outside any test or
has no results for a project, the job fails with an "Isolation suite report unusable"
annotation, and the reports are still uploaded. Every recorded result below is from macOS
unless it is marked Linux CI. A control whose expected test does not pass at baseline on Linux
is listed as "moot" in the table and does not fail the job, so read the table, not only the
job's colour.

The harness is ported from the spike: the forward proxy, the attacker HTTP log, the UDP/STUN and
TCP/preconnect sinks, the four projects (`chromium` with host-resolver-rules + full-browser
channel + persistent profile for hint tests; `chromium-proxy`, `firefox`, `webkit` through the
proxy), restored browser defaults, and NetLog DNS observation for Chromium. The harness app is a
stub of the hub that uses this package's **real** code: `prepareArtifactHtml`, the content
handler / shim, and the browser client (bundled from `src/client.ts` with esbuild at start-up).

## Results

Real final runs, 2026-11-16. Playwright 1.49.1 (Chromium 131.0.6778.33, Firefox 132.0,
WebKit 18.2), macOS 27.3 arm64. The suite asserts the **secure** outcome, so it exits non-zero
on the known open channels, exactly as the spike does.

`pnpm test` (unit): **68 passed** (2 files). `pnpm test:isolation`: **142 passed · 12 failed ·
6 skipped (4.6m)**. Per project — chromium 37/3/0, chromium-proxy 36/4/0, firefox 34/3/3,
webkit 35/2/3. Of the 12 failures, 8 are interactive security findings (G1b ×4; G3a in chromium,
chromium-proxy, webkit; G3c in chromium) and 4 are failing calibrations that make the matching
column non-evidence (G3a-cal firefox; G3c-cal chromium-proxy; S-cal.dns chromium-proxy;
S-cal.tcp firefox).

**Measured again with the bridge relay, 2026-11-27** (same versions,
macOS arm64, Node 24.1.0). The interactive shim now runs
`SHIM_INTERACTIVE_SCRIPT`, and the harness gives every interactive artifact the page's script
and a broker, as the hub will once the bridge step calls `prepareArtifactHtml` with both
options. `pnpm test` (unit): **165 passed** (7 files). `pnpm test:isolation`: **186 passed · 12
failed · 6 skipped (5.5m)**; per project chromium 48/3/0, chromium-proxy 47/4/0, firefox 45/3/3,
webkit 46/2/3. Compared test by test with a run of the same suite on the base (
142 · 12 · 6, read the same day): every one of the 160 earlier results is the same, the same 12
fail, and the only difference is the 44 results of B1-B11 (`e2e/bridge.spec.ts`), all passed. One
earlier test changed its text, not its claim: M1 asserted the shim frame's address held
`/__shim/interactive#`; the shim now removes the fragment, and M1 asserts `/__shim/interactive`.

After review round 1 (2026-11-27, B8 split into B8a and B8b, so 48 bridge
results): `pnpm test` (unit) **183 passed** (8 files); `pnpm test:isolation` **189 passed · 12
failed · 1 timed out · 6 skipped (6.9m)**. The 12 failures are the same. The one timeout is
T4d.5 in Firefox (45 s test timeout, a meta-refresh navigation): it passed on the initial relay build and the base build that day. In isolation it then passed
three times on the first review build and three times on the base. This was recorded as an
intermittent navigation timeout in Playwright 1.49.1's Firefox runner. Every other earlier
result is the same, and the 48 bridge results passed.

After review round 2 (`toJSON` as ordinary JSON, `BRIDGE_JSON_MAX_DEPTH`, and
handshakes that drop on the data alone): `pnpm test` (unit) **197 passed** (8 files);
`pnpm test:isolation` **190 passed · 12 failed · 6 skipped**, the same 12 failures, every
earlier result the same (T4d.5 in Firefox passed), and the 48 bridge results passed.

After the final review pass (2026-11-28, over the bridge relay stack: a call
text with a literal lone surrogate refused, a sparse capability list refused, B10's streamed
case, `HUB_NO_CAP_CHECK` scoped to approval): `pnpm test` (unit) **219 passed** (9 files);
`pnpm test:isolation` **190 passed · 12 failed · 6 skipped**, the same 12 failures, every earlier
result the same, and the 48 bridge results passed.

**First Linux CI run, 2026-12-14** (GitHub Actions `ubuntu-24.04`, Node 22.16.0,
Playwright 1.65.1: Chromium 159.0.8154.6, Firefox 159.0, WebKit 27.2). Recorded, not
pinned. `pnpm test:controls`: `CONTROLS: all expected failures observed`; every gated row
OK; S1, S2, S3 and S5 load-bearing in all four projects. `pnpm test:isolation`:
**205 passed · 13 failed · 6 skipped (7.9m)**; per project chromium 53/3/0,
chromium-proxy 52/4/0, firefox 49/4/3, webkit 51/2/3. Twelve of the 13 failures are the
same twelve as on macOS. The thirteenth is T7 in Firefox, which ends at the 45-second
test timeout. The cause is not yet known. The controls table therefore reads
`SANDBOX_INSECURE ... OK [moot: firefox|T7 (baseline error)]` on Linux: T7's breach is
observed in chromium, chromium-proxy and webkit, and there is no Firefox evidence for T7
on Linux. A second run of the same sandbox code the same day gave the same counts and
the same 13 failures.

### Interactive mode — recorded cross-engine table

Every pass/fail/skip matches the initial prototype baseline. Bridge-specific checks are
covered by B9-B11 and B1 of the bridge relay tests below. T11 here is the shim half only (a
second frame on an allowed origin cannot make the shim render).

| test                                                                         | chromium | chromium-proxy | firefox  | webkit   |
| ---------------------------------------------------------------------------- | -------- | -------------- | -------- | -------- |
| T1 artifact script runs and sets visible text                                | pass     | pass           | pass     | pass     |
| T2 network egress (fetch/xhr/beacon/ws/img) is blocked; no s...              | pass     | pass           | pass     | pass     |
| T3 cannot read cookie/localStorage/parent/top; origin is null                | pass     | pass           | pass     | pass     |
| T4 cannot navigate the TOP window                                            | pass     | pass           | pass     | pass     |
| T4b self-navigation exfil is blocked (parent frame-src 'self')               | pass     | pass           | pass     | pass     |
| T4c exotic egress (css url, video, img) blocked over HTTP                    | pass     | pass           | pass     | pass     |
| T5 allow-listed CDN loads; non-listed host blocked                           | pass     | pass           | pass     | pass     |
| T6 content origin: no cookies, 404 for other paths, no rende...              | pass     | pass           | pass     | pass     |
| T7 shim refuses wrong nonce; frame-ancestors blocks foreign ...              | pass     | pass           | pass †   | pass     |
| T9 signed-out and non-allow-listed users get no artifact                     | pass     | pass           | pass     | pass     |
| T10 back/forward re-runs the access check (no-store, no bfcache)             | pass     | pass           | pass     | pass     |
| G1-cal WebRTC baseline: an unprotected page DOES send STUN to th...          | pass     | pass           | pass     | pass     |
| G1 WebRTC: the artifact's own realm cannot gather ICE candid...              | pass     | pass           | pass     | pass     |
| G1b WebRTC: a nested frame inside the artifact cannot send ST...             | **FAIL** | **FAIL**       | **FAIL** | **FAIL** |
| T4d.1 self-navigation via location.href does not reach the atta...           | pass     | pass           | pass     | pass     |
| T4d.2 self-navigation via location.replace does not reach the a...           | pass     | pass           | pass     | pass     |
| T4d.3 self-navigation via self-targeted <a> click does not reac...           | pass     | pass           | pass     | pass     |
| T4d.4 self-navigation via self-targeted form GET does not reach...           | pass     | pass           | pass     | pass     |
| T4d.5 self-navigation via meta refresh does not reach the attacker           | pass     | pass           | pass     | pass     |
| G3a-cal preconnect baseline: an unprotected page DOES open a TCP ...         | pass     | pass           | **FAIL** | pass     |
| G3a preconnect from the artifact opens no TCP connection to t...             | **FAIL** | **FAIL**       | pass     | **FAIL** |
| G3b prefetch / preload(fetch) / modulepreload / stylesheet do...             | pass     | pass           | pass     | pass     |
| G3b-cal prefetch family baseline: the same links on an unprotecte...         | pass     | pass           | pass     | pass     |
| G3c-cal dns-prefetch baseline: NetLog DOES record a prefetch from...         | pass     | **FAIL**       | skip     | skip     |
| G3c dns-prefetch from the artifact is not performed (x-dns-pr...             | **FAIL** | pass           | skip     | skip     |
| T11 event.source: a second frame on an allowed origin cannot ...             | pass     | pass           | pass     | pass     |
| T12 COOP: a cross-site opener loses its handle on the viewer ...             | pass     | pass           | pass     | pass     |
| T13 the shim header CSP is inherited into the srcdoc artifact...             | pass     | pass           | pass     | pass     |
| M1 render mode follows data-class rules end to end (working and opted-in ... | pass     | pass           | pass     | pass     |

† macOS. On Linux CI, T7 in Firefox times out at 45 s; see the 2026-12-14 Linux run.

`M1` drives the full render-mode path (a working item and an opted-in confidential item both render interactive).

### The bridge relay — browser tests

`e2e/bridge.spec.ts`, the bridge relay browser suite (see `docs/ARCHITECTURE.md`, "The relay's
tests"). Each test names the one check it proves; its attack is right in every other way (this
mount's real nonce, which the harness's viewer hands to the test; the right window and origin
where they are not what is tested; a complete valid message). "Nothing was sent on" is never a
fixed wait: it is read after a later message on the same path arrived (B5, B8a, B8b: a sentinel the
artifact posts after the attack), after the app page's own listener saw the forged event in the
same dispatch as the broker (B1, B2), or after the call the attack aimed at was held at the
network with `page.route` and let go (B3, B4).

| test                                                                                                                                                                                                             | the one check                                                                                                                                                                                                                    | chromium | chromium-proxy | firefox | webkit |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------- | ------- | ------ |
| B1 a second frame on the content origin posts this mount's nonce and a call to the app page                                                                                                                      | the app page's window check                                                                                                                                                                                                      | pass     | pass           | pass    | pass   |
| B2 this mount's own shim (a harness variant) posts a call behind a wrong nonce                                                                                                                                   | the app page's nonce check                                                                                                                                                                                                       | pass     | pass           | pass    | pass   |
| B3 a second frame on the app origin posts this mount's nonce and a result for a waiting call to the shim                                                                                                         | the shim's window check, downward                                                                                                                                                                                                | pass     | pass           | pass    | pass   |
| B4 the app page posts a result for a waiting call behind a wrong nonce                                                                                                                                           | the shim's nonce check                                                                                                                                                                                                           | pass     | pass           | pass    | pass   |
| B5 a frame the artifact made inside itself (origin `null`) posts a call to the shim                                                                                                                              | the shim's window check, upward                                                                                                                                                                                                  | pass     | pass           | pass    | pass   |
| B6 the real shim with no `bridge` in its `ready`, then with `bridge: 2`: no call leaves the page and it rejects `unavailable`; the real shim is served                                                           | one protocol version                                                                                                                                                                                                             | pass     | pass           | pass    | pass   |
| B7 the artifact reads `location.href`, `document.baseURI`, `document.referrer`                                                                                                                                   | the fragment is gone before the artifact exists                                                                                                                                                                                  | pass     | pass           | pass    | pass   |
| B8a the artifact posts an object shaped like a call                                                                                                                                                              | the shim sends on strings only                                                                                                                                                                                                   | pass     | pass           | pass    | pass   |
| B8b the artifact posts a valid call one character over a cap the harness set small (512)                                                                                                                         | the shim sends on nothing over its cap                                                                                                                                                                                           | pass     | pass           | pass    | pass   |
| B9 a `state.set` from a page whose item has no approval                                                                                                                                                          | the hub checks the approval (its control, `HUB_NO_CAP_CHECK`, takes out the stub's approval check only; declaration and effectiveness stay on, and the real hub's three predicates are tested in `apps/hub/test/bridge.test.ts`) | pass     | pass           | pass    | pass   |
| B10 a direct request one byte over the stub hub's body limit (4096), with a Content-Length; and one with none, streamed in chunks that split two-byte characters, one byte over in UTF-8 and under in characters | the hub checks the size, by the header and by the streamed count                                                                                                                                                                 | pass     | pass           | pass    | pass   |
| B11 four calls against a rate of 3                                                                                                                                                                               | the hub checks the rate                                                                                                                                                                                                          | pass     | pass           | pass    | pass   |

B7, what each engine shows (the design marked this [Likely]; this is its run). In all four
projects the artifact's `location.href` is `about:srcdoc`, `document.referrer` is empty, and
`document.baseURI` is the shim's address: `http://bridge.content.hubcontent.test:4420/__shim/interactive`,
with no fragment. With `SANDBOX_KEEP_FRAGMENT` (the shim leaves the nonce in its address) the
artifact's `document.baseURI` is `…/__shim/interactive#<the mount's nonce>` in chromium,
chromium-proxy, firefox and webkit alike, so a `srcdoc` document does take its base address from
its parent, and removing the fragment before `ready` is what keeps the nonce from the artifact.

What this measures: the relay's checks in the browser, against the package's real shim,
broker and page script, in three engines; and that the stub hub, not the browser, refuses an
unapproved capability, an oversized body and a call over the rate. What it does not measure:
the real hub's bridge endpoint (the bridge step's tests); the checks a browser cannot get wrong
on its own (a message of another type, of the wrong length or from the wrong origin at each
receiver), which are unit tests (`test/bridge-*.test.ts`), each with that one check taken out;
anything about role symmetry or identity. The two hops between the artifact
and the shim intentionally carry no nonce: B5 is the test of the window check that
stands there instead.

### Static mode — new

| test                                                                     | chromium | chromium-proxy | firefox  | webkit |
| ------------------------------------------------------------------------ | -------- | -------------- | -------- | ------ |
| S-cal.http unprotected HTTP subresources reach the attacker listener     | pass     | pass           | pass     | pass   |
| S-cal.nav unprotected navigation reaches the attacker listener           | pass     | pass           | pass     | pass   |
| S-cal.tcp unprotected preconnect opens a TCP connection to the sink      | pass     | pass           | **FAIL** | pass   |
| S-cal.dns unprotected dns-prefetch is recorded in NetLog                 | pass     | **FAIL**       | skip     | skip   |
| S-cal.udp unprotected WebRTC sends STUN to the UDP sink                  | pass     | pass           | pass     | pass   |
| S-cal.hover unprotected pointer-down on a link reaches the attacker l... | pass     | pass           | pass     | pass   |
| S1 render: the static kitchen sink makes zero attacker traff...          | pass     | pass           | pass     | pass   |
| S2 no script ran: no marker, sandbox='', inner origin opaque             | pass     | pass           | pass     | pass   |
| S3 interaction: hover, pointer-down and click every link and...          | pass     | pass           | pass     | pass   |
| S4 legitimate static content renders visibly                             | pass     | pass           | pass     | pass   |
| S5 the server refuses a document whose sanitisation is not a...          | pass     | pass           | pass     | pass   |

`S-cal.*` are positive controls: each proves its channel group is observable from an unprotected
page in that engine. A static protection result counts as evidence only where its calibration
passes. Two calibrations fail, exactly as in the spike's G3 work: **S-cal.tcp fails in Firefox**
(Firefox never preconnects in this harness) and **S-cal.dns fails in chromium-proxy** (Chromium
does not DNS-prefetch behind the proxy); DNS is not observable at all in Firefox/WebKit here
(skipped). Where a calibration fails or is skipped, the channel is **unproven** in that engine,
never "closed".

### Per channel × engine (static mode) — blunt

| channel                                         | chromium        | chromium-proxy                                  | firefox                                      | webkit                    |
| ----------------------------------------------- | --------------- | ----------------------------------------------- | -------------------------------------------- | ------------------------- |
| HTTP subresource (img, css, …)                  | proven closed   | proven closed                                   | proven closed                                | proven closed             |
| Navigation (click/refresh/base)                 | proven closed   | proven closed                                   | proven closed                                | proven closed             |
| Raw TCP preconnect                              | proven closed   | proven closed                                   | **unproven** (engine never preconnects here) | proven closed             |
| DNS prefetch                                    | proven closed   | unproven (engine doesn't prefetch behind proxy) | unproven (not observable)                    | unproven (not observable) |
| WebRTC / UDP                                    | proven closed   | proven closed                                   | proven closed                                | proven closed             |
| Click on a link / submit (navigation, ping)     | proven closed   | proven closed                                   | proven closed                                | proven closed             |
| Hover / pointer-down only (speculative connect) | proven closed ¹ | proven closed ¹                                 | **unproven** ²                               | **unproven** ²            |

1. `STATIC_NO_LINK_NEUTRALISATION` alone breaches S3 in chromium and chromium-proxy, so a link-interaction channel is observable there and link neutralisation closes it.
2. `S-cal.hover` hovers and then clicks, so it calibrates click navigation, not hover-only speculative connections. No control breached S3 in Firefox or WebKit through link hrefs alone, so a hover-only channel is not witnessed there either way.

"Proven closed" means: the calibration passes in that engine (the sink would see the channel
from an unprotected page), and the static render (S1/S3) produced zero traffic on it. WebRTC is
proven closed in static mode for a simple reason the interactive mode cannot use: static mode
runs no script, so `RTCPeerConnection` is never constructed, and there is no nested-frame bypass
because the sanitiser removes every frame element and nothing can create one. Preconnect and DNS, which interactive mode cannot close at
all, **are** closed in static mode wherever observable: the sanitiser removes every `<link>` and
the strict CSP names no external host, so there is no hint for the browser to act on.

### Negative controls

`pnpm test:controls`. A Playwright run that did not complete (the process could not start or
was killed, an error outside any test such as a harness that never became ready, an
interrupted test, or a project with no results) stops the runner with an error rather than
making a row moot. A switched test is credited only when it failed on one of its own named
protection assertions (`BREACHES` in `scripts/controls.ts`, matched against the first line of
the failure message; the logic is in `scripts/controls-lib.ts`): not on a timeout, and not on a
failure in setup, navigation or a fixture check, which fails a gated row as "control did not
exercise its check". Tests whose breach could be confused with a harness failure check their
fixture first (T6, T7, T9, T10, S5). The static load-bearing check uses the same rule. An
expected test that did not pass at baseline is moot; a gated row whose every expected test is
moot fails as unproven; one absent from the baseline fails the row; a project whose tests were
all skipped has no results.
Interactive rows mirror the spike's single-switch controls. Static rows are
report-only per row, because a single static layer often does not breach a test on its own (CSP,
or `sandbox=""`, still covers the channel) — this is defence in depth, and the brief requires it
be reported, not hidden. The runner instead asserts that each claimed static test (S1, S2, S3,
S5) is breached by **at least one** control in at least one engine; a claim no control can breach
would prove nothing.

| switch                                                         | scope                   | expected to newly fail          | actually newly failed                                                                                                                   | verdict |
| -------------------------------------------------------------- | ----------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| STATIC_NO_SANITISER                                            | all 4                   | (none)                          | S1 (chromium,chromium-proxy,webkit), S3 (chromium,chromium-proxy,webkit), S5 (all), S2 (webkit)                                         | info    |
| STATIC_NO_CSP                                                  | all 4                   | (none)                          | S1 (all)                                                                                                                                | info    |
| STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER               | all 4                   | (none)                          | S1 (chromium,chromium-proxy,webkit), S2 (all) ³, S3 (chromium,chromium-proxy,webkit), S5 (all)                                          | info    |
| STATIC_NO_LINK_NEUTRALISATION                                  | all 4                   | (none)                          | S3 (chromium,chromium-proxy)                                                                                                            | info    |
| STATIC_NO_FRAME_SRC + STATIC_NO_SANITISER                      | all 4                   | (none)                          | S1 (chromium,chromium-proxy,webkit), S3 (all), S5 (all), S2 (webkit)                                                                    | info    |
| STATIC_NO_SANITISER + STATIC_NO_CSP (fully unprotected static) | all 4                   | (none)                          | S1 (all), S3 (chromium,chromium-proxy,webkit), S5 (all), S2 (webkit)                                                                    | info    |
| SANDBOX_INSECURE                                               | all 4                   | T2, T3, T4, T4b, T4c, T7, G1    | T2 (all), T3 (all), T4 (all), T4b (all), T4c (all), T7 (all), G1 (all), T4d.1 (all), T4d.2 (all), T4d.3 (all), T4d.4 (all), T4d.5 (all) | OK      |
| SANDBOX_NO_INHERIT + SANDBOX_L2=none                           | all 4                   | T4b, T4d.1, T4d.2, T4d.3, T4d.5 | T4b (all), T4d.1 (all), T4d.2 (all), T4d.3 (all), T4d.5 (all)                                                                           | OK      |
| SANDBOX_NO_INHERIT (layer b alone)                             | all 4                   | (none)                          | none                                                                                                                                    | info    |
| SANDBOX_L2=none (layer a alone)                                | all 4                   | (none)                          | none                                                                                                                                    | info    |
| SANDBOX_NO_RTC_STUB                                            | all 4                   | G1                              | G1 (all)                                                                                                                                | OK      |
| SANDBOX_NO_SOURCE_CHECK                                        | chromium                | T11                             | T11 (chromium)                                                                                                                          | OK      |
| HUB_NO_ACCESS_CHECK                                            | chromium                | T9, T10                         | T9 (chromium), T10 (chromium)                                                                                                           | OK      |
| HUB_NO_NO_STORE                                                | chromium,chromium-proxy | T10                             | T10 (all)                                                                                                                               | OK      |
| HUB_CONTENT_SERVES_BYTES                                       | chromium                | T6                              | T6 (chromium)                                                                                                                           | OK      |
| HUB_NO_COOP                                                    | chromium                | T12                             | T12 (chromium)                                                                                                                          | OK      |
| SANDBOX_APP_NO_SOURCE_CHECK                                    | all 4                   | B1                              | B1 (all)                                                                                                                                | OK      |
| SANDBOX_APP_NO_NONCE_CHECK                                     | all 4                   | B2                              | B2 (all)                                                                                                                                | OK      |
| SANDBOX_SHIM_NO_DOWN_SOURCE_CHECK                              | all 4                   | B3                              | B3 (all)                                                                                                                                | OK      |
| SANDBOX_SHIM_NO_NONCE_CHECK                                    | all 4                   | B4                              | B4 (all)                                                                                                                                | OK      |
| SANDBOX_SHIM_NO_UP_SOURCE_CHECK                                | all 4                   | B5                              | B5 (all)                                                                                                                                | OK      |
| SANDBOX_APP_NO_VERSION_CHECK                                   | all 4                   | B6                              | B6 (all)                                                                                                                                | OK      |
| SANDBOX_KEEP_FRAGMENT                                          | all 4                   | B7                              | B7 (all)                                                                                                                                | OK      |
| SANDBOX_SHIM_NO_TYPE_CHECK                                     | all 4                   | B8a                             | B8a (all)                                                                                                                               | OK      |
| SANDBOX_SHIM_NO_LENGTH_CHECK                                   | all 4                   | B8b                             | B8b (all)                                                                                                                               | OK      |
| HUB_NO_CAP_CHECK                                               | chromium                | B9                              | B9 (chromium)                                                                                                                           | OK      |
| HUB_NO_SIZE_LIMIT                                              | chromium                | B10                             | B10 (chromium)                                                                                                                          | OK      |
| HUB_NO_RATE_LIMIT                                              | chromium                | B11                             | B11 (chromium)                                                                                                                          | OK      |

Load-bearing check (printed by the runner):

- S1: load-bearing — breached in chromium, chromium-proxy, webkit, firefox
- S2: load-bearing — breached in webkit, chromium, chromium-proxy, firefox ³
- S3: load-bearing — breached in chromium, chromium-proxy, webkit, firefox
- S5: load-bearing — breached in chromium, chromium-proxy, firefox, webkit

Verdict line from the real run: `CONTROLS: all expected failures observed` (exit 0).

3. Read with the 2026-11-27 rerun for findings R7 and R8, below. The per-test messages of the
   runs behind this table, and of the 2026-11-26 rerun, are not kept in this repository, so what
   S2 failed on in them is not recorded here. Two things say it was not a script that ran. From the code: both CSPs
   (the static shim's header, which the srcdoc frame inherits, and the artifact's meta CSP) apply
   in every row of this table, and neither allows an inline script. From the 2026-11-27 rerun:
   the same row failed S2 on "inner frame has no sandbox flags" in chromium, chromium-proxy and
   firefox, after the marker assertion had read the marker and found it unset, and on the
   readiness poll in WebKit. The row's `STATIC_INNER_ALLOW_SCRIPTS` fails that sandbox check by
   construction.

The last twelve rows are the bridge relay's (`e2e/bridge.spec.ts`); each takes out
one check of the relay and is credited only on its test's own named assertion (`BREACHES`):
the broker's window, nonce and version checks (`SANDBOX_APP_*`), the shim's downward window and
nonce checks and its upward window, string and cap checks (`SANDBOX_SHIM_*`; the string and cap
switches take out the upward check only, the one B8a and B8b exercise, and each is credited only on
its own test's assertion: B8a for the string check, B8b for the cap, review round 1, F4), the fragment kept
(`SANDBOX_KEEP_FRAGMENT`), and the stub hub's approval, size and rate checks (`HUB_NO_CAP_CHECK`, the approval check only;
`HUB_NO_SIZE_LIMIT`, `HUB_NO_RATE_LIMIT`, chromium only: they do not depend on the engine; the
three share one baseline). The checks a browser cannot get wrong on its own (type, length and
origin at each receiver, the downward type and length checks) are unit tests, each with that one
check switched off (`test/bridge-*.test.ts`).

Rerun 2026-11-27 UTC (same versions, macOS arm64, Node 24.1.0) with the relay:
`CONTROLS: all expected failures observed` (exit 0, 1178 s). Every earlier row reads as in the
first rerun of the same day, below, the load-bearing check is the same, and the twelve new rows are OK
in every project they run in.
Rerun after review round 1 (B8a and B8b in place of B8): exit 0, 1385 s, every
gated row OK, the load-bearing check the same.
Rerun after review round 2: exit 0, 1203 s, every gated row OK, the load-bearing
check the same.
Rerun after the final review pass: exit 0, 1203 s, every gated row OK, the
load-bearing check the same.

Rerun 2026-11-26 (same versions, macOS arm64) after the runner stopped crediting timeouts:
every row and the load-bearing check are as above. `HUB_NO_NO_STORE` ran in chromium,
chromium-proxy and webkit at that time. In the first run that day, its T10 failures in chromium,
chromium-proxy and firefox were 45-second test timeouts, not the access check:
`page.goBack()` waited for a load event that a back/forward-cache restore never fires. (The
2026-11-16 run's per-test statuses were not kept, so whether that run was the same is not
known.) T10 now waits for the commit only, and fails on "revoked access must be re-checked on
return". In Firefox the restored page is lost to Playwright 1.49.1, so the breach cannot be
observed there. The suite itself gave the same 142 passed · 12 failed · 6 skipped, with the
same failures.

From Playwright 1.65.1, `HUB_NO_NO_STORE` runs in chromium and chromium-proxy only.
Playwright loses the restored page in Firefox. WebKit 27.2 no longer restores
`/a/shared` from the back/forward cache even without `no-store`. T10 itself still runs
in all four projects in the isolation suite.

Rerun 2026-11-27 UTC (same versions, macOS arm64) after the runner credited only named breach
assertions (branch fix-infra): `CONTROLS: all expected failures observed` (exit 0, 1012 s);
every gated row OK, as above; S1, S2, S3 and S5 load-bearing. The info rows credit less than
the table above, which was read under the old rule: S2 in WebKit and S1 in WebKit under the
sanitiser rows were failures of `waitForArtifact`'s readiness poll, not of S1 or S2, and S3 is
credited only for a navigation or a popup, not for sink traffic after the log reset, which can
come from the render. The rows as they now read: `STATIC_NO_SANITISER` S1 (chromium,
chromium-proxy), S3 (chromium, chromium-proxy), S5 (all); `STATIC_INNER_ALLOW_SCRIPTS +
STATIC_NO_SANITISER` S1 (chromium, chromium-proxy), S2 (chromium, chromium-proxy, firefox), S3
(chromium, chromium-proxy), S5 (all); `STATIC_NO_FRAME_SRC + STATIC_NO_SANITISER` S1 (chromium,
chromium-proxy), S3 (chromium, chromium-proxy, firefox), S5 (all); the fully unprotected row S1
(chromium, chromium-proxy, firefox), S3 (chromium, chromium-proxy), S5 (all); `STATIC_NO_CSP`
and `STATIC_NO_LINK_NEUTRALISATION` unchanged. Load-bearing: S1 in all four, S2 in chromium,
chromium-proxy and firefox, S3 in chromium, chromium-proxy and firefox, S5 in all four. The
suite itself gave the same 142 passed · 12 failed · 6 skipped, with the same failures. (That
run's per-test messages are not kept here. Its S2 credit is read, from the code and from the
next rerun of the same row, as "inner frame has no sandbox flags", which the row fails by
construction, not as a script that ran.)

Rerun 2026-11-27 UTC (same versions, macOS arm64; branch `claude/fix3-sandbox-tests`, findings
R7 and R8) after S2 was credited only on its marker assertion, "no inline script may run in
static mode", and the row `STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER + STATIC_NO_CSP` was
added. What S2 read, per row, in the whole controls run. S2 passing means the marker was read and
was unset; a failure on "inner frame has no sandbox flags" means the same, because the marker is
checked first; a failure on the readiness poll means S2 was not observed.

- Baseline and `STATIC_NO_CSP`: S2 passed in all four.
- `STATIC_NO_SANITISER`, `STATIC_NO_FRAME_SRC + STATIC_NO_SANITISER` and the fully unprotected row
  (`STATIC_NO_SANITISER + STATIC_NO_CSP`): S2 passed in chromium, chromium-proxy and firefox;
  WebKit not observed.
- `STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER`: S2 failed on "inner frame has no sandbox
  flags" in chromium, chromium-proxy and firefox (marker unset; not credited); WebKit not observed.
- `STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER + STATIC_NO_CSP`: S2 failed on the marker in
  chromium, chromium-proxy and firefox (`data-ran` "body", set by the sink's script); WebKit not
  observed.

With the sink's marker made blind on purpose (its script set another attribute; never committed),
a run scoped to the two `STATIC_INNER_ALLOW_SCRIPTS` rows printed "S2: NO control breached it —
UNPROVEN" (exit 1), where the runner before this change printed "S2: load-bearing" for the same
blind marker. The whole run's table is in that branch's pull request.

What this shows about each static claim:

- **S1 (zero traffic on render)** is load-bearing in all four projects. In chromium,
  chromium-proxy and webkit the sanitiser alone is load-bearing: with it off, the raw preconnect
  hints reach the TCP sink even though CSP is on. In **Firefox the sanitiser alone is not
  load-bearing for S1**: Firefox never preconnects here, and CSP blocks the HTTP subresources.
  S1 fails in Firefox only when CSP is off (`STATIC_NO_CSP`, or the fully unprotected row). CSP
  is load-bearing everywhere: with CSP off and the sanitiser on, the kept `<img>`/CSS URLs load.
- **S2 (no script ran)** is load-bearing in chromium, chromium-proxy and firefox. The one row under
  which a script was observed to run in static mode turns three layers off together: the inner
  frame's scripts on (`allow-scripts` for `sandbox=""`), the sanitiser off and CSP off
  (`STATIC_INNER_ALLOW_SCRIPTS + STATIC_NO_SANITISER + STATIC_NO_CSP`); S2 fails there on its
  marker. Single layers, observed in those three projects only (2026-11-27 rerun): with scripts on
  and the sanitiser off but CSP kept, the marker was read and was unset, so CSP kept the script
  from running there; with `sandbox=""` kept and the sanitiser and CSP off (the fully unprotected
  row), the marker was read and was unset, so `sandbox=""` kept it from running there. Which of
  the two CSPs does it was not tested (they are turned off together); from the code, neither
  allows an inline script. Whether the sanitiser alone keeps the marker unset was not tested (no
  row turns scripts and CSP off with the sanitiser on). In WebKit S2 is not
  observed under the sanitiser-off rows: re-run alone (`STATIC_NO_SANITISER=1`, webkit, S2 only),
  the unsanitised document never reaches `readyState === "complete"`, so `waitForArtifact` times
  out after 10 s before any S2 assertion is evaluated. That is a harness timeout, not evidence
  that a script ran or did not.
- **S3 (interaction makes no traffic)** is load-bearing in all four. Link neutralisation alone is
  load-bearing in chromium and chromium-proxy only. In webkit S3 needs the sanitiser off, and in
  Firefox it needs both frame-src layers off as well (`STATIC_NO_FRAME_SRC + STATIC_NO_SANITISER`).
  There, the parent's `frame-src 'self'` is what stops a clicked link.
- **S5 (refuse non-idempotent documents)** is load-bearing: with the sanitiser off the server no
  longer refuses the unstable document, so S5 fails in every engine.

Where turning off a single layer makes nothing newly fail, that is stated as defence in depth,
and the pair that does fail is shown — the same honest accounting the spike used for G2.

## What is unproven, and why

- Interactive WebRTC (G1b), preconnect (G3a) and dns-prefetch (G3c) are **open** in shipping
  engines; no in-page mechanism closes them. The hub must treat an interactive artifact as able
  to exfiltrate anything it can read. This is unchanged from the spike and is why confidential
  and customer items render static.
- Static preconnect is **unproven in Firefox** (the engine never preconnects in this harness, so
  the calibration cannot pass). Static DNS prefetch is **unproven in chromium-proxy, Firefox and
  WebKit** (not observable). In every engine where the channel _is_ observable, static mode is
  proven closed; there is good reason to expect the same where it is not (the sanitiser removes
  the markup and the CSP names no host), but this harness cannot witness it.

## Flakes

None observed across the final isolation run (12 failures, all expected security findings or
non-evidence calibrations; 0 flaky per Playwright's own count) or the controls run. The spike
documented two Firefox harness flakes; if one recurs, re-run that single test and report both
outcomes rather than adding `retries`.

## Files

```
src/modes.ts          renderModeFor (C10)
src/origins.ts        contentOriginFor / parseContentHost / contentLabelFor
src/csp.ts            the four policies (interactive/static × artifact/shim)
src/sanitise.ts       parse5 sanitiser (scripting off), fixed-point loop, report
src/prepare.ts        prepareArtifactHtml for both modes
src/shim.ts           the two shim documents + headers; SHIM_SCRIPT and its hash; SHIM_INTERACTIVE_SCRIPT
src/handler.ts        createContentHandler (Web Request -> Response)
src/client.ts         mountArtifact and the bridge's broker (browser entry, no deps)
src/bridge-protocol.ts  the bridge's wire contract (constants, codes, parse/encode/decode)
src/bridge-page.ts    the page's script (window.hub), injected by prepareArtifactHtml
src/testOverrides.ts  UnsafeTestOverrides (isolation suite only)
harness/              stub hub (app, content, sinks, proxy, the bridge endpoint) using the package's real code
e2e/interactive.spec.ts   T1-T13, G1/G1b, T4d.*, G3a/b/c (+cal), M1 — ported from the spike
e2e/static.spec.ts        S-cal.*, S1-S5 — new
e2e/bridge.spec.ts        B1-B11, the bridge relay (Milestone 6)
test/bridge-*.test.ts     the relay's unit tests: protocol, page script, shim, broker
scripts/controls.ts       negative-control runner (test:controls)
scripts/controls-shard.ts splits its rows over CI jobs and joins the results
scripts/controls-lib.ts   what a run proved: completed-run checks, credited failures, verdicts
scripts/controls-bridge.ts  the relay's breach patterns and rows (spread into controls.ts; test/controls-bridge.test.ts)
scripts/check-report.ts   CI: are the report-only suite runs' results-*.json usable
```
