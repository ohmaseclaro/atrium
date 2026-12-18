---
"@atriumjs/core": minor
"@atriumjs/express": minor
"@atriumjs/worker": minor
"@atriumjs/react": patch
---

The demo now targets GitHub instead of X. `enableDemoComposeRoutes` is replaced by `enableGitHubDemoRoutes` (`POST /sessions/:id/github/whoami` and `/github/star`), the worker's `enableXDemoCompose` / `ATRIUM_X_DEMO_COMPOSE` by `enableGitHubDemo` / `ATRIUM_GITHUB_DEMO`, and `XComposeError` by `GitHubDemoError`. When a session ends server-side the worker now sends `bye` with the reason and closes the stream, `/healthz` returns 503 when the X display is down, and `<RemoteBrowser>` stops retrying when the host answers 4403.
