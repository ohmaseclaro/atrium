import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import type {
  Browser,
  BrowserContext,
  BrowserContextOptions,
  CDPSession,
  Cookie,
  Frame,
  Page,
} from "playwright";
import { WebSocket, WebSocketServer } from "ws";
import {
  chromium,
  defaultViewportSize,
  desktopContextHints,
  stealthLaunchOptions,
} from "./stealth-chromium.js";
import type {
  ClientCertificate,
  ClientMessage,
  ControlHolder,
  ControlState,
} from "@atriumjs/protocol";
import { parseClientMessage, type ServerMessage } from "@atriumjs/protocol";
import { GitHubDemoError, readGitHubIdentity, starDemoRepo } from "./github-demo.js";
import { guardNavigations } from "./navigation-guard.js";

export {
  DEMO_REPO,
  GitHubDemoError,
  type GitHubIdentity,
  readGitHubIdentity,
  starDemoRepo,
} from "./github-demo.js";
export { blockedPageHtml, guardNavigations } from "./navigation-guard.js";

/** Decoded client cert ready to hand to Playwright `newContext({ clientCertificates })`. */
type ClientCertificateRuntime = {
  origin: string;
  cert?: Buffer;
  key?: Buffer;
  pfx?: Buffer;
  passphrase?: string;
};

function decodeClientCertificates(
  list: ClientCertificate[] | undefined,
): ClientCertificateRuntime[] | undefined {
  if (!list?.length) return undefined;
  return list.map((c) => {
    const out: ClientCertificateRuntime = { origin: c.origin };
    if (c.certBase64) out.cert = Buffer.from(c.certBase64, "base64");
    if (c.keyBase64) out.key = Buffer.from(c.keyBase64, "base64");
    if (c.pfxBase64) out.pfx = Buffer.from(c.pfxBase64, "base64");
    if (c.passphrase != null) out.passphrase = c.passphrase;
    return out;
  });
}

function applyClientCertificates(
  base: BrowserContextOptions,
  certs: ClientCertificateRuntime[] | undefined,
): BrowserContextOptions {
  if (!certs?.length) return base;
  return { ...base, clientCertificates: certs as never };
}

export type WorkerServerOptions = {
  port: number;
  sharedSecret: string;
  /** Skip Playwright launch; emit a hello and immediate bye for CI or smoke tests. */
  dryRun?: boolean;
  /** Heap bytes soft cap for the whole worker process before evicting oldest session. */
  memorySoftCapBytes?: number;
  /**
   * Chromium headless mode. Default **headed** (`false`). Set `ATRIUM_WORKER_HEADLESS=1` in the
   * process env or pass `true` here for headless (e.g. CI without Xvfb).
   */
  headless?: boolean;
  /**
   * Registers `POST /internal/session/:id/github/{whoami,star}` (GitHub demo automation).
   * Off by default; enable for the official demo (`ATRIUM_GITHUB_DEMO=1`).
   */
  enableGitHubDemo?: boolean;
  /**
   * After every API→worker stream WebSocket has disconnected, destroy the Chromium session
   * following this idle delay (ms). `0` disables idle teardown (sessions only end on API DELETE
   * or worker shutdown). Default 30 minutes.
   */
  transportIdleMs?: number;
};

type Sink = { ws: WebSocket | null };

type ByeReason = Extract<ServerMessage, { t: "bye" }>["reason"];

type ScreencastFramePayload = { data: string; sessionId: number };

type LiveSession = {
  sessionId: string;
  sink: Sink;
  browser: Browser;
  context: BrowserContext;
  /** Active tab (same as `tabIds.get(activeTabId)`). */
  page: Page;
  tabIds: Map<string, Page>;
  pageToTabId: WeakMap<Page, string>;
  activeTabId: string;
  cdp: CDPSession;
  control: ControlState;
  /** Index into `SCREENCAST_LEVELS`. */
  screencast: { level: number };
  flow: FrameFlow;
  frameSeq: number;
  tabBroadcastTimer?: ReturnType<typeof setTimeout>;
  screencastFrameListener?: (payload: ScreencastFramePayload) => Promise<void>;
  /** Persisted across context rebuilds (e.g. `replaceLiveSessionStorage`). */
  clientCertificates?: ClientCertificateRuntime[];
  urlAllowlist?: string[];
  deviceScaleFactor: number;
  /** Size the viewer asked for with `resize`; new tabs open at it too. */
  viewportOverride?: { width: number; height: number };
  /** Inputs and resizes run in arrival order, so a tap lands before the text typed after it. */
  inputChain?: Promise<void>;
  /** Frame of the `<select>` the viewer is choosing for; see `wireSelectPicker`. */
  selectFrame?: Frame;
  /** Set by `watch_editables`; JSON of the last `editables` sent, to skip repeats. */
  editables?: { last: string; timer?: ReturnType<typeof setTimeout> };
};

/** Frame size while the page moves; a sharp still follows once it stops (see `scheduleSettle`). */
const SCREENCAST_LEVELS = [
  { scale: 1, quality: 70 },
  { scale: 0.75, quality: 60 },
  { scale: 0.5, quality: 50 },
];
const MAX_FRAMES_IN_FLIGHT = 5;

/**
 * Frames the viewer has not acknowledged yet. Old viewers never send `frame_ack`, so flow control
 * only starts with the first one.
 */
type FrameFlow = {
  acks: boolean;
  inFlight: Map<number, number>;
  /** Screencast frame whose CDP ack waits for the viewer, which pauses Chromium's capture. */
  held?: number;
  holds: number;
  minAckMs: number;
  queueMs: number;
  lastLevelChange: number;
  /** Something reached the viewer that the next sharp still should replace. */
  stale: boolean;
  settleTimer?: ReturnType<typeof setTimeout>;
};

function newFrameFlow(): FrameFlow {
  return {
    acks: false,
    inFlight: new Map(),
    holds: 0,
    minAckMs: Infinity,
    queueMs: 0,
    lastLevelChange: 0,
    stale: false,
  };
}

const sessions = new Map<string, LiveSession>();
/** Sessions whose browser is still launching; a second dial waits instead of launching another. */
const startingSessions = new Map<string, Promise<void>>();

const idleDestroyTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearIdleDestroy(sessionId: string): void {
  const t = idleDestroyTimers.get(sessionId);
  if (t) clearTimeout(t);
  idleDestroyTimers.delete(sessionId);
}

function scheduleIdleDestroy(sessionId: string, options: WorkerServerOptions): void {
  clearIdleDestroy(sessionId);
  const ms = options.transportIdleMs ?? 30 * 60_000;
  if (ms <= 0) return;
  idleDestroyTimers.set(
    sessionId,
    setTimeout(() => {
      idleDestroyTimers.delete(sessionId);
      const live = sessions.get(sessionId);
      if (!live || live.sink.ws != null) return;
      void destroyLiveSession(sessionId);
    }, ms),
  );
}

