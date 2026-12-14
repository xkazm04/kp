"use client";

import { useEffect, useRef, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { Check, Keyboard, Mic, RotateCcw } from "lucide-react";
import { BTN_GHOST, BTN_SECONDARY, META_LABEL, NOTICE, PANEL_SUNKEN } from "@/app/_components/ui/recipes";
import type { VoiceLevels } from "../transport/openai";
import type { RelayInputMode, RelayView } from "../transport/relay";
import { TypedTurnInput } from "./TypedTurnInput";

/** The relay call's turn surface (spark free-interview-link, WP2): whose floor it is,
 *  the interviewer's current line, the live caption or the keyboard, and the turn's
 *  controls. Everything it shows comes from the controller's view snapshot; every
 *  action goes back through the callbacks.
 *
 *  Screen readers: the status line is the live region for whose turn it is (it
 *  changes once per turn, never per word). The interviewer's words are announced by
 *  the transcript log (VoiceTranscript, role="log"), so the line shown here is NOT a
 *  second live region — the same sentence would be read twice. */
export function RelayTurnPanel({
  view,
  levels,
  errorText,
  onDone,
  onSubmitTyped,
  onInputMode,
  onRetry,
  slot,
}: {
  view: RelayView;
  levels: RefObject<VoiceLevels>;
  /** The resolved message for view.errorCode (the shell owns useErrorMessage). */
  errorText: string | null;
  onDone: () => void;
  onSubmitTyped: (text: string) => boolean;
  onInputMode: (mode: RelayInputMode) => void;
  onRetry: () => void;
  /** An in-call action slot at the end of the controls row (WP3's request-a-human). */
  slot?: React.ReactNode;
}) {
  const t = useTranslations("interview.voice.relay");
  const typing = view.inputMode === "text";
  const listening = view.state === "listening";
  const canType = view.state === "typing" || view.state === "speaking";

  return (
    <section aria-label={t("panelLabel")} className={`${PANEL_SUNKEN} space-y-4 px-4 py-4`}>
      <p role="status" className="flex items-center gap-2 text-meta font-semibold text-ink">
        <span
          aria-hidden
          className={`h-2.5 w-2.5 shrink-0 rounded-full ${
            listening || view.state === "typing"
              ? "voice-listen bg-moss"
              : view.state === "error"
                ? "bg-coral"
                : view.state === "speaking"
                  ? "bg-coral"
                  : "voice-listen bg-steel"
          }`}
        />
        {t(`state.${view.state}`)}
      </p>

      {view.say ? (
        <div>
          <p className={META_LABEL}>{t("interviewerLabel")}</p>
          <p className="mt-1 text-body leading-7 text-ink">{view.say}</p>
        </div>
      ) : null}

      {listening ? (
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <p className={META_LABEL}>{t("captionLabel")}</p>
            <LevelMeter levels={levels} label={t("levelLabel")} />
          </div>
          <p className="min-h-7 text-body leading-7 text-ink">
            {view.caption || (
              <span className="text-steel">{view.captionAvailable ? t("captionWaiting") : t("captionUnavailable")}</span>
            )}
          </p>
        </div>
      ) : null}

      {view.pending && (view.state === "thinking" || view.state === "retrying") ? (
        <div>
          <p className={META_LABEL}>{t("sentLabel")}</p>
          <p className="mt-1 text-body leading-7 text-steel">{view.pending}</p>
        </div>
      ) : null}

      {view.notice ? <p className={`${NOTICE("amber")} px-3 py-2 text-body`}>{t(`notice.${view.notice}`)}</p> : null}

      {view.state === "error" ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-coral/30 bg-coral/5 px-3 py-2 text-body text-coral-ink">
          <span>{errorText}</span>
          {view.canRetry ? (
            <button type="button" onClick={onRetry} className={`${BTN_SECONDARY} h-9 bg-white px-4`}>
              <RotateCcw size={16} aria-hidden />
              {t("retry")}
            </button>
          ) : null}
        </div>
      ) : null}

      {typing && view.state !== "ended" && view.state !== "error" ? (
        <TypedTurnInput enabled={canType} onSubmit={onSubmitTyped} />
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        {listening && !typing ? (
          <button type="button" onClick={onDone} className={`${BTN_SECONDARY} h-10 bg-white px-4 font-semibold`}>
            <Check size={16} aria-hidden />
            {t("done")}
          </button>
        ) : null}
        {typing ? (
          view.voiceAvailable ? (
            <button type="button" onClick={() => onInputMode("voice")} className={`${BTN_GHOST} h-9 px-3`}>
              <Mic size={16} aria-hidden />
              {t("speakInstead")}
            </button>
          ) : null
        ) : (
          <button type="button" onClick={() => onInputMode("text")} className={`${BTN_GHOST} h-9 px-3`}>
            <Keyboard size={16} aria-hidden />
            {t("typeInstead")}
          </button>
        )}
        {slot}
      </div>
    </section>
  );
}

/** The microphone's level as a bar, driven from the shared levels box on its own
 *  animation frame — a meter must never re-render the call shell. */
function LevelMeter({ levels, label }: { levels: RefObject<VoiceLevels>; label: string }) {
  const barRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    let raf = requestAnimationFrame(function tick() {
      const bar = barRef.current;
      if (bar) bar.style.transform = `scaleX(${Math.max(0.04, Math.min(1, levels.current?.input ?? 0))})`;
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [levels]);
  return (
    <span role="img" aria-label={label} className="relative h-2 w-24 overflow-hidden rounded-full bg-stone-100">
      <span ref={barRef} className="absolute inset-y-0 left-0 w-full origin-left rounded-full bg-moss transition-transform duration-75" />
    </span>
  );
}
