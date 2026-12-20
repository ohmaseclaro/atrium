# @atriumjs/worker

## 0.4.0

### Minor Changes

- 7549c65: The demo now targets GitHub instead of X. `enableDemoComposeRoutes` is replaced by `enableGitHubDemoRoutes` (`POST /sessions/:id/github/whoami` and `/github/star`), the worker's `enableXDemoCompose` / `ATRIUM_X_DEMO_COMPOSE` by `enableGitHubDemo` / `ATRIUM_GITHUB_DEMO`, and `XComposeError` by `GitHubDemoError`. When a session ends server-side the worker now sends `bye` with the reason and closes the stream, `/healthz` returns 503 when the X display is down, and `<RemoteBrowser>` stops retrying when the host answers 4403.
- bca4061: Native `<select>` lists open in the viewer (new `select_open` and `select_choose` messages), since the screencast never shows them. The viewer reconnects as soon as the network or the tab comes back, drops a connection that has gone silent, and offers Reconnect after it gives up; a viewer that reconnects gets a fresh frame. The phone keyboard keeps a filler character so Backspace, dictation and autofill reach the page, and typed characters arrive as key presses. Copy from the remote browser works in Safari. Passkey requests are turned away on the page a session starts on too. A second connection to a session that is still starting joins it instead of launching another browser.
- f7e279e: Phones can type into the remote page and get a page their size.
  - The viewer puts a hidden text field over the stream. On touch screens the worker reports where the page's text fields are (`watch_editables` / `editables`), and a tap on one focuses the hidden field inside the tap, so the phone opens its keyboard. Text goes out as `insertText`, Enter and Backspace as key presses, and a password field gets the secure keyboard.
  - `RemoteBrowser` has a `fitViewport` prop: the viewer sends its stream area as `resize` and the worker resizes every tab to it (clamped).
  - `POST /sessions` accepts `deviceScaleFactor` (1 to 3) so phone frames stay sharp.
  - The worker inserts only the final text of an IME composition, and runs viewer input in arrival order.

- 6eb4553: The worker now enforces `policies.urlAllowlist` inside the browser: a link, script, redirect or new tab that leaves the list gets a local "blocked" page instead of reaching the network (iframes are not checked). With a restrictive list, `POST /sessions` always bootstraps the worker so it receives the list. `urlAllowed` moved to `@atriumjs/protocol` and is still re-exported from `@atriumjs/core`.

  The worker no longer crashes when a session that opened a second tab ends.

  On touch screens the viewer turns a finger drag into a remote scroll and a tap into a click.

### Patch Changes

- c9919c3: Wheel input now carries the pointer position and the worker moves the remote pointer there first, so the element under the viewer's pointer scrolls instead of whatever was last clicked.
- Updated dependencies [bca4061]
- Updated dependencies [f7e279e]
- Updated dependencies [03a54e1]
- Updated dependencies [6eb4553]
  - @atriumjs/protocol@0.4.0

## 0.3.0

### Minor Changes