function secureTokenEquals(got: string, expected: string): boolean {
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

type PendingBootstrap = {
  storageState?: unknown;
  cookies?: unknown[];
  initialUrl?: string;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  clientCertificates?: ClientCertificate[];
  urlAllowlist?: string[];
};

const pendingBootstraps = new Map<string, PendingBootstrap>();

/** Control chosen via API before the viewer attaches; merged into the live session on connect. */
const pendingControl = new Map<string, ControlState>();

function parseBearer(auth: string | undefined): string | null {
  if (!auth || !auth.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim() || null;
}

function sendJson(sink: Sink, obj: unknown): void {
  const w = sink.ws;
  if (w && w.readyState === WebSocket.OPEN) {
    w.send(JSON.stringify(obj));
  }
}

export function internalPath(sessionId: string): string {
  return `/internal/stream/${sessionId}`;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const ch of req) {
    chunks.push(ch as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseBootstrapPayload(raw: unknown): PendingBootstrap | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const out: PendingBootstrap = {};
  if ("storageState" in o && o.storageState != null && typeof o.storageState === "object") {
    out.storageState = o.storageState;
  }
  if (Array.isArray(o.cookies)) out.cookies = o.cookies as unknown[];
  if (typeof o.initialUrl === "string" && o.initialUrl.length > 0) out.initialUrl = o.initialUrl;
  const vp = o.viewport;
  if (vp && typeof vp === "object") {
    const w = (vp as { w?: unknown }).w;
    const h = (vp as { h?: unknown }).h;
    if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
      out.viewport = { width: Math.floor(w), height: Math.floor(h) };
    }
  }
  const dsf = o.deviceScaleFactor;
  if (typeof dsf === "number" && dsf >= 1 && dsf <= 3) out.deviceScaleFactor = dsf;
  if (Array.isArray(o.clientCertificates)) {
    const valid: ClientCertificate[] = [];
    for (const item of o.clientCertificates) {
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      const origin = typeof c.origin === "string" ? c.origin : null;
      if (!origin) continue;
      const certBase64 = typeof c.certBase64 === "string" ? c.certBase64 : undefined;
      const keyBase64 = typeof c.keyBase64 === "string" ? c.keyBase64 : undefined;
      const pfxBase64 = typeof c.pfxBase64 === "string" ? c.pfxBase64 : undefined;
      const passphrase = typeof c.passphrase === "string" ? c.passphrase : undefined;
      const hasPem = certBase64 != null && keyBase64 != null;
      const hasPfx = pfxBase64 != null;
      if (!hasPem && !hasPfx) continue;
      valid.push({ origin, certBase64, keyBase64, pfxBase64, passphrase });
    }
    if (valid.length > 0) out.clientCertificates = valid;
  }
  if (Array.isArray(o.urlAllowlist)) {
    out.urlAllowlist = o.urlAllowlist.filter((p): p is string => typeof p === "string");
  }
  if (
    out.storageState === undefined &&
    (out.cookies?.length ?? 0) === 0 &&
    out.initialUrl === undefined &&
    out.viewport === undefined &&
    out.deviceScaleFactor === undefined &&
    (out.clientCertificates?.length ?? 0) === 0 &&
    out.urlAllowlist === undefined
  ) {
    return null;
  }
  return out;
}

function mouseButtonFromPayload(v: unknown): "left" | "right" | "middle" {
  const n = typeof v === "number" ? v : 0;
  if (n === 2) return "right";
  if (n === 1) return "middle";
  return "left";
}

const MAX_CLIPBOARD_CHARS = 200_000;

async function readPageSelectionText(page: Page): Promise<string> {
  try {
    return await page.evaluate(() => {
      const ae = document.activeElement;
      if (!ae) return window.getSelection()?.toString() ?? "";
      if (ae instanceof HTMLTextAreaElement || ae instanceof HTMLInputElement) {
        const s = ae.selectionStart ?? 0;
        const e = ae.selectionEnd ?? 0;
        if (e > s) return ae.value.slice(s, e);
        return "";
      }
      return window.getSelection()?.toString() ?? "";
    });
  } catch {
    return "";
  }
}

async function deletePageSelection(page: Page): Promise<void> {
  try {
    await page.evaluate(() => {
      const ae = document.activeElement;
      if (!ae) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) sel.deleteFromDocument();
        return;
      }
      if (ae instanceof HTMLTextAreaElement || ae instanceof HTMLInputElement) {
        const s = ae.selectionStart ?? 0;
        const e = ae.selectionEnd ?? 0;
        if (e > s) {
          const v = ae.value;
          ae.value = v.slice(0, s) + v.slice(e);
          ae.setSelectionRange(s, s);
          ae.dispatchEvent(new Event("input", { bubbles: true }));
          ae.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return;
      }
      if (ae instanceof HTMLElement && ae.isContentEditable) {
        document.execCommand?.("delete");
      }
    });
  } catch (e) {
    console.warn("[atrium-worker] deletePageSelection evaluate failed", e);
  }
}

async function dispatchClientInput(live: LiveSession, msg: ClientMessage): Promise<void> {
  if (live.control.holder !== "human") return;
  const page = live.page;
  if (msg.t === "select_choose") {
    const frame = live.selectFrame;
    live.selectFrame = undefined;
    await frame
      ?.evaluate(
        (i) => (window as { __atriumSelectChoose?: (i: number) => void }).__atriumSelectChoose?.(i),
        msg.index,
      )
      .catch(() => undefined);
    return;
  }
  if (msg.t === "input" && msg.kind === "mouse") {
    const p = msg.payload;
    const type = String(p.type ?? "");
    const x = Number(p.x);
    const y = Number(p.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const btn = mouseButtonFromPayload(p.button);
    if (type === "move") {
      await page.mouse.move(x, y);
      return;
    }
    const clickCount = Math.min(3, Math.max(1, Math.floor(Number(p.clickCount) || 1)));
    await page.mouse.move(x, y);
    if (type === "down") await page.mouse.down({ button: btn, clickCount });
    else if (type === "up") await page.mouse.up({ button: btn, clickCount });
    return;
  }
  if (msg.t === "input" && msg.kind === "wheel") {
    const p = msg.payload;
    const deltaY = Number(p.deltaY ?? 0);
    const deltaX = Number(p.deltaX ?? 0);
    if (!Number.isFinite(deltaY) && !Number.isFinite(deltaX)) return;
    // Wheel scrolls whatever is under the pointer, so put it where the viewer scrolled.
    const x = Number(p.x);
    const y = Number(p.y);
    if (Number.isFinite(x) && Number.isFinite(y)) await page.mouse.move(x, y);
    await page.mouse.wheel(deltaX || 0, deltaY || 0);
    return;
  }
  if (msg.t === "ime") {
    // Partial composition text would be inserted again with every update; only the final text counts.
    if (msg.isComposing) return;
    const text = typeof msg.text === "string" ? msg.text : "";
    if (!text) return;
    // Typed characters go out as key presses, so pages that listen for keydown or keyup see
    // them; long text (a paste, an autofill) is inserted in one go.
    if (text.length <= 32) await page.keyboard.type(text);
    else await page.keyboard.insertText(text);
    return;
  }
  if (msg.t === "input" && msg.kind === "clipboard") {
    const p = msg.payload as { action?: unknown; text?: unknown };
    const action = String(p.action ?? "");
    if (action === "paste") {
      const raw = typeof p.text === "string" ? p.text : "";
      const text = raw.slice(0, MAX_CLIPBOARD_CHARS);
      if (!text) return;
      await page.keyboard.insertText(text);
      return;
    }
    // Always answer, even with nothing selected: the viewer is holding a clipboard write open.
    if (action === "copy") {
      const text = (await readPageSelectionText(page)).slice(0, MAX_CLIPBOARD_CHARS);
      sendJson(live.sink, { t: "clipboard", action: "copy", text });
      return;
    }
    if (action === "cut") {
      const text = (await readPageSelectionText(page)).slice(0, MAX_CLIPBOARD_CHARS);
      sendJson(live.sink, { t: "clipboard", action: "cut", text });
      if (text) await deletePageSelection(page);
      return;
    }
    return;
  }
  if (msg.t === "input" && msg.kind === "key") {
    const p = msg.payload;
    const phase = String(p.type ?? "down");
    const key = String(p.key ?? "");
    const code = String((p as { code?: unknown }).code ?? "");
    if (!key && !code) return;
    const modifierByCode: Record<string, string> = {
      MetaLeft: "Meta",
      MetaRight: "Meta",
      ControlLeft: "Control",
      ControlRight: "Control",
      ShiftLeft: "Shift",
      ShiftRight: "Shift",
      AltLeft: "Alt",
      AltRight: "Alt",
    };
    const spec = key || modifierByCode[code] || code;
    if (phase === "up") await page.keyboard.up(spec);
    else await page.keyboard.down(spec);
  }
}

function enqueueInput(live: LiveSession, run: () => Promise<void>): void {
  live.inputChain = (live.inputChain ?? Promise.resolve())
    .then(run)
    .catch((e) => console.warn("[atrium-worker] input failed", e));
}

async function resizeLiveViewport(live: LiveSession, w: number, h: number): Promise<void> {
  if (!Number.isFinite(w) || !Number.isFinite(h)) return;
  const size = {
    width: Math.round(Math.min(3840, Math.max(240, w))),
    height: Math.round(Math.min(2160, Math.max(240, h))),
  };
  const now = live.page.viewportSize();
  if (now && now.width === size.width && now.height === size.height) return;
  live.viewportOverride = size;
  for (const pg of live.tabIds.values()) {
    await pg.setViewportSize(size).catch(() => undefined);
  }
  await stopScreencastPipeline(live);
  await startScreencastPipeline(live);
  emitActiveViewport(live);
}

/** Visible text fields of the active page's main frame, in viewport pixels. */
async function readEditables(
  page: Page,
): Promise<{ x: number; y: number; w: number; h: number; kind: string }[]> {
  return page.evaluate(() => {
    const notText = new Set([
      "hidden",
      "checkbox",
      "radio",
      "button",
      "submit",
      "reset",
      "file",
      "image",
      "range",
      "color",
    ]);
    const out: { x: number; y: number; w: number; h: number; kind: string }[] = [];
    const els = document.querySelectorAll<HTMLElement>(
      "input, textarea, [contenteditable]:not([contenteditable='false'])",
    );
    for (const el of els) {
      let kind = "text";
      if (el instanceof HTMLInputElement) {
        if (notText.has(el.type) || el.disabled || el.readOnly) continue;
        kind = el.type;
      } else if (el instanceof HTMLTextAreaElement) {
        if (el.disabled || el.readOnly) continue;
        kind = "textarea";
      } else if (!el.isContentEditable) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
      out.push({ x: r.left, y: r.top, w: r.width, h: r.height, kind });
      if (out.length >= 100) break;
    }
    return out;
  });
}

/** At most one read per 250 ms, always one after the last frame of a burst. */
function scheduleEditables(live: LiveSession): void {
  const ed = live.editables;
  if (!ed || ed.timer) return;
  ed.timer = setTimeout(() => {
    ed.timer = undefined;
    if (sessions.get(live.sessionId) !== live) return;
    readEditables(live.page)
      .then((rects) => {
        const json = JSON.stringify(rects);
        if (json === ed.last) return;
        ed.last = json;
        sendJson(live.sink, { t: "editables", rects });
      })
      .catch(() => undefined);
  }, 250);
}

async function stopScreencastPipeline(live: LiveSession): Promise<void> {
  live.flow.held = undefined;
  if (live.flow.settleTimer) clearTimeout(live.flow.settleTimer);
  live.flow.settleTimer = undefined;
  await live.cdp.send("Page.stopScreencast").catch(() => undefined);
  if (live.screencastFrameListener) {
    live.cdp.off("Page.screencastFrame", live.screencastFrameListener);
    live.screencastFrameListener = undefined;
  }
}

function sendFrame(live: LiveSession, w: WebSocket, base64: string): void {
  live.frameSeq += 1;
  sendJson(live.sink, { t: "frame", seq: live.frameSeq, ts: Date.now(), mime: "image/jpeg" });
  w.send(Buffer.from(base64, "base64"));
  if (live.flow.acks) live.flow.inFlight.set(live.frameSeq, Date.now());
}

async function applyScreencast(live: LiveSession): Promise<void> {
  const vp = live.page.viewportSize() ?? { width: 1280, height: 800 };
  const { scale, quality } = SCREENCAST_LEVELS[live.screencast.level];
  await live.cdp.send("Page.stopScreencast").catch(() => undefined);
  live.flow.held = undefined;
  await live.cdp.send("Page.startScreencast", {
    format: "jpeg",
    quality,
    maxWidth: Math.round(Math.min(vp.width * live.deviceScaleFactor, 2560) * scale),
    maxHeight: Math.round(Math.min(vp.height * live.deviceScaleFactor, 2560) * scale),
    everyNthFrame: 1,
  });
}

/** Once the page stops changing, replace a reduced or possibly stale frame with a sharp one. */
function scheduleSettle(live: LiveSession): void {
  const flow = live.flow;
  if (flow.settleTimer) clearTimeout(flow.settleTimer);
  flow.settleTimer = setTimeout(() => {
    flow.settleTimer = undefined;
    if (sessions.get(live.sessionId) !== live || !flow.stale || flow.held != null) return;
    const cdp = live.cdp;
    void cdp
      .send("Page.captureScreenshot", { format: "jpeg", quality: 85 })
      .then(({ data }) => {
        const w = live.sink.ws;
        if (live.cdp !== cdp || !w || w.readyState !== WebSocket.OPEN) return;
        flow.stale = false;
        sendFrame(live, w, data);
      })
      .catch(() => undefined);
  }, 300);
}

/** Moves between frame sizes on the queueing delay the viewer's acks show, not on round-trip time. */
function onFrameAck(live: LiveSession, seq: number): void {
  const flow = live.flow;
  flow.acks = true;
  const sentAt = flow.inFlight.get(seq);
  for (const s of flow.inFlight.keys()) if (s <= seq) flow.inFlight.delete(s);
  if (sentAt != null) {
    const ms = Date.now() - sentAt;
    flow.minAckMs = Math.min(flow.minAckMs, ms);
    flow.queueMs = flow.queueMs * 0.7 + (ms - flow.minAckMs) * 0.3;
    const now = Date.now();
    const level = live.screencast.level;
    const next =
      flow.queueMs > 120 && now - flow.lastLevelChange > 1000
        ? Math.min(SCREENCAST_LEVELS.length - 1, level + 1)
        : flow.queueMs < 25 && now - flow.lastLevelChange > 4000
          ? Math.max(0, level - 1)
          : level;
    if (next !== level) {
      live.screencast.level = next;
      flow.lastLevelChange = now;
      flow.queueMs = 0;
      enqueueInput(live, () => applyScreencast(live));
    }
  }
  if (flow.held != null && flow.inFlight.size < MAX_FRAMES_IN_FLIGHT) {
    const id = flow.held;
    flow.held = undefined;
    void live.cdp.send("Page.screencastFrameAck", { sessionId: id }).catch(() => undefined);
    scheduleSettle(live);
  }
}

async function startScreencastPipeline(live: LiveSession): Promise<void> {
  const sink = live.sink;
  await applyScreencast(live);

  const onFrame = async (payload: ScreencastFramePayload): Promise<void> => {
    const ack = () =>
      live.cdp
        .send("Page.screencastFrameAck", { sessionId: payload.sessionId })
        .catch(() => undefined);
    const w = sink.ws;
    // A viewer that does not ack (older @atriumjs/react) only gets frames its socket can take.
    if (!w || w.readyState !== WebSocket.OPEN || w.bufferedAmount > 4_000_000) {
      await ack();
      return;
    }
    sendFrame(live, w, payload.data);
    scheduleEditables(live);
    const flow = live.flow;
    if (flow.acks) {
      if (live.screencast.level > 0) flow.stale = true;
      scheduleSettle(live);
    }
    if (flow.acks && flow.inFlight.size >= MAX_FRAMES_IN_FLIGHT) {
      const hold = (flow.holds += 1);
      flow.held = payload.sessionId;
      flow.stale = true;
      // Acks lost with a dropped viewer must not freeze the stream.
      setTimeout(() => {
        if (live.flow !== flow || flow.held == null || flow.holds !== hold) return;
        flow.inFlight.clear();
        flow.held = undefined;
        void ack();
        scheduleSettle(live);
      }, 2000);
      return;
    }
    await ack();
  };
  live.screencastFrameListener = onFrame;
  live.cdp.on("Page.screencastFrame", onFrame);
}

async function broadcastTabsState(live: LiveSession): Promise<void> {
  const tabs: { id: string; url: string; title: string; active: boolean }[] = [];
  for (const [id, tabPage] of live.tabIds) {
    const title = await tabPage.title().catch(() => "");
    tabs.push({
      id,
      url: tabPage.url(),
      title,
      active: id === live.activeTabId,
    });
  }
  sendJson(live.sink, { t: "tabs", tabs });
}

function scheduleTabsBroadcast(live: LiveSession): void {
  if (live.tabBroadcastTimer) clearTimeout(live.tabBroadcastTimer);
  live.tabBroadcastTimer = setTimeout(() => {
    live.tabBroadcastTimer = undefined;
    void broadcastTabsState(live);
  }, 80);
}

async function emitActiveNavigateTitle(live: LiveSession): Promise<void> {
  const pg = live.tabIds.get(live.activeTabId);
  if (!pg) return;
  sendJson(live.sink, { t: "navigate", url: pg.url() });
  const title = await pg.title().catch(() => "");
  sendJson(live.sink, { t: "title", title });
}

/**
 * Emit a `viewport` JSON message reflecting the active page's actual size so the viewer
 * scales pointer events correctly even when popups (e.g. OAuth windows) have a different
 * viewport from the original tab.
 */
function emitActiveViewport(live: LiveSession): void {
  const pg = live.tabIds.get(live.activeTabId);
  if (!pg) return;
  const vp = pg.viewportSize();
  if (!vp) return;
  sendJson(live.sink, { t: "viewport", w: vp.width, h: vp.height });
}

function wireTabPage(live: LiveSession, tabId: string, page: Page): void {
  page.on("framenavigated", () => {
    scheduleTabsBroadcast(live);
    if (live.activeTabId === tabId) {
      void emitActiveNavigateTitle(live);
    }
  });
  page.on("close", () => {
    // Pages also close while the session or its context is torn down; nothing to switch to then.
    if (sessions.get(live.sessionId) !== live || live.tabIds.get(tabId) !== page) return;
    onTabPageClosed(live, tabId).catch((e) => console.warn("[atrium-worker] tab close", e));
  });
}

async function onTabPageClosed(live: LiveSession, tabId: string): Promise<void> {
  live.tabIds.delete(tabId);
  if (live.activeTabId !== tabId) {
    scheduleTabsBroadcast(live);
    return;
  }
  const nextId = live.tabIds.keys().next().value as string | undefined;
  if (nextId) {
    await switchActiveTab(live, nextId);
  } else {
    await destroyLiveSession(live.sessionId);
  }
}

async function switchActiveTab(live: LiveSession, tabId: string): Promise<void> {
  const pg = live.tabIds.get(tabId);
  if (!pg) return;
  live.page = pg;
  live.activeTabId = tabId;
  await stopScreencastPipeline(live);
  await live.cdp.detach().catch(() => undefined);
  live.cdp = await live.context.newCDPSession(pg);
  await startScreencastPipeline(live);
  scheduleTabsBroadcast(live);
  emitActiveViewport(live);
  if (live.editables) live.editables.last = "";
  scheduleEditables(live);
  await emitActiveNavigateTitle(live);
}

async function onNewPageFromContext(live: LiveSession, newPage: Page): Promise<void> {
  const id = randomUUID();
  live.tabIds.set(id, newPage);
  live.pageToTabId.set(newPage, id);
  wireTabPage(live, id, newPage);
  if (live.viewportOverride)
    await newPage.setViewportSize(live.viewportOverride).catch(() => undefined);
  await switchActiveTab(live, id);
}

function wireContextNewTabListener(live: LiveSession): void {
  live.context.on("page", (p) => {
    onNewPageFromContext(live, p).catch((e) => console.warn("[atrium-worker] new tab", e));
  });
}

/**
 * Init script injected into every page of a context. Goal: make WebAuthn appear
 * **unsupported** so well-behaved sites don't even offer "Sign in with passkey", and any
 * site that tries anyway fails fast (so the user sees password / OTP fallback immediately).
 *
 * - Pre-empt feature checks: `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable`
 *   and `isConditionalMediationAvailable` return `false`. Conditional UI mediation auto-rejects.
 * - Wrap `navigator.credentials.{get,create}` with `publicKey`: throw `NotAllowedError`
 *   immediately and notify the worker via the `__atriumWebAuthnRequest` binding (telemetry only;
 *   the call doesn't await any decision).
 */
const WEBAUTHN_INIT_SCRIPT = `
(() => {
  function notify(ceremony, options) {
    try {
      const pk = options && options.publicKey;
      const rpId = ceremony === "get" ? (pk && pk.rpId) : (pk && pk.rp && pk.rp.id);
      const fn = window.__atriumWebAuthnRequest;
      if (typeof fn !== "function") return;
      Promise.resolve(fn({
        ceremony,
        rpId: rpId || null,
        origin: location.origin,
      })).catch(function () {});
    } catch (_e) { /* noop */ }
  }
  try {
    if (window.PublicKeyCredential) {
      PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = function () {
        return Promise.resolve(false);
      };
      PublicKeyCredential.isConditionalMediationAvailable = function () {
        return Promise.resolve(false);
      };
    }
  } catch (_e) { /* noop */ }
  if (!navigator || !navigator.credentials) return;
  const c = navigator.credentials;
  const origGet = typeof c.get === "function" ? c.get.bind(c) : null;
  const origCreate = typeof c.create === "function" ? c.create.bind(c) : null;
  if (origGet) {
    c.get = async function (options) {
      if (!options || !options.publicKey) return origGet(options);
      notify("get", options);
      throw new DOMException("Passkeys are not supported in this remote browser", "NotAllowedError");
    };
  }
  if (origCreate) {
    c.create = async function (options) {
      if (!options || !options.publicKey) return origCreate(options);
      notify("create", options);
      throw new DOMException("Passkeys are not supported in this remote browser", "NotAllowedError");
    };
  }
})();
`;

/**
 * Fire-and-forget telemetry: the page-side init script throws `NotAllowedError` immediately
 * regardless of the binding's resolution, so we just emit `webauthn_required` for the viewer
 * (used to show a brief toast) and return. No pending decision map needed.
 */
function notifyWebAuthnAttempt(live: LiveSession, payload: unknown): "dismiss" {
  const p = (payload ?? {}) as Record<string, unknown>;
  const ceremony = p.ceremony === "create" ? "create" : "get";
  const rpId = typeof p.rpId === "string" && p.rpId ? p.rpId : undefined;
  const origin = typeof p.origin === "string" && p.origin ? p.origin : undefined;
  const id = randomUUID();
  sendJson(live.sink, { t: "webauthn_required", id, ceremony, rpId, origin });
  return "dismiss";
}

async function wireWebAuthnGate(live: LiveSession): Promise<void> {
  await live.context
    .exposeBinding("__atriumWebAuthnRequest", (_source, payload: unknown) => {
      return notifyWebAuthnAttempt(live, payload);
    })
    .catch(() => undefined);
  await addPageScript(live, WEBAUTHN_INIT_SCRIPT);
}

/**
 * A native `<select>` list opens in its own window, which the screencast never shows, so a click on
 * one is kept from opening it and the viewer is sent the options to draw instead.
 */
const SELECT_INIT_SCRIPT = `
(() => {
  if (window.__atriumSelectChoose) return;
  let pending = null;
  window.addEventListener("mousedown", (e) => {
    const s = e.target instanceof Element ? e.target.closest("select") : null;
    if (!s || s.multiple || s.size > 1 || s.disabled || e.button !== 0) return;
    e.preventDefault();
    s.focus();
    pending = s;
    const open = window.__atriumSelectOpen;
    if (typeof open !== "function") return;
    open({
      options: Array.from(s.options, (o) => ({ label: o.label, disabled: o.disabled })),
      selected: s.selectedIndex,
    }).catch(() => {});
  }, true);
  Object.defineProperty(window, "__atriumSelectChoose", {
    value: (i) => {
      const s = pending;
      pending = null;
      const o = s && s.isConnected ? s.options[i] : null;
      if (!o || o.disabled || s.selectedIndex === i) return;
      s.selectedIndex = i;
      s.dispatchEvent(new Event("input", { bubbles: true }));
      s.dispatchEvent(new Event("change", { bubbles: true }));
    },
  });
})();
`;

async function wireSelectPicker(live: LiveSession): Promise<void> {
  await live.context
    .exposeBinding("__atriumSelectOpen", (source, payload: unknown) => {
      if (live.control.holder !== "human" || source.page !== live.page) return;
      const p = (payload ?? {}) as { options?: unknown; selected?: unknown };
      if (!Array.isArray(p.options)) return;
      live.selectFrame = source.frame;
      sendJson(live.sink, {
        t: "select_open",
        options: p.options.slice(0, 1000).map((o: { label?: unknown; disabled?: unknown }) => ({
          label: String(o?.label ?? "").slice(0, 200),
          disabled: o?.disabled === true,
        })),
        selected: typeof p.selected === "number" ? p.selected : -1,
      });
    })
    .catch(() => undefined);
  await addPageScript(live, SELECT_INIT_SCRIPT);
}

/** Runs `content` in every document from now on, and in the ones already open. */
async function addPageScript(live: LiveSession, content: string): Promise<void> {
  await live.context.addInitScript({ content });
  for (const page of live.context.pages()) {
    for (const frame of page.frames()) await frame.evaluate(content).catch(() => undefined);
  }
}

function registerFirstTab(live: LiveSession, page: Page, tabId: string): void {
  live.tabIds.set(tabId, page);
  live.pageToTabId.set(page, tabId);
  live.activeTabId = tabId;
  live.page = page;
  wireTabPage(live, tabId, page);
}

async function handleTabClientMessage(live: LiveSession, msg: ClientMessage): Promise<void> {
  if (msg.t === "tab_activate") {
    if (msg.tabId !== live.activeTabId) {
      await switchActiveTab(live, msg.tabId);
    }
    return;
  }
  if (msg.t === "tab_close") {
    if (live.tabIds.size <= 1) return;
    const pg = live.tabIds.get(msg.tabId);
    if (!pg) return;
    await pg.close().catch(() => undefined);
    return;
  }
  if (msg.t === "reload") {
    await live.page.reload({ waitUntil: "domcontentloaded" }).catch(() => undefined);
    return;
  }
  if (msg.t === "back") {
    await live.page.goBack().catch(() => undefined);
    return;
  }
  if (msg.t === "forward") {
    await live.page.goForward().catch(() => undefined);
  }
}

async function handleInternalHttp(
  req: IncomingMessage,
  res: ServerResponse,
  options: WorkerServerOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  /** Unauthenticated probes (e.g. `wait-on http-get://…` before the API dials in). */
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/healthz")) {
    return false;
  }

  const token = parseBearer(req.headers.authorization);
  if (!token || !secureTokenEquals(token, options.sharedSecret)) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return true;
  }
  const mNav = /^\/internal\/session\/([^/]+)\/navigate$/.exec(url.pathname);
  const mCook = /^\/internal\/session\/([^/]+)\/cookies$/.exec(url.pathname);
  const mStore = /^\/internal\/session\/([^/]+)\/storage-state$/.exec(url.pathname);
  const mBoot = /^\/internal\/session\/([^/]+)\/bootstrap$/.exec(url.pathname);
  const mApply = /^\/internal\/session\/([^/]+)\/apply-session$/.exec(url.pathname);
  const mPend = /^\/internal\/session\/([^/]+)\/pending-bootstrap$/.exec(url.pathname);
  const mCtrl = /^\/internal\/session\/([^/]+)\/control$/.exec(url.pathname);
  const mGh = /^\/internal\/session\/([^/]+)\/github\/(whoami|star)$/.exec(url.pathname);

  if (req.method === "DELETE" && mPend) {
    const sessionId = decodeURIComponent(mPend[1]);
    pendingBootstraps.delete(sessionId);
    pendingControl.delete(sessionId);
    const reason = url.searchParams.get("reason");
    await destroyLiveSession(
      sessionId,
      reason === "idle" || reason === "evicted" ? reason : "destroyed",
    );
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.method === "POST" && mCtrl) {
    const sessionId = decodeURIComponent(mCtrl[1]);
    const body = (await readJsonBody(req)) as { holder?: string };
    const h = body.holder;
    if (h !== "human" && h !== "agent" && h !== "idle") {
      writeJson(res, 400, { error: "invalid_holder" });
      return true;
    }
    const holder = h as ControlHolder;
    const nowMs = Date.now();
    const state: ControlState = { holder, since: nowMs };
    const live = sessions.get(sessionId);
    if (live) {
      live.control = state;
      sendJson(live.sink, { t: "control", holder: state.holder, reason: "api" });
    } else {
      pendingControl.set(sessionId, state);
    }
    res.writeHead(204);
    res.end();
    return true;
  }

  if (options.enableGitHubDemo === true && req.method === "POST" && mGh) {
    if (options.dryRun) {
      writeJson(res, 501, { error: "dry_run" });
      return true;
    }
    const live = sessions.get(decodeURIComponent(mGh[1]));
    if (!live) {
      writeJson(res, 404, { error: "session_not_active" });
      return true;
    }
    if (live.control.holder !== "agent") {
      writeJson(res, 409, { error: "control_must_be_agent" });
      return true;
    }
    try {
      const result =
        mGh[2] === "whoami" ? await readGitHubIdentity(live.page) : await starDemoRepo(live.page);
      writeJson(res, 200, result);
    } catch (e) {
      if (e instanceof GitHubDemoError) {
        writeJson(res, e.code === "github_not_signed_in" ? 409 : 500, {
          error: e.code,
          message: e.message,
        });
      } else {
        writeJson(res, 500, {
          error: "github_demo_failed",
          message: e instanceof Error ? e.message : "unknown",
        });
      }
    }
    return true;
  }

  if (req.method === "POST" && mBoot) {
    const sessionId = decodeURIComponent(mBoot[1]);
    if (options.dryRun) {
      res.writeHead(204);
      res.end();
      return true;
    }
    if (sessions.has(sessionId)) {
      writeJson(res, 409, { error: "session_already_live" });
      return true;
    }
    const body = await readJsonBody(req);
    const pending = parseBootstrapPayload(body);
    if (!pending) {
      writeJson(res, 400, { error: "empty_bootstrap" });
      return true;
    }
    pendingBootstraps.set(sessionId, pending);
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.method === "POST" && mApply) {
    const sessionId = decodeURIComponent(mApply[1]);
    if (options.dryRun) {
      writeJson(res, 501, { error: "dry_run" });
      return true;
    }
    const live = sessions.get(sessionId);
    if (!live) {
      writeJson(res, 404, { error: "session_not_active" });
      return true;
    }
    const body = (await readJsonBody(req)) as { storageState?: unknown; cookies?: unknown[] };
    const hasState =
      body.storageState !== undefined &&
      body.storageState !== null &&
      typeof body.storageState === "object";
    const hasCookies = Array.isArray(body.cookies) && body.cookies.length > 0;
    if (!hasState && !hasCookies) {
      writeJson(res, 400, { error: "missing_storageState_or_cookies" });
      return true;
    }
    try {
      await replaceLiveSessionStorage(live, {
        storageState: hasState ? body.storageState : undefined,
        cookies: hasCookies ? body.cookies : undefined,
      });
    } catch (e) {
      writeJson(res, 400, {
        error: "apply_failed",
        message: e instanceof Error ? e.message : "unknown",
      });
      return true;
    }
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.method === "POST" && mNav) {
    const sessionId = decodeURIComponent(mNav[1]);
    const body = (await readJsonBody(req)) as { url?: string };
    if (!body.url) {
      writeJson(res, 400, { error: "missing_url" });
      return true;
    }
    const live = sessions.get(sessionId);
    if (!live) {
      writeJson(res, 404, { error: "session_not_active" });
      return true;
    }
    await live.page.goto(body.url, { waitUntil: "domcontentloaded" });
    res.writeHead(204);
    res.end();
    return true;
  }
  if (req.method === "GET" && mCook) {
    const sessionId = decodeURIComponent(mCook[1]);
    const live = sessions.get(sessionId);
    if (!live) {
      writeJson(res, 404, { error: "session_not_active" });
      return true;
    }
    const cookies = await live.context.cookies();
    writeJson(res, 200, cookies);
    return true;
  }
  if (req.method === "GET" && mStore) {
    const sessionId = decodeURIComponent(mStore[1]);
    const live = sessions.get(sessionId);
    if (!live) {
      writeJson(res, 404, { error: "session_not_active" });
      return true;
    }
    const state = await live.context.storageState();
    writeJson(res, 200, state);
    return true;
  }
  return false;
}

