# App structure — `app/features/**`

Status: **refactor complete and stable** (verified 2026-07-30 against the live
tree). Three rules apply to `app/features/**`:

1. **No `.tsx` over 200 lines.** Anything larger is split into modules.
2. **Every module in a feature folder starts with that feature's name** —
   `PipelineTab.tsx`, `candidate/CandidateModal.tsx`, `pipelineBoardFilters.ts`
   — so a file's home is readable from its name alone and the folder sorts by
   role. PascalCase for `.tsx` components, camelCase for `.ts` helpers.
3. **The folder tree mirrors the app's menu** — `hiring/pipeline`,
   `insights/matrix`, `settings/billing`. A feature with internal structure
   nests further (`hiring/decisions/groupEval`).

Scope is `app/features/**` only. `app/_components/**` (shared UI), `app/_lib/**`
(business logic) and the public route pages keep their own homes — they have
no position in the menu, so rule 3 doesn't apply to them, and rule 1 has not
been extended to them.

## Live tree (confirmed on disk)

```
app/features/
  hiring/       channels, decisions (+groupEval), pipeline, schedule
  library/      jds, jobs
  insights/     about, analytics, matrix (+ matrix/focus — the candidate-focus
                mode, formerly the standalone Match tab)
  settings/     billing, branding, hiring, integrations, models, organization,
                templates (message templates — the per-pipeline-state messages,
                over the existing /api/templates routes), workspace
  tools/        analyze, devcases, interview, profile
  one/          the One tab (`?tab=one`, first in the hiring group) and its
                full-page alias `/one` — one folder, not under `hiring/`,
                because `app/one/page.tsx` mounts the same shell outside the
                workspace (docs/design/one-interface.md)
  shell/        Workspace.tsx + nav/, simulation/, tasks/, setup/ (the frame
                the menu lives in — sidebar, command palette, keyboard chords,
                tab catalog, AI tasks, simulation dock)
  shared/       cross-cutting types/logic with 2+ feature-group consumers
                (MatchPresentation, decisionsTypes, groupEvalTypes,
                matchTypes, pipelineTypes, profileTypes, renderTemplate,
                pipelineAxisDraft + usePipelineAxisCopy — the board-column
                editing model and its copy, shared by Settings → Hiring and
                the first-run wizard's Pipeline step, …)
```

This matches the refactor's target 1:1 (menu group → tab → folder). `shell/`
is not a menu entry.

Two folder names deliberately no longer match their tab id: `tools/profile/` is the
**Archetypes** tab (`?tab=archetypes`) and `tools/devcases/` is **Assignments**
(`?tab=assignments`). The ids were renamed for what the surfaces actually are; the
folders were left alone so the rename stayed a routing/label change rather than a
several-hundred-file move. `LEGACY_TAB_ALIASES` in `shell/tabs.ts` keeps the old
`?tab=profile` / `?tab=dev` / `?tab=match` links resolving — a `?tab=` value lives in
bookmarks and pasted links, so dropping one would land those on Overview and read as
"the feature is gone".

## How a tab switch works (and why it costs nothing)

The workspace is **one route**: `/` plus query params. Every selection and filter
(`?profile=`, `?job=`, `?q=`, `?quick=`, `?score=`, `?source=`, `?sort=`,
`?stage=`) is a param on the same page. The server render of `/` reads **none** of
them — only `?sim=auto` and `?onboarding=1`.

`WorkspaceDocumentTitle` reflects the active tab's localized nav label in the
browser title after an in-shell switch and restores the server title when the
workspace unmounts. The title therefore follows app state even when the URL
does not change. While a background task reports a measured total, the browser
title also carries its bounded `done/total` progress so an operator can monitor
it from another tab.

### The view selectors are app state; the URL is their inbox

`?tab=` (the panel) and `?sec=` (the Analytics section) are the exception: they no
longer *are* the state. `app/features/shell/nav/useUrlInboxState.ts` holds the
value in React state and treats the query as a **one-shot inbox** — read when
something arrives in it, then cleared:

- an incoming deep link still lands (a comms email, `TasksIndicator`,
  `CompletionCta`, a link a colleague sent) — *arriving* is the param appearing;
- clicking around writes **nothing**: no query churn, no history spam;
- the param cannot go stale, which fixes a bug the naive "read it once" version
  has — leave `?tab=x` in the bar and a second link to the *same* `?tab=x` is not
  a change, so nothing happens and the link looks broken.

The arrival is adopted **during render** (React's "adjusting state when a prop
changes" pattern, guarded by the previously-seen param) rather than in an effect,
so there is no frame of the wrong tab before a correction. The effect does only
the side effect: emptying the inbox.

The three rules — what a cold load renders, when a param counts as an *arrival*,
and when the inbox is emptied — are pure functions in `shell/nav/urlInbox.ts`
(`initialInboxValue`, `arrivalAdoption`, `shouldEmptyInbox`), pinned by
`urlInbox.test.ts`; the hook is the React plumbing around them. The rule worth
reading twice is that an **absent** param is an arrival to *record* but never a
value change: the hook clears the param it just consumed, so treating that
absence as "the default arrived" would bounce every deep link back to Overview
one frame after it landed.

`parse` owns the vocabulary, so legacy ids (`?tab=profile`, `?tab=dev`) still
resolve via `LEGACY_TAB_ALIASES` and a gated tab (`AGENTS_TAB_IN_NAV`) is
*rejected* rather than adopted-then-corrected — a link to a gated view is inert
instead of bouncing the reader to the default. About was gated the same way
until it was rebuilt as a six-chapter explainer for readers who are not in a dev
build; `ABOUT_TAB_IN_NAV` is gone and the tab now ships in every environment.

**Trade-off, chosen deliberately:** with no URL write there is no history entry
per switch, so Back no longer steps through tabs — it leaves the workspace.
Restoring that means carrying the tab in history *state* rather than the query.

`selectTab` still writes the URL in exactly one case: when a tab-scoped
deep-link param (`?profile=`, `?job=`, `?edit=`, `?jd*`, Assignments' `?case=` /
`?lifecycle=` — the `clearedTabScopedParams` allowlist) is actually present, so the destination cannot inherit the previous
tab's selection. The ordinary click touches nothing.

Pinned by `e2e/shell-tab-state.spec.ts` and `e2e/analytics-sections.spec.ts`.

That mattered, because `/` is `export const instant = false` (it awaits
`searchParams` and reads cookies for the entry + first-run gates, so it cannot be
prerendered under Cache Components). Routing tab switches through
`router.push` therefore made each one a full server navigation: measured on the
dev server 2026-08-05, **~358 KB of RSC payload per click**, byte-for-byte the
same for `?tab=channels` and `?tab=decisions` — the payload is dominated by the
~412 KB next-intl catalog `app/layout.tsx` hands to `NextIntlClientProvider`. The
board's filter→URL write-back paid the same toll on every chip click and every
debounced search keystroke.

**`app/features/shell/nav/shallow-nav.ts`** is the fix. `useShellNavigate()`
returns `{ push, replace }` that patch the URL with
`window.history.pushState` / `replaceState` when the target keeps the current
pathname, and fall back to the router when it doesn't. The App Router *patches*
both history methods (see the `useEffect` in
`next/dist/client/components/app-router.js`): they dispatch `ACTION_RESTORE`,
which updates the router's canonical URL — so `usePathname` / `useSearchParams`
re-render exactly as they do from `router.push` — with no RSC request, and they
copy Next's internal history state onto the new entry so the router's own
`popstate` handler still drives Back/Forward. Verified in-browser: a tab switch
and a filter chip each issue **zero** `_rsc` requests, and browser Back still
restores the previous tab.

`isSameDocumentUrl` (unit-tested in `shallow-nav.test.ts`) is deliberately
conservative — a cross-route URL that were wrongly treated as shallow would change
the URL bar and render nothing.

Call sites on the shallow path today: `Workspace.selectTab` + the badge-slice nav,
`usePipelineFilters` (the two-way filter sync) and `usePipelineNavigation`. Other
tabs still use `router.push`; migrating one is a two-line change.

### Tab chunks are warmed, not awaited

`app/features/shell/tabChunks.ts` owns the import specifiers for every code-split
tab **once**; `WorkspaceTabChunks.tsx` renders through the same map. A click used
to be the first moment a tab's chunk was requested, putting the download on the
critical path between the click and the first frame. `prefetchTabChunk(id)` starts
it on nav-item hover **and** focus (a keyboard user never hovers) and inside
`selectTab` before the URL flips; `warmLikelyTabChunks(active)` warms the hiring
tabs, including Roles and Job intake, on `requestIdleCallback` after mount. All idempotent, all fire-and-forget — a
failed prefetch is swallowed, and the render path re-requests and surfaces a real
failure through the tab's `ErrorBoundary`.

Warming is also **section-level**. In the two-level rail (`NavSectionRail`), a
second-level tab is two interactions away: open the group, then click the item.
Per-item hover only fires once the panel is already open, so reaching e.g.
Settings → Branding still paid for the chunk at click time. The rail button now
warms every chunk in its group on hover, focus and click (`prefetchSection`), so
opening a section starts all of its tabs' downloads at once — 2–7 small chunks
per group, deduped per document by `prefetchTabChunk`.
The visible rail section is remembered in session storage across reloads. A tab
switch makes its own section the new stored default; unavailable storage only
loses that preference.
The rail also announces attention-count changes through a stable polite live
region, including when the last count drops to zero.

### First load of `/`: what the browser downloads before the shell is usable

`perf-budget.json`'s `app/page.tsx` ceiling counts dynamic imports and server code,
so it says nothing about what an operator downloads. Two instruments do:
`scripts/perf/first-load.mjs` walks first-party client SOURCE along static imports,
and `scripts/perf/first-load-browser.mjs` loads a production build in headless
Chromium and counts the scripts on the wire (its header has the isolated recipe).
"Eager" is every script the document itself names (its `<script>` tags and the RSC
payload's chunk list, default tab included); "settled" adds everything up to two quiet
seconds, which includes the idle tab warm-up above.

Measured 2026-11-09 on `perfection-night`, `KP_EMPTY=1 next build` + `next start` over
a seeded throwaway DB, three cold runs each (identical to the byte). Both rows ran
without `KP_ALLOW_OPEN`, so operator routes refused; the after build re-measured with
it gave the same eager set to the byte (settled: 55 scripts, 777.6 / 2369.3 KB):

| `/` | eager scripts | eager KB wire / decoded | settled scripts | settled KB wire / decoded |
| --- | --- | --- | --- | --- |
| workspace, before | 25 | 358.2 / 1085.7 | 53 | 750.4 / 2291.3 |
| workspace, after | 23 | 337.6 / 1021.2 | 54 | 763.6 / 2330.2 |
| public landing (anonymous), before | 22 | 328.8 / 994.2 | 22 | 328.8 / 994.2 |
| public landing (anonymous), after | 20 | 305.5 / 921.3 | 20 | 305.5 / 921.3 |

The source walk agrees: the shell's static client closure went from 142 modules /
838 KB to 103 / 586 KB, and `/`'s from 184 / 1077 KB to 146 / 853 KB. Settled bytes
rose by 13 KB on the wire because the palette dialog is now fetched on idle as its own
chunk instead of riding in the eager set.

What moved behind an on-demand import, and why each was safe:

- **The guided demo's engine and scripted walk** (`simulation/SimulationRuntime.tsx`,
  9 modules / 116 KB of source, `format.ts` and `screen-wave-contract.ts` among them).
  `SimulationProvider` keeps the run control and mounts the runtime on first need:
  Start or Resume, `?sim=auto`, or sim residue on the board (the resume offer reads
  it). An operator who never starts the demo never downloads it.
- **The command palette's open surface** (`WorkspacePaletteDialog.tsx`, 30 modules /
  165 KB of source with the ledger and preview pane). The rail trigger and the
  Ctrl/Cmd+K listener stay in the shell; the dialog is preloaded on idle and on the
  trigger's hover/focus, so the first keyboard open does not wait on a download.
- **The feedback dialog** (`nav/FeedbackDialog.tsx`), preloaded on hover/focus.
- **The first-run data choice** (`app/setup/FirstRunDataChoiceLazy.tsx`), shown once
  per install.

