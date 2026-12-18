import { urlAllowed } from "@atriumjs/protocol";
import type { BrowserContext, Request } from "playwright";

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

export function blockedPageHtml(url: string, allowlist: string[]): string {
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    /* keep the raw value */
  }
  const allowed = allowlist.map((p) => `<li><code>${escapeHtml(p)}</code></li>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>Blocked: ${escapeHtml(host)}</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 24px;color:#1f2328">
<h1 style="font-size:22px">This page is outside this session</h1>
<p><strong>${escapeHtml(host)}</strong> was not opened. This remote browser only opens:</p>
<ul>${allowed}</ul>
<p id="back"><a href="#" onclick="history.back(); return false">Go back</a></p>
<script>if (history.length < 2) document.getElementById("back").textContent = "Close this tab to return.";</script></body>`;
}

/** For navigation requests only. */
function isTopLevel(req: Request): boolean {
  try {
    return req.frame().parentFrame() === null;
  } catch {
    // No frame yet: the first navigation of a new tab or popup.
    return true;
  }
}

/**
 * Keeps every tab of `context` on `allowlist`: a top-level navigation elsewhere (link click,
 * script, form, new tab) gets a local "blocked" page instead of reaching the network.
 * No-op for an empty list or one containing "*". Iframes are left alone so embedded
 * challenges (captchas) keep working.
 */
export async function guardNavigations(
  context: BrowserContext,
  allowlist: string[] | undefined,
): Promise<void> {
  if (!allowlist?.length || allowlist.includes("*")) return;

  // ponytail: Playwright disables the HTTP cache while a route is active; only restrictive lists pay that.
  await context.route(
    () => true,
    async (route) => {
      const req = route.request();
      if (!req.isNavigationRequest() || !isTopLevel(req) || urlAllowed(req.url(), allowlist)) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: blockedPageHtml(req.url(), allowlist),
      });
    },
  );

  // Routes never see redirect hops; navigating to the hop's URL sends it through the route.
  context.on("request", (req) => {
    if (!req.redirectedFrom() || !req.isNavigationRequest() || !isTopLevel(req)) return;
    if (urlAllowed(req.url(), allowlist)) return;
    void req
      .frame()
      .page()
      .goto(req.url())
      .catch(() => undefined);
  });
}
