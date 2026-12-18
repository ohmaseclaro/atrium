import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createAtrium } from "./create-atrium.js";

describe("createAtrium session expiry", () => {
  it("tells the worker to close the browser with the expiry reason", async () => {
    const calls: string[] = [];
    const worker = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => worker.listen(0, resolve));
    const api = createAtrium({
      authorize: async () => ({ tenantId: "t", userId: "u" }),
      policies: {
        sessionTtlMs: 60_000,
        idleTtlMs: 1,
        maxConcurrentSessionsPerTenant: 1,
        urlAllowlist: ["*"],
        defaultViewport: { w: 800, h: 600 },
      },
      worker: {
        dialBase: `ws://127.0.0.1:${(worker.address() as AddressInfo).port}`,
        sharedSecret: "s",
      },
    });
    try {
      const rec = api.memoryStore.createSession({ tenantId: "t", userId: "u" });
      await new Promise((r) => setTimeout(r, 5));
      api.memoryStore.sweep();
      while (calls.length === 0) await new Promise((r) => setTimeout(r, 10));
      expect(calls).toEqual([
        `DELETE /internal/session/${rec.sessionId}/pending-bootstrap?reason=idle`,
      ]);
    } finally {
      api.dispose();
      worker.close();
    }
  });
});
