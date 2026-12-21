import "@testing-library/jest-dom/vitest";
import { createRef } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteBrowser, type RemoteBrowserHandle } from "./index.js";

type Listener = (ev: Event) => void;

class FakeWebSocket {
  static lastUrl = "";
  static last: FakeWebSocket | null = null;
  /** New sockets fail at once instead of saying hello. */
  static refuse = false;
  static OPEN = 1;
  binaryType: BinaryType = "arraybuffer";
  readyState = 1;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(public url: string) {
    FakeWebSocket.lastUrl = url;
    FakeWebSocket.last = this;
    queueMicrotask(() => {
      if (FakeWebSocket.refuse) {
        this.dispatch("close", new Event("close"));
        return;
      }
      this.dispatch("open", new Event("open"));
      this.dispatch(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify({
            t: "hello",
            sessionId: "sid",
            control: { holder: "agent", since: 1 },
            viewport: { w: 800, h: 600 },
          }),
        }),
      );
    });
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  dispatch(type: string, ev: Event): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }

  emitMessage(payload: unknown): void {
    this.dispatch("message", new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.dispatch("close", new Event("close"));
  }
}

describe("RemoteBrowser", () => {
  beforeEach(() => {
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens a websocket with token query and renders session metadata", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.lastUrl).toContain("token=tok");
      expect(FakeWebSocket.lastUrl).toContain("/atrium/sessions/sid/stream");
    });

    await waitFor(() => {
      expect(screen.getByText(/Session sid/)).toBeInTheDocument();
    });
  });

  it("with chrome=minimal hides default session line and shows navigation toolbar", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        chrome="minimal"
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText(/Session sid/)).not.toBeInTheDocument();
    });

    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("ends without reconnecting when the host rejects the viewer token (4403)", async () => {
    const onTerminated = vi.fn();
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        onTerminated={onTerminated}
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const first = FakeWebSocket.last;
    act(() => {
      first?.dispatch("close", Object.assign(new Event("close"), { code: 4403 }));
    });
    expect(onTerminated).toHaveBeenCalledWith("invalid_token");
    await new Promise((r) => setTimeout(r, 700));
    expect(FakeWebSocket.last).toBe(first);
  });

  it("retries at once when the network comes back", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
      />,
    );
    await waitFor(() => expect(screen.getByText(/control: agent — live/)).toBeInTheDocument());
    const first = FakeWebSocket.last;
    act(() => first?.close());
    expect(screen.getByRole("button", { name: "Retry now" })).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(FakeWebSocket.last).not.toBe(first);
  });

  it("drops a connection that has gone silent", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "Date"] });
    try {
      render(
        <RemoteBrowser
          sessionId="sid"
          viewerToken="tok"
          wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        />,
      );
      await act(async () => {});
      const first = FakeWebSocket.last!;
      act(() => vi.advanceTimersByTime(40_000));
      expect(first.sent.filter((m) => m === '{"t":"ping"}')).toHaveLength(2);
      act(() => vi.advanceTimersByTime(20_000));
      expect(screen.getByRole("button", { name: "Retry now" })).toBeInTheDocument();
      await act(() => new Promise((r) => setTimeout(r, 600)));
      expect(FakeWebSocket.last).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a Reconnect button once automatic retries give up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    const onTerminated = vi.fn();
    try {
      render(
        <RemoteBrowser
          sessionId="sid"
          viewerToken="tok"
          wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
          onTerminated={onTerminated}
        />,
      );
      await act(async () => {});
      FakeWebSocket.refuse = true;
      act(() => FakeWebSocket.last?.close());
      for (let i = 0; i < 30 && !onTerminated.mock.calls.length; i++) {
        await act(() => vi.advanceTimersByTimeAsync(30_000));
      }
      expect(onTerminated).toHaveBeenCalledWith("reconnect_exhausted");
      expect(screen.getByRole("alert")).toHaveTextContent("Lost the connection");
      FakeWebSocket.refuse = false;
      fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
      await act(async () => {});
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByText(/control: agent — live/)).toBeInTheDocument();
    } finally {
      FakeWebSocket.refuse = false;
      vi.useRealTimers();
    }
  });

  it("starts the device clipboard write inside the copy key press", async () => {
    const written: Promise<Blob>[] = [];
    class FakeClipboardItem {
      constructor(items: Record<string, Promise<Blob>>) {
        written.push(items["text/plain"]!);
      }
    }
    const write = vi.fn(() => written[written.length - 1]!.then(() => undefined));
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
    const onError = vi.fn();
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
        onError={onError}
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const ws = FakeWebSocket.last!;
    act(() => ws.emitMessage({ t: "control", holder: "human" }));
    const canvas = container.querySelector("canvas")!;

    fireEvent.keyDown(canvas, { key: "c", metaKey: true });
    expect(write).toHaveBeenCalledTimes(1);
    expect(ws.sent).toContain(
      JSON.stringify({ t: "input", kind: "clipboard", payload: { action: "copy" } }),
    );
    act(() => ws.emitMessage({ t: "clipboard", action: "copy", text: "hello" }));
    expect((await written[0]!).size).toBe(5);

    fireEvent.keyDown(canvas, { key: "c", metaKey: true });
    act(() => ws.emitMessage({ t: "clipboard", action: "copy", text: "" }));
    await waitFor(() => expect(onError).toHaveBeenCalledWith(new Error("nothing_selected")));
  });

  it("draws a remote select's options and sends the choice", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const ws = FakeWebSocket.last!;
    act(() => ws.emitMessage({ t: "control", holder: "human" }));
    const open = {
      t: "select_open",
      options: [
        { label: "Alpha", disabled: false },
        { label: "Beta", disabled: true },
        { label: "Gamma", disabled: false },
      ],
      selected: 0,
    };
    act(() => ws.emitMessage(open));
    expect(screen.getByRole("option", { name: "Alpha" })).toHaveFocus();
    expect(screen.getByRole("option", { name: "Beta" })).toBeDisabled();
    ws.sent.length = 0;
    const focus = vi.spyOn(HTMLCanvasElement.prototype, "focus");
    fireEvent.click(screen.getByRole("option", { name: "Gamma" }));
    expect(ws.sent).toEqual([JSON.stringify({ t: "select_choose", index: 2 })]);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    focus.mockRestore();

    act(() => ws.emitMessage(open));
    fireEvent.keyDown(screen.getByRole("option", { name: "Alpha" }), { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(ws.sent).toHaveLength(1);
  });

  it("fullScreen shows an exit control bar", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        fullScreen
        chrome="minimal"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Exit full screen" })).toBeInTheDocument();
    });
  });

  it("custom chrome can enable only the tab strip", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        chrome={{ showTabStrip: true, showToolbar: false, showUrlBar: false }}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByText(/Session sid/)).not.toBeInTheDocument();
    });

    expect(screen.queryByRole("button", { name: "Reload" })).not.toBeInTheDocument();
  });

  it("shows a non-blocking passkey toast on webauthn_required", async () => {
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        connectingOverlay="none"
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.emitMessage({
        t: "webauthn_required",
        id: "req-1",
        ceremony: "get",
        rpId: "google.com",
        origin: "https://accounts.google.com",
      });
    });

    const toast = await screen.findByRole("status");
    expect(toast).toHaveTextContent(/Passkeys aren.t available/);
    expect(toast).toHaveTextContent(/google\.com asked for a passkey/);
    /** No buttons, no dialog — purely informational. */
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign in/ })).not.toBeInTheDocument();
  });

  it("calls onError when a malformed server message arrives", async () => {
    const seen: unknown[] = [];
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        onError={(e) => seen.push(e)}
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.dispatch(
        "message",
        new MessageEvent("message", { data: "{not valid json" }),
      );
    });

    await waitFor(() => {
      expect(seen.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("imperative handle exposes navigate / back / forward / reload / control methods", async () => {
    const ref = createRef<RemoteBrowserHandle>();
    render(
      <RemoteBrowser
        ref={ref}
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    const ws = FakeWebSocket.last!;
    act(() => {
      ref.current!.navigate("https://example.com/");
      ref.current!.back();
      ref.current!.forward();
      ref.current!.reload();
      ref.current!.requestControl();
      ref.current!.releaseControl();
    });

    const sent = ws.sent.map((s) => JSON.parse(s) as { t: string; url?: string });
    expect(sent).toEqual(
      expect.arrayContaining([
        { t: "navigate", url: "https://example.com/" },
        { t: "back" },
        { t: "forward" },
        { t: "reload" },
        { t: "request_control" },
        { t: "release_control" },
      ]),
    );
  });

  it("sends the wheel position so the remote scrolls the element under the pointer", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const canvas = container.querySelector("canvas")!;
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }) as DOMRect;
    await act(async () => {
      FakeWebSocket.last!.emitMessage({ t: "control", holder: "human", reason: "api" });
    });
    await waitFor(() => {
      fireEvent.wheel(canvas, { clientX: 300, clientY: 75, deltaY: 10 });
      const wheel = FakeWebSocket.last!.sent.map(
        (m) => JSON.parse(m) as { kind?: string; payload?: Record<string, number> },
      ).find((m) => m.kind === "wheel");
      expect(wheel?.payload).toMatchObject({ x: 600, y: 150 });
    });
  });

  it("turns a finger drag into a remote scroll and a tap into a click", async () => {
    // jsdom has no PointerEvent; give fireEvent one that carries pointerType/pointerId.
    class TestPointerEvent extends MouseEvent {
      pointerType: string;
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? "mouse";
        this.pointerId = init.pointerId ?? 1;
      }
    }
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const canvas = container.querySelector("canvas")!;
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }) as DOMRect;
    await act(async () => {
      FakeWebSocket.last!.emitMessage({ t: "control", holder: "human", reason: "api" });
    });
    const inputs = () =>
      FakeWebSocket.last!.sent.map(
        (m) => JSON.parse(m) as { kind?: string; payload?: Record<string, number | string> },
      ).filter((m) => m.kind === "wheel" || m.kind === "mouse");
    const finger = { pointerType: "touch", pointerId: 7 };

    await waitFor(() => {
      FakeWebSocket.last!.sent.length = 0;
      fireEvent.pointerDown(canvas, { ...finger, clientX: 100, clientY: 200 });
      fireEvent.pointerMove(canvas, { ...finger, clientX: 100, clientY: 150 });
      fireEvent.pointerUp(canvas, { ...finger, clientX: 100, clientY: 150 });
      const sent = inputs();
      expect(sent.some((m) => m.kind === "mouse")).toBe(false);
      expect(sent.find((m) => m.kind === "wheel")?.payload).toMatchObject({
        deltaY: 100,
        x: 200,
        y: 400,
      });
    });

    FakeWebSocket.last!.sent.length = 0;
    fireEvent.pointerDown(canvas, { ...finger, clientX: 50, clientY: 60 });
    fireEvent.pointerUp(canvas, { ...finger, clientX: 52, clientY: 61 });
    expect(inputs().map((m) => [m.kind, m.payload?.type, m.payload?.x, m.payload?.y])).toEqual([
      ["mouse", "move", 100, 120],
      ["mouse", "down", 100, 120],
      ["mouse", "up", 100, 120],
    ]);
  });

  it("opens the phone keyboard on a tap that lands on a remote text field", async () => {
    class TestPointerEvent extends MouseEvent {
      pointerType: string;
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? "mouse";
        this.pointerId = init.pointerId ?? 1;
      }
    }
    vi.stubGlobal("PointerEvent", TestPointerEvent);
    vi.stubGlobal("navigator", { ...navigator, maxTouchPoints: 5 });
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last?.sent).toContain('{"t":"watch_editables"}'));
    const ws = FakeWebSocket.last!;
    const canvas = screen.getByLabelText("Remote browser stream") as HTMLCanvasElement;
    canvas.width = 800;
    canvas.height = 600;
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }) as DOMRect;
    await act(async () => {
      ws.emitMessage({ t: "control", holder: "human", reason: "api" });
      ws.emitMessage({
        t: "editables",
        rects: [{ x: 100, y: 100, w: 200, h: 40, kind: "password" }],
      });
    });
    const kbd = screen.getByLabelText("Remote keyboard input") as HTMLInputElement;
    const finger = { pointerType: "touch", pointerId: 3 };
    const tap = (x: number, y: number) => {
      fireEvent.pointerDown(canvas, { ...finger, clientX: x, clientY: y });
      fireEvent.pointerUp(canvas, { ...finger, clientX: x, clientY: y });
    };

    await waitFor(() => {
      tap(100, 60); // viewport (200, 120): inside the field
      expect(document.activeElement).toBe(kbd);
    });
    expect(kbd.type).toBe("password");

    const filler = "\u200b";
    expect(kbd.value).toBe(filler);
    ws.sent.length = 0;
    const fieldBecomes = (value: string) => {
      kbd.value = value;
      fireEvent.input(kbd);
    };
    fieldBecomes(`${filler}s3`);
    expect(kbd.value).toBe(filler);
    fieldBecomes(""); // the keyboard deleted the filler
    fieldBecomes("me@example.com"); // autofill replaced the whole value
    fireEvent.compositionStart(kbd);
    fieldBecomes(`${filler}にほ`);
    fireEvent.compositionEnd(kbd, { data: "日本" });
    fireEvent.keyDown(kbd, { key: "Enter", code: "Enter" });
    fireEvent.keyUp(kbd, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(kbd, { key: "x", code: "KeyX" });
    expect(ws.sent.map((m) => JSON.parse(m) as unknown)).toEqual([
      { t: "ime", text: "s3", isComposing: false },
      { t: "input", kind: "key", payload: { type: "down", key: "Backspace", code: "" } },
      { t: "input", kind: "key", payload: { type: "up", key: "Backspace", code: "" } },
      { t: "ime", text: "me@example.com", isComposing: false },
      { t: "ime", text: "日本", isComposing: false },
      { t: "input", kind: "key", payload: { type: "down", key: "Enter", code: "Enter" } },
      { t: "input", kind: "key", payload: { type: "up", key: "Enter", code: "Enter" } },
    ]);
    expect(kbd.value).toBe(filler);

    tap(20, 280); // outside every field
    expect(document.activeElement).not.toBe(kbd);
  });

  it("with fitViewport, asks the worker to resize the page to the stream area", async () => {
    let onResize: () => void = () => undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          onResize = cb;
        }
        observe(): void {
          onResize();
        }
        disconnect(): void {}
      },
    );
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        fitViewport
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const stage = container.querySelector("#atrium-remote-panel")!.parentElement!;
    stage.getBoundingClientRect = () => ({ width: 390.4, height: 700 }) as DOMRect;
    await waitFor(() =>
      expect(FakeWebSocket.last!.sent).toContain(JSON.stringify({ t: "resize", w: 390, h: 700 })),
    );
  });

  it("renders an animated loading bar on { t: 'loading', loading: true }", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        connectingOverlay="none"
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    expect(container.textContent).not.toMatch(/loading/i);

    act(() => {
      FakeWebSocket.last!.emitMessage({ t: "loading", loading: true });
    });

    await waitFor(() => {
      expect(container.textContent).toMatch(/Loading/);
    });
  });

  it("applies remote cursor to the canvas style", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.emitMessage({ t: "cursor", cursor: "text" });
    });

    await waitFor(() => {
      const canvas = container.querySelector("canvas");
      expect(canvas?.style.cursor).toBe("text");
    });
  });

  it("prevents the native context menu on the canvas", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    // Promote to "human" so the input listeners attach.
    act(() => {
      FakeWebSocket.last!.emitMessage({ t: "control", holder: "human" });
    });

    const canvas = container.querySelector("canvas")!;
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    canvas.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("forwards only the final text of a composition as { t: 'ime' }", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.emitMessage({ t: "control", holder: "human" });
    });

    const ws = FakeWebSocket.last!;
    const canvas = container.querySelector("canvas")!;

    fireEvent.compositionStart(canvas, { data: "" });
    fireEvent.compositionUpdate(canvas, { data: "あ" });
    fireEvent.compositionEnd(canvas, { data: "あい" });

    const ime = ws.sent
      .map((s) => JSON.parse(s) as { t: string; text?: string; isComposing?: boolean })
      .filter((m) => m.t === "ime");
    expect(ime).toEqual([{ t: "ime", text: "あい", isComposing: false }]);
  });

  it("flushes held modifiers on window blur", async () => {
    const { container } = render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        interactive
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.emitMessage({ t: "control", holder: "human" });
    });

    // Force the input-listeners effect to attach (it requires a canvas).
    expect(container.querySelector("canvas")).toBeTruthy();

    const ws = FakeWebSocket.last!;
    const before = ws.sent.length;

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });

    const flushed = ws.sent
      .slice(before)
      .map((s) => JSON.parse(s) as { t: string; kind?: string; payload?: { code?: string } })
      .filter((m) => m.t === "input" && m.kind === "key");

    const codes = flushed.map((m) => m.payload?.code).sort();
    expect(codes).toEqual(
      [
        "AltLeft",
        "AltRight",
        "ControlLeft",
        "ControlRight",
        "MetaLeft",
        "MetaRight",
        "ShiftLeft",
        "ShiftRight",
      ].sort(),
    );
  });

  it("acks drawn frames to a worker that paces on acks, skipping ones that arrive mid-decode", async () => {
    const decodes: (() => void)[] = [];
    vi.stubGlobal(
      "createImageBitmap",
      () =>
        new Promise((resolve) =>
          decodes.push(() => resolve({ width: 4, height: 3, close: () => undefined })),
        ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => undefined,
    } as never);
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
      />,
    );
    await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
    const ws = FakeWebSocket.last!;
    const frame = (seq: number) => {
      ws.emitMessage({ t: "frame", seq, ts: 0, mime: "image/jpeg" });
      ws.dispatch("message", new MessageEvent("message", { data: new ArrayBuffer(8) }));
    };
    const acks = () =>
      ws.sent
        .map((m) => JSON.parse(m) as { t: string; seq?: number })
        .filter((m) => m.t === "frame_ack");

    act(() => frame(1));
    await act(async () => decodes.shift()!());
    expect(acks()).toEqual([]);

    act(() =>
      ws.emitMessage({
        t: "hello",
        sessionId: "sid",
        control: { holder: "agent", since: 1 },
        viewport: { w: 4, h: 3 },
        frameAcks: true,
      }),
    );
    act(() => {
      frame(2);
      frame(3);
      frame(4);
    });
    await act(async () => decodes.shift()!());
    await act(async () => decodes.shift()!());
    expect(acks().map((m) => m.seq)).toEqual([3, 2, 4]);
    expect(decodes).toHaveLength(0);
    vi.restoreAllMocks();
  });

  describe("keyboard and mouse from a Mac", () => {
    class TestPointerEvent extends MouseEvent {
      pointerType = "mouse";
      pointerId = 1;
    }
    const setup = async (platform: string) => {
      vi.stubGlobal("navigator", { ...navigator, platform, userAgent: "" });
      vi.stubGlobal("PointerEvent", TestPointerEvent);
      const { container } = render(
        <RemoteBrowser
          sessionId="sid"
          viewerToken="tok"
          wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
          interactive
        />,
      );
      await waitFor(() => expect(FakeWebSocket.last).not.toBeNull());
      const canvas = container.querySelector("canvas")!;
      canvas.width = 800;
      canvas.height = 600;
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) as DOMRect;
      const ws = FakeWebSocket.last!;
      act(() => ws.emitMessage({ t: "control", holder: "human" }));
      ws.sent.length = 0;
      const sent = () =>
        ws.sent
          .map((m) => JSON.parse(m) as { kind?: string; payload: Record<string, unknown> })
          .filter((m) => m.kind === "key" || m.kind === "mouse")
          .map((m) =>
            m.kind === "key"
              ? `${m.payload.type === "down" ? "+" : "-"}${String(m.payload.key)}`
              : `${String(m.payload.type)}${m.payload.clickCount ? `x${String(m.payload.clickCount)}` : ""}`,
          );
      return { canvas, ws, sent };
    };

    it("sends Command shortcuts as Control and keeps Command itself local", async () => {
      const { canvas, sent } = await setup("MacIntel");
      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true });
      const selectAll = fireEvent.keyDown(canvas, { key: "a", code: "KeyA", metaKey: true });
      fireEvent.keyDown(canvas, { key: "ArrowLeft", code: "ArrowLeft", metaKey: true });
      const reload = fireEvent.keyDown(canvas, { key: "r", code: "KeyR", metaKey: true });
      fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" });
      expect(selectAll).toBe(false);
      expect(reload).toBe(true);
      expect(sent()).toEqual(["+Control", "+a", "-a", "-Control", "+Home", "-Home"]);
    });

    it("lets go of a key whose keyup macOS swallowed while Command was held", async () => {
      const { canvas, sent } = await setup("MacIntel");
      fireEvent.keyDown(canvas, { key: "x", code: "KeyX" });
      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true });
      fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" });
      expect(sent()).toEqual(["+x", "-x"]);
    });

    it("turns Command+click into Control+click and counts double clicks", async () => {
      const { canvas, sent } = await setup("MacIntel");
      fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10, metaKey: true });
      fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10, metaKey: true });
      expect(sent()).toEqual(["+Control", "downx1", "upx1", "-Control"]);
      fireEvent.pointerDown(canvas, { clientX: 10, clientY: 10 });
      fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10 });
      fireEvent.pointerDown(canvas, { clientX: 11, clientY: 10 });
      fireEvent.pointerUp(canvas, { clientX: 11, clientY: 10 });
      expect(sent().slice(4)).toEqual(["downx2", "upx2", "downx3", "upx3"]);
    });

    it("leaves Windows and Linux keys as they were", async () => {
      const { canvas, sent } = await setup("Win32");
      fireEvent.keyDown(canvas, { key: "Control", code: "ControlLeft", ctrlKey: true });
      fireEvent.keyDown(canvas, { key: "a", code: "KeyA", ctrlKey: true });
      fireEvent.keyUp(canvas, { key: "a", code: "KeyA", ctrlKey: true });
      fireEvent.keyUp(canvas, { key: "Control", code: "ControlLeft" });
      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true });
      fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" });
      expect(sent()).toEqual(["+Control", "+a", "-a", "-Control", "+Meta", "-Meta"]);
    });
  });

  it("notifies onWebAuthnRequest and stays silent when webauthnNotice={false}", async () => {
    const seen: string[] = [];
    render(
      <RemoteBrowser
        sessionId="sid"
        viewerToken="tok"
        wsUrl="ws://127.0.0.1:1/atrium/sessions/sid/stream"
        webauthnNotice={false}
        connectingOverlay="none"
        onWebAuthnRequest={(req) => seen.push(req.rpId ?? "")}
      />,
    );

    await waitFor(() => {
      expect(FakeWebSocket.last).not.toBeNull();
    });

    act(() => {
      FakeWebSocket.last!.emitMessage({
        t: "webauthn_required",
        id: "auto-1",
        ceremony: "get",
        rpId: "github.com",
      });
    });

    await waitFor(() => {
      expect(seen).toContain("github.com");
    });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
