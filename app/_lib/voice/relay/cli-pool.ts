// A WARM `claude` process per live relay call (spark free-interview-link, WP1).
//
// A cold `claude -p` pays the CLI's start-up on every turn; a relay interview is a
// conversation of a few dozen short turns, so the call keeps one stream-json child
// (`--input-format stream-json --output-format stream-json`) and feeds it one user
// message per model call. Precedent: scripts/onboard-ui/engine.mjs.
//
// STANCE — "generate", exactly the cold lane's (interview-sim/providers.ts). The text
// this child reads is CANDIDATE-CONTROLLED, so it must not be able to do anything but
// write words: `--tools ""` (no built-in tool), `--strict-mcp-config` with no config
// (no MCP server), `--disable-slash-commands`, `--setting-sources project` in an EMPTY
// neutral cwd (no CLAUDE.md, no user hook), `--no-session-persistence`, the system
// prompt from a 0600 file, NO permission-prompt tool, and the child env without
// ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN (the operator's seat, never metered API
// billing) or the session-nesting markers. relayCliArgs() is that argv, pinned by
// cli-pool.test.ts.
//
// CUSTODY — the DB is the conversation of record; this child is a CACHE. The pool
// remembers how many of the caller's messages the child already represents (`fed`) and
// which system prompt it was started with. A call reuses the child ONLY when the system
// digest matches and the caller's view is exactly one user message past what the child
// has seen; any other shape — a restarted server, an evicted or idle-killed child, a
// reconnect (new attempt = new key), a view rebuilt differently — kills it and starts a
// fresh child from the WHOLE view (relay-engine.ts rebuilds that view from
// interview_events every turn). The child can therefore never hold a turn the DB does not:
// it is only ever fed what the engine just reconstructed from the DB.
//
// Pool state lives on globalThis (Next evaluates a module once per bundle; the turn
// route and /complete must see one pool). Idle children die after RELAY_IDLE_MS; at
// most RELAY_POOL_CAP live at once (the least-recently-used idle one is evicted).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { isOffline } from "../../offline";
import { claudeChildEnv, renderConversation, unwrapTurn } from "../../interview-sim/providers";
import type { TurnMessage } from "../../interview-turn/turn-loop";

export const RELAY_IDLE_MS = 120_000;
export const RELAY_POOL_CAP = 4;
/** A runaway child is cut off here. */
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

/** The argv of a warm relay child — the generate stance, nothing that could act. */
export function relayCliArgs(systemFile: string, model: string | null): string[] {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--setting-sources",
    "project",
    "--tools",
    "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--system-prompt-file",
    systemFile,
    ...(model ? ["--model", model] : []),
  ];
}

