---
"@atriumjs/protocol": minor
"@atriumjs/core": minor
"@atriumjs/worker": minor
"@atriumjs/react": patch
---

The worker now enforces `policies.urlAllowlist` inside the browser: a link, script, redirect or new tab that leaves the list gets a local "blocked" page instead of reaching the network (iframes are not checked). With a restrictive list, `POST /sessions` always bootstraps the worker so it receives the list. `urlAllowed` moved to `@atriumjs/protocol` and is still re-exported from `@atriumjs/core`.

The worker no longer crashes when a session that opened a second tab ends.

On touch screens the viewer turns a finger drag into a remote scroll and a tap into a click.
