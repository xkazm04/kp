"use client";

import { useLayoutEffect, type RefObject } from "react";

/** Says on a strip that scrolls sideways which of its edges hide more (`data-more="start end"`), so
 *  its sheet can fade them. Its scrollbar is hidden: without this nothing says there is more. */
export function useEdges(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const look = () => {
      const more = [el.scrollLeft > 1 && "start", el.scrollLeft + el.clientWidth < el.scrollWidth - 1 && "end"].filter(Boolean).join(" ");
      if (more) el.dataset.more = more; else delete el.dataset.more;
    };
    look();
    const ro = new ResizeObserver(look);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    el.addEventListener("scroll", look, { passive: true });
    return () => { ro.disconnect(); el.removeEventListener("scroll", look); };
  }, [ref]);
}
