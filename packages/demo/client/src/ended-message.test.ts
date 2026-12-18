import { describe, expect, it } from "vitest";
import { endedMessage } from "./ended-message.js";

describe("endedMessage", () => {
  it("explains each way a session can end", () => {
    expect(endedMessage("error")).toMatch(/failed to start/);
    expect(endedMessage("idle")).toMatch(/without activity/);
    expect(endedMessage("evicted")).toMatch(/time limit/);
    expect(endedMessage("destroyed")).toMatch(/was closed/);
    expect(endedMessage("invalid_token")).toMatch(/Lost the connection/);
  });
});
