"use client";

/*
 * The One lenses on the workspace's own data: the app's bulk reads (useOneData), its write doors
 * (acts/app.ts) and its per-person reads (frame/reads.ts). What the One tab and /one mount
 * (OneMount.tsx), in one of two frames:
 *   tab   inside the workspace, which is home: no link back, and its palette owns Ctrl/⌘ K;
 *   page  `/one`, the whole viewport: the brand links back to the workspace, and so does Ctrl/⌘ K.
 */
import { useMemo } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { LoadingGap } from "@/app/_components/ui/LoadingGap";
import { useErrorMessage } from "@/app/_lib/use-error-message";
import { appDoors } from "../acts/app.ts";
import { K_BTN_SECONDARY_SM } from "./recipes";
import { Lenses, type LensesProps } from "./Lenses";
import { createAppReads } from "./reads.ts";
import { useOneData } from "./useOneData.ts";

export type OneLiveFrame = "tab" | "page";

export function OneLive({ frame = "tab", first, onPanorama, onAbacus }: { frame?: OneLiveFrame } & Pick<LensesProps, "first" | "onPanorama" | "onAbacus">) {
  const t = useTranslations("one.lens.frame");
  const router = useRouter();
  const home = useMemo(() => (frame === "page" ? { href: "/", go: () => router.push("/") } : undefined), [frame, router]);
  const err = useErrorMessage();
  const d = useOneData();
  if (d.state === "loading") return <LoadingGap className="h-full" label={t("reading")} />;
  if (d.state === "error") {
    return (
      <div className="k-kit grid h-full place-content-center gap-3" role="alert" data-role="one-read-failed">
        <p>{err(d.code ? { code: d.code } : null, t("readFailed"))}</p>
        <div><button type="button" className={K_BTN_SECONDARY_SM} onClick={d.retry}>{t("retry")}</button></div>
      </div>
    );
  }
  const { snap, model } = d;
  return <Lenses key={snap.asOf} model={model} doors={appDoors} reads={(changed) => createAppReads(snap, model, changed)} first={first} home={home} onPanorama={onPanorama} onAbacus={onAbacus} />;
}
