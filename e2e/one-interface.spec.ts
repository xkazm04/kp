// One (`/?tab=one`, docs/design/one-interface.md), the AI-conducted home, end to end.
//
// What no unit test reaches: the tab opens on the Panorama against the real corpus with no page
// error, its questions carry their counts, a person opens in the pane, and a held outreach letter
// goes through the SAME two doors the rest of the app uses (approve as a named person, on the
// revision that was read, then release) after a consent card, with the truthful delivery claim.
// A booking names, before the press, where the candidate's confirmation goes, and its receipt
// states what the confirmation did (on the demo corpus, whose people carry no address, that is
// "no confirmation was sent"; the queued and suppressed paths are unit-tested in
// app/api/schedule/schedule-book-confirmation.test.ts). The refusals are pinned too: a request
// that names no approver, and a letter that changed after approval, each answer with their own
// sentence (useErrorMessage), never "failed". The Abacus opens on `2` with the same person in hand.
//
// These are the flows the sheets One was pinned by, carried over with the same assertions. One
// press now approves and releases, so "a refused approval releases nothing" is asserted on the wire.
//
// Keyless and deterministic, on the throwaway e2e DB. The fixture letter is drafted through
// the app's own sourcing door (POST /api/jobs/[id]/candidates/outreach), whose outreach task
// falls back to its deterministic draft with no provider (run the server with KP_OFFLINE=1
// so a configured key does not take the slow real-engine path). Nothing leaves the box: with
// no relay configured a release lands in the local outbox and answers `queued`.
//
// THE SERVER MUST NAME AN APPROVER: KP_OPERATOR_NAME=<a name> in the server's env. An open
// single-operator install with no name is refused by the approve door, by design; the last
// test pins that refusal's sentence by answering the request the way such a server does.
//
// Run: export KP_OPERATOR_NAME (and KP_OFFLINE=1) for the managed webServer, or point
// KP_E2E_BASE_URL=http://localhost:<port> at an isolated server started with them. An
// isolated KP_EMPTY=1 server boots blank (KP_EMPTY wins over KP_SEED_DEMO); seed it first
// with POST /api/setup/first-run {"choice":"demo"}.
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { E2E_BASE_URL, seedDevAuth } from "./dev-auth";

test.use({ viewport: { width: 1600, height: 1000 } });

function collectFailures(page: Page): string[] {
  const seen: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") seen.push(`console: ${msg.text()}`);
  });
  page.on("pageerror", (err) => seen.push(`pageerror: ${err.message}`));
  return seen;
}

type Fixture = { entryId: string; letterId: string; label: string };

/** Draft a held outreach letter through the sourcing door, on a candidate who has none sent. */
async function draftLetter(request: APIRequestContext, skip: ReadonlySet<string> = new Set()): Promise<Fixture> {
  const jobs = (await (await request.get(`${E2E_BASE_URL}/api/jobs?limit=8`)).json()) as { jobs: { id: string }[] };
  for (const job of jobs.jobs) {
    const res = await request.get(`${E2E_BASE_URL}/api/jobs/${job.id}/candidates`);
    if (!res.ok()) continue;
    const body = (await res.json()) as { candidates?: { candidateId: string; label: string }[] };
    for (const c of body.candidates ?? []) {
      if (skip.has(c.candidateId)) continue;
      const out = await request.post(`${E2E_BASE_URL}/api/jobs/${job.id}/candidates/outreach`, {
        data: { candidateId: c.candidateId, candidateLabel: c.label, source: "sourcing" },
        timeout: 60_000,
      });
      if (!out.ok()) continue;
      const r = (await out.json()) as { entryId?: string; applied?: string; outreachLetterId?: string | null };
      if (r.applied !== "drafted" || !r.entryId || !r.outreachLetterId) continue;
      // "drafted" is also the answer when an already-APPROVED letter keeps its approval (the
      // store drops a late redraft): only a letter that is a draft now is a fixture.
      if ((await heldLetter(request, r.entryId))?.state === "drafted") return { entryId: r.entryId, letterId: r.outreachLetterId, label: c.label };
    }
  }
  throw new Error("no candidate in the first jobs could be drafted a first-contact letter");
}

