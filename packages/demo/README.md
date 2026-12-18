# @atriumjs/demo

End-to-end demo for the Atrium monorepo. It wires **everything shipped today** together with the **same defaults** as the root [`README.md`](../../README.md):

| Piece                | How the demo uses it                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@atriumjs/express`  | `atrium()` on `/atrium` with in-memory sessions, `authorize` demo principal, **dial** relay to the worker                                        |
| `@atriumjs/react`    | `<RemoteBrowser />` after `POST /atrium/sessions` (demo uses **`chrome="full"`** + optional status line; see [React README](../react/README.md)) |
| `@atriumjs/protocol` | Imported in the client bundle for shared types (wire messages match these shapes)                                                                |
| `@atriumjs/worker`   | Started alongside the UI by `pnpm dev` (waits for `http://127.0.0.1:7070`)                                                                       |
| `@atriumjs/cli`      | Mentioned in the footer; run `pnpm --filter @atriumjs/cli exec atrium doctor` from repo root                                                     |

## Defaults (no `.env` required)

| Variable                  | Default                                                                                                                                                                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ATRIUM_WORKER_SECRET`    | `dev-secret-change-me`                                                                                                                                                                                                                  |
| `ATRIUM_WORKER_DIAL_BASE` | `ws://127.0.0.1:7070`                                                                                                                                                                                                                   |
| `PORT` (demo web + API)   | `3333`                                                                                                                                                                                                                                  |
| Worker port               | **`pnpm dev`** picks a **free port** if `ATRIUM_WORKER_PORT` is unset, and sets `ATRIUM_WORKER_DIAL_BASE` to match. Override with `ATRIUM_WORKER_PORT=7070` (and optional `ATRIUM_WORKER_DIAL_BASE`). `dev:web` waits on the same port. |

## Run

From the **repository root**:

```bash
pnpm install
pnpm build
pnpm demo
```

Then open [http://127.0.0.1:3333](http://127.0.0.1:3333) and click **Start the demo**. The demo opens GitHub's sign-in page in a fullscreen remote browser and hands control to you; after you sign in (including any verification code or 2FA), the agent takes over the same session and shows a read-only **Logged in as** card. Starring the repo is optional and only happens on an explicit click.

### GitHub workflow

The demo UI has one primary button: **Start the demo**. It bootstraps `https://github.com/login`, grants human control automatically, and keeps a floating **I'm signed in, show who I am** button visible. That button returns control to automation and calls `POST /atrium/sessions/:id/github/whoami`: the worker reads the signed-in user from the live page and opens their private repository list to count it, all read-only. An optional **Star ohmaseclaro/atrium** button calls `POST /atrium/sessions/:id/github/star`. Both routes need `enableGitHubDemoRoutes: true` on the API and `ATRIUM_GITHUB_DEMO=1` on the worker. The worker is **headed by default**; optionally use the system **Chrome** channel:

```bash
ATRIUM_CHROMIUM_CHANNEL=chrome pnpm --filter @atriumjs/worker start
```

On Linux without a monitor, run the worker with **Xvfb**, e.g. `xvfb-run -a pnpm --filter @atriumjs/worker start`, or use the repo **Docker** worker image (uses `xvfb-run` in `CMD`).

The worker enables **`playwright-extra` + `puppeteer-extra-plugin-stealth`** and desktop-like viewport / UA / locale / timezone by default (see root **README**; set `ATRIUM_STEALTH=0` to disable the plugin).

Chromium must be installed for the worker once:

```bash
pnpm exec playwright install chromium
```

For a UI-only dev server (you already started the worker yourself):

```bash
pnpm --filter @atriumjs/demo dev:ui-only
```

## Lint and tests

From the repo root, `pnpm lint` and `pnpm test` cover this package too (ESLint/Prettier for `packages/demo`, Vitest projects under `packages/*`).

## Production build

```bash
pnpm --filter @atriumjs/demo build
ATRIUM_WORKER_SECRET=… ATRIUM_WORKER_DIAL_BASE=ws://… pnpm --filter @atriumjs/demo start
```

Serve the worker separately (or point `ATRIUM_WORKER_DIAL_BASE` at your fleet).
