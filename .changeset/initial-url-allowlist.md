---
"@atriumjs/core": minor
---

`POST /sessions` now checks `initialUrl` against `policies.urlAllowlist` and answers 400 `url_not_allowed` instead of opening it, matching the `navigate` route. The viewer token's expiry now moves forward with session activity, so an active viewer can reconnect after the first five minutes.
