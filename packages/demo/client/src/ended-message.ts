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
