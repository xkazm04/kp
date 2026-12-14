// Public-only host mode (KP_PUBLIC_HOST) — the pure rule AND the proxy that applies it.
//
// The proxy half drives the real `proxy()` with NextRequest, the way app/shell-headers.test.ts
// does: a refused path is a rewrite to the unknown route (x-middleware-rewrite), a served one
// is a pass-through (x-middleware-next) or the ordinary gate's answer.
import test from "node:test";
import assert from "node:assert/strict";
import {
  STUDIO_DOORS,
  normalizeHost,
  onPublicHost,
  publicHostAllows,
  publicHostRefuses,
  publicHostsFromEnv,
} from "./public-host";
import { crossSiteWriteRefused } from "./same-origin";
import { isPublicPath } from "./public-routes";
import { UNKNOWN_ROUTE_PATH } from "../jobseeker/enabled";

const TUNNEL = "quiet-river-words.trycloudflare.com";
const ENV = { KP_PUBLIC_HOST: TUNNEL };

const STUDIO_PATHS = [
  "/",
  "/login",
  "/signup",
  "/one",
  "/history",
  "/setup",
  "/control",
  "/interview-lab",
  "/me",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/demo",
  "/api/pipeline",
  "/api/jds/save",
  "/api/interview/create",
  "/api/interview/sessions",
  "/api/interview/recording/sess-1", // the recruiter playback door one segment below the upload
  "/api/schedule/invite",
  "/api/schedule/invite/bulk",
  "/api/brand",
  "/api/jobseeker/cv.pdf",
  "/%6Cogin", // an escape never widens what is served
];

const CANDIDATE_PATHS = [
  "/interview/tok-abc",
  "/api/interview/connect",
  "/api/interview/complete",
  "/api/interview/director",
  "/api/interview/recording",
  "/schedule/tok-abc",
  "/api/schedule/tok-abc",
  "/apply/42",
  "/api/apply/42",
  "/offer/tok",
  "/api/offer/tok",
  "/status/tok",
  "/api/status/tok",
  "/data/tok",
  "/api/data/tok",
  "/stop/tok",
  "/api/stop/tok",
  "/skill/tok",
  "/devcase/apply/x",
  "/invite/tok",
  "/jds/some-role",
  "/privacy",
  "/terms",
  "/trust",
  "/api/health",
  "/api/brand/logo",
  "/_next/static/chunks/main.js",
  "/_next/webpack-hmr",
];

test("normalizeHost folds scheme, port, case and a trailing dot away", () => {
  assert.equal(normalizeHost("https://Quiet-River.trycloudflare.com/"), "quiet-river.trycloudflare.com");
  assert.equal(normalizeHost("kp.example.com:443"), "kp.example.com");
  assert.equal(normalizeHost("kp.example.com."), "kp.example.com");
  assert.equal(normalizeHost(""), null);
  assert.equal(normalizeHost(null), null);
});

test("KP_PUBLIC_HOST is a comma-separated list; unset or blank is the empty list", () => {
  assert.deepEqual(publicHostsFromEnv({}), []);
  assert.deepEqual(publicHostsFromEnv({ KP_PUBLIC_HOST: " , " }), []);
  assert.deepEqual(publicHostsFromEnv({ KP_PUBLIC_HOST: `https://${TUNNEL}, Jobs.Example.com:443` }), [TUNNEL, "jobs.example.com"]);
});

test("a request is on the public host when ANY name it carries matches", () => {
  const hosts = [TUNNEL];
  assert.equal(onPublicHost(hosts, { host: TUNNEL, forwardedHost: null }), true);
  assert.equal(onPublicHost(hosts, { host: "localhost:3000", forwardedHost: TUNNEL }), true);
  assert.equal(onPublicHost(hosts, { host: "localhost:3000", forwardedHost: `proxy.internal, ${TUNNEL}` }), true);
  assert.equal(onPublicHost(hosts, { host: "localhost:3000", forwardedHost: null, urlHost: `${TUNNEL}:443` }), true);
  // A forwarded header naming localhost cannot lift the restriction off the tunnel's Host.
  assert.equal(onPublicHost(hosts, { host: TUNNEL, forwardedHost: "localhost:3000" }), true);
  assert.equal(onPublicHost(hosts, { host: "localhost:3000", forwardedHost: null, urlHost: "localhost:3000" }), false);
  assert.equal(onPublicHost([], { host: TUNNEL, forwardedHost: TUNNEL }), false);
});

test("on the public host the studio and non-public APIs are refused", () => {
  for (const p of STUDIO_PATHS) {
    assert.equal(publicHostAllows(p), false, `${p} must not be served on the public host`);
    assert.equal(publicHostRefuses({ pathname: p, host: TUNNEL, forwardedHost: null }, ENV), true, p);
  }
});

test("on the public host the candidate surface, static assets and health pass", () => {
  for (const p of CANDIDATE_PATHS) {
    assert.equal(publicHostAllows(p), true, `${p} must be served on the public host`);
    assert.equal(publicHostRefuses({ pathname: p, host: TUNNEL, forwardedHost: null }, ENV), false, p);
  }
});

test("every studio door is something isPublicPath allows — the list removes, it never adds", () => {
  for (const door of STUDIO_DOORS) {
    const sample = door.endsWith("/") ? `${door}x` : door;
    assert.equal(isPublicPath(sample), true, `${door} is not public at all; drop it from STUDIO_DOORS`);
    assert.equal(publicHostAllows(sample), false);
  }
  // And nothing the public host serves (outside /_next/) is outside isPublicPath.
  for (const p of CANDIDATE_PATHS.filter((x) => !x.startsWith("/_next/"))) assert.equal(isPublicPath(p), true, p);
});

