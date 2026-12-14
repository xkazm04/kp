"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Send } from "lucide-react";
import { BTN_PRIMARY, FIELD } from "@/app/_components/ui/recipes";
import { RELAY_MAX_TEXT_CHARS } from "@/app/_lib/voice/relay/relay-types";

/** The relay call's keyboard floor (spark free-interview-link, WP2). Enter sends,
 *  Shift+Enter breaks the line. The field stays editable while the interviewer is
 *  speaking — sending then cancels the speech — and focuses itself whenever the
 *  floor becomes the candidate's, so a keyboard user never hunts for it. */
export function TypedTurnInput({
  enabled,
  onSubmit,
}: {
  /** Whether a typed answer can be sent now (the candidate's turn, or the reply is being spoken). */
  enabled: boolean;
  /** True when the answer was accepted (the field then clears). */
  onSubmit: (text: string) => boolean;
}) {
  const t = useTranslations("interview.voice.relay");
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (enabled) ref.current?.focus();
  }, [enabled]);

  const submit = () => {
    if (!enabled || !text.trim()) return;
    if (onSubmit(text)) setText("");
  };

  return (
    <form
      className="flex flex-col gap-2 sm:flex-row sm:items-end"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-meta text-steel">{t("typedLabel")}</span>
        <textarea
          ref={ref}
          value={text}
          rows={3}
          maxLength={RELAY_MAX_TEXT_CHARS}
          placeholder={t("typedPlaceholder")}
          aria-describedby="relay-typed-hint"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          className={`${FIELD} focus-ring min-h-24 w-full resize-y leading-6`}
        />
        <span id="relay-typed-hint" className="text-meta text-steel">
          {t("sendHint")}
        </span>
      </label>
      <button type="submit" disabled={!enabled || !text.trim()} className={`${BTN_PRIMARY} h-10 px-4 sm:mb-7`}>
        <Send size={16} aria-hidden />
        {t("send")}
      </button>
    </form>
  );
}
