// The public-surface allow-list for the fail-closed auth gate in `proxy.ts`.
//
// Kept in its own pure, dependency-free module (no node:crypto, no next/*) so it is
// edge-safe for the proxy AND directly unit-testable — `proxy.ts` lives at the repo
// root, outside the `app/**/*.test.ts` runner glob, which is why this predicate went
// untested long enough to grow two auth bypasses.
//
// FAIL-CLOSED: every path is gated EXCEPT what is listed here. A forgotten recruiter
// route stays gated (safe). A forgotten public route sends a candidate to /login
// (visible, fixable) — never a PII leak.

// Public pages matched EXACTLY — never by segment prefix. "/" is the only member and
// the reason the set exists: every other entry is a path segment, but "/" as a
// PUBLIC_PAGES entry would end in a slash and `underPath` would make it match every
// path in the app, i.e. turn the fail-closed gate off entirely. Keeping it here makes
// that impossible, and `public-routes.test.ts` fails if "/" ever appears in
// PUBLIC_PAGES.
//
// WHY "/" IS PUBLIC (2026-09-03): `app/page.tsx` already renders the marketing landing
// (SparkHome — static, DB-free, no session read beyond the gate) for an anonymous
// visitor and the workspace only once `hasEnteredWorkspace()` says so. In password mode
// the proxy never let that branch run: the root redirected to /login, so every
// marketing link, OG unfurl and crawler hitting the site's own front door met a login
// form. robots.ts allows "/" and sitemap.ts lists it — the gate was the odd one out.
export const PUBLIC_PAGES_EXACT: ReadonlySet<string> = new Set(["/"]);

export const PUBLIC_PAGES = [
  "/login",
  "/about",
  "/market",
  "/landing",
  // Legal pages (2026-08-05): a privacy policy and terms MUST be reachable by an
  // anonymous visitor — a candidate deciding whether to consent, or a buyer's legal
  // reviewer — so gating them in password mode would defeat their purpose. Both are
  // static, four-locale server components with no per-workspace data.
  "/privacy",
  "/terms",
  // The trust posture board, public since 2026-08-05 (was noindexed/internal): it is
  // the evidence page behind the landing's verified-hiring claims and is linked from
  // the public footer, so it must survive the fail-closed gate in password mode.
  // Static claims only (trust-posture.ts), no candidate or workspace data.
  "/trust",
  "/apply/",
  "/offer/",
  "/schedule/",
  "/interview/",
  "/status/",
  // GDPR self-service (Art. 15/17): the "manage your data" footer on every candidate
  // comm links to an ABSOLUTE `<base>/data/<erasureToken>` (comms-dispatch.ts). The
  // page is token-gated and carries no session, so without this entry every one of
  // those links 302'd to /login in password mode — the right-to-erasure path was
  // unreachable for exactly the people it exists for.
  "/data/",
  // ePrivacy Art. 13(4) opt-out: the unsubscribe footer on every candidate comm links
  // to an ABSOLUTE `<base>/stop/<optOutToken>` (comms-dispatch.ts). Same posture as
  // /data/ above and the same reason it must be listed — a login wall in front of an
  // unsubscribe link is a message with no valid address to decline further messages.
  "/stop/",
  "/skill/",
  "/devcase/apply/",
  "/invite/",
  // Public, shareable JD detail page (Apply CTA + OG unfurl). It is a SERVER component
  // that reads the DB directly and gates its recruiter controls on isOperator(), so the
  // page is public while `/api/jds/*` stays gated.
  "/jds/",
  // Self-serve registration (the /login sibling): an anonymous visitor must reach the
  // form to create an account. The page itself (and POST /api/auth/register, already
  // public under the /api/auth/ prefix) additionally 404s unless KP_SIGNUP_ENABLED is
  // set (workspace-lock.signupEnabled) — public-by-design here, feature-gated in-route.
  "/signup",
];

export const PUBLIC_API_PREFIXES = [
  "/api/auth/",
  "/api/apply/",
  "/api/offer/",
  "/api/status/",
  // The API behind the /data/<token> page above — GET projects "what we hold", POST
  // performs the candidate-initiated erasure. Authed by the opaque CSPRNG erasure
  // token alone (the route reads no session), so the proxy gate would 401 it before
  // its own token lookup ran. Trailing slash = strict descendants: `/api/data` itself
  // and any future sibling stay gated.
  "/api/data/",
  // The API behind the /stop/<token> page above — GET projects the role the letter was
  // about plus whether the stop is already on file, POST records the candidate's
  // opt-out. Authed by the opaque CSPRNG opt-out token alone (no session), and it is
  // ALSO the RFC 8058 one-click target a mail provider POSTs unattended — a provider
  // has no cookie to present, so a gated path would make the header inert. Trailing
  // slash = strict descendants: `/api/stop` itself and any future sibling stay gated.
  "/api/stop/",
  "/api/skill-profile/",
  "/api/devcase/session",
  // Inbound ad/email intake (token-authed) only. `/api/channels/webhooks*` is the
  // RECRUITER console and must stay gated — the old entry was the whole `/api/channels/`
  // subtree, which served that console to anonymous callers.
  "/api/channels/inbound",
  "/api/invite/",
  // Agent-bridge inbound report (token-authed): a hired Personas agent POSTs
  // cost/activity/lifecycle here — a MACHINE with a report token, never a browser
  // with a session cookie, so the proxy gate would 401 it before the route's own
  // token auth ran (the documented public-routes trap). Trailing slash = strict
  // descendants only: the rest of /api/agents (roster, pair, dispatch, refresh)
  // is the RECRUITER console and stays gated.
  "/api/agents/report/",
];

