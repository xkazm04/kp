// The FREE relay interview, typed, end to end (spark free-interview-link, WP2).
//
// A recruiter mints a relay-provider screen for a seeded pipeline entry; the candidate
// opens /interview/[token] in a cookie-less context, consents, starts the call, chooses
// "Type instead", answers two questions in writing and ends the call. Asserted: the
// interviewer's lines arrive turn by turn, the transcript holds both answers as the
// server STORED them, /api/interview/complete succeeds and the closing card shows —
// with no page error anywhere.
//
// KEYLESS, but NOT in KEYLESS_SPECS (the Director decides): the SERVER must run with
//   KP_VOICE_INTERVIEW=1 KP_VOICE_RELAY=1 KP_RELAY_ENGINE=scripted
// (the canned interviewer, relay-llm.ts scriptedTurnLLM — no model, no network) on a
// throwaway, demo-seeded KP_DB_PATH. Against such a server:
//   KP_E2E_BASE_URL=http://localhost:<port> npx playwright test e2e/relay-interview.spec.ts
//
// The browser gets a FAKE microphone fed with SILENCE, so the voice path opens (the
// "Type instead" toggle is the candidate's choice, not a fallback) but the VAD never
// hears an answer to send while the test types.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { E2E_BASE_URL, seedDevAuth } from "./dev-auth";

/** 2 s of 16 kHz mono silence — Chrome loops the fake capture file. */
function silentWav(): string {
  const samples = 32_000;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "kp-relay-e2e-")), "silence.wav");
  fs.writeFileSync(file, buf);
  return file;
}

test.use({
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${silentWav()}`,
    ],
  },
});

const OPENING = /tell me a little about your most recent role/i;
const SECOND = /hardest problem you worked on/i;
const THIRD = /looking for in your next role/i;
const ANSWER_1 = "I lead a small platform team that runs our payment services.";
const ANSWER_2 = "Moving a busy database without downtime, one table at a time.";

test("a relay interview runs typed: open, two answers, end — and the record is saved", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await seedDevAuth(page);

  // ── the recruiter mints a relay screen for a seeded entry ──
  const pipeline = await page.request.get("/api/pipeline");
  expect(pipeline.ok(), `GET /api/pipeline responded ${pipeline.status()}`).toBe(true);
  const entries = ((await pipeline.json()) as { entries: Array<{ id: string }> }).entries;
  expect(entries.length, "the demo corpus is seeded").toBeGreaterThan(0);
  let token: string | null = null;
  for (const entry of entries.slice(0, 15)) {
    const res = await page.request.post("/api/interview/create", {
      data: { entryId: entry.id, provider: "relay", language: "en", force: true },
    });
    if (!res.ok()) continue;
    const body = (await res.json()) as { token: string; provider: string };
    expect(body.provider).toBe("relay");
    token = body.token;
    break;
  }
  expect(token, "a relay interview link was minted").toBeTruthy();

  // ── the candidate: a fresh context, no recruiter cookie ──
  const candidate = await browser.newContext({ baseURL: E2E_BASE_URL, permissions: ["microphone"], locale: "en-US" });
  await candidate.addCookies([{ name: "NEXT_LOCALE", value: "en", url: E2E_BASE_URL }]);
  // Playwright's headless SHELL crashes its renderer on the on-device recogniser
  // (`SpeechRecognition.available({processLocally})`, measured on chromium-headless-shell
  // 1259; full Chromium answers "downloadable"). Remove the API, which is the Firefox
  // shape the relay supports anyway: voice without a live caption.
  await candidate.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.SpeechRecognition;
    delete w.webkitSpeechRecognition;
  });
  const tab = await candidate.newPage();
  const pageErrors: string[] = [];
  tab.on("pageerror", (err) => pageErrors.push(err.message));
  const turnPosts: string[] = [];
  tab.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/interview/turn") turnPosts.push(req.method());
  });

  await tab.goto(`/interview/${token}`);
  // WP3: the relay disclosure, and the request-a-person offer before the call.
  await expect(tab.getByText(/How this call works: an AI runs this interview/)).toBeVisible();
  await expect(tab.getByRole("button", { name: "Ask for a person instead" })).toBeVisible();
  await tab.getByRole("checkbox").first().check();
  await tab.getByRole("button", { name: "Start the call" }).click();

  const panel = tab.getByRole("region", { name: "Interview turns" });
  await expect(panel.getByText(OPENING)).toBeVisible({ timeout: 60_000 });

  // The candidate's choice: answer in writing. (A browser that could not open the mic
  // would already be typing — then there is no toggle to press.)
  const typeInstead = panel.getByRole("button", { name: "Type instead" });
  if (await typeInstead.isVisible()) await typeInstead.click();
  const field = panel.getByRole("textbox", { name: "Your answer" });
  await expect(field).toBeVisible();

  await field.fill(ANSWER_1);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(panel.getByText(SECOND)).toBeVisible({ timeout: 60_000 });

  // WP3: mid-call, the candidate asks for a person from the turn panel. The call goes on.
  const humanAsked = tab.waitForResponse((r) => new URL(r.url()).pathname === "/api/interview/request-human");
  await panel.getByRole("button", { name: "Ask for a person instead" }).click();
  await panel.getByRole("textbox", { name: /Anything you'd like us to know/ }).fill("I'd rather talk to someone.");
  await panel.getByRole("button", { name: "Send request" }).click();
  const asked = await humanAsked;
  expect(asked.ok(), `POST /api/interview/request-human responded ${asked.status()}`).toBe(true);
  expect(await asked.json()).toEqual({ requested: true, already: false });
  await expect(panel.getByRole("status").filter({ hasText: "Your request is sent." })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Ask for a person instead" })).toHaveCount(0);

  await expect(field).toBeEnabled({ timeout: 30_000 });
  await field.fill(ANSWER_2);
  await field.press("Enter");
  await expect(panel.getByText(THIRD)).toBeVisible({ timeout: 60_000 });

  // The transcript holds the turns of record, in order.
  const log = tab.getByRole("log");
  await expect(log.getByText(ANSWER_1)).toBeVisible();
  await expect(log.getByText(ANSWER_2)).toBeVisible();
  await expect(log.getByText(OPENING)).toBeVisible();

  // ── the candidate ends the call ──
  const completed = tab.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/interview/complete" && r.request().method() === "POST",
  );
  await tab.getByRole("button", { name: "End call" }).click();
  await tab.getByRole("button", { name: "Yes, end interview" }).click();
  const complete = await completed;
  expect(complete.ok(), `POST /api/interview/complete responded ${complete.status()}`).toBe(true);
  const sent = complete.request().postDataJSON() as { status: string; transcript: Array<{ role: string; text: string }> };
  expect(sent.status).toBe("completed");
  expect(sent.transcript.filter((t) => t.role === "candidate").map((t) => t.text)).toEqual([ANSWER_1, ANSWER_2]);
  await expect(tab.getByRole("heading", { name: "Thank you" })).toBeVisible({ timeout: 30_000 });

  expect(turnPosts.length, "open + two answers").toBe(3);
  expect(pageErrors, "no page errors").toEqual([]);
  await candidate.close();
});
