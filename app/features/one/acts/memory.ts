/*
 * The doors of the fixture harness (/one-lab on the contest data), which has no server behind it.
 * Each answers the way the app's door answers on the shipped axis, so the lenses apply one shape in
 * both places. Nothing here is reachable from the app: the live tab is given app.ts.
 */
import type { ActDoors, Truth } from "./truth.ts";
import { done, truthOf } from "./truth.ts";

export const memoryDoors: ActDoors = {
  async run(plan, m) {
    const at = new Date(m.NOW).toISOString();
    const truths: Truth[] = plan.people.map((e) => {
      const t = truthOf(e);
      if (plan.kind === "advance") return { ...t, stage: e.next ?? e.stage, approvalKind: null, approvalDetail: null, stageChangedAt: at };
      if (plan.kind === "reject") return { ...t, status: "rejected" };
      if (plan.kind === "book" && e.gate === "calendar") return { ...t, approvalKind: null, approvalDetail: null };
      return t;
    });
    const sends = plan.kind === "approve" || plan.kind === "book" || plan.kind === "link";
    return done(truths, { delivery: sends ? (m.relayOn ? "sent" : "queued") : null, letterState: plan.kind === "approve" ? "released" : null });
  },
};
