# One: the Panorama and the Abacus

One is the recruiter's home: every active candidate in one picture, with the acts on them one press
away. It has two **lenses** over the same people, the same acts and the same person in hand.

- **The Panorama answers *when*** (it opens first). Each person is one vertical line and never
  moves. NOW is the waterline: height above it is how long they have needed you, depth below it is
  how many days they have left. Lines sort by height inside each stage, so a stage reads as a
  mountain and the longest waits are its peaks. Dragging the sun slides the clock forward up to 14
  days.
- **The Abacus answers *where*.** One wire per role, sorted by how many people on it wait on you.
  Five stage gates cross the wires and each person is a bead. A bead past its limit, or waiting on
  you, presses against its gate. Dragging it through the gate arms the advance, dragging it down
  arms a reject; nothing is written until you confirm.

The design won round 3 of a contest (2026-12-22) and replaced the sheets-and-chat One on
2026-12-23. The earlier rounds are in this file's git history.

## Entry points

| Path | What |
| --- | --- |
| `/?tab=one` → `app/features/one/OneTab.tsx` | The workspace tab (`TAB_CHUNKS.one`). The lens fills `calc(100dvh - 2rem - max(6rem, var(--sim-bar-h)))`, floor `34rem`, so the page never scrolls. Not the default tab. |
| `app/one/page.tsx` | The full-window alias. Not public: it repeats the home gate and redirects to `/`. The brand links to the workspace, and so does Ctrl/⌘ K. In the tab, ⌘ K stays the workspace palette's. |
| `app/features/one/frame/OneLive.tsx` | What both mount: the reads, then a lens. |

## Structure

```
app/features/one/
  model/      pure: snapshot.ts (what a lens reads), adapt.ts (route bodies → snapshot),
              model.ts (clocks, states, plans), asks.ts, resolve.ts + conductor.ts (typed words),
              parse.ts (one person's reads), format.ts, sample.ts (generated people for tests)
  scene/      palette.ts, the token colours a canvas needs
  panorama/   engine, landform, lanes (the name solver), paint, input, moves + the React parts
  abacus/     engine, seats, rows, paint, input, moves + the React parts
  acts/       app.ts (the lens's one door to a write), doors.ts (every write route), truth.ts
              (what a door answered), memory.ts (in-memory doors for tests and the harness)
  frame/      OneLive, useOneData (bulk reads), reads (one person's reads), PersonParts, words, …
  keys.ts     every key, and who owns it
```

The engine owns the canvas and the camera; React draws the words around it. A pan, zoom or drag
paints without React: the engine tells React only when a word changes (a crumb, a level). The words
on the canvas are handed in resolved, in the reader's language (`one.lens.*`).

**Each lens sheet is one `@scope` block.** In the workspace, other tabs' chunks emit `kit.css` again
after the lens's sheet, so ties decided by order went the wrong way. A scoped rule wins those ties
in any order. Keep new rules inside the block.

**What does not fit says so.** At tab widths the asks strip scrolls, and the edge that hides more
fades (`frame/useEdges.ts`). An Abacus legend entry that does not fit is dropped whole, the demo-data
tail first.

**`aria-busy` means not ready.** A lens root carries it until its engine is live; a key pressed
earlier does nothing. Anything that drives the page waits for `[data-role=one-root]:not([aria-busy])`.

## Reads

Six bulk reads, once per load, with no polling: `/api/pipeline`, `/api/schedule`, `/api/analytics`,
the outbox, `/api/outreach-letters?state=drafted` and the free slots. A read that fails is named in a
banner and never drawn as zero. `/api/pipeline` answers `truncated` when it hits its cap, and the
page says so.

A person in hand is read once the hand settles for 350 ms: their analysis, record and held letter.
The letter is always asked for by entry, because the bulk read lists drafts only: a letter that was
approved but not sent is found on its person, and offered for release.

"No calendar was checked" is said unless the slots read answered `calendarStatus: "checked"`.

## Acts and their doors

Every act is armed, then confirmed. The card states what will happen before the press; the receipt
states what the door answered. A lens places a person where the server's row says, after a 2xx.

| Act | Door | Notes |
| --- | --- | --- |
| Advance, reject (one) | `POST /api/pipeline/[id]` | With `expectedStage`. A person who moved meanwhile is told as moved, not as a failure |
| Advance, reject (many) | `POST /api/pipeline/batch` | 200 per call; the refused are named and not moved |
| Book a time | `POST /api/schedule` (`book`) | Who is mailed is stated before the press (`?confirmTo=`), and what the confirmation did after it |
| Send a scheduling link | `POST /api/schedule/invite` | Offered on the booking card |
| Release a letter | `POST /api/outreach-letters/[id]/approve`, then `/release` | One press approves the revision that was read, as the named session, then releases. An already approved letter is only released |

- **Nothing here is undone.** No door takes an act back, a reject is sealed (ADR 0017), and the
  receipt says when an act is final.