async function destroyLiveSession(
  sessionId: string,
  reason: ByeReason = "destroyed",
): Promise<void> {
  clearIdleDestroy(sessionId);
  const live = sessions.get(sessionId);
  if (!live) return;
  sessions.delete(sessionId);
  const viewer = live.sink.ws;
  sendJson(live.sink, { t: "bye", reason });
  live.sink.ws = null;
  viewer?.close();
  pendingBootstraps.delete(sessionId);
  pendingControl.delete(sessionId);
  if (live.tabBroadcastTimer) clearTimeout(live.tabBroadcastTimer);
  try {
    await live.context.close();
  } catch (e) {
    console.warn("[atrium-worker] context.close during destroy", e);
  }
  try {
    await live.browser.close();
  } catch (e) {
    console.warn("[atrium-worker] browser.close during destroy", e);
  }
}

async function replaceLiveSessionStorage(
  live: LiveSession,
  payload: { storageState?: unknown; cookies?: unknown[] },
): Promise<void> {
  await stopScreencastPipeline(live);
  if (live.tabBroadcastTimer) clearTimeout(live.tabBroadcastTimer);
  live.tabBroadcastTimer = undefined;

  const size = live.page.viewportSize() ?? { width: 1280, height: 800 };

  await live.context.close().catch(() => undefined);

  const hints = applyClientCertificates(
    desktopContextHints(size, live.deviceScaleFactor),
    live.clientCertificates,
  );
  let context: BrowserContext;
  if (payload.storageState != null && typeof payload.storageState === "object") {
    context = await live.browser.newContext({
      ...hints,
      storageState: payload.storageState as never,
    });
  } else {
    context = await live.browser.newContext({ ...hints });
    if (payload.cookies?.length) {
      await context.addCookies(payload.cookies as Cookie[]);
    }
  }
  await guardNavigations(context, live.urlAllowlist);

  const page = await context.newPage();
  await page.goto("about:blank", { waitUntil: "domcontentloaded" });
  const cdp = await context.newCDPSession(page);

  const firstId = randomUUID();
  live.context = context;
  live.tabIds = new Map();
  live.pageToTabId = new WeakMap();
  registerFirstTab(live, page, firstId);
  live.cdp = cdp;
  live.frameSeq = 0;
  live.screencast = { level: 0 };
  wireContextNewTabListener(live);
  await wireWebAuthnGate(live);
  await wireSelectPicker(live);

  await startScreencastPipeline(live);
  void broadcastTabsState(live);
}

