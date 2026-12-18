import { describe, expect, it } from "vitest";
import { demoPolicies } from "./createApp.js";

describe("demo policies", () => {
  it("keeps a session alive through a presentation without input", () => {
    expect(demoPolicies.idleTtlMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(demoPolicies.sessionTtlMs).toBeGreaterThan(demoPolicies.idleTtlMs);
  });
});
