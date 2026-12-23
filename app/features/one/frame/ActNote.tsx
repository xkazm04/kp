"use client";

/*
 * An armed act's live line, the same in both lenses: "working" while its door answers, the door's
 * refusal in the reader's language (errors.<CODE>, never the server's English), and for a booking
 * who the confirmation would be mailed to, read and stated BEFORE the press (the e2e contract of
 * the old One: the forecast is `relay`, `local` or `withheld`, with its reason).
 */
import { useTranslations } from "next-intl";
import { useErrorMessage } from "@/app/_lib/use-error-message";
import type { Plan } from "../model/model.ts";
import type { BookingForecast } from "../model/parse";
import type { ActPhase } from "./receipt.ts";

export function ActNote({ A, forecast, cls }: { A: { plan: Plan } & ActPhase; forecast: BookingForecast | "unread" | null | undefined; cls: string }) {
  const t = useTranslations("one.lens.people.act");
  const err = useErrorMessage();
  if (A.busy) return <p className={cls} role="status" data-role="one-act-busy">{t("working")}</p>;
  if (A.fail) {
    return (
      <p className={cls + " act-fail"} role="alert" data-role="one-act-fail">
        {err(A.fail.code ? { code: A.fail.code } : null, t("noAnswer"))}
        {A.fail.letterState === "approved" ? <> {t("letterApproved")}</> : null}
      </p>
    );
  }
  if (A.plan.kind !== "book" || forecast === null) return null;
  if (forecast === undefined) return <p className={cls} data-role="one-act-forecast">{t("confirm.reading")}</p>;
  if (forecast === "unread") return <p className={cls} data-role="one-act-forecast">{t("confirm.unread")}</p>;
  const line =
    forecast.forecast === "withheld" ? t(`confirm.withheld.${forecast.reason}`)
    : forecast.recipient ? t(forecast.forecast === "relay" ? "confirm.relay" : "confirm.local", { to: forecast.recipient })
    : t("confirm.unread");
  return <p className={cls} data-role="one-act-forecast" data-forecast={forecast.forecast}>{line}</p>;
}
