"use client";

/*
 * The One lenses' bulk reads, made once when the page opens and folded into one snapshot
 * (model/adapt.ts). Only the pipeline read is required: without it there is nobody to draw, and the
 * page says the read failed, in the reader's language. Any other read that fails is recorded in
 * `unread`, and the lens says what is missing instead of drawing it as zero.
 *
 * No polling: the model is built once per load (an engine is made per model, and remaking it
 * mid-session would throw the reader's place away). An act re-reads only the people it touched
 * (acts/app.ts); `retry` reads everything again.
 */
import { useEffect, useState } from "react";
import { adaptSnapshot, type OneBodies } from "../model/adapt.ts";
import { createOneModel, type OneModel } from "../model/model.ts";
import type { OneSnapshot } from "../model/snapshot.ts";

export const ONE_READS: Record<keyof OneBodies, string> = {
  pipeline: "/api/pipeline",
  schedule: "/api/schedule?limit=200",
  slots: "/api/schedule?slots=1",
  comms: "/api/comms?limit=500",
  letters: "/api/outreach-letters?state=drafted&limit=200",
  analytics: "/api/analytics?days=30",
};

export type OneData =
  | { state: "loading" }
  | { state: "error"; code: string | null; retry: () => void }
  | { state: "ready"; snap: OneSnapshot; model: OneModel; retry: () => void };

type Got = { ok: boolean; body: unknown };

async function get(url: string): Promise<Got> {
  try {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    return { ok: r.ok, body: await r.json().catch(() => null) };
  } catch {
    // No answer: this read is missing, and adaptSnapshot records it as unread.
    return { ok: false, body: null };
  }
}

export function useOneData(): OneData {
  const [epoch, setEpoch] = useState(0);
  const [data, setData] = useState<OneData>({ state: "loading" });
  useEffect(() => {
    let gone = false;
    const retry = () => setEpoch((n) => n + 1);
    const keys = Object.keys(ONE_READS) as (keyof OneBodies)[];
    void Promise.all(keys.map((key) => get(ONE_READS[key]))).then((got) => {
      if (gone) return;
      const body = (key: keyof OneBodies) => { const g = got[keys.indexOf(key)]; return g.ok ? g.body : null; };
      const bodies = Object.fromEntries(keys.map((key) => [key, body(key)])) as OneBodies;
      const snap = adaptSnapshot(bodies, new Date().toISOString());
      if (!snap) {
        const p = got[keys.indexOf("pipeline")].body as { code?: unknown } | null;
        setData({ state: "error", code: typeof p?.code === "string" ? p.code : null, retry });
        return;
      }
      setData({ state: "ready", snap, model: createOneModel(snap), retry });
    });
    return () => { gone = true; };
  }, [epoch]);
  return data;
}
