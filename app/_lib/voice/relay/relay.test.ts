// The relay provider's pure halves (spark free-interview-link, WP1): the engine veto
// mirrored from the Python CLI lane, the warm child's GENERATE stance (argv + env), the
// STT hybrid's fidelity flag, and the adapter's availability / connect payload.
//
//   node scripts/run-unit-tests.mjs "app/_lib/voice/relay/**/*.test.ts"
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { relayEngineStatus, scriptedEngineRequested, scriptedTurnLLM } from "./relay-llm.ts";
import { relayCliArgs } from "./cli-pool.ts";
import { claudeChildEnv } from "../../interview-sim/providers.ts";
import { relayWhisperReady, transcribeRelayClip } from "./relay-transcribe.ts";
import { RelayVoiceAdapter } from "./adapter.ts";
import { recallRelayBrief } from "./relay-brief-cache.ts";
import { isSelfHostedProvider } from "../self-hosted.ts";
import { failoverOrder } from "../provider-traits.ts";
import { voiceMinuteCostUsd } from "../minute-prices.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const env = process.env as Record<string, string | undefined>;
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = env[k];
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  try {
    const out = fn();
    if (out instanceof Promise) return out.finally(restore);
    restore();
  } catch (err) {
    restore();
    throw err;
  }
}

test("the veto: offline seal first, then the consumer-terms refusal in production, unlocked by KP_ALLOW_CLI_ENGINE", () => {
  assert.deepEqual(relayEngineStatus({ KP_OFFLINE: "1", NODE_ENV: "production" }), { ok: false, reason: "offline_policy" });
  assert.deepEqual(relayEngineStatus({ NODE_ENV: "production" }), { ok: false, reason: "consumer_terms_policy" });
  assert.deepEqual(relayEngineStatus({ NODE_ENV: "production", KP_ALLOW_CLI_ENGINE: "0" }), { ok: false, reason: "consumer_terms_policy" });
  // Unlocked: whatever is left is the install question (CLI present or not), never the policy.
  const unlocked = relayEngineStatus({ NODE_ENV: "production", KP_ALLOW_CLI_ENGINE: "1", KP_CLAUDE_CLI: "kp-no-such-claude-binary" });
  assert.deepEqual(unlocked, { ok: false, reason: "not_installed" });
  // The scripted engine is a dev/e2e tool: honoured outside production, ignored in it.
  assert.equal(scriptedEngineRequested({ KP_RELAY_ENGINE: "scripted", NODE_ENV: "development" }), true);
  assert.equal(scriptedEngineRequested({ KP_RELAY_ENGINE: "scripted", NODE_ENV: "production" }), false);
  assert.deepEqual(relayEngineStatus({ KP_RELAY_ENGINE: "scripted", NODE_ENV: "production" }), { ok: false, reason: "consumer_terms_policy" });
  assert.deepEqual(relayEngineStatus({ KP_RELAY_ENGINE: "scripted", KP_OFFLINE: "1" }), { ok: true, engine: "scripted" });
});

