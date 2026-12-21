/**
 * Latency bench: real worker (child process) + @atriumjs/express host + the real React viewer,
 * driven by Playwright, optionally behind a proxy that adds round-trip time and caps bandwidth.
 *
 *   pnpm --filter @atriumjs/demo bench                      # local, no shaping
 *   BENCH_RTT_MS=200 BENCH_DOWN_KBPS=8000 pnpm --filter @atriumjs/demo bench
 *
 * Prints one JSON object (p50/p95 per metric); BENCH_OUT=file also writes it there.
 */
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, connect, type Socket } from "node:net";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer } from "vite";
import { atrium } from "@atriumjs/express";
import { animPage, PROBE_COLORS, scrollPage, testPage } from "./pages.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const require = createRequire(path.join(repo, "packages/worker/package.json"));
const { chromium } = require("playwright") as typeof import("playwright");

const env = (k: string, d: number): number => Number(process.env[k] ?? d);
const RTT = env("BENCH_RTT_MS", 0);
const DOWN = env("BENCH_DOWN_KBPS", 0) * 125; // bytes per second
const UP = env("BENCH_UP_KBPS", 0) * 125;
const SAMPLES = env("BENCH_SAMPLES", 30);
const SECRET = "bench-secret";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createTcpServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

/** One direction of a shaped link: fixed one-way delay, then a serialised pipe at `bps`. */
function shapedPipe(from: Socket, to: Socket, delayMs: number, bps: number): void {
  let busyUntil = 0;
  let queued = 0;
  const cap = Math.max(64_000, bps * 0.25);
  const queue: { at: number; chunk: Buffer }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drain = (): void => {
    timer = undefined;
    while (queue.length && queue[0].at <= Date.now()) {
      const { chunk } = queue.shift()!;
      to.write(chunk);
      queued -= chunk.length;
    }
    if (queued <= cap) from.resume();
    if (queue.length) timer = setTimeout(drain, Math.max(1, queue[0].at - Date.now()));
  };
  from.on("data", (chunk: Buffer) => {
    const now = Date.now();
    const tx = bps > 0 ? (chunk.length / bps) * 1000 : 0;
    busyUntil = Math.max(busyUntil, now) + tx;
    queue.push({ at: busyUntil + delayMs, chunk });
    queued += chunk.length;
    if (queued > cap) from.pause();
    timer ??= setTimeout(drain, Math.max(0, queue[0].at - now));
  });
  from.on("close", () => setTimeout(() => to.destroy(), delayMs + 50));
  from.on("error", () => to.destroy());
}

function startShaper(listen: number, target: number): Server | ReturnType<typeof createTcpServer> {
  return createTcpServer((client) => {
    const up = connect(target, "127.0.0.1");
    client.setNoDelay(true);
    up.setNoDelay(true);
    shapedPipe(client, up, RTT / 2, UP);
    shapedPipe(up, client, RTT / 2, DOWN);
  }).listen(listen, "127.0.0.1");
}

function pct(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
}
const stat = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95) });

/** Cumulative CPU seconds of a process tree (ps `time` column). */
function treeCpuSeconds(root: number): number {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], { encoding: "utf8" });
  const rows = out
    .trim()
    .split("\n")
    .map((l) => l.trim().split(/\s+/));
  const kids = new Map<number, number[]>();
  const cpu = new Map<number, number>();
  for (const [pid, ppid, time] of rows) {
    const parts = time.split(":").map(Number);
    let secs = 0;
    for (const p of parts) secs = secs * 60 + p;
    cpu.set(Number(pid), secs);
    kids.set(Number(ppid), [...(kids.get(Number(ppid)) ?? []), Number(pid)]);
  }
  let total = 0;
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    total += cpu.get(p) ?? 0;
    stack.push(...(kids.get(p) ?? []));
  }
  return total;
}

const remoteLog: { type: string; n: number; t: number }[] = [];

