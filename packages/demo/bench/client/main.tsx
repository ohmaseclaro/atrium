import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { RemoteBrowser, type RemoteBrowserHandle } from "@atriumjs/react";

type Session = { sessionId: string; viewerToken: string; wsUrl: string };
type BenchWindow = Window & {
  __bench: { tPost?: number; live?: boolean; session?: Session };
  __rb?: RemoteBrowserHandle | null;
};
const w = window as unknown as BenchWindow;
w.__bench ??= {};

function Bench(): JSX.Element | null {
  const [session, setSession] = useState<Session | null>(null);
  const ref = useRef<RemoteBrowserHandle>(null);
  useEffect(() => {
    const port = new URLSearchParams(location.search).get("port");
    const initialUrl = `http://127.0.0.1:${port}/test`;
    w.__bench.tPost = Date.now();
    void fetch("/atrium/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ initialUrl, viewport: { w: 1280, h: 800 } }),
    })
      .then((r) => r.json())
      .then((s: Session) => {
        w.__bench.session = s;
        setSession(s);
      });
  }, []);
  if (!session) return null;
  return (
    <RemoteBrowser
      ref={(h) => {
        (ref as { current: RemoteBrowserHandle | null }).current = h;
        w.__rb = h;
      }}
      sessionId={session.sessionId}
      viewerToken={session.viewerToken}
      wsUrl={session.wsUrl}
      interactive
      style={{ width: 1280, height: 800 }}
      onStatusChange={(s) => {
        if (s === "live" && !w.__bench.live) {
          w.__bench.live = true;
          ref.current?.requestControl();
        }
      }}
    />
  );
}

createRoot(document.getElementById("root")!).render(<Bench />);