export const PUBLIC_API_EXACT: ReadonlySet<string> = new Set([
  "/api/health",
  "/api/demo", // public entry: mints an isolated "demo"-workspace session for the guided sim
  "/api/extract-text",
  "/api/billing/webhook", // Polar posts here; the rest of /api/billing is recruiter
  "/api/devcase/inbound", // candidate apply webhook; the rest of /api/devcase is recruiter
  "/api/interview/connect", // candidate voice runtime; create/by-entry/compare/revoke are recruiter
  "/api/interview/complete",
  // The live call's producer channel (ADR 0010): the candidate's browser posts turns and
  // the interviewer model's tool calls here mid-call. Token-authed exactly like its two
  // siblings — the candidate has no session cookie.
  "/api/interview/director",
  // The candidate's opt-in microphone upload (WP3). EXACT, deliberately: the playback
  // door one segment below it (`/api/interview/recording/<sessionId>`) serves that audio
  // back and is a RECRUITER surface, so it must stay gated. An entry in PUBLIC_API_PREFIXES
  // would have opened both. Token-authed like its three siblings — the credential rides in
  // `x-kp-token`, never in the URL, because this one is a live interview's bearer token.
  "/api/interview/recording",
  // The free RELAY provider's two candidate doors (spark free-interview-link, WP1): one
  // turn at a time (audio/text in, the interviewer's words out) and the Piper speech
  // fallback. Token-authed exactly like /director; neither has a recruiter sibling below it.
  "/api/interview/turn",
  "/api/interview/speak",
  // The candidate's "I'd rather talk to a person" (spark free-interview-link, WP3), for
  // EVERY provider. Token-authed like its siblings; no recruiter sibling below it.
  "/api/interview/request-human",
  // The relay's asynchronous delivery-receipt callback (bounce/complaint/drop), same
  // rationale as /api/billing/webhook and /api/devcase/inbound: a MACHINE posts here,
  // never a browser with a session cookie, so the operator gate would 401 it before its
  // own auth ran — leaving the whole bounce subsystem inert in any password-protected
  // deployment. It is NOT unauthenticated: the route is 503 unless COMMS_CALLBACK_SECRET
  // is set, then requires a constant-time `x-comms-secret` match, a ±5-minute
  // `x-comms-timestamp`, and a nonce replay guard. The rest of /api/comms (the recruiter
  // read + resend) stays gated.
  "/api/comms/callback",
  // The uploaded company logo. Candidate pages (offer/apply/schedule) have no session
  // and render it as an <img>, so GET must be anonymous: it is read-only, carries no
  // secret and serves bytes the upload door already validated. EXACT, deliberately —
  // nothing else under /api/brand becomes public — and because POST/DELETE share this
  // path, those handlers re-verify the session and org:manage themselves.
  "/api/brand/logo",
]);

// Candidate schedule links are `/api/schedule/<token>` — exactly ONE segment below the
// base. `/api/schedule` (recruiter scheduler settings) and the whole
// `/api/schedule/invite` subtree (recruiter token minting, incl. `/bulk`) stay gated.
const SCHEDULE_TOKEN = /^\/api\/schedule\/[^/]+$/;

/** Match an allow-list entry against a path by PATH SEGMENT, never by raw string prefix.
 *
 *  An entry ending in `/` matches strict descendants only (`/apply/` ⇒ `/apply/42`).
 *  An entry without one matches itself or a descendant (`/market` ⇒ `/market`, `/market/cz`).
 *  Neither ever matches a longer sibling: `/marketing` is NOT under `/market`, and
 *  `/api/devcase/sessionX` is NOT under `/api/devcase/session`.
 *
 *  This fixes a class of bug, not one route. The old matcher used `p.startsWith(entry)`
 *  plus a single hand-written `p !== "/api/schedule/invite"` exclusion — so
 *  `/api/schedule/invite/bulk`, a CHILD of the excluded route added later, was served as a
 *  public candidate endpoint. Segment matching makes a newly-added child inherit its
 *  parent's gating instead of silently escaping it. */
export function underPath(p: string, entry: string): boolean {
  if (entry.endsWith("/")) return p.startsWith(entry);
  return p === entry || p.startsWith(entry + "/");
}

/** True when `pathname` is public-by-design and the auth gate must let it through. */
export function isPublicPath(p: string): boolean {
  if (PUBLIC_PAGES_EXACT.has(p)) return true;
  if (PUBLIC_API_EXACT.has(p)) return true;
  if (PUBLIC_API_PREFIXES.some((x) => underPath(p, x))) return true;
  if (SCHEDULE_TOKEN.test(p) && !underPath(p, "/api/schedule/invite")) return true;
  if (PUBLIC_PAGES.some((x) => underPath(p, x))) return true;
  return false;
}
