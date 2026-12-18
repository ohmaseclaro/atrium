import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { describe, expect, it, afterEach } from "vitest";
import { WebSocket } from "ws";
import { internalPath, startWorkerServer } from "./index.js";

describe("internalPath", () => {
  it("builds worker backplane path", () => {
    expect(internalPath("sid-1")).toBe("/internal/stream/sid-1");
  });
});

describe("startWorkerServer (integration, dry)", () => {
  const instances: { close: () => Promise<void> }[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      const s = instances.pop();
      if (s) await s.close();
    }
  });

  it("returns assigned port when listening on 0", async () => {
    const srv = await startWorkerServer({
      port: 0,
      sharedSecret: "dry-secret",
      dryRun: true,
    });
    instances.push(srv);
    expect(srv.port).toBeGreaterThan(0);
  });

  it("emits hello over inbound websocket before closing", async () => {
    const secret = "ws-int-secret";
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, dryRun: true });
    instances.push(srv);

    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("demo-session")}`, {
        headers: { Authorization: `Bearer ${secret}` },
      });
      ws.on("message", (data) => {
        messages.push(data.toString());
      });
      ws.on("close", () => resolve());
      ws.on("error", reject);
      setTimeout(() => reject(new Error("worker_ws_timeout")), 10_000).unref?.();
    });

    expect(messages.some((m) => m.includes('"t":"hello"'))).toBe(true);
  });
});

describe("startWorkerServer (headed)", () => {
  it("fails /healthz while the X display is unreachable", async () => {
    const prev = process.env.DISPLAY;
    const srv = await startWorkerServer({ port: 0, sharedSecret: "s", headless: false });
    try {
      process.env.DISPLAY = ":4242";
      const down = await fetch(`http://127.0.0.1:${srv.port}/healthz`);
      expect(down.status).toBe(503);
      expect(await down.json()).toMatchObject({ ok: false, error: "display_down" });

      delete process.env.DISPLAY;
      expect((await fetch(`http://127.0.0.1:${srv.port}/healthz`)).status).toBe(200);
    } finally {
      if (prev === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prev;
      await srv.close();
    }
  });
});

describe.skipIf(!existsSync(chromium.executablePath()))("live session teardown", () => {
  it("sends the viewer bye with the reason and closes the stream", async () => {
    const secret = "live-secret";
    const auth = { authorization: `Bearer ${secret}` };
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      await fetch(`${base}/internal/session/s1/bootstrap`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ initialUrl: "data:text/html,hi" }),
      });
      const messages: string[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("s1")}`, {
        headers: auth,
      });
      const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
      await new Promise<void>((resolve) =>
        ws.on("message", (d, isBinary) => {
          if (isBinary) return;
          messages.push(d.toString());
          if (d.toString().includes('"t":"hello"')) resolve();
        }),
      );

      await fetch(`${base}/internal/session/s1/pending-bootstrap?reason=idle`, {
        method: "DELETE",
        headers: auth,
      });
      await closed;
      expect(messages).toContain(JSON.stringify({ t: "bye", reason: "idle" }));
    } finally {
      await srv.close();
    }
  }, 60_000);
});