async function main(): Promise<void> {
  const workerPort = await freePort();
  const hostPort = await freePort();
  const viewerPort = RTT || DOWN || UP ? await freePort() : hostPort;

  const worker = spawn(process.execPath, [path.join(repo, "packages/worker/dist/run.js")], {
    env: {
      ...process.env,
      ATRIUM_WORKER_PORT: String(workerPort),
      ATRIUM_WORKER_SECRET: SECRET,
      ATRIUM_WORKER_HEADLESS: process.env.BENCH_HEADED === "1" ? "0" : "1",
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  process.on("exit", () => worker.kill("SIGTERM"));

  const app = express();
  app.post("/bench/log", express.text({ type: "*/*" }), (req, res) => {
    remoteLog.push(JSON.parse(String(req.body)));
    res.end();
  });
  app.get("/test", (_q, r) => r.type("html").send(testPage));
  app.get("/scroll", (_q, r) => r.type("html").send(scrollPage));
  app.get("/anim", (_q, r) => r.type("html").send(animPage));
  app.get("/instrument.js", (_q, r) =>
    r.type("js").send(readFileSync(path.join(here, "instrument.js"), "utf8")),
  );
  const { router, handleViewerUpgrade } = atrium({
    authorize: async () => ({ tenantId: "bench", userId: "bench" }),
    policies: {
      sessionTtlMs: 30 * 60_000,
      idleTtlMs: 10 * 60_000,
      maxConcurrentSessionsPerTenant: 5,
      urlAllowlist: ["*"],
      defaultViewport: { w: 1280, h: 800 },
    },
    workerDialBase: `ws://127.0.0.1:${workerPort}`,
    workerSharedSecret: SECRET,
    mountPath: "/atrium",
  });
  app.use("/atrium", router);
  const vite = await createViteServer({
    configFile: false,
    root: path.join(here, "client"),
    server: { middlewareMode: true, hmr: false },
    appType: "spa",
    plugins: [react()],
    logLevel: "warn",
  });
  app.use(vite.middlewares);
  const host = createServer(app);
  host.on("upgrade", (req, socket, head) => handleViewerUpgrade(req, socket, head));
  await new Promise<void>((r) => host.listen(hostPort, "127.0.0.1", r));
  const shaper = viewerPort !== hostPort ? startShaper(viewerPort, hostPort) : undefined;

  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`http://127.0.0.1:${workerPort}/healthz`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: env("BENCH_VIEWER_DPR", 2),
  });
  await page.addInitScript({ content: readFileSync(path.join(here, "instrument.js"), "utf8") });
  const base = `http://127.0.0.1:${hostPort}`;
  await page.goto(`http://127.0.0.1:${viewerPort}/?port=${hostPort}`);
  await page.waitForFunction(
    () => (window as never as { __m: { draws: unknown[] } }).__m.draws.length > 0,
    null,
    {
      timeout: 60_000,
    },
  );
  const ttff = await page.evaluate(
    () =>
      (window as never as { __m: { draws: { t: number }[] } }).__m.draws[0].t -
      (window as never as { __bench: { tPost: number } }).__bench.tPost,
  );
  await page.waitForFunction(
    () => {
      const c = document.querySelector("canvas");
      return c != null && getComputedStyle(c).outlineStyle === "solid";
    },
    null,
    {
      timeout: 20_000,
    },
  );
  await page.waitForTimeout(1500);
  const box = (await page.locator("canvas").boundingBox())!;
  const at = (x: number, y: number) => ({
    x: box.x + (x * box.width) / 1280,
    y: box.y + (y * box.height) / 800,
  });

  const colorIndex = (c: number[] | null): number => {
    if (!c) return -2;
    if (c[0] + c[1] + c[2] < 120) return -1;
    let best = -1;
    let bestD = Infinity;
    PROBE_COLORS.forEach((hex, i) => {
      const v = [1, 3, 5].map((o) => parseInt(hex.slice(o, o + 2), 16));
      const d = Math.abs(v[0] - c[0]) + Math.abs(v[1] - c[1]) + Math.abs(v[2] - c[2]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  };

  type Breakdown = { total: number; input: number; capture: number; transit: number; draw: number };
  type M = {
    frames: { t: number; size: number; ts?: number; seq?: number; drawn: boolean }[];
    draws: { t: number; seq?: number; color: number[] | null }[];
    downs: number[];
    keys: { t: number }[];
    armed: boolean;
  };
  const getM = () => page.evaluate(() => (window as never as { __m: M }).__m);
  await page.evaluate(() => ((window as never as { __m: M }).__m.armed = true));

  /** Waits for the draw showing the remote event that followed the viewer event at `tIn`. */
  async function measure(kind: string, tIn: number, waitMs = 4000): Promise<Breakdown | null> {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await page.waitForTimeout(20);
      const ev = remoteLog.find(
        (e) => e.type === kind && e.t >= tIn - 5 && !(e as { used?: boolean }).used,
      );
      if (!ev) continue;
      const want = ev.n % PROBE_COLORS.length;
      const m = await getM();
      const sentAt = (seq?: number) => m.frames.find((x) => x.seq === seq)?.ts ?? Infinity;
      const d = m.draws.find(
        (x) => x.t >= ev.t && sentAt(x.seq) >= ev.t && colorIndex(x.color) === want,
      );
      if (!d) continue;
      (ev as { used?: boolean }).used = true;
      const f = m.frames.find((x) => x.seq === d.seq);
      return {
        total: d.t - tIn,
        input: ev.t - tIn,
        capture: f?.ts != null ? f.ts - ev.t : NaN,
        transit: f?.ts != null ? f.t - f.ts : NaN,
        draw: f ? d.t - f.t : NaN,
      };
    }
    return null;
  }
  const summarize = (xs: Breakdown[], misses: number) => ({
    misses,
    total: stat(xs.map((x) => x.total)),
    input: stat(xs.map((x) => x.input)),
    capture: stat(xs.map((x) => x.capture).filter(Number.isFinite)),
    transit: stat(xs.map((x) => x.transit).filter(Number.isFinite)),
    draw: stat(xs.map((x) => x.draw).filter(Number.isFinite)),
  });

  async function clicks(moveSteps: number, waitMs?: number): Promise<ReturnType<typeof summarize>> {
    const out: Breakdown[] = [];
    let misses = 0;
    for (let i = 0; i < SAMPLES; i++) {
      const p = at(350 + ((i * 97) % 700), 80 + ((i * 53) % 220));
      if (moveSteps) {
        const from = at(350 + ((i * 41) % 700), 120);
        for (let s = 0; s <= moveSteps; s++) {
          await page.mouse.move(
            from.x + ((p.x - from.x) * s) / moveSteps,
            from.y + ((p.y - from.y) * s) / moveSteps,
          );
          await page.waitForTimeout(8);
        }
      } else {
        await page.mouse.move(p.x, p.y);
        await page.waitForTimeout(300);
      }
      const tIn = Date.now();
      await page.mouse.down();
      await page.mouse.up();
      const r = await measure("click", tIn, waitMs);
      if (r) out.push(r);
      else misses++;
      await page.waitForTimeout(250);
    }
    return summarize(out, misses);
  }

  const clickStill = await clicks(0);
  const clickAfterMove = await clicks(30);

  const ta = at(700, 500);
  await page.mouse.click(ta.x, ta.y);
  await page.waitForTimeout(800);
  const keyOut: Breakdown[] = [];
  let keyMiss = 0;
  for (let i = 0; i < SAMPLES; i++) {
    const tIn = Date.now();
    await page.keyboard.press(i % 10 === 9 ? "Enter" : "a");
    const r = await measure("key", tIn);
    if (r) keyOut.push(r);
    else keyMiss++;
    await page.waitForTimeout(200);
  }
  const keys = summarize(keyOut, keyMiss);
  await page.evaluate(() => ((window as never as { __m: M }).__m.armed = false));

  /** Frames delivered and drawn per second over a window, with the gaps between draws. */
  async function window_(ms: number, act: () => Promise<void>) {
    const before = await getM();
    const f0 = before.frames.length;
    const d0 = before.draws.length;
    const start = Date.now();
    const cpu0 = treeCpuSeconds(worker.pid!);
    await act();
    const end = Date.now();
    const cpu1 = treeCpuSeconds(worker.pid!);
    await page.waitForTimeout(Math.max(0, ms - (end - start)));
    const m = await getM();
    const frames = m.frames.slice(f0).filter((f) => f.t <= end);
    const draws = m.draws.slice(d0).filter((d) => d.t <= end);
    const gaps = draws.slice(1).map((d, i) => d.t - draws[i].t);
    const secs = (end - start) / 1000;
    const tail = m.draws.slice(d0);
    return {
      framesPerSec: +(frames.length / secs).toFixed(1),
      drawsPerSec: +(draws.length / secs).toFixed(1),
      drawGap: stat(gaps),
      bytesPerFrame: stat(frames.map((f) => f.size)),
      kbps: Math.round((frames.reduce((a, f) => a + f.size, 0) * 8) / 1000 / secs),
      lastDrawAfterEndMs: tail.length ? tail[tail.length - 1].t - end : NaN,
      workerCores: +((cpu1 - cpu0) / secs).toFixed(2),
    };
  }

  await page.evaluate(
    (u) => (window as never as { __rb: { navigate: (u: string) => void } }).__rb.navigate(u),
    base + "/scroll",
  );
  await page.waitForTimeout(2500);
  const sc = at(640, 400);
  await page.mouse.move(sc.x, sc.y);
  const scroll = await window_(3000, async () => {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      await page.mouse.wheel(0, 60);
      await page.waitForTimeout(16);
    }
  });
  await page.waitForTimeout(2000);
  const settled = await getM();
  const stopAt = Date.now() - 2000;
  const scrollSettle = {
    /** Worst send-to-arrival time of the frames that land after the wheel stops: the backlog. */
    maxTransitAfterStopMs: Math.max(
      0,
      ...settled.frames.filter((f) => f.t >= stopAt && f.ts != null).map((f) => f.t - f.ts!),
    ),
    lastFrameAfterStopMs:
      settled.frames.length > 0 ? settled.frames[settled.frames.length - 1].t - stopAt : NaN,
  };

  await page.evaluate(
    (u) => (window as never as { __rb: { navigate: (u: string) => void } }).__rb.navigate(u),
    base + "/anim",
  );
  await page.waitForTimeout(4000);
  const anim = await window_(5000, () => page.waitForTimeout(5000));

  await page.evaluate(() => ((window as never as { __m: M }).__m.armed = true));
  await page.evaluate(
    (u) => (window as never as { __rb: { navigate: (u: string) => void } }).__rb.navigate(u),
    base + "/test?busy=1",
  );
  await page.waitForTimeout(3000);
  const clickBusy = await clicks(0, 10_000);

  const all = await getM();
  const result = {
    config: {
      rttMs: RTT,
      downKbps: DOWN / 125,
      upKbps: UP / 125,
      samples: SAMPLES,
      viewerDpr: env("BENCH_VIEWER_DPR", 2),
    },
    ttffMs: ttff,
    clickStill,
    clickAfterMove,
    keys,
    clickBusy,
    scroll: { ...scroll, ...scrollSettle },
    anim,
    framesTotal: all.frames.length,
    acksSent: (all as unknown as { acks?: number }).acks,
    framesDrawnShare: +(
      all.frames.filter((f) => f.drawn).length / Math.max(1, all.frames.length)
    ).toFixed(2),
  };
  const json = JSON.stringify(result, null, 2);
  console.log(json);
  if (process.env.BENCH_OUT) writeFileSync(process.env.BENCH_OUT, json);

  await browser.close();
  shaper?.close();
  await vite.close();
  host.closeAllConnections();
  host.close();
  worker.kill("SIGTERM");
  await new Promise((r) => worker.once("exit", r));
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