async function heldLetter(request: APIRequestContext, entryId: string): Promise<{ state: string; revision: number; approvedBy?: string | null } | null> {
  const r = (await (await request.get(`${E2E_BASE_URL}/api/outreach-letters/by-entry/${encodeURIComponent(entryId)}`)).json()) as {
    letter: { state: string; revision: number; approvedBy?: string | null } | null;
  };
  return r.letter;
}

/** Open One and wait for a lens whose engine is live: a key pressed before that is lost. Arriving
 *  by `?tab=` also re-suspends the whole workspace once, on every tab, after the param is consumed:
 *  it is hidden for a moment and focus is dropped. So wait until the lens has stayed on screen. */
async function openOne(page: Page) {
  await page.goto("/?tab=one");
  await expect(page.locator("[data-role=one-root][data-lens=panorama]:not([aria-busy])")).toBeVisible();
  await expect(page).not.toHaveURL(/tab=/);
  await page.waitForFunction(() => {
    const w = window as Window & { __lensSince?: number };
    const shown = document.querySelector<HTMLElement>("[data-role=one-root]")?.offsetParent != null;
    w.__lensSince = shown ? w.__lensSince ?? performance.now() : undefined;
    return w.__lensSince != null && performance.now() - w.__lensSince > 600;
  });
}

