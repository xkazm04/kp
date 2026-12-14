import path from "node:path";
import { randomInt } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import Database from "better-sqlite3";
import type { ApprovalKind } from "../approval-kinds";
import { DB_PATH, openStore } from "../db-path";
import type { GithubEvidenceSummary } from "../github-summary";
import { jdJobId } from "../jd-limits";
import type { PipelineStage } from "../pipeline-stages";
import { assertTenancyReady } from "../tenancy";
import { multiWorkspaceEnabled } from "../workspace-lock";
import { seedBenchmarkTeam } from "./seed-benchmark-team";
import { seedInterviewScorecards } from "./seed-interview-scorecards";
import { adoptedExistingSeed, markSeedRan, seedAlreadyRan } from "./seed-marks";
import { addColumns, parseAddColumn } from "./add-columns";
import { fixtureSeedEnabled } from "./seed-gate";
import { notAgentSql, type SlatePopulation } from "../slate-population";

/** The kinds jobseeker_ui_state accepts - its CHECK, written once for the table's DDL and
 *  for the one-time widening in the migrations (db/jobseeker-ui-state.ts UI_STATE_KINDS is
 *  the TS face, pinned equal by jobseeker-ui-state.test.ts). */
export const JOBSEEKER_UI_STATE_KINDS_SQL = "'cv_design','cover_note','role_research','github'";

// Memoized on globalThis (not just module scope): Next dev HMR re-evaluates this
// module with a fresh module-local binding, which would re-run the ENTIRE
// CREATE/ALTER/seed/backfill initializer below against a kp.sqlite file the
// surviving connections are mid-writing (duplicate seeding + migration races, with
// the ALTER loop's bare catch{} swallowing real failures). Caching the connection
// on globalThis makes ensureDb() initialize exactly once per process across reloads.
const _dbHolder = globalThis as typeof globalThis & { __kpDb?: Database.Database };

// ---- Seed health (boot diagnostics) ---------------------------------------
// A corrupt or absent seed file used to leave a table silently empty while
// ensureDb() still completed and cached _db, so Jobs/Match/recruiter views all
// rendered empty with no error, log, or signal — a one-character JSON typo
// became an hours-long "why is everything empty" hunt. We now record every
// seed read/parse failure with its path + reason so an empty catalog is
// diagnosable. Consumers can read getSeedHealth() or surface it on first request.

export type SeedIssue = {
  seed: "jobs" | "candidates" | "analyses" | "pipeline";
  path: string;
  reason: string;
  severity: "missing" | "error";
};

const seedIssues: SeedIssue[] = [];

function recordSeedIssue(issue: SeedIssue): void {
  seedIssues.push(issue);
  const what = issue.severity === "missing" ? "seed file not found" : "failed to read/parse seed";
  const line = `[seed:${issue.seed}] ${what} at ${issue.path} — ${issue.reason}`;
  if (issue.severity === "error") {
    console.error(line);
  } else {
    console.warn(line);
  }
}

export type SeedHealth = { ok: boolean; issues: SeedIssue[] };

/** Boot health flag: ok=false when any seed hit a hard read/parse error. */
export function getSeedHealth(): SeedHealth {
  ensureDb(); // make sure seeding has run before reporting
  return { ok: seedIssues.every((i) => i.severity !== "error"), issues: [...seedIssues] };
}

/**
 * Load a seed file as a JSON array, recording the one issue kind that applies
 * and returning null so the caller bails before its insert transaction. This is
 * the single place the three seed-load failure modes are handled — missing file
 * (warn), unreadable/invalid JSON (error), and a top-level value that isn't an
 * array (error) — so every seeder degrades identically and adding a new seed is
 * just a load call plus its insert. The empty-table guard stays per-seeder
 * (only some seeders re-seed on every boot), and `T` is asserted, not validated:
 * callers already skip malformed rows during insert.
 */
function loadSeedArray<T>(seed: SeedIssue["seed"], filePath: string): T[] | null {
  if (!existsSync(filePath)) {
    recordSeedIssue({ seed, path: filePath, reason: "file does not exist", severity: "missing" });
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (error) {
    recordSeedIssue({
      seed,
      path: filePath,
      reason: error instanceof Error ? error.message : String(error),
      severity: "error",
    });
    return null;
  }
  if (!Array.isArray(data)) {
    recordSeedIssue({ seed, path: filePath, reason: "seed JSON is not an array", severity: "error" });
    return null;
  }
  return data as T[];
}

/** A zod-shaped validator, structurally typed so this module never imports zod (or
 *  the generated schemas, which would invert the dependency direction the data layer
 *  is supposed to hold). Any `z.ZodType` satisfies it. */
export type RowValidator<T> = {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown };
};

/** What a JSON column actually was. `absent` (NULL/missing) and `unreadable` are
 *  DIFFERENT FACTS and deliberately do not share an answer: a by-identity read that
 *  reports a corrupt row as "not found" invites its caller to recreate the record,
 *  and then the identity exists twice and the corruption has bred. */
export type RowColumn<T> =
  | { state: "absent" }
  | { state: "ok"; value: T }
  | { state: "unreadable"; reason: "corrupt" | "invalid"; detail: string };

export type RowIssue = { ctx: string; id: string; reason: "corrupt" | "invalid"; detail: string; at: string };

/** `enforce` — a shape mismatch makes the column unreadable (the end state).
 *  `observe` — the mismatch is recorded and the value is still returned, for adopting
 *  validation over a table that already holds nonconforming rows. */
export type ValidationMode = "enforce" | "observe";

const ROW_ISSUE_SAMPLE = 50;
const rowIssues: RowIssue[] = [];
let rowIssueTotal = 0;

/** Read-side accounting for the decode seam. Every row passes here, so this is the
 *  one layer that can answer "how healthy is the stored data" — and it is unobtainable
 *  anywhere else, because no other layer sees every row. Sibling of getSeedHealth().
 *  `total` counts every unreadable column since boot; `issues` retains the most recent
 *  sample so a flood cannot evict the count itself. */
export function getRowHealth(): { ok: boolean; total: number; issues: RowIssue[] } {
  return { ok: rowIssueTotal === 0, total: rowIssueTotal, issues: [...rowIssues] };
}

/** Test seam — resets the ledger between cases. Not for production paths. */
export function __resetRowHealth(): void {
  rowIssues.length = 0;
  rowIssueTotal = 0;
}

function recordRowIssue(ctx: string, id: string, reason: "corrupt" | "invalid", detail: string): void {
  rowIssueTotal += 1;
  rowIssues.push({ ctx, id, reason, detail, at: new Date().toISOString() });
  if (rowIssues.length > ROW_ISSUE_SAMPLE) rowIssues.shift();
  console.error(`[db:${ctx}] ${reason} JSON for row ${id} — ${detail}`);
}

/**
 * The decode seam: an untyped JSON column becomes a typed domain value here or
 * nowhere. Two failure modes, both recorded, neither silent:
 *
 *  - `corrupt`  — the text is not JSON (a crashed write, a hand edit).
 *  - `invalid`  — the text parses but does not match the declared shape. Only
 *                 checked when a validator is passed. This is the drift class
 *                 `schemas:gen` exists to prevent: the Python model renames a field,
 *                 codegen faithfully regenerates the zod schema, `tsc` still passes
 *                 because the DB layer only ever used the TYPE — and the mismatch
 *                 surfaces as `undefined` on a candidate-facing page.
 *
 * The seam takes no side on what a failure MEANS: it reports, records, and returns.
 * The collection site — which knows its consumer — picks fail-whole or degrade-visibly.
 * What no consumer justifies is skipping silently, which turns corruption into data
 * that "never existed"; recording before returning is what makes that unavailable.
 */
export function readRowColumn<T>(
  json: string | null | undefined,
  ctx: string,
  id?: string,
  validator?: RowValidator<T>,
  mode: ValidationMode = "enforce"
): RowColumn<T> {
  if (json == null) return { state: "absent" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    recordRowIssue(ctx, id ?? "?", "corrupt", detail);
    return { state: "unreadable", reason: "corrupt", detail };
  }
  if (!validator) return { state: "ok", value: parsed as T };
  const result = validator.safeParse(parsed);
  if (result.success) return { state: "ok", value: result.data };
  const detail = summarizeValidationError(result.error);
  recordRowIssue(ctx, id ?? "?", "invalid", detail);
  // OBSERVE: the shape is wrong and now counted, but the value is still handed on.
  // The posture for switching validation on over a table that already holds
  // nonconforming rows — enforcing immediately would turn a pre-existing data defect
  // into a 41%-of-the-list outage, which is the failure the degrade-visibly policy
  // exists to avoid. It is NOT the banned silent skip: the issue is recorded before
  // it returns, so the drift is visible in getRowHealth() from the first read.
  // Graduate a column to "enforce" once its ledger is clean.
  if (mode === "observe") return { state: "ok", value: parsed as T };
  return { state: "unreadable", reason: "invalid", detail };
}

/** Zod's error shape without importing zod: `issues[]` with `path` + `message`. */
function summarizeValidationError(error: unknown): string {
  const issues = (error as { issues?: { path?: unknown[]; message?: string }[] } | null)?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return "shape mismatch";
  return issues
    .slice(0, 3)
    .map((i) => `${Array.isArray(i.path) && i.path.length ? i.path.join(".") : "(root)"}: ${i.message ?? "invalid"}`)
    .join("; ");
}

/**
 * Back-compat wrapper over readRowColumn: collapses `absent` and `unreadable` to null
 * for the ~76 call sites that only need "a value or nothing". Unchanged in behaviour —
 * a corrupt row still logs and still degrades the caller to N-1 — but it now also
 * records to the row-health ledger, so the skip is countable rather than only visible
 * to whoever is reading stderr.
 *
 * Prefer readRowColumn directly when the caller is a BY-IDENTITY read: there, "absent"
 * and "unreadable" are different answers and collapsing them is the bug this seam was
 * split to expose.
 */
export function safeRowParse<T>(
  json: string | null | undefined,
  ctx: string,
  id?: string,
  validator?: RowValidator<T>,
  mode: ValidationMode = "enforce"
): T | null {
  const column = readRowColumn<T>(json, ctx, id, validator, mode);
  return column.state === "ok" ? column.value : null;
}

// Stated once so the boot DDL and the pre-P1 rebuild (below) cannot drift.
const JOB_INGESTS_DDL = `CREATE TABLE IF NOT EXISTS job_ingests (
      content_hash TEXT NOT NULL,
      job_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      PRIMARY KEY (content_hash, workspace_id)
    );`;

/** Code a boot integrity failure is reported under. Log/throw vocabulary ONLY — it
 *  never reaches the wire as an API `error` code (no route can serve a request at
 *  all once this fires), so it is deliberately NOT in STORE_ERRORS. */
export const DB_INTEGRITY_FAILED = "DB_INTEGRITY_FAILED";

/**
 * Ask SQLite whether the file is structurally sound, ONCE, at boot — and refuse to
 * serve if it is not.
 *
 * Boot pinned WAL, synchronous and busy_timeout but never asked the one question that
 * distinguishes "a database" from "a file that used to be one": a corrupt page, a
 * truncated copy, a half-restored backup or a `.sqlite` that is not a database at all
 * opened cleanly here and served requests until some unrelated query tripped over it —
 * surfacing as a random 500 in whatever feature happened to read the damaged page
 * first, hours after the damage. Worse, the boot DDL/migrations below would WRITE to
 * that file, compounding the damage before anyone noticed.
 *
 * `quick_check(1)` is the cheap form: it skips the (expensive) index-vs-table content
 * cross-check that `integrity_check` does, stops at the FIRST problem, and answers the
 * single row `ok` on a healthy file. It runs on the memoized boot connection only —
 * never on the per-request path, and not in openStore(), which ~18 stores call.
 *
 * A non-`ok` answer (or a pragma that throws, which is how SQLITE_NOTADB / SQLITE_CORRUPT
 * arrive) is fatal by design: an operator restoring a backup is a far better outcome
 * than a studio that half-works over a broken file.
 */
function integrityFailure(detail: string, reason: string): Error {
  console.error(`[db] ${DB_INTEGRITY_FAILED}: ${detail} — ${DB_PATH}: ${reason}`);
  return new Error(`${DB_INTEGRITY_FAILED}: ${DB_PATH} ${detail} (${reason}) — restore a backup before starting`);
}

/** better-sqlite3 tags SQLite's own failures with a SQLITE_* code; anything else out of
 *  openStore() (the test-isolation guard, an unknown KP_DB_BACKEND) is a configuration
 *  error and must keep its own message rather than be relabelled as file damage. */
function sqliteErrorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_") ? code : null;
}

/** Open the memoized boot connection, refusing to serve a file that is not an intact
 *  database. Two damage shapes, one code: a file that is not a database at all (or is
 *  unreadable) makes the very first pragma in openStore() THROW SQLITE_NOTADB, while a
 *  corrupt page opens cleanly and is only found by quick_check. */
