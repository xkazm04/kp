// /api/interview/connect for the free RELAY provider (spark free-interview-link, WP1):
// the consumer-terms veto on the Claude CLI interviewer engine, mirrored from the Python
// lane, refuses the connect in production unless KP_ALLOW_CLI_ENGINE unlocks it — with
// the existing INTERVIEW_PROVIDER_UNCONFIGURED code, the unlock named in `need`, and the
// reason in the server log only. KP_OFFLINE seals it the same way. Unlocked (scripted
// engine, dev), the connect answers the relay payload and nothing private.
//
// unit-db.ts must stay the first project import (isolated throwaway DB).
import { cleanupUnitDb } from "../../../_lib/testing/unit-db.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST } from "./route.ts";
import { createInterviewSession } from "../../../_lib/db/interviews.ts";

after(() => cleanupUnitDb());

const env = process.env as Record<string, string | undefined>;
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, env[k]]));
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete env[k]; else env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete env[k]; else env[k] = v;
  }
}

function relayLink() {
  return createInterviewSession({ provider: "relay", mode: "candidate", instructions: "PRIVATE-BRIEF", durationMin: 15, language: "cs" });
}

function connect(token: string) {
  return POST(
    new NextRequest("http://localhost/api/interview/connect", {
      method: "POST",
      body: JSON.stringify({ token, consent: true }),
      headers: { "content-type": "application/json" },
    }),
  );
}

async function capturedWarn<T>(fn: () => Promise<T>): Promise<{ out: T; logged: string[] }> {
  const logged: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    return { out: await fn(), logged };
  } finally {
    console.warn = orig;
  }
}

test("production without KP_ALLOW_CLI_ENGINE: the relay connect is refused, the reason logged", async () => {
  const s = relayLink();
  const { out: res, logged } = await capturedWarn(() =>
    withEnv({ NODE_ENV: "production", KP_VOICE_RELAY: "1", KP_ALLOW_CLI_ENGINE: undefined, KP_OFFLINE: undefined, KP_RELAY_ENGINE: "scripted" }, () => connect(s.token)),
  );
  assert.equal(res.status, 503);
  const body = (await res.json()) as { code: string; provider: string; need: string[] };
  assert.equal(body.code, "INTERVIEW_PROVIDER_UNCONFIGURED");
  assert.equal(body.provider, "relay");
  assert.ok(body.need.includes("KP_ALLOW_CLI_ENGINE"));
  assert.doesNotMatch(JSON.stringify(body), /consumer_terms/, "the policy reason is for the operator's log");
  assert.ok(logged.some((l) => l.includes("provider relay unavailable: consumer_terms_policy")));
});

test("KP_OFFLINE seals the relay engine", async () => {
  const s = relayLink();
  const { out: res, logged } = await capturedWarn(() =>
    withEnv({ NODE_ENV: "development", KP_VOICE_RELAY: "1", KP_OFFLINE: "1", KP_RELAY_ENGINE: undefined }, () => connect(s.token)),
  );
  assert.equal(res.status, 503);
  assert.ok(logged.some((l) => l.includes("offline_policy")));
});

test("enabled (scripted engine, dev): the connect answers the relay payload and never the brief", async () => {
  const s = relayLink();
  const res = await withEnv({ NODE_ENV: "development", KP_VOICE_RELAY: "1", KP_OFFLINE: undefined, KP_RELAY_ENGINE: "scripted" }, () => connect(s.token));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { provider: string; connect: unknown; agentPrompt: unknown; attempt: number };
  assert.equal(body.provider, "relay");
  // `stt` (WP3) is this machine's whisper readiness — a probe, so its VALUE depends on the
  // host; its presence and type do not.
  const { stt, ...relay } = body.connect as { stt?: unknown };
  assert.equal(typeof stt, "boolean", "connect says whether this server can transcribe speech");
  assert.deepEqual(relay, { provider: "relay", languages: ["cs"], ttsFallback: ["cs", "en"] });
  assert.equal(body.agentPrompt, null);
  assert.equal(body.attempt, 1);
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE-BRIEF/);
});
