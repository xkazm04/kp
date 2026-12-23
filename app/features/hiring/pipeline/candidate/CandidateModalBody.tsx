"use client";

// Everything the candidate modal knows about ONE entry: the per-entry state (bundle,
// notes, AI tasks, links, stage move — state/useCandidateState.ts), the role ranking
// the Scorecard reads, and the header / tabs / three panels / action footer that
// render them. Keyed by entry id in CandidateModal, so stepping to a neighbour
// resets it.
//
// All three panels stay MOUNTED and only the active one is visible: a panel's own
// fetch (the hire outcome card) runs once per open rather than once per tab visit,
// and a half-typed note survives a look at the Activity tab. The footer is outside
// the panels, so every action is one click away whichever tab is open.

import dynamic from "next/dynamic";
import { useCallback, useMemo, useState } from "react";
import { useEnumLabel } from "@/app/_lib/use-enum-label";
import { lettersNeedingYou } from "@/app/_lib/comms-resend-outcome";
import type { StageDef } from "@/app/_lib/pipeline-stages";
import { InterviewTranscriptModal } from "@/app/features/hiring/schedule/ScheduleInterviewTranscriptModal";
import { roleBandOf } from "../map/mapSalary";
import { useCellMatchData } from "../map/useCellMatchData";
import { CandidateActivityTab } from "./CandidateActivityTab";
import type { CandidateModalProps } from "./CandidateModal";
import { CandidateModalHeader } from "./CandidateModalHeader";
import { CandidateModalTabs, tabIds } from "./CandidateModalTabs";
import { CandidateOverviewTab } from "./CandidateOverviewTab";
import { CandidateRecordTab } from "./CandidateRecordTab";
import { offersHumanScorecard, schedEntryOf, type CandidateTab } from "./candidateView";
import { CandidateDecisionBar } from "./decision/CandidateDecisionBar";
import { CandidateFooter } from "./footer/CandidateFooter";
import { candidateDetailModel } from "./scorecard/candidateDetailModel";
import { useCandidateState } from "./state/useCandidateState";

// Code-split like the Schedule tab's mount of the same modal: it loads on the click.
const InterviewPrepModal = dynamic(() =>
  import("@/app/features/hiring/schedule/ScheduleInterviewPrepModal").then((m) => ({ default: m.InterviewPrepModal })), { loading: () => null });

export function CandidateModalBody({
  view,
  boardCohort,
  axis,
  onClose,
  onChanged,
  onOpenEntry,
  onOpenProfile,
  onNavigate,
  onTab,
  decision,
  titleId,
}: CandidateModalProps & { titleId: string }) {
  const { entry, tab } = view;
  const cohort = view.cohort ?? boardCohort;
  const st = useCandidateState({ entry, axis, onClose, onChanged, onOpenEntry, cohort });
  const [showPrep, setShowPrep] = useState(false);

  // Undelivered letters are raised on open: same predicate + consent as their doors.
  const consentStatus = st.consent?.consent.status ?? null;
  const needsYou = useMemo(() => (st.comms ? lettersNeedingYou(st.comms, consentStatus) : 0), [st.comms, consentStatus]);

  const { matchByCandidate, matchLoading, matchError } = useCellMatchData(entry.jobId);
  const match = entry.candidateId ? matchByCandidate.get(entry.candidateId) : undefined;
  const roleBand = useMemo(() => roleBandOf(matchByCandidate), [matchByCandidate]);
  const model = useMemo(() => candidateDetailModel(entry, match, axis, roleBand), [entry, match, axis, roleBand]);

  const enumLabel = useEnumLabel();
  // A workspace-renamed column shows its own label, a shipped one the enum catalog.
  const stageLabel = useCallback(
    (stage: StageDef) => (stage.label === stage.id ? enumLabel("stage", stage.id) : stage.label),
    [enumLabel],
  );
  const labelOf = (stageId: string) => {
    const def = axis.find((s) => s.id === stageId);
    return def ? stageLabel(def) : enumLabel("stage", stageId);
  };
  const panel = (id: CandidateTab) => ({
    role: "tabpanel",
    id: tabIds(id).panel,
    "aria-labelledby": tabIds(id).tab,
    hidden: tab !== id,
    tabIndex: 0,
    className: "focus-ring outline-none",
  });

  return (
    <>
      <CandidateModalHeader
        entry={entry}
        titleId={titleId}
        stageText={labelOf(entry.stage)}
        axis={axis}
        staleSince={st.staleSince}
        pager={
          st.cohortIndex >= 0 && cohort.length > 1
            ? { index: st.cohortIndex, total: cohort.length, prev: st.prevEntry, next: st.nextEntry, onNavigate }
            : null
        }
        onBack={onClose}
      />
      <CandidateModalTabs tab={tab} onTab={onTab} activityNeedsYou={needsYou} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div {...panel("overview")}>
          <CandidateOverviewTab
            entry={entry}
            axis={axis}
            model={model}
            stageLabel={stageLabel}
            matchLoading={matchLoading}
            matchError={matchError}
            st={st}
            onOpenProfile={onOpenProfile && entry.candidateId ? () => onOpenProfile(entry) : undefined}
          />
        </div>
        <div {...panel("activity")}>
          <CandidateActivityTab st={st} onOpenEntry={onOpenEntry} />
        </div>
        <div {...panel("record")}>
          <CandidateRecordTab entry={entry} st={st} />
        </div>
      </div>
      {/* The decision to rule on (from the ledger) sits between the tabs and the
          general action footer: the verdict first, the tools underneath. */}
      {decision ? <CandidateDecisionBar decision={decision} /> : null}
      <CandidateFooter
        entry={entry}
        axis={axis}
        st={st}
        nextStage={model.nextStage}
        stageLabel={stageLabel}
        labelOf={labelOf}
        onOpenScorecard={offersHumanScorecard(entry, axis) ? () => setShowPrep(true) : undefined}
        onChanged={onChanged}
      />

      {/* Stacked over the modal through the shared Modal portal + dialog stack:
          Escape closes the transcript first, then the candidate. */}
      {st.showTranscript ? (
        <InterviewTranscriptModal entry={schedEntryOf(entry)} onClose={() => st.setShowTranscript(false)} />
      ) : null}
      {showPrep ? (
        <InterviewPrepModal
          entry={schedEntryOf(entry)}
          onClose={() => {
            setShowPrep(false);
            // A saved verdict may have raised the scorecard_review gate.
            onChanged();
          }}
        />
      ) : null}
    </>
  );
}
