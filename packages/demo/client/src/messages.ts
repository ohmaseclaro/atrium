/** Copy shown when the remote browser session ends without the visitor closing it. */
export function endedMessage(reason: string): string {
  switch (reason) {
    case "error":
      return "The remote browser failed to start. Please try again.";
    case "idle":
      return "The demo session closed after 10 minutes without activity. Start it again to continue.";
    case "evicted":
      return "The demo session reached its time limit and was closed. Start it again to continue.";
    case "destroyed":
      return "The remote browser was closed. Start the demo again to continue.";
    default:
      return "Lost the connection to the remote browser. Start the demo again to continue.";
  }
}

/** Copy for an error code returned by the GitHub demo routes. */
export function githubErrorMessage(code: string | undefined): string {
  switch (code) {
    case "github_not_signed_in":
      return "GitHub doesn't show a signed-in session yet. Finish signing in, then try again.";
    case "github_star_failed":
      return "GitHub didn't confirm the star. Nothing else was changed; you can try again.";
    case "session_not_active":
    case "session_not_found":
      return "The remote browser session is no longer running. Start the demo again.";
    default:
      return "The agent couldn't read your GitHub session. Please try again.";
  }
}

/** Copy for a failed POST /atrium/sessions; the response body is for logs, not visitors. */
export function startErrorMessage(status: number): string {
  if (status === 429) {
    return "All demo browser slots are in use right now. Please wait a moment and try again.";
  }
  if (status >= 500) {
    return "The demo browser is restarting or unavailable. Please try again in a minute.";
  }
  return "The demo couldn't start a remote browser. Please try again.";
}