function evictOldestIfMemoryPressure(options: WorkerServerOptions): void {
  const cap = options.memorySoftCapBytes ?? 0;
  if (!cap) return;
  if (process.memoryUsage().heapUsed < cap) return;
  const first = sessions.keys().next().value as string | undefined;
  if (first) void destroyLiveSession(first, "evicted");
}

function isHeadless(options: WorkerServerOptions): boolean {
  return options.headless ?? process.env.ATRIUM_WORKER_HEADLESS === "1";
}

/** Headed Chromium needs the X server named by `DISPLAY` (Xvfb in the Docker image). */
function displayReachable(): Promise<boolean> {
  const m = /^:(\d+)/.exec(process.env.DISPLAY ?? "");
  if (!m) return Promise.resolve(true);
  return new Promise((resolve) => {
    const sock = connect(`/tmp/.X11-unix/X${m[1]}`);
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });
}

export async function startWorkerServer(options: WorkerServerOptions): Promise<{
  close: () => Promise<void>;
  port: number;
}> {
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer(async (req, res) => {
    if (await handleInternalHttp(req, res, options)) return;
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "GET" || (path !== "/" && path !== "/healthz")) {
      writeJson(res, 404, { error: "not_found" });
      return;
    }
    const ok = options.dryRun || isHeadless(options) || (await displayReachable());
    res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        ok ? { ok, role: "atrium-worker" } : { ok, role: "atrium-worker", error: "display_down" },
      ),
    );
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "internal" || parts[1] !== "stream" || !parts[2]) {
      socket.destroy();
      return;
    }
    const token = parseBearer(req.headers.authorization);
    if (!token || !secureTokenEquals(token, options.sharedSecret)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const sessionId = parts[2];
    wss.handleUpgrade(req, socket, head, (ws) => {
      void attachSessionPipeline(ws, sessionId, options);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    /** `0.0.0.0` ensures IPv4 (e.g. `127.0.0.1` from wait-on / dial clients) works when the host would otherwise bind IPv6-only (`::`). */
    server.listen(options.port, "0.0.0.0", () => resolve());
  });

  const addr = server.address();
  const port =
    typeof addr === "object" && addr !== null && "port" in addr
      ? (addr as { port: number }).port
      : options.port;

  let memoryTimer: ReturnType<typeof setInterval> | undefined;
  if ((options.memorySoftCapBytes ?? 0) > 0) {
    memoryTimer = setInterval(() => evictOldestIfMemoryPressure(options), 5000);
  }

  return {
    port,
    close: async () => {
      if (memoryTimer) clearInterval(memoryTimer);
      for (const id of [...idleDestroyTimers.keys()]) {
        clearIdleDestroy(id);
      }
      pendingBootstraps.clear();
      pendingControl.clear();
      for (const id of [...sessions.keys()]) {
        await destroyLiveSession(id);
      }
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => (err ? reject(err) : resolve()));
      });
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function wireDialSocket(
  live: LiveSession,
  ws: WebSocket,
  sessionId: string,
  options: WorkerServerOptions,
): void {
  clearIdleDestroy(sessionId);
  const sink = live.sink;
  const prev = sink.ws;
  if (prev && prev !== ws) {
    try {
      // Only our handler: the WebSocketServer's own "close" listener must stay to untrack it.
      prev.removeAllListeners("message");
      if (prev.readyState === WebSocket.OPEN) prev.close();
    } catch (e) {
      console.warn("[atrium-worker] close previous dial socket", e);
    }
  }
  sink.ws = ws;
  if (live.flow.settleTimer) clearTimeout(live.flow.settleTimer);
  live.flow = newFrameFlow();

  ws.on("message", async (raw) => {
    const liveNow = sessions.get(sessionId);
    if (!liveNow) return;
    const data = raw.toString();
    try {
      const msg = parseClientMessage(JSON.parse(data));
      if (msg.t === "ping") {
        sendJson(liveNow.sink, { t: "pong" });
        return;
      }
      if (msg.t === "frame_ack") {
        onFrameAck(liveNow, msg.seq);
        return;
      }
      if (
        msg.t === "tab_activate" ||
        msg.t === "tab_close" ||
        msg.t === "reload" ||
        msg.t === "back" ||
        msg.t === "forward"
      ) {
        await handleTabClientMessage(liveNow, msg);
        return;
      }
      if (msg.t === "navigate") {
        await liveNow.page.goto(msg.url, { waitUntil: "domcontentloaded" }).catch((err) => {
          console.warn("[atrium-worker] WS navigate failed", err);
        });
        return;
      }
      if (msg.t === "request_control" || msg.t === "release_control") {
        // Viewer-initiated control change. Authoritative source-of-truth lives in the
        // host app's session store via POST /sessions/:id/control; this WS path mirrors
        // the new holder locally and broadcasts so the active viewer sees the change
        // immediately. Hosts that need cross-node consistency should still call the HTTP
        // endpoint for any state that other API nodes need to read.
        const next: ControlHolder = msg.t === "request_control" ? "human" : "agent";
        liveNow.control = { holder: next, since: Date.now() };
        sendJson(liveNow.sink, { t: "control", holder: next });
        return;
      }
      if (msg.t === "webauthn_decision") {
        return;
      }
      if (msg.t === "resize") {
        enqueueInput(liveNow, () => resizeLiveViewport(liveNow, msg.w, msg.h));
        return;
      }
      if (msg.t === "watch_editables") {
        liveNow.editables ??= { last: "" };
        scheduleEditables(liveNow);
        return;
      }
      enqueueInput(liveNow, () => dispatchClientInput(liveNow, msg));
    } catch (e) {
      console.warn("[atrium-worker] dial message parse/handle error", e);
    }
  });

  ws.on("close", () => {
    if (sink.ws === ws) {
      sink.ws = null;
      scheduleIdleDestroy(sessionId, options);
    }
  });
}

