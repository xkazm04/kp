"use client";

/*
 * The lens switch (decision 1): one press from either lens to the other, drawn where the winner drew
 * its theme button and in the same form, a small button naming where it goes. `1` and `2` do the
 * same from the keyboard (keys.ts). The person in hand goes along.
 */
import { useTranslations } from "next-intl";
import type { Lens } from "../keys.ts";
import { K_BTN_SECONDARY_SM } from "./recipes";

export function LensSwitch({ lens, onLens }: { lens: Lens; onLens: (l: Lens) => void }) {
  const t = useTranslations("one.lens.frame.lens");
  const other: Lens = lens === "panorama" ? "abacus" : "panorama";
  return (
    <button type="button" className={K_BTN_SECONDARY_SM} data-role="one-lens-switch" aria-label={t("switchTo", { view: t(other) })} onClick={() => onLens(other)}>
      {t(other)}
    </button>
  );
}