/** Every write the page makes, as "POST /api/...". */
function collectWrites(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (r) => { if (r.method() !== "GET" && r.url().includes("/api/")) seen.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  return seen;
}

/** Ask for the held letters, open this candidate's, and arm its release. */
async function armRelease(page: Page, fx: Fixture) {
  await openOne(page);
  const chip = page.locator("[data-ask=letters]");
  await expect(chip).toContainText(/[1-9]/);
  await chip.click();
  const pane = page.locator("[data-role=pano-pane]");
  await pane.locator(`[data-role=pano-row][data-person="${fx.entryId}"]`).click();
  await expect(pane.locator("[data-role=pano-pane-title]")).toContainText(fx.label);
  // What the approval covers is on screen before the press: the exact text a release would send.
  await expect(pane.locator("blockquote.letter").first()).not.toBeEmpty();
  await pane.locator("[data-act=approve]").click();
  const card = page.locator("[data-role=one-dock]");
  await expect(card.locator("[data-role=one-dock-name]")).toContainText(fx.label);
  return card;
}

const translations = (failures: string[]) => failures.filter((f) => /FORMATTING_ERROR|MISSING_MESSAGE/i.test(f));
const pageErrors = (failures: string[]) => failures.filter((f) => f.startsWith("pageerror"));

test.beforeEach(async ({ page }) => {
  await seedDevAuth(page);
});

test.describe("One: the tab, its counts, a person, and a letter through its doors", () => {
  // The fixtures share the corpus' candidates: one test at a time, in order.
  test.describe.configure({ mode: "serial" });

  test("the tab opens with its counts, a person's pane and the other view, with no page error", async ({ page, request }) => {
    const failures = collectFailures(page);
    await openOne(page);

    // The count is the read's own: everyone standing on an approval gate.
    const board = (await (await request.get(`${E2E_BASE_URL}/api/pipeline`)).json()) as { entries: { status: string; approvalKind: string | null }[] };
    const waiting = board.entries.filter((e) => e.status === "active" && e.approvalKind != null).length;
    expect(waiting, "the demo corpus has people waiting on a decision").toBeGreaterThan(0);
    const needs = page.locator("[data-ask=needs]");
    await expect(needs.locator("span").last()).toHaveText(String(waiting));

    // A person: the question, read as a list, opens them in the pane, and Close comes back to it.
    await needs.click();
    await page.getByRole("button", { name: "Read as a list" }).click();
    const pane = page.locator("[data-role=pano-pane]");
    const row = pane.locator("[data-role=pano-row]").first();
    await expect(row).toBeVisible();
    const id = await row.getAttribute("data-person");
    await row.click();
    await expect(pane.locator("[data-role=pano-row]")).toHaveCount(0);
    const name = (await pane.locator("[data-role=pano-pane-title]").innerText()).trim();
    await expect(page.locator("[data-role=one-dock-name]")).toContainText(name);
    // Their record was read, not left pending or failed.
    await expect(pane).not.toContainText(/reading|could not be read/i);
    await page.locator("[data-role=pano-pane-close]").click();
    await expect(pane.locator(`[data-person="${id}"]`)).toBeVisible();

    // The other view keeps the person in hand; `1` comes back.
    await page.locator("[data-role=one-headline]").click();
    await page.keyboard.press("2");
    await expect(page.locator("[data-role=one-root][data-lens=abacus]:not([aria-busy])")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.locator("[data-role=abacus-card]")).toContainText(name);
    await page.keyboard.press("1");
    await expect(page.locator("[data-role=one-root][data-lens=panorama]:not([aria-busy])")).toBeVisible();
    await expect(page.locator("[data-role=one-dock-name]")).toContainText(name);

    expect(translations(failures)).toEqual([]);
    expect(pageErrors(failures)).toEqual([]);
  });

  test("a held letter is read, approved by a named person, then released", async ({ page, request }) => {
    const failures = collectFailures(page);
    const fx = await draftLetter(request);
    const writes = collectWrites(page);
    const card = await armRelease(page, fx);

    // Consent first: nothing is written until Yes.
    const yes = card.locator("[data-role=one-act-yes]");
    await expect(yes).toBeEnabled();
    expect(writes).toEqual([]);
    await yes.click();

    // The truthful claim: no relay is configured on the e2e server, so it is QUEUED locally.
    const receipt = page.locator("[data-role=one-receipt]");
    await expect(receipt.or(card.getByText(/needs a named person/i)).first()).toBeVisible();
    await expect(receipt, "the server needs KP_OPERATOR_NAME (see the header)").toContainText(/queued|sent|not delivered/i);
    expect(writes).toEqual([`POST /api/outreach-letters/${fx.letterId}/approve`, `POST /api/outreach-letters/${fx.letterId}/release`]);
    const held = await heldLetter(request, fx.entryId);
    expect(held?.state).toMatch(/released|delivery_failed/);
    expect(held?.approvedBy, "the record names who approved it").toMatch(/^human:.+/);

    expect(translations(failures)).toEqual([]);
    expect(pageErrors(failures)).toEqual([]);
  });

  test("a booking names who is mailed, then states what the confirmation did", async ({ page, request }) => {
    const failures = collectFailures(page);
    // Somebody waiting for a time, whose name is theirs alone, so typing it names one person.
    const board = (await (await request.get(`${E2E_BASE_URL}/api/pipeline`)).json()) as { entries: { status: string; approvalKind: string | null; candidateLabel: string }[] };
    const active = board.entries.filter((e) => e.status === "active");
    const who = active.find((e) => e.approvalKind === "calendar" && active.filter((x) => x.candidateLabel === e.candidateLabel).length === 1);
    expect(who, "the demo corpus holds a candidate waiting for a slot").toBeTruthy();

    await openOne(page);
    await page.keyboard.press("/");
    await page.keyboard.type(who!.candidateLabel);
    await page.keyboard.press("Enter");
    const card = page.locator("[data-role=one-dock]");
    await expect(card.locator("[data-role=one-dock-name]")).toContainText(who!.candidateLabel);
    await card.locator("[data-act=book]").click();
    await expect(card.locator("[data-role=one-act-yes]"), "no time is picked yet").toBeDisabled();
    // The other way to offer times stays one press away.
    await expect(card.locator("[data-role=one-act-link]")).toBeVisible();
    await card.locator("[data-role=one-slot]").first().click();

    // The card says, before the press, where the confirmation goes (or why it does not).
    await expect(card.locator("[data-role=one-act-forecast]")).toHaveAttribute("data-forecast", /^(relay|local|withheld)$/);

    const booked = page.waitForResponse((r) => r.url().endsWith("/api/schedule") && r.request().method() === "POST");
    await card.locator("[data-role=one-act-yes]").click();
    const res = await booked;
    expect(res.ok(), "the booking door accepted the pick").toBe(true);
    const confirmation = ((await res.json()) as { confirmation?: { delivery: string } }).confirmation;
    expect(confirmation?.delivery, "the door answers the confirmation's claim").toMatch(/^(sent|queued|failed|withheld)$/);

    // The receipt names that same state: the truthful claim, never a bare "booked".
    const SAYS: Record<string, RegExp> = {
      sent: /confirmation was emailed/i,
      queued: /confirmation .*waits in the local outbox/i,
      failed: /confirmation email did not go out/i,
      withheld: /no confirmation was sent/i,
    };
    const receipt = page.locator("[data-role=one-receipt]");
    await expect(receipt).toContainText(/is booked for/i);
    await expect(receipt).toContainText(SAYS[confirmation!.delivery]);

    expect(translations(failures)).toEqual([]);
    expect(pageErrors(failures)).toEqual([]);
  });

  test("a refused approval and a stale release each say why, in their own sentence", async ({ page, request }) => {
    const fx = await draftLetter(request);
    const writes = collectWrites(page);

    // 1) No named approver: answered the way an unnamed open install answers (403 + code).
    await page.route("**/api/outreach-letters/*/approve", (route) =>
      route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "x", code: "OUTREACH_APPROVER_UNNAMED" }) })
    );
    let card = await armRelease(page, fx);
    const refusal = page.locator("[data-role=one-act-fail]");
    await card.locator("[data-role=one-act-yes]").click();
    await expect(refusal).toContainText(/needs a named person/i);
    await expect(page.locator("[data-role=one-receipt]")).toBeHidden();
    expect(writes.filter((w) => w.endsWith("/release")), "a refused approval releases nothing").toEqual([]);
    expect((await heldLetter(request, fx.entryId))?.state, "a refused approval writes nothing").toBe("drafted");

    // 2) Changed after approval: approve for real, then the release door answers 409 STALE.
    await page.unroute("**/api/outreach-letters/*/approve");
    await page.route("**/api/outreach-letters/*/release", (route) =>
      route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "x", code: "OUTREACH_APPROVAL_STALE", state: "drafted" }) })
    );
    card = await armRelease(page, fx);
    await card.locator("[data-role=one-act-yes]").click();
    await expect(refusal).toContainText(/changed after it was approved/i);
    expect((await heldLetter(request, fx.entryId))?.state, "nothing was released").toBe("approved");

    // 3) That letter is approved and unsent, so the drafts read no longer lists it. After a reload
    //    it is still found on its person, and one press releases it without approving it again.
    await page.unroute("**/api/outreach-letters/*/release");
    //    (The demo corpus holds some people twice, so the name lists everyone who has it.)
    const people = ((await (await request.get(`${E2E_BASE_URL}/api/pipeline`)).json()) as { entries: { status: string; candidateLabel: string }[] }).entries;
    const shared = people.filter((e) => e.status === "active" && e.candidateLabel === fx.label).length > 1;
    await openOne(page);
    await page.keyboard.press("/");
    await page.keyboard.type(fx.label);
    await page.keyboard.press("Enter");
    const mine = page.locator(`[data-role=pano-pane] [data-role=pano-row][data-person="${fx.entryId}"]`);
    if (shared) { await page.getByRole("button", { name: "Read as a list" }).click(); await mine.click(); }
    card = page.locator("[data-role=one-dock]");
    await expect(card.locator("[data-role=one-dock-name]")).toContainText(fx.label);
    if (!shared) await card.locator("[data-act=profile]").click();
    writes.length = 0;
    await page.locator("[data-role=pano-pane] [data-act=approve]").click();
    await card.locator("[data-role=one-act-yes]").click();
    await expect(page.locator("[data-role=one-receipt]")).toContainText(/queued|sent|not delivered/i);
    expect(writes).toEqual([`POST /api/outreach-letters/${fx.letterId}/release`]);
  });
});
