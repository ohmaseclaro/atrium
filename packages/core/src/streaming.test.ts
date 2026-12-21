import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { MemorySessionStore } from "./memory-session-store.js";
import { handleNodeViewerUpgrade, viewerStreamMatch, type StreamCtx } from "./streaming.js";
import type { CreateAtriumConfig } from "./types.js";

describe("viewerStreamMatch", () => {
  it("parses stream path", () => {
    expect(viewerStreamMatch("/atrium", "/atrium/sessions/abc/stream")).toEqual({
      sessionId: "abc",
    });
  });

  it("returns undefined for bad paths", () => {
    expect(viewerStreamMatch("/atrium", "/atrium/sessions/a/b/stream")).toBeUndefined();
  });
});

describe("ws viewer relay idle tracking", () => {
  it("counts viewer input as activity but not keepalive pings or frame acks", async () => {
    const clock = { now: 0 };
    const store = new MemorySessionStore({ janitorIntervalMs: 0, now: () => clock.now });
    const rec = store.createSession({ tenantId: "t", userId: "u" });

    const worker = new WebSocketServer({ port: 0 });
    const received: string[] = [];
    const workerConnected = new Promise<void>((resolve) =>
      worker.on("connection", (ws) => {
        ws.on("message", (d) => received.push(d.toString()));
        resolve();
      }),
    );
    const ctx: StreamCtx = {
      store,
      config: { policies: { urlAllowlist: ["*"] } } as unknown as CreateAtriumConfig,
      mount: "/atrium",
      workerDialBase: `ws://127.0.0.1:${(worker.address() as AddressInfo).port}`,
      workerSharedSecret: "s",
    };
    const server = createServer();
    server.on("upgrade", (req, socket, head) =>
      handleNodeViewerUpgrade("/atrium", ctx, req, socket, head),
    );
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const port = (server.address() as AddressInfo).port;
    const until = async (cond: () => boolean): Promise<void> => {
      while (!cond()) await new Promise((r) => setTimeout(r, 10));
    };

    try {
      clock.now = 1_000;
      const viewer = new WebSocket(
        `ws://127.0.0.1:${port}/atrium/sessions/${rec.sessionId}/stream?token=${rec.viewerToken}`,
      );
      await workerConnected;
      await new Promise((r) => setTimeout(r, 50));
      expect(store.getById(rec.sessionId)?.lastActivityAt).toBe(1_000);

      clock.now = 5_000;
      viewer.send(JSON.stringify({ t: "ping" }));
      await until(() => received.length === 1);
      expect(store.getById(rec.sessionId)?.lastActivityAt).toBe(1_000);

      viewer.send(JSON.stringify({ t: "frame_ack", seq: 1 }));
      await until(() => received.length === 2);
      expect(store.getById(rec.sessionId)?.lastActivityAt).toBe(1_000);

      viewer.send(JSON.stringify({ t: "key", key: "a" }));
      await until(() => received.length === 3);
      expect(store.getById(rec.sessionId)?.lastActivityAt).toBe(5_000);
      viewer.close();
    } finally {
      server.close();
      worker.close();
    }
  });
});