What stays eager on purpose: the keyboard chords (they must answer the first press),
Candi's runtime hooks (hoisted into the provider deliberately; `useCompanionRuntime.ts`
states the cost), the session-lapse hook, and `framer-motion` (140 KB decoded, needed
by the root layout's `Toaster` and by the default Pipeline tab).

**The two faces of `/` are two route entries (since 2026-11-10).** Every client
component a page reaches statically lands in that page's entry scripts, so while
`app/page.tsx` rendered both faces the operator downloaded the landing's islands
(`SparkHome`: 39 client modules / 171 KB of source, plus its stylesheets) and an
anonymous visitor the workspace shell. Now `proxy.ts` rewrites an anonymous `/` to
`app/landing/home/page.tsx` (the decision is `app/_lib/auth/root-surface.ts`, the
edge-safe twin of `hasEnteredWorkspace()`, pinned to it by `root-surface.test.ts`).
The browser URL stays `/`, so every link, `?tab=`, `?lang=`, `/#spotlight-<key>` and
`?sim=auto` keeps working; the landing route pins its canonical and hreflang to `/`
(the root layout's are relative to the rendered path, which a rewrite changes), and a
direct request for `/landing/home` is redirected to `/`. `app/page.tsx` keeps its own
gate: if it ever disagrees (possible only at a session's expiry instant) it redirects
to `/`, where the proxy now sees the expired cookie.

Measured 2026-11-10, same recipe as above (`KP_EMPTY=1 next build` + `next start`,
`KP_ALLOW_OPEN=1`, fresh throwaway DB, three cold runs each, identical to the byte);
stylesheets counted with a one-off Playwright probe of `stylesheet` responses:

| `/` | eager scripts | eager KB wire / decoded | settled KB wire / decoded | stylesheets (decoded) |
| --- | --- | --- | --- | --- |
| workspace, before | 23 | 338.2 / 1022.1 | 779.1 / 2373.6 | 13 / 505.5 KB |
| workspace, after | 23 | 312.7 / 931.9 | 753.6 / 2283.4 | 9 / 295.4 KB |
| public landing, before | 20 | 305.8 / 922.1 | 305.8 / 922.1 | 6 / 387.5 KB |
| public landing, after | 16 | 251.2 / 770.7 | 251.2 / 770.7 | 6 / 387.5 KB |

The static walk agrees: `app/page.tsx` went from 220 modules / 1777 KB to 151 / 1323
(`check-budget.mjs --explain`; ceiling tightened), the client closure of `/` from 147 /
858 KB to 114 / 711 (`first-load.mjs`), and the landing route alone walks 79 / 487 KB.

Before the route split, two in-page fixes were measured and neither landed:

- `next/dynamic` around the three faces *in the server page* changed nothing (25 to
  26 scripts, same bytes): Turbopack keeps a server page's client references in its
  entry, as Next's lazy-loading guide warns.
- `next/dynamic` around `Workspace` *in a client wrapper* did split it (anonymous
  landing 790.0 KB decoded, workspace 921.9 KB), but the Workspace's own lazy children
  (the default tab, the sim dock) then left the document's script list and loaded
  only after hydration, a request waterfall on the operator's path. Rejected.

That left the route-level split above, which the owner ruled in (2026-11-10).

### A nav group may own a DOOR as well as its destinations

`NavGroup.actions` (`shell/tabs.ts`) is a group-level affordance that opens a tab
*and* carries a parameter that starts something there: the Library group declares
`{ key: "newIntake", tab: "intake", params: { intake: "new" } }`, and the intake
surface consumes and strips the parameter the way `?tab=` is already consumed.

It is deliberately NOT an entry in `items`. A nav item is a destination, and the
tab vocabulary is a closed set with derived keyboard chords, badge keys and an
active state pinned by `tabs.test.ts` and `workspaceChords.test.ts` — so putting a
create action there would have earned it a chord it should not have and shifted
every chord after it. `NavPanelAction` renders the row above the group's items,
in both renderer modes (a real anchor for the link-mode sidebar, the shell's
existing href-push callback for the SPA).

The reason the affordance moved into the nav at all: starting a role is an action,
and the page it used to sit on is the record of intakes that already happened.

### The deep-link sidebar has a public viewer, so it gates on `isOperator()`

`shell/WorkspaceNav.tsx` (`WorkspaceShell`) is the link-mode sidebar for the three
server-rendered detail pages — `/jds/[slug]`, `/history/[slug]`, `/diagrams`. Two of
those are gated, but **`/jds/` is on the public allow-list**
(`app/_lib/auth/public-routes.ts`): it is the shareable, candidate-facing role page
with the Apply CTA and the OG unfurl. So this sidebar renders for anonymous visitors,
and everything it draws must be safe for one.

It therefore resolves `await isOperator()` **itself**, rather than taking the answer
as a prop — a host page that forgot to pass it would silently re-open the leak, and
the nav is the thing that knows what its own chrome costs. Two things hang off it:

- **Attention badges.** `attentionCounts(await currentWorkspace())` runs only for an
  operator. `currentWorkspace()` resolves a cookieless caller to `DEFAULT_WORKSPACE`,
  so before the gate `curl https://host/jds/<slug>` with no cookies returned the
  default team's real queue depths (entries awaiting a human decision, entries past
  their stage SLA, confirmed future interviews, unpublished draft roles, new inbound
  arrivals) as bare integers in `NavPanelItem`. A non-operator gets
  `attention={null}`, which the shared renderer already treats as "no badge".
  The renderer carries a second, explicit gate for the same rule:
  `NavSectionRail`/`NavPanelItem` take an optional `showAttention` (default `true`,
  so omitting it is today's behaviour), and `false` suppresses the inline pill, the
  badge-slice pill and the `pr-9` gutter reserved for one even if a populated
  `attention` map is handed in. Withholding the counts and passing `showAttention`
  are equivalent and compose; neither depends on the other.
- **Operator-only rail controls.** The command palette (it searches the workspace's
  candidates and roles behind a gated `/api/search`), the recruiter feedback door, and
  Sign out — which offered a candidate who never had a session a button that POSTs
  `/api/auth/logout` and hard-navigates them off the job ad. Appearance and language
  (`RailPreferences`) are viewer chrome and stay for everyone.
  The **Control** link to `/control` (Art. 22 gates, audit trail, kill switch) is also
  operator-only, drawn through `nav/controlDoor.ts`: `/control` answers a non-operator 404,
  so the nav must not show the door either. `WorkspaceNav` reads `isOperator()` itself;
  the interactive shell receives it as `Workspace`'s `operator` prop.
  When a signed session exists, Sign out opens the shared confirmation dialog;
  the open-mode entry marker with no session still leaves in one click.

Open mode (`KP_OPERATOR_PASSWORD` unset) makes `isOperator()` true for everyone by
design, so a keyless/dev install and the e2e subset are unchanged; only a
password-protected deploy has an anonymous principal to distinguish. A `/api/demo`
demo session is deliberately *not* an operator (see `require-operator.ts`), so it also
sees the un-badged rail on these three pages.

### The shell reads the caller's capabilities, and stops offering shut doors

Until wave 19b nothing under `app/features/shell/` read a capability. The rail
offered Organization, Billing, Models, Integrations and Workspaces to every member,
and the palette's "Go to" list offered the same doors plus the guided-tour command —
which starts a run that MOVES CANDIDATES, a pipeline write. Wave 18a's capability
gates then refused each of those requests server-side, so a viewer's only feedback
was a 403 rendered as a failed load.

- **The table** is `shell/navCapabilities.ts`. Every entry mirrors the capability
  the tab's own primary route already enforces — `organization` → `members:manage`
  (`/api/org/invites`), `billing` / `models` / `integrations` → `org:manage`,
  `workspace` → `team:manage` (`POST /api/workspaces`), `hiring` → `pipeline:write`
  (`/api/decisions/config`), `branding` → `org:manage` (`PUT /api/brand`), and the
  tour → `pipeline:write`. Branding was once absent because its door asked only
  `requireOperator`; since `PUT /api/brand` asks `org:manage`, an admin offered the
  editor could edit every field and meet a 403 on save, so it now renders locked for
  every seat but the owner (open mode and an operator session fold to owner, so the
  keyless run keeps it). `templates` is still absent — the write half of
  `/api/templates` gates on `requireOperator`. Pinned by `navCapabilities.test.ts`.
- **The source** is the '/' server render: `app/page.tsx` resolves
  `currentWorkspace()` + `callerCapabilities()` once and passes them to
  `<Workspace principal>` as a `ShellPrincipal` (`shell/shellPrincipal.ts`, below).
  `shell/useCapabilities.ts` reads it through `ShellPrincipalContext` as its SERVER
  snapshot and through the primed module as its client snapshot - the same array,
  so the first render on both sides of hydration already shows the locks (no flash
  of unlocked Billing/Models for a viewer, no mismatch, no GET). Every consumer
  reads it this way: `Workspace` (passes its own prop - it provides the context),
  the rail and mobile drawer through it, `WorkspaceCommandPalette`, `AboutTab`,
  `ModelsQualityOverview`. Unseeded (a surface without the shell, or '/' failed to
  resolve it) the hook falls back to `GET /api/me/capabilities` once per document,
  retried after a failure. The setup wizard's seat (`setup/setupSeat.ts`) is a
  separate read (`GET /api/me/onboarding`) and still fails open. A dedicated route rather
  than `/api/org/members`' `callerCapabilities`, because that payload is the whole
  member roster, it 401/403s for exactly the callers whose shell must still render,
  and open dev mode / an operator-password session hold no membership row at all
  (both fold to owner inside `callerCapabilities`). The deep-link sidebar
  (`WorkspaceNav.tsx`) resolves the same set server-side — it has no client hook to
  hang a fetch on — and passes `[]` for a non-operator.
- **It fails open.** An unresolved set is `null`, and `null` locks nothing. A shell
  that hid an owner's Billing tab because one GET blipped would be a worse failure
  than the one this closes; the server gates remain the enforcement.
- **Rail vs palette differ on purpose.** A locked rail row STAYS, as a LOCK DOOR —
  focusable and activatable, the capability named in its tooltip (`nav.lockedTab` +
  `nav.capabilities.*`), never `aria-disabled` — because a landmark that vanishes
  for the person who holds the key reads as a broken build, and a disabled one teaches
  the reader the product is broken. The palette simply omits them: it is a search
  over things you can act on.
- **Every door converges at the destination.** The rule: a seat whose KNOWN caps lack
  `TAB_CAPABILITY[id]` is locked on arrival at `id`, whatever door it came through — a
  rail click, a g-chord, a `?tab=` arrival (the billing checkout return, the calendar
  callback, a shared link; the inbox deliberately ADOPTS a capability-locked id, unlike
  the flag-gated Agents tab), programmatic `selectTab`. `WorkspaceTabPanel` renders
  through `panelFor(TAB_PANELS, navActive, caps)` (`navCapabilities.ts`, with
  `tabArrival`), so a locked arrival lands on `shell/LockedTabPanel.tsx` instead of the
  tab and its 403. Branding is gated like the rest: a read-only seat on
  `?tab=branding` meets the lock, not the editor. The panel names the tab, the
  capability and that the seat's role lacks it, then lists who in this workspace holds
  it (`GET /api/me/capability-holders?cap=` — gated on `read`, at most 5
  `{name, email, role}` rows of this team and org, owner first: a strict subset of
  `/api/org/members`), each with a mailto Ask link carrying the exact deep link.
  No holders and a failed read are stated states (`shell/lockedDoor.ts`). Unknown caps
  still open every door, and the panel swaps to the lock the moment caps resolve
  without the capability. `selectTab` and the rail's section warm-up skip the chunk
  prefetch for a locked tab — its code never renders for that seat.

### The tab error boundary speaks the reader's language

The fallback also offers a Report action. It POSTs the workspace panel label,
current path, and any server digest to `/api/feedback`, then confirms delivery
or shows a localized failure. The thrown message stays in the browser console
and configured error sink; it is never copied into a feedback row.

`app/_components/ErrorBoundary.ts` is the fallback a reader meets when a tab's
render throws. Its three strings were hardcoded English — the only shell copy
outside the catalogs — because React error boundaries must be class components and a
class cannot call `useTranslations`. They now arrive as a `messages` prop, and
`TranslatedErrorBoundary` (a function component in the same file) resolves them from
the `errorBoundary` catalog; the caller names a label KEY (`"tab"` / `"panel"`),
never a string. The file is `.ts` with `createElement` rather than `.tsx`: `node
--test` strips types but cannot compile JSX, and that is what makes
`ErrorBoundary.test.ts` able to render the real fallback and assert the real strings
(plus the `resetKey` contract that keeps a tab switch from inheriting the previous
tab's fallback).

### The badge poll backs off; the palette has a door on a phone

- `shell/useAttention.ts` re-armed at a flat 60 s whether or not the last read
  reached the server — one request a minute for ever, from every open tab, against a
  restarting server or a laptop off the network. It now rides the tasks dock's curve
  (`shell/attentionPoll.ts`, built on `app/_lib/task-poll-state.ts`'s constants):
  60 s healthy, then 60 s / 2 m / 4 m / 8 m / 10 m capped, reset by one success. A
  hidden document skips the request without counting a failure, and
  `visibilitychange` reads immediately on return — coming back is when a stale badge
  is most visibly wrong. Pinned by `attentionPoll.test.ts`.
- Below `md` the palette's rail trigger lives inside the off-canvas `<aside>`, which
  is `inert` while shut — so on a handset the global search had no door at all. The
  mobile top bar now mounts a second `CommandPalette variant="bar" hotkey={false}`;
  exactly one instance owns the document-level Ctrl/Cmd+K (the rail's), so one
  keypress never opens two dialogs. That handler also refuses to open OVER another
  dialog (`isAnyModalOpen()`) — stacking the palette on an unsaved edit dialog let
  the reader Enter their way out of a form they were mid-way through.

### A lapsing session warns, then re-signs in over the page

A signed session lives exactly `SESSION_TTL_MS` (7 days) and only the sign-in doors
mint one, so every signed-in user's session ended mid-work once a week: the proxy
answered the next write with a bare 401, the pipeline / JD / bulk surfaces folded it
into "you don't have permission", and the only recovery was leaving the page.

- **The facts.** `GET /api/me/capabilities` also answers `session`: the caller's OWN
  `{kind: "user" | "operator", userId, email, workspaceId, expiresAt}` (`expiresAt` is
  the verified token's `exp`). The route is ungated, so the field is strictly the
  caller's own (never a hash, never another member) and is `null` in open mode, for
  the guided demo, with no signed cookie, and for an identity-less non-operator
  cookie. Pinned by `app/api/me/capabilities/route.test.ts`.
- **The decisions** are pure, in `shell/session/sessionLapse.ts` (pinned by its test):
  `phaseAt` (live, then `expiring` from `WARN_BEFORE_MS` = 10 min before expiry, then
  `lapsed`; open mode is always live and arms nothing), `lapseOnStatus` (only a 401
  lapses; a 403 is under-privilege, a 5xx an outage), `reconcileRead` (a due expiry
  re-reads the server before prompting, so a re-sign-in in another tab is adopted),
  `resolveReauth` and `resolveSwitch`.
- **The wiring** is `shell/session/useSessionLapse.ts`: one timer at the next moment
  the phase can change, a re-read on `visibilitychange`, and a 401 intake from
  `useAttention` (`reportSessionStatus`). That works because `sharedGetJson` now
  rejects with an `HttpStatusError` carrying `.status`; its message is still
  `HTTP <n>`, so existing catch sites read what they read before.
- **The surface** is `shell/session/SessionLapseDialog.tsx`, mounted once in
  `Workspace.tsx`: an amber chip with "Stay signed in" from ten minutes out, a modal at
  lapse (the chip stays, red, if it is dismissed). It POSTs to the real
  `/api/auth/login` door and maps the answer with `classifyLoginResult`; the email is
  prefilled for a user, and the operator gets a password-only form.
- **After a successful sign-in** it re-reads the facts. Same person on the same team:
  resume in place with one `notifyDataChanged()`. Same person whose login landed on
  their first team: `POST /api/auth/switch-workspace` back to the lapsed one (the
  membership-checked renewal door); anything but 2xx reloads `/`. A different person or
  kind: a hard reload of `/`, because the page's client state was someone else's.
- **Fail-closed.** Nothing here mints, renews or extends a session: the dialog's only
  way out of "lapsed" is a real re-authentication through the login door, which issues
  through `app/_lib/auth/session-issuer.ts` with its own cookie attributes. Unsaved
  form state survives only because the page is never unmounted; nothing is persisted
  server-side.

### The command palette lives on the rail

`shell/WorkspaceCommandPalette.tsx` is the Ctrl/Cmd+K search + navigator. Its
trigger is a **rail button** (icon + "Search" label, first in the rail's bottom
group, above feedback / theme / language / sign-out) — mounted on BOTH sidebars:
`WorkspaceNavDrawer.tsx` (SPA) and the link-mode `WorkspaceNav.tsx` (deep-link
pages; wrapped in `Suspense` because it reads `useSearchParams`, and it uses
`useOptionalSimulation()` so the tour command is simply absent where there is no
`SimulationProvider`). The surface is a **top-centre, chromeless dialog**
(`Modal placement="top" bare` — the launcher idiom: the eye starts at the input,
results grow down). The host owns the trigger, the shortcut and what must run while
the palette is closed (recent tabs are recorded on every switch); the open surface,
`WorkspacePaletteDialog.tsx`, owns the query, the debounced `/api/search` and the
keyboard highlight, mounts fresh on each open, and is its own chunk (preloaded on idle
and on the trigger's hover/focus; see "First load of `/`" above). While typing, entity
hits lead and the tab navigator trails.
`tasks` is a valid tab the footer opens but `NAV_GROUPS` omits, so the navigator
walk would never list it: `useWorkspaceCommandPaletteItems.ts` appends
`action-tasks` beside `action-new-intake`, offered at rest and on a match of
`tasks.label` (or the hunt tokens `tasks` / `background`), href `/?tab=tasks`.
The tour command becomes Pause or Resume and Stop while a run is live, so the
palette remains a run-control door after starting the walk.

**A failed search clears the rows.** `useWorkspaceCommandPaletteSearch.ts` reduces
each response through the pure `searchResponseState(ok, body)`
(`useWorkspaceCommandPaletteSearch.test.ts`): a non-ok status, an `error` body or an
unparseable body yields `{ hits: [], failed: true }`. It used to raise the error and
leave the previous query's hits standing — and since `paletteListView` reads
`itemCount > 0` as "settled results", nothing dimmed them, the highlight stayed on
row 0, and Enter opened a candidate the recruiter had not typed. A malformed but
successful body is the opposite case and stays a genuine zero-hit result, so the
palette may still say "no matches" for it.

The palette's resting state includes the last three visited tabs from this
browser session, alongside recent entities. It omits duplicates from the full
tab navigator and respects capability locks. Tour and new-intake palette search
aliases come from the four locale catalogs.
The About tab's preview lists its six localized chapter claims with direct hash
links to each chapter. The body is `WorkspacePaletteLedger.tsx` — the `/prototype` winner ("Ledger",
master–detail): a dense grouped index on the left (`WorkspacePaletteRow.tsx`:
glyph tile, match highlight) and a **live preview pane** on the right for the
highlighted row: kind eyebrow, the name in the display face, the destination's
quick facts, "Opens in …", and an explicit Open ↵ button. Group glyphs/tints and
the destination resolver live in `workspacePaletteMeta.ts`.

**Preview facts** — `GET /api/palette/preview?tab=<id>` or `?type=<hit>&id=…`
returns one `PalettePreview` union member (`app/_lib/palette-preview/types.ts`);
per-destination resolvers (`resolve-hiring.ts`, `resolve-library-tools.ts`,
`resolve-insights-settings.ts`, `resolve-entities.ts`, dispatched by `index.ts`)
compute 2–6 facts from the cheap tenant-scoped primitives (counts, small lists —
never `pipelineAnalytics` or a Python spawn). The branding view includes both
theme accents (`accentColor` and the derived `accentDark` twin) so highlighting
Settings → Branding shows whether the stored hex will read after a theme flip.
Operator-only tabs (billing, models,
integrations, organization, workspaces) resolve to `{ view: "restricted" }` for a
demo session (`isOperator()`); the analysis view applies the same PII masking as
`/api/analyses/[slug]`. Client side, `shell/palette/usePalettePreview.ts`
(120 ms debounce, aborting) feeds `PalettePreviewPane.tsx`,
which dispatches to one small renderer per view (`PreviewHiring.tsx`,
`PreviewLibraryTools.tsx`, `PreviewInsightsSettings.tsx`, `PreviewEntities.tsx`)
built from `previewBits.tsx` (Tiles/Tile, Row, Status dot, Chips, RankList,
`useFmt`). Copy lives under the `palettePreview` catalog namespace. Adding a
destination = one union member + one resolver case + one renderer.

**"Cheap" means the read cannot grow with the corpus.** The pane opens on a
keystroke, so a resolver's cost is a per-keystroke cost, and two of them had
quietly stopped being cheap in a way no assertion about the ANSWER could see (the
numbers were always right):

- `resolveAgents` listed the hired agents and then called `getAgentAggregates`
  **per agent** — one activity query per hire. It now reads
  `getWorkspaceAgentTotals(ws)`: one grouped read, running the same per-agent
  precedence rule (a month's rollup row is authoritative for that month; months
  without one sum their execution events), so the totals are identical.
- `resolveProfile` did `listPipeline(ws).filter(...).slice(0, 3)` — the whole
  board hydrated through `rowToEntry`, github JSON and notes included, to keep
  three rows. It now calls `listCandidatePlacements(id, ws, 3)`, a projection of
  two columns with the LIMIT in SQL.

[`bounded-reads.test.ts`](../../app/_lib/palette-preview/bounded-reads.test.ts)
pins the property rather than a number: it counts PREPARED STATEMENTS around a
resolver call and asserts the count is the same at 2 agents and at 8 (before the
fix: 3 and 9). A new resolver that loops a store read fails there.

The memo behind it lives in `shell/palette/previewCache.ts` and is keyed on
**(workspace, query)**, not on the query alone: a palette query says nothing
about whose numbers it asked for, so a query-only key let one document re-show
the previous tenant's counts for the whole 30 s TTL after an in-place team
switch. An unresolved tenant is not a key — nothing is read and nothing is
written, so the worst case is a colder pane rather than a wrong one. The tenant
comes from the shell principal (below), and changing it empties the cache. `previewCache.test.ts` pins the
scoping, the TTL boundary and the three response shapes that mean "error".
The live-refresh bus also clears the memo and re-fetches the highlighted item
after a mutation, so its count does not remain stale until the TTL expires.
An unavailable preview keeps the palette open with a Retry action that clears
the cached result and fetches the highlighted item again.
The loaded preview is a polite live region named with the highlighted item, so
arrowing through results announces the new facts without moving input focus.

The union carries **canonical slugs**, not display text, wherever the value is one
the pipeline branches on — archetype, role family, seniority (the resolvers group
straight off `role_family` / `profiles.archetype`). Renderers must put those through
`useEnumLabel()` (`enums.<group>.<slug>`, `labelize` fallback), exactly as the board,
Decisions and Matrix do; rendering them raw printed `software_engineering` / `bau` in
all four locales. Stage is the exception — `resolve-entities.ts` resolves it to the
workspace's own column label server-side, so it arrives ready to draw.

The old sidebar "Recent" group (`WorkspaceRecentsNav`) was removed; `recents.ts`
remains, feeding the palette's resting state and recording opens.

### One door for "who is looking": the shell principal

`shell/shellPrincipal.ts` owns the two facts every tenant-scoped client store
needs - the workspace this document belongs to and the caller's capabilities.
`app/page.tsx` resolves both server-side (a failure is `null`, which is the old
fetch-everything behaviour) and `Workspace` hands them down twice: as
`ShellPrincipalContext` (read by the server render and the first client render,
see `useCapabilities`) and into the module via `primeShellPrincipal` from a
`useState` initializer, so the non-React stores read the tenant synchronously.
Priming is a no-op without `window`: server module scope is shared across
requests, and a primed value there would hand one request's tenant to the next.

`recents.ts`, `palette/previewCache.ts` and `hiring/pipeline/usePipelineTenant.ts`
used to carry three copies of a `GET /api/workspaces` resolver (a route that
lists every workspace with an N+1 membership scan) to read one string. They now
ask `shellWorkspaceId()` / `resolveShellWorkspace()` and keep only their own
semantics: recents drops the legacy `kp.recents` key and flushes its queue, the
preview memo clears on a different tenant, the board adopts its legacy keys.
Unseeded - the `/jds/[slug]` and `/history/[slug]` deep-link pages mount the
palette and record recents without the shell - one shared `GET /api/workspaces`
answers all three, and a failure resolves `null` and is retried on the next call.
Pinned by `shell/shellPrincipal.test.ts` (including a source probe that no
consumer fetches the route itself).

### The bottom control dock is a two-layer toolbar with a rail

`shell/simulation/SimBar.tsx` → `SimControlDock.tsx` is the always-mounted bottom
deck. Collapsed, it is the Candi orb (`SimControlDockOrb.tsx`) — a haloed mark
carrying the awaiting-decisions beacon and the aiBusy pulse, at bottom CENTRE.
Raised, it is a fixed footer ROW: a bordered panel box, the open/close handle
above it, and the guided-demo button beyond its right border.

- **Outside the borders** (`SimControlDockRail.tsx`) — the Candi power switch
  (`DockBrand`, the only control that lowers the deck, carrying the aiBusy pulse)
  and the ONE guided-demo button on the right. Round 4 removed the logo, the
  "Control center" wordmark and the mode subtitle that used to sit beside the
  switch ("it does not bring value" — operator, 2026-08-24); the switch is
  icon-only at every width. Neither element ever hides, because each is the only
  route to what it opens; the guide button sheds its LABEL below `md` instead,
  leaving a square that still hits the touch target. The panel is `min-w-0
  flex-1`, so it absorbs the remaining width and wraps its own row rather than
  colliding with the guide.
- **The handle is the same mark in the same column in both states.** `DockBrand`
  is absolutely positioned against the footer row's top-CENTRE (`bottom-full`),
  directly above where the collapsed orb rests, and `CandiSwitch` carries a
  chevron badge naming the direction the press travels. It used to sit at the
  row's left edge, which made the one open/close control appear to jump across
  the screen when pressed and left nothing at the orb's own position marking the
  way back down. Because the handle hangs above the row and contributes no height
  of its own, the fixed frame carries `pt-14` — that frame is what
  `usePublishBarHeight` measures into `--sim-bar-h`, so without the padding the
  sim overlays that anchor above the bar would park underneath the handle.
- **Layer 1** (`SimControlDockToolbar.tsx`) — always visible inside the box: the
  "N need you" route into the decisions queue, and a compact `role="toolbar"` icon
  row of four controls. Roving tabindex: one tab stop, arrows/Home/End move FOCUS
  (never activation — half the row fires side effects), Enter/Space activates. The
  math is `nextToolbarIndex()` + `toolbarMemberCount()` in
  `shell/simulation/simControlDockLayers.ts`, unit-tested beside it. The Candi
  member is the only CONDITIONAL one and it is LAST (`CANDI_TOOLBAR_INDEX`), so
  its presence never renumbers the three fixed panels under an index the operator
  is standing on. The guide button is NOT a member of the toolbar — it is outside
  the box across a visual gap, so it owns its own tab stop.
- **Layer 2** (`SimControlDockPanelBody.tsx`) — ONE panel rendered above the row,
  keyed by a single `panel` state (`DockPanelId = "sim" | "ops" | "command" |
  "schedule" | "candi"`). Re-selecting the active control closes it
  (`toggleDockPanel()`); Escape closes it too, leaving the row in place.

**Keyboard truth, and the two surfaces that share Escape.** The whole Escape
decision is `dockEscapeAction()` in `simControlDockLayers.ts`, pure and pinned by
tests. ONE press dismisses ONE surface: the companion window is stacked above the
deck, listens on `document` (which propagation reaches before `window`, where the
dock listens) and now marks its own key handled with `preventDefault()`, and the
dock ignores an already-handled event. So Escape closes her first and the next
press closes what she was covering. Focus never falls to the body: dismissing a
panel returns focus to the control that opened it (`dockTabDomId`, which the guide
button outside the border carries too), and lowering the deck moves focus to the
orb that replaces it. There is no focus trap in either direction — the dock is
chrome, not a modal. In window mode "Ask Candi" is a TOGGLE, because the row
announces it with `aria-pressed` and that is a promise the second press undoes the
first.

| Control | Where | Opens |
| --- | --- | --- |
| Guided demo | outside-right | `SimControlDockSimFace` — phase stepper, status line, run controls (Start/Pause/Next, Stop, Reset, Step, Explain) |
| Automations | layer 1 | `SimControlDockOpsFace` — AI screen + automation pass tiles, pass strip |
| Command | layer 1 | `hiring/pipeline/CommandBar` — the free-text pipeline command line, imported, not forked |
| Schedule | layer 1 | `hiring/pipeline/SchedulerControl` — the automation clock, imported, not forked |
| Candi | layer 1 | **depends on the companion's interface mode** (`candiControl()`). In VOICE mode it toggles the `candi` panel — `companion/CompanionInputPanel`, the one-line composer, with her answer showing in the voice strip at the top of the screen. In WINDOW mode it is round 3's **action**: it calls `openDock()` on `CompanionDockProvider` and empties the slot. With no companion in the tree it is not rendered |

The `ops` panel's LABEL is "Automations"; its panel id and its i18n key both stay
`operations`, because an identifier is not a caption. The row's transitions all
live in `shell/simulation/dockPanelSlot.ts` — deliberately a plain factory, not a
`use*` hook, since the dock reaches it after the collapsed early return.

Two round-3 consolidations are worth knowing about. **Schedule was a tile inside
the ops panel** that unrolled `SchedulerControl` beneath the other tiles on its own
`scheduleOpen` boolean — the last surface in the dock that could be open beside
another one. Promoting it to a panel is what makes one-surface-at-a-time hold
*inside* the panel too. And **the guided demo had two doors to the same
`sim.start()`**: a layer-1 slot whose console carried the Start button, and a
"Guided tour" tile in the ops panel that called `sim.start()` directly. They were
one feature reached twice (the command palette's `action-tour` is a third route to
the same call). They are now the single outside-right button, whose three branches
are `guideAction()`: close the console, show it, or begin a run — after which the
ops → sim effect below reveals the console itself.

Mutual exclusion is structural, not an effect: there is one `panel` slot, so a
second panel cannot exist. Opening any panel calls `closeDock()`, and in WINDOW
mode raising the companion empties the slot in return — the chat window counts as
the competing surface in both directions. The control is omitted entirely when
`useOptionalCompanionDock()` is null (the deep-link pages render no dock), rather
than shown as a button that cannot work.

**Round V3 folded the companion INTO that rule for voice mode.** "Ask Candi" was
the deliberate exception — an action raising a competing floating window — and in
voice mode there is no competing window to raise: her answer is a strip at the top
of the screen, so the thing the footer should own is the INPUT. `candi` is
therefore a real member of `DOCK_PANEL_IDS`, and the one subtlety is that its
openness is **not stored in the `panel` state**. `companion.open` already is that
state: the strip reads it, and the command palette sets it from a surface that has
never heard of this dock. `effectiveDockPanel(stored, candi, companionOpen)` joins
the two during render — one line, no effect, and the companion wins the tie so
something that raised her from outside the row puts her input on screen with her
answer. The two effects that move the slot without a click (a guided run
beginning, and Escape) live in `useDockPanelEffects.ts`.

`useControlMode()` in `shell/simulation/simControlCenterKit.ts` no longer picks a
whole face — it picks the DEFAULT layer-2 panel on raise, auto-raises the deck onto
the sim panel the moment a run begins, and names the deck in the layer-1 subtitle:

| Mode | When | Default panel |
| --- | --- | --- |
| `sim` | a guided run is `running`, `done`, or **failed** (`error !== null`), or the page arrived at the public `/?sim=auto` entry | Guided demo |
| `ops` | otherwise | Automations |

`--sim-bar-h` (the height the sim overlays and the companion window anchor above)
is republished on every panel open/close for free: `usePublishBarHeight()`
observes the deck with a `ResizeObserver` rather than recomputing on a state
change. It tracks BOTH deck states — the raised footer row and the collapsed orb,
one call switching refs — and measures from the viewport's bottom edge rather than
reading `offsetHeight`, because the orb is a small fixed element sitting above
that edge and what the companion has to clear is the whole occupied strip. The
fallback in `app/globals.css` applies only before the first measurement.

The guided demo behind the console has its own feature doc:
[`docs/features/simulation/README.md`](../features/simulation/README.md).

`error` is part of the predicate on purpose: the walk's failure path patches
`{ running: false, error, status: "Failed: …" }` in one `setState`, so without it
the deck flipped back to `ops` in the same commit that wrote the failure and the
reason never painted — only `?sim=auto` ever showed it. `start()` and `reset()`
both restore `IDLE_STATE`'s null `error`, so the console still hands the deck
back (and `reset()` is what purges the run's `(SIM)` residue).

The guided run's screening step sends its own `SIM_SCREEN_POLICY.screenWaveOverride`
(`shell/simulation/constants.ts`) to `/api/decisions/screen-wave`. That override
carries an explicit empty `familyFloors` map: `runScreenWave` merges per top-level
field over the workspace's saved rule, and `effectiveFloor()` prefers a per-family
entry over `maxMatchToReject` — so without it a workspace that applied a calibrated
threshold to the demo role's family (`software_engineering`) silently governed the
demo's reject floor. `constants.test.ts` pins that against the real resolver.

### The guided walk reads the board, it does not assume it

Two rules the walk (`shell/simulation/useSimulationWalk.ts` + `useSimulationEngine.ts`)
now follows, because the demo is the first thing a prospect sees and a narration line
that outruns the server is the same class of problem as a marketing overclaim:

- **Stages come from the workspace's own axis, resolved by ROLE.** `getBoard()`
  reads `stages` off the `/api/pipeline` payload (the axis `getPipelineAxis()`
  resolved for this team) and the run derives its entry / screened / offer columns
  through `stageWithRole()` + `screenedLandingStage()`. Stage **ids** are stable and
  a literal id is fine; the axis **shape** is workspace data (Settings → Hiring
  composes it, ids are free-form, the `offer` column is optional), so nothing in the
  walk may assume the shipped five columns. `advanceTo()` bounds itself by that live
  axis and refuses a target the board does not have *before* the first accept —
  previously it accepted the candidate through every remaining column, extending a
  real offer and landing them on the terminal stage, on the way to failing. The
  post-screening wait keys off the stage the accept actually returned rather than the
  literal `"Interview"`. `/api/sim/inbound` files its applicant the same way
  (`stageWithRole("entry", …)`, the seam `cv-intake.ts` and `/api/apply/[id]` already
  use); `sim-inbound-scope.test.ts` pins it.
- **Every response the walk consumes is status-checked.** `okJson()` throws a
  localized, labelled error on any non-OK body, so the failure surfaces as the dock's
  "Failed: …" instead of `?? 0` coercing an error object into a zero shape. This
  matters most at the screening step: `/api/decisions/screen-wave` is
  `requireOperator()`-gated and **rejects the anonymous demo-workspace session**
  (401), refuses a commit whose approval token is missing or no longer matches the
  reviewed set (409), and 400s a rejected override — each of which used to render
  "0 matched · 0 auto-rejected · 0 advanced" over a live cohort and then log
  "passed screening" for a decision wave that never ran.

`/api/sim/offer-link` hands back an offer **capability token**, and `/api/offer/<token>`
is a public route that accepts or declines on the candidate's behalf — so it resolves
the entry in `currentWorkspace()` first and 404s otherwise, like its sibling sim
routes. Entry ids are derived (`m-<candidateId>-<jobId>`), not secret, so the scoping
is the authorization (`offer-link-scope.test.ts`).

## Why `shared/` exists

Before the refactor, three things made the tree impossible to split cleanly:

- `sub_match/MatchTypes` + `MatchShared` were imported by Hiring, Library and
  Insights;
- `app/_lib` imported *upward* into feature internals (`attention.ts` →
  `PipelineTypes`, `group-eval-run.ts` → `MatchTypes` + group-eval types,
  `candidate-timeline.ts` → `DecisionsTypes`, `archetype-registry.ts` →
  `ProfileTypes`, `templates-store.ts` → `render-template`, …);
- the shell (`simulation/`, `setup/`) reached into `sub_pipeline`,
  `sub_decisions` and `sub_organization`.

Anything with more than one feature-group consumer now lives in
`app/features/shared/`. Nothing in `shared/` may import from a feature group —
the dependency runs one way.

## Adding a tab is five declarations, and the chord is the one that bites

`WORKSPACE_TAB_IDS` (the id universe + the runtime guard), a `NAV_GROUPS` entry
(sidebar placement + label), a `TAB_CHUNKS` loader, a `TAB_PANELS` entry in
`WorkspaceTabChunks.tsx` (an exhaustive `Record<WorkspaceTabId, …>`: a missing entry is
a tsc error, not a blank panel; idea-47b71431),
and a `nav.tabs.<id>` label in all four catalogs. The **Job intake** tab
(`?tab=intake`, Library group) is the worked example.

The one non-obvious part is the `g`-chord. Chords derive from the tab id in
`NAV_GROUPS` order (`workspaceChords.ts`), so an id added to an EARLY group takes
the first free letter of its own id — and `intake` would have taken `i`, which is
Interview sim's shipped chord, cascading from there. Two escape hatches exist and
they are not interchangeable:

- `chordOverflow` demotes the tab to the two-key pass. Correct when the tab has no
  free letter to claim — but that pass is also ordered, so entering it from an
  early group shifts the two-key chords of everything after it (`intake` would have
  moved Billing's `g f i` to `g f l`).
- `chordPin` reserves a letter in Pass 0, before any derivation runs. `intake` pins
  `k` — the letter the derivation itself would reach for once `i`/`n`/`t`/`a` are
  taken — so every existing chord, single and two-key, is byte-for-byte unchanged
  and the new tab still gets a one-key chord.

**One** (`?tab=one`, first in the hiring group) is the `chordOverflow` case that
moves nothing: every letter of `one` is already a single chord, and its two-key
letter `o` is not one any later overflow tab draws, so it lands on `g f o` and every
two-key chord after it keeps its letter.

`workspaceChords.test.ts` is what makes this checkable: it pins every shipped
single letter and both two-key chords, so either mistake fails loudly instead of
silently moving someone's muscle memory.

The `?` overlay also names the always-mounted control dock's toolbar keys:
Left/Right and Home/End move focus among controls; Enter/Space activates the
focused control. Arrow navigation never triggers a control's action.

**A tab may claim a key before the workspace does.** `WorkspaceKeyboardShortcuts`
listens on `document` in the bubble phase and ignores a keydown that is already
`defaultPrevented`. A tab that owns its keys listens in the capture phase and
calls `preventDefault()` only on a key it acted on. The One lenses do this
(`app/features/one/keys.ts`, `owns()`): `?`, `/`, `1`/`2` and the arrows are the
lens's own while focus is inside the lens or on what holds it (the body, `<main>`,
the tab panel), never under a dialog. With focus on the rail, the companion or the
dock, the same key falls through to the workspace, so `?` opens the workspace
overlay there. The `g` chords are never taken: they are letters the lenses do not
bind.

## `shell/tasks/` — the AI-tasks surface

`?tab=tasks` (labelled **AI tasks**; the id, the chunk and the catalog namespace
stay `tasks`) is a client-only live view reached from the sidebar footer, not a
deep-link target — so it is a valid `WorkspaceTabId` but absent from `NAV_GROUPS`.

| File | Role |
| --- | --- |
| `TasksProvider.tsx` + `tasksProviderTypes.ts` | Mounted above the tabs: the poll, start/cancel/retry, the read/unread ack, and the health flags (`loadFailed`, `queueUnreachable`). Survives tab switches. Its state machine and schedule are `app/_lib/task-poll-state.ts` |
| `TasksIndicator.tsx` | Sidebar-footer entry: ONGOING count, unread badges, start-failure alert, load meter |
| `TasksTab.tsx` | Header, start-error banner, the filter state (shared by the live table and the history pager) |
| `TasksRunsPanel.tsx` | The recent window as ONE paginated table (`TablePager`, 20 rows) — and the dwell-ack, because this is where the visible page slice lives |
| `TasksTable.tsx` | Table shell + `ColumnFilter` headers, shared by the live window and history |
| `TasksTableRow.tsx` + `TasksRowActions.tsx` + `TasksOutcome.tsx` | One row shape for every status: progress bar + Cancel while active, outcome drawer + Retry once terminal. What the drawer SAYS is `app/_lib/task-outcome-summary.ts` |
| `TasksHistory.tsx` | Runs older than the recent window, via the shared infinite-scroll engine |
| `tasksTabHelpers.ts` (+ `.test.ts`) | Status metadata, the terminal/all status vocabularies, `sortTasks`, time/duration formatting |
| `taskSearch.ts` (+ `.test.ts`) | The free-text predicate — `taskSearchNeedle` folds what was typed, `taskMatchesSearch` tests it against the RENDERED label and the raw kind |

`TaskFlightNote` links its background-run explanation to the AI tasks tab, so a
recruiter can leave the originating surface and open the live run directly.

`GET /api/tasks` includes the task kinds accepted by the server handler registry.
The Kind filter combines that list with any legacy kind in the recent window,
so an operator can query history for a registered kind even when its latest run
has aged out of the live table.

Eleven decisions are load-bearing:

- **The search box is one predicate, and it speaks the reader's language.** The live
  window and the history trail below it are a single question, so the filter is a
  shared pure function (`taskSearch.ts`) rather than the same expression typed out in
  `TasksTab.tsx` and `TasksHistory.tsx` — two copies is how a run matches above the
  recent/history boundary and vanishes below it. It matches the label AS RENDERED
  (`renderTaskLabel`), never the stored `kp.tl:{…}` catalog reference, with the raw
  kind kept as a second haystack for an operator who knows the internal name. Needle
  and haystack are BOTH diacritic-folded, so a Czech reader searching "prubeh" finds
  "Průběh" — the previous `.toLowerCase()` made search in three of the four catalogs
  worse than in English. The needle is folded once per keystroke, not once per row.

- **Retry replays the persisted params, but only when they still resolve.**
  `POST /api/tasks/[id]/retry` re-runs a failed/interrupted/canceled row
  server-side from `params_json`. `analyze` is the one kind whose params name
  request-scoped uploads (`baseDir`, `variants[].cvPath`) that `runAnalyze` deletes
  in a `finally` on every exit, so the route stats them first and refuses (409)
  when they are gone rather than queueing a run that can only fail again.
- **The ack follows the eye, not the poll.** `seen_at` clears the sidebar's unread
  AND failed badges, so the 1.5s dwell-ack (`unseenIdsOf`, unit-tested) runs over
  the rows `TasksRunsPanel` actually drew — its page slice, already narrowed by the
  column filters. Acking the whole polled window while the table paginates 20 at a
  time acknowledged outcomes on pages the reader never turned to.
- **One door, many prices.** `POST /api/tasks` fronts every kind in `HANDLERS`, so
  the budget is per KIND CLASS (`app/_lib/task-budget.ts`): cheap 120/10min per IP,
  metered 30/10min + 90/hour per workspace, agent 6/10min + 15/hour per workspace.
  `POST /api/tasks/[id]/retry` applies the same class budget under the SAME keys —
  a replay costs what the original did and cannot double an allowance. Full
  reasoning in `docs/architecture/api-contracts.md` §1.4.
- **Both doors refuse with a code.** Start and retry answer every refusal through
  `jsonRefusal` with a `TASK_*` code (`TASK_KIND_UNKNOWN`, `TASK_BUDGET_EXHAUSTED`,
  `TASK_NOT_FOUND`, `TASK_NOT_RETRYABLE`, `TASK_REPLAY_INPUTS_GONE`) and their 500s
  through `safeJsonError`, so the dock's start-error banner resolves `errors.<CODE>`
  in the reader's language instead of painting the handler's English. Their rows are
  DELETED from `error-response-contract.test.ts` rather than lowered.
- **Terminal is final.** `finishTask` guards on `status IN ('queued','running')`
  like `markTaskRunning` and `setTaskProgress` always have, and returns whether it
  wrote. Abort is cooperative — a Python child takes seconds to die — so a handler
  finishing after a cancel used to overwrite the `canceled` row with `succeeded`
  and its result, and a run returning after the wall-clock reaper undid the
  reaper's `interrupted`.
- **An outcome speaks its kind, or says nothing.** `taskOutcomeSummary(kind, result)`
  (`app/_lib/task-outcome-summary.ts`, pure and unit-tested) returns `(label key,
  value)` lines the drawer translates. Every kind in `HANDLERS` either has a mapper
  or sits in `NO_TABLE_SUMMARY` with a stated reason, and the test fails on a kind
  that has neither — before it, one kind (`batch_screen`) had a real renderer and
  the other sixteen fell through an `Object.entries(result)` dump that printed the
  raw handler key beside `String(value)`: the whole generated JD under `markdown`,
  `cached true`, `source deterministic`, untranslated in all four locales. The
  generic path is now an allowlist of the four envelope shapes every handler shares
  (`source` / `applied` / `ok`+`total` / `cached`); a mapper reads defensively, so a
  field it cannot find produces no line rather than a wrong one. Vocabulary tokens
  render through `tasks.outcome.value.*`, so `held_for_review` never reaches a reader.
- **The poll backs off when the queue stops answering.** `pollDelayMs` is 2s while
  something is active and 6s otherwise, but after N consecutive failures it is
  4s, 8s, 16s, 32s, then a 60s ceiling — one success resets it. A flat 2s against a
  dead endpoint was 30 requests a minute per open tab for as long as the server was
  down. After the SECOND consecutive failure `queueUnreachable` flips and the sidebar
  says so: the counts and the frozen progress bar on screen are a snapshot, not live.
- **An unread poll is not an empty one.** A dropped fetch or a 500 leaves `tasks`
  at `[]` on a first load; `loadFailed` carries that third state so the panel says
  the server is unreachable instead of asserting "No recent AI tasks" over runs it
  never read.
- **One table, not two lists.** In-progress and Done used to be separate card
  lists under separate headings, with no shared sort, filters or pager. They are
  one table now; `sortTasks` (unit-tested) carries what the headings did — running
  first, then queued, then terminal runs newest-first.
- **The tab owns only tasks.** Three unrelated operator panels used to hang below
  the lists because this was "the operator's tab". They now live where they
  belong: the System health readout folded into the consolidated **Billing →
  Usage & cost** section (`settings/billing/spend/**`, which already reported
  half of it), Backup & restore into **Settings → Organization**
  (`settings/organization/OrganizationBackupPanel.tsx`), and the outbound
  `kp.ats.v1` webhook into **Settings → Integrations**
  (`settings/integrations/IntegrationsWebhookPanel.tsx`).

## `shell/setup/` — the first-run wizard

One overlay, two modes (`OnboardingExperience.tsx`): **live** on a first run
(mounted by `Workspace` when the `/` gate says so; `?onboarding=1` forces it) and
**preview** from Settings → Organization, which reads but writes nothing. Four
steps and a hand-off, crossfaded one at a time inside a centred card whose left
rail carries the brand, the stepper and the language switch:

**The intent fork (2026-09-16).** Welcome asks one question before the pitch —
"I'm hiring" / "I'm looking for a job" (`SetupWelcomeStep.tsx`, two `aria-pressed`
cards writing `state.intent`; Continue stays disabled until one is picked,
`stepSatisfied("welcome")`). Branching is a **declared predicate on the step**:
each `SETUP_STEPS` entry may carry `relevant(state)`, and company/team/pipeline/
companion declare themselves irrelevant for `intent === "seek"`. `relevantSteps(state)`
(`setupSteps.ts`) is the ONE authority — the rail, the phone counter, the live
announcement, `canAdvance`, the reachable ceiling and the finish fold all index into
it (positions are positions in the relevant sequence; identity is the id). A seeker
walks Welcome → Hand-off (the seek variant of `SetupHandoffSummary.tsx`: "your job
search starts with your CV", one exit), `finishPartsFor(state)` lets `finish()` write
only the language (`setupOnboardingFinish.ts`), and after the stamp the host
`router.push("/me")` instead of refreshing the recruiter workspace. The draft persists
the intent and restores it FIRST, since the step count a restored position clamps to
depends on it (`setupDraft.ts`). The hire path is byte-for-byte what it was;
`setupSteps.test.ts` pins both sequences. **The fork exists only where the seeker module
does** (`KP_JOBSEEKER=1`, read once in `app/_lib/jobseeker/enabled.ts`): `app/page.tsx`
seeds `SetupSeekOfferContext` (`setupSeekOffer.ts`, default `false`), and without it the
Welcome step draws no fork, the run starts already answered `hire`, a restored `seek`
draft folds onto `hire` and nothing can finish on `/me` (`setupSeekOffer.test.ts`).

**The seat (2026-09-23).** The `/` gate fires per user and a redeemed invite lands on
`/`, so an invited teammate meets this wizard too. Each step whose answers need a
capability declares it (`requires` on `SETUP_STEPS`: company -> `org:manage`, team ->
`members:manage`, pipeline -> `pipeline:write`), and `SetupState.seat` holds who is
answering: the caller's capabilities, read once from `GET /api/me/onboarding` (the
same response as the draft scope; `seat.capabilities` is `callerOrgCapabilities()` ∪
`callerCapabilities()`, the two resolvers the finish doors gate on).
`relevantSteps(state)` filters on the intent AND the seat, so an invited recruiter
walks Welcome -> Pipeline -> Candi -> Hand-off and an admin keeps Team but not
Company (`org:manage` is owner-only, `roles.ts`). `finishPartsFor` writes the
org-wide language only for a seat holding `org:manage` (the rail's switch already set
the personal cookie), the hand-off reads "You're ready to start" when no Company step
was walked (`setup.handoff.join.*`), and `handoffExits(seat)` drops the guided-tour
tile for a seat without `TOUR_CAPABILITY` (`setupSeat.ts`). A null seat (the read is
in flight or failed, and always in preview) is the owner's full run: the mirror fails
open like `navCapabilities.ts`, and the server stays the enforcement. Open mode and an
operator session fold to owner, so the keyless first run is unchanged.
`PUT /api/brand` now asks `org:manage` too (a coded `FORBIDDEN_CAPABILITY` 403), so an
accent can no longer re-skin the org from a non-owner seat.

**Finish ends on a receipt (2026-09-23).** kp sends no invite mail: `POST
/api/org/invites` mints a tokenized accept link and nothing else, so an invite staged
on the Team step reaches nobody until the operator shares its link. `sendSetupInvites`
keeps each landed invite's token and every answer's HTTP status, and
`persistOnboardingSetup` returns the whole run (the fold, the per-part results, the
per-invite results). `finishReceipt(run, origin)` (`setupFinishOutcome.ts`) turns it
into what the operator must act on: one `copyInviteUrl` link per landed invite (a
landed invite whose token did not come back is counted, pointing at Settings ->
Workspaces), and each part that did not land, split by `isRetryable` - no code, 429 or
a store `*_FAILED` can be retried; any other code is a decision; a code-less non-2xx
from the invite route (its no-team 409, its cross-org 404) is permanent unless it is
429/5xx. When there is nothing to act on, `finishNext` says close and the wizard
closes exactly as before (the keyless e2e stages no invites). Otherwise
`SetupFinishReceipt.tsx` replaces the step grid in the `SetupLeaveConfirm` slot:
copyable links (a copy failure is toasted, never logged - the link is a capability),
the failures by part and code in the reader's language, and **Retry** only when a
failure is retryable. Retry runs `finishRemainder(state, run)` - only the failed
retryable parts and only the refused retryable addresses, so a landed invite is never
re-minted and a landed org name never re-written - and `mergeFinishRuns` folds it
back. The draft clear and the `completed` stamp moved out of `finish()`'s `finally`
into one `settle()` that a receipt-less finish or the receipt's **Done** reaches, so a
partial finish keeps its answers and the board's resume door until the operator has
seen what failed. The tour tile passes `sim.start` as `finish(after)`, so the demo
starts once the run has closed, never beside the writes. The hand-off meta counts
"invitation links to share after setup", not "teammates invited".

**`/me` is the seeker's shell** (`app/me/layout.tsx`): its own route, OFF unless the
install sets `KP_JOBSEEKER=1` (`proxy.ts` rewrites every `/me/**` and `/api/jobseeker/**`
path to an address no route owns, so it answers exactly what an unknown route answers;
the layout's `notFound()` repeats the gate one layer down, and the `jobseeker_scan` clock
job is neither run nor listed), then gated by `isOperator()` else 404 exactly like `/control`, `instant = false`, a
`TranslatedErrorBoundary` around the page and no Companion dock. The pages draw their
own chrome — the flow's top bar and numbered step rail
(`app/features/jobseeker/sieve/SieveFrame.tsx`, the shared appearance/language
preferences in its foot, hidden for print). It reuses the root layout's providers and nothing from
`Workspace.tsx`. The profile & CV studio it hosts is documented in
[`docs/features/jobseeker/README.md`](../features/jobseeker/README.md).

| Step | Asks for | Persisted by `finish()` |
| --- | --- | --- |
| Welcome | nothing (the pitch) | — |
| Company | org name (**required**), optional accent + logo | `setOrgName`, `PUT /api/brand` (reported, see below) |
| Team | invites (optional) | `POST /api/org/invites` per row |
| Pipeline | the board's columns (optional) | `POST /api/pipeline/stage-migration`, **only when changed** |
| Hand-off | how to begin (tour / solo — the tour carries a `Recommended for a new workspace` Badge) | stamps `POST /api/me/onboarding` when the run closes (straight away, or at the finish receipt's Done) |

The Company step previews a valid logo URL beside its field before finish;
failed image loads hide the preview, and editing the URL retries it.
The Team invite field accepts pasted email lists separated by whitespace,
commas or semicolons, adds unique valid addresses, and leaves invalid entries
in the field for correction.
**The Company step's one required field says where the name is read, and opens
prefilled only when that is honest** (`SetupCompanyStep.tsx`). The hint
(`setup.company.nameHint`) is wired as the input's `aria-describedby`
description, not loose text beside it: leaving the field empty keeps the seed
default as the workspace identity on every generated JD, offer and candidate
mail, and until now only the reachability of that consequence was visual. The
field is also seeded once, on the step's first paint and only while it is empty,
from `readClientOrgName()` — the `kp_org_name` cookie, i.e. a name a human on
this deployment actually chose on Settings → Organization. `DEFAULT_ORG_NAME`
(the ČS seed corpus's fallback) is deliberately NOT seeded: a wrong company name
a candidate later reads is worse than a blank required field, so an untouched
deployment still opens empty. The organization ROW's name — what
`registerAccount` stores from signup, or its email-domain default — would be the
better source and is not reachable from the client: nothing puts it on the wire
(`GET /api/me/getting-started` answers only the boolean `company` plus
`companySignal`), so seeding from it would take a new read on an existing
`/api/me/*` route.

Two rules the steps share. **Language lives in the rail**, not in a step — see
[`localization.md`](./localization.md#choosing-the-app-language). And **no step
offers a skip button**: `stepSatisfied()` (`setupSteps.ts`) gates only `company`
(an org name) and the *validity* of the pipeline axis, so on Team and Pipeline
pressing Continue IS the skip. Leaving the wizard entirely has exactly one
affordance — the close control on the card (plus Escape, which means the same
thing). Everything else (a per-step "Skip for now", an *Optional* tag under the
rail labels, a "Skip setup" ghost button beside Continue on Welcome, a "Step 1 of
5" counter beside the rail that already draws one) was a second way to say
something the card already says, and is gone. **Below `md` the rail is hidden**,
so there the counter is not a second voice but the only one: a compact
`setup.rail.stepOf` line sits above the step pane beside the step's label,
`md:hidden` and `aria-hidden` (the position is already spoken twice — the
persistent live region and the sr-only span inside the step heading). The rail obeys
that same gate through ONE number: `OnboardingExperience` hands the wizard a
high-water mark **capped at the current step whenever its required input is
unsatisfied**, so clearing the org name after advancing greys the rail back out
instead of leaving an open door past the field the footer is blocking on.
Backward navigation is never capped.

**Leaving is confirmed once, and it is reversible.** The close control and Escape
used to write the skip stamp immediately, and that stamp is permanent: the `/`
gate never re-fires for a stamped principal, and Settings → "Preview onboarding"
persists nothing by design — so the reflex Escape on a first load cost the
operator the whole flow, and company name, brand, invites, board columns and
Candi's memory had to be rebuilt one screen at a time through Settings. In **live**
mode both now raise a confirmation (`setup.leave.*`) whose *Leave setup* does
exactly what the close control used to; *Keep setting up* returns to the step
untouched. **Preview still closes immediately** — a walkthrough that writes nothing
has nothing to confirm, and a confirmation there would teach the operator to
dismiss the one that matters.

The confirmation **replaces the card's body** (`SetupLeaveConfirm.tsx`) rather than
stacking a `<Modal>` over it, for two reasons that are each sufficient: Modal
portals to `document.body` at `z-50` while the overlay is `--z-onboarding` = 60, so
it would paint *underneath* the thing it confirms; and a second `useDialogA11y` on
the stack gates Escape/Tab but does not make the layer below inert, leaving the
step's inputs Tab-reachable behind the question. Replacing keeps ONE dialog on the
stack, puts exactly two buttons inside the trap, and lets Escape keep its meaning
(`cancelLeave` while the pane is up, `onClose` otherwise). Focus moves to the
pane's heading on open and back to the step's heading on cancel — the same move
every step change already makes. The card's body height is one constant shared by
both panes, so answering the question does not resize the surface.

**The way back in** is the **empty Pipeline board's resume affordance**. It reopens
this host in live mode through `setup/onboardingReopen.ts` — a named window event,
the same shape `shell/live-refresh.ts` uses, because `Workspace` owns
`onboardingOpen` and the board renders several tabs deep inside the tab panel.
(`?onboarding=1` is not that path: `onboardingOpen` is seeded with `useState`, which
a re-render with a new prop never re-runs, and the param would reopen the wizard on
every later reload.)

**Whether to offer it** is one boolean, `shell/setup/useSetupUnfinished.ts`: it
reads `GettingStarted.setupFinished` off `GET /api/me/getting-started` and answers
`false` until the read lands, so an operator who finished never sees a resume prompt
blink onto their board. That field is a **stored flag** rather than a workspace
fact — from `onboardingFinished()` in `_lib/auth/onboarding-gate.ts`, which reads the
"completed" stamp under the same user-else-workspace split the gate uses. A **skip
does not count**: that is exactly the state this door exists to undo, and skipping
first and finishing later reads as finished because both stamp writers keep
"completed" winning over a later "skipped". Nothing derivable could answer it —
every answer the wizard collects is reachable through other doors, so no combination
of artefacts distinguishes a finished setup from the same state assembled by hand.
The wizard's `finish()` calls `notifyDataChanged()` once the stamp has landed, so
taking the door and finishing closes it within milliseconds rather than on a poll.

> **A Getting-started checklist used to carry this door** (`GettingStartedCard`,
> `setupGettingStartedModel.ts`, copy under `setup.checklist.*`) — five derived rows
> on the Pipeline board, `finishSetup` first. It is **deleted**. On a fresh workspace
> it rendered directly above the empty board's own upstream links, so a first-run
> operator met **two competing to-do lists** and had to rank them. The board's own
> empty state won: it is the surface the operator is already looking at. Only the
> door moved — the reopen channel, the stamp reading and `setupFinished` are
> unchanged.

**`finish()` is best-effort per step, never silently so**
(`setupOnboardingFinish.ts`). Each write is allowed to fail without sinking the
rest, but the closing claim is ONE truthful fold of all of them
(`setupFinishOutcome.ts`): every write reports a `SetupPartResult` — `landed`,
`skipped` (an empty invite list, an untouched axis, a blank name: legitimate
answers) or `refused` with the server's machine CODE — and `foldSetupOutcome()`
turns those into the toast. All landed → `setup.toast.saved`; anything refused →
`setup.toast.partialLead` followed by one line per part naming **what** did not
land and **why**, the reason resolved from the code through `useErrorMessage()`
so it arrives in the reader's language.

This matters because none of these writes throws. `setOrgName`/`setOrgLanguage`
return `{ ok: false, code: "ORG_SETTINGS_FORBIDDEN" }` when the caller lacks
`org:manage` (`_lib/org-actions.ts`), `POST /api/org/invites` refuses per address
(400 malformed, 403 above the caller's role, 409 already a member) and the axis
write can answer 409 — a finish that only watched for exceptions closed on a green
"your workspace is set up" while the workspace kept the seed default as its
identity on every generated JD, offer and candidate mail. Invite results carry the
**address** as well as the code, so the partial line names the invitee that was
refused. The Team step keeps the first half of that bargain by refusing to stage
an address the route would reject at all (`SetupInviteEditor.tsx`), so the common
mistake is caught where it is made rather than four steps later.

Candi's memory consent was the last write in this wizard still fire-and-forget,
and it is now the sixth part of the fold (`companion` in `SETUP_FINISH_PARTS`,
label `setup.finish.part.companion`). `persistCompanionConsent()` used to
`await fetch("/api/companion/brain", …)` inside a bare catch, on the argument that
the question is re-askable — but nothing re-asks it: the wizard runs once and
there is no consent control in Settings, so an operator whose "yes" was refused
learned of it weeks later from the dock's "memory off" line, with nothing to
connect it to. And `fetch` resolves on a 403 and on a 500, so the old shape did
not catch even the cases it was written for. Skipping the step still posts nothing
and reports `skipped`; only a choice that was MADE and did not land reaches the
closing sentence, with its code resolved like every other part. Pinned in
`setupOnboardingFinish.test.ts` (skip touches no network, landed says nothing, a
403 carries `FORBIDDEN_CAPABILITY` into the fold, an unparseable 500 and a network
fault both refuse with a null code, and the choice is posted verbatim).

`brand` is the fifth part, and it is in the fold for the REFUSAL only. The accent
and the logo are decoration the operator can redo in Settings in one click, so a
brand that lands says nothing in the closing sentence — but `PUT /api/brand`
refuses an accent it cannot paint legibly in **both** themes
(`BRAND_ACCENT_ILLEGIBLE_LIGHT` / `BRAND_ACCENT_ILLEGIBLE_DARK`) or a logo URL it
cannot store (`BRAND_LOGO_INVALID`), and `persistSetupBrand()` used to fire that
write and discard the response under a comment reading "brand is a nice-to-have".
That was true of a failure and false of a refusal: the wizard closed green over a
brand the server had never stored, and the operator's next clue was the app still
wearing the default color. A network fault reports the same way, with a null code,
because nothing was stored then either. The Company step keeps its half of the
bargain the way the Team step does — its custom-color picker asks
`accentIsLegible(hex, "light")` **and** `deriveDarkAccent(hex)` before accepting a
pick, so the two-theme rule is enforced where the color is chosen rather than four
steps later (docs/design/README.md, "The custom accent, in both themes").

**The wizard survives a reload** (`setupDraft.ts` + `useSetupDraft.ts`, live mode
only). Answers are mirrored into `sessionStorage` under a key scoped to the
principal — `GET /api/me/onboarding` answers the same user-else-workspace identity
the stamp writes under, because session storage outlives a logout inside one tab
and the next person to sign in must not inherit a half-typed setup. Only the
operator's own answers travel (name, accent, logo, invites, consent, the axis
*draft*, the step); `pipeline.stored`/`counts` and the brain probe are re-read from
the server, so the dirty check keeps comparing against real truth. Restoring a
saved draft updates a persistent screen-reader status region. The merge lets
anything typed in this mount win over the restored value, and finishing or
dismissing clears the slot — a dismissal is an answer, not an interruption.

**It is a real dialog.** The overlay uses the shared `useDialogA11y()` (focus in
on open, Tab trapped, Escape dismisses, page scroll locked), so it joins the same
stack every other modal is on instead of running a bare `keydown` listener beside
an `aria-modal` it never enforced. Each step change moves focus to the step's
`<h2>` (`SetupWizardStepPane.tsx`, remounted per step so the move happens after
the crossfade) and updates a persistent `aria-live` region with
`setup.aria.stepAnnounce`; the org-name field therefore carries no `autoFocus` —
two effects racing for focus on one commit is a coin flip, and the announcement
has to win.

**Step 4 replaced a "First role" step** that collected the inputs of a real
backgrounded JD build. Authoring a job description belongs in the Library, where a
build has a ledger, a retry and honest engine caveats, and the Library tab is one
nav click away. The board's shape took its place because it is the one
decision every later screen depends on, it is cheap while nothing is on the board,
and nothing else asks about it at first run. Its editing rules are NOT a second
copy — `shared/pipelineAxisDraft.ts` is the same model Settings → Hiring uses, and
`shared/usePipelineAxisCopy.ts` the same words (which is why both files sit in
`shared/`: two feature groups now edit one axis). The wizard narrows it rather than
forking it: the entry and terminal columns cannot be removed or re-roled, and an
occupied column cannot be dropped, so no click in the step can produce a shape the
server would refuse. A preset that removes columns first lists their names for
confirmation and disables Apply while any removed column is occupied. That covers the presets too
(`setupPipelinePresets.ts`): *With a work sample* adds its column only when the
loaded axis has room for one (`AXIS_MAX_STAGES`) and does not already carry a step
by that name — in preview mode `base` is a real workspace's board, and either case
would otherwise hand back a draft `axisProblems` refuses (`tooMany`,
`duplicateLabel`) and leave Continue dead on a one-click path.

The step is **read-only first**. It opens on `SetupPipelineJourneyView` — a vertical
walk down the funnel where each stop carries its stage-role glyph, its name, its
role and one plain sentence saying what happens there
(`hiringPlan.roleMeaning.*`, served by `usePipelineStageRoleMeaning`) — and
*Change these steps* swaps in `SetupPipelinePresetsVariant`: three named shapes,
one chain showing the result, then the row-by-row editor. That editor's row is
`shared/PipelineStepRow.tsx`, the same row Settings → Hiring draws.

The journey won a `/prototype` round against a columns-preview of the same axis
(deleted): a first-run reader does not recognise the board yet, so explaining the
process beat rehearsing a screen. Nothing in the view is uppercase — `text-meta`
is a form-section marker, and this step is prose.

## The root document — what `app/layout.tsx` decides for every page

Above every tab, every candidate token door and every marketing page sits one
layout, and four of its decisions are contracts rather than implementation
details. They had no assertion anywhere until `app/shell-headers.test.ts` (unit,
source-derived) and `e2e/shell.spec.ts` (over the wire, in the keyless CI subset)
landed; before that a regression in any of them shipped silently.

**1. `<html lang>` and the language alternates.** `lang` is the per-request
locale from `i18n/request.ts` (cookie → `Accept-Language` → `en`). Shared
candidate links carry `?lang=`, which `proxy.ts` translates into the
`NEXT_LOCALE` cookie, so the second click keeps the language. The document now
also declares `alternates.languages` for all four locales plus an `x-default` —
relative, so each route advertises **its own** alternates rather than the site
root's — which is what stops a crawler reading `/jds/<slug>?lang=cs` as a thin
duplicate of the English page. `og:locale` maps the same four (`OG_LOCALE`); a
locale added to `i18n/locales.ts` and forgotten there falls back to `en_US`
silently, so keep the two in lockstep.

**2. The pre-paint theme bootstrap.** An inline script, evaluated before first
paint (a React effect would run after it, which is a visible flash): an explicit
`kp-theme` choice in `localStorage` wins, otherwise `prefers-color-scheme`
decides. It now carries the request's CSP nonce — see §1.5b of
[api-contracts.md](api-contracts.md) for where that comes from.

**3. Which pages the dark theme may never reach.** `THEME_FIXED_ART_PATHS` in
the layout. The membership test is mechanical: **a route whose `page.tsx`
renders a component out of `app/landing/`** — the one directory
`npm run design:check` exempts from the token law, i.e. a fixed art direction in
literal hexes with no `dark:` variants. That is `/about` and `/market` today;
`/` is the fourth case and cannot be decided by path, since it serves the landing
only to a visitor without the `kp_entered` cookie (the same signal `app/page.tsx`'s
server gate reads). `app/shell-headers.test.ts` derives the set from the source
tree and fails when the list falls behind it — which it had: `/market`
(MarketPulse, 87 literal hexes) shipped outside the list, so a dark-preference
visitor got `data-theme="dark"` over artwork that cannot follow. The other three
indexed pages — `/trust`, `/privacy`, `/terms` — are fully token-based and
correctly render in both themes.

**4. The icon.** `app/icon.svg` is served at `/icon.svg?<hash>` and linked from every
document, but browsers, feed readers and unfurlers probe the well-known
`/favicon.ico` root path unprompted — which answered 404. `next.config.ts`
`redirects()` sends it to `/icon.svg` (the static-file convention keeps the extension; the bare `/icon` route is the generated `icon.tsx` variant this app does not use), temporary rather than permanent so the icon
convention can change without fighting a 308 cached in every visitor's browser.

## Pinned filenames

These are imported by path from outside their owning directory (the shell or
a route page) — renaming them requires a coordinated cross-tree update, not a
local one: `hiring/pipeline/CommandBar.tsx`, `hiring/pipeline/SchedulerControl.tsx`,
`hiring/pipeline/PassPreviewModal.tsx`, `hiring/decisions/GroupEvalModal.tsx`.

Some tests read component source as *text* rather than importing it (path-
and-string assertions) — a rename or split must update these too:
`tools/devcases/DevTab.approve-error.test.ts`,
`insights/analytics/analyticsCalibrationFamilyApplyGate.test.ts`,
`tools/analyze/analyzeJdLibraryState.test.ts`,
`tools/analyze/analyzeDesignSurface.test.ts`,
`hiring/decisions/groupEval/groupEvalComparisonLeadCrown.test.ts`, plus
`app/api/jds/save/save-ingest-contract.test.ts` and `app/_lib/fit-thresholds.test.ts`
outside the features tree.
(The four `app/features/**` ones were themselves renamed by the refactor — the area prefix is part
of the new naming convention. `rg -l readFileSync --glob '**/*.test.ts*' app/`
lists all 109 source-reading tests if you need the full set.)

## Outcome, as landed

| Group | `.tsx` | `.ts` | LOC |
|---|---|---|---|
| hiring | 139 | 60 | 21832 |
| library | 55 | 41 | 9276 |
| tools | 81 | 55 | 13486 |
| insights | 51 | 14 | 6809 |
| settings | 25 | 16 | 3884 |
| shell | 50 | 43 | 9087 |
| shared | 2 | 13 | 2031 |

At landing: 403 `.tsx` files, none over 200 lines (largest exactly 200);
`tsc --noEmit` clean, 2401/2401 unit tests, i18n parity 4126 keys × 4 locales,
eslint byte-identical in count/breakdown to the pre-refactor baseline, dev-server
smoke of `/`, `/diagrams`, `/about`, `/?tab=analytics` all 200.

## Drift since landing (found 2026-07-30)

The 200-line cap has crept on 5 files as features grew — this is normal
maintenance drift, not a broken refactor, but worth a cleanup pass:

- `hiring/decisions/groupEval/GroupEvalComparisonTable.tsx` — 267 lines
- `tools/devcases/DevLifecycleRow.tsx` — 212 lines
- `hiring/channels/ChannelsCommsTable.tsx` — 203 lines
- `shell/WorkspaceCommandPalette.tsx` — 202 lines
- `hiring/decisions/groupEval/GroupEvalPerCandidateTabs.tsx` — 202 lines

None are large overruns (worst is +67 lines); splitting them the same way the
original refactor split larger files would restore the invariant.

## Known drift `context-map.json` should already reflect

The original refactor plan noted `context-map.json` would go stale
immediately after the move (it pinned 214 exact pre-refactor paths). The map
now shows the new `app/features/{hiring,insights,library,settings,shared,
shell,tools}/**` paths, so that regeneration has already happened — treat the
map as trustworthy for this area going forward, not as a hangover from the
refactor.

Historical artefacts (scan reports, `uat/**`, harness vaults,
`.claude/commands/backlog/*.md`) may still cite pre-refactor paths
(`sub_pipeline/`, `sub_jobs/`, etc.) — these are records of what was true at
the time and are deliberately left alone.

## Dev compile cost — what is actually slow, and what is not

**Read the table before optimising anything here.** Measured 2026-08-07 with
`scripts/perf/devbench.mjs` (cold = `.next/dev/cache/turbopack` wiped; each run
fetches `/`, the 10 APIs the page really calls, and every `_next` asset in the HTML):

| Scenario | Boot | First `/` | Assets | Total |
| --- | --- | --- | --- | --- |
| Restart, **persistent cache intact** | 0.7 s | 4.2 s | — | **4.9 s** |
| Restart, **cache wiped** | 0.7 s | 10.9 s | 24 files · 6.4 MB · 1.5 s | **13.0 s** |
| Warm `/` (already compiled) | — | **0.14 s** | — | — |
| Warm API (`/api/attention` … `/api/comms`) | — | 7–212 ms | — | — |
| First fetch of **all 30 tab chunks** | — | 12–56 ms each | 20.7 MB | **0.67 s** |

Three conclusions that keep getting re-litigated:

1. **Steady state is already fast.** A restart is ~5 s, a compiled page 140 ms, a
   tab switch 12–56 ms. Turbopack's filesystem cache (`.next/dev/cache/turbopack`,
   on by default since 16.1) is what buys this — **never `rm -rf .next`** to "fix"
   a dev problem; it converts a 5 s restart into a 13 s one.
2. **Tabs do not compile on demand.** Turbopack's lazy bundling is per *route*, not
   per dynamic chunk: `/` builds all 23 tab chunks (~20 MB) with the page, so by the
   time you click a tab its chunk is already on disk. "Each tab recompiles" is not a
   real effect — what looks like it in the log is a route's *first* compile.
3. **A 40 s+ compile means mass invalidation, not a slow bundler.** After a
   316-file commit the trace showed `ensure-page /page` = 41.0 s. Two `GET /` lines
   (43 s and 21.3 s) in that log were **one** compile — the second request started
   20 s in and ended at the same instant. Read `.next/dev/trace` before believing a
   dev-log number: `handle-request` spans overlap, `compile-path` does not.

### Turbopack config flags: measured, none of them help

Against the 13.0 s cold baseline, on `next@16.3.0-canary`:

| Flag | Result |
| --- | --- |
| `turbopackFileSystemCacheForDev` | **already `true`** by default — this is the 4.9 s restart |
| `optimizePackageImports` | Next already auto-applies `lucide-react` + `recharts` (`server/config.js`); the repo's 780 lucide import sites are covered |
| `turbopackSourceMaps: false` | 11.1 s — no win, loses dev stack traces |
| `turbopackMemoryEviction: false` | 11.4 s — no win |
| `turbopackRemoveUnusedExports/Imports: true` | **crashes** — Turbopack panic, "export usage not found" on the server-actions loader |
| `turbopackModuleFragments: true` | **crashes** — breaks `@sentry/react`'s `ErrorBoundary` export |

Both crashing flags are dev-default `false` for a reason; do not enable them.

### Why `/` is the expensive route

`app/page.tsx` reaches **983 first-party modules** — 234 statically, 749 only via
`next/dynamic`. That is the whole product behind one URL, which is inherent to the
`?tab=`-driven single-page workspace: `WorkspaceTabChunks` names all 23 tab loaders
at module scope. Shrinking this means changing that architecture, not adding a flag.

Non-config factors that dominated the worst observed runs, in order: a mass source
change invalidating the cache; **other `next dev` servers on the same box** (three
were live on :3001/:3002/:3005 holding 6.6 GB); and Windows Defender real-time
scanning a 768 MB cache directory with no exclusion.

### API route graphs

`next dev` compiles a route's **entire module graph** on first hit, with no
tree-shaking. Measured 2026-08-06 against the running dev server, the cost tracks
graph size almost linearly:

| Route | Graph | First hit | Warm |
| --- | --- | --- | --- |
| `/api/comms/relay` | 8 modules · 34 KB | 1.9 s | 7 ms |
| `/api/health` (before) | 55 modules · 718 KB | 25.6 s | 132 ms |
| `/api/schedule` | 132 modules · 1.34 MB | 22.6 s | ~30 ms |

`application-code` in the dev log stays in the low hundreds of milliseconds
throughout — it is compilation, not data. Warm, the whole Pipeline/Channels API
surface answers in **269–343 ms across 9 endpoints (~300 KB)**.

**What inflates the graphs: `app/_lib/db.ts`.** It is an `export *` barrel over 17
store modules — 52 first-party modules, ~707 KB of source — so *any* importer
compiles the whole data layer. 174 API routes exist; **112 still import the barrel
directly**, and the median route graph is 58 modules.

Worse, the barrel reached routes that never touch the DB, through hub modules.
`/api/attention` (badge counts) pulled it via
`attention.ts → job-ingest.ts → llm-config.ts → ./db`. Cutting the barrel import in
those hubs is the highest-leverage fix, because it shrinks every route downstream
at once:

| Module / route | Before | After |
| --- | --- | --- |
| `app/_lib/llm-config.ts` | 57 modules · 734 KB | 13 · 179 KB |
| `app/_lib/job-ingest.ts` | 60 · 763 KB | 20 · 219 KB |
| `/api/attention` | 68 · 863 KB | 43 · 560 KB |
| `/api/health` | 55 · 718 KB | 14 · 180 KB |

**The rule: import the slice (`@/app/_lib/db/pipeline`), not the barrel
(`@/app/_lib/db`)** — in `app/_lib/**` hub modules especially, where one import
taxes every route downstream. `import type` is free (erased before bundling), so
type-only barrel imports need no change.

Nothing used to re-read these graphs, which is how the rule above erodes
silently: a barrel import back in a hub re-inflates a hundred routes and every
gate stays green. Two things now read it back:

- **The rule itself is linted.** `eslint.config.mjs` restricts
  `ImportDeclaration[importKind!='type'][source.value='@/app/_lib/db']` at
  `error` across `app/**` and `packages/**` (tests exempt — a test file is never
  compiled into a route). Zero violations when it was added, so anything it fires
  on is new, and it runs wherever `npm run lint` runs: ci.yml's node-quality job
  and `.githooks/pre-push`. `import type` stays legal, because it is free.
- **The graph itself is measurable.** `scripts/perf/check-budget.mjs` walks the
  same first-party graph statically (no build, no server, no `node_modules`) and
  holds each route to a recorded ceiling. It is not yet calibrated or wired into
  CI — see [`../development/performance-budget.md`](../development/performance-budget.md)
  for the two steps that make it a gate.

Both follow-ups are now done (cfdf06b6): the barrel sweep rewrote 178 files to
slice imports — **one** non-type importer of `@/app/_lib/db` remains — and
`plannedInterviewMinutes` moved into the leaf `app/_lib/interview-planned-minutes.ts`,
so `/api/schedule` no longer drags in `interview-run.ts` (115 modules · 1.14 MB).
That work is why every API route in the table above now answers in 7–212 ms warm;
it did **not** move `/`, which is bounded by the 983-module page graph instead.

**The task hub (2026-11-09).** `app/_lib/tasks.ts` — imported by every route that
starts or polls a background task — used to import its runners, so its own graph was
**236 modules** (the automation engine, the devcase, JD-build, interview-prep and
group-eval graphs) and those routes formed the whole fat tail of the API group.
Every `TaskKind` now delegates to `externalRunner(kind)`; the implementations are
registered at boot by `late-bound-boot.ts` (`registerQueueRunners`, called from
`instrumentation-node.ts` and the unit-test DB bootstrap) and the board batches plus
`score_entry` live in `task-batch-run.ts`. The hub keeps only what the queue needs —
labels, tenancy, cancel hooks — and walks **43 modules**. One more cut rode along:
`jd-build-start.ts` named a type through `import { type JdBuildOptions }`, which the
walker (correctly) counts as a value edge onto `jd-build-run.ts`; as `import type` it
costs nothing. Measured from a clean `git archive` export by the perf walker:

| `app/api/**/route.ts` (317) | min | median | p95 | max | mean |
| --- | --- | --- | --- | --- | --- |
| modules, before | 6 | 64 | 253 | 263 | 88 |
| modules, after | 6 | 62 | 150 | 206 | 72 |
| KB, before | 200 | 997 | 3,424 | 3,547 | 1,359 |
| KB, after | 200 | 957 | 2,246 | 2,891 | 1,165 |

The routes left above the p95 are ones that *execute* a heavy engine themselves
(`interview/create` → `interview-invite`, `role-runs/*` → `role-run-live`,
`interview/*` → `interview-scorecard-commit`), not ones a hub taxes. `perf-budget.json`
holds the gain: the group ceiling went from 231 modules / 3,132 KB to the new p95 plus
slack (173 / 2,583), those seven routes are named overrides, and `--tighten` lowered
the 32 existing overrides and the `app/page.tsx` entry (1,984 → 252 modules; it had
never been re-tightened after ADR 0032 stopped counting deferred `import()` edges).
`late-bound-boot.test.ts` pins the hub: no runner and not `db/pipeline.ts` on its
graph, and at most 60 modules.

### Layer boundaries — which context may import which

The barrel rule above is a *cost* rule. Three further import rules are *layering*
rules, and they exist because `context-map.json` splits this tree into 143
contexts across 17 groups while nothing read that split back: an agent scoped to
one context could wire any module to any other and only review would notice.

Each context in the map carries a `category` (`ui` · `api` · `lib` · `data` ·
`test`), and that category is the layer axis. The rules are keyed to the
**directory layout** those categories describe rather than to the map's
per-context `file_paths`, which are a generated snapshot (2026-08-21) that would
make the rules go red on a rename instead of on a coupling mistake.

| Rule | Scope | What it blocks |
| --- | --- | --- |
| `NO_ROUTE_HANDLER_IMPORT` | `app/**`, `packages/**` | importing an `api/**/route.ts` — a route is an HTTP entry point, not a module, and importing one runs its side effects in your graph |
| `UI_NO_DB_VALUE_IMPORT` | `app/features/**`, `app/_components/**` | a **value** import of `_lib/db/*` from a UI module (`import type` stays legal — erased, free) |
| `PACKAGES_NO_APP_IMPORT` | `packages/**` | any import of `app/**`, including `import type`, because the breakage is to source portability rather than to bundle size |

All three are `error` in `eslint.config.mjs`, so they run in `npm run lint` —
`ci.yml`'s `node-quality` job and `.githooks/pre-push` — and a violation is a
failed build, not a review comment.

**Each started at zero**, verified across `app/` and `packages/` before it was
written, counting `import type` separately from value imports: every one of the
~40 `_lib/db` imports under `app/features/**` is already type-only, the value
imports all live in `app/<route>/page.tsx` server components (outside the UI
glob, and the right place for them), nothing imports a route handler, and
`packages/voice-tts` imports nothing from `app/`. So none of them needed a
ratchet, and anything they ever fire on is new — the same standard the
transaction rules and the barrel rule were held to.

> **esquery trap.** These are the first selectors in `eslint.config.mjs` to match
> a *path*, and esquery parses an attribute regex as `"/" [^/]+ "/"` — a literal
> `/` in the pattern, escaped or not, terminates it early and leaves a selector
> that matches nothing. A rule green because it is broken is the worst failure a
> gate has, so the patterns spell the separator `\x2f`, which is the same
> character to `new RegExp` and invisible to esquery's terminator. Do not
> "simplify" them back to `\/`.

> **Flat-config trap.** The UI and packages rules live in their own config
> blocks whose `files:` are *subsets* of the wide `app/**` block. ESLint flat
> config does not merge a rule's options — the last block matching a file
> **replaces** them — so those blocks restate `TRANSACTION_SELECTORS`,
> `DB_BARREL_SELECTOR` and `NO_ROUTE_HANDLER_IMPORT`. Adding a selector to the
> wide block without adding it to the two narrow ones silently switches it off
> for the UI layer and for `packages/`.
