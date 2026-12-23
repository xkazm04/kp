"use client";

/*
 * One as a workspace tab (`/?tab=one`): the two lenses in the `tab` frame (docs/design/one-interface.md).
 *
 * The workspace's content frame is content-sized (Workspace.tsx: `py-8 pb-24` around the panel), so
 * the panel has no height of its own, and a canvas has none to give it. This box takes the viewport
 * less the frame's top padding (2rem) and less whichever is taller at the foot: the frame's 6rem, or
 * the fixed simulation dock's live strip (`--sim-bar-h`, published by the dock, globals.css). The
 * floor keeps a short window readable. The document stays one viewport tall. Below md the
 * workspace's own 4rem top bar comes off too. Change the frame's padding and this calc changes with it.
 */
import { OneLive } from "./frame/OneLive";

export function OneTab() {
  return (
    <div className="h-[calc(100dvh-2rem-max(6rem,var(--sim-bar-h)))] min-h-[34rem] max-md:h-[calc(100dvh-6rem-max(6rem,var(--sim-bar-h)))]" data-role="one-tab">
      <OneLive frame="tab" />
    </div>
  );
}
