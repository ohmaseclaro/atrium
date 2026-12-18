import { describe, expect, it } from "vitest";
import { demoPolicies } from "./createApp.js";

describe("demo policies", () => {
  it("keeps a session alive through a presentation without input", () => {
    expect(demoPolicies.idleTtlMs).toBeGreaterThanOrEqual(10 * 60_000);
    expect(demoPolicies.sessionTtlMs).toBeGreaterThan(demoPolicies.idleTtlMs);
  });

  it("only lets the public demo open GitHub", () => {
    expect(demoPolicies.urlAllowlist.length).toBeGreaterThan(0);
    for (const p of demoPolicies.urlAllowlist)
      expect(p.startsWith("https://github.com/")).toBe(true);
  });
});
