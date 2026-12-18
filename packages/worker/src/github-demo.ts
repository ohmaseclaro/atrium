import type { Page } from "playwright";

export const GITHUB_ORIGIN = "https://github.com";
export const DEMO_REPO = "ohmaseclaro/atrium";

export type GitHubIdentity = {
  login: string;
  avatarUrl: string;
  /** Private repositories on the first page of the owner's repository list, or null if unreadable. */
  privateRepos: number | null;
  /** True when that list has more pages, so `privateRepos` is a lower bound. */
  privateReposMore: boolean;
};

export class GitHubDemoError extends Error {
  constructor(
    public readonly code: "github_not_signed_in" | "github_star_failed",
    message: string,
  ) {
    super(message);
    this.name = "GitHubDemoError";
  }
}

/** GitHub fills `<meta name="user-login">` only for a signed-in session. */
async function signedInLogin(page: Page): Promise<string | null> {
  const login = await page
    .locator('meta[name="user-login"]')
    .first()
    .getAttribute("content", { timeout: 5_000 })
    .catch(() => null);
  return login && /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : null;
}

async function requireLogin(page: Page): Promise<string> {
  const login = await signedInLogin(page);
  if (!login)
    throw new GitHubDemoError("github_not_signed_in", `No signed-in user on ${page.url()}`);
  return login;
}

/** Read-only: who the session is signed in as, plus a fact only that user can see. */
export async function readGitHubIdentity(
  page: Page,
  origin = GITHUB_ORIGIN,
): Promise<GitHubIdentity> {
  if (!page.url().startsWith(`${origin}/`)) {
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  }
  const login = await requireLogin(page);
  await page.goto(`${origin}/${login}?tab=repositories&type=private`, {
    waitUntil: "domcontentloaded",
  });
  const list = page.locator("#user-repositories-list");
  const privateRepos = (await list.count())
    ? await list.locator(":scope > ul > li, :scope li[itemprop]").count()
    : null;
  const privateReposMore = (await page.locator('a[rel="next"]').count()) > 0;
  return {
    login,
    avatarUrl: `${GITHUB_ORIGIN}/${login}.png?size=96`,
    privateRepos,
    privateReposMore,
  };
}

/** Stars DEMO_REPO for the signed-in user. Only called on an explicit click in the demo. */
export async function starDemoRepo(
  page: Page,
  origin = GITHUB_ORIGIN,
): Promise<{ alreadyStarred: boolean }> {
  await page.goto(`${origin}/${DEMO_REPO}`, { waitUntil: "domcontentloaded" });
  await requireLogin(page);
  const unstar = page.locator('button[aria-label^="Unstar this repository"]:visible').first();
  if (await unstar.isVisible()) return { alreadyStarred: true };
  const star = page.locator('button[aria-label^="Star this repository"]:visible').first();
  try {
    await star.click({ timeout: 10_000 });
    await unstar.waitFor({ state: "visible", timeout: 10_000 });
  } catch (e) {
    throw new GitHubDemoError(
      "github_star_failed",
      e instanceof Error ? e.message : "star_not_confirmed",
    );
  }
  return { alreadyStarred: false };
}
