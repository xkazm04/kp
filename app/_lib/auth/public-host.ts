// Public-only host mode: the hostname(s) in KP_PUBLIC_HOST serve the candidate surface
// and nothing else.
//
// WHY: `npm run up -- --public` puts the app behind a Cloudflare tunnel so a candidate can
// open an interview / schedule / offer link from anywhere. Before this module the tunnel
// hostname exposed the WHOLE app — the recruiter studio included — guarded only by the
// operator password (and in open mode by nothing). On a host listed here the studio does
// not exist: every path outside the candidate surface answers what an unknown route
// answers (404, not a 401 or a /login redirect — a login form advertises that there is a
// studio behind the address). Requests on any other host (localhost, the LAN address the
// owner works on) are untouched, and with KP_PUBLIC_HOST unset nothing changes at all.
//
// WHAT "CANDIDATE SURFACE" MEANS HERE: every path `isPublicPath` already allows (the
// token doors, legal/trust pages, machine webhooks, /api/health) EXCEPT the studio's own
// front doors — '/', /login, /signup, /api/auth/*, /api/demo. '/' is a 404 rather than the
// landing: no candidate link points at the bare hostname, and the landing's CTAs all lead
// into the studio. Framework internals under /_next/ pass (fonts, chunks, dev HMR).
//
// Pure and edge-safe (no node:*, no next/*) so proxy.ts can import it and it is
// unit-testable; the env is a parameter.

import { isPublicPath, underPath } from "./public-routes";

type Env = Readonly<Record<string, string | undefined>>;

/** The studio's own entry doors. Public in `isPublicPath` (someone has to be able to sign
 *  in) but never on a public-only host. Same segment semantics as public-routes.ts. */
export const STUDIO_DOORS: readonly string[] = ["/login", "/signup", "/api/auth/", "/api/demo"];

/** One hostname, lower-cased, no port, no scheme, no path; null when unusable. Accepts
 *  `kp.example.com`, `kp.example.com:443` and `https://kp.example.com/` alike. */
export function normalizeHost(value: string | null | undefined): string | null {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  try {
    const host = new URL(raw.includes("://") ? raw : `http://${raw}`).hostname.toLowerCase();
    return host.replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

/** KP_PUBLIC_HOST, parsed: comma-separated hostnames. Empty list = the mode is off. */
export function publicHostsFromEnv(env: Env = process.env): string[] {
  return String(env.KP_PUBLIC_HOST ?? "")
    .split(",")
    .map(normalizeHost)
    .filter((h): h is string => h !== null);
}

export interface PublicHostInput {
  pathname: string;
  host: string | null;
  forwardedHost: string | null;
  /** Host of the request URL as Next saw it. */
  urlHost?: string | null;
}

/** Did this request arrive on a public-only host? It is restricted when ANY of the names
 *  it carries matches: Host, every x-forwarded-host entry, and the URL's own host. That is
 *  the fail-closed direction — a header a client controls can only ADD the restriction,
 *  never lift it (a tunnel visitor cannot change the Host Cloudflare routed on). */
export function onPublicHost(hosts: readonly string[], i: Omit<PublicHostInput, "pathname">): boolean {
  if (hosts.length === 0) return false;
  const seen = [i.host, ...String(i.forwardedHost ?? "").split(","), i.urlHost].map(normalizeHost);
  return seen.some((h) => h !== null && hosts.includes(h));
}

function decodedPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname; // a malformed escape routes nowhere; judge it as written
  }
}

function allowsOne(p: string): boolean {
  if (p.startsWith("/_next/")) return true;
  if (p === "/") return false;
  if (STUDIO_DOORS.some((d) => underPath(p, d))) return false;
  return isPublicPath(p);
}

/** May `pathname` be served on a public-only host? Judged on the path as written AND as
 *  the router decodes it, and both must pass — an escape can only narrow what is served. */
export function publicHostAllows(pathname: string): boolean {
  return allowsOne(pathname) && allowsOne(decodedPath(pathname));
}

/** True when the request is on a public-only host and its path is not candidate surface:
 *  the proxy answers it as an unknown route. False whenever KP_PUBLIC_HOST is unset. */
export function publicHostRefuses(i: PublicHostInput, env: Env = process.env): boolean {
  const hosts = publicHostsFromEnv(env);
  if (!onPublicHost(hosts, i)) return false;
  return !publicHostAllows(i.pathname);
}