type Pending = { resolve: (text: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };

type WarmChild = {
  key: string;
  child: ChildProcessWithoutNullStreams;
  systemDigest: string;
  /** How many of the caller's view messages this child already represents. */
  fed: number;
  lastUsedMs: number;
  dead: boolean;
  buffer: string;
  bytes: number;
  pending: Pending | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
};

type Pool = { children: Map<string, WarmChild>; dir: string | null };
const G = globalThis as typeof globalThis & { __kpRelayCliPool?: Pool };
function pool(): Pool {
  if (!G.__kpRelayCliPool) G.__kpRelayCliPool = { children: new Map(), dir: null };
  return G.__kpRelayCliPool;
}

function neutralDir(): string {
  const p = pool();
  if (!p.dir || !existsSync(p.dir)) p.dir = mkdtempSync(path.join(tmpdir(), "kp-relay-claude-"));
  return p.dir;
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

function systemFileFor(system: string): string {
  const file = path.join(neutralDir(), `system-${digest(system)}.txt`);
  try {
    writeFileSync(file, system, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return file;
}

function quoteForCmd(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

function kill(w: WarmChild, reason: string): void {
  if (w.idleTimer) clearTimeout(w.idleTimer);
  w.idleTimer = null;
  if (!w.dead) {
    w.dead = true;
    try {
      w.child.kill();
    } catch {
      /* already gone — the exit is what we wanted */
    }
  }
  if (w.pending) {
    clearTimeout(w.pending.timer);
    const p = w.pending;
    w.pending = null;
    p.reject(new Error(`relay CLI child ended: ${reason}`));
  }
  const p = pool();
  if (p.children.get(w.key) === w) p.children.delete(w.key);
}

function armIdle(w: WarmChild): void {
  if (w.idleTimer) clearTimeout(w.idleTimer);
  w.idleTimer = setTimeout(() => kill(w, "idle"), RELAY_IDLE_MS);
  w.idleTimer.unref?.();
}

/** One stream-json event line from the child. */
function onLine(w: WarmChild, line: string): void {
  const trimmed = line.trim();
  if (!trimmed || !w.pending) return;
  let event: { type?: unknown; subtype?: unknown; is_error?: unknown; result?: unknown };
  try {
    event = JSON.parse(trimmed);
  } catch {
    return; // not an event line — the CLI's own noise
  }
  if (event.type !== "result") return;
  const p = w.pending;
  w.pending = null;
  clearTimeout(p.timer);
  if (event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success")) {
    // The detail can quote the turn (a candidate's words) — withheld, like the cold lane.
    p.reject(new Error(`relay CLI returned an error (subtype=${String(event.subtype)})`));
    return;
  }
  p.resolve(unwrapTurn(String(event.result ?? "")));
}

function spawnChild(key: string, command: string, system: string, model: string | null): WarmChild {
  const args = relayCliArgs(systemFileFor(system), model);
  const viaShell = /\.(cmd|bat)$/i.test(command);
  const child = (
    viaShell
      ? spawn([quoteForCmd(command), ...args.map(quoteForCmd)].join(" "), { shell: true, cwd: neutralDir(), env: claudeChildEnv(), windowsHide: true })
      : spawn(command, args, { cwd: neutralDir(), env: claudeChildEnv(), windowsHide: true })
  ) as ChildProcessWithoutNullStreams;
  const w: WarmChild = { key, child, systemDigest: digest(system), fed: 0, lastUsedMs: Date.now(), dead: false, buffer: "", bytes: 0, pending: null, idleTimer: null };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    w.bytes += Buffer.byteLength(chunk);
    if (w.bytes > MAX_STDOUT_BYTES) return kill(w, "stdout over 4 MB");
    w.buffer += chunk;
    let nl = w.buffer.indexOf("\n");
    while (nl >= 0) {
      onLine(w, w.buffer.slice(0, nl));
      w.buffer = w.buffer.slice(nl + 1);
      nl = w.buffer.indexOf("\n");
    }
  });
  child.stderr.on("data", () => {
    /* stderr can echo the prompt; never logged */
  });
  child.on("error", (err) => kill(w, `spawn error: ${err.message}`));
  child.on("close", (code) => kill(w, `exit ${code}`));
  child.stdin.on("error", () => {
    /* the child exited before reading — its close event carries the reason */
  });
  return w;
}

/** Make room for one more child: evict the least-recently-used IDLE one. False when
 *  every child is mid-turn (the caller then answers cold). */
function makeRoom(): boolean {
  const p = pool();
  if (p.children.size < RELAY_POOL_CAP) return true;
  const idle = [...p.children.values()].filter((w) => !w.pending).sort((a, b) => a.lastUsedMs - b.lastUsedMs);
  if (!idle[0]) return false;
  kill(idle[0], "evicted");
  return true;
}

export type WarmCompleteRequest = {
  sessionKey: string;
  system: string;
  messages: TurnMessage[];
  timeoutMs: number;
  command: string;
  model: string | null;
};

/** The next assistant turn over `messages`, on this call's warm child (reused when it is
 *  in step with the view, rebuilt from the whole view otherwise). Throws on any failure;
 *  the caller falls back to a cold call. */
export async function warmCliComplete(req: WarmCompleteRequest): Promise<string> {
  if (isOffline()) throw new Error("KP_OFFLINE is set: the Claude CLI reaches Anthropic's cloud");
  const last = req.messages[req.messages.length - 1];
  if (!last || last.role !== "user") throw new Error("the interviewer view must end on a user message");
  const p = pool();
  let w = p.children.get(req.sessionKey) ?? null;
  if (w && (w.dead || w.pending || w.systemDigest !== digest(req.system) || w.fed !== req.messages.length - 1)) {
    // Diverged from the record (or busy): the DB's view wins, the child is rebuilt.
    kill(w, "diverged from the record");
    w = null;
  }
  let text: string;
  if (w) {
    text = last.content;
  } else {
    if (!makeRoom()) throw new Error("relay CLI pool is full of in-flight turns");
    w = spawnChild(req.sessionKey, req.command, req.system, req.model);
    p.children.set(req.sessionKey, w);
    text = req.messages.length === 1 ? last.content : renderConversation(req.messages);
  }
  const child = w;
  if (child.idleTimer) clearTimeout(child.idleTimer);
  child.lastUsedMs = Date.now();
  const reply = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => kill(child, `timed out after ${Math.round(req.timeoutMs / 1000)} s`), req.timeoutMs);
    child.pending = { resolve, reject, timer };
    child.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`, "utf8");
  });
  child.fed = req.messages.length + 1;
  child.lastUsedMs = Date.now();
  armIdle(child);
  return reply;
}

/** Kill every warm child of one session (any attempt). Idempotent. */
export function releaseWarmSessions(sessionId: string): void {
  for (const w of [...pool().children.values()]) {
    if (w.key === sessionId || w.key.startsWith(`${sessionId}:`)) kill(w, "released");
  }
}

/** Live children — for tests and diagnostics. */
export function warmPoolSize(): number {
  return pool().children.size;
}