- 65e83e0: First public minor release of the Atrium remote-browser stack across all six packages. Run `pnpm exec changeset version` to bump every package to **0.3.0** and produce a changelog before tagging.

  ### Security
  - **Tenant-scoped session authorization** — every per-session HTTP route re-checks `Principal.tenantId` against the session's owner before returning state, cookies, control transfer, or termination. Cross-tenant lookups now 403/404.
  - **`publicBaseUrl` defense** — viewer WebSocket URLs and transport offers are derived from a configured `publicBaseUrl` (when present) instead of the request `Host` header. Removes a token-phishing path behind reverse proxies.
  - **Timing-safe credential compare** — `ATRIUM_WORKER_SECRET` and viewer-token comparisons go through `crypto.timingSafeEqual`.
  - **URL allowlist enforced on viewer-driven navigation** — `navigate` messages received over the viewer WebSocket and `POST /sessions/:id/stream/input` are validated against `policies.urlAllowlist` before relaying to the worker. Viewers can no longer bypass the allowlist via the WebSocket.

  ### Server engine (`@atriumjs/core`, `@atriumjs/express`)
  - `AtriumPolicies` enforcement is real: `maxConcurrentSessionsPerTenant` returns `429`; `sessionTtlMs` and `idleTtlMs` are enforced by an in-process janitor on `MemorySessionStore` (`createAtrium()` returns a `dispose()` to stop it cleanly); `defaultViewport` is injected into the worker bootstrap when no viewport is supplied.
  - Default `transports` is `["ws"]` (configurable via `policies.transports`). Multi-transport advertising removed because the worker has a single sink WebSocket per session.
  - SSE upstream WebSocket is closed on viewer disconnect (no more leaked Reader); 10s connect-phase timeout on upstream dials.
  - Express middleware now streams `text/event-stream` responses through `Readable.fromWeb` instead of buffering, so SSE delivers each event in real time.
  - `pollQueues` ownership moved into `MemorySessionStore` so they're cleaned up automatically on session delete.
  - Module-level `WebSocketServer({ noServer: true })` reused across upgrades.
  - New tests: `dispatch.test.ts`, `memory-session-store.test.ts`, `janitor.test.ts`, `streaming.test.ts`, `url-allowlist.test.ts`.

  ### Worker (`@atriumjs/worker`)
  - New WebSocket handlers for `navigate`, `request_control`, `release_control` so the React imperative API works end-to-end.
  - `playwright`, `playwright-extra`, and `puppeteer-extra-plugin-stealth` are now `peerDependencies` (required) so consumers control versions and avoid duplicate Playwright installs.

  ### React UI (`@atriumjs/react`)
  - Automatic reconnect with replay and 20s ping/pong heartbeat; intentional close is per-socket-tagged so a new socket's failure can never be misread as intentional.
  - Imperative handle: `reconnect`, `navigate`, `back`, `forward`, `reload`, `requestControl`, `releaseControl`.
  - IME composition forwarded as `t: "ime"`; `keydown`/`keyup` are gated on `isComposing` so CJK no longer double-fires.
  - Held modifiers flushed on `blur` / `visibilitychange` / `pointercancel` (no more stuck Cmd after Cmd-Tab).
  - Wheel deltas scaled to the remote viewport with `deltaMode` (line / page units) normalized per axis.
  - Right-click `contextmenu` is prevented on the canvas.
  - `cursor`, `favicon`, and `loading` server messages now drive UI: cursor mirrors to `canvas.style.cursor`, favicon renders next to URL bar and active tab, an animated loading bar appears at the top of the stage.
  - Server-authoritative control pill rendered inside the stream (independent of chrome preset) plus a screen-reader live region; both gated on `status === "live"` so pre-`hello` doesn't lie.
  - Tab strip a11y: roving tabindex, manual activation pattern, ArrowLeft/Right/Home/End move focus, Enter/Space activates, Delete closes.
  - Frame decode revokes `URL.createObjectURL` in `finally` and on `onerror`.
  - `onError` prop fires on parse failures, image-decode errors, clipboard failures, and reconnect exhaustion.
  - `sendWs` is fully typed against `ClientMessage`; `useRemoteBrowserSession` tuple memoized.
  - Added `react-dom` peer dependency.

  ### Packaging / CI
  - All six public packages now ship with `publishConfig.provenance: true`, an `./package.json` subpath export for bundlers that need it, and `prepublishOnly` hooks that build before publish.
  - Cross-platform `rimraf` replaces `rm -rf` in build scripts.
  - `npm-publish.yml` uses `changesets/action@v1` on tag push / release publish, with provenance-enabled fallback for manual `workflow_dispatch`.
  - Worker Dockerfile copies `pnpm-lock.yaml` and runs `pnpm install --frozen-lockfile`.
  - `@atriumjs/express` README and `.env.example` cleaned of stale `redis:` references.

### Patch Changes

- Updated dependencies [65e83e0]
  - @atriumjs/protocol@0.3.0
