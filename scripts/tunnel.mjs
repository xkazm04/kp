// tunnel — the pure + process halves of `npm run up -- --public` (cx T9).
//
// `--public` puts the candidate doors on the internet through a Cloudflare quick tunnel
// (no account, no config) — or a named tunnel with a stable hostname — and the launcher
// hands that hostname to the app as KP_PUBLIC_HOST, so the tunnel serves ONLY the
// candidate surface (app/_lib/auth/public-host.ts) and the studio stays on localhost,
// still behind the operator password. This
// file holds what that needs apart from the launcher itself so the parts that can be
// wrong are testable without a network: the trycloudflare URL parser, the password
// rules, the open-mode decision, and the cloudflared child.
//
// cloudflared is a THIRD-PARTY binary the owner installs; nothing here downloads it and
// no npm dependency is added. Node builtins only (up.mjs must run on any Node).
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";

export const MIN_PUBLIC_PASSWORD_LENGTH = 12;

/** The https quick-tunnel address in one line of cloudflared's output
 *  ("|  https://random-words-here.trycloudflare.com  |"), or null. */
export function parseTunnelUrl(text) {
  const m = /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.trycloudflare\.com/i.exec(String(text || ""));
  return m ? m[0].toLowerCase() : null;
}

/** One line per platform; printed when cloudflared is not on PATH. */
export const CLOUDFLARED_INSTALL = [
  "Windows:  winget install --id Cloudflare.cloudflared",
  "macOS:    brew install cloudflared",
  "Linux:    https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ (or your package manager)",
];

/** What `--public` does about the operator password. Pure: env + whether a person can
 *  be asked in, answer = what to do.
 *    have    a password is already configured (open mode is off) — nothing to ask
 *    prompt  open mode and a terminal is attached — ask for one
 *    refuse  open mode and nobody to ask — exit non-zero with `message` */
export function publicPasswordPlan(env, { isTTY }) {
  const configured = String(env.KP_OPERATOR_PASSWORD || "");
  // A configured password meets the same floor as a typed one: "admin" in .env.local is
  // not a studio password for an address anyone on the internet can open.
  if (configured.length >= MIN_PUBLIC_PASSWORD_LENGTH) return { action: "have" };
  const weak = configured.trim() !== "";
  if (isTTY) {
    return {
      action: "prompt",
      message: weak
        ? `The configured KP_OPERATOR_PASSWORD is too short for a public studio (under ${MIN_PUBLIC_PASSWORD_LENGTH} characters); choose one for this run.`
        : "--public makes this studio reachable from the internet, so it needs a password.",
    };
  }
  return {
    action: "refuse",
    message: weak
      ? `--public will not start: KP_OPERATOR_PASSWORD is under ${MIN_PUBLIC_PASSWORD_LENGTH} characters. Set a longer one in .env.local or the shell and run it again, or run it in a terminal to be asked.`
      : "--public will not start in open mode (no KP_OPERATOR_PASSWORD): set KP_OPERATOR_PASSWORD in .env.local or the shell and run it again, or run it in a terminal to be asked.",
  };
}

/** The env files `next dev` reads, highest precedence first (@next/env: the first file
 *  that assigns a key wins, and the process environment beats every file). */
export const NEXT_DEV_ENV_FILES = [".env.development.local", ".env.local", ".env.development", ".env"];

/** The KP_OPERATOR_PASSWORD the dev server will run with: the process env when it is
 *  set at all, else the first env file, in Next's order, that assigns it (blank
 *  included: a blank assignment there is open mode in the app). `readFile(name)` returns
 *  the text or null. Returns "" when nothing assigns it. */
export function operatorPasswordFromEnv(env, readFile) {
  if (env.KP_OPERATOR_PASSWORD !== undefined) return String(env.KP_OPERATOR_PASSWORD);
  for (const name of NEXT_DEV_ENV_FILES) {
    const text = readFile(name);
    if (text == null) continue;
    if (/^\s*(?:export\s+)?KP_OPERATOR_PASSWORD\s*=/m.test(text)) return passwordFromEnvFile(text);
  }
  return "";
}

