import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  GitHubDemoError,
  guardNavigations,
  internalPath,
  readGitHubIdentity,
  starDemoRepo,
  startWorkerServer,
} from "./index.js";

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

describe.skipIf(!existsSync(chromium.executablePath()))("viewer reattach", () => {
  it("sends a fresh frame to a viewer that reconnects to a still page", async () => {
    const secret = "reattach-secret";
    const auth = { authorization: `Bearer ${secret}` };
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const dial = (): Promise<WebSocket> =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("s3")}`, {
          headers: auth,
        });
        ws.on("message", (_d, isBinary) => {
          if (isBinary) resolve(ws);
        });
      });
    try {
      await fetch(`http://127.0.0.1:${srv.port}/internal/session/s3/bootstrap`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ initialUrl: "data:text/html,still" }),
      });
      const first = await dial();
      first.close();
      const second = await dial();
      second.close();
      await fetch(`http://127.0.0.1:${srv.port}/internal/session/s3/pending-bootstrap`, {
        method: "DELETE",
        headers: auth,
      });
    } finally {
      await srv.close();
    }
  }, 60_000);

  it("attaches a dial that arrives while the session is starting to the same browser", async () => {
    const secret = "race-secret";
    const auth = { authorization: `Bearer ${secret}` };
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const firstTabUrl = (): Promise<string> =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("s4")}`, {
          headers: auth,
        });
        ws.on("message", (d, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(d.toString()) as { t: string; tabs?: { url: string }[] };
          if (m.t === "tabs" && m.tabs?.[0]) resolve(m.tabs[0].url);
        });
        // The newer dial replaces the older one, which may close before it hears anything.
        ws.on("close", () => resolve("closed"));
      });
    try {
      await fetch(`http://127.0.0.1:${srv.port}/internal/session/s4/bootstrap`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ initialUrl: "data:text/html,boot" }),
      });
      const [older, newer] = await Promise.all([firstTabUrl(), firstTabUrl()]);
      expect(newer).toBe("data:text/html,boot");
      expect(["data:text/html,boot", "closed"]).toContain(older);
      await fetch(`http://127.0.0.1:${srv.port}/internal/session/s4/pending-bootstrap`, {
        method: "DELETE",
        headers: auth,
      });
    } finally {
      await srv.close();
    }
  }, 60_000);
});

