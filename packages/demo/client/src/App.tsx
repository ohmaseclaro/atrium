import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { RemoteBrowser } from "@atriumjs/react";
import { endedMessage, githubErrorMessage, startErrorMessage } from "./messages.js";
import { currentScreen, sessionStartBody } from "./session-start.js";

const DEMO_REPO = "ohmaseclaro/atrium";

type SessionPayload = {
  sessionId: string;
  viewerToken: string;
  wsUrl: string;
  expiresAt: number;
};

type Identity = {
  login: string;
  avatarUrl: string;
  privateRepos: number | null;
  privateReposMore: boolean;
};

type FlowPhase = "intro" | "starting" | "login" | "checking" | "proof";
type StarState = "idle" | "working" | "starred" | "already";

class GitHubActionError extends Error {
  constructor(public readonly code: string | undefined) {
    super(code ?? "github_demo_failed");
  }
}

/** Wraps a fetch with an AbortController timeout. */
function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(id));
}

async function githubAction<T>(sessionId: string, action: "whoami" | "star"): Promise<T> {
  const res = await fetchWithTimeout(
    `/atrium/sessions/${sessionId}/github/${action}`,
    { method: "POST" },
    45_000,
  );
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new GitHubActionError(body.error);
  return body as T;
}

function errorCopy(e: unknown): string {
  if (e instanceof Error && e.name === "AbortError") {
    return "GitHub took too long to answer. Please try again.";
  }
  if (e instanceof GitHubActionError) return githubErrorMessage(e.code);
  return e instanceof Error ? e.message : "Unknown error";
}

function privateReposLine(id: Identity): string | null {
  if (id.privateRepos === null) return null;
  const n = `${id.privateRepos}${id.privateReposMore ? "+" : ""}`;
  return `${n} private ${id.privateRepos === 1 && !id.privateReposMore ? "repository" : "repositories"}`;
}

const stripButton: CSSProperties = {
  width: "100%",
  border: "none",
  borderRadius: 12,
  padding: "12px 16px",
  fontSize: 15,
  fontWeight: 600,
  cursor: "pointer",
};

const spinner: CSSProperties = {
  width: 40,
  height: 40,
  borderRadius: "50%",
  border: "3px solid rgba(148,163,184,0.25)",
  borderTopColor: "#38bdf8",
  animation: "atrium-spin 0.9s linear infinite",
};

