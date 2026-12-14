"use client";

// "I'd rather talk to a person" on the candidate's interview link (spark
// free-interview-link, WP3). For EVERY provider: the candidate can ask for an interview
// with a person instead of the AI, before the call (under the recording consent) and,
// in a relay call, from the turn panel's controls row. The owner sees the request in the
// Decisions queue; the link stays valid, so the candidate may still take the AI interview.
//
// The request state lives in `useHumanRequest` (one per VoiceInterview), NOT in the
// button: the pre-call mount and the in-call mount are different places in the tree, and
// a request sent from one must read as sent in the other. Idempotent server-side
// (/api/interview/request-human answers `already` on a repeat), so a reload or a second
// tab never files twice; the page seeds `initiallyRequested` from the session.

import { useCallback, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Check, UserRound } from "lucide-react";
import { BTN_GHOST, BTN_PRIMARY, BTN_SECONDARY, FIELD } from "@/app/_components/ui/recipes";
import { HUMAN_INTERVIEW_NOTE_MAX } from "@/app/_lib/approval-kinds";
import { useErrorMessage, type ApiErrorPayload } from "@/app/_lib/use-error-message";

export type HumanRequestState = {
  status: "idle" | "sending" | "sent" | "already" | "error";
  error: ApiErrorPayload | null;
  send: (note: string) => Promise<void>;
};

export function useHumanRequest(token: string | undefined, initiallyRequested: boolean): HumanRequestState {
  const [status, setStatus] = useState<HumanRequestState["status"]>(initiallyRequested ? "already" : "idle");
  const [error, setError] = useState<ApiErrorPayload | null>(null);
  const send = useCallback(
    async (note: string) => {
      if (!token) return;
      setStatus("sending");
      setError(null);
      try {
        const res = await fetch("/api/interview/request-human", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, note: note.trim() || undefined }),
        });
        const body = (await res.json().catch(() => null)) as ({ requested?: boolean; already?: boolean } & ApiErrorPayload) | null;
        if (!res.ok || body?.requested !== true) {
          setError(body ?? {});
          setStatus("error");
          return;
        }
        setStatus(body.already ? "already" : "sent");
      } catch {
        // A network failure: the request did not land. Say so and let them try again.
        setError({});
        setStatus("error");
      }
    },
    [token]
  );
  return { status, error, send };
}

export function RequestHumanButton({ request, compact = false }: { request: HumanRequestState; compact?: boolean }) {
  const t = useTranslations("interview.voice.requestHuman");
  const errMsg = useErrorMessage();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const noteId = useId();
  const done = request.status === "sent" || request.status === "already";

  return (
    <div className={compact ? "flex min-w-0 basis-full flex-col gap-2" : "flex flex-col gap-2 rounded-lg border border-stone-200 bg-paper/50 p-3.5"}>
      {!compact && !done ? <p className="text-body leading-6 text-ink">{t("intro")}</p> : null}
      {done ? null : open ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void request.send(note);
          }}
        >
          <label htmlFor={noteId} className="text-meta text-steel">
            {t("noteLabel")}
          </label>
          <textarea
            id={noteId}
            value={note}
            rows={2}
            maxLength={HUMAN_INTERVIEW_NOTE_MAX}
            placeholder={t("notePlaceholder")}
            onChange={(e) => setNote(e.target.value)}
            className={`${FIELD} focus-ring w-full resize-y leading-6`}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={request.status === "sending"} className={`${BTN_PRIMARY} h-10 px-4`}>
              {request.status === "sending" ? t("sending") : t("send")}
            </button>
            <button type="button" onClick={() => setOpen(false)} disabled={request.status === "sending"} className={`${BTN_GHOST} h-9 px-3`}>
              {t("cancel")}
            </button>
          </div>
        </form>
      ) : (
        <div>
          <button type="button" onClick={() => setOpen(true)} className={`${BTN_SECONDARY} h-9 bg-white px-4`}>
            <UserRound size={16} aria-hidden />
            {t("button")}
          </button>
        </div>
      )}
      {/* One live region for the outcome: the confirmation, or why it did not land. */}
      <p role="status" aria-live="polite" className={done ? "flex items-start gap-2 text-body leading-6 text-ink" : "text-meta text-coral-ink"}>
        {done ? (
          <>
            <Check size={16} className="mt-1 shrink-0 text-moss" aria-hidden />
            <span>{request.status === "already" ? t("already") : t("sent")}</span>
          </>
        ) : request.status === "error" ? (
          errMsg(request.error, t("failed"))
        ) : null}
      </p>
    </div>
  );
}