function openCheckedBootConnection(): Database.Database {
  let db: Database.Database;
  try {
    db = openStore();
  } catch (error) {
    const code = sqliteErrorCode(error);
    if (!code) throw error; // configuration failure, not a damaged file
    throw integrityFailure("could not be opened as a SQLite database", `${code}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let answer: string;
  try {
    const rows = db.pragma("quick_check(1)") as { quick_check?: string }[] | string[];
    const first = rows[0];
    answer = typeof first === "string" ? first : String(first?.quick_check ?? "");
  } catch (error) {
    db.close();
    throw integrityFailure("failed PRAGMA quick_check", error instanceof Error ? error.message : String(error));
  }
  if (answer !== "ok") {
    db.close();
    throw integrityFailure("failed PRAGMA quick_check", answer);
  }
  return db;
}

export function ensureDb(): Database.Database {
  if (_dbHolder.__kpDb) return _dbHolder.__kpDb;
  // Canonical isolated-store open (WAL + busy_timeout=5000): the scheduler writes
  // scheduler/scheduler_runs on its own connection to the same kp.sqlite file
  // while the policy pass writes pipeline_entries/events here — the busy_timeout
  // makes a concurrent writer wait briefly rather than instantly throwing
  // SQLITE_BUSY.
  // Before the DDL below writes a single byte: is this actually an intact database?
  const db = openCheckedBootConnection();
  db.exec(`
    -- Tenant root (P2): one row per workspace. A single default workspace today
    -- (id 'workspace', matching billing's id) — the seam multi-tenancy fills.
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT,
      created_at TEXT NOT NULL
    );

    -- ── Identity foundation (P0 — Organization / Teams / Users) ──────────────
    -- The ORGANIZATION is the top tenant boundary (the customer company). It owns
    -- the subscription + the cross-team reference pool; every workspace (a TEAM)
    -- belongs to one org via workspaces.org_id (added by migration below). These
    -- identity tables are scoped by org_id, NOT by the per-team workspace_id the
    -- tenancy manifest governs — so they carry no workspace_id and are listed
    -- EXEMPT there (their cross-org isolation is enforced in their own stores).
    CREATE TABLE IF NOT EXISTS organizations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domain TEXT,
      default_locale TEXT NOT NULL DEFAULT 'cs',
      created_at TEXT NOT NULL
    );

    -- A person in an org. Identity ONLY — the secret lives in user_credentials so
    -- the model stays auth-mechanism-agnostic (a future SSO/OIDC seam adds its own
    -- credential table without touching this one). email is globally unique so
    -- login resolves email → user → org. status ∈ active | invited | disabled.
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_users_org ON users (org_id);

    -- Local password credential (scrypt), one row per user, kept OUT of the users
    -- table. Stored value is saltB64url:hashB64url (see app/_lib/auth/password.ts).
    CREATE TABLE IF NOT EXISTS user_credentials (
      user_id TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- A user's membership of ONE team (workspace) + their role there. Many-to-many
    -- (a recruiter can span several teams of the same org); UNIQUE(user_id,
    -- workspace_id) = one role per user per team. role ∈ owner | admin | recruiter
    -- | hiring_manager | viewer.
    CREATE TABLE IF NOT EXISTS memberships (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      role TEXT NOT NULL,
      -- Per-user permission overrides layered on the role defaults (P0): JSON
      -- { grant: Capability[], revoke: Capability[] }. NULL = pure role defaults.
      -- org:manage is never grantable via an override (owner-role only) so an
      -- admin can't escalate anyone to owner-level control.
      capability_overrides TEXT,
      created_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_memberships_user_ws ON memberships (user_id, workspace_id);
    CREATE INDEX IF NOT EXISTS idx_memberships_ws ON memberships (workspace_id);
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships (user_id);

    -- Pending invitation to join an org (and optionally a specific team). The
    -- token is the unguessable accept link (randomToken). status ∈ pending |
    -- accepted | revoked. Replaces the mocked InviteEditor.
    CREATE TABLE IF NOT EXISTS invites (
      token TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      workspace_id TEXT,
      email TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      -- RETAINED BY DESIGN on member removal (cascade posture: detach). The invite
      -- has independent meaning; a dangling user id here reads as "a removed user",
      -- and no reader dereferences it. See docs/specs/2026-08-30-member-removal-
      -- blast-radius.md — absence of a cleanup is a decision, not an omission.
      invited_by TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      accepted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_invites_org ON invites (org_id);
    CREATE INDEX IF NOT EXISTS idx_invites_email ON invites (email);

    CREATE TABLE IF NOT EXISTS analyses (
      slug TEXT PRIMARY KEY,
      candidate_label TEXT NOT NULL,
      jd_slug TEXT,
      score INTEGER,
      role_family TEXT,
      seniority TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      -- Human-in-the-loop record on a saved analysis (RES5): the recruiter's
      -- disposition (advance | hold | pass) + a free-text reason. The report was
      -- read-only — AiDisclosure promises "a human makes every decision" but it was
      -- never captured against the analysis. NULL = not yet dispositioned.
      disposition TEXT,
      decision_note TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_analyses_created_at
      ON analyses (created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_analyses_jd_slug
      ON analyses (jd_slug);

    CREATE TABLE IF NOT EXISTS jds (
      slug TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jds_created_at
      ON jds (created_at DESC);

    -- JD edit history (idea-6a18e0fc): a snapshot of the PRE-edit (title, body)
    -- written on each updateJd, so an edit is diff-able and revertable. The
    -- destructive in-place PATCH used to make a typo unrecoverable.
    CREATE TABLE IF NOT EXISTS jd_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jd_revisions_slug
      ON jd_revisions (slug, id DESC);

    -- Generic prompt cache (see lookup/store/prunePromptCache). Name is legacy:
    -- the real provider is ClaudeCliProvider, kept to preserve existing rows.
    CREATE TABLE IF NOT EXISTS gemini_cache (
      hash TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gemini_cache_expires
      ON gemini_cache (expires_at);

    -- E3 (Erika gap) — inbound channel webhooks: one unguessable public token
    -- per (channel, job) binding. The receiver at /api/channels/inbound/[token]
    -- maps external lead payloads (ad forms, board integrations) into the same
    -- lead intake as the quick-apply form. A revoked row keeps its history but
    -- stops receiving (the receiver checks revoked_at).
    CREATE TABLE IF NOT EXISTS channel_webhooks (
      token TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      job_id TEXT NOT NULL,
      lang TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      received_count INTEGER NOT NULL DEFAULT 0,
      last_received_at TEXT,
      first_received_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_channel_webhooks_channel ON channel_webhooks (channel);

    -- E5 (Erika gap) — recruiter-entered spend per inbound source channel (CZK),
    -- the denominator for cost-per-applicant / cost-per-hire in analytics. One
    -- row per channel id; deleting the row clears the figure.
    CREATE TABLE IF NOT EXISTS channel_spend (
      channel TEXT PRIMARY KEY,
      amount_czk REAL NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 82c2b8e8 — recruiter-set analytics goals: one row per metric. The metric
    -- key is a funnel stage name (conversion %% target for that stage) or the
    -- reserved 'time_to_hire' (target in days). Goal lines on the funnel + the
    -- goal-aware miss flagging read from here; deleting the row clears the goal.
    CREATE TABLE IF NOT EXISTS analytics_targets (
      metric TEXT PRIMARY KEY,
      target_value REAL NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- E1 (Erika gap) — sourcing campaign packs, one per (job, language).
    -- Durable recruiter artifacts, deliberately NOT the prompt cache: a pack
    -- must survive restarts and TTLs, and "Regenerate" must produce a fresh
    -- pack rather than replay a cached one. POST /api/jobs/[id]/campaign upserts.
    -- Keyed per team; an older DB's (job_id, lang) is widened by widenCampaignPacksKey.
    CREATE TABLE IF NOT EXISTS campaign_packs (
      job_id TEXT NOT NULL,
      lang TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      PRIMARY KEY (job_id, lang, workspace_id)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      company TEXT,
      location TEXT,
      work_mode TEXT,
      seniority TEXT,
      role_family TEXT,
      employment_type TEXT,
      min_years REAL,
      min_education TEXT,
      languages TEXT,
      is_entry_eligible INTEGER DEFAULT 0,
      graduate_friendliness REAL DEFAULT 0,
      salary_min INTEGER,
      salary_max INTEGER,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_role_family ON jobs (role_family);
    CREATE INDEX IF NOT EXISTS idx_jobs_seniority ON jobs (seniority);
    CREATE INDEX IF NOT EXISTS idx_jobs_work_mode ON jobs (work_mode);
    CREATE INDEX IF NOT EXISTS idx_jobs_entry ON jobs (is_entry_eligible);

    -- job_ingests: content-hash dedup of ingested ad text, scoped PER WORKSPACE
    -- (composite PK) so a team never reuses another team's job for identical ad
    -- text. Owned HERE, eagerly, because job-ingest.ts (its only writer) writes
    -- the jobs corpus through this connection — it used to open its own, which
    -- put setJobStatus outside every transaction a route opened on this handle
    -- (publish's gate → flip → debit hit SQLITE_BUSY_SNAPSHOT on the debit).
    -- A pre-P1 table (single content_hash PK) is rebuilt in the migrations below.
    ${JOB_INGESTS_DDL}

    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      archetype TEXT,
      role_family TEXT,
      completeness REAL DEFAULT 0,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      -- Source lineage (profile ↔ CV): when a profile was built FROM a saved CV
      -- analysis, these back-reference it so "a newer analysis of the same CV
      -- exists since this profile was built" (staleness) is detectable. All NULL
      -- on a hand-built profile (never fabricated) ⇒ no staleness, no badge.
      source_analysis_slug TEXT,
      source_cv_hash TEXT,
      source_analyzed_at TEXT,
      -- Divergence tracking (profile "rebuild that respects hand edits"): updated_at
      -- is stamped on every CONTENT write (create/edit); lineage_stamped_at on every
      -- time source lineage is (re)stamped (build-from-analysis / rebuild). A profile
      -- has DIVERGED from its analysis when updated_at > lineage_stamped_at — it was
      -- hand-edited after it was built — so a rebuild can warn before clobbering the
      -- recruiter's edits. NULL on legacy rows ⇒ divergence unprovable ⇒ no warning.
      updated_at TEXT,
      lineage_stamped_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_profiles_created_at ON profiles (created_at DESC);

    CREATE TABLE IF NOT EXISTS pipeline_entries (
      id TEXT PRIMARY KEY,
      candidate_id TEXT,
      candidate_label TEXT NOT NULL,
      archetype TEXT,
      role_family TEXT,
      job_id TEXT,
      job_title TEXT,
      stage TEXT NOT NULL,
      match_score INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      approval_kind TEXT,
      approval_detail TEXT,
      created_at TEXT,
      stage_changed_at TEXT,
      updated_at TEXT,
      -- Intake degradation flag: set when an inbound application could not be
      -- normalized into a matchable profile and was demoted to a label-only stub.
      -- Turns a silent, server-log-only demotion into a visible recruiter signal
      -- (the entry needs manual profile capture). The reason carries the bounded
      -- failure detail so the recruiter knows what to recover.
      intake_degraded INTEGER NOT NULL DEFAULT 0,
      intake_degraded_reason TEXT,
      -- Candidate contact (email/phone) captured at inbound apply. The data model
      -- otherwise stores no address, so every downstream comm dead-lettered to the
      -- literal "candidate"; when present this is the deliverable recipient
      -- (candidateRecipient prefers it). Optional — recruiter/Match adds omit it.
      contact TEXT,
      -- ADR-0012 (need → role → slate): WHICH POPULATION this slate member is,
      -- 'human' or 'agent'. A hired AI agent is a candidate for the role on the
      -- SAME board, not a second funnel. NOT NULL DEFAULT 'human' because every
      -- row that predates the column IS a person: the historical truth.
      population TEXT NOT NULL DEFAULT 'human',
      -- The frozen role_rubrics.version this entry's evaluation was produced
      -- against. NULL = unknown standard, never "the current one".
      rubric_version INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_pipeline_job ON pipeline_entries (job_id);
    CREATE INDEX IF NOT EXISTS idx_pipeline_stage ON pipeline_entries (stage);

    CREATE TABLE IF NOT EXISTS pipeline_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT,
      candidate_label TEXT,
      job_title TEXT,
      archetype TEXT,
      kind TEXT NOT NULL,
      from_stage TEXT,
      to_stage TEXT,
      detail TEXT,
      created_at TEXT NOT NULL,
      -- UAT LUC-ANA-4 — WHO did this. The log's "Who" column could only ever render a
      -- CLASS (AUTO / HUMAN / UNKNOWN) derived from the event kind, because the row had no
      -- actor at all: five identified users sat in this same DB and not one decision
      -- named a person. Carries the decision-chain actor vocabulary ("auto:*" /
      -- "human:*"), with the natural person substituted for the role when the session
      -- carries identity ("human:Petra Nováková"). NULLABLE on purpose (guardrail G3):
      -- legacy rows, and any writer that genuinely cannot name an actor, read as "not
      -- identified" — never as a default person.
      actor TEXT,
      -- JSON: what an automated decision compared (screeningConfidence + bar). NULL = not recorded.
      inputs_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_pipeline_events_created ON pipeline_events (created_at DESC);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      dedupe_key TEXT,
      label TEXT,
      status TEXT NOT NULL,
      params_json TEXT,
      result_json TEXT,
      error TEXT,
      progress_done INTEGER DEFAULT 0,
      progress_total INTEGER DEFAULT 0,
      progress_msg TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tasks_dedupe ON tasks (dedupe_key, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks (created_at DESC);

    -- Scheduler LIVENESS heartbeat (bug-ui-scan-2026-07-09 #1). One row, keyed by
    -- a fixed id ('clock'), holding the last time the self-rescheduling automation
    -- tick in instrumentation-node.ts fired. The ops/health surface reads it (an
    -- O(1) primary-key lookup) and judges its age via scheduler-health.schedulerLiveness,
    -- so a wedged clock reports UNHEALTHY instead of a green "Healthy" dot. Distinct
    -- from scheduler_runs (per-JOB run log): this proves the CLOCK itself is alive.
    CREATE TABLE IF NOT EXISTS scheduler_heartbeat (
      id TEXT PRIMARY KEY,
      last_tick_at TEXT NOT NULL
    );

    -- One row per one-shot fixture seeder that has run against THIS database.
    -- Deployment-global bookkeeping, the scheduler_heartbeat of seeding: it holds no
    -- tenant data, one row per seeder per install. Exists because a row COUNT cannot
    -- answer the question the seeders are actually asking. "Is the table empty" conflates
    -- "never seeded" with "seeded, and the operator has since emptied it" — so a
    -- self-hosted recruiter who archived every job got the whole ČS demo corpus injected
    -- back on the next boot, silently and on a timer. seedExampleJd already avoided this
    -- by checking for its own slug, but per-seeder identity checks only move the problem:
    -- delete the seeded rows and it still reads as "never seeded". Whether a seeder ran is
    -- a fact about the DATABASE, so record it as one.
    CREATE TABLE IF NOT EXISTS seed_marks (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dev_cases (
      id TEXT PRIMARY KEY,
      title TEXT,
      role_title TEXT,
      seniority TEXT,
      need_json TEXT,
      analysis_json TEXT,
      role_json TEXT,
      case_json TEXT,
      status TEXT NOT NULL DEFAULT 'approved',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_dev_cases_created ON dev_cases (created_at DESC);

    CREATE TABLE IF NOT EXISTS dev_postings (
      id TEXT PRIMARY KEY,
      case_id TEXT,
      channel TEXT NOT NULL,
      token TEXT,
      role_title TEXT,
      case_title TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS dev_submissions (
      id TEXT PRIMARY KEY,
      posting_id TEXT,
      candidate_ref TEXT,
      repo_ref TEXT,
      notes TEXT,
      contact TEXT,
      status TEXT NOT NULL DEFAULT 'received',
      eval_json TEXT,
      transfer_score INTEGER,
      received_at TEXT NOT NULL
    );

    -- Live Work Surface (moonshot E): an in-product dev-case work session and its
    -- append-only observed process-event log. files_json holds the candidate's
    -- (editable) seed tree; submission_id links to the dev_submissions row created
    -- on submit (repo_ref = "session:<id>") so the eval can load the observed events.
    CREATE TABLE IF NOT EXISTS dev_sessions (
      id TEXT PRIMARY KEY,
      token TEXT,
      candidate_ref TEXT,
      files_json TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      submission_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      submitted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS dev_session_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      t INTEGER,
      kind TEXT NOT NULL,
      path TEXT,
      -- Bug-ui-scan 2026-07-09 #1: paste MAGNITUDE (char count) for a "paste" event —
      -- the in-product bulk-paste authenticity signal (devcase-authenticity
      -- PASTE_BULK_CHARS). NULL for non-paste kinds. Legacy DBs get it via the ALTER
      -- migration below (a DB created before this column existed).
      size INTEGER,
      created_at TEXT NOT NULL,
      -- Tamper-evidence (LLM-era controls #1): server-computed SHA-256 chain link —
      -- hash(prev_hash | session | seq | event fields | server receive time). Computed
      -- at INSERT inside appendDevSessionEvents (never client-supplied), so any later
      -- edit/delete/reorder of the log breaks every downstream link and
      -- verifyDevSessionChain reports the first broken seq. NULL only on legacy rows
      -- that predate the column (verify treats a NULL-hash prefix as unverifiable).
      hash TEXT,
      PRIMARY KEY (session_id, seq)
    );

    -- LLM-era controls #2: the captured prompt channel. Every assistant / stakeholder
    -- exchange in the Live Work Surface flows through the platform and lands here —
    -- the human<->LLM dialogue is first-class evidence (prompt quality, clarifying
    -- questions) evaluated beside the artifact. role: 'user' | 'model'.
    CREATE TABLE IF NOT EXISTS dev_session_chat (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      channel TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      PRIMARY KEY (session_id, seq)
    );

    -- Durable Skill Profile (moonshot A): a signed, candidate-owned credential
    -- minted from an evaluated dev-case submission. profile_json is the exact
    -- signed artifact; signature is HMAC(KP_SECRET) over its canonical form.
    CREATE TABLE IF NOT EXISTS skill_profiles (
      token TEXT PRIMARY KEY,
      submission_id TEXT,
      candidate_ref TEXT,
      case_id TEXT,
      profile_json TEXT NOT NULL,
      signature TEXT NOT NULL,
      version TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS dev_outbox (
      id TEXT PRIMARY KEY,
      recipient TEXT,
      subject TEXT,
      body TEXT,
      kind TEXT,
      channel TEXT,
      status TEXT NOT NULL,
      ref TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_dev_outbox_created ON dev_outbox (created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_dev_postings_created ON dev_postings (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_dev_submissions_posting ON dev_submissions (posting_id);
    CREATE INDEX IF NOT EXISTS idx_skill_profiles_submission ON skill_profiles (submission_id);

    CREATE TABLE IF NOT EXISTS dev_lifecycle (
      id TEXT PRIMARY KEY,
      title TEXT,
      stage TEXT NOT NULL,
      auto INTEGER DEFAULT 1,
      need_json TEXT,
      analysis_json TEXT,
      role_json TEXT,
      case_json TEXT,
      case_id TEXT,
      posting_id TEXT,
      detail TEXT,
      lang TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_dev_lifecycle_created ON dev_lifecycle (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_dev_lifecycle_posting ON dev_lifecycle (posting_id);

    -- Voice 1st-round interview sessions (MVP). One row per call; token-gated
    -- candidate link, transcript-only by default (no audio retained), optional
    -- link to a pipeline entry so the scorecard feeds the Interview->Offer gate.
    CREATE TABLE IF NOT EXISTS interview_sessions (
      id TEXT PRIMARY KEY,
      token TEXT UNIQUE,
      entry_id TEXT,
      candidate_label TEXT,
      job_id TEXT,
      job_title TEXT,
      provider TEXT NOT NULL,
      language TEXT,
      mode TEXT NOT NULL DEFAULT 'test',
      status TEXT NOT NULL DEFAULT 'created',
      instructions TEXT,
      run_of_show_json TEXT,
      duration_min INTEGER,
      consent_at TEXT,
      started_at TEXT,
      ended_at TEXT,
      transcript_json TEXT,
      scorecard_json TEXT,
      -- The provider a failed-over call was originally asked to use (see the ALTER
      -- below for why it is a column and not a log line). NULL = nothing fell back.
      failover_from TEXT,
      -- How many times this link was CONNECTED. 1 = the ordinary single-attempt call.
      attempts INTEGER NOT NULL DEFAULT 1,
      -- The director's agenda for this call (voice/director-types.ts InterviewAgenda),
      -- built at connect time for BOTH providers. NULL until a call connects.
      agenda_json TEXT,
      -- When the candidate ALSO agreed to an audio recording (separate from consent_at,
      -- which covers the transcribed conversation). NULL = not recorded.
      recording_consent_at TEXT,
      -- RecordingMeta[] — one entry per recorded attempt, with its deletion record.
      recordings_json TEXT,
      -- The last director exchange of a live call. Liveness reads it beside updated_at
      -- (which stays the CONNECT time: billing and the director's clock use it as the
      -- current attempt's start, so it must not be refreshed mid-call).
      last_activity_at TEXT,
      -- The interview_kits version this link was minted from; NULL when the job has none.
      kit_id TEXT,
      human_requested_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_interview_token ON interview_sessions (token);
    CREATE INDEX IF NOT EXISTS idx_interview_entry ON interview_sessions (entry_id);

    -- The interview DIRECTOR's append-only record (db/interview-events.ts; ADR 0010):
    -- every finalized turn, every tool call the interviewer model made (topic begun /
    -- covered / rejected, guardrail, forwarded question, end request), every stage
    -- direction the director injected, and the browser-only observations (focus,
    -- answer timing — never scored). One row per event, never UPDATEd; the only
    -- other write is the erasure DELETE (db/pipeline.ts scrubEntryLinkedPii).
    -- seq numbers turns per attempt so a retried POST is idempotent (the partial
    -- unique index below); at = when it happened, created_at = when the server
    -- recorded it (the one clock the director does its arithmetic on).
    CREATE TABLE IF NOT EXISTS interview_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      seq INTEGER,
      kind TEXT NOT NULL,
      block_id TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_interview_events_turn ON interview_events (session_id, attempt, seq) WHERE kind = 'turn';
    CREATE INDEX IF NOT EXISTS idx_interview_events_session_at ON interview_events (session_id, at);

    -- Multi-provider LLM layer (docs/architecture/llm-provider-layer.md). llm_config pins
    -- provider+model per use case (explicit rows only — absence means the
    -- built-in default, i.e. Claude CLI locally); provider_keys holds
    -- UI-entered keys encrypted with KP_SECRET (env keys keep working without
    -- a row).
    CREATE TABLE IF NOT EXISTS llm_config (
      use_case TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT,
      params_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS provider_keys (
      provider TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'byom',
      key_ciphertext TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, scope)
    );

    -- LLM metering ledger (T0.1): one row per metered LLM envelope, the durable
    -- spend/usage record the pricing meters and the Models usage panel read.
    -- Restored after the 2026-06-14 refactor deleted it as an unwired stub; it is
    -- now WIRED — Python's monitor.emit_result writes a sidecar NDJSON line per
    -- call and spawnPython ingests it here (see db/llm.ts ingestLlmUsageLog).
    -- model is nullable (the Claude CLI default reports no pinned model);
    -- source is 'llm' for real provider calls (incl. the voice-interview rows
    -- the interview complete route inserts directly with a per-minute cost
    -- estimate) or 'deterministic' when a Python CLI's template fallback served
    -- instead (monitor.emit_deterministic — zero tokens/cost).
    CREATE TABLE IF NOT EXISTS llm_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      use_case TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_tokens INTEGER,
      cost_usd REAL,
      source TEXT NOT NULL,
      -- 'ok' (a meterable attempt — a real completion, or a template serve at a
      -- truthful zero) or 'failed' (the call raised; tokens unknown because the
      -- provider reported none). Every money-shaped aggregate filters on 'ok', so a
      -- failed attempt is countable in the panel and billable in nothing. Added by
      -- the ALTER loop below for existing DBs — see the note there.
      outcome TEXT NOT NULL DEFAULT 'ok',
      -- WHY this row is not a plain successful serve: a closed-vocabulary code from
      -- monitor.FAILURE_REASONS / automation.DEGRADATION_REASONS / the availability
      -- gate. Never a provider message. NULL = nothing to explain.
      reason TEXT,
      request_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_llm_usage_ts ON llm_usage (ts);
    CREATE INDEX IF NOT EXISTS idx_llm_usage_use_case ON llm_usage (use_case, provider);

    -- Payment gate (docs/features/billing/README.md). Single-workspace model mirrors the rest
    -- of the app: billing_state is a one-row subscription snapshot synced from
    -- provider webhooks (never trusted from the client); billing_events is the
    -- webhook idempotency gate + audit; billing_credits is the prepaid ledger
    -- (minute packs — provider_ref dedupes a redelivered order); billing_usage
    -- holds per-month meter counters the entitlement checks read.
    -- Org-scoped since org-plan Phase 3 (data layer): billing is per-ORG — one
    -- subscription/ledger per customer company, SHARED across its teams (the
    -- tenancy manifest's billing doctrine). org_id keys every table; the legacy
    -- single row (id 'workspace') is backfilled to 'org-default' by the
    -- migrations below, so a single-org deployment reads byte-identically.
    CREATE TABLE IF NOT EXISTS billing_state (
      id TEXT PRIMARY KEY DEFAULT 'workspace',
      org_id TEXT NOT NULL DEFAULT 'org-default',
      plan TEXT NOT NULL DEFAULT 'free',
      status TEXT NOT NULL DEFAULT 'none',
      provider TEXT,
      provider_customer_id TEXT,
      provider_subscription_id TEXT,
      current_period_start TEXT,
      current_period_end TEXT,
      updated_at TEXT NOT NULL
    );

    -- org_id here is ATTRIBUTION only — the PK stays the provider's globally
    -- unique event id, so the idempotency gate is provider-global by design.
    CREATE TABLE IF NOT EXISTS billing_events (
      id TEXT PRIMARY KEY,
      org_id TEXT,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      received_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS billing_credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT NOT NULL DEFAULT 'org-default',
      meter TEXT NOT NULL,
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      provider_ref TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS billing_usage (
      org_id TEXT NOT NULL DEFAULT 'org-default',
      meter TEXT NOT NULL,
      period TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (org_id, meter, period)
    );

    -- Durable "needs attention" signal for money events that can't auto-resolve
    -- (e.g. a PAID subscription for an unmapped product → the subscriber is never
    -- entitled). A queryable row so an admin surface / health check can list
    -- paid-but-dark customers instead of relying on someone watching the logs.
    CREATE TABLE IF NOT EXISTS billing_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT NOT NULL DEFAULT 'org-default',
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      provider_ref TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_billing_credits_meter ON billing_credits (org_id, meter);
    CREATE INDEX IF NOT EXISTS idx_billing_alerts_open ON billing_alerts (resolved_at);

    -- Agent-candidate bridge (db/agents.ts): hire an AI agent for a job via the
    -- external Personas app. agent_fit_specs holds the durable job→AgentFitSpec
    -- transform artifact (append-only; latest-per-job read — the campaign_packs
    -- durable-artifact pattern, but versioned rather than upserted so an operator
    -- edit dispatches from a spec the next transform can't silently clobber).
    CREATE TABLE IF NOT EXISTS agent_fit_specs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      job_id TEXT NOT NULL,
      fit_json TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      budget_json TEXT NOT NULL,
      metrics_json TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_fit_specs_job ON agent_fit_specs (workspace_id, job_id, created_at);

    -- The hired-agent roster: one row per persona request dispatched to Personas.
    -- report_token is the CSPRNG capability the PUBLIC inbound report route
    -- authenticates by (channel_webhooks doctrine: the token IS the auth, minted
    -- by randomToken, never randomId). persona_id/name arrive later via
    -- lifecycle reports; request_id is Personas' approval id.
    CREATE TABLE IF NOT EXISTS hired_agents (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      job_id TEXT NOT NULL,
      job_title TEXT NOT NULL,
      persona_id TEXT,
      persona_name TEXT,
      request_id TEXT,
      status TEXT NOT NULL DEFAULT 'dispatched',
      spec_json TEXT NOT NULL,
      fit_json TEXT,
      metrics_json TEXT,
      budget_usd REAL,
      report_token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_hired_agents_ws_job ON hired_agents (workspace_id, job_id);

    -- The inbound cost/activity ledger: per-run execution events (exec_id keyed —
    -- the durable idempotency handle), period rollups (UPSERT by
    -- (hired_agent_id, period), the incrementBillingUsage pattern) and lifecycle
    -- events. connector_uses_json: [{connector, calls}].
    CREATE TABLE IF NOT EXISTS agent_activity (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      hired_agent_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      ts TEXT NOT NULL,
      exec_id TEXT,
      cost_usd REAL,
      tokens_in INTEGER,
      tokens_out INTEGER,
      status TEXT,
      duration_ms INTEGER,
      connector_uses_json TEXT,
      period TEXT,
      raw_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_agent_activity_agent ON agent_activity (workspace_id, hired_agent_id, ts);
    -- Durable idempotency: an execution report replayed with the same exec_id, or a
    -- rollup re-sent for the same period, can never double-count.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_activity_exec ON agent_activity (hired_agent_id, exec_id) WHERE exec_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_activity_rollup ON agent_activity (hired_agent_id, period) WHERE kind = 'rollup';

    -- Role-intake dialogs (docs/concepts/role-intake-dialog.md, Phase 1): the
    -- captured conversation with a team lead / HR requestor and the evolving
    -- structured RoleBrief it fills. transcript_json is VoiceTurn[] (the shared
    -- cross-plane dialog contract); brief_json is a RoleBrief
    -- (pipeline/jobfit/rolebrief.py, roleBriefSchema on the TS side).
    -- jd_slug/job_id are stamped on promotion so a job can be walked back to
    -- the conversation that defined it. Operator-internal — no public token.
    CREATE TABLE IF NOT EXISTS role_intakes (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      lang TEXT,
      transcript_json TEXT,
      brief_json TEXT,
      shape TEXT,
      jd_slug TEXT,
      job_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_role_intakes_ws ON role_intakes (workspace_id, created_at);

    -- The role-intake conversation's HISTORY (db/intake-events.ts, Journey Analytics).
    -- role_intakes.transcript_json is rewritten WHOLE on every exchange, so the row can
    -- only say when it was last touched; this is the append-only ledger of the rounds
    -- themselves. APPEND-ONLY is structural, not a convention: the store has no UPDATE
    -- statement and its only DELETE is the erasure door (eraseIntakeEvents).
    --
    -- seq is monotonic per intake_id, derived as MAX(seq)+1 inside the INSERT so the
    -- read and the write are one operation under one write lock.
    -- topic_code is NULLABLE on purpose: a round the classifier could not place is a
    -- legitimate row rendered through its KIND (journey/render-keys.ts), and "we could
    -- not tell" must never look like "it was about the salary band".
    -- Two clocks, never collapsed: occurred_at is the turn's own 'at' field, recorded_at
    -- is
    -- when kp wrote the row. A backfilled round is weeks apart; a live one is
    -- milliseconds. actor NULL = kp genuinely does not know who did this.
    CREATE TABLE IF NOT EXISTS intake_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      intake_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      topic_code TEXT,
      facts_json TEXT,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      actor TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_intake_events_intake ON intake_events (intake_id, seq);
    CREATE INDEX IF NOT EXISTS idx_intake_events_ws ON intake_events (workspace_id, occurred_at);

    -- The per-entry note THREAD (db/entry-notes.ts): append-only authored notes beside the
    -- pipeline_entries.notes scratchpad, which it does not replace. author_user_id is the
    -- SESSION's user id, NULL in no-auth mode; the display name is resolved at read time,
    -- never copied into the row. workspace_id is derived from the entry at insert.
    CREATE TABLE IF NOT EXISTS pipeline_entry_notes (
      id TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      author_user_id TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pipeline_entry_notes_entry ON pipeline_entry_notes (entry_id, workspace_id, created_at);

    -- The role SHORTLIST (db/role-shortlist.ts, ADR 0030, triage T14): which people a human
    -- ticked 'shortlisted' or marked 'chosen' on a role, with who and when. One row per
    -- (workspace, role, entry). Human-set only: written by POST /api/decisions/shortlist and
    -- nothing else. Deleted with the candidate by the erasure scrub (db/pipeline.ts).
    CREATE TABLE IF NOT EXISTS role_shortlist (
      workspace_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      entry_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('shortlisted', 'chosen')),
      set_by TEXT NOT NULL,
      set_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, job_id, entry_id)
    );
    CREATE INDEX IF NOT EXISTS idx_role_shortlist_entry ON role_shortlist (entry_id, workspace_id);

    -- The Match results the server HOLDS (db/match-runs.ts, ADR 0018 amendment): one row
    -- per (run, job) of every /api/match answer, carrying the verdict facts the server
    -- derived itself. POST /api/pipeline checks a Match add against it before it seals.
    -- Short-lived (expires_at); candidate_id is the profile id / analysis slug, so the
    -- erasure scrub deletes a candidate's rows (db/pipeline.ts, scrubEntryLinkedPii).
    CREATE TABLE IF NOT EXISTS match_run_results (
      run_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL,
      scorer_version TEXT NOT NULL,
      weights_hash TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, run_id, job_id)
    );

    CREATE INDEX IF NOT EXISTS idx_match_run_results_key ON match_run_results (workspace_id, candidate_id, job_id, scorer_version, weights_hash);
    CREATE INDEX IF NOT EXISTS idx_match_run_results_expiry ON match_run_results (expires_at);

    -- App master repo scans (db/repo-scans.ts, docs/features/app-master/README.md,
    -- phase P2): one row per "read this codebase into a RepoDossier" run. The row is
    -- the source of truth the poller reads, so a scan survives the operator
    -- navigating away — the same contract as tasks/campaign_packs.
    --
    -- repo_url / root_path are the operator's OWN input, echoed back so they can see
    -- what was scanned; root_path is only ever accepted behind the
    -- KP_APP_MASTER_REPO_ROOTS allow-list (repo-scan.ts), which is what stops this
    -- column from becoming a filesystem oracle. source is the dossier's provenance
    -- (llm = Claude Code read the repo in place, heuristic = the deterministic walk),
    -- NULL until the run finishes — a queued scan has no provenance to claim yet.
    CREATE TABLE IF NOT EXISTS repo_scans (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      repo_url TEXT,
      root_path TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      source TEXT,
      dossier_json TEXT,
      error TEXT,
      -- error_code is the CLASS of a failure (git missing / offline refusal /
      -- clone timeout / cancelled / engine fault); the error column stays the
      -- diagnostic line for the operator's log. The client renders the code in its
      -- own language and never the English message. fallback_reason is the other
      -- half of the same honesty: the dossier landed, but the agent fell back to
      -- the heuristic floor, and this is which class of thing went wrong.
      -- fallback_class is that reason collapsed to the closed vocabulary the UI
      -- can render (pipeline/jobfit/repo_scan.py FALLBACK_CLASSES); the raw
      -- reason line stays server-side and never reaches the wire.
      error_code TEXT,
      fallback_reason TEXT,
      fallback_class TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_repo_scans_ws ON repo_scans (workspace_id, created_at);

    -- Operator companion (db/companion.ts, docs/features/companion/README.md) —
    -- Candi, the studio-side chat the operator talks to. Four tables:
    --
    -- companion_threads   one conversation. Titles are derived, never typed.
    -- companion_turns     the transcript. content is the literal text shown;
    --                     meta_json carries the turn's provenance (which episodes
    --                     it wrote, what it recalled, whether the model was
    --                     reachable) so a degraded reply stays diagnosable.
    -- companion_proposals the proposal-not-push law made storable: the companion
    --                     NEVER acts, it writes a row here and the operator
    --                     accepts it. status is open|accepted|declined and
    --                     resolved_at stamps the operator's answer.
    -- companion_brain_index  a READ MIRROR of the markdown brain at
    --                     ~/.personas/companion-brain, written by
    --                     pipeline/jobfit/companion_brain.py after the episode
    --                     file lands. path is relative to the brain root, so the
    --                     row is a pointer, never the record — deleting the DB
    --                     loses an index, deleting the tree loses the memory.
    --
    -- Deliberately NOT an fts5 table: a virtual table drops five shadow tables
    -- into sqlite_master, which the fail-closed tenancy guard (tenancy.ts) and
    -- the whole-DB dump/restore (db-portability.ts) both enumerate. Search here
    -- is LIKE over the excerpt; BM25 recall lives in the brain's OWN standalone
    -- index (companion_brain.py), which is also what makes recall work with kp
    -- shut down.
    CREATE TABLE IF NOT EXISTS companion_threads (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_companion_threads_ws ON companion_threads (workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS companion_turns (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      meta_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_companion_turns_ws ON companion_turns (workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_companion_turns_thread ON companion_turns (thread_id, created_at);

    CREATE TABLE IF NOT EXISTS companion_proposals (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      kind TEXT NOT NULL,
      payload_json TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      thread_id TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_companion_proposals_ws ON companion_proposals (workspace_id, created_at);

    CREATE TABLE IF NOT EXISTS companion_brain_index (
      node_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      kind TEXT NOT NULL,
      excerpt TEXT,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_companion_brain_index_ws ON companion_brain_index (workspace_id, created_at);

    -- The posting corpus (db/job-postings.ts, docs/features/intake/README.md): real
    -- job advertisements a team imported — the two bundled corpora, a pasted ad, or a
    -- fetched careers page — that the intake studio grounds a brief against.
    --
    -- workspace_id is NOT NULL by design: unlike jobs / jd_templates, there is no
    -- shared org tier here, because a posting arrives by an IMPORT ACT of one team and
    -- distinctRolePostings is that team's own sample.
    --
    -- content_hash is sha256 over the whitespace/case-normalized body, and the UNIQUE
    -- pair (content_hash, workspace_id) is what makes re-importing idempotent: the same
    -- ad pasted twice, or fetched after being pasted, is one row. Scoped to the
    -- workspace so one team's import can never suppress another's.
    CREATE TABLE IF NOT EXISTS job_postings (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('seed_calibration','seed_jobs','paste','url','crawler')),
      source_ref TEXT,
      title TEXT NOT NULL,
      company TEXT,
      role_family TEXT,
      seniority TEXT,
      lang TEXT,
      body_text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      fetched_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (content_hash, workspace_id)
    );

    CREATE INDEX IF NOT EXISTS idx_job_postings_ws_family ON job_postings (workspace_id, role_family);

    -- The role posting in a language other than the one it was written in
    -- (db/job-translations.ts, docs/features/jobs/README.md). Opening a role names
    -- the languages it is advertised in; the LLM layer renders the posting into each
    -- of them AFTER the publish has committed, and each rendering lands here.
    --
    -- A TABLE OF ITS OWN rather than a job_postings row: that table is the IMPORT
    -- corpus (ads a team pasted, fetched or seeded), its source column is a CHECK-pinned
    -- import vocabulary with no value that means "we wrote this", and its dedupe
    -- UNIQUE is (content_hash, workspace_id) — which would make two roles whose
    -- postings happen to render identically one row. The key here is the one this
    -- surface actually asks by: (workspace_id, job_id, lang), so re-generating a
    -- language REPLACES its body instead of accumulating drafts.
    --
    -- workspace_id is NOT NULL and every read binds it, point reads included: a
    -- translation is written on a team's own order and against a team's own spend,
    -- even for a role from the shared (workspace_id NULL) corpus, so there is no
    -- shared tier here (job-translations-tenancy.test.ts).
    CREATE TABLE IF NOT EXISTS job_translations (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      lang TEXT NOT NULL,
      source_lang TEXT NOT NULL,
      title TEXT NOT NULL,
      body_md TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (workspace_id, job_id, lang)
    );

    -- One team's lifecycle of a SHARED corpus role (docs/features/jobs/README.md):
    -- reads fold COALESCE(overlay, jobs). No published_at: billing stays on jobs.
    CREATE TABLE IF NOT EXISTS job_workspace_state (
      workspace_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      status TEXT,
      target_hires INTEGER,
      posting_langs TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, job_id)
    );

    -- Job-seeker module (app/_lib/jobseeker/types.ts, stores in db/jobseeker-*.ts): the
    -- SEEKER's own record — the flip side of the recruiter tables above. Four tables,
    -- every one workspace-scoped with NO by-id carve-out (a leaked id must not resolve
    -- another workspace's seeker, source, posting or dialog).
    --
    -- One profile per (workspace, user). user_id is nullable for the single-operator
    -- install with no user rows, and SQLite treats NULL as distinct in a UNIQUE, so the
    -- null-user upsert is a SELECT-then-write inside an IMMEDIATE transaction in the
    -- store rather than ON CONFLICT.
    CREATE TABLE IF NOT EXISTS jobseeker_profiles (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      user_id TEXT,
      profile_json TEXT NOT NULL,
      preferences_json TEXT NOT NULL,
      cv_source_text TEXT,
      cv_polished_md TEXT,
      cv_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, user_id)
    );

    -- A source is owner-CONFIRMED acquisition: enabled starts at 0 and a tier-B board
    -- flips it only together with acknowledged_at/acknowledged_terms_hash, so a changed
    -- terms clause (new hash) re-asks. paused_reason 'blocked' is set by the fetcher and
    -- cleared by nobody but the owner (resumeSource).
    CREATE TABLE IF NOT EXISTS jobseeker_sources (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('feed','ats','board')),
      adapter TEXT NOT NULL,
      tier TEXT NOT NULL CHECK(tier IN ('A','B','C')),
      host TEXT NOT NULL,
      config_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      acknowledged_at TEXT,
      acknowledged_terms_hash TEXT,
      paused_reason TEXT,
      paused_at TEXT,
      rules_json TEXT,
      rules_baseline_json TEXT,
      last_run_at TEXT,
      last_outcome TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jobseeker_sources_ws_enabled ON jobseeker_sources (workspace_id, enabled);

    -- The reconciled dataset: one row per real-world posting per source, keyed by the
    -- source's own external key so a re-scan UPDATES instead of duplicating. content_hash
    -- (sha256 over the normalized body, as job_postings) is what decides "changed";
    -- gone_at is the first-miss marker — a posting is 'gone' only after TWO consecutive
    -- scans failed to see it (one miss is a flaky page, not a withdrawn opening), and a
    -- re-seen posting comes back to 'new' with gone_at cleared.
    CREATE TABLE IF NOT EXISTS jobseeker_postings (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      external_key TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      company TEXT,
      location TEXT,
      country TEXT,
      work_mode TEXT,
      posted_at TEXT,
      salary_min REAL,
      salary_max REAL,
      salary_currency TEXT,
      salary_period TEXT,
      body_text TEXT NOT NULL,
      jsonld_json TEXT,
      content_hash TEXT NOT NULL,
      job_json TEXT,
      job_source TEXT CHECK(job_source IN ('deterministic','llm')),
      match_json TEXT,
      match_total REAL,
      fit_tier TEXT,
      match_version TEXT,
      matched_at TEXT,
      reasoning_json TEXT,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','shortlisted','applied','dismissed','gone')),
      dismiss_reason TEXT,
      dismiss_note TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      gone_at TEXT,
      UNIQUE (workspace_id, source_id, external_key)
    );

    CREATE INDEX IF NOT EXISTS idx_jobseeker_postings_ws_status_total ON jobseeker_postings (workspace_id, status, match_total DESC);

    -- The Studio kit's two seeker dialogs (cv_polish, fit). transcript_json is replaced
    -- whole on every exchange under a compare-and-swap on updated_at (intakes.ts shape):
    -- a turn computed during a long LLM call lands on the version it read or answers
    -- "moved", never splices.
    CREATE TABLE IF NOT EXISTS jobseeker_dialogs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('cv_polish','fit')),
      posting_id TEXT,
      transcript_json TEXT NOT NULL,
      artifact_json TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
      lang TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jobseeker_dialogs_ws_profile ON jobseeker_dialogs (workspace_id, profile_id, updated_at DESC);

    -- Every CV the seeker has had read (db/jobseeker-cvs.ts): the extracted text, the
    -- profile draft it produced and WHICH reader produced it, so dropping the same CV
    -- again reuses the draft (no model call) and an earlier CV can be made active again.
    -- content_hash is sha256 of the text with whitespace normalised. One row per
    -- (workspace, seeker, hash): user_id is nullable like the profile row, and SQLite
    -- treats NULL as distinct inside a plain UNIQUE, so the key is an EXPRESSION index
    -- over IFNULL(user_id, '') and the store's upsert is SELECT-then-write under IMMEDIATE.
    CREATE TABLE IF NOT EXISTS jobseeker_cvs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      user_id TEXT,
      content_hash TEXT NOT NULL,
      file_name TEXT,
      byte_size INTEGER,
      source_text TEXT NOT NULL,
      draft_json TEXT NOT NULL,
      draft_source TEXT CHECK(draft_source IS NULL OR draft_source IN ('llm','deterministic')),
      created_at TEXT NOT NULL,
      last_used_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_jobseeker_cvs_seeker_hash ON jobseeker_cvs (workspace_id, IFNULL(user_id, ''), content_hash);
    CREATE INDEX IF NOT EXISTS idx_jobseeker_cvs_seeker_used ON jobseeker_cvs (workspace_id, user_id, last_used_at DESC);

    -- The seeker's small, per-profile UI state that must follow them across browsers
    -- (db/jobseeker-ui-state.ts): the designed-CV choices (kind cv_design, key ''), a
    -- cover-note draft per posting (kind cover_note, key = posting id), the web research
    -- of what their target titles ask for (kind role_research, key = the research's own
    -- key) and their GitHub read (kind github, key ''). Keyed by the profile row (never
    -- NULL), so the upsert is a plain ON CONFLICT on the primary key.
    CREATE TABLE IF NOT EXISTS jobseeker_ui_state (
      workspace_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN (${JOBSEEKER_UI_STATE_KINDS_SQL})),
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_id, profile_id, kind, key)
    );

    CREATE INDEX IF NOT EXISTS idx_jobseeker_ui_state_recent ON jobseeker_ui_state (workspace_id, profile_id, kind, updated_at DESC);

    -- The JOB-LEVEL interview kit (db/interview-kits.ts): the competencies a role is
    -- hired on, the questions asked about each, the per-competency time budget, and the
    -- FAQ the interviewer may answer role questions from. One kit per job, and it is the
    -- SPINE of every interview for that job.
    --
    -- APPEND-ONLY AND VERSIONED, for the reason agent_fit_specs states above: a
    -- regeneration must never silently clobber an operator's edit. This table adds the
    -- second half of that argument — a candidate's interview link is PINNED to the
    -- version it was minted with, so everyone in one round is asked the same things and
    -- their ratings stay comparable. An edit therefore INSERTS a new version; it never
    -- rewrites one. (version, not created_at, is the ordering: two versions saved inside
    -- one ISO millisecond are a real case here — a generated draft published
    -- immediately — and agent_fit_specs had to learn that the hard way.)
    --
    -- THE ONE PERMITTED UPDATE is status 'draft' -> 'published' (interviewKitPublish).
    -- It is allowed because it does not change what a version ASKS: kit_json is
    -- untouched, so every link already pinned to that version keeps asking exactly what
    -- it asked. All it changes is which version NEW links mint from. Expressing it as a
    -- new row instead would duplicate an identical kit under a second id and break the
    -- pin that the duplicate was supposed to preserve.
    --
    -- NO CANDIDATE DATA EVER LANDS HERE. The GDPR erasure scrub is entry-keyed
    -- (db/pipeline.ts scrubEntryLinkedPii), so it cannot reach a job-keyed row: a pasted
    -- candidate name or a CV-derived probe stored here would be undeletable by design.
    -- Per-candidate material belongs in interview_preps, which the scrub does blank.
    -- Pinned by db/interview-kits-shape.test.ts.
    CREATE TABLE IF NOT EXISTS interview_kits (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      job_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published')),
      kit_json TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('generated','edited')),
      created_at TEXT NOT NULL
    );

    -- Monotonic versions per (team, job). The store computes the next version inside an
    -- IMMEDIATE transaction; this index is what makes that correct rather than merely
    -- likely — two writers racing on the same job collide at the DB rather than both
    -- minting "version 4".
    CREATE UNIQUE INDEX IF NOT EXISTS uq_interview_kits_version ON interview_kits (workspace_id, job_id, version);
    CREATE INDEX IF NOT EXISTS idx_interview_kits_job ON interview_kits (workspace_id, job_id, created_at);

    -- The interview FEEDBACK LETTER a candidate may ask for after a person decided on
    -- their application (db/interview-letters.ts; contract in
    -- app/_lib/interview-letter-types.ts). One row per application: the request, the
    -- machine's draft, the recruiter's final text, who decided and when, and what delivery
    -- reported. NOT named "feedback" — that table is operators' product feedback.
    --
    -- CANDIDATE PERSONAL DATA: draft_text and final_text are written about one person, so
    -- the entry-keyed erasure scrub (db/pipeline.ts scrubEntryLinkedPii) blanks both and
    -- stamps erased_at. The row stays as the record that a letter was requested.
    CREATE TABLE IF NOT EXISTS interview_letters (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      entry_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'requested' CHECK(state IN ('requested','drafted','sent','declined')),
      outcome TEXT NOT NULL CHECK(outcome IN ('not_selected','hired')),
      lang TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      draft_text TEXT,
      draft_source TEXT CHECK(draft_source IS NULL OR draft_source IN ('model','template')),
      draft_created_at TEXT,
      final_text TEXT,
      decided_by TEXT,
      decided_at TEXT,
      delivery TEXT CHECK(delivery IS NULL OR delivery IN ('sent','queued','failed')),
      erased_at TEXT,
      updated_at TEXT NOT NULL
    );

    -- ONE letter per application, per team. The candidate's request door is idempotent
    -- because of this index (an INSERT … ON CONFLICT DO NOTHING), not because of a
    -- read-then-insert two clicks could race.
    CREATE UNIQUE INDEX IF NOT EXISTS uq_interview_letters_entry ON interview_letters (workspace_id, entry_id);
    CREATE INDEX IF NOT EXISTS idx_interview_letters_open ON interview_letters (workspace_id, state, requested_at);

    -- Held first-contact outreach (db/outreach-letters.ts, comms scope C2). PII: the
    -- erasure scrub blanks subject + body and stamps erased_at.
    CREATE TABLE IF NOT EXISTS outreach_letters (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      entry_id TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'drafted' CHECK(state IN ('drafted','approved','released','delivery_failed','suppressed','discarded')),
      revision INTEGER NOT NULL DEFAULT 1,
      subject TEXT,
      body TEXT,
      lang TEXT NOT NULL,
      message_id TEXT NOT NULL,
      approved_by TEXT,
      approved_at TEXT,
      released_at TEXT,
      erased_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_outreach_letters_entry ON outreach_letters (workspace_id, entry_id);
    CREATE INDEX IF NOT EXISTS idx_outreach_letters_open ON outreach_letters (workspace_id, state, created_at);

    -- Gigs module (app/_lib/gigs/types.ts, stores in db/gigs-*.ts): real paid work found in
    -- the world, drafted by a specialist agent and SENT BY THE OPERATOR. Six tables, every
    -- one workspace-scoped with NO by-id carve-out (a leaked id must not resolve another
    -- workspace's source, gig, specialist, attempt, outcome or lesson).
    --
    -- Status columns carry no CHECK list on purpose: the vocabularies live once in
    -- gigs/types.ts and the stores only write typed values, while a CHECK would turn every
    -- added status into a table rebuild. tier is the exception - A/B/C is the terms
    -- contract itself, not a growing list.
    --
    -- A source mirrors jobseeker_sources: a tier-B adapter is created disabled with
    -- paused_reason 'terms_review' and enabled only together with the acknowledgement
    -- columns. invalid_streak counts consecutive rejected/duplicate outcomes and pauses
    -- the source at GIG_INVALID_STREAK_LIMIT (programs suspend accounts for that).
    CREATE TABLE IF NOT EXISTS gig_sources (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      adapter TEXT NOT NULL,
      arena TEXT NOT NULL,
      tier TEXT NOT NULL CHECK(tier IN ('A','B','C')),
      host TEXT NOT NULL,
      config_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      acknowledged_at TEXT,
      acknowledged_terms_hash TEXT,
      paused_reason TEXT,
      paused_at TEXT,
      invalid_streak INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT,
      last_outcome TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_sources_ws ON gig_sources (workspace_id, created_at);

    -- One row per real-world listing per source. source_id is NULL for a gig the operator
    -- forwarded by hand, and SQLite treats NULLs as distinct inside a UNIQUE, so the key
    -- is an EXPRESSION index over COALESCE(source_id, 'manual'): two forwards of the same
    -- brief collide exactly like two scans of the same listing. (Source ids are minted by
    -- randomId with a prefix, so no real source can be named 'manual'.)
    CREATE TABLE IF NOT EXISTS gigs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      source_id TEXT,
      arena TEXT NOT NULL,
      external_key TEXT NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      org TEXT,
      reward_json TEXT,
      deadline_at TEXT,
      posted_at TEXT,
      body_text TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      niche TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      suspect_reasons_json TEXT NOT NULL DEFAULT '[]',
      specialist_id TEXT,
      qualification_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_gigs_source_key ON gigs (workspace_id, COALESCE(source_id, 'manual'), external_key);
    CREATE INDEX IF NOT EXISTS idx_gigs_ws_status_updated ON gigs (workspace_id, status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_gigs_ws_arena ON gigs (workspace_id, arena);

    -- A specialist is a hired_agents roster row (the Personas persona) plus the spec that
    -- makes it a specialist: arena, niche, adopted recipes, exemplars, budget.
    CREATE TABLE IF NOT EXISTS gig_specialists (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      hired_agent_id TEXT NOT NULL,
      name TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      registry TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_specialists_ws ON gig_specialists (workspace_id, created_at);

    -- One specialist run on one gig. A revision is a NEW attempt (revision_note carries
    -- the operator's ask), so an attempt row never goes backwards. cost_usd NULL means
    -- Personas did not report a cost - unmetered, not free.
    CREATE TABLE IF NOT EXISTS gig_attempts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      gig_id TEXT NOT NULL,
      specialist_id TEXT NOT NULL,
      execution_id TEXT,
      status TEXT NOT NULL DEFAULT 'dispatched',
      deliverable_json TEXT,
      fallback_reason TEXT,
      cost_usd REAL,
      review_json TEXT,
      revision_note TEXT,
      sent_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_attempts_ws_status ON gig_attempts (workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_gig_attempts_ws_gig ON gig_attempts (workspace_id, gig_id);

    -- APPEND-ONLY: the external judge's verdict on a sent piece of work. The store exports
    -- no UPDATE or DELETE for it (gigs-outcomes.test.ts pins that); a corrected verdict is
    -- a newer row, and the KPI fold reads the latest per attempt.
    CREATE TABLE IF NOT EXISTS gig_outcomes (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      gig_id TEXT NOT NULL,
      attempt_id TEXT,
      verdict TEXT NOT NULL,
      amount REAL,
      currency TEXT,
      feedback_text TEXT,
      source TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_outcomes_ws_gig ON gig_outcomes (workspace_id, gig_id);

    -- What one outcome teaches the recipe that shaped the specialist, queued for the
    -- registry lander. landed_at NULL = still pending.
    CREATE TABLE IF NOT EXISTS gig_lessons (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      outcome_id TEXT NOT NULL,
      recipe_slug TEXT NOT NULL,
      recipe_version TEXT NOT NULL,
      arena TEXT NOT NULL,
      verdict TEXT NOT NULL,
      bullets_json TEXT NOT NULL,
      landed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_lessons_ws_landed ON gig_lessons (workspace_id, landed_at);

    -- One model's plan proposal for one gig (gigs/plan-seats.ts; gig-mastery S1). The
    -- operator accepts exactly one per gig (accepted_at, a CAS); progress_json mirrors the
    -- accepted plan's Personas milestone ({milestoneId, goals[], updatedAt}). cost_usd NULL
    -- means the model's cost was not reported - unmetered, not free.
    CREATE TABLE IF NOT EXISTS gig_plans (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      gig_id TEXT NOT NULL,
      seat TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      plan_json TEXT,
      fallback_reason TEXT,
      cost_usd REAL,
      duration_ms INTEGER,
      note TEXT,
      accepted_at TEXT,
      progress_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_gig_plans_ws_gig ON gig_plans (workspace_id, gig_id, created_at);

    -- Cohort Studio (db/analysis-cohorts.ts). Labels are names: the erasure scrub masks them.
    CREATE TABLE IF NOT EXISTS analysis_cohorts (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      jd_slug TEXT NOT NULL,
      status TEXT NOT NULL,
      blind INTEGER NOT NULL,
      report_lang TEXT NOT NULL,
      order_seed TEXT NOT NULL,
      members_json TEXT NOT NULL,
      comments_json TEXT,
      task_id TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_analysis_cohorts_ws_created ON analysis_cohorts (workspace_id, created_at);
  `);
  // Run a DDL migration LOUDLY. An `ALTER TABLE … ADD COLUMN` goes through addColumns
  // (db/add-columns.ts): probe PRAGMA table_info, ALTER only a column that is missing, and
  // tolerate only a lost duplicate-column race that a re-probe confirms — so a warm boot
  // issues no ALTER at all instead of throwing-and-catching one SqliteError per column, and
  // the benign case is decided by the post-condition, never by error-message text. Every
  // other statement routed here is `CREATE … IF NOT EXISTS`, which cannot raise "already
  // exists", so nothing else is tolerated. Any failure — corruption, I/O, a read-only file,
  // lock contention past busy_timeout — must NOT silently boot a structurally-broken DB: a
  // bare `catch {}` here was the exact "why is everything empty" hunt the seed-health code
  // exists to prevent, reintroduced one layer down. Surface it loudly and re-throw.
  const migrateExec = (sql: string) => {
    try {
      const alter = parseAddColumn(sql);
      if (alter) addColumns(db, alter.table, [alter.def]);
      else db.exec(sql);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[db:migrate] unexpected failure running: ${sql}\n  ${msg}`);
      throw error;
    }
  };
  // Create a UNIQUE index we WANT but can survive without. A legacy DB may already hold
  // rows that violate the constraint — that IS the tolerable case, and the app-level
  // read-then-insert coalescing stays the guarantee for it. Tolerate ONLY that error
  // (SQLITE_CONSTRAINT_UNIQUE, what SQLite raises when existing rows block the index) and
  // SAY it: a database holding rows the app believes impossible is an operator-actionable
  // fact, and the four bare `catch {}` this replaces reported it to nobody while absorbing
  // lock contention, I/O and name collisions under the same comment. Anything else is
  // re-thrown, exactly like migrateExec's unexpected-error path.
  const migrateUniqueIndex = (label: string, ...statements: string[]) => {
    try {
      for (const sql of statements) db.exec(sql);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "SQLITE_CONSTRAINT_UNIQUE" || /UNIQUE constraint failed/i.test(msg)) {
        console.warn(
          `[db:migrate] ${label}: pre-existing duplicate rows block this unique index; app-level coalescing stays the guarantee — resolve the duplicates to restore it (${msg})`
        );
        return;
      }
      console.error(`[db:migrate] unexpected failure creating ${label}\n  ${msg}`);
      throw error;
    }
  };
  // Migration for DBs created before the observability columns existed.
  for (const col of ["created_at", "stage_changed_at"]) {
    migrateExec(`ALTER TABLE pipeline_entries ADD COLUMN ${col} TEXT`);
  }
  // Migration for DBs created before the intake-degradation flag existed. The
  // boolean column is NOT NULL DEFAULT 0 so legacy rows read as "not degraded".
  for (const sql of [
    "ALTER TABLE pipeline_entries ADD COLUMN intake_degraded INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE pipeline_entries ADD COLUMN intake_degraded_reason TEXT",
    // Candidate contact captured at inbound apply (idea APP2) — makes the comms
    // stack deliverable for applicants instead of dead-lettering to "candidate".
    "ALTER TABLE pipeline_entries ADD COLUMN contact TEXT",
    // Applicant's locale captured at inbound apply (SIM3) — so every downstream
    // candidate-facing comm renders in the language they applied in, not
    // English. NULL on recruiter/Match-sourced rows ⇒ default "en" at dispatch.
    "ALTER TABLE pipeline_entries ADD COLUMN locale TEXT",
    // Compact GitHub evidence summary captured at add-to-pipeline (GH2):
    // coerceGithubEvidenceSummary-shaped JSON, bounded at write AND read.
    "ALTER TABLE pipeline_entries ADD COLUMN github_json TEXT",
    // Self-reported GitHub handle captured at inbound apply (normalized bare
    // username — see coerceGithubHandle in apply-intake.ts), the hook the
    // drawer's on-demand deep-dive runs from. NULL when the applicant skipped
    // the step (and on recruiter/Match adds, which attach full evidence instead).
    "ALTER TABLE pipeline_entries ADD COLUMN github_handle TEXT",
    // E3 (Erika gap) — fine-grained inbound source attribution, the queryable
    // axis funnel economics (E5) will group on: 'apply' (conversational),
    // 'quick-apply', or a webhook channel id ('email'/'boards'). NULL on
    // recruiter/Match-sourced and legacy rows — "no inbound channel recorded".
    "ALTER TABLE pipeline_entries ADD COLUMN source_channel TEXT",
    // E5 — campaign/creative attribution: utm_campaign/utm_content-style values
    // captured at intake (webhook payload fields, quick-apply ?c=/&v= params).
    // Powers the per-variant performance table + pause recommendations.
    "ALTER TABLE pipeline_entries ADD COLUMN source_campaign TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN source_variant TEXT",
    // Lead enrichment hand-off — an opaque CSPRNG capability token minted on a
    // lead entry (ensureLeadEnrichToken) and carried by the ack's "complete your
    // profile" link, so the conversational apply opens knowing WHO is enriching
    // and the merge targets this exact entry. NEVER the raw entry id: entry ids
    // are internal IDOR handles (same doctrine as the schedule/offer tokens).
    "ALTER TABLE pipeline_entries ADD COLUMN lead_token TEXT",
    // The KO step ids the lead EXPLICITLY answered true at intake (JSON array),
    // so the enrichment chat can skip exactly those gates — recorded pass-state,
    // never derived. NULL = nothing verified (the chat asks every gate).
    "ALTER TABLE pipeline_entries ADD COLUMN lead_passed_ko_json TEXT",
    // The archetype checklist's still-unmet items for this entry's profile
    // (profile_cli `missingGaps`, JSON array of {check,label}) — recorded at
    // intake so the post-apply follow-up can ask the CANDIDATE the targeted gap
    // questions (completeness-followup.ts) that only they can answer, and so an
    // UNANSWERED gap stays on the record. Rewritten (never appended) whenever the
    // profile is rebuilt or a gap answer merges. NULL = nothing recorded.
    "ALTER TABLE pipeline_entries ADD COLUMN profile_gaps_json TEXT",
    // Persistent per-candidate recruiter note: call facts ("wants 80k, available
    // August, hybrid") autosaved from the drawer's always-visible scratchpad, so
    // they survive closing it instead of living in spreadsheets. Free text,
    // trimmed and length-bounded at the route (set_notes); NULL = no note.
    "ALTER TABLE pipeline_entries ADD COLUMN notes TEXT",
    // GDPR data-processing consent lifecycle (consent.ts). given_at = when the
    // candidate agreed at apply; expires_at = given_at + CONSENT_TTL_DAYS (the
    // anonymization sweep reads it); source = apply|quick-apply|recruiter|webhook
    // id; anonymized_at stamped when the row was scrubbed-but-retained (PII gone,
    // scores/notes/stage kept for re-engagement). All NULL on legacy/recruiter rows.
    "ALTER TABLE pipeline_entries ADD COLUMN consent_given_at TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN consent_expires_at TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN consent_source TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN anonymized_at TEXT",
    // Self-service erasure capability token (right to erasure): minted on demand
    // (ensureErasureToken), carried by the "manage your data" footer in every
    // candidate email and resolved at the public /data/[token] page. Opaque CSPRNG
    // like lead_token — NEVER the raw entry id.
    "ALTER TABLE pipeline_entries ADD COLUMN erasure_token TEXT",
    // Self-service OPT-OUT capability token (ePrivacy Art. 13(4); § 7(4)(c) of the
    // Czech zák. č. 480/2004 Sb.). A SECOND, deliberately NARROWER token beside
    // erasure_token: it opens `/stop/[token]`, which records a candidate-side halt on
    // further outreach and NOTHING else — it cannot read the held-data projection and
    // cannot erase. Two columns rather than one shared token precisely because the two
    // capabilities must not be interchangeable: a candidate who wants the mail to stop
    // must not be offered "delete your whole application" as the only way to get it,
    // which is the coupling the law forbids. Opaque CSPRNG like lead_token/erasure_token
    // — NEVER the raw entry id.
    "ALTER TABLE pipeline_entries ADD COLUMN optout_token TEXT",
    // E5 — when a webhook received its FIRST lead (time-to-first-lead metric).
    // Tenant scope (P2) for the BOARD: pipeline_entries had NO workspace column (only
    // analyses/profiles did), so the analysis→board chip + disposition echo matched
    // candidates by label ACROSS tenants. DEFAULT 'workspace' backfills existing rows
    // and keeps every insert single-tenant-correct until createPipelineEntry stamps the
    // real session workspace (so a future multi-tenant enable scopes immediately).
    "ALTER TABLE pipeline_entries ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // ADR-0012 — the slate columns. `population` backfills 'human' (the board has
    // only ever held people); `rubric_version` stays NULL = "unknown standard".
    "ALTER TABLE pipeline_entries ADD COLUMN population TEXT NOT NULL DEFAULT 'human'",
    "ALTER TABLE pipeline_entries ADD COLUMN rubric_version INTEGER",
    // Owner ruling Q10 — which engine wrote a held outreach draft ('llm' | 'template').
    // NULL = drafted before the source was kept = unknown; the send treats unknown as
    // possibly model-written and adds the AI-drafted line (comms-dispatch draftedByModel).
    "ALTER TABLE outreach_letters ADD COLUMN draft_source TEXT",
    // What an outreach approval covers (outreach-approval.ts); NULL = not approved under it.
    "ALTER TABLE outreach_letters ADD COLUMN approved_digest TEXT",
    // Tenant-level candidate-comms language default (backlog #34): the locale a
    // NULL-locale entry's letters render in (see comms-locale.resolveCommsLocale).
    // DEFAULT 'cs' backfills the existing default workspace — this deployment is
    // the ČS (Czech bank) seed, so unknown-language candidates get Czech, not the
    // UI's English fallback. Validated at read (getWorkspaceDefaultLocale).
    "ALTER TABLE workspaces ADD COLUMN default_locale TEXT NOT NULL DEFAULT 'cs'",
    // Identity foundation (P0): a workspace is a TEAM that belongs to an org.
    // org_id links it to its organization; type distinguishes a 'team' from a
    // future org-level pseudo-workspace. NULL on the legacy default row ⇒
    // backfilled to the default org in the seed block below.
    "ALTER TABLE workspaces ADD COLUMN org_id TEXT",
    "ALTER TABLE workspaces ADD COLUMN type TEXT",
    // Per-user permission overrides on a membership (P0) — see the memberships CREATE.
    "ALTER TABLE memberships ADD COLUMN capability_overrides TEXT",
    // First-run onboarding (per-user): when this person finished — or explicitly
    // skipped — the setup wizard. Both NULL = never seen ⇒ the / gate shows it.
    // Timestamps (not booleans) so support can see WHEN, and a skip can later be
    // distinguished from a completion (the getting-started checklist re-offers
    // itself to skippers). Workspace-level twin below covers open-dev/operator
    // sessions where no user id exists (current-user.ts short-circuits to null).
    "ALTER TABLE users ADD COLUMN onboarding_completed_at TEXT",
    "ALTER TABLE users ADD COLUMN onboarding_skipped_at TEXT",
    // Last successful password login. NULL = never signed in (or invited and not yet
    // redeemed). Stamped only by verifyCredentials after a hit, so a miss cannot
    // move it. Org admins list dormant seats off this column without parsing logs.
    "ALTER TABLE users ADD COLUMN last_login_at TEXT",
    // First-run onboarding (workspace fallback): 'completed' | 'skipped' | NULL.
    // The authority when the session has no user claim (open dev mode, operator
    // password) — mirrors the default_locale per-workspace-scalar pattern.
    "ALTER TABLE workspaces ADD COLUMN onboarding_state TEXT",
    // First-run data choice (triage T1): 'empty' | 'demo' | NULL. The answer to "start
    // empty, or explore with demo data?" on a fresh install, recorded so the screen
    // never comes back (db/demo-seed.ts). NULL = never asked.
    "ALTER TABLE workspaces ADD COLUMN demo_choice TEXT",
    "ALTER TABLE channel_webhooks ADD COLUMN first_received_at TEXT",
    // E5 metric honesty: `received_count`/`first_received_at` stamp EVERY POST (probes,
    // health-checks, malformed integrations), so they overstate real leads. Track
    // ACCEPTED leads separately — incremented only when intake actually files a lead —
    // so "leads received" and time-to-first-lead reflect candidates, not pings.
    "ALTER TABLE channel_webhooks ADD COLUMN accepted_count INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE channel_webhooks ADD COLUMN first_accepted_at TEXT",
    // Org-scoped billing (org-plan Phase 3, data layer): billing is per-ORG —
    // one subscription + ledger per customer company, shared across its teams.
    // DEFAULT 'org-default' backfills every existing row to the single seeded
    // org so a pre-migration deployment reads byte-identically. billing_state's
    // column is nullable-then-backfilled (its legacy row predates the default);
    // billing_events' org_id is nullable ATTRIBUTION only (the idempotency PK
    // stays the provider's global event id). billing_usage is REBUILT below —
    // its PK must widen to (org_id, meter, period).
    "ALTER TABLE billing_state ADD COLUMN org_id TEXT",
    "ALTER TABLE billing_events ADD COLUMN org_id TEXT",
    "ALTER TABLE billing_credits ADD COLUMN org_id TEXT NOT NULL DEFAULT 'org-default'",
    "ALTER TABLE billing_alerts ADD COLUMN org_id TEXT NOT NULL DEFAULT 'org-default'",
    // Role-intake attachments (docs/features/intake/README.md): reference
    // material — a colleague's note or a saved JD — the dialog grounds on.
    // JSON list of {kind: "note"|"jd", title, text, jdSlug?}.
    "ALTER TABLE role_intakes ADD COLUMN attachment_json TEXT",
    // Per-LINE idempotency key for the usage-ledger fold (db/llm.ts
    // ingestLlmUsageLog). The fold WAS idempotent only because the sidecar is
    // deleted afterwards — and that delete is a best-effort rmSync in a catch, so
    // a locked/read-only temp file or a crash between INSERT and unlink left the
    // file where the next fold re-read it and doubled the spend the pricing
    // meters bill against. NOT request_id: that is one id per SPAWN, shared by
    // every call the spawn made, so a unique index on it would DROP legitimate
    // rows. NULL on every row written before this column existed and on every
    // direct insertLlmUsage call (the voice-interview estimate) — and NULLs are
    // distinct under a SQLite UNIQUE index, so the index below can never be
    // blocked by pre-existing data.
    "ALTER TABLE llm_usage ADD COLUMN ingest_key TEXT",
    // tiger X2/X14 — the two facts the ledger computed and then threw away.
    //
    // `outcome` is what makes a FAILED attempt visible without making it billable.
    // monitor.emit_error returned early whenever LightTrack was absent (the default
    // deployment), so a call that timed out or 429'd AFTER sending a large prompt —
    // the most expensive attempt this app makes — was recorded nowhere and the spend
    // panel under-reported exactly that traffic. It now writes a row with NULL tokens
    // and NULL cost (the provider reported none; an estimate would be a guess in the
    // column the meters bill against) carrying outcome 'failed', and every
    // money-shaped aggregate names outcome = 'ok' explicitly. NOT NULL DEFAULT 'ok'
    // backfills every existing row to exactly what it already was — a call that
    // happened and was summed — so a populated DB reads byte-identically after the
    // migration, and SQLite applies the default in place without rewriting the table.
    //
    // `reason` is the descent reason Python has computed all along
    // (automation._call_failure_reason, "unusable_output", the availability-gate
    // vocabulary) and which reached only the per-request CLI envelope: an operator
    // could see WHY a call degraded now and never later — a keyless install and a
    // provider answering with prose produced the same zero-cost line. Nullable, a
    // closed-vocabulary CODE only (parseLedgerLine re-asserts the token shape), NULL
    // on every pre-migration row = "no reason recorded".
    "ALTER TABLE llm_usage ADD COLUMN outcome TEXT NOT NULL DEFAULT 'ok'",
    "ALTER TABLE llm_usage ADD COLUMN reason TEXT",
    // Which role run (role_runs.id) this metered call was made for. Nullable: NULL on
    // every pre-migration row and on every call outside a role run (the common case).
    // Stamped from the ambient llm-request-context scope the role-run engine opens
    // around a stage runner, so the per-run budget ceiling can sum a run's own spend.
    // Not a foreign key: llm_usage is the tenancy-exempt metering ledger and must keep
    // its rows if a run is ever deleted.
    "ALTER TABLE llm_usage ADD COLUMN role_run_id TEXT",
    // A team's EXPLICIT language; NULL = follow organizations.default_locale (see
    // db/workspaces.ts). default_locale stays as the legacy mirror.
    "ALTER TABLE workspaces ADD COLUMN locale_override TEXT",
  ]) {
    migrateExec(sql);
  }
  // The lead-token lookup runs once per tokened apply-page view and once per
  // tokened apply POST — index it like the interview token. Created AFTER the
  // ALTER loop above so a legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_lead_token ON pipeline_entries (lead_token)`);
  // The per-run budget read (db/llm.ts sumRoleRunUsage) filters on role_run_id; partial,
  // because nearly every ledger row is outside a run. After the ALTER loop for legacy DBs.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llm_usage_role_run ON llm_usage (role_run_id) WHERE role_run_id IS NOT NULL`);
  // Tenant scope: the board chip / disposition echo filter pipeline_entries by workspace.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_workspace ON pipeline_entries (workspace_id)`);
  // Same single-row public lookup for the self-service erasure token.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_erasure_token ON pipeline_entries (erasure_token)`);
  // …and for the opt-out token the unsubscribe footer carries (/stop/[token]).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_optout_token ON pipeline_entries (optout_token)`);
  // The candidate opt-out gate resolves at the DURABLE identity — "has any entry this
  // person owns been opted out?" — so every outreach send joins outreach_state to
  // pipeline_entries on candidate_id. Index it, or the gate degrades into a full scan
  // of the board on every send.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_candidate_id ON pipeline_entries (candidate_id)`);
  // The anonymization sweep scans for due consents — index the expiry so it stays
  // a range probe rather than a full table scan as the board grows.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_consent_expiry ON pipeline_entries (consent_expires_at)`);
  // GDPR consent audit trail (append-only): one row per transition so a tenant can
  // evidence WHEN consent was granted/renewed/expired and WHEN PII was scrubbed or
  // erased. kind ∈ granted|renewed|expiring_notified|expired|anonymized|
  // erasure_requested|erased. Idempotent CREATE (no migration), like jd_revisions.
  db.exec(`
    CREATE TABLE IF NOT EXISTS consent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_consent_events_entry ON consent_events (entry_id, id DESC);

    -- W0.6b — candidate NPS. Captured on a TERMINAL outcome from the public status
    -- page, so the candidate-experience claim the rejection-feedback work rests on is
    -- measured rather than asserted. entry_id is the PRIMARY KEY: one response per
    -- application, so a link-holder cannot ballot-stuff their own outcome. A resubmit
    -- REPLACEs (people change their mind before they hit send twice); the original
    -- created_at is not preserved because a rewritten answer is a new answer.
    CREATE TABLE IF NOT EXISTS candidate_nps (
      entry_id TEXT PRIMARY KEY,
      score INTEGER NOT NULL,
      comment TEXT,
      created_at TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace'
    );
    CREATE INDEX IF NOT EXISTS idx_candidate_nps_ws ON candidate_nps (workspace_id, created_at DESC);

    -- W2.3 — outreach memory, per pipeline entry (candidate × role). dispatchOutreach
    -- used to gate on consent and fire with no record that it had ever run, so a campaign
    -- re-run mailed the same people again, including the ones who had already written
    -- back. The sends counter is what makes an inbound message a REPLY rather than a
    -- re-application (outreach-halt.ts); replied_at/manual_halt_at stop the sequence.
    --
    -- candidate_halt_at is the CANDIDATE'S OWN opt-out (/stop/[token]) and is a
    -- different fact from manual_halt_at, which is the recruiter's. They are kept apart
    -- deliberately: an operator halt is an internal workflow decision a later operator
    -- may reverse, a candidate opt-out is a legally binding objection to further
    -- commercial contact (ePrivacy Art. 13(4); § 7(4)(c) with § 11(2)(a)(4) of the Czech
    -- zák. č. 480/2004 Sb., a standalone offence up to 10,000,000 Kč; UWG § 7(2) No. 2).
    -- Collapsing them into one column would lose the one that matters legally the first
    -- time a recruiter cleared "their" halt.
    CREATE TABLE IF NOT EXISTS outreach_state (
      entry_id TEXT PRIMARY KEY,
      sends INTEGER NOT NULL DEFAULT 0,
      last_sent_at TEXT,
      replied_at TEXT,
      manual_halt_at TEXT,
      candidate_halt_at TEXT,
      workspace_id TEXT NOT NULL DEFAULT 'workspace'
    );
    CREATE INDEX IF NOT EXISTS idx_outreach_state_ws ON outreach_state (workspace_id);

    -- W1.1 — the external-id link table: the piece that makes an ATS sync IDEMPOTENT.
    -- ats-record.ts emits candidates outward keyed by kp's own entry id, which is fine for
    -- egress. Pulling candidates IN needs the other direction: the vendor's id for an
    -- application, so the second sync UPDATES the person it already imported instead of
    -- creating a twin. Without this table a nightly sync duplicates the entire pipeline
    -- every night, which is how an integration destroys a customer's funnel metrics.
    --
    -- The PK is (provider, external_id, workspace_id): ids are only unique within a
    -- vendor, and two tenants can legitimately connect the same ATS account.
    -- last_seen_stage is what the vendor last told us, so a re-sync can tell an actual
    -- stage change from a no-op re-send.
    CREATE TABLE IF NOT EXISTS ats_links (
      provider TEXT NOT NULL,
      external_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      entry_id TEXT NOT NULL,
      last_seen_stage TEXT,
      last_synced_at TEXT NOT NULL,
      PRIMARY KEY (provider, external_id, workspace_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ats_links_entry ON ats_links (entry_id, workspace_id);
  `);
  // Migration for dev_submissions evaluation + contact columns (Phase D6 / B),
  // plus the interview run-of-show column added when the voice screen grew a
  // candidate-facing agenda, and duration_min so the candidate portal shows the
  // session's true length instead of a hardcoded "5 minutes" (idea-0ecbe5a5).
  for (const sql of [
    "ALTER TABLE dev_submissions ADD COLUMN eval_json TEXT",
    "ALTER TABLE dev_submissions ADD COLUMN transfer_score INTEGER",
    "ALTER TABLE dev_submissions ADD COLUMN contact TEXT",
    "ALTER TABLE interview_sessions ADD COLUMN run_of_show_json TEXT",
    "ALTER TABLE interview_sessions ADD COLUMN duration_min INTEGER",
    // Case-designed interview: the role's AI-interview scenario generated from the
    // approved case (devcase/interview_scenario.py) — one per role, reused for
    // every candidate so ratings stay comparable.
    "ALTER TABLE dev_cases ADD COLUMN scenario_json TEXT",
    // Materialized seed: the case's concrete starter file tree
    // (devcase/seed_materializer.py) — one per case, identical for every
    // candidate, so the submission is a diff against shared ground truth.
    "ALTER TABLE dev_cases ADD COLUMN seed_json TEXT",
    // draft→publish lifecycle for the jobs corpus (job-ingest.ts writes it through
    // THIS connection; it once mirrored these ALTERs on a private one). NULL status
    // = a seeded/live corpus job; authored JDs are 'draft' until published.
    "ALTER TABLE jobs ADD COLUMN status TEXT",
    // Tenant scope (P1): a team's authored openings. Seeded corpus rows keep
    // workspace_id NULL = the SHARED cross-company reference every team matches
    // against; authored JDs (a status was set) are backfilled to the default team
    // below.
    "ALTER TABLE jobs ADD COLUMN workspace_id TEXT",
    // When the role first went live. status alone says whether a job is published
    // now, never since when, so any publish-anchored cycle metric (publish→hire,
    // publish→first offer) had no start date — which is why pipelineAnalytics
    // measures entry→hire instead. Stamped by setJobStatus on the first flip to
    // 'published' and left alone afterwards, so a close/republish keeps the
    // original cycle start. NULL = seeded corpus, or authored before this column.
    "ALTER TABLE jobs ADD COLUMN published_at TEXT",
    // How many candidates this role has to HIRE before it is filled (the
    // open/close review system, docs/features/jobs/README.md). NULL = 1 — the
    // overwhelming default and the value every row that predates the column
    // carries, so the reader (roleTargetHires) folds NULL to 1 rather than
    // backfilling the whole corpus. Written by POST /api/jobs/[id]/publish; the
    // role auto-closes once its hired count reaches this number.
    "ALTER TABLE jobs ADD COLUMN target_hires INTEGER",
    // The languages the posting was opened in: a JSON array of app locale codes
    // (["en","cs"]). NULL/absent = never stated, which the posting modal reads as
    // "the source language only". It is the ORDER for a translation, not a
    // translation: the bodies themselves live in job_translations, one row per
    // (job, lang), so a role whose LLM translation never ran still records which
    // languages were asked for and can be retried.
    "ALTER TABLE jobs ADD COLUMN posting_langs TEXT",
    // The band's own unit (docs/architecture/markets.md), stamped at write.
    "ALTER TABLE jobs ADD COLUMN band_currency TEXT",
    "ALTER TABLE jobs ADD COLUMN band_period TEXT",
    // Human disposition + reason on a saved analysis (RES5) — see the table CREATE.
    "ALTER TABLE analyses ADD COLUMN disposition TEXT",
    "ALTER TABLE analyses ADD COLUMN decision_note TEXT",
    // Count of warn-shaped sanityChecks (countSanityWarns), stamped at save so
    // the History list can flag degraded analyses without scanning payloads.
    // NULL on rows saved before the column existed — renders as "no pill".
    "ALTER TABLE analyses ADD COLUMN review_flags INTEGER",
    // GitHub deep-dive payload (GH1): validated GithubAnalysis JSON, attached
    // after save via PATCH /api/analyses/[slug] once the client holds both the
    // saved slug and a done GitHub result. NULL = no deep-dive ran for this row.
    "ALTER TABLE analyses ADD COLUMN github_json TEXT",
    // Tenant scope (P2): the workspace a saved analysis belongs to. NULL on legacy
    // rows ⇒ backfilled to the default workspace below. The first scoped table.
    "ALTER TABLE analyses ADD COLUMN workspace_id TEXT",
    // Content-addressed candidate identity: the SHA-256 of the CV bytes (the same
    // per-CV content hash the analyze intake already computes for variant dedupe /
    // the cache key). Identity used to BE the filename — two filenames for one person
    // never linked, two "CV.pdf" collided, and re-running a cached CV+JD kept INSERTing
    // duplicate History rows. With this, the same content is one identity regardless
    // of filename: History collapses same-(cv_hash, jd) re-runs, the report links the
    // same person's other-job analyses, and a filename-derived label shared by two
    // different hashes surfaces a collision caution. NULL on legacy rows (never grouped).
    "ALTER TABLE analyses ADD COLUMN cv_hash TEXT",
    // WHICH ENGINE PRODUCED THIS ROW. `analyses` holds output from two producers — the
    // LLM pipeline (analyze_cv) and the deterministic seed builders (seed_analyses.py,
    // upserted into this same table on every boot) — and nothing on the row said which.
    // A recruiter opening History could not tell an AI assessment from a demo row built
    // by rules, and "degrades gracefully keyless" is precisely the property that makes
    // the difference matter. `engine` is 'llm' | 'deterministic'; `engine_provider` is
    // the registry provider name that served it ('gemini', 'claude_cli', …) and is NULL
    // for a deterministic row because there is no provider to name. Both NULL on rows
    // saved before the columns existed — read as UNKNOWN, never assumed to be 'llm'.
    "ALTER TABLE analyses ADD COLUMN engine TEXT",
    "ALTER TABLE analyses ADD COLUMN engine_provider TEXT",
    // Tenant scope (P2): the profiles domain (2nd scoped table). Same backfill below.
    "ALTER TABLE profiles ADD COLUMN workspace_id TEXT",
    // Source lineage (profile ↔ CV): the saved analysis a profile was built from,
    // its content hash (SHA-256 of the CV bytes), and that analysis's created_at.
    // Stamped from the source analysis at save (never from the client), so a NEWER
    // same-cv_hash analysis is detectable as "this profile was built from an older
    // CV". All NULL on legacy/hand-built rows (never grouped, never stale).
    "ALTER TABLE profiles ADD COLUMN source_analysis_slug TEXT",
    "ALTER TABLE profiles ADD COLUMN source_cv_hash TEXT",
    "ALTER TABLE profiles ADD COLUMN source_analyzed_at TEXT",
    // Divergence tracking ("rebuild that respects hand edits"): updated_at is stamped
    // on every content write, lineage_stamped_at whenever source lineage is (re)stamped.
    // updated_at > lineage_stamped_at ⇒ the profile was hand-edited after it was built
    // from its analysis, so a rebuild warns before overwriting. NULL on legacy rows ⇒
    // divergence unprovable ⇒ rebuild behaves exactly as before (no warning).
    "ALTER TABLE profiles ADD COLUMN updated_at TEXT",
    "ALTER TABLE profiles ADD COLUMN lineage_stamped_at TEXT",
    // Tenant scope (P1): the Library JD tables — a team's private drafts/openings +
    // their edit history. Backfilled to the default workspace below.
    "ALTER TABLE jds ADD COLUMN workspace_id TEXT",
    "ALTER TABLE jd_revisions ADD COLUMN workspace_id TEXT",
    // Tenant scope (P1): the pipeline audit trails — one team's events + GDPR consent
    // trail. Backfilled from each row's linked entry (entry-less events → default) below.
    "ALTER TABLE pipeline_events ADD COLUMN workspace_id TEXT",
    // UAT LUC-ANA-4 — the actor column for DBs created before it existed. Additive and
    // nullable with NO backfill, deliberately: there is no record of who took a decision
    // sealed before the column existed, and inventing one (defaulting to the operator,
    // to the owner, to "human") would manufacture exactly the accountability this item
    // exists to make real. A legacy row reads as "not identified" forever, which is the
    // truth about it (guardrail G3).
    "ALTER TABLE pipeline_events ADD COLUMN actor TEXT",
    // Additive, no backfill: rows before it read as "not recorded", never imputed.
    "ALTER TABLE pipeline_events ADD COLUMN inputs_json TEXT",
    "ALTER TABLE consent_events ADD COLUMN workspace_id TEXT",
    // Tenant scope (P1): the Channels surface — inbound webhook bindings + the comms
    // outbox (a team's outbound candidate messages). Backfilled below (the outbox from
    // its referenced entry; webhooks to the default workspace). channel_spend is rebuilt
    // separately — its single-column PK must widen to (channel, workspace_id).
    "ALTER TABLE channel_webhooks ADD COLUMN workspace_id TEXT",
    "ALTER TABLE dev_outbox ADD COLUMN workspace_id TEXT",
    // failure-truth-everywhere: WHY a send dead-lettered (comms.ts computed it, then dropped it).
    // Additive + nullable: legacy `failed` rows read as "no reason recorded", never a fabricated one.
    "ALTER TABLE dev_outbox ADD COLUMN failure_detail TEXT",
    // C1: envelope messageId (null on old rows); newest delivered receipt
    "ALTER TABLE dev_outbox ADD COLUMN message_id TEXT",
    "ALTER TABLE dev_outbox ADD COLUMN last_delivered_at TEXT",
    // JD archive (W8-4/JDL1): archived JDs drop out of listJds and the pickers,
    // but loadJd keeps serving them so existing analysis links never 404.
    "ALTER TABLE jds ADD COLUMN archived_at TEXT",
    // Backgrounded AI generation: a JD is created up front in an 'analyzing' state
    // and filled in by the detached jd_build task (survives navigation). NULL =
    // a legacy/manually-saved draft (treated as ready). 'ready' once the handler
    // wrote the body; 'failed' if the build errored (analysis_error carries why).
    "ALTER TABLE jds ADD COLUMN analysis_status TEXT",
    // The jd_build task that owns this JD's analysis — links the row to live
    // progress and lets a stuck build be found/retried.
    "ALTER TABLE jds ADD COLUMN analysis_task_id TEXT",
    // Failure message when analysis_status='failed'.
    "ALTER TABLE jds ADD COLUMN analysis_error TEXT",
    // Structured artifacts the build produced beyond the markdown body (role,
    // salary band + sources + provenance, repo snapshot, interview case, and the
    // selected options) — JSON, read by the JD detail view. NULL until ready.
    "ALTER TABLE jds ADD COLUMN analysis_json TEXT",
    // The recruiter's original build INTENT captured at Generate — the free-text
    // "describe the need" prompt plus the checklist options / output lang / role
    // facets / template selection the build actually took. JSON. Lets Duplicate
    // re-seed from intent (not the rendered output) and Retry replay even after the
    // task row is pruned. NULL on legacy rows (draft saves + pre-migration builds).
    "ALTER TABLE jds ADD COLUMN build_input_json TEXT",
    // Who authored this JD — the user id from the session that created the row
    // (saveJd / insertAnalyzingJd stamp it). NULL on legacy rows, on an open-dev
    // install with no identity, and on any path that saves without a session. It
    // is authorization INPUT for exactly one door: DELETE /api/jds/[slug] is open
    // to the creator or to an owner/admin, and a NULL here simply means "no
    // creator claim", never "anyone" (see app/_lib/jds-delete-access.ts).
    "ALTER TABLE jds ADD COLUMN created_by TEXT",
    // DEVP5 — the candidate-facing language for this role's case artifacts
    // (brief/tasks, seed README+DECISIONS, interview narration), captured at
    // need intake. NULL ⇒ "en" when threaded to the dev-case CLIs.
    "ALTER TABLE dev_lifecycle ADD COLUMN lang TEXT",
    // Tenancy scoping (E0 Phase 1) — workspace_id on the per-tenant tables. NOT NULL
    // DEFAULT 'workspace' backfills existing rows to the single default workspace, so
    // reads/writes that pass the default stay correct while the column enables real
    // per-team isolation once callers thread the session workspace. See app/_lib/tenancy.ts.
    "ALTER TABLE campaign_packs ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // Dev-case surface (E0 Phase 1): recruiter enumeration reads (list cases/lifecycles/
    // postings/submissions) filter workspace_id; child rows (postings→submissions→
    // sessions→events) derive their tenant from the parent; by-id/token ops are exempt
    // (devcase-tenancy.test.ts).
    "ALTER TABLE dev_cases ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    "ALTER TABLE dev_lifecycle ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    "ALTER TABLE dev_postings ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    "ALTER TABLE dev_submissions ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    "ALTER TABLE dev_sessions ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    "ALTER TABLE dev_session_events ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // Bug-ui-scan 2026-07-09 #1 — paste MAGNITUDE (char count) for a "paste" observed
    // event: the in-product bulk-paste authenticity tell. Without it the decisive -65
    // penalty could never fire, so a ghost-written live submission scored "authentic"
    // and could auto-promote. NULL for non-paste kinds and on legacy rows (which
    // predate observed paste capture). migrateExec tolerates the re-run on a DB whose
    // CREATE TABLE above already includes the column.
    "ALTER TABLE dev_session_events ADD COLUMN size INTEGER",
    // LLM-era controls #1: the server-computed hash-chain link (see CREATE TABLE above).
    // Legacy rows stay NULL — verifyDevSessionChain treats a NULL-hash prefix as
    // unverifiable rather than tampered.
    "ALTER TABLE dev_session_events ADD COLUMN hash TEXT",
    // LLM-era controls #6: one-shot naive-LLM baseline solutions frozen per case at
    // approval ({solutions: [{files, note}], promptVersion}). Evaluation diffs each
    // submission against them — never a penalty, but similarity aims the authorship
    // interview at what the human added beyond the bare model.
    "ALTER TABLE dev_cases ADD COLUMN baseline_json TEXT",
    // Durable skill profiles (E0 Phase 1): stamped from the submission's workspace on
    // issue; public token / by-submission_id reads are exempt (skill-profiles-tenancy.test.ts).
    "ALTER TABLE skill_profiles ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // SECURITY (bug-ui-scan-2026-07-09 #1): the PUBLIC access token — the sole auth on
    // /skill/[token] + the verify endpoint — must be an UNGUESSABLE CSPRNG value
    // (randomToken, ~192 bits), NOT the guessable, enumerable, time-ordered randomId the
    // mint used to reuse as the PK. Added additively: legacy rows keep access_token NULL
    // and stay reachable by their randomId PK (getSkillProfileByToken falls back to the
    // PK), so every already-shared credential link keeps verifying. New rows carry a PK
    // (internal id, randomId) AND a distinct CSPRNG access_token (the public value).
    "ALTER TABLE skill_profiles ADD COLUMN access_token TEXT",
    // interview_sessions (E0 Phase 1): stamped from the entry on create; the by-job
    // enumeration (interviewedForJob) filters workspace_id; by-id/token/entry_id ops are
    // exempt (interviews-tenancy.test.ts).
    "ALTER TABLE interview_sessions ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // tasks (E0 Phase 1): the UI poll/history reads + dedup + create filter/stamp
    // workspace_id; the by-id runner ops and the global boot-recovery / readiness probes
    // stay global (tasks-tenancy.test.ts).
    "ALTER TABLE tasks ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'workspace'",
    // Read/unread tracking for finished tasks (background-mode round, 2026-08-12):
    // NULL = the outcome has not been acknowledged in the Background-tasks view;
    // the TasksIndicator badge counts terminal rows with seen_at IS NULL so a
    // recruiter who navigated away can't miss a finish. Server-side (not a
    // localStorage watermark) so the ack survives browsers and sessions.
    "ALTER TABLE tasks ADD COLUMN seen_at TEXT",
    // L0 "pull on wake" (docs/concepts/local-first-edge.md §3.1) — a receiver row
    // becomes BIDIRECTIONAL. Until now a channel_webhooks row could only be PUSHED
    // to (the source POSTs to /api/channels/inbound/<token>), which silently loses
    // every delivery made while a local-first install is switched off. With a
    // pull_url set, the clock also PULLS: it GETs the source on each tick and files
    // whatever arrived since `pull_cursor` through the same lead-intake core. The
    // token/job/lang/workspace binding — and therefore the tenancy — is the row's,
    // unchanged; only the direction of travel is new.
    "ALTER TABLE channel_webhooks ADD COLUMN pull_url TEXT",
    // Encrypted at rest under KP_SECRET (ats-secret helpers), like every other
    // stored integration credential. Sent as a bearer token when pulling.
    "ALTER TABLE channel_webhooks ADD COLUMN pull_secret TEXT",
    // Opaque, source-owned resume marker echoed back as ?since= on the next pull.
    // NULL = never pulled ⇒ the first pull asks for the source's own default window
    // (we do NOT invent a start date and silently import a decade of leads).
    "ALTER TABLE channel_webhooks ADD COLUMN pull_cursor TEXT",
    "ALTER TABLE channel_webhooks ADD COLUMN last_pull_at TEXT",
    // failure-truth-everywhere (the dev_outbox.failure_detail precedent): WHY the
    // last pull failed, surfaced on the receiver row. NULL after a clean pull.
    "ALTER TABLE channel_webhooks ADD COLUMN last_pull_error TEXT",
    // Companion memory consent (WP4): 'connected' | 'birthed' | NULL. Whether
    // this workspace has agreed that Candi may keep a memory on this machine —
    // 'connected' = the operator adopted a brain that was already on disk,
    // 'birthed' = they asked for a fresh one, NULL = never asked or skipped.
    // Skipping stamps NOTHING, so the column stays null and the dock runs
    // memoryless (app/_lib/companion-brain.ts owns the rule, including the
    // implicit-consent arm for installs that already have episodes). A
    // per-workspace scalar in the default_locale / onboarding_state shape rather
    // than a new table: the value is one word per tenant, and this repo has no
    // key-value settings store to put it in.
    "ALTER TABLE workspaces ADD COLUMN companion_brain_consent TEXT",
    // The address candidates are told to write to for a human review (owner ruling Q7,
    // docs/product/oss-1.0-cut.md). Nullable, additive, never backfilled: NULL means the
    // team has named none, and the candidate copy then says to contact the hiring team
    // without promising a reply reaches anyone (C6, an in-app reply door, is out of 1.0).
    "ALTER TABLE workspaces ADD COLUMN review_contact_email TEXT",
    // ONE THREAD (JD → assignment): the job this assignment was cut for, i.e.
    // `jd-<slug>` for the JD the recruiter picked in DevNeedForm. Until now the pick
    // survived ONLY as `need_json.jdSlug` — a value inside an opaque blob that no
    // query could join on — so the Jobs surface could not tell that a role had a work
    // sample at all, and nothing downstream (voice screen, scoring) could travel back
    // from the assignment to the opening it belongs to.
    //
    // Nullable BY CONTRACT, and the NULL is load-bearing rather than a gap: the
    // JD → Job ingest is best-effort (docs/features/jobs/README.md — `jobIngested:
    // false`), so a saved JD does not always have a `jd-<slug>` row. Writing the id
    // anyway would mint a dangling reference that reads exactly like a real link;
    // resolveCaseJobId (db/devcase.ts) therefore verifies the row EXISTS and leaves
    // the column NULL when it does not. The case still knows its JD (need_json.jdSlug,
    // surfaced as DevCaseRecord.jdSlug), and the UI says "picked, not sourced" instead
    // of showing a link that goes nowhere.
    //
    // dev_postings deliberately does NOT get a copy: a posting is a child of exactly
    // one case (`case_id`) and every consumer already resolves the case from it
    // (getPostingByToken → getDevCase), so a second column would be a denormalized
    // duplicate with its own way to drift.
    "ALTER TABLE dev_cases ADD COLUMN job_id TEXT",
    // ONE THREAD (assignment → board): which dev case, and which submission, a
    // pipeline entry came out of.
    //
    // Both facts USED to be encoded in the ids themselves — `jobId: "dc-<caseId>"`
    // and `candidateId: "ds-<submissionId>"` minted by devcase-run — and that is
    // precisely the defect: an id that has to carry a second meaning cannot also be
    // the real job / the real person, so a candidate who came in through the JD's
    // own opening existed TWICE on the board, and Matrix/Match could not rank the
    // synthetic half (no `profiles` row behind a "ds-" id). Moving the two links
    // into their own columns frees `job_id`/`candidate_id` to hold the identities
    // the rest of the app already uses, WITHOUT losing what the prefixes encoded.
    //
    // Nullable, and NULL is the overwhelming majority: every entry that did not come
    // from an assignment carries neither. A legacy "dc-"/"ds-" entry also carries
    // neither — devcase-identity.ts falls back to parsing the prefix for exactly
    // those rows, so nothing written before this change stops resolving.
    "ALTER TABLE pipeline_entries ADD COLUMN dev_case_id TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN dev_submission_id TEXT",
    // App-master repo scan: an honest outcome instead of a bare "failed"/"complete".
    // error_code names WHICH failure (git missing, offline refusal, clone timeout,
    // cancelled, engine fault) so the panel can say it in the reader's language;
    // fallback_reason names the class of agent failure behind a dossier that
    // completed on the heuristic floor. Both NULL for every row written before
    // this, and NULL reads as "no claim" on both — never as a green one.
    "ALTER TABLE repo_scans ADD COLUMN error_code TEXT",
    "ALTER TABLE repo_scans ADD COLUMN fallback_reason TEXT",
    // …and the class that reason collapses to. Two columns rather than one
    // because they have different audiences: the reason is an English diagnostic
    // for the server log (it can quote provider output), the class is the closed
    // vocabulary the panel renders in the reader's language.
    "ALTER TABLE repo_scans ADD COLUMN fallback_class TEXT",
    // Provider failover on a voice screen: WHICH provider the call was originally
    // asked to serve, when /api/interview/connect had to fall back to the other one.
    // `provider` is overwritten in place with whoever actually served (cost
    // attribution and the completion ledger both read it), so before this column the
    // requested provider survived ONLY as a console.warn on the server — the
    // recruiter looking at a call whose cost came from the wrong provider had no way
    // to learn that the one they picked was down. NULL on every row where nothing
    // fell back, which is the overwhelming majority, and never a fabricated
    // "same as provider".
    "ALTER TABLE interview_sessions ADD COLUMN failover_from TEXT",
    // How many times this link was CONNECTED. /complete already distinguishes
    // attempts when it bills (a 'failed' session stays reconnectable by design, and
    // the later of started_at/updated_at is when the CURRENT attempt began) — but
    // that reasoning lived entirely inside one billing expression and left no trace,
    // so a session billed for one attempt of three read exactly like a clean
    // first-time call. NOT NULL DEFAULT 1: a legacy row, and a row that has not
    // connected yet, both read as the ordinary single-attempt session rather than as
    // a fabricated zero.
    "ALTER TABLE interview_sessions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 1",
    // The interview DIRECTOR (spark ai-interview-parity; docs/features/interviews/
    // README.md "Director"). agenda_json is the block list the director steers by, built
    // at connect for both providers so they stop running different kits; the two
    // recording columns carry the SEPARATE audio consent and the per-attempt file
    // records (with their deletion trail). All NULL on every existing row.
    "ALTER TABLE interview_sessions ADD COLUMN agenda_json TEXT",
    "ALTER TABLE interview_sessions ADD COLUMN recording_consent_at TEXT",
    "ALTER TABLE interview_sessions ADD COLUMN recordings_json TEXT",
    // Liveness for a DIRECTED call. updated_at is stamped at connect and read as the
    // current attempt's start (the minutes debit, the director's clock), so it cannot be
    // refreshed mid-call — and a directed call runs up to the agenda's hard cap + 2 min
    // (38 min on a 30-min booking), past LIVE_INTERVIEW_RECENCY_MIN. Without a separate
    // activity stamp a second tab could open the same link mid-call.
    "ALTER TABLE interview_sessions ADD COLUMN last_activity_at TEXT",
    // The kit VERSION this link was minted from (interview_kits.id). Pinned at mint so a
    // recruiter editing the job's kit cannot change what a candidate who already holds a
    // link will be asked — candidates in one round stay comparable. NULL on every link
    // minted before kits existed, and on every job that has no kit.
    "ALTER TABLE interview_sessions ADD COLUMN kit_id TEXT",
    "ALTER TABLE interview_sessions ADD COLUMN human_requested_at TEXT",
    // The candidate's own opt-out timestamp on an outreach_state row that predates it.
    // It has to live in THIS loop rather than the one beside the pipeline_entries
    // ALTERs: outreach_state is CREATEd further down the file, and migrateExec re-throws
    // a missing table (addColumns refuses to ALTER a table that is not there), so an
    // earlier ALTER would hard-fail every fresh boot.
    "ALTER TABLE outreach_state ADD COLUMN candidate_halt_at TEXT",
    // The seeker's LAST-SEEN anchor on their own feed (docs/features/jobseeker/README.md,
    // "Feed, fit dialog, sources UI"): ONE durable anchor per profile, carrying the
    // ordering TUPLE the feed already pages by — (first_seen_at, id) — so "new since your
    // last visit" is DERIVED by one comparison instead of a counter somebody has to keep
    // correct. NULL on every existing row and on a seeker who has never had a settled
    // feed load, which is the quiet first-run state: no badge, no divider.
    "ALTER TABLE jobseeker_profiles ADD COLUMN feed_seen_at TEXT",
    "ALTER TABLE jobseeker_profiles ADD COLUMN feed_seen_id TEXT",
    // WHEN the seeker applied, which the status alone could never say: `applied` is a
    // status, and the card was showing the CRAWLER's last_seen_at beside it — the date
    // the board was re-read, not the date the seeker acted. NULL for every row that is
    // not applied (and for rows applied before this column existed: unknown, never a
    // fabricated date).
    "ALTER TABLE jobseeker_postings ADD COLUMN applied_at TEXT",
    // HOW a billing alert ended — 'fixed' | 'dismissed' (app/_lib/billing/alerts.ts).
    // A resolution with no kind cannot tell a real fix from noise. Nullable, no default:
    // open rows and rows closed before this column existed read NULL ("not recorded").
    "ALTER TABLE billing_alerts ADD COLUMN resolution TEXT",
    // sha256 of the per-attempt dev-case session key (devcase-session-auth.ts). NULL on
    // pre-key rows, which keep the apply-token rule. Never the raw key.
    "ALTER TABLE dev_sessions ADD COLUMN key_hash TEXT",
    "ALTER TABLE pipeline_entries ADD COLUMN applicant_key TEXT",
    // What a recruiter's advance/pass was decided AGAINST (decisionBrief.ts): JSON
    // {score, openWarns, acknowledged, decidedAt}. NULL on hold/clear and on every
    // decision recorded before the column existed (unknown, never fabricated).
    "ALTER TABLE analyses ADD COLUMN decision_basis TEXT",
    // The lifecycle runner's last step as a closed code + integer facts + coded warnings
    // (devcase-stage-outcome.ts), beside the English `detail` it keeps writing. NULL on
    // every row written before the column existed and on rows a human door last wrote;
    // the row then renders `detail` exactly as before.
    "ALTER TABLE dev_lifecycle ADD COLUMN outcome_json TEXT",
    // When the candidate CHOSE `locale` (db/pipeline-locale.ts); NULL = inferred/apply-time.
    "ALTER TABLE pipeline_entries ADD COLUMN locale_chosen_at TEXT",
    // A gig's research brief (gigs/research.ts, docs/features/gigs/README.md "Research"):
    // the links its listing named, what reading them found, and the readable Markdown,
    // as one GigBrief JSON; brief_at is when it was written. NULL on every row until the
    // gig is researched - "not researched", never an empty brief.
    "ALTER TABLE gigs ADD COLUMN brief_json TEXT",
    "ALTER TABLE gigs ADD COLUMN brief_at TEXT",
    // A gig's own folder on disk (gigs/workdir.ts) and the Personas project rooted there
    // (gigs/project.ts, docs/features/gigs/README.md "Workspaces and projects"). NULL until
    // the workspace is first prepared; the project id stays NULL while Personas is unpaired,
    // unreachable or predates the project route.
    "ALTER TABLE gigs ADD COLUMN workdir TEXT",
    "ALTER TABLE gigs ADD COLUMN personas_project_id TEXT",
    // The brief challenge a gig was withdrawn FOR (gigs/withdraw-reasons.ts): JSON
    // {challenge, index, at}. NULL on every other gig, on a withdraw that named no
    // challenge, and on every row withdrawn before the column existed (unknown).
    "ALTER TABLE gigs ADD COLUMN withdraw_reason_json TEXT",
    // The gig's HTML report (gigs/gig-report.ts): JSON GigReport {path, stage, status, source,
    // fallbackReason, costUsd, generatedAt}. NULL until the first report is written.
    "ALTER TABLE gigs ADD COLUMN report_json TEXT",
    // A proposal-track gig's client proposal (gigs/proposal/**): JSON GigProposal {path,
    // status, source, model, fallbackReason, costUsd, generatedAt, planId, message,
    // questions, artifacts}. NULL until the first proposal is written.
    "ALTER TABLE gigs ADD COLUMN proposal_json TEXT",
    // The listing's state as its source last reported it (gigs/freshness.ts): JSON
    // GigSourceState {state, detail, bidCount, checkedAt}; freshness_checked_at is the same
    // checkedAt as a plain column, so the checker reads oldest-first on an index-free sort.
    // NULL on every row until a freshness check reads it - "not checked", never "open".
    "ALTER TABLE gigs ADD COLUMN source_state_json TEXT",
    "ALTER TABLE gigs ADD COLUMN freshness_checked_at TEXT",
    // One persona per gig (gig-mastery S2): the gig a specialist was hired FOR. NULL on the
    // niche specialists hired before, which serve many gigs until they are retired.
    "ALTER TABLE gig_specialists ADD COLUMN gig_id TEXT",
  ]) {
    // Use the same loud-fail migrator as the loop above: a bare `catch {}` here
    // swallowed real failures (corruption, I/O, lock contention) and booted a
    // structurally-broken DB — the exact "why is everything empty" trap migrateExec
    // was written to prevent. It skips a column that is already there by probing for it.
    migrateExec(sql);
  }
  // applicant-key.ts: one filing per (team, job, key); NULL (legacy, erased) never collides.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_applicant_key ON pipeline_entries (workspace_id, job_id, applicant_key) WHERE applicant_key IS NOT NULL`);
  // The public skill-profile verify/view resolves a presented token by its CSPRNG
  // access_token (new credentials); index it like the other single-row token lookups.
  // Created AFTER the ALTER loop above so a legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_profiles_access_token ON skill_profiles (access_token)`);
  // The candidate opt-out gate runs on EVERY outreach send and asks one question of this
  // table: "is any row here a halt?". A PARTIAL index over just those rows keeps that a
  // probe of the (usually tiny) opted-out set rather than a scan of one row per contacted
  // candidate. Created AFTER the ALTER loop above so a legacy DB already holds the column.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_outreach_candidate_halt ON outreach_state (candidate_halt_at) WHERE candidate_halt_at IS NOT NULL`
  );
  // Content-addressed identity lookups: History grouping (newest per cv_hash+jd),
  // cross-job linkage (same cv_hash, other JDs), and the label-collision probe all
  // filter analyses by (workspace_id, cv_hash). Created AFTER the ALTER loop so a
  // legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_analyses_cv_hash ON analyses (workspace_id, cv_hash)`);
  // Profile ↔ CV staleness: profileStaleness joins profiles to analyses on
  // (workspace_id, source_cv_hash) to find a newer same-CV analysis. Created AFTER
  // the ALTER loop so a legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_profiles_source_cv_hash ON profiles (workspace_id, source_cv_hash)`);
  // ONE THREAD: "which assignments were cut for this job?" is a per-team lookup keyed
  // exactly like every other dev-case enumeration (workspace first). Created AFTER the
  // ALTER loop so a legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_dev_cases_job ON dev_cases (workspace_id, job_id)`);
  // ONE THREAD: "which board entries came out of this assignment?" — the reverse of
  // the link promote writes, and the read the case detail needs. Created AFTER the
  // ALTER loop so a legacy DB already holds the column.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_dev_case ON pipeline_entries (workspace_id, dev_case_id)`);
  // ANALYTICS WINDOW SCANS. Every query in pipelineAnalytics is the same shape —
  // `WHERE created_at >= ? AND <notSim> AND workspace_id = ?` over pipeline_entries
  // (the cohort rows) and pipeline_events (KO discards, momentum, the kind counts,
  // the hold resolution probe). The two tables carried a workspace-only index and a
  // `created_at DESC` index, and SQLite picks ONE per table: either it seeks by tenant
  // and then filters every row that tenant ever wrote by date, or it seeks by date
  // across every tenant. A composite in the query's own order lets one seek do both.
  // Workspace FIRST because it is the equality predicate — a range column ahead of an
  // equality column ends the usable prefix at the range.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_entries_ws_created ON pipeline_entries (workspace_id, created_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_events_ws_created ON pipeline_events (workspace_id, created_at)`);
  // Per-entry event lookups (scoredAtByEntryIds on every 30s board poll, the per-entry
  // timeline, the rejected-lane subselect) filter on entry_id, which no index covered.
  // Additive: no column change, nothing rewritten.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pipeline_events_entry ON pipeline_events (entry_id)`);
  // Atomic dedup: a (posting, candidate, repo) triple is unique, so two
  // concurrent submits can't both INSERT (double-click / webhook retry storm).
  // Guarded: a legacy DB may already hold duplicate triples that block the
  // index — in that case we leave the rows and fall back to app-level coalescing.
  migrateUniqueIndex(
    "idx_dev_submissions_dedup",
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_dev_submissions_dedup
       ON dev_submissions (posting_id, candidate_ref, repo_ref)`
  );
  // Publish idempotency (bug-ui-scan-2026-07-09 (dev-case-authoring-publishing #4)):
  // at most ONE OPEN posting per (workspace, case, channel). The partial UNIQUE index
  // turns createPosting's INSERT ... ON CONFLICT DO NOTHING into a hard guarantee, so a
  // concurrent / multi-tab / reload re-publish can't mint a second live apply token for
  // one case and split its submissions across two tokens. A CLOSED posting is outside
  // the index, so a deliberate re-publish after closing still mints a fresh posting.
  // Guarded like the submissions index — a legacy DB with duplicate OPEN postings keeps
  // the app-level reuse (createPosting's read-then-insert) instead of the index.
  migrateUniqueIndex(
    "uq_dev_postings_open",
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_dev_postings_open
       ON dev_postings (workspace_id, case_id, channel) WHERE status = 'open'`
  );
  // Usage-ledger replay guard: one row per (sidecar file, line), so re-folding a
  // sidecar the best-effort cleanup failed to delete inserts nothing instead of
  // doubling the deployment's recorded spend (db/llm.ts ingestLlmUsageLog turns
  // this into `INSERT OR IGNORE` + a counted skip). Guarded like the indexes above
  // even though it cannot realistically fail: every pre-existing row has
  // ingest_key NULL, and SQLite treats NULLs as distinct under a UNIQUE index, so
  // legacy data can never block it — if some future writer does collide, the app
  // must keep booting and the operator must be TOLD, not silently handed a
  // half-migrated DB.
  migrateUniqueIndex(
    "uq_llm_usage_ingest_key",
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_llm_usage_ingest_key ON llm_usage (ingest_key)`
  );
  // Atomic task dedup across connections (the scheduler ticks on its own connection
  // and an external cron can hit /api/automation/run): a partial UNIQUE index forbids
  // two ACTIVE rows sharing a dedupe_key, turning startTask's app-level read-then-write
  // into a hard guarantee. Guarded like the submissions index — a legacy DB with
  // active duplicates keeps the app-level coalescing instead.
  // Tenant (P1): the dedup uniqueness is PER-TEAM — two teams may legitimately have an
  // active task with the same dedupe_key (e.g. "screen entry X"). Widen the DB guarantee
  // to (workspace_id, dedupe_key) to match getActiveTaskByDedupe's app-level scope; the
  // NEW name keeps this idempotent across boots (drop the legacy dedupe_key-only index).
  // Single-tenant-identical: workspace_id is the constant 'workspace', so uniqueness
  // still reduces to dedupe_key within the one team.
  migrateUniqueIndex(
    "uq_tasks_active_dedupe_ws",
    `DROP INDEX IF EXISTS uq_tasks_active_dedupe`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_active_dedupe_ws
       ON tasks (workspace_id, dedupe_key) WHERE status IN ('queued','running')`
  );
  // Recruiter feedback door: one row per in-product "Send feedback" submission
  // (message + optional reply email + the route it was sent from + the running
  // app version). Workspace-scoped like candidate_nps — a team's feedback feeds
  // that team's operator view, never another tenant's. Idempotent CREATE (no
  // ALTER migration needed): the table is new-in-full, so a legacy DB simply
  // gains it on boot (the jd_revisions / consent_events pattern).
  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message TEXT NOT NULL,
      email TEXT,
      route TEXT,
      app_version TEXT,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_ws ON feedback (workspace_id, created_at DESC);
  `);
  // Role-run ledger (db/role-runs.ts, ADR-0009): new-in-full tables, so a legacy DB simply
  // gains them on boot (the feedback / jd_revisions pattern). Defined here, not lazily in the
  // store, so the core-* schema gates see them.
  db.exec(`
    -- One run per (job, cycle). The cycle is a free string rather than an integer so
    -- a caller can key a run on something meaningful ("2026-q4-backfill") without a
    -- schema change; the default "1" covers the single-run-per-job case.
    CREATE TABLE IF NOT EXISTS role_runs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      job_id TEXT NOT NULL,
      cycle TEXT NOT NULL DEFAULT '1',
      status TEXT NOT NULL DEFAULT 'running',
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    -- UNIQUE, not an index for speed: "re-running a role forks a second ledger for it"
    -- is the defect this prevents. getOrCreateRoleRun reads through it.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_role_runs_job_cycle
      ON role_runs (workspace_id, job_id, cycle);

    -- APPEND-ONLY. There is no UPDATE anywhere in this module for this table, and no
    -- DELETE: an artifact is the record of what the run did at a moment, and a run
    -- whose history can be edited cannot be the evidence behind a sealed decision.
    -- Correcting a stage means appending a newer artifact for the same (kind, branch)
    -- and letting seq order them.
    CREATE TABLE IF NOT EXISTS role_run_stages (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL DEFAULT 'workspace',
      kind TEXT NOT NULL,
      branch_ref TEXT,
      seq INTEGER NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      produced_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_role_run_stages_run
      ON role_run_stages (workspace_id, run_id, seq);
    CREATE INDEX IF NOT EXISTS idx_role_run_stages_branch
      ON role_run_stages (workspace_id, run_id, branch_ref, seq);
  `);
  // Durable webhook idempotency (db/webhook-claims.ts): one row per claimed delivery on
  // the inbound receiver, the pull pass, the edge drain and the agent-report route, so a
  // replay after a restart is absorbed instead of re-filing. `key` is sha256(composed
  // key) hex — NEVER the key itself, which embeds a raw capability token. `state` is
  // 'inflight' under a lease or 'done' under the done-horizon; `expires_at` (epoch ms)
  // is when either becomes re-claimable, and the store's lazy sweep deletes expired
  // rows. Tenancy-EXEMPT: a globally-unique delivery digest (see tenancy.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_claims (
      key TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK(state IN ('inflight','done')),
      expires_at INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_claims_expires ON webhook_claims (expires_at);
  `);
  // Usage journal (db/billing.ts, docs/features/billing/README.md): ONE row per meter
  // debit, written by recordMeterUsage in the same transaction as the billing_usage
  // counter it explains — qty, its included/credits split, and the cause (source_kind +
  // an opaque source_ref id). Write-only evidence: no gate or charge reads it. Org-keyed
  // like every billing table (tenancy-exempt billing block, exported with the org).
  // New-in-full, so a legacy DB simply gains it on boot.
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_usage_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      org_id TEXT NOT NULL DEFAULT 'org-default',
      meter TEXT NOT NULL,
      period TEXT NOT NULL,
      qty INTEGER NOT NULL,
      from_included INTEGER NOT NULL,
      from_credits INTEGER NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT,
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_billing_usage_journal_org ON billing_usage_journal (org_id, period);
  `);
  // Tenant foundation (P2): ensure the single default workspace row exists ('workspace'
  // matches DEFAULT_WORKSPACE in auth/session.ts and billing's id).
  db.prepare(`INSERT OR IGNORE INTO workspaces (id, name, created_at) VALUES (?, ?, ?)`).run("workspace", "Default workspace", new Date().toISOString());
  // Identity foundation (P0): the default organization the single workspace (team)
  // belongs to. The deployed tenant is Česká spořitelna (matches the ČS job/
  // candidate seed). Backfill the default workspace's org_id + type once
  // (idempotent — only touches rows the migration left NULL).
  db.prepare(`INSERT OR IGNORE INTO organizations (id, name, domain, created_at) VALUES (?, ?, ?, ?)`).run(
    "org-default",
    "Česká spořitelna",
    "csas.cz",
    new Date().toISOString(),
  );
  db.prepare(`UPDATE workspaces SET org_id = 'org-default' WHERE org_id IS NULL`).run();
  db.prepare(`UPDATE workspaces SET type = 'team' WHERE type IS NULL`).run();
  // The per-tenant scan indexes. Every statement is `IF NOT EXISTS`, so "already exists"
  // is the ONE error SQLite cannot raise here — which is what made the single bare
  // `catch { /* index already exists */ }` that used to wrap the original nine a pure
  // loss: it named an impossible error, absorbed the possible ones (lock contention, I/O,
  // a name collision with a real table) and, because one try covered the whole block,
  // ABORTED every index after the failing one. A tenant read then scanned the whole table
  // for the life of the deployment with nothing logged. migrateExec tolerates only the
  // benign re-run and is loud about the rest, per statement.
  //
  // The last four close the Phase-1 tenancy ALTER gap: interview_sessions, campaign_packs,
  // tasks and skill_profiles gained workspace_id without a matching idx_*_workspace, so
  // interviewedForJob / campaign pack get / task poll still table-scanned.
  for (const sql of [
    `CREATE INDEX IF NOT EXISTS idx_analyses_workspace ON analyses (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_profiles_workspace ON profiles (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_jds_workspace ON jds (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_jd_revisions_workspace ON jd_revisions (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_workspace ON jobs (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pipeline_events_workspace ON pipeline_events (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_consent_events_workspace ON consent_events (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_channel_webhooks_workspace ON channel_webhooks (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dev_outbox_workspace ON dev_outbox (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_dev_outbox_message_id ON dev_outbox (message_id)`,
    `CREATE INDEX IF NOT EXISTS idx_interview_sessions_workspace ON interview_sessions (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_campaign_packs_workspace ON campaign_packs (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks (workspace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_skill_profiles_workspace ON skill_profiles (workspace_id)`,
  ]) {
    migrateExec(sql);
  }
  // SEED ORDER — why the fixtures land HERE, between the DDL and the heals below.
  // Seeding needs the schema COMPLETE (every CREATE TABLE, every ALTER-added column and
  // every index above), and it must run BEFORE the PK-widening rebuilds and the
  // workspace_id/org_id backfills that follow, because those are written as heals over
  // "whatever rows exist": a rebuild copies the seeded rows across with the rest, and a
  // backfill catches a seeded row that did not stamp its tenant column — which is exactly
  // what makes those backfills order-independent rather than a second place seeders have
  // to remember. Move seeding after them and a fixture row that misses a column stays
  // NULL until the NEXT boot, which is the shape "why is one demo candidate invisible"
  // takes. Pinned by core-boot-tail.test.ts.
  //
  // The demo corpus no longer seeds by default (operator triage T1, 2026-10-22): a fresh
  // database boots with the structural bootstrap above (schema, default workspace/org)
  // and nothing else, and the first-run screen offers the demo, which then lands through
  // seedDemoCorpus() below — the SAME seeders in the SAME order, followed by the same
  // tenant backfill. KP_SEED_DEMO=1 keeps the old seeded-at-boot behaviour for machines
  // (Playwright, CI's keyless job, `npm run up -- --demo`); KP_EMPTY=1 still forces blank.
  // A database that already holds the seeded rows keeps them: nothing here deletes, and
  // the one-shot seeders are seed_marks-gated, so they never re-seed either way.
  if (fixtureSeedEnabled()) {
    runDemoSeeders(db);
  }
  migratePipelineStages(db); // remap any legacy 7-stage rows to the 5-stage model
  backfillDeclinedStatus(db); // split candidate declines out of overloaded `rejected`
  backfillIntakeEvents(db); // recover the role-intake history that predates intake_events

  backfillTenantScope(db); // after all seeders — see the function for why
  // Run one create-copy-drop-rename PK widening ATOMICALLY and RESUMABLY. SQLite can't
  // ALTER a PRIMARY KEY, so the three widenings below rebuild their table — and a rebuild
  // written as four bare statements is a boot wedge waiting to happen: a process killed
  // between the CREATE and the RENAME leaves an orphan `<t>_new` while the PRAGMA guard
  // still reads "not yet widened", so the next boot re-enters the block, the bare
  // `CREATE TABLE <t>_new` throws "table already exists", and — because this path does NOT
  // go through migrateExec — nothing catches it: ensureDb() throws and the app will not
  // start until an operator drops the orphan by hand. Two guards fix that: drop any orphan
  // scratch table first, and run the swap inside a transaction so it commits or rolls back
  // whole. Uses db.transaction rather than a raw `BEGIN;/COMMIT;` inside exec (the
  // group-eval.ts idiom) because a raw BEGIN in an exec that throws mid-statement leaves
  // the transaction OPEN on the connection, corrupting every later step of this function.
  // Failures are NOT swallowed: an unwidened PK is a live cross-tenant correctness problem
  // and must stay as loud as migrateExec's own unexpected-error path.
  const rebuildTable = (scratch: string, ddl: string) => {
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS ${scratch};`);
      db.exec(ddl);
    })();
  };

  // ONE THREAD backfill (dev_cases.job_id): an assignment created before the column
  // existed carries its JD only inside need_json. Recover the link for every legacy row
  // whose picked JD actually HAS an ingested `jd-<slug>` job — and only those, so the
  // column keeps the contract its comment states: an id here resolves. A JD whose
  // best-effort ingest never ran stays NULL and reads as "picked, not sourced" rather
  // than as a dangling reference.
  //
  // Written in JS rather than one UPDATE…json_extract so the `jd-` prefix keeps coming
  // from jdJobId — the single owner of the JD↔Job identity contract (jd-limits.ts) —
  // instead of being hand-interpolated into SQL a second time. Bounded and idempotent:
  // only rows still missing the column are read, so this is a no-op on every boot after
  // the first, and it never overwrites a link a writer already made.
  const unlinkedCases = db
    .prepare(`SELECT id, need_json FROM dev_cases WHERE job_id IS NULL AND need_json IS NOT NULL`)
    .all() as { id: string; need_json: string }[];
  if (unlinkedCases.length > 0) {
    const jobExists = db.prepare(`SELECT 1 FROM jobs WHERE id = ?`);
    const linkCase = db.prepare(`UPDATE dev_cases SET job_id = ? WHERE id = ? AND job_id IS NULL`);
    for (const row of unlinkedCases) {
      const need = safeRowParse<{ jdSlug?: unknown }>(row.need_json, "devCase.need.backfill", row.id);
      const slug = typeof need?.jdSlug === "string" ? need.jdSlug.trim() : "";
      if (!slug) continue;
      const jobId = jdJobId(slug);
      if (!jobExists.get(jobId)) continue;
      linkCase.run(jobId, row.id);
    }
  }
  // job_ingests: a pre-P1 table (single content_hash PK, no workspace_id) is a
  // rebuildable dedup cache that simply re-populates on the next ingest — drop it and
  // recreate it under the composite PK. Guarded by the absence of the workspace_id
  // column so it runs exactly once (moved here from job-ingest.ts's private
  // connection, where it ran on that module's first call instead of at boot).
  const ingestCols = db.prepare(`PRAGMA table_info(job_ingests)`).all() as { name: string }[];
  if (ingestCols.length > 0 && !ingestCols.some((c) => c.name === "workspace_id")) {
    db.exec(`DROP TABLE job_ingests; ${JOB_INGESTS_DDL}`);
  }
  // channel_spend: widen the single-column PK to (channel, workspace_id) so each team
  // keeps its own per-channel spend. One-time rebuild (SQLite can't alter a PK); guarded
  // by the absence of the workspace_id column so it runs exactly once.
  const spendCols = db.prepare(`PRAGMA table_info(channel_spend)`).all() as { name: string }[];
  if (!spendCols.some((c) => c.name === "workspace_id")) {
    rebuildTable(
      "channel_spend_new",
      `CREATE TABLE channel_spend_new (
         channel TEXT NOT NULL,
         amount_czk REAL NOT NULL,
         updated_at TEXT NOT NULL,
         workspace_id TEXT NOT NULL DEFAULT 'workspace',
         PRIMARY KEY (channel, workspace_id)
       );
       INSERT INTO channel_spend_new (channel, amount_czk, updated_at, workspace_id)
         SELECT channel, amount_czk, updated_at, 'workspace' FROM channel_spend;
       DROP TABLE channel_spend;
       ALTER TABLE channel_spend_new RENAME TO channel_spend;`
    );
  }
  // Spend's own currency (markets.md), after the rebuild that would drop it. Unstamped = CZK.
  if (!spendCols.some((c) => c.name === "currency")) db.exec(`ALTER TABLE channel_spend ADD COLUMN currency TEXT`);
  db.prepare(`UPDATE channel_spend SET currency = 'CZK' WHERE currency IS NULL`).run();
  // analytics_targets: same additive migration as channel_spend — widen the single-column
  // PK to (metric, workspace_id) so each team keeps its own hiring goals (funnel conversion
  // targets, the time-to-hire goal, and the recruiter_hourly_czk rate that drives the
  // automation-ROI figure). One-time rebuild (SQLite can't alter a PK); guarded by the
  // absence of the workspace_id column so it runs exactly once. Existing rows keep working
  // for the default workspace.
  const targetCols = db.prepare(`PRAGMA table_info(analytics_targets)`).all() as { name: string }[];
  if (!targetCols.some((c) => c.name === "workspace_id")) {
    rebuildTable(
      "analytics_targets_new",
      `CREATE TABLE analytics_targets_new (
         metric TEXT NOT NULL,
         target_value REAL NOT NULL,
         updated_at TEXT NOT NULL,
         workspace_id TEXT NOT NULL DEFAULT 'workspace',
         PRIMARY KEY (metric, workspace_id)
       );
       INSERT INTO analytics_targets_new (metric, target_value, updated_at, workspace_id)
         SELECT metric, target_value, updated_at, 'workspace' FROM analytics_targets;
       DROP TABLE analytics_targets;
       ALTER TABLE analytics_targets_new RENAME TO analytics_targets;`
    );
  }
  // Org-scoped billing (org-plan Phase 3, data layer) — the org_id backfills the
  // ALTER loop above can't express:
  // 1) billing_state's legacy single row (id 'workspace') predates the column, so
  //    stamp it to the seeded org; one row per org is then enforced by the unique
  //    index (try/catch like uq_tasks: a hand-edited legacy DB with duplicates
  //    keeps booting, just without the constraint).
  db.prepare(`UPDATE billing_state SET org_id = 'org-default' WHERE org_id IS NULL`).run();
  migrateUniqueIndex(
    "uq_billing_state_org",
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_billing_state_org ON billing_state (org_id)`
  );
  // 2) billing_usage: widen the (meter, period) PK to (org_id, meter, period) so each
  //    org keeps its own monthly meter counters. One-time rebuild (SQLite can't alter
  //    a PK — the channel_spend/analytics_targets pattern); guarded by the absence of
  //    the org_id column so it runs exactly once. Existing counters belong to the
  //    single seeded org.
  const usageCols = db.prepare(`PRAGMA table_info(billing_usage)`).all() as { name: string }[];
  if (!usageCols.some((c) => c.name === "org_id")) {
    rebuildTable(
      "billing_usage_new",
      `CREATE TABLE billing_usage_new (
         org_id TEXT NOT NULL DEFAULT 'org-default',
         meter TEXT NOT NULL,
         period TEXT NOT NULL,
         qty INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (org_id, meter, period)
       );
       INSERT INTO billing_usage_new (org_id, meter, period, qty)
         SELECT 'org-default', meter, period, qty FROM billing_usage;
       DROP TABLE billing_usage;
       ALTER TABLE billing_usage_new RENAME TO billing_usage;`
    );
  }
  // campaign_packs -> (job_id, lang, workspace_id), guarded by the PK SHAPE (workspace_id
  // already exists, so a column guard never fires); narrowCampaignPacksKey is the way back.
  widenCampaignPacksKey(db);
  // jobseeker_ui_state: widen the kind CHECK for the role research and the GitHub read.
  // SQLite cannot alter a CHECK, so a table whose stored DDL lacks the newest kind is
  // rebuilt once (rebuildTable: orphan scratch dropped first, one transaction) - guarded by
  // its own stored DDL, so it runs exactly once and never on a fresh database.
  const uiStateSql =
    (db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobseeker_ui_state'`).get() as { sql: string } | undefined)?.sql ?? "";
  if (uiStateSql && !uiStateSql.includes("'github'")) {
    rebuildTable(
      "jobseeker_ui_state_new",
      `CREATE TABLE jobseeker_ui_state_new (
         workspace_id TEXT NOT NULL,
         profile_id TEXT NOT NULL,
         kind TEXT NOT NULL CHECK(kind IN (${JOBSEEKER_UI_STATE_KINDS_SQL})),
         key TEXT NOT NULL,
         value_json TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         PRIMARY KEY (workspace_id, profile_id, kind, key)
       );
       INSERT INTO jobseeker_ui_state_new (workspace_id, profile_id, kind, key, value_json, updated_at)
         SELECT workspace_id, profile_id, kind, key, value_json, updated_at FROM jobseeker_ui_state;
       DROP TABLE jobseeker_ui_state;
       ALTER TABLE jobseeker_ui_state_new RENAME TO jobseeker_ui_state;
       CREATE INDEX IF NOT EXISTS idx_jobseeker_ui_state_recent ON jobseeker_ui_state (workspace_id, profile_id, kind, updated_at DESC);`
    );
  }
  // Null-contract heal: `approval_detail` is nullable and "no detail" is NULL (its
  // sibling approval_kind clears to NULL), but earlier clear/insert paths wrote '',
  // so a "cleared" detail read back as "" on some rows and NULL on others. Now that
  // every writer uses NULL, fold the legacy empty strings to NULL so consumers see
  // one canonical "no detail". Idempotent (a no-op once healed; new rows never write '').
  db.prepare(`UPDATE pipeline_entries SET approval_detail = NULL WHERE approval_detail = ''`).run();
  // Dispatch cards filed before placeAgentOnBoard set population read as 'human'.
  db.prepare(
    `UPDATE pipeline_entries SET population = 'agent'
      WHERE source_channel = 'agent-bridge' AND candidate_id LIKE 'agent-%' AND ${notAgentSql()}`
  ).run();
  backfillOrgLocaleAuthority(db); // after the org_id link and every seeder
  // Self-defending tenancy guard: if KP_MULTI_WORKSPACE is enabled, REFUSE to boot
  // with any unscoped per-tenant table (machine-checked against the canonical
  // manifest in tenancy.ts) rather than silently serving cross-tenant data. The
  // env flag is documented as the "flip me to enable" switch; this turns flipping
  // it on an incompletely-scoped DB into a loud, actionable failure instead of a
  // silent PII breach. No-op in the default single-tenant lock.
  assertTenancyReady(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => (r as { name: string }).name),
    multiWorkspaceEnabled(),
  );
  // __kpDb is assigned BEFORE the tail so the ensureDb() inside prunePromptCache()
  // short-circuits instead of re-entering this initializer.
  _dbHolder.__kpDb = db;
  runBootMaintenance(db);
  return db;
}

// The fixture seeders, in the one order they are allowed to run (SEED ORDER, in ensureDb).
// Shared by the opt-in boot path and the on-demand seedDemoCorpus(), so the two can never
// drift into seeding different corpora.
function runDemoSeeders(db: Database.Database): void {
  seedExampleJd(db);
  seedOrgMembers(db);
  seedJobs(db);
  seedCandidates(db);
  seedAnalyses(db);
  seedPipeline(db);
  seedInterviewScorecards(db); // completed demo interviews: the scorecard arm of kpi:reasons
  seedBenchmarkTeam(db); // a 2nd org team so the Phase-2 org benchmark (org_id-join) has cross-team data
  // A fixture-seeded tenant is an ESTABLISHED demo environment, not a first
  // run — mark it onboarded so the setup wizard doesn't ambush it. COALESCE keeps
  // a real recorded state; a blank boot never gets here, so its tenant stays NULL
  // and the wizard fires.
  db.prepare(`UPDATE workspaces SET onboarding_state = COALESCE(onboarding_state, 'completed') WHERE id = 'workspace'`).run();
}

// Tenant-column heals over "whatever rows exist". Runs at boot AFTER the seeders, and again
// at the end of seedDemoCorpus(), which is what keeps a seeded row from ever sitting with a
// NULL workspace_id: a seeder that did not stamp the column is caught here, in either path.
// Every statement only touches NULL rows, so a second run is a no-op.
function backfillTenantScope(db: Database.Database): void {
  // Tenant scope (P2): backfill ANY analyses row missing a workspace_id (legacy
  // rows AND freshly-seeded ones) to the default workspace. After all seeders (here and in
  // seedDemoCorpus) so it's order-independent — a seeded row that didn't stamp the column is caught.
  db.prepare(`UPDATE analyses SET workspace_id = ? WHERE workspace_id IS NULL`).run("workspace");
  db.prepare(`UPDATE profiles SET workspace_id = ? WHERE workspace_id IS NULL`).run("workspace");
  db.prepare(`UPDATE jds SET workspace_id = ? WHERE workspace_id IS NULL`).run("workspace");
  db.prepare(`UPDATE jd_revisions SET workspace_id = ? WHERE workspace_id IS NULL`).run("workspace");
  // Jobs: authored openings (a status was set) belong to the default team; seeded
  // corpus jobs (NULL status) stay workspace_id NULL = the shared reference corpus.
  db.prepare(`UPDATE jobs SET workspace_id = 'workspace' WHERE workspace_id IS NULL AND status IS NOT NULL`).run();
  // Unit-less bands predate markets or are the Czech seed: CZK/month (markets.md).
  db.prepare(`UPDATE jobs SET band_currency = 'CZK', band_period = 'month' WHERE band_currency IS NULL AND salary_min IS NOT NULL`).run();
  // Pipeline audit trails: backfill each row's workspace from its linked entry (an
  // entry-less event, e.g. ko_declined, falls back to the default workspace).
  db.prepare(
    `UPDATE pipeline_events SET workspace_id = COALESCE((SELECT pe.workspace_id FROM pipeline_entries pe WHERE pe.id = pipeline_events.entry_id), 'workspace') WHERE workspace_id IS NULL`
  ).run();
  db.prepare(
    `UPDATE consent_events SET workspace_id = COALESCE((SELECT pe.workspace_id FROM pipeline_entries pe WHERE pe.id = consent_events.entry_id), 'workspace') WHERE workspace_id IS NULL`
  ).run();
  // Channels: inbound webhooks belong to the team that minted them (default). The comms
  // outbox derives each message's workspace from its referenced entry (ref = entry id),
  // falling back to the default for entry-less/system messages.
  db.prepare(`UPDATE channel_webhooks SET workspace_id = 'workspace' WHERE workspace_id IS NULL`).run();
  db.prepare(
    `UPDATE dev_outbox SET workspace_id = COALESCE((SELECT pe.workspace_id FROM pipeline_entries pe WHERE pe.id = dev_outbox.ref), 'workspace') WHERE workspace_id IS NULL`
  ).run();
}

/**
 * Seed the demo corpus ON DEMAND — the "Explore with demo data" half of the first-run
 * choice (db/demo-seed.ts, POST /api/setup/demo). The same fixture seeders the opt-in
 * boot path runs, in the same order, then the same tenant backfill, all inside ONE
 * IMMEDIATE transaction so a concurrent writer can neither interleave with it nor see a
 * half-seeded board. Idempotent: every one-shot seeder is seed_marks-gated and the two
 * upserting ones only touch rows the product has never written, so a second call adds
 * nothing. Safe on a database that already holds the structural rows (that is every
 * database: ensureDb() creates them). Synchronous — no await inside the transaction.
 */
export function seedDemoCorpus(db: Database.Database = ensureDb()): void {
  db.transaction(() => {
    runDemoSeeders(db);
    backfillTenantScope(db);
  }).immediate();
}

/** The minimum a boot-tail needs from a connection — narrowed so the failure paths below
 *  can be exercised with a pragma that throws on demand (no real database does that
 *  deterministically). */
type BootMaintenanceDb = { pragma: (source: string) => unknown };

/**
 * The boot TAIL: the housekeeping steps that run once the schema is ready.
 *
 * Each is deliberately best-effort. A failure must be logged and survived, never allowed
 * to wedge a boot that would otherwise serve. That "best-effort" is a decision, not an
 * accident, which is why it is a named, tested seam rather than bare try/catch at the
 * end of a 900-line initializer (`core-boot-tail.test.ts`).
 *
 * 1. Prune expired (and, once their TTL lapses, superseded-PROMPT_VERSION) prompt-cache
 *    rows. lookupPromptCache only SKIPS expired rows — it never deletes them — so without
 *    this the gemini_cache table and its WAL grow unbounded for the life of a deployment.
 * 2. Checkpoint + TRUNCATE the WAL. Under synchronous=NORMAL the -wal/-shm sidecars
 *    accumulate committed pages until a checkpoint folds them back into the main file;
 *    nothing else forces one. TRUNCATE both checkpoints AND shrinks the -wal to zero.
 *    Every store opens the same kp.sqlite, so this one call bounds the shared WAL. A
 *    concurrent reader holding the WAL open is an ordinary, expected failure here.
 * 3. Sample getRowHealth(). The ledger counts unreadable JSON columns since boot; a
 *    non-zero total is the only boot-time signal that a restored dump has corrupt
 *    payload_json (otherwise it stays silent until a user opens that row). Zero is the
 *    ordinary case and must not add a log line.
 *
 * `prune` and `rowHealth` are injected only so a failing / non-zero sample can be
 * exercised; production always passes the real ones.
 */
export function runBootMaintenance(
  db: BootMaintenanceDb,
  prune: () => number = prunePromptCache,
  rowHealth: () => { ok: boolean; total: number; issues: RowIssue[] } = getRowHealth
): void {
  try {
    const pruned = prune();
    if (pruned > 0) console.log(`[db] pruned ${pruned} expired prompt-cache row(s) on boot`);
  } catch (error) {
    console.error("[db] prompt-cache boot prune failed", error);
  }
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch (error) {
    console.error("[db] boot WAL checkpoint failed", error);
  }
  try {
    const health = rowHealth();
    if (health.total > 0) {
      console.warn(`[db] row-health: ${health.total} unreadable column(s) since boot ${JSON.stringify(health.issues)}`);
    }
  } catch (error) {
    console.error("[db] row-health boot sample failed", error);
  }
}

// Drop a single example JD into the library on first init so the picker is
// not empty when a developer first opens the app. Idempotent: skipped on
// every subsequent boot.
const SEED_JD_SLUG = "example-ai-architect";
const SEED_JD_TITLE = "AI Architect / ML Engineer (part-time → core team) — K&P AI";
const SEED_JD_BODY = `Company: K&P AI s.r.o.
Role: AI Architect / ML Engineer (part-time → core team)
Location: Remote-friendly; Prague-based company
Employment: Part-time, ~10 hours/week; flexible start
Compensation: 10,000 CZK monthly initially + equity; progression to Head of AI

About the company
SaaS startup building AI tools that simplify data work and decision-making. Practical products addressing real problems — speed, clarity, usability over aesthetics. €250k+ investment, Web Summit selection. Core team of 5 spans web, product, marketing, development, and AI. A B2C AI architecture is already in place; you advance it further.

Key responsibilities
- Build on the existing B2C AI architecture
- Adapt and enhance the architecture for B2B use cases
- Refine B2C systems using production data
- Design and iterate AI pipelines (scoring, LLM, evaluation)
- Execute prompt engineering and improve output explainability
- Handle data tasks: scraping, structuring, validation
- Establish quality metrics and testing frameworks

Required skills
- AI / ML experience on real projects (not toy / coursework only)
- Understanding of AI architecture and end-to-end pipelines
- Python proficiency for data integration
- Foundation in embeddings, LLMs, and pipeline composition
- Product and business thinking
- Self-directed, ownership mindset
- Enjoyment of technical problem-solving

Nice to have
- Aspiration to lead AI / analytics teams in the future

Seniority: Mid-level to Senior
Growth path: potential advancement to Head of AI with team-building scope and international scaling.

Source: https://www.startupjobs.cz/nabidka/103717/ai-architect-ml-engineer-part-time-core-team`;

function seedExampleJd(db: Database.Database): void {
  const row = db.prepare(`SELECT 1 FROM jds WHERE slug = ?`).get(SEED_JD_SLUG);
  if (row) return;
  db.prepare(`INSERT INTO jds (slug, title, body, created_at) VALUES (?, ?, ?, ?)`).run(
    SEED_JD_SLUG,
    SEED_JD_TITLE,
    SEED_JD_BODY,
    new Date().toISOString()
  );
}

// Identity foundation (P0): seed the default org's team with the six Česká
// spořitelna members (was the mocked org-page roster). Raw SQL — the db.ts store
// helpers can't run here (they re-enter ensureDb mid-init). Empty-org guard so a
// later boot never re-creates a member an admin removed. No passwords: seeded
// users are identity+role only until an invite sets a credential (open dev already
// grants owner access, so no seeded login is needed).
function seedOrgMembers(db: Database.Database): void {
  if (seedAlreadyRan(db, "org-members")) return;
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM users WHERE org_id = 'org-default'`).get() as { n: number };
  if (adoptedExistingSeed(db, "org-members", n)) return;
  const members: { id: string; name: string; email: string; role: string; status: string }[] = [
    { id: "usr-seed-petra", name: "Petra Nováková", email: "petra.novakova@csas.cz", role: "owner", status: "active" },
    { id: "usr-seed-jan", name: "Jan Dvořák", email: "jan.dvorak@csas.cz", role: "admin", status: "active" },
    { id: "usr-seed-marketa", name: "Markéta Svobodová", email: "marketa.svobodova@csas.cz", role: "recruiter", status: "active" },
    { id: "usr-seed-tomas", name: "Tomáš Horák", email: "tomas.horak@csas.cz", role: "hiring_manager", status: "active" },
    { id: "usr-seed-lucie", name: "Lucie Marková", email: "lucie.markova@csas.cz", role: "recruiter", status: "invited" },
    { id: "usr-seed-david", name: "David Beneš", email: "david.benes@csas.cz", role: "viewer", status: "disabled" },
  ];
  const now = new Date().toISOString();
  const insUser = db.prepare(`INSERT OR IGNORE INTO users (id, org_id, email, name, status, created_at) VALUES (?, 'org-default', ?, ?, ?, ?)`);
  const insMem = db.prepare(`INSERT OR IGNORE INTO memberships (id, user_id, workspace_id, role, created_at) VALUES (?, ?, 'workspace', ?, ?)`);
  for (const m of members) {
    insUser.run(m.id, m.email, m.name, m.status, now);
    insMem.run(`mem-seed-${m.id}`, m.id, m.role, now);
  }
  markSeedRan(db, "org-members");
}

const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
function generateSlug(): string {
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += ALPHABET[randomInt(ALPHABET.length)];
  }
  return out;
}

/** Is this thrown error a SQLite UNIQUE / constraint violation? Classifies on
 *  the driver's structured `code` first (better-sqlite3's SqliteError carries
 *  `SQLITE_CONSTRAINT_UNIQUE`), with the message regex as the fallback tier for
 *  a wrapped error that lost its code. The ONE place this predicate lives —
 *  signup-service.ts's email backstop reuses it rather than matching prose on
 *  its own (architect 2026-09-01: two copies of one classifier at different
 *  rigour is how a driver reword breaks exactly one of them). */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    /UNIQUE constraint failed/i.test(error.message) ||
    (typeof code === "string" && code.startsWith("SQLITE_CONSTRAINT"))
  );
}

const SLUG_RETRY_ATTEMPTS = 5;

/**
 * Insert a row keyed by a random slug, regenerating the slug and retrying on a
 * UNIQUE collision (bounded). The 8-char slug space makes a single collision
 * unlikely, but it grows with the table; this makes the whole class of
 * "UNIQUE constraint failed" 500s effectively impossible across slug-backed
 * tables. `insert` must perform a plain INSERT that throws on collision.
 */
export function insertWithUniqueSlug(insert: (slug: string) => void): string {
  for (let attempt = 0; attempt < SLUG_RETRY_ATTEMPTS; attempt++) {
    const slug = generateSlug();
    try {
      insert(slug);
      return slug;
    } catch (error) {
      if (isUniqueViolation(error) && attempt < SLUG_RETRY_ATTEMPTS - 1) continue;
      throw error;
    }
  }
  // Unreachable: the loop above either returns a slug or throws.
  throw new Error("Could not generate a unique slug.");
}

export function prunePromptCache(limit?: number): number {
  const db = ensureDb();
  const now = new Date().toISOString();
  const result =
    limit && limit > 0
      ? db
          .prepare(`DELETE FROM gemini_cache WHERE rowid IN (SELECT rowid FROM gemini_cache WHERE expires_at < ? LIMIT ?)`)
          .run(now, limit)
      : db.prepare(`DELETE FROM gemini_cache WHERE expires_at < ?`).run(now);
  return Number(result.changes ?? 0);
}

// ---- Jobs (v2 matching platform) ------------------------------------------
// The store holds fully-normalized jobs (resolved taxonomy terms, salary anchor
// band, graduate lens) produced by the Python pipeline, so TypeScript never
// re-implements that logic. Seeded from the committed synthetic corpus on first
// boot; later ingestion will INSERT individual jobs through the same table.

export type JobRequirementRecord = {
  skill: string;
  termId?: string | null;
  kind: string;
  hardness: string;
};

export type JobEntryProfileRecord = {
  isEntryEligible: boolean;
  graduateFriendliness: number;
  reinterpretedMusts: string[];
  trainableGaps: string[];
  rationale?: string;
};

export type JobRecord = {
  id: string;
  title: string;
  company?: string;
  location?: string;
  workMode?: string;
  employmentType?: string | null;
  seniority?: string;
  roleFamily?: string;
  languages?: string[];
  minYearsExperience?: number | null;
  minEducation?: string | null;
  description?: string;
  requirements?: JobRequirementRecord[];
  detectedSkills?: string[];
  salaryBand?: number[];
  entryProfile?: JobEntryProfileRecord | null;
  // Provenance from normalize_job: fields filled with an assumed value (locale
  // defaults, or the "salary_band" market-anchor band) rather than stated by the
  // ad. Older payloads predate the field, hence optional.
  defaultedFields?: string[];
  source?: string;
  // Lifecycle decorated from the jobs.status COLUMN (not payload_json — the
  // column is the authority setJobStatus writes). NULL = seeded/live corpus job;
  // 'draft' is not publicly live, 'closed' no longer accepts applications
  // (isJobOpenForApplications in job-ingest.ts is the one open-for-apply gate).
  status?: "draft" | "published" | "closed" | null;
  // The open/close review system, decorated from the jobs COLUMNS beside `status`
  // (never payload_json). `targetHires` is how many candidates the role has to hire
  // before it is filled — always a number on a decorated row, because the stored
  // NULL means 1. `postingLangs` is the locales the role was opened in, [] when the
  // role predates the column or was never published through the wizard.
  targetHires?: number;
  postingLangs?: string[];
  // How many candidates this role has actually hired — NOT a jobs column: it is the
  // pipeline's own terminal-stage count, decorated by the route that has the axis
  // (listJobPipelineStats). Absent when the caller did not ask for it.
  hired?: number;
  // The band's unit (band_currency/band_period columns).
  bandCurrency?: string | null;
  bandPeriod?: string | null;
};

/** Does a job's lifecycle live in the team's job_workspace_state overlay? Corpus rows
 *  yes, authored rows no. Exception: a LEGACY corpus row 'published' with no stamp
 *  stays shared until closed, or one team's close would change who pays next. */
export function jobLifecycleInOverlay(row: {
  workspace_id: string | null;
  status: string | null;
  published_at: string | null;
}): boolean {
  return row.workspace_id === null && !(row.status === "published" && row.published_at === null);
}

const SEED_JOBS_PATH = path.join(process.cwd(), "data", "seed_jobs", "jobs.normalized.json");

function seedJobs(db: Database.Database): void {
  if (seedAlreadyRan(db, "jobs")) return;
  const count = db.prepare(`SELECT COUNT(*) AS n FROM jobs`).get() as { n: number };
  if (adoptedExistingSeed(db, "jobs", count.n)) return;
  const jobs = loadSeedArray<JobRecord>("jobs", SEED_JOBS_PATH);
  // A missing or unreadable seed file is NOT a completed seed — leave the mark unset so
  // a later boot with the file present still seeds. loadSeedArray already records the
  // read/parse failure in seed health.
  if (!jobs) return;
  const now = new Date().toISOString();
  const insert = db.prepare(`INSERT OR IGNORE INTO jobs
      (id, title, company, location, work_mode, seniority, role_family, employment_type,
       min_years, min_education, languages, is_entry_eligible, graduate_friendliness,
       salary_min, salary_max, payload_json, created_at)
     VALUES (@id, @title, @company, @location, @work_mode, @seniority, @role_family, @employment_type,
       @min_years, @min_education, @languages, @is_entry_eligible, @graduate_friendliness,
       @salary_min, @salary_max, @payload_json, @created_at)`);
  const tx = db.transaction((rows: JobRecord[]) => {
    for (const job of rows) {
      if (!job?.id || !job?.title) continue;
      insert.run({
        id: job.id,
        title: job.title,
        company: job.company ?? null,
        location: job.location ?? null,
        work_mode: job.workMode ?? null,
        seniority: job.seniority ?? null,
        role_family: job.roleFamily ?? null,
        employment_type: job.employmentType ?? null,
        min_years: job.minYearsExperience ?? null,
        min_education: job.minEducation ?? null,
        languages: JSON.stringify(job.languages ?? []),
        is_entry_eligible: job.entryProfile?.isEntryEligible ? 1 : 0,
        graduate_friendliness: job.entryProfile?.graduateFriendliness ?? 0,
        salary_min: job.salaryBand?.[0] ?? null,
        salary_max: job.salaryBand?.[1] ?? null,
        payload_json: JSON.stringify(job),
        created_at: now,
      });
    }
  });
  tx(jobs);
  markSeedRan(db, "jobs");
}

// Seed the synthetic candidate population into `profiles`, so Profile / Match /
// Pipeline show an enterprise-like load.
const SEED_CANDIDATES_PATH = path.join(process.cwd(), "data", "seed_candidates", "candidates.json");
// Stable, deliberately-old timestamp for seeded candidate rows (see seedAnalyses):
// upserting every boot stays idempotent, and any profile the recruiter builds
// (created "now", random slug) sorts ahead of the seeds.
const SEED_CANDIDATE_CREATED_AT = "2024-01-01T00:00:00.000Z";

function seedCandidates(db: Database.Database): void {
  // UPSERTS the `cand-*` rows on every boot (no empty-table guard) so regenerating
  // the committed candidate seed — e.g. after the ČS skill alignment — refreshes
  // the profiles pool without a DB reset. Recruiter-built profiles use random,
  // non-`cand-` slugs, so they are never touched or replaced.
  //
  // NON-DESTRUCTIVE upsert, and PRISTINE-ONLY (the seedAnalyses fix, applied to its
  // sibling — this seeder still used `INSERT OR REPLACE`, i.e. delete-then-insert
  // over a 7-column list that predates workspace_id / the lineage + divergence
  // stamps). Two live consequences, both silent and timer-driven:
  //   1. GDPR. anonymizeEntry → anonymizeProfile masks the label and scrubs the CV
  //      payload IN PLACE (name, raw CV text, contact, evidence quotes). 54 of the
  //      shipped pipeline entries point at `cand-*` profiles, so an erasure request
  //      honoured on Monday was UNDONE by Tuesday's restart: REPLACE re-inserted the
  //      original name + full payload straight from the committed seed JSON.
  //   2. Recruiter edits + lineage. updateProfile / setProfileLineage writes were
  //      reverted, and source_analysis_slug / source_cv_hash / source_analyzed_at /
  //      updated_at / lineage_stamped_at (plus workspace_id) were re-NULLed on every
  //      boot — so profileDivergence could never warn before a rebuild clobbered an
  //      edit, and profileStaleness never saw a seeded profile's lineage.
  // `updated_at IS NULL` is the exact "the app has never written this row" marker:
  // the seed INSERT below omits the column, while saveProfile stamps it at birth and
  // updateProfile on every content write. So an untouched seed row still refreshes
  // from a regenerated corpus (the documented purpose), and a row the product has
  // written — edited, rebuilt, or ERASED — is left exactly as the product left it.
  const records = loadSeedArray<Record<string, unknown>>("candidates", SEED_CANDIDATES_PATH);
  if (!records) return;
  const insert = db.prepare(
    `INSERT INTO profiles (id, label, archetype, role_family, completeness, payload_json, created_at)
     VALUES (@id, @label, @archetype, @role_family, @completeness, @payload_json, @created_at)
     ON CONFLICT(id) DO UPDATE SET
       label = excluded.label,
       archetype = excluded.archetype,
       role_family = excluded.role_family,
       completeness = excluded.completeness,
       payload_json = excluded.payload_json,
       created_at = excluded.created_at
     WHERE profiles.updated_at IS NULL`
  );
  const tx = db.transaction((rows: Array<Record<string, unknown>>) => {
    for (const rec of rows) {
      const id = rec.id as string;
      if (!id) continue;
      insert.run({
        id,
        label: (rec.displayName as string) || id,
        archetype: (rec.archetype as string) ?? null,
        role_family: (rec.roleFamily as string) ?? null,
        completeness: (rec.completeness as number) ?? null,
        payload_json: JSON.stringify(rec),
        created_at: SEED_CANDIDATE_CREATED_AT,
      });
    }
  });
  tx(records);
}

// Seed deterministic CV analyses for the synthetic candidates into `analyses` on
// first boot, so the Profile candidate matrix (and Match's saved-analysis source)
// show analyzed candidates without anyone running the LLM Analyze flow. Generated
// by `python -m pipeline.jobfit.seed_analyses` from the same candidate seed; each
// payload is a schema-valid AnalysisResult, so /history/<slug> renders it like a
// real run. Stable `seed-<id>` slugs keep the links idempotent across reseeds.
const SEED_ANALYSES_PATH = path.join(process.cwd(), "data", "seed_analyses", "analyses.json");

// Stable, deliberately-old timestamp for seed rows: refreshing them every boot
// stays idempotent (no reordering), and any real analysis the recruiter runs
// (created "now") sorts ahead of the seeds in the history/matrix.
const SEED_ANALYSIS_CREATED_AT = "2024-01-01T00:00:00.000Z";

function seedAnalyses(db: Database.Database): void {
  // Unlike the one-shot seeders, this UPSERTS the `seed-<id>` rows on every boot
  // (no empty-table guard) so regenerating the committed JSON — e.g. after the
  // analysis shape grows — refreshes the seeded analyses without a DB reset. Real
  // analyses use random, non-`seed-` slugs, so they are never touched or replaced.
  //
  // NON-DESTRUCTIVE upsert (bug-ui-scan-2026-07-09 data-store #1): this was
  // `INSERT OR REPLACE`, which is delete-then-insert — and the column list below
  // predates disposition/decision_note/review_flags/github_json/workspace_id, so
  // every reboot RESET a recruiter's disposition + GitHub deep-dive on the SHIPPED
  // seeded-candidate population to NULL (silent, timer-driven data loss; only
  // workspace_id was re-healed by the post-seed backfill). `ON CONFLICT(slug) DO
  // UPDATE SET` now refreshes ONLY the seed-owned columns (label/jd/score/role/
  // seniority/payload/created_at) and never touches the human- or later-computed
  // columns, so a re-seed leaves an edited row's decisions intact. A genuinely new
  // seed row still plain-INSERTs (workspace_id NULL → backfilled to 'workspace' below).
  const records = loadSeedArray<Record<string, unknown>>("analyses", SEED_ANALYSES_PATH);
  if (!records) return;
  const insert = db.prepare(
    // `engine` is stamped 'deterministic' HERE rather than read out of the payload: it is
    // true by construction of this seeder (seed_analyses.py runs the rule-based builders
    // and never calls a model), and the committed JSON is refreshed on its own schedule,
    // so deriving it would leave a stale corpus unmarked. It IS one of the seed-owned
    // columns, so the upsert refreshes it like the rest.
    `INSERT INTO analyses (slug, candidate_label, jd_slug, score, role_family, seniority, payload_json, created_at, engine)
     VALUES (@slug, @candidate_label, @jd_slug, @score, @role_family, @seniority, @payload_json, @created_at, 'deterministic')
     ON CONFLICT(slug) DO UPDATE SET
       candidate_label = excluded.candidate_label,
       jd_slug = excluded.jd_slug,
       score = excluded.score,
       role_family = excluded.role_family,
       seniority = excluded.seniority,
       payload_json = excluded.payload_json,
       created_at = excluded.created_at,
       engine = excluded.engine
     -- …but NEVER over an ERASED candidate. The columns this upsert refreshes are
     -- exactly the two anonymizeEntry scrubs (candidate_label → "First L.",
     -- payload_json → PII stripped of name / rawText / contact / evidence quotes), so
     -- protecting disposition + github_json alone still let a boot re-write the CV
     -- payload straight back from the committed seed JSON: 54 shipped pipeline entries
     -- resolve to a seeded analysis by label, and erasure that undoes itself on the next
     -- restart is worse than no erasure at all. The predicate is anonymizeEntry's OWN
     -- link (normalized label + same workspace) keyed on the durable anonymized_at stamp
     -- rather than on label drift — erasure anonymizes in place and never deletes the
     -- entry, so the suppression stays true for the life of the row.
     WHERE NOT EXISTS (
       SELECT 1 FROM pipeline_entries pe
        WHERE pe.anonymized_at IS NOT NULL
          AND pe.workspace_id = analyses.workspace_id
          AND LOWER(TRIM(pe.candidate_label)) = LOWER(TRIM(analyses.candidate_label))
     )`
  );
  const tx = db.transaction((rows: Array<Record<string, unknown>>) => {
    for (const rec of rows) {
      const id = rec.id as string;
      if (!id || !rec.payload) continue;
      insert.run({
        slug: `seed-${id}`,
        candidate_label: (rec.candidate_label as string) || id,
        jd_slug: null,
        score: (rec.score as number) ?? null,
        role_family: (rec.role_family as string) ?? null,
        seniority: (rec.seniority as string) ?? null,
        payload_json: JSON.stringify(rec.payload),
        created_at: SEED_ANALYSIS_CREATED_AT,
      });
    }
  });
  tx(records);
}

// Legacy → consolidated stage mapping, applied to persisted rows + the seed.
export const LEGACY_STAGE_MAP: Record<string, PipelineStage> = {
  Sourced: "Accepted",
  "AI-matched": "Screened",
  Screening: "Screened",
};

export type PipelineEntry = {
  id: string;
  candidateId: string | null;
  candidateLabel: string;
  archetype: string | null;
  roleFamily: string | null;
  jobId: string | null;
  jobTitle: string | null;
  stage: string;
  matchScore: number | null;
  status: string;
  // Typed against the documented approval taxonomy (app/_lib/approval-kinds).
  approvalKind: ApprovalKind | null;
  approvalDetail: string | null;
  createdAt: string | null;
  stageChangedAt: string | null;
  // True when intake could not be normalized into a matchable profile and the
  // entry is a label-only stub needing manual capture; reason holds the (bounded)
  // failure detail. See createPipelineEntry / clearIntakeDegraded.
  intakeDegraded: boolean;
  intakeDegradedReason: string | null;
  // Candidate contact (email/phone) captured at inbound apply, else null. The
  // deliverable comms recipient when present (see candidateRecipient).
  contact: string | null;
  // Applicant's locale captured at inbound apply (SIM3), else null. Drives the
  // language of every downstream candidate-facing comm; null ⇒ "en" at dispatch.
  locale: string | null;
  // Compact GitHub evidence summary captured at add-to-pipeline (GH2), else
  // null. Bounded by coerceGithubEvidenceSummary on both write and read.
  githubEvidence: GithubEvidenceSummary | null;
  // Self-reported GitHub handle captured at inbound apply (normalized bare
  // username), else null. Lets the drawer offer the on-demand deep-dive when
  // no evidence has been attached yet.
  githubHandle: string | null;
  // E3 — inbound source attribution: 'apply' (conversational), 'quick-apply',
  // or a webhook channel id ('email'/'boards'). NULL = recruiter/Match-sourced
  // or predates attribution. The axis E5 funnel economics groups on.
  sourceChannel: string | null;
  // E5 — campaign/creative attribution (utm_campaign / utm_content-style),
  // captured at intake. NULL when the source carried none.
  sourceCampaign: string | null;
  sourceVariant: string | null;
  // ONE THREAD — the assignment (dev case) this entry came out of, and the
  // submission that was promoted, when either applies. NULL on every entry that did
  // not come from an assignment, AND on the legacy entries that encoded the same two
  // facts in their ids ("dc-<caseId>" / "ds-<submissionId>"): read them through
  // devCaseIdForEntry / submissionIdForEntry (devcase-identity.ts), which falls back
  // to the prefixes for exactly those rows. Never read the prefixes directly.
  devCaseId: string | null;
  devSubmissionId: string | null;
  // Persistent per-candidate recruiter note, autosaved from the drawer via the
  // set_notes action (trimmed + bounded there). NULL when none has been written.
  notes: string | null;
  // GDPR data-processing consent lifecycle (consent.ts) — recruiter-visible so the
  // drawer can show status/expiry. The erasure capability token is deliberately
  // NOT surfaced here (read server-side from the row), same doctrine as lead_token.
  consentGivenAt: string | null;
  consentExpiresAt: string | null;
  consentSource: string | null;
  anonymizedAt: string | null;
  // The team this entry belongs to. Surfaced BECAUSE its absence was the root of a
  // whole family of cross-tenant defects: the row has always carried workspace_id,
  // but rowToEntry dropped it, so every function handed a PipelineEntry had to be
  // passed the tenant separately — and ~24 call sites simply didn't, silently
  // falling back to DEFAULT_WORKSPACE_ID (blank automation events, comms envelopes
  // with no candidate context, rejection letters missing their feedback). The
  // automation path had already worked around this by widening the type locally
  // (`AutomationEntry = PipelineEntry & { workspaceId }`), which was the tell.
  //
  // Safe on the wire: /api/pipeline serves this type to the RECRUITER client,
  // which already knows its own workspace, and every candidate-facing token route
  // projects explicit fields rather than serializing a row (see the erasure-token
  // note above, and publicInviteView in api/schedule/[token]).
  workspaceId: string;
  // ADR-0012 — which population this slate member belongs to. The board renders
  // ONE list and branches on this only for identity affordances, never for the
  // evaluation, which is the same frozen rubric for both.
  population: SlatePopulation;
  // The frozen rubric version this entry's evaluation was produced against, or
  // null — "unknown standard", NOT "the current standard".
  rubricVersion: number | null;
};

// ADR-0012 population helpers live in a dependency-free module so client bundles can
// reach them without pulling better-sqlite3; re-exported here for existing importers.
export { SLATE_POPULATIONS, coerceSlatePopulation, isAgentPopulation, notAgentSql } from "../slate-population";
export type { SlatePopulation } from "../slate-population";

export function recordEvent(
  db: Database.Database,
  e: {
    entryId?: string | null;
    candidateLabel?: string | null;
    jobTitle?: string | null;
    archetype?: string | null;
    kind: string;
    fromStage?: string | null;
    toStage?: string | null;
    detail?: string | null;
    createdAt?: string;
    // UAT LUC-ANA-4 — WHO took this action, in the decision-chain actor vocabulary
    // ("human:Petra Nováková" / "human:recruiter" / "auto:screen-wave"). Omitted by a
    // writer that cannot name an actor; the column then stays NULL and the surface
    // reads "not identified" rather than crediting anyone (guardrail G3). Never
    // client-supplied — every caller derives it server-side.
    actor?: string | null;
    inputs?: Record<string, number> | null;
    // Tenant (P1): the team the event belongs to. AUTO-DERIVED from the linked
    // entry when omitted (the common case — an event always mirrors its entry's
    // tenant), so the ~15 recordEvent call sites don't each have to thread it.
    // Entry-less events (ko_declined) pass it explicitly or default to 'workspace'.
    workspaceId?: string;
  }
): void {
  const workspaceId =
    e.workspaceId ??
    (e.entryId
      ? (db.prepare(`SELECT workspace_id FROM pipeline_entries WHERE id = ?`).get(e.entryId) as { workspace_id?: string } | undefined)
          ?.workspace_id
      : undefined) ??
    "workspace";
  db.prepare(
    `INSERT INTO pipeline_events (entry_id, candidate_label, job_title, archetype, kind, from_stage, to_stage, detail, created_at, actor, workspace_id, inputs_json)
     VALUES (@entry_id, @candidate_label, @job_title, @archetype, @kind, @from_stage, @to_stage, @detail, @created_at, @actor, @workspace_id, @inputs_json)`
  ).run({
    entry_id: e.entryId ?? null,
    candidate_label: e.candidateLabel ?? null,
    job_title: e.jobTitle ?? null,
    archetype: e.archetype ?? null,
    kind: e.kind,
    from_stage: e.fromStage ?? null,
    to_stage: e.toStage ?? null,
    detail: e.detail ?? null,
    created_at: e.createdAt ?? new Date().toISOString(),
    // Empty string is treated as absent: a blank actor is not an identification.
    actor: e.actor?.trim() || null,
    workspace_id: workspaceId,
    inputs_json: e.inputs ? JSON.stringify(e.inputs) : null,
  });
}

const SEED_PIPELINE_PATH = path.join(process.cwd(), "data", "seed_pipeline", "pipeline.json");

// Remap any persisted legacy 7-stage rows (and their event trail) to the
// consolidated 5-stage model. Idempotent — once remapped the old strings no
// longer match — so it's safe to run on every boot.
function migratePipelineStages(db: Database.Database): void {
  const updEntry = db.prepare(`UPDATE pipeline_entries SET stage = ? WHERE stage = ?`);
  const updTo = db.prepare(`UPDATE pipeline_events SET to_stage = ? WHERE to_stage = ?`);
  const updFrom = db.prepare(`UPDATE pipeline_events SET from_stage = ? WHERE from_stage = ?`);
  db.transaction(() => {
    for (const [legacy, next] of Object.entries(LEGACY_STAGE_MAP)) {
      updEntry.run(next, legacy);
      updTo.run(next, legacy);
      updFrom.run(next, legacy);
    }
  })();
}

// Retroactively split candidate declines out of the overloaded `rejected` status
// (idea-275e251e). Before declines had their own status, offer-finalize wrote
// 'rejected' and left the real meaning in the `offer_declined` event — and,
// crucially, it logged NO `rejected` pipeline event (only a recruiter reject via
// actOnPipelineEntry does that). So a row that is `rejected`, carries an
// `offer_declined` event, and has NO `rejected` event was a candidate decline
// mislabeled by the old code — flip those to 'declined'. The `rejected`-event
// guard is what keeps a genuine recruiter reject (including the rare
// decline → re-add → reject sequence, which DOES log a `rejected` event)
// untouched. Deterministic and idempotent — once flipped the row no longer
// matches `status='rejected'` — so it is safe to run on every boot.
function backfillDeclinedStatus(db: Database.Database): void {
  db.prepare(
    `UPDATE pipeline_entries
        SET status = 'declined', updated_at = ?
      WHERE status = 'rejected'
        AND id IN (SELECT entry_id FROM pipeline_events WHERE kind = 'offer_declined' AND entry_id IS NOT NULL)
        AND id NOT IN (SELECT entry_id FROM pipeline_events WHERE kind = 'rejected' AND entry_id IS NOT NULL)`
  ).run(new Date().toISOString());
}

/** The seed mark this backfill records itself under (db/seed-marks.ts). */
export const INTAKE_EVENTS_BACKFILL_MARK = "intake-events-backfill";

/**
 * Recover the role-intake history that existed before `intake_events` did.
 *
 * WHY THERE IS ANYTHING TO RECOVER. `role_intakes.transcript_json` is rewritten whole on
 * every exchange, so the ROW carries only one timestamp — but its array ELEMENTS each
 * carry their own `at` (VoiceTurn.at, voice/types.ts). Verified against the operator's
 * own database on 2026-09-21: 36 rows, 143 turns, every one of them stamped. So the
 * rounds are genuinely recoverable, and `occurred_at` for a recovered round is a FACT
 * read off the turn rather than a guess — which is precisely why `occurred_at` and
 * `recorded_at` are two columns. One run stamps ONE `recordedAt` across every row it
 * writes, so "what kp knew, and when it learned it" stays answerable.
 *
 * RECORDED IN seed_marks, never `COUNT(*) > 0`. A row count cannot tell "never
 * backfilled" from "backfilled, then legitimately emptied" — the difference between an
 * operator's cleared table staying cleared and demo-shaped rows reappearing on the next
 * boot. Same rule, and the same reasoning, as every seeder above.
 *
 * WRITES DIRECTLY ON THE PASSED HANDLE rather than through `recordIntakeEvent`, which is
 * otherwise the table's only writer. Same exception, for the same reason, as
 * `seedBenchmarkTeam`: this runs INSIDE ensureDb's initializer, before `__kpDb` is
 * memoized, so any call that reaches `ensureDb()` would re-enter the whole initializer.
 * The statement below is the same INSERT db/intake-events.ts issues, including the
 * MAX(seq)+1 derivation and the workspace binding, and intake-events-tenancy.test.ts
 * scans THIS file as well as that one so the copy cannot drift out of scope.
 *
 * TOPIC CLASSIFICATION IS DELIBERATELY NOT RUN HERE. Placing a round in the topic
 * vocabulary needs `app/_lib/journey/intake-topics.ts`, and core.ts is on the static
 * import graph of every route in the app — measured 2026-09-21, importing it would add
 * two modules to ~207 routes against a ceiling `perf-budget.json` already reports as
 * exceeded. A recovered round therefore lands with `topic_code` NULL, which is a
 * first-class state: render-keys.ts renders it through its KIND. Live rounds ARE
 * classified, off the request path, by the late-bound runner. If historic topics are
 * later judged worth the graph, the honest move is to erase this run's rows
 * (eraseIntakeEvents) and re-run WITH the classifier from a path no route imports —
 * never a second write, because this table has no UPDATE path.
 *
 * Returns the number of rows written, so a caller (or a test) can distinguish "nothing
 * to recover" from "already recovered".
 */
export function backfillIntakeEvents(db: Database.Database): number {
  if (seedAlreadyRan(db, INTAKE_EVENTS_BACKFILL_MARK)) return 0;
  const recordedAt = new Date().toISOString();
  let written = 0;
  // `-- tenancy:global` for a ONE-SHOT boot migration, which legitimately walks every
  // tenant — like the stage remap and the declined-status split above it. Each row is
  // then written back under the workspace_id it CAME FROM (bound in the INSERT below),
  // so no round ever crosses a tenant; this is a sweep, not a read on anyone's behalf.
  // Only intakes that have NO history yet. This is what makes the sweep idempotent BY
  // CONSTRUCTION rather than only by its seed mark, and the distinction matters: an
  // install whose role_intakes table is empty at first boot (a blank tenant) must not
  // stamp a mark it did not earn, or `seed_marks` stops meaning "a seeder ran here" —
  // core-empty-boot.test.ts pins exactly that. Without this predicate, skipping the
  // mark on an empty table would let a LATER boot sweep intakes whose rounds were
  // already recorded live through recordIntakeEvent, writing every one of them twice.
  const rows = db.prepare(`SELECT id, workspace_id, transcript_json FROM role_intakes ri
      WHERE NOT EXISTS (SELECT 1 FROM intake_events ie WHERE ie.intake_id = ri.id) -- tenancy:global`).all() as {
    id: string;
    workspace_id: string;
    transcript_json: string | null;
  }[];
  const insert = db.prepare(
    `INSERT INTO intake_events (intake_id, workspace_id, seq, kind, topic_code, facts_json, occurred_at, recorded_at, actor)
     SELECT ?, ?, COALESCE((SELECT MAX(e.seq) FROM intake_events e WHERE e.intake_id = ? AND e.workspace_id = ?), 0) + 1,
            'intake_round', NULL, ?, ?, ?, NULL`
  );
  // ALL OF IT, OR NONE OF IT — rows and mark together, in one IMMEDIATE transaction.
  // Without it a run that failed on row 90 of 143 would leave 89 rows behind with the
  // mark unset, and the next boot would write those 89 again: the ledger would say a
  // hiring manager asked the same question twice. Synchronous throughout (no await
  // anywhere inside), which is what keeps the atomicity real.
  const run = db.transaction((): number => {
    for (const row of rows) {
      // A transcript this cannot read costs that ONE intake its history, never the boot:
      // safeRowParse already files the unreadable column in the row-health ledger.
      const transcript = safeRowParse<{ role?: unknown; text?: unknown; at?: unknown }[]>(
        row.transcript_json,
        "intakeEvent.backfillTranscript",
        row.id
      );
      if (!Array.isArray(transcript)) continue;
      // A ROUND is the requestor's turn plus the agent question immediately before it —
      // `role: "interviewer"` is the intake agent, `role: "candidate"` is the REQUESTOR
      // (the name is candidate-side legacy; see db/intakes.ts). A trailing question with
      // no answer is not a round: nothing happened in it.
      let question = "";
      for (const turn of transcript) {
        const text = typeof turn?.text === "string" ? turn.text : "";
        if (turn?.role === "interviewer") {
          question = text;
          continue;
        }
        if (turn?.role !== "candidate") continue;
        const at = typeof turn?.at === "string" && turn.at.trim() ? turn.at : "";
        // No `at` ⇒ no row. Stamping `recordedAt` into `occurred_at` would manufacture a
        // fact, and an absent history is the honest reading of a turn that never recorded
        // when it happened.
        if (at) {
          // FACTS, not prose (journey/types.ts): the round's two halves are carried as
          // named values and the sentence is rendered per locale. The 600 is
          // INTAKE_ROUND_FACT_CHARS (db/intake-events.ts) restated: that module imports
          // core.ts, so importing it back would close a cycle the boot path must not
          // have. Keep the two in step — a transcript turn has no length limit and this
          // ledger is not the transcript.
          const facts = JSON.stringify({ question: question.slice(0, 600), answer: text.slice(0, 600) });
          insert.run(row.id, row.workspace_id, row.id, row.workspace_id, facts, at, recordedAt);
          written += 1;
        }
        question = "";
      }
    }
    // Nothing to recover is not a run: a blank tenant leaves seed_marks untouched.
    // The NOT EXISTS predicate above, not this mark, is what stops a double write.
    if (rows.length > 0) markSeedRan(db, INTAKE_EVENTS_BACKFILL_MARK);
    return written;
  });
  return run.immediate();
}

function seedPipeline(db: Database.Database): void {
  if (seedAlreadyRan(db, "pipeline")) return;
  const count = db.prepare(`SELECT COUNT(*) AS n FROM pipeline_entries`).get() as { n: number };
  if (adoptedExistingSeed(db, "pipeline", count.n)) return;
  const entries = loadSeedArray<PipelineEntry>("pipeline", SEED_PIPELINE_PATH);
  // As in seedJobs: an unreadable seed file leaves the mark unset so a later boot retries.
  if (!entries) return;
  const nowMs = Date.now();
  const day = 86_400_000;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO pipeline_entries
       (id, candidate_id, candidate_label, archetype, role_family, job_id, job_title,
        stage, match_score, status, approval_kind, approval_detail, created_at, stage_changed_at, updated_at, locale)
     VALUES (@id, @candidate_id, @candidate_label, @archetype, @role_family, @job_id, @job_title,
        @stage, @match_score, @status, @approval_kind, @approval_detail, @created_at, @stage_changed_at, @updated_at, @locale)`
  );
  const tx = db.transaction((rows: PipelineEntry[]) => {
    rows.forEach((e, i) => {
      if (!e?.id) return;
      // Deterministic aging spread so SLA/aging signals vary across the demo set.
      const daysInStage = (i * 37) % 18;
      const enteredDaysAgo = daysInStage + ((i * 13) % 21);
      const stageChangedAt = new Date(nowMs - daysInStage * day).toISOString();
      const createdAt = new Date(nowMs - enteredDaysAgo * day).toISOString();
      insert.run({
        id: e.id,
        candidate_id: e.candidateId ?? null,
        candidate_label: e.candidateLabel ?? "Candidate",
        archetype: e.archetype ?? null,
        role_family: e.roleFamily ?? null,
        job_id: e.jobId ?? null,
        job_title: e.jobTitle ?? null,
        stage: e.stage ?? "Accepted",
        match_score: e.matchScore ?? null,
        status: e.status ?? "active",
        approval_kind: e.approvalKind ?? null,
        approval_detail: e.approvalDetail ?? null,
        created_at: createdAt,
        stage_changed_at: stageChangedAt,
        updated_at: stageChangedAt,
        // Seed rows rarely carry a locale; NULL resolves to the workspace default
        // ('cs' for the ČS seed) at dispatch — see comms-locale.resolveCommsLocale.
        locale: e.locale ?? null,
      });
      // Seed a little history so the activity feed isn't empty on first load.
      recordEvent(db, {
        entryId: e.id,
        candidateLabel: e.candidateLabel,
        jobTitle: e.jobTitle,
        archetype: e.archetype,
        kind: "matched",
        toStage: "Screened",
        createdAt,
      });
      if (e.stage !== "Accepted" && e.stage !== "Screened") {
        recordEvent(db, {
          entryId: e.id,
          candidateLabel: e.candidateLabel,
          jobTitle: e.jobTitle,
          archetype: e.archetype,
          kind: "advanced",
          toStage: e.stage,
          createdAt: stageChangedAt,
        });
      }
    });
  });
  tx(entries);
  markSeedRan(db, "pipeline");
}

/** The seed mark the org-language backfill records itself under (db/seed-marks.ts). */
export const ORG_LOCALE_AUTHORITY_MARK = "org-locale-authority";

/**
 * Make organizations.default_locale the language authority WITHOUT changing any team's
 * language: each org row is seeded from its OLDEST team's stored value, and every other
 * team whose stored value differs gets it as an explicit locale_override. Values are
 * copied VERBATIM, never interpreted — getWorkspaceDefaultLocale validates the same
 * string the old reader validated, so every team resolves exactly as before (and this
 * boot path needs no locale vocabulary). A team with no org row is skipped: it keeps
 * reading its legacy column. One-shot via seed_marks (re-deriving later would undo the
 * owner's choice); one IMMEDIATE transaction, no await.
 */
export function backfillOrgLocaleAuthority(db: Database.Database): void {
  if (seedAlreadyRan(db, ORG_LOCALE_AUTHORITY_MARK)) return;
  db.transaction(() => {
    const teams = db
      .prepare(
        `SELECT w.id, w.org_id, w.default_locale, w.locale_override
           FROM workspaces w JOIN organizations o ON o.id = w.org_id
          ORDER BY w.org_id, w.created_at ASC, w.id ASC`
      )
      .all() as { id: string; org_id: string; default_locale: string | null; locale_override: string | null }[];
    const setOrg = db.prepare(`UPDATE organizations SET default_locale = ? WHERE id = ?`);
    const stamp = db.prepare(`UPDATE workspaces SET locale_override = ? WHERE id = ? AND locale_override IS NULL`);
    const orgLocale = new Map<string, string>();
    for (const t of teams) {
      const locale = t.locale_override ?? t.default_locale ?? "cs";
      const org = orgLocale.get(t.org_id);
      if (org === undefined) {
        orgLocale.set(t.org_id, locale);
        setOrg.run(locale, t.org_id);
      } else if (locale !== org) {
        stamp.run(locale, t.id);
      }
    }
    markSeedRan(db, ORG_LOCALE_AUTHORITY_MARK);
  }).immediate();
}

// ---- campaign_packs key: forward and back (rollback-drill.test.ts runs both) ----------

const CP_COLS = "job_id, lang, payload_json, source, created_at, workspace_id";
const CP_WIDE = "job_id,lang,workspace_id";

function campaignPacksKey(db: Database.Database): string {
  return (db.prepare(`PRAGMA table_info(campaign_packs)`).all() as { name: string; pk: number }[])
    .filter((c) => c.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((c) => c.name)
    .join(",");
}

/** Rebuild campaign_packs under `key` from `select` (one transaction, orphan scratch
 *  dropped first, the per-team scan index restored — rebuildTable's shape; no await). */

function rebuildCampaignPacks(db: Database.Database, key: string, select: string): void {
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS campaign_packs_new;
      CREATE TABLE campaign_packs_new (job_id TEXT NOT NULL, lang TEXT NOT NULL, payload_json TEXT NOT NULL,
        source TEXT NOT NULL, created_at TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT 'workspace',
        PRIMARY KEY (${key}));
      INSERT INTO campaign_packs_new (${CP_COLS}) ${select};
      DROP TABLE campaign_packs;
      ALTER TABLE campaign_packs_new RENAME TO campaign_packs;
      CREATE INDEX IF NOT EXISTS idx_campaign_packs_workspace ON campaign_packs (workspace_id);`);
  })();
}

/** Widen campaign_packs to PRIMARY KEY (job_id, lang, workspace_id) when its key has any
 *  other shape — a legacy DB, or an old-key table a restored dump brought back. Keeps
 *  every row (a narrower key cannot collide on a wider one). Returns whether it rebuilt. */
export function widenCampaignPacksKey(db: Database.Database): boolean {
  const key = campaignPacksKey(db);
  if (key === "" || key === CP_WIDE) return false;
  const ws = key.includes("workspace_id") || (db.prepare(`PRAGMA table_info(campaign_packs)`).all() as { name: string }[]).some((c) => c.name === "workspace_id");
  rebuildCampaignPacks(db, CP_WIDE, `SELECT job_id, lang, payload_json, source, created_at, ${ws ? "COALESCE(workspace_id, 'workspace')" : "'workspace'"} FROM campaign_packs`);
  return true;
}

/** THE WAY BACK: run before starting an image older than the widening, whose
 *  `ON CONFLICT(job_id, lang)` upsert SQLite refuses against the widened key. Keeps ONE
 *  row per (job_id, lang) — the default workspace's (all an older single-tenant image
 *  reads), else the newest; packs are regenerable output, so the rest are dropped and
 *  counted. A later boot of a current image widens the table again. */
export function narrowCampaignPacksKey(db: Database.Database): { kept: number; dropped: number } {
  const count = () => (db.prepare(`SELECT COUNT(*) AS n FROM campaign_packs`).get() as { n: number }).n;
  const key = campaignPacksKey(db);
  if (key === "") return { kept: 0, dropped: 0 };
  const before = count();
  if (key !== "job_id,lang") {
    rebuildCampaignPacks(db, "job_id, lang", `SELECT ${CP_COLS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY job_id, lang
      ORDER BY (workspace_id = 'workspace') DESC, created_at DESC, workspace_id) AS r FROM campaign_packs) WHERE r = 1`);
  }
  const kept = count();
  return { kept, dropped: before - kept };
}
