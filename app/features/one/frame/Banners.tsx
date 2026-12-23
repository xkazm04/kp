"use client";

/* What the page could not draw, said where it would have been: a pipeline read that stopped at its
 * cap (`truncated`), and reads that failed, whose counts are missing rather than zero. */
import { useLocale, useTranslations } from "next-intl";
import type { OneModel } from "../model/model.ts";

export function Banners({ m }: { m: OneModel }) {
  const tf = useTranslations("one.lens.frame");
  const locale = useLocale();
  const parts = new Intl.ListFormat(locale, { type: "conjunction" }).format(m.unread.map((p) => tf(`part.${p}`)));
  if (!m.truncated && !m.unread.length) return null;
  return (
    <div className="banner" role="status">
      {m.truncated ? <p data-role="one-truncated">{tf("truncated", { n: m.total })}</p> : null}
      {m.unread.length ? <p data-role="one-unread">{tf("unread", { parts })}</p> : null}
    </div>
  );
}