/** Why a typed password is not acceptable, or null. */
export function passwordProblem(password, confirm) {
  if (String(password || "").length < MIN_PUBLIC_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PUBLIC_PASSWORD_LENGTH} characters - this studio is reachable from the internet.`;
  }
  if (password !== confirm) return "The two entries differ.";
  return null;
}

/** KP_OPERATOR_PASSWORD from .env.local / .env text (Next loads these for the app, but
 *  the launcher's own environment does not see them). Last assignment wins; quotes are
 *  stripped. Returns "" when absent or blank. */
export function passwordFromEnvFile(text) {
  let value = "";
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?KP_OPERATOR_PASSWORD\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    value = m[1].replace(/^(["'])(.*)\1$/, "$2");
  }
  return value;
}

/** Ask for a line without echoing it. Resolves to the typed text; rejects on Ctrl+C. */
export function readHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    let buf = "";
    input.setRawMode?.(true);
    input.resume();
    input.setEncoding("utf8");
    const done = (fn, value) => {
      input.removeListener("data", onData);
      input.setRawMode?.(false);
      input.pause();
      output.write("\n");
      fn(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done(resolve, buf);
        if (ch === "\u0003") return done(reject, new Error("cancelled"));
        if (ch === "\u007f" || ch === "\u0008") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    input.on("data", onData);
  });
}

/** Ask twice, hidden, until the password passes. Never echoes or logs it. */
export async function askNewPassword(io) {
  for (;;) {
    const first = await readHidden("Choose a studio password: ", io);
    const second = await readHidden("Repeat it: ", io);
    const problem = passwordProblem(first, second);
    if (!problem) return first;
    (io?.output || process.stderr).write(`${problem}\n`);
  }
}

/** True when `cloudflared` runs on this machine. */
export function cloudflaredAvailable() {
  const r = spawnSync("cloudflared", ["--version"], { stdio: "ignore", shell: process.platform === "win32" });
  return !r.error && r.status === 0;
}

/** A free local TCP port at or above `from` (the tunnel must be pointed at a port
 *  before the app has started, so the launcher chooses it). */
export function freePort(from = 3000) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      const srv = createServer();
      srv.once("error", () => tryPort(p + 1));
      srv.once("listening", () => srv.close(() => resolve(p)));
      srv.listen(p);
    };
    tryPort(from);
  });
}

/** Start `cloudflared tunnel --url http://localhost:<port>`. Resolves { url, child }
 *  once the trycloudflare address appears in its output (it logs to stderr); rejects
 *  on spawn failure, early exit, or `timeoutMs`. The caller owns killing the child. */
export function startQuickTunnel(port, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://localhost:${port}`], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error(`cloudflared did not report a public address within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    const onData = (chunk) => {
      const url = parseTunnelUrl(chunk.toString("utf8"));
      if (url) finish(resolve, { url, child });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => finish(reject, err));
    child.on("exit", (code) => finish(reject, new Error(`cloudflared exited early (code ${code})`)));
  });
}

// --- named tunnel (stable hostname) -------------------------------------------------
//
// A quick tunnel's address changes on every start, so every link sent before a restart
// dies. A NAMED tunnel (a free Cloudflare account + a domain on Cloudflare) keeps one
// hostname. The one-time setup is the owner's (cloudflared tunnel login / create / route
// dns — docs/architecture/self-hosting.md); this launcher only RUNS the tunnel:
//   npm run up -- --public --tunnel-name <name> --public-hostname <host>

// Both values reach a command line (shell:true on Windows), so they are held to the shapes
// cloudflared accepts and nothing else — no spaces, quotes or shell metacharacters.
const TUNNEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Which tunnel `--public` opens. Pure: parsed flags in, plan out.
 *    { kind: "none" }                          not --public
 *    { kind: "quick" }                         --public alone
 *    { kind: "named", name, hostname, url }    --public --tunnel-name N --public-hostname H
 *    { kind: "error", message }                a half-given or malformed pair */
export function tunnelPlan({ public: isPublic, tunnelName, publicHostname }) {
  const name = tunnelName == null ? "" : String(tunnelName).trim();
  const host = publicHostname == null ? "" : String(publicHostname).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!isPublic) {
    return name || host ? { kind: "error", message: "--tunnel-name and --public-hostname only mean something with --public." } : { kind: "none" };
  }
  if (!name && !host) return { kind: "quick" };
  if (!name || !host) return { kind: "error", message: "A named tunnel needs both --tunnel-name <name> and --public-hostname <host>." };
  if (!TUNNEL_NAME.test(name)) return { kind: "error", message: `--tunnel-name "${name}" is not a tunnel name (letters, digits, dot, dash, underscore).` };
  if (!HOSTNAME.test(host)) return { kind: "error", message: `--public-hostname "${host}" is not a hostname (for example interviews.example.com).` };
  return { kind: "named", name, hostname: host, url: `https://${host}` };
}

/** True once cloudflared reports an edge connection for a named tunnel. */
export function namedTunnelReady(text) {
  return /Registered tunnel connection/i.test(String(text || ""));
}

/** Run an EXISTING named tunnel to http://localhost:<port>. Resolves { url, child } once
 *  cloudflared registers its first edge connection; rejects on spawn failure, early exit
 *  (an unknown tunnel name or missing credentials exit at once), or `timeoutMs`. The DNS
 *  route for `hostname` is the owner's one-time setup — cloudflared does not report it, so
 *  a wrong route shows up as a Cloudflare error page, not here. */
export function startNamedTunnel(port, { name, hostname }, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("cloudflared", ["tunnel", "--no-autoupdate", "run", "--url", `http://localhost:${port}`, name], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error(`cloudflared did not connect tunnel "${name}" within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    const onData = (chunk) => {
      if (namedTunnelReady(chunk.toString("utf8"))) finish(resolve, { url: `https://${hostname}`, child });
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => finish(reject, err));
    child.on("exit", (code) =>
      finish(reject, new Error(`cloudflared exited early (code ${code}) - does the tunnel "${name}" exist on this machine? (cloudflared tunnel list)`)),
    );
  });
}

/** Stop a tunnel child (whole tree on Windows, where shell:true wraps it). */
export function killTunnel(child) {
  if (!child || child.pid == null || child.killed) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
  else {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  }
}