describe.skipIf(!existsSync(chromium.executablePath()))("frame pacing", () => {
  it("keeps few frames in flight for a viewer that acks, and settles on a sharp still", async () => {
    const secret = "pace-secret";
    const auth = { authorization: `Bearer ${secret}` };
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const html =
      `<body style="margin:0"><div id="d" style="height:100vh;font:40px sans-serif"></div><script>` +
      `const end=Date.now()+2500;(function f(){d.textContent=Math.random();` +
      `d.style.background="hsl("+Date.now()%360+",60%,60%)";if(Date.now()<end)requestAnimationFrame(f)})()` +
      `</script>`;
    const frames: { seq: number; at: number }[] = [];
    let hello: Record<string, unknown> | undefined;
    let seq = 0;
    try {
      await fetch(`http://127.0.0.1:${srv.port}/internal/session/f1/bootstrap`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ initialUrl: `data:text/html,${encodeURIComponent(html)}` }),
      });
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("f1")}`, {
        headers: auth,
      });
      ws.on("message", (d, isBinary) => {
        if (isBinary) frames.push({ seq, at: Date.now() });
        else {
          const m = JSON.parse(d.toString()) as Record<string, unknown>;
          if (m.t === "hello") hello = m;
          if (m.t === "frame") seq = m.seq as number;
        }
      });
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      while (frames.length < 2) await wait(20);
      expect(hello?.frameAcks).toBe(true);

      const ackLatest = () =>
        ws.send(JSON.stringify({ t: "frame_ack", seq: frames[frames.length - 1]!.seq }));
      ackLatest();
      await wait(300);
      ackLatest();
      await wait(50);
      const afterAck = frames.length;
      await wait(800);
      // Unacked: at most 5 more while the page keeps changing.
      expect(frames.length - afterAck).toBeLessThanOrEqual(5);

      ackLatest();
      const resumed = frames.length;
      await wait(300);
      expect(frames.length).toBeGreaterThan(resumed);

      // The page stops at 2.5 s; the held frame may be older than what it shows now.
      const beforeStill = frames.length;
      await wait(3000);
      expect(frames.length).toBeGreaterThan(beforeStill);
      ws.close();
    } finally {
      await srv.close();
    }
  }, 60_000);
});

// Chromium edits with the host platform's key bindings; the remote browser is Linux.
describe.skipIf(!existsSync(chromium.executablePath()) || process.platform !== "linux")(
  "keys a Mac viewer sends on the Linux browser",
  () => {
    it("edit like Command shortcuts, and double and triple clicks select", async () => {
      const secret = "mac-secret";
      const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
      const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
      let report: (s: string) => void = () => undefined;
      const html =
        `<textarea id="t" style="position:absolute;left:10px;top:10px;width:400px;height:100px;font:16px monospace"></textarea>` +
        `<script>setInterval(()=>{const t=document.getElementById("t");` +
        `navigator.sendBeacon("/s",JSON.stringify([t.value,t.selectionStart,t.selectionEnd]))},50)</script>`;
      let last = "";
      const site = createServer((req, res) => {
        if (req.url === "/s") {
          let body = "";
          req.on("data", (c: Buffer) => (body += c.toString()));
          req.on("end", () => {
            last = body;
            report(body);
            res.end();
          });
          return;
        }
        res.setHeader("content-type", "text/html").end(html);
      });
      await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
      const state = async (want: unknown): Promise<void> => {
        const target = JSON.stringify(want);
        const deadline = Date.now() + 5000;
        while (last !== target && Date.now() < deadline) {
          await new Promise<void>((r) => (report = () => r()));
        }
        expect(last).toBe(target);
      };
      try {
        const base = `http://127.0.0.1:${srv.port}`;
        await fetch(`${base}/internal/session/m1/bootstrap`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({
            initialUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
          }),
        });
        await fetch(`${base}/internal/session/m1/control`, {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ holder: "human" }),
        });
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("m1")}`, {
          headers: auth,
        });
        await new Promise((r) => ws.once("message", r));
        const send = (m: unknown) => ws.send(JSON.stringify(m));
        const key = (type: string, k: string) =>
          send({ t: "input", kind: "key", payload: { type, key: k, code: "" } });
        const tap = (k: string, mods: string[] = []) => {
          for (const m of mods) key("down", m);
          key("down", k);
          key("up", k);
          for (const m of [...mods].reverse()) key("up", m);
        };
        const click = (x: number, count: number) => {
          send({
            t: "input",
            kind: "mouse",
            payload: { type: "down", x, y: 20, button: 0, clickCount: count },
          });
          send({
            t: "input",
            kind: "mouse",
            payload: { type: "up", x, y: 20, button: 0, clickCount: count },
          });
        };

        click(100, 1);
        send({ t: "ime", text: "hello brave world", isComposing: false });
        await state(["hello brave world", 17, 17]);
        tap("ArrowLeft", ["Control"]);
        await state(["hello brave world", 12, 12]);
        tap("Home");
        await state(["hello brave world", 0, 0]);
        tap("End");
        tap("Home", ["Shift"]);
        tap("Backspace");
        await state(["", 0, 0]);
        send({ t: "ime", text: "one two", isComposing: false });
        tap("Backspace", ["Control"]);
        await state(["one ", 4, 4]);
        tap("a", ["Control"]);
        await state(["one ", 0, 4]);

        send({ t: "ime", text: "alpha beta gamma", isComposing: false });
        await state(["alpha beta gamma", 16, 16]);
        // 16px monospace, about 9.6px a character: "beta" (6..10) is near x 75.
        click(75, 1);
        click(75, 2);
        await state(["alpha beta gamma", 6, 10]);
        click(75, 3);
        await state(["alpha beta gamma", 0, 16]);
        ws.close();
      } finally {
        await srv.close();
        site.close();
      }
    }, 60_000);
  },
);

describe.skipIf(!existsSync(chromium.executablePath()))("multi-tab session teardown", () => {
  it("ends a session that opened a second tab without an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    const page = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<button style="position:fixed;inset:0" onclick="window.open('/x')">open</button>`);
    });
    await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
    const pagePort = (page.address() as AddressInfo).port;
    const secret = "tabs-secret";
    const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
    const srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      await fetch(`${base}/internal/session/s2/bootstrap`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ initialUrl: `http://127.0.0.1:${pagePort}/` }),
      });
      await fetch(`${base}/internal/session/s2/control`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ holder: "human" }),
      });
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("s2")}`, {
        headers: auth,
      });
      const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
      const twoTabs = new Promise<void>((resolve) =>
        ws.on("message", (d, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(d.toString()) as { t: string; tabs?: unknown[] };
          if (m.t === "hello") {
            for (const type of ["down", "up"]) {
              ws.send(
                JSON.stringify({ t: "input", kind: "mouse", payload: { type, x: 50, y: 50 } }),
              );
            }
          }
          if (m.t === "tabs" && m.tabs?.length === 2) resolve();
        }),
      );
      await twoTabs;
      await fetch(`${base}/internal/session/s2/pending-bootstrap`, {
        method: "DELETE",
        headers: auth,
      });
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      await srv.close();
      page.close();
    }
  }, 60_000);
});

describe("GitHub demo routes", () => {
  it("are not served unless enabled, and unknown paths are 404 instead of a health reply", async () => {
    const srv = await startWorkerServer({ port: 0, sharedSecret: "s", dryRun: true });
    try {
      for (const action of ["whoami", "star"]) {
        const r = await fetch(`http://127.0.0.1:${srv.port}/internal/session/s1/github/${action}`, {
          method: "POST",
          headers: { authorization: "Bearer s" },
        });
        expect(r.status).toBe(404);
      }
    } finally {
      await srv.close();
    }
  });
});

