"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { Defer } from "@/app/_components/ui/Defer";
import { SegmentedControl } from "@/app/_components/SegmentedControl";
import { planHasRound, planRounds, type InterviewPlanRule } from "@/app/_lib/decision-config-schema";
import { RefreshCw } from "lucide-react";
import { useVoiceEnabled } from "@/app/_lib/voice/use-voice-enabled";
import { voiceSurfaceVisible } from "@/app/_lib/voice/enabled";
import { BTN_SECONDARY, CHIP, EYEBROW, TITLE_DISPLAY, INTRO } from "@/app/_components/ui/recipes";
import { ScheduleEmptyRelay } from "./ScheduleEmptyRelay";
import { useScheduleTab } from "./useScheduleTab";
import { ScheduleTabPendingList } from "./ScheduleTabPendingList";
import { ScheduleTabInterviewedList } from "./ScheduleTabInterviewedList";
import { ScheduleCalendarStatus } from "./ScheduleCalendarStatus";

// The AI round subtab (link-out AI-first interviews as the Docket). Lazy like
// the calendar: it only loads when the recruiter switches rounds.
const ScheduleAiRound = dynamic(() => import("./ScheduleAiRound").then((m) => ({ default: m.ScheduleAiRound })), {
  loading: () => <div className="reveal-quiet min-h-[16rem]" aria-hidden />,
});

// Tier 3 (docs/design/loading-choreography.md): the calendar grid is the heaviest piece
// of this tab's primary content (framer-motion layout animation + the week
// pager), and the two modals only ever mount once the recruiter clicks into
// prep or a transcript — neither belongs in the tab's entry chunk. The invite
// agenda panel is secondary, deferred a frame so the primary calendar/list content
// is what the entry chunk carries; it renders THIS tab's agenda (no read of its own).
const ScheduleCalendar = dynamic(() => import("./ScheduleCalendar").then((m) => ({ default: m.ScheduleCalendar })), {
  loading: () => <div className="reveal-quiet min-h-[26rem]" aria-hidden />,
});
const InviteLifecyclePanel = dynamic(
  () => import("./ScheduleInviteLifecyclePanel").then((m) => ({ default: m.InviteLifecyclePanel })),
  { loading: () => <div className="reveal-quiet min-h-[4rem]" aria-hidden /> }
);
const InterviewPrepModal = dynamic(() => import("./ScheduleInterviewPrepModal").then((m) => ({ default: m.InterviewPrepModal })), { loading: () => null });
const InterviewTranscriptModal = dynamic(() =>
  import("./ScheduleInterviewTranscriptModal").then((m) => ({ default: m.InterviewTranscriptModal })), { loading: () => null });