test("the warm child runs in GENERATE stance: no tools, no MCP, no slash commands, no session, no permission tool", () => {
  const args = relayCliArgs("/tmp/system.txt", "sonnet");
  const at = (flag: string) => args.indexOf(flag);
  assert.equal(args[at("--tools") + 1], "", "--tools \"\" removes every built-in tool");
  assert.ok(at("--strict-mcp-config") >= 0 && at("--mcp-config") < 0, "no MCP server can load");
  assert.ok(at("--disable-slash-commands") >= 0);
  assert.ok(at("--no-session-persistence") >= 0);
  assert.equal(args[at("--setting-sources") + 1], "project", "no user settings or hooks");
  assert.equal(args[at("--system-prompt-file") + 1], "/tmp/system.txt");
  assert.equal(args[at("--input-format") + 1], "stream-json");
  assert.equal(args[at("--model") + 1], "sonnet");
  for (const forbidden of ["--permission-prompt-tool", "--dangerously-skip-permissions", "--allowedTools", "--allowed-tools", "--add-dir", "--permission-mode"]) {
    assert.ok(!args.includes(forbidden), `${forbidden} must never be on a relay child's argv`);
  }
  assert.ok(!relayCliArgs("/tmp/s.txt", null).includes("--model"));
  // Seat billing: the child never sees an API key, nor the parent session's markers.
  const env = claudeChildEnv({ ANTHROPIC_API_KEY: "sk", ANTHROPIC_AUTH_TOKEN: "t", CLAUDECODE: "1", PATH: "/bin" });
  assert.deepEqual([env.ANTHROPIC_API_KEY, env.ANTHROPIC_AUTH_TOKEN, env.CLAUDECODE, env.PATH], [undefined, undefined, undefined, "/bin"]);
  // The pool spawns with exactly that env and that argv (no second spawn path).
  const src = readFileSync(join(HERE, "cli-pool.ts"), "utf8");
  assert.equal(src.match(/env: claudeChildEnv\(\)/g)?.length, 2, "both spawn shapes use the stripped env");
  assert.equal(src.match(/= relayCliArgs\(/g)?.length, 1, "one spawn site, built from relayCliArgs");
});

test("STT hybrid: whisper is authoritative; a failure falls back to the browser caption, flagged", async () => {
  const wav = new Uint8Array(2000);
  const ok = { transcribe: async () => ({ text: " I build payment systems. " }) } as never;
  assert.deepEqual(await transcribeRelayClip({ audio: wav, language: "en", draftText: "caption", stt: ok }), { text: "I build payment systems.", fidelity: "whisper" });
  const broken = { transcribe: async () => { throw new Error("whisper-cli binary not found"); } } as never;
  assert.deepEqual(await transcribeRelayClip({ audio: wav, language: "en", draftText: " caption ", stt: broken }), { text: "caption", fidelity: "browser" });
  const silent = { transcribe: async () => ({ text: "" }) } as never;
  assert.deepEqual(await transcribeRelayClip({ audio: wav, language: "en", draftText: "heard this", stt: silent }), { text: "heard this", fidelity: "browser" });
  assert.equal(await transcribeRelayClip({ audio: null, language: "en", draftText: "  ", stt: broken }), null);
});

test("the adapter: enabled explicitly, vetoed in production, connect remembers the brief and answers the relay payload", async () => {
  const a = new RelayVoiceAdapter(async () => true);
  withEnv({ KP_VOICE_RELAY: undefined, KP_RELAY_ENGINE: "scripted", NODE_ENV: "development" }, () => {
    assert.equal(a.available(), false);
    assert.equal(a.unavailableReason(), "relay_disabled");
  });
  withEnv({ KP_VOICE_RELAY: "1", KP_RELAY_ENGINE: "scripted", NODE_ENV: "development" }, () => {
    assert.equal(a.available(), true);
    assert.equal(a.unavailableReason(), null);
  });
  withEnv({ KP_VOICE_RELAY: "1", NODE_ENV: "production", KP_ALLOW_CLI_ENGINE: undefined, KP_OFFLINE: undefined }, () => {
    assert.equal(a.available(), false);
    assert.equal(a.unavailableReason(), "consumer_terms_policy");
    assert.deepEqual([...a.requiredEnv], ["KP_VOICE_RELAY", "KP_ALLOW_CLI_ENGINE"], "the need list names the unlock");
  });
  withEnv({ KP_VOICE_RELAY: "1", KP_OFFLINE: "1", KP_RELAY_ENGINE: undefined }, () => {
    assert.equal(a.unavailableReason(), "offline_policy");
  });
  const connect = await a.connect({ instructions: "PRIVATE brief", language: "cs-CZ", sessionToken: "tok-relay-1", tools: [{ name: "end_interview", description: "", parameters: {} }] });
  assert.deepEqual(connect, { provider: "relay", languages: ["cs"], ttsFallback: ["cs", "en"], stt: true });
  assert.doesNotMatch(JSON.stringify(connect), /PRIVATE/, "the brief never rides to the browser");
  assert.deepEqual(recallRelayBrief("tok-relay-1"), { instructions: "PRIVATE brief", directed: true });
});

test("the relay is free and never failed over", () => {
  assert.equal(isSelfHostedProvider("relay", {} as NodeJS.ProcessEnv), true);
  assert.equal(voiceMinuteCostUsd("relay", 30), 0);
  const all = { openai: true, elevenlabs: true, relay: true };
  assert.deepEqual(failoverOrder("relay", all, isSelfHostedProvider), []);
  assert.deepEqual(failoverOrder("openai", all, () => false), ["elevenlabs"], "a paid call is never rescued onto the relay");
});

test("the scripted engine is stateless: the line follows the candidate answers in the view", async () => {
  const llm = scriptedTurnLLM(["first", "second"], "bye");
  const ask = (n: number) =>
    llm.complete({ sessionKey: "s:1", system: "", timeoutMs: 1, messages: [{ role: "user", content: Array.from({ length: n }, (_, i) => `Candidate: a${i}`).join("\n") || "(begin)" }] });
  assert.equal(await ask(0), "first");
  assert.equal(await ask(1), "second");
  assert.match(await ask(2), /end_interview[\s\S]*bye$/);
});

// WP3: connect.stt is a PROBE of the on-device engine — ready only when an allowed
// provider reports "ready"; absent, broken, disallowed or a throwing probe all read false.
test("connect.stt: whisper readiness is probed, never transcribed, and any doubt reads false", async () => {
  const st = (state: string, allowed = true) => ({ status: async () => [{ allowed, probe: { state } }] }) as never;
  assert.equal(await relayWhisperReady(st("ready")), true);
  assert.equal(await relayWhisperReady(st("absent")), false);
  assert.equal(await relayWhisperReady(st("broken")), false);
  assert.equal(await relayWhisperReady(st("ready", false)), false);
  assert.equal(await relayWhisperReady({ status: async () => { throw new Error("readdir failed"); } } as never), false);
  const none = await new RelayVoiceAdapter(async () => false).connect({ instructions: "x", language: "en", sessionToken: "tok-relay-stt" });
  assert.deepEqual(none, { provider: "relay", languages: ["en"], ttsFallback: ["cs", "en"], stt: false });
});