describe.skipIf(!existsSync(chromium.executablePath()))("GitHub demo page automation", () => {
  let signedIn = true;
  let server: Server;
  let origin = "";
  let browser: Browser;
  const meta = () => `<meta name="user-login" content="${signedIn ? "octocat" : ""}">`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/octocat") {
        res.end(
          `${meta()}<div id="user-repositories-list"><ul>` +
            `<li itemprop="owns">a</li><li itemprop="owns">b</li></ul></div>` +
            `<a rel="next" href="?page=2">Next</a>`,
        );
      } else if (url.pathname === "/ohmaseclaro/atrium") {
        res.end(
          `${meta()}<button aria-label="Star this repository (5)" ` +
            `onclick="this.hidden=true;document.getElementById('u').hidden=false">Star</button>` +
            `<button id="u" hidden aria-label="Unstar this repository (6)">Starred</button>`,
        );
      } else {
        res.end(meta());
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  it("reads who is signed in and their private repository count", async () => {
    signedIn = true;
    const page = await browser.newPage();
    expect(await readGitHubIdentity(page, origin)).toEqual({
      login: "octocat",
      avatarUrl: "https://github.com/octocat.png?size=96",
      privateRepos: 2,
      privateReposMore: true,
    });
  });

  it("stars the demo repository only after confirming the button flipped", async () => {
    signedIn = true;
    const page = await browser.newPage();
    expect(await starDemoRepo(page, origin)).toEqual({ alreadyStarred: false });
  });

  it("refuses when nobody is signed in", async () => {
    signedIn = false;
    const page = await browser.newPage();
    await expect(readGitHubIdentity(page, origin)).rejects.toBeInstanceOf(GitHubDemoError);
    await expect(starDemoRepo(page, origin)).rejects.toMatchObject({
      code: "github_not_signed_in",
    });
  });
});