async function attachDryPipeline(ws: WebSocket, sessionId: string): Promise<void> {
  const now = () => Date.now();
  const control: ControlState = { holder: "agent", since: now() };
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        t: "hello",
        sessionId,
        control,
        viewport: { w: 1280, h: 800 },
      }),
    );
    ws.send(JSON.stringify({ t: "bye", reason: "destroyed" }));
  }
  ws.close();
}

async function attachSessionPipeline(
  ws: WebSocket,
  sessionId: string,
  options: WorkerServerOptions,
): Promise<void> {
  if (options.dryRun) {
    await attachDryPipeline(ws, sessionId);
    return;
  }

  const starting = startingSessions.get(sessionId);
  if (starting) {
    await starting;
    if (!sessions.has(sessionId)) {
      sendJson({ ws }, { t: "bye", reason: "error" });
      ws.close();
      return;
    }
  }

  const existing = sessions.get(sessionId);
  if (existing) {
    wireDialSocket(existing, ws, sessionId, options);
    const vp = existing.page.viewportSize() ?? { width: 1280, height: 800 };
    sendJson(existing.sink, {
      t: "hello",
      sessionId,
      control: existing.control,
      viewport: { w: vp.width, h: vp.height },
      frameAcks: true,
    });
    void broadcastTabsState(existing);
    // Frames sent while no viewer was attached were dropped, and a still page sends no new ones.
    enqueueInput(existing, async () => {
      await stopScreencastPipeline(existing);
      await startScreencastPipeline(existing);
    });
    return;
  }

  const sink: Sink = { ws };
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  let cdp: CDPSession | undefined;
  const screencast = { level: 0 };
  let started!: () => void;
  startingSessions.set(sessionId, new Promise((resolve) => (started = resolve)));

  try {
    const pending = pendingBootstraps.get(sessionId);
    pendingBootstraps.delete(sessionId);

    const nowMs = Date.now();
    const fromPc = pendingControl.get(sessionId);
    const initialControl: ControlState = fromPc ?? { holder: "agent", since: nowMs };
    if (fromPc) pendingControl.delete(sessionId);

    const viewport = pending?.viewport ?? defaultViewportSize();
    const deviceScaleFactor = pending?.deviceScaleFactor ?? 1;
    browser = await chromium.launch(
      stealthLaunchOptions(isHeadless(options), viewport, deviceScaleFactor),
    );

    const decodedCerts = decodeClientCertificates(pending?.clientCertificates);
    const hints = applyClientCertificates(
      desktopContextHints(viewport, deviceScaleFactor),
      decodedCerts,
    );

    if (pending?.storageState != null && typeof pending.storageState === "object") {
      context = await browser.newContext({
        ...hints,
        storageState: pending.storageState as never,
      });
    } else {
      context = await browser.newContext({ ...hints });
      if (pending?.cookies?.length) {
        await context.addCookies(pending.cookies as Cookie[]);
      }
    }

    await guardNavigations(context, pending?.urlAllowlist);

    page = await context.newPage();
    const startUrl = pending?.initialUrl ?? "https://example.com/";
    await page.goto(startUrl, { waitUntil: "domcontentloaded" });

    cdp = await page.context().newCDPSession(page);

    const firstTabId = randomUUID();
    const live: LiveSession = {
      sessionId,
      sink,
      browser,
      context,
      page,
      tabIds: new Map(),
      pageToTabId: new WeakMap(),
      activeTabId: firstTabId,
      cdp,
      control: initialControl,
      screencast,
      flow: newFrameFlow(),
      frameSeq: 0,
      clientCertificates: decodedCerts,
      urlAllowlist: pending?.urlAllowlist,
      deviceScaleFactor,
    };
    sessions.set(sessionId, live);
    registerFirstTab(live, page, firstTabId);
    wireContextNewTabListener(live);
    await wireWebAuthnGate(live);
    await wireSelectPicker(live);

    await startScreencastPipeline(live);

    const vp = live.page.viewportSize() ?? { width: 1280, height: 800 };
    sendJson(sink, {
      t: "hello",
      sessionId,
      control: live.control,
      viewport: { w: vp.width, h: vp.height },
      frameAcks: true,
    });
    void broadcastTabsState(live);

    wireDialSocket(live, ws, sessionId, options);
  } catch (err) {
    pendingBootstraps.delete(sessionId);
    sendJson(sink, {
      t: "error",
      code: "worker_start_failed",
      message: err instanceof Error ? err.message : "unknown_error",
    });
    if (sessions.has(sessionId)) {
      await destroyLiveSession(sessionId, "error");
      return;
    }
    if (browser) {
      try {
        await browser.close();
      } catch (e) {
        console.warn("[atrium-worker] browser.close after start failure", e);
      }
    }
    sendJson(sink, { t: "bye", reason: "error" });
    ws.close();
  } finally {
    startingSessions.delete(sessionId);
    started();
  }
}
