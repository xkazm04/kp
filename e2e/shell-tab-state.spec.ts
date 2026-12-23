// The workspace tab is APP STATE; `?tab=` is an inbox for arrivals only.
//
// What this pins is the contract that replaced "the URL IS the state": a deep
// link still lands, the param is consumed on receipt, and clicking around the
// sidebar writes nothing. The second-link case is the one a naive "read it once"
// implementation gets wrong — leave the param in the bar and a repeat link to the
// same tab is not a change, so nothing happens and the link looks broken.
import { expect, test, type Page } from "@playwright/test";
import { seedDevAuth } from "./dev-auth";

test.beforeEach(async ({ page }) => {
  await seedDevAuth(page);
});

/** The URL with no query at all — what the inbox leaves behind. */
const CLEAN = /^[^?]*\/?$/;

// The section rail is a vertical TABLIST (NavSectionRail.tsx:164/:184 — role="tab",
// aria-selected, inside role="tablist"), not a row of plain buttons. Queried as
// `button` this matched nothing and the click below waited out the whole 120s
// timeout, so the test that pins "the rail writes nothing to the URL" had not been
// exercising the rail since the tablist landed.
const railButton = (page: Page, name: RegExp) => page.getByRole("tab", { name }).first();

test.describe("Workspace tab — state, not URL", () => {
  test("a ?tab= deep link lands, then the param is cleared", async ({ page }) => {
    await page.goto("/?tab=analytics");
    await expect(page.getByRole("heading", { name: /pipeline analytics/i })).toBeVisible();
    await expect(page).toHaveURL(CLEAN);
  });

  test("a repeat link to the same tab still works", async ({ page }) => {
    await page.goto("/?tab=analytics");
    await expect(page.getByRole("heading", { name: /pipeline analytics/i })).toBeVisible();
    await expect(page).toHaveURL(CLEAN);

    // Leave, then arrive at the SAME tab again. With a stale param left in the
    // bar this second arrival would be a no-op.
    await page.goto("/?tab=library");
    await expect(page.getByRole("heading", { name: /job description library/i })).toBeVisible();

    await page.goto("/?tab=analytics");
    await expect(page.getByRole("heading", { name: /pipeline analytics/i })).toBeVisible();
    await expect(page).toHaveURL(CLEAN);
  });

  test("switching tabs from the rail writes nothing to the URL", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(CLEAN);
    const before = page.url();

    await railButton(page, /insights/i).click();
    await railButton(page, /library/i).click();
    await expect(page).toHaveURL(CLEAN);
    expect(page.url()).toBe(before);
  });

  test("an unknown ?tab= leaves the current view alone", async ({ page }) => {
    // Rejected rather than adopted-then-corrected: bouncing the reader to the
    // default would hide that the link was bad.
    await page.goto("/?tab=not-a-tab");
    await expect(page).toHaveURL(CLEAN);
    await expect(page.locator("main")).toBeVisible();
  });

  test("the workspace is never hidden again once it has appeared", async ({ page }) => {
    // A lazy piece mounted late with no Suspense boundary of its own suspends the page's,
    // and React hides the whole workspace (display: none) while the chunk downloads. The
    // chunks are slowed so a warm disk cannot make the gap too short to matter.
    await page.route("**/_next/static/**/*.js", async (route) => {
      await new Promise((r) => setTimeout(r, 60));
      await route.continue();
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __hidden: number };
      w.__hidden = 0;
      new MutationObserver((ms) => {
        for (const m of ms) {
          const el = m.target as HTMLElement;
          if (el.querySelector?.("main#main") && getComputedStyle(el).display === "none") w.__hidden += 1;
        }
      }).observe(document, { subtree: true, attributes: true, attributeFilter: ["style"] });
    });
    for (const url of ["/", "/?tab=analytics"]) {
      await page.goto(url);
      // The dock mounts on idle and is the last piece in, so its pill means the load is over.
      await expect(page.getByRole("button", { name: /ask candi/i }).last()).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { __hidden: number }).__hidden)).toBe(0);
    }
  });
});
