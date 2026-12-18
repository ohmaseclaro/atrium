import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = readFileSync(
  fileURLToPath(new URL("../../../deploy/update-demo.sh", import.meta.url)),
  "utf8",
);

describe("deploy/update-demo.sh", () => {
  it("never pipes into grep -q under pipefail (SIGPIPE makes the check fail at random)", () => {
    expect(script).toMatch(/set -eo pipefail/);
    expect(script).not.toMatch(/\|\s*grep -q/);
  });
});