test("KP_PUBLIC_HOST unset: nothing is refused on any host", () => {
  for (const p of [...STUDIO_PATHS, ...CANDIDATE_PATHS]) {
    assert.equal(publicHostRefuses({ pathname: p, host: TUNNEL, forwardedHost: TUNNEL, urlHost: TUNNEL }, {}), false, p);
  }
});

test("other hosts are untouched while the mode is on", () => {
  for (const p of STUDIO_PATHS) {
    assert.equal(publicHostRefuses({ pathname: p, host: "localhost:3000", forwardedHost: null, urlHost: "localhost:3000" }, ENV), false, p);
  }
});

test("the same-origin write door still passes a same-host POST through the tunnel host", () => {
  for (const pathname of ["/api/interview/complete", "/api/interview/director", "/api/interview/recording", "/api/schedule/tok"]) {
    const input = {
      method: "POST",
      pathname,
      origin: `https://${TUNNEL}`,
      secFetchSite: "same-origin",
      host: TUNNEL,
      forwardedHost: null,
      baseUrl: `https://${TUNNEL}`,
    };
    assert.equal(crossSiteWriteRefused(input), false, pathname);
    assert.equal(crossSiteWriteRefused({ ...input, origin: "https://evil.example", secFetchSite: null }), true, pathname);
  }
});

// --- the real proxy ------------------------------------------------------------------

const PROXY_ENV_KEYS = ["KP_PUBLIC_HOST", "KP_OPERATOR_PASSWORD", "KP_VOICE_INTERVIEW", "KP_ALLOW_OPEN", "KP_SECRET"] as const;

async function withEnv(env: Partial<Record<(typeof PROXY_ENV_KEYS)[number], string>>, fn: () => Promise<void>) {
  const saved = Object.fromEntries(PROXY_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of PROXY_ENV_KEYS) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    await fn();
  } finally {
    for (const k of PROXY_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

async function run(url: string, init?: { method?: string; headers?: Record<string, string> }) {
  const { proxy } = await import("../../../proxy.ts");
  // "next/server.js" with the extension — see app/shell-headers.test.ts for why.
  const { NextRequest } = await import("next/server.js");
  return proxy(new NextRequest(url, init));
}

const hidden = (res: Response) => (res.headers.get("x-middleware-rewrite") ?? "").endsWith(UNKNOWN_ROUTE_PATH);

test("proxy: on the public host a studio path is the unknown route — in open AND password mode", async () => {
  for (const password of [undefined, "a-long-enough-password"]) {
    await withEnv({ KP_PUBLIC_HOST: TUNNEL, KP_OPERATOR_PASSWORD: password, KP_SECRET: "s".repeat(32), KP_VOICE_INTERVIEW: "1" }, async () => {
      for (const p of ["/", "/?tab=hiring", "/login", "/api/pipeline", "/api/auth/login", "/api/interview/create"]) {
        const res = await run(`https://${TUNNEL}${p}`);
        assert.equal(res.status, 200, `${p}: a rewrite, not a ${res.status}`);
        assert.ok(hidden(res), `${p} (password ${password ? "set" : "unset"}) must rewrite to the unknown route`);
        assert.ok(res.headers.get("Content-Security-Policy-Report-Only"), "the 404 still carries the CSP");
      }
    });
  }
});

test("proxy: on the public host the candidate doors pass through", async () => {
  await withEnv({ KP_PUBLIC_HOST: TUNNEL, KP_OPERATOR_PASSWORD: "a-long-enough-password", KP_SECRET: "s".repeat(32), KP_VOICE_INTERVIEW: "1" }, async () => {
    for (const p of ["/interview/tok-abc", "/api/interview/connect", "/api/interview/complete", "/api/interview/director", "/api/interview/recording", "/schedule/tok", "/offer/tok", "/api/health"]) {
      const res = await run(`https://${TUNNEL}${p}`);
      assert.equal(res.headers.get("x-middleware-next"), "1", `${p} must pass through`);
      assert.equal(hidden(res), false, p);
    }
    // A same-host candidate POST passes the same-origin door on the tunnel.
    const post = await run(`https://${TUNNEL}/api/interview/complete`, {
      method: "POST",
      headers: { origin: `https://${TUNNEL}`, host: TUNNEL, "sec-fetch-site": "same-origin" },
    });
    assert.equal(post.headers.get("x-middleware-next"), "1");
  });
});

test("proxy: localhost keeps the ordinary gate while the mode is on", async () => {
  await withEnv({ KP_PUBLIC_HOST: TUNNEL, KP_OPERATOR_PASSWORD: "a-long-enough-password", KP_SECRET: "s".repeat(32) }, async () => {
    const page = await run("http://localhost:3000/one");
    assert.equal(page.status, 307, "signed-out studio page on localhost still redirects to /login");
    assert.match(page.headers.get("location") ?? "", /\/login\?next=%2Fone$/);
    const api = await run("http://localhost:3000/api/pipeline");
    assert.equal(api.status, 401);
    assert.equal(hidden(api), false);
  });
});

test("proxy: KP_PUBLIC_HOST unset — the tunnel hostname behaves exactly like any host", async () => {
  await withEnv({ KP_OPERATOR_PASSWORD: "a-long-enough-password", KP_SECRET: "s".repeat(32) }, async () => {
    const page = await run(`https://${TUNNEL}/one`);
    assert.equal(page.status, 307);
    const api = await run(`https://${TUNNEL}/api/pipeline`);
    assert.equal(api.status, 401);
  });
  await withEnv({}, async () => {
    const studio = await run(`https://${TUNNEL}/api/pipeline`);
    assert.equal(studio.headers.get("x-middleware-next"), "1", "open dev mode passes, as before");
    assert.equal(hidden(studio), false);
  });
});
