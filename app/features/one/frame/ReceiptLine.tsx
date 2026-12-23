"use client";

/* The receipt both lenses show after an act: what its door did, in the door's own terms. There is
 * no undo (frame/receipt.ts): no act the lenses make can be taken back by a door. */
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { useErrorMessage } from "@/app/_lib/use-error-message";
import type { ActDone } from "../acts/truth.ts";
import type { Plan } from "../model/model.ts";
import type { Receipt } from "./receipt.ts";

/** What else the door said, beyond the act's own sentence. */
function Facts({ r }: { r: ActDone }) {
  const td = useTranslations("one.lens.people.done");
  const err = useErrorMessage();
  const first = r.refused[0];
  return (
    <>
      {first ? <> {td("refused", { n: r.refused.length, reason: err(first.code ? { code: first.code } : null, td("noReason")) })}</> : null}
      {r.routed ? <> {td("routed", { n: r.routed })}</> : null}
      {r.commsFailed ? <> {td("commsFailed", { n: r.commsFailed })}</> : null}
    </>
  );
}

export function ReceiptLine({ r, done }: { r: Receipt | null; done: (p: Plan, result: ActDone) => ReactNode }) {
  const td = useTranslations("one.lens.people.done");
  return (
    <div className="receipt" role="status" aria-live="polite" hidden={!r} data-role="one-receipt">
      {r ? (
        <span>
          {r.kind === "done" ? <>{done(r.plan, r.result)}<Facts r={r.result} /></>
            : r.kind === "moved" ? (r.plan.people.length === 1 ? td("moved", { name: r.plan.people[0].name }) : td("movedMany"))
            : r.kind === "noneBelow" ? td("noneBelow", { n: r.score })
            : r.kind === "noDrafts" ? td("noDrafts")
            : td("unknown", { text: r.text })}
        </span>
      ) : null}
    </div>
  );
}