export function ScheduleTab() {
  const {
    t,
    entries,
    error,
    actionError,
    picks,
    pickSources,
    candidateZones,
    interviewTz,
    invitesTruncated,
    selectedId,
    setSelectedId,
    busy,
    prepEntry,
    setPrepEntry,
    prepared,
    interviews,
    liveStale,
    retryLive,
    creatingIv,
    transcriptEntry,
    setTranscriptEntry,
    lastDir,
    reduced,
    load,
    agendaForPanel,
    calendarEntries,
    bookedMarkers,
    interviewedEntries,
    startInterview,
    act,
    cardStates,
    loadedAt,
    sendLink,
    acceptProposal,
    copyLink,
    cardExit,
    slotLabel,
  } = useScheduleTab();

  // Which interview round the tab shows — plan-aware (Settings → Hiring): the
  // workspace's interviewPlan decides which surfaces exist at all, and the
  // FIRST round in the plan is the default view. Best-effort fetch: a config
  // hiccup keeps both surfaces visible (today's behavior). The recruiter's own
  // switch is never overridden — the plan default applies once, on load, and
  // only if they haven't switched yet.
  const [round, setRound] = useState<"human" | "ai">("human");
  const [plan, setPlan] = useState<InterviewPlanRule | null>(null);
  const [userSwitched, setUserSwitched] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/decisions/config")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error())))
      .then((p) => alive && setPlan((p.configs?.interviewPlan as InterviewPlanRule) ?? null))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  // The AI voice interview ships off (voice/enabled.ts): with it off the plan is read as
  // human-only, so no AI-round docket, switcher or launcher is offered. Sessions already
  // recorded stay listed (ScheduleAiRound with voiceEnabled={false}, below).
  const voiceOn = voiceSurfaceVisible(useVoiceEnabled());
  const hasAiRound = voiceOn && (plan ? planHasRound(plan, "ai") : true);
  const hasHumanRound = !voiceOn || (plan ? planHasRound(plan, "human") : true);
  // React's "adjust state when the thing it derives from changes", DURING render —
  // not an effect. This was a `useEffect` on [plan] carrying two eslint suppressions
  // (set-state-in-effect and exhaustive-deps), which is the shape that makes a
  // reconciliation cost an extra committed render: the tab painted the "human" default
  // once, then re-rendered into the plan's real first round. Re-rendering from the
  // render body is the supported way to do this — React discards the in-progress
  // output and re-runs before anything reaches the screen, so there is no flash and no
  // suppression to justify. `planApplied` makes it fire ONCE per plan identity, and the
  // recruiter's own switch still wins forever after (userSwitched is now state rather
  // than a ref, because a ref read during render is not a pure read).
  const [planApplied, setPlanApplied] = useState<InterviewPlanRule | null>(null);
  if (plan && planApplied !== plan) {
    setPlanApplied(plan);
    if (!userSwitched) {
      const first = planRounds(plan)[0]?.kind;
      const target: "human" | "ai" = first === "ai" && hasAiRound ? "ai" : hasHumanRound ? "human" : "ai";
      if (round !== target) setRound(target);
    }
  }
  const pickRound = (r: "human" | "ai") => {
    setUserSwitched(true);
    setRound(r);
  };

  // The AI ledger reviews HISTORY: a session keeps its entry id after the
  // pipeline entry advances, so the evaluation modals get a minimal entry
  // shape synthesized from the session row (the modals read id + labels only).
  return (
    // Tier 1 (docs/design/loading-choreography.md): header, and the tab's real sections
    // as direct children of the stagger cascade. aria-busy covers the first
    // load only — the error/empty/content swap below never re-triggers it.
    <div data-sim="schedule" className="stagger-children space-y-6" aria-busy={entries == null && !error}>
      <header>
        <p className={EYEBROW}>{t("eyebrow")}</p>
        <h2 className={`mt-1 ${TITLE_DISPLAY}`}>{t("title")}</h2>
        <p className={`mt-1 max-w-2xl ${INTRO}`}>{t("intro")}</p>
      </header>

      {hasHumanRound ? <ScheduleCalendarStatus /> : null}

      {/* The live-status poll knows it has stopped working; say so rather than keep
          rendering an old snapshot as if it were live. Raised from the second
          consecutive failure (schedulePollBackoff.pollIsStale) — one blip is not worth
          a banner — and the retry resets the backoff to its 6s base immediately, so a
          recruiter who has just fixed their connection does not wait out the 60s cap. */}
      {liveStale ? (
        <p role="status" className={`${CHIP} w-fit gap-2 text-amber-800`}>
          <span className="text-meta normal-case">{t("liveStale")}</span>
          <button type="button" onClick={retryLive} className={`${BTN_SECONDARY} h-6 px-2 text-meta normal-case`}>
            <RefreshCw size={12} aria-hidden /> {t("liveRetry")}
          </button>
        </p>
      ) : null}

      {/* The agenda read is bounded and says so. The grid's booked markers come from
          that same list, so past the bound an hour that IS taken stops being drawn as
          taken — the recruiter has to know the picture is partial. */}
      {invitesTruncated ? (
        <p role="status" className={`${CHIP} w-fit text-amber-800`}>
          <span className="text-meta normal-case">{t("invitesTruncated")}</span>
        </p>
      ) : null}

      {/* Round switcher: the calendar surface below is the HUMAN round; the AI
          round is the link-out docket. Hidden when the workspace plan runs only
          one kind of round — the single live surface renders directly. */}
      {hasAiRound && hasHumanRound ? (
        <SegmentedControl
          label={t("rounds.label")}
          options={[
            { value: "human", label: t("rounds.human") },
            { value: "ai", label: t("rounds.ai") },
          ]}
          value={round}
          onChange={pickRound}
        />
      ) : null}

      {(hasAiRound && !hasHumanRound) || (round === "ai" && hasAiRound) ? (
        <ScheduleAiRound calendarEntries={calendarEntries} interviews={interviews} voiceEnabled />
      ) : (
        <>
      {/* W6-3 — confirmed bookings, stalled invites and confirm/advance drift:
          the lifecycle the store tracked but no surface ever showed. Deferred a
          frame (tier 3) and code-split; it renders the tab's ONE agenda (the list
          the grid below draws from) and writes through the tab's writers. */}
      <Defer strategy="next-frame">
        <InviteLifecyclePanel agenda={agendaForPanel} />
      </Defer>

      {/* This wrapper is the stable tier-1 slot; the swap inside it (tier 2) is
          what actually reacts to the fetch, so the arriving content fades in
          place instead of re-triggering the stagger's mount animation. */}
      <div>
        {error ? (
          <p role="alert" className="rounded-md bg-red-50 p-3 text-base text-red-700">
            {error}
          </p>
        ) : entries == null ? (
          // Fetch in flight, nothing to show yet: hold the calendar/list grid's
          // height and stay invisible for 150ms so a fast response never flashes.
          <div className="reveal-quiet min-h-[26rem]" aria-hidden />
        ) : calendarEntries.length === 0 && interviewedEntries.length === 0 ? (
          // Schedule is a station, not a container: the empty state draws the
          // Decisions → Schedule → Interview relay so the baton waiting upstream is
          // visible, instead of dead-ending on "nothing to schedule".
          <ScheduleEmptyRelay />
        ) : (
        <div className="animate-arrive-in grid gap-5 lg:grid-cols-[1fr_300px]">
          <ScheduleCalendar
            entries={calendarEntries}
            picks={picks}
            pickSources={pickSources}
            interviewTz={interviewTz}
            bookedMarkers={bookedMarkers}
            selectedId={selectedId}
            onSelect={setSelectedId}
          />

          <aside className="space-y-2">
            <ScheduleTabPendingList
              t={t}
              calendarEntries={calendarEntries}
              picks={picks}
              pickSources={pickSources}
              candidateZones={candidateZones}
              slotLabel={slotLabel}
              selectedId={selectedId}
              onSelect={setSelectedId}
              interviews={interviews}
              prepared={prepared}
              busy={busy}
              creatingIv={creatingIv}
              actionError={actionError}
              lastDir={lastDir}
              reduced={reduced}
              cardExit={cardExit}
              onPrep={setPrepEntry}
              onTranscript={setTranscriptEntry}
              // Plan-aware: a human-only plan offers no AI-interview launcher.
              onStartInterview={hasAiRound ? startInterview : undefined}
              onAct={act}
              cardStates={cardStates}
              nowMs={loadedAt}
              onSendLink={sendLink}
              onCopyLink={copyLink}
              onAcceptProposal={acceptProposal}
            />

            <ScheduleTabInterviewedList
              t={t}
              interviewedEntries={interviewedEntries}
              interviews={interviews}
              prepared={prepared}
              onPrep={setPrepEntry}
              onTranscript={setTranscriptEntry}
            />
          </aside>
        </div>
        )}
      </div>
        </>
      )}

      {/* Switched off: the docket is gone, the record of past AI interviews is not. */}
      {!voiceOn ? <ScheduleAiRound calendarEntries={calendarEntries} interviews={interviews} voiceEnabled={false} /> : null}

      {prepEntry ? (
        <InterviewPrepModal
          entry={prepEntry}
          onClose={() => {
            setPrepEntry(null);
            // A verdict saved inside the modal may have gated the entry to
            // scorecard_review (DEC1) — reload so the card moves to "Interviewed"
            // instead of lingering in the calendar list with stale actions.
            load();
          }}
        />
      ) : null}
      {transcriptEntry ? <InterviewTranscriptModal entry={transcriptEntry} onClose={() => setTranscriptEntry(null)} /> : null}
    </div>
  );
}
