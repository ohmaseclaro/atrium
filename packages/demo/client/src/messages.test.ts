import { describe, expect, it } from "vitest";
import { endedMessage, githubErrorMessage, startErrorMessage } from "./messages.js";

describe("endedMessage", () => {
  it("explains each way a session can end", () => {
    expect(endedMessage("error")).toMatch(/failed to start/);
    expect(endedMessage("idle")).toMatch(/without activity/);
    expect(endedMessage("evicted")).toMatch(/time limit/);
    expect(endedMessage("destroyed")).toMatch(/was closed/);
    expect(endedMessage("invalid_token")).toMatch(/Lost the connection/);
  });
});

describe("githubErrorMessage", () => {
  it("tells the visitor what to do for each GitHub demo error", () => {
    expect(githubErrorMessage("github_not_signed_in")).toMatch(/Finish signing in/);
    expect(githubErrorMessage("github_star_failed")).toMatch(/didn't confirm the star/);
    expect(githubErrorMessage("session_not_active")).toMatch(/no longer running/);
    expect(githubErrorMessage(undefined)).toMatch(/couldn't read/);
  });
});

describe("startErrorMessage", () => {
  it("never shows the raw worker error to the visitor", () => {
    expect(startErrorMessage(429)).toMatch(/slots are in use/);
    expect(startErrorMessage(503)).toMatch(/restarting or unavailable/);
    expect(startErrorMessage(502)).toMatch(/restarting or unavailable/);
    expect(startErrorMessage(400)).toMatch(/couldn't start/);
  });
});