- **Nobody approves words they have not read.** After a refusal the letter is read again. If its
  text, recipient or revision changed, Yes stays disabled until the act is armed again.
- **Refusals** are answered from their code in the reader's language: `OUTREACH_APPROVER_UNNAMED`
  (403) and `OUTREACH_APPROVAL_STALE` (409) each have their own sentence.
- **Keyless:** every act works with no provider key. With no mail relay a send is `queued`, and is
  said to wait in the local outbox.

## The ask box

Deterministic (ADR 0004), in three layers: what only a lens knows (names, thresholds), then the
conductor's vocabulary (`model/conductor.ts`), then the winner's own words. Unknown words get the
examples, never a guess. A name two people share lists them both, so an act typed on it is never armed
on the wrong one. It **understands English only**; the cs, de and fr examples quote English
commands that work.

## Keys

`/` find · `Esc` back · `?` keys · `1` Panorama · `2` Abacus are shared. Arrows, `Enter`, wheel and
drag keep each lens's own meaning (`LENS_KEYS`; `keys.test.ts` fails on two bindings for one key).

The lens takes a key only while focus is inside it or on what holds it (`owns()`), and never under a
dialog. It listens in the capture phase and marks what it takes as handled, which
`WorkspaceKeyboardShortcuts` respects.

## Parity with the One it replaced

| The old One | Now |
| --- | --- |
| Counts header (needs, letters, interviews, funnel) | The ask chips, with counts |
| Needs, decisions queue, pipeline slice | The lens itself; "Read as a list" for the list |
| Candidate profile: verdict, parts, strengths, gaps, job fit, soft signals, CV text, "matched by name only" | The person's pane (Panorama) or dossier (Abacus) |
| Letters to approve; approve; release; the letter's state | Letters chip; one release act; the state in words |
| Interview calendar; book a time; send a link; who is mailed | Interviews chip; the booking card, with the link offered on it |
| Outbox, funnel | Chips that open the pane |
| Advance, reject, reject below a score, advance the top N | One person, a selection, or a typed command |
| Interview week grid | **Dropped.** The free slots are on the booking card; the grid is the Schedule tab |
| Job drafts, role card | **Dropped by decision 4.** Typing "drafts" says where they are |
| Undo of a wave reject | **Dropped by decision 3** |
| Answer stepper and its per-step undo | **Dropped.** There is no conversation to step through; `Esc` goes back |
| Companion hand-off cards | **Dropped.** They could never run from One. Ask Candi stays in the workspace |
| "Open in Console" on each panel, role-grouped tables | **Dropped.** The tab is inside the workspace; the Abacus groups by role |

## Decisions (owner, 2026-12-23)

1. The Panorama opens first; the Abacus is one press away and the person in hand is kept.
2. Each lens keeps its own meanings for arrows, `Enter`, wheel and drag.
3. Dragging a bead down arms a reject. It is final once confirmed.
4. The pane keeps the letter, booking, profile, outbox and funnel; drafts and the role card leave.
5. `/api/pipeline` says when it is truncated. The cap is not raised.
6. A missing score is steel on the Abacus (the prototype painted it coral).
7. Demo people are marked only when seeded demo entries exist.

## Gates

| Gate | Holds |
| --- | --- |
| `lens-hygiene.test.ts` | 400 lines a file, no `any`, keydown only in `keys.ts`, token colours, 14px floor |
| `range-count.test.ts`, `abacus-count.test.ts` | Everyone is drawn, at 1,000 and 10,000 people |
| `keys.test.ts`, `engine-stop.test.ts` | One meaning per key; a stopped engine never paints |
| `acts/app.test.ts`, `frame/reads.test.ts` | What each act sends, and what a person's read finds |
| `vocabulary.test.ts` | Every closed id has its words in four locales |
| `e2e/one-interface.spec.ts` | Counts, a person, a letter, a booking and both refusals (keyless; the server needs `KP_OPERATOR_NAME`) |
| `perf-budget.json`, `app/features/one/OneTab.tsx` | The tab's static import graph |

The pixel contracts against the winning prototype (computed styles and canvas traces, both themes)
are **local to the operator's machine**, in the git-ignored `.contest/promote/one-next-r3/contract/`.
CI does not run them.

## Known gaps

- **Phones are usable, not designed.** The lenses were judged at 1280 and wider. Below 800 px of lens
  width the Panorama drops the sun and the key, the acts wrap under the name and the pane covers the
  view. The Abacus's wires are cramped on a phone.
- **Arriving by `?tab=one` can lose the first keys.** Once the param is consumed the whole workspace,
  on every tab, is hidden for 150 to 300 ms, and the browser drops focus. The shell's to fix.
- **At 10,000 people a pan is slow** (about 50 ms a frame with a GPU).
- **No live refresh.** The bulk reads are made once per load.
- **No CV file is stored.** The CV shown is the text the analysis read.