export function App(): JSX.Element {
  const sessionRef = useRef<SessionPayload | null>(null);
  const flowActiveRef = useRef(false);
  const startGuardRef = useRef(false); // prevents double-click race on the start button

  const [flowOpen, setFlowOpen] = useState(false);
  const [phase, setPhase] = useState<FlowPhase>("intro");
  const [session, setSession] = useState<SessionPayload | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [star, setStar] = useState<StarState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Shadow of RemoteBrowser's internal status - used for stage-aware copy. */
  const [browserStatus, setBrowserStatus] = useState<
    "idle" | "connecting" | "live" | "reconnecting" | "ended"
  >("idle");

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  const destroySession = useCallback(async (s: SessionPayload) => {
    try {
      await fetch(`/atrium/sessions/${s.sessionId}`, { method: "DELETE" });
    } catch {
      /* ignore */
    }
  }, []);

  /** Clean up the flow. Pass `preserveError: true` to keep the current error visible. */
  const leaveFlow = useCallback(
    async (opts?: { preserveError?: boolean }) => {
      flowActiveRef.current = false;
      startGuardRef.current = false;
      const s = sessionRef.current;
      sessionRef.current = null;
      if (s) await destroySession(s);
      setSession(null);
      setFlowOpen(false);
      setPhase("intro");
      setIdentity(null);
      setStar("idle");
      setBrowserStatus("idle");
      if (!opts?.preserveError) setError(null);
    },
    [destroySession],
  );

  // Best-effort session cleanup on page unload
  useEffect(() => {
    const onPageHide = () => {
      const s = sessionRef.current;
      if (!s) return;
      fetch(`/atrium/sessions/${s.sessionId}`, {
        method: "DELETE",
        keepalive: true,
      }).catch(() => undefined);
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);

  const setControl = useCallback(async (s: SessionPayload, to: "human" | "agent") => {
    const res = await fetchWithTimeout(
      `/atrium/sessions/${s.sessionId}/control`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          to === "human" ? { action: "grant", to: "human" } : { action: "release" },
        ),
      },
      10_000,
    );
    if (!res.ok) {
      throw new Error(`Could not hand control to the ${to}: HTTP ${res.status}`);
    }
  }, []);

  const startDemo = useCallback(() => {
    if (startGuardRef.current || flowActiveRef.current) return;
    startGuardRef.current = true;

    setError(null);
    flowActiveRef.current = true;
    flushSync(() => {
      setFlowOpen(true);
      setPhase("starting");
    });

    void (async () => {
      setBusy(true);
      try {
        const res = await fetchWithTimeout(
          "/atrium/sessions",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(sessionStartBody(currentScreen())),
          },
          15_000,
        );
        if (!res.ok) {
          console.warn("atrium-demo: session start failed", res.status, await res.text());
          throw new Error(startErrorMessage(res.status));
        }
        const data = (await res.json()) as SessionPayload;
        setSession(data);
        await setControl(data, "human");
        setPhase("login");
      } catch (e) {
        const msg =
          e instanceof Error && e.name === "AbortError"
            ? "Timed out while starting the remote browser. Please try again."
            : errorCopy(e);
        setError(msg);
        await leaveFlow({ preserveError: true });
      } finally {
        setBusy(false);
        startGuardRef.current = false;
      }
    })();
  }, [leaveFlow, setControl]);

  const showWhoIAm = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    setBusy(true);
    setError(null);
    setPhase("checking");
    try {
      await setControl(s, "agent");
      const id = await githubAction<Identity>(s.sessionId, "whoami");
      if (typeof id.login !== "string" || !id.login) throw new GitHubActionError(undefined);
      setIdentity(id);
      setPhase("proof");
    } catch (e) {
      setError(errorCopy(e));
      setPhase("login");
      // Hand the browser back so the visitor can finish signing in.
      await setControl(s, "human").catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }, [setControl]);

  const starRepo = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    setError(null);
    setStar("working");
    try {
      const r = await githubAction<{ alreadyStarred: boolean }>(s.sessionId, "star");
      setStar(r.alreadyStarred ? "already" : "starred");
    } catch (e) {
      setError(errorCopy(e));
      setStar("idle");
    }
  }, []);

  const floatingHint = (() => {
    if (phase === "starting") {
      if (browserStatus === "live") return "Loading GitHub…";
      if (browserStatus === "connecting") return "Connecting to your remote browser…";
      return "Allocating a remote browser…";
    }
    if (phase === "login") {
      return (
        "Sign in to GitHub in the browser above. If GitHub asks for a verification code or 2FA, " +
        "enter that too: handing those steps to a person is what Atrium is for."
      );
    }
    if (phase === "checking") {
      return "The agent has control now and is reading your GitHub session. Read-only.";
    }
    return "";
  })();

  const reposLine = identity ? privateReposLine(identity) : null;

  return (
    <div
      style={{
        minHeight: "100vh",
        margin: 0,
        fontFamily: 'system-ui, "Segoe UI", Roboto, sans-serif',
        background: "radial-gradient(120% 80% at 50% 0%, #1e293b 0%, #0f172a 45%, #020617 100%)",
        color: "#f8fafc",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        boxSizing: "border-box",
      }}
    >
      <article
        style={{
          width: "100%",
          maxWidth: 520,
          borderRadius: 20,
          padding: 28,
          boxSizing: "border-box",
          background:
            "linear-gradient(145deg, rgba(255,255,255,0.08) 0%, rgba(255,255,255,0.02) 100%)",
          border: "1px solid rgba(255,255,255,0.12)",
          boxShadow: "0 24px 80px rgba(0,0,0,0.45), inset 0 1px 0 rgba(255,255,255,0.06)",
          backdropFilter: "blur(12px)",
        }}
      >
        <header style={{ marginBottom: 20 }}>
          <p
            style={{
              margin: "0 0 6px",
              fontSize: 11,
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              color: "#94a3b8",
              fontWeight: 600,
            }}
          >
            Atrium demo
          </p>
          <h1 style={{ margin: 0, fontSize: 26, fontWeight: 700, letterSpacing: "-0.02em" }}>
            Sign in to GitHub from a remote browser
          </h1>
          <p style={{ margin: "10px 0 0", fontSize: 14, lineHeight: 1.55, color: "#cbd5e1" }}>
            We open GitHub in a real Chromium on our server and stream it here. You sign in
            yourself, including any verification code or 2FA. Then the agent takes over the same
            session and shows who it is acting as.
          </p>
          <p style={{ margin: "10px 0 0", fontSize: 13, lineHeight: 1.55, color: "#94a3b8" }}>
            Read-only: nothing is written to your GitHub account unless you click Star at the end.
            Keystrokes are relayed to GitHub&apos;s own sign-in page and not stored; the browser is
            closed when you finish.
          </p>
        </header>

        {error ? (
          <p style={{ color: "#fca5a5", fontSize: 14, marginTop: 16 }} role="alert">
            {error}
          </p>
        ) : null}

        <button
          type="button"
          onClick={startDemo}
          disabled={flowOpen || busy}
          style={{
            marginTop: 22,
            width: "100%",
            border: "none",
            borderRadius: 999,
            padding: "14px 22px",
            fontSize: 16,
            fontWeight: 600,
            cursor: flowOpen || busy ? "not-allowed" : "pointer",
            background:
              flowOpen || busy
                ? "rgba(148,163,184,0.35)"
                : "linear-gradient(135deg, #38bdf8 0%, #2563eb 100%)",
            color: "#020617",
            boxShadow: flowOpen || busy ? "none" : "0 10px 28px rgba(37,99,235,0.45)",
          }}
        >
          {flowOpen ? "Opening…" : "Start the demo"}
        </button>
      </article>

      {flowOpen ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            display: "flex",
            flexDirection: "column",
            background: "#020617",
          }}
        >
          <style>{`@keyframes atrium-spin { to { transform: rotate(360deg); } }`}</style>
          {session ? (
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
              <RemoteBrowser
                sessionId={session.sessionId}
                viewerToken={session.viewerToken}
                wsUrl={session.wsUrl}
                chrome="full"
                fullScreen
                fitViewport={currentScreen().touch}
                showSessionStatus={false}
                interactive
                webauthnNotice
                connectingOverlay="none" // demo owns the loading state via onStatusChange
                onStatusChange={setBrowserStatus}
                onExitFullScreen={() => void leaveFlow()}
                onTerminated={(reason) => {
                  // A visitor who clicked Cancel or Close is already leaving: that "bye" is expected.
                  if (!flowActiveRef.current) return;
                  setError(endedMessage(reason));
                  void leaveFlow({ preserveError: true });
                }}
                style={{ flex: 1, minHeight: 0 }}
              />
            </div>
          ) : (
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexDirection: "column",
                gap: 16,
                color: "#94a3b8",
                fontSize: 15,
              }}
            >
              <div style={spinner} />
              <p style={{ margin: 0 }}>Preparing your remote browser…</p>
            </div>
          )}

          {session &&
          (browserStatus === "connecting" ||
            browserStatus === "idle" ||
            (browserStatus === "live" && phase === "starting")) ? (
            <div
              style={{
                position: "fixed",
                inset: 0,
                zIndex: 1050,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: 16,
                background: "#020617",
                color: "#94a3b8",
                fontSize: 15,
              }}
            >
              <div style={spinner} />
              <p style={{ margin: 0 }}>
                {browserStatus === "live" ? "Loading GitHub…" : "Connecting to remote browser…"}
              </p>
            </div>
          ) : null}

          <div
            style={{
              position: "fixed",
              left: "50%",
              bottom: 28,
              transform: "translateX(-50%)",
              zIndex: 1100,
              width: "min(480px, calc(100vw - 32px))",
              borderRadius: 16,
              padding: "16px 18px",
              boxSizing: "border-box",
              background: "rgba(15,23,42,0.92)",
              border: "1px solid rgba(148,163,184,0.25)",
              boxShadow: "0 16px 48px rgba(0,0,0,0.55)",
              backdropFilter: "blur(10px)",
            }}
          >
            {floatingHint ? (
              <p style={{ margin: "0 0 12px", fontSize: 13, lineHeight: 1.5, color: "#e2e8f0" }}>
                {floatingHint}
              </p>
            ) : null}

            {identity && phase === "proof" ? (
              <section aria-label="Logged in as" style={{ marginBottom: 12 }}>
                <p
                  style={{
                    margin: "0 0 10px",
                    fontSize: 11,
                    letterSpacing: "0.12em",
                    textTransform: "uppercase",
                    color: "#94a3b8",
                    fontWeight: 600,
                  }}
                >
                  Logged in as
                </p>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <img
                    src={identity.avatarUrl}
                    alt=""
                    width={48}
                    height={48}
                    style={{ borderRadius: "50%", background: "#1e293b" }}
                  />
                  <div>
                    <p style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>@{identity.login}</p>
                    {reposLine ? (
                      <p style={{ margin: "2px 0 0", fontSize: 13, color: "#cbd5e1" }}>
                        {reposLine}
                      </p>
                    ) : null}
                  </div>
                </div>
                <p style={{ margin: "10px 0 0", fontSize: 12, lineHeight: 1.5, color: "#94a3b8" }}>
                  The agent read this from your signed-in session in the browser above. Nothing was
                  written to your account.
                </p>
              </section>
            ) : null}

            {error && phase !== "intro" ? (
              <p
                role="alert"
                style={{ margin: "0 0 12px", fontSize: 13, color: "#fca5a5", lineHeight: 1.45 }}
              >
                {error}
              </p>
            ) : null}

            {phase === "login" ? (
              <button
                type="button"
                onClick={() => void showWhoIAm()}
                disabled={busy || !session}
                style={{
                  ...stripButton,
                  cursor: busy || !session ? "not-allowed" : "pointer",
                  background: busy || !session ? "rgba(71,85,105,0.6)" : "#f8fafc",
                  color: "#0f172a",
                }}
              >
                {error ? "Try again: show who I am" : "I'm signed in, show who I am"}
              </button>
            ) : null}

            {phase === "proof" ? (
              <>
                {star === "starred" || star === "already" ? (
                  <p style={{ margin: "0 0 10px", fontSize: 13, color: "#86efac" }}>
                    {star === "starred"
                      ? `Starred ${DEMO_REPO}. Thank you!`
                      : `You had already starred ${DEMO_REPO}.`}
                  </p>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => void starRepo()}
                      disabled={star === "working"}
                      style={{
                        ...stripButton,
                        cursor: star === "working" ? "not-allowed" : "pointer",
                        background: "transparent",
                        border: "1px solid rgba(148,163,184,0.45)",
                        color: "#f8fafc",
                      }}
                    >
                      {star === "working" ? "Starring…" : `Star ${DEMO_REPO} (optional)`}
                    </button>
                    <p style={{ margin: "6px 0 10px", fontSize: 11, color: "#64748b" }}>
                      Stars the repository from your account, only if you click.
                    </p>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void leaveFlow()}
                  style={{ ...stripButton, background: "#38bdf8", color: "#020617" }}
                >
                  Close
                </button>
              </>
            ) : null}

            {phase !== "proof" ? (
              <button
                type="button"
                onClick={() => void leaveFlow()}
                style={{
                  marginTop: 10,
                  width: "100%",
                  border: "none",
                  background: "none",
                  color: "#64748b",
                  fontSize: 12,
                  cursor: "pointer",
                  padding: "4px 0",
                  textDecoration: "underline",
                }}
              >
                Cancel and close
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