describe.skipIf(!existsSync(chromium.executablePath()))("navigation guard", () => {
  let server: Server;
  let port = 0;
  const hits: string[] = [];
  let browser: Browser;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      if (req.url === "/redirect") {
        res.writeHead(302, { location: `http://localhost:${port}/elsewhere` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<title>${req.url}</title>` +
          `<a id="off" href="http://localhost:${port}/elsewhere">off</a>` +
          `<a id="on" href="/next">on</a>` +
          `<a id="redir" href="/redirect">redirect</a>` +
          `<a id="popup" target="_blank" href="http://localhost:${port}/popup">popup</a>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const openGuarded = async () => {
    const context = await browser.newContext();
    await guardNavigations(context, [`http://127.0.0.1:${port}/*`]);
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/start`);
    return { context, page };
  };

  it("keeps link clicks inside the allowlist and shows a blocked page instead", async () => {
    const { context, page } = await openGuarded();
    await page.click("#on");
    await page.waitForURL(`http://127.0.0.1:${port}/next`);
    await page.click("#off");
    await page.getByText("This page is outside this session").waitFor();
    expect(hits).not.toContain(`localhost:${port}/elsewhere`);
    await context.close();
  });

  it("blocks a redirect that leaves the allowlist", async () => {
    const { context, page } = await openGuarded();
    await page.click("#redir");
    await page.getByText("This page is outside this session").waitFor();
    expect(page.url()).toBe(`http://localhost:${port}/elsewhere`);
    await context.close();
  });

  it("blocks new tabs that open outside the allowlist", async () => {
    const { context, page } = await openGuarded();
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#popup")]);
    await popup.getByText("This page is outside this session").waitFor();
    await popup.getByText("Close this tab to return.").waitFor();
    expect(hits).not.toContain(`localhost:${port}/popup`);
    await context.close();
  });
});

describe.skipIf(!existsSync(chromium.executablePath()))("phone viewer", () => {
  const secret = "phone-secret";
  const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };
  let srv: Awaited<ReturnType<typeof startWorkerServer>>;
  let site: Server;
  let ws: WebSocket;
  const json: Record<string, unknown>[] = [];
  const frames: Buffer[] = [];
  let waiters: (() => void)[] = [];

  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (;;) {
      const hit = find();
      if (hit !== undefined) return hit;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const lastOf = (t: string) => [...json].reverse().find((m) => m.t === t);
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const jpegWidth = (b: Buffer): number => {
    for (let i = 2; i < b.length - 8; i++) {
      if (b[i] === 0xff && (b[i + 1] === 0xc0 || b[i + 1] === 0xc2)) return b.readUInt16BE(i + 7);
    }
    return 0;
  };

  beforeAll(async () => {
    srv = await startWorkerServer({ port: 0, sharedSecret: secret, headless: true });
    const base = `http://127.0.0.1:${srv.port}`;
    const html =
      // Upper-cases on keyup, so the test can tell key presses from inserted text.
      `<input id="u" onkeyup="if(!event.ctrlKey&&!event.metaKey)this.value=this.value.toUpperCase()" style="position:absolute;left:20px;top:100px;width:200px;height:30px">` +
      `<input type="password" style="position:absolute;left:20px;top:200px;width:200px;height:30px">` +
      `<input type="checkbox" style="position:absolute;left:20px;top:300px">` +
      `<select style="position:absolute;left:20px;top:400px;width:200px;height:30px">` +
      `<option>Alpha</option><option disabled>Beta</option><option>Gamma</option></select>` +
      `<button onclick="navigator.credentials.get({publicKey:{challenge:new Uint8Array(8)}}).catch(()=>{})" style="position:absolute;left:20px;top:500px;width:100px;height:30px">passkey</button>`;
    // Served from localhost rather than a data: URL, so the page is a secure context.
    site = createServer((_req, res) => res.setHeader("content-type", "text/html").end(html));
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    await fetch(`${base}/internal/session/p1/bootstrap`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        initialUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
        viewport: { w: 390, h: 700 },
        deviceScaleFactor: 2,
      }),
    });
    await fetch(`${base}/internal/session/p1/control`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ holder: "human" }),
    });
    ws = new WebSocket(`ws://127.0.0.1:${srv.port}${internalPath("p1")}`, { headers: auth });
    ws.on("message", (d, isBinary) => {
      if (isBinary) frames.push(d as Buffer);
      else json.push(JSON.parse(d.toString()) as Record<string, unknown>);
      const w = waiters;
      waiters = [];
      for (const f of w) f();
    });
    await until(() => lastOf("hello"));
  }, 60_000);

  afterAll(async () => {
    ws?.close();
    await srv?.close();
    site?.close();
  });

  it("renders at the requested size and device scale factor", async () => {
    expect(lastOf("hello")).toMatchObject({ viewport: { w: 390, h: 700 } });
    const frame = await until(() => frames[0]);
    expect(jpegWidth(frame)).toBe(780);
  });

  it("reports where the text fields are once asked", async () => {
    send({ t: "watch_editables" });
    const msg = (await until(() => lastOf("editables"))) as {
      rects: { x: number; y: number; w: number; h: number; kind: string }[];
    };
    expect(msg.rects.map((r) => r.kind)).toEqual(["text", "password"]);
    expect(msg.rects[0]).toMatchObject({ x: 20, y: 100, w: 200, h: 30 });
  });

  it("draws a clicked select in the viewer and applies the choice", async () => {
    const clickSelect = () => {
      for (const type of ["down", "up"]) {
        send({ t: "input", kind: "mouse", payload: { type, x: 60, y: 415 } });
      }
    };
    clickSelect();
    expect(await until(() => lastOf("select_open"))).toEqual({
      t: "select_open",
      options: [
        { label: "Alpha", disabled: false },
        { label: "Beta", disabled: true },
        { label: "Gamma", disabled: false },
      ],
      selected: 0,
    });
    send({ t: "select_choose", index: 2 });
    clickSelect();
    await until(() => json.find((m) => m.t === "select_open" && m.selected === 2));
  });

  it("turns away a passkey on the page the session started on", async () => {
    for (const type of ["down", "up"]) {
      send({ t: "input", kind: "mouse", payload: { type, x: 60, y: 515 } });
    }
    expect(await until(() => lastOf("webauthn_required"))).toMatchObject({ ceremony: "get" });
  });

  it("types only the final text of an IME composition, as key presses", async () => {
    for (const type of ["down", "up"]) {
      send({ t: "input", kind: "mouse", payload: { type, x: 60, y: 115 } });
    }
    send({ t: "ime", text: "ab", isComposing: true });
    send({ t: "ime", text: "xyz", isComposing: false });
    const accel = process.platform === "darwin" ? "Meta" : "Control";
    for (const [type, key] of [
      ["down", accel],
      ["down", "a"],
      ["up", "a"],
      ["up", accel],
    ]) {
      send({ t: "input", kind: "key", payload: { type, key } });
    }
    send({ t: "input", kind: "clipboard", payload: { action: "copy" } });
    expect(await until(() => lastOf("clipboard"))).toMatchObject({ text: "XYZ" });
  });

  it("resizes the page to the viewer's stage", async () => {
    send({ t: "resize", w: 500, h: 600 });
    expect(await until(() => lastOf("viewport"))).toEqual({ t: "viewport", w: 500, h: 600 });
  });
});
