"use client";

/*
 * The rich-text tags the lens catalogs use, rendered the way the winner wrote them: <b> for the
 * figure that matters, <go> for a person you can fly to, <list> for "Read as a list".
 */
import type { ReactNode } from "react";
import { LINK_IN_TEXT } from "./recipes";

export function richTags(o: { go?: () => void; list?: () => void; listLabel?: string; roleGo?: string; roleList?: string; roleCount?: string }) {
  return {
    b: (c: ReactNode) => <b data-role={o.roleCount}>{c}</b>,
    go: (c: ReactNode) => <button type="button" className={LINK_IN_TEXT} onClick={o.go} data-role={o.roleGo}>{c}</button>,
    list: () => <button type="button" className={LINK_IN_TEXT} onClick={o.list} data-role={o.roleList}>{o.listLabel}</button>,
  };
}

/** Plain bold, for sub-lines (no hook). */
export const bold = (c: ReactNode) => <b>{c}</b>;
