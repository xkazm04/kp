"use client";

// Candidates who asked, from their interview link, for an interview with a PERSON instead
// of the AI (spark free-interview-link WP3; /api/interview/request-human). Each one is an
// entry holding the `human_interview` approval, so it is already in the queue's count and
// the Decisions badge — this list is where it can be READ (the candidate's own note) and
// ANSWERED. "Mark as answered" clears the gate through the entry door's
// `resolve_human_interview` action: nothing moves, nothing is sealed or sent, and the
// answer goes on the candidate's timeline under the person who clicked. Arranging the
// interview itself happens where it always does (Schedule, or the candidate's thread).
//
// Rendered only while someone is waiting: the queue's own empty state already says
// "all caught up" when nobody is.
import { useState } from "react";
import { UserRound } from "lucide-react";
import { useTranslations } from "next-intl";
import { BTN_SECONDARY } from "@/app/_components/ui/recipes";
import { useDateFormat } from "@/app/_components/ui/useDateFormat";
import { parseHumanInterviewRequest } from "@/app/_lib/approval-kinds";
import { useErrorMessage, type ApiErrorPayload } from "@/app/_lib/use-error-message";
import type { Entry } from "@/app/features/shared/decisionsTypes";

export function DecisionsHumanInterviewRequests({ entries, onResolved }: { entries: Entry[]; onResolved: () => void }) {
  const t = useTranslations("decisions.humanInterview");
  const { date } = useDateFormat();
  const errMsg = useErrorMessage();
  const [busy, setBusy] = useState<string | null>(null);
  const [failures, setFailures] = useState<Record<string, ApiErrorPayload>>({});

  if (entries.length === 0) return null;

  const resolve = async (e: Entry) => {
    setBusy(e.id);
    setFailures((f) => {
      const next = { ...f };
      delete next[e.id];
      return next;
    });
    try {
      const res = await fetch(`/api/pipeline/${encodeURIComponent(e.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "resolve_human_interview" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as ApiErrorPayload | null;
        setFailures((f) => ({ ...f, [e.id]: body ?? {} }));
        return;
      }
      onResolved();
    } catch {
      // The request never reached the server: keep the row and say so on it.
      setFailures((f) => ({ ...f, [e.id]: {} }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="decisions-human-interview-h" className="rounded-lg border border-stone-200 bg-paper/40 px-4 py-3">
      <h3 id="decisions-human-interview-h" className="flex items-center gap-1.5 text-meta uppercase tracking-wide text-steel">
        <UserRound size={14} className="text-coral-ink" aria-hidden /> {t("title", { count: entries.length })}
      </h3>
      <p className="mt-1 text-meta text-steel">{t("help")}</p>
      <ul className="mt-2 space-y-1.5">
        {entries.map((e) => {
          const req = parseHumanInterviewRequest(e.approvalKind, e.approvalDetail);
          const failure = failures[e.id];
          return (
            <li key={e.id} className="rounded-md border border-stone-100 bg-white px-3 py-2 text-body">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-ink">{e.candidateLabel}</span>
                {e.jobTitle ? <span className="text-steel">· {e.jobTitle}</span> : null}
                {req?.requestedAt ? <span className="text-steel">· {t("asked", { date: date(req.requestedAt) })}</span> : null}
                <button
                  type="button"
                  onClick={() => void resolve(e)}
                  disabled={busy === e.id}
                  className={`${BTN_SECONDARY} ml-auto h-9 px-4`}
                >
                  {busy === e.id ? t("resolving") : t("resolve")}
                </button>
              </div>
              {/* The candidate's own words, as they wrote them — or the honest absence. */}
              <p className="mt-1 text-meta text-steel">{req?.note ? t("note", { note: req.note }) : t("noNote")}</p>
              {failure ? (
                <p role="alert" className="mt-1 text-meta font-semibold text-coral-ink">
                  {errMsg(failure, t("resolveFailed"))}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
