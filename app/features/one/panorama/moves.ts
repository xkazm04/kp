/*
 * What the Panorama does when asked: the questions, the moving about, the acts (ported from the
 * winner's ask / focus / walk / closer / back / arm / commit / suggest). Each one changes the
 * engine's state and then says so once (`emit`), so React renders once per act, never per frame.
 */
import { askPeople, type AskId, type Suggestion } from "../model/asks.ts";
import { byNeed, letterMoved, type ActKind, type Person } from "../model/model.ts";
import type { Intent } from "../model/resolve.ts";
import type { SnapshotSlot } from "../model/snapshot.ts";
import { receiptN, type Receipt } from "../frame/receipt.ts";
import type { ActDone, ActResult } from "../acts/truth.ts";
import { layoutRange } from "./landform.ts";
import type { Panorama } from "./engine.ts";
import type { Armed, Ask, AskKey, Pane } from "./types.ts";

/** The chips that open the reading pane as they ask. */
const PANE_ASKS: ReadonlySet<AskKey> = new Set(["interviews", "letters", "outbox", "funnel"]);
const isChip = (k: AskKey): k is AskId => k !== "people" && k !== "role";

export type { Receipt };


export type AskOpt = { list?: Person[]; about?: Ask["about"]; only?: boolean; keep?: boolean; pane?: boolean; stay?: boolean };

/** ids: who stays lit. order: the walk. The default question lights everybody and walks those who wait. */
export function ask(k: Panorama, key: AskKey, opt: AskOpt = {}) {
  const S = k.S, list = opt.list ?? (isChip(key) ? askPeople(k.m, key) : []);
  S.ask = { key, order: (list ?? []).map((e) => e.id), ids: key === "needs" && !opt.only ? null : list ? new Set(list.map((e) => e.id)) : null, list: opt.list ?? null, about: opt.about ?? null };
  S.sel = null; S.armed = null; S.preview = null;
  if (!opt.keep) S.focus = S.ask.order[0] ?? null;
  if (opt.pane !== undefined ? opt.pane : PANE_ASKS.has(key)) openPane(k, { kind: key as Pane["kind"] }); else if (!opt.keep) closePane(k, true);
  if (!opt.stay) k.fly(k.fitCam());
  render(k);
}

export function render(k: Panorama) { k.emit(); k.solveSoon(); k.wake(); }

export function openPane(k: Panorama, p: Pane) {
  const S = k.S; S.pane = p; S.paneBack = p.kind === "person" ? S.paneBack : null;
  k.emit();
  const w = k.hooks.paneWidth();
  if (w !== S.paneW) { S.paneW = w; k.relayout(); }
  k.chrome();
}
export function closePane(k: Panorama, quiet?: boolean) {
  const S = k.S; if (!S.pane) return;
  S.pane = null; S.paneW = 0; k.emit(); k.relayout();
  if (!quiet) k.hooks.focus("canvas");
  k.chrome();
}

function seen(k: Panorama, id: string) {
  const v = k.LAY?.at.get(id); if (!v) return true;
  const X = k.sx(v.x, k.camGoal());
  return X > k.S.L + 30 && X < k.viewW() - 120;
}
export function focus(k: Panorama, id: string, o: { keepSel?: boolean; close?: number } = {}) {
  const S = k.S; S.focus = id; S.armed = null; if (!o.keepSel) S.sel = null;
  const v = k.LAY?.at.get(id);
  if (v && (o.close || !seen(k, id))) k.fly({ p: o.close ? Math.max(k.camGoal().p, o.close) : k.camGoal().p, c: v.x }, o.close ? 900 : 420);
  if (S.pane?.kind === "person") { S.pane.id = id; S.pane.fresh = true; }
  k.emit(); k.solveSoon(); k.wake();
}
export function goStage(k: Panorama, s: string) {
  const m = k.LAY?.mass.find((z) => z.stage === s); if (!m) return;
  k.fly({ p: Math.min(12, k.avail() / (m.x1 - m.x0 + 6)), c: m.c });
  k.hooks.focus("canvas");
}
export function openPerson(k: Panorama, id: string | null) {
  if (!id) return;
  k.S.focus = id; openPane(k, { kind: "person", id, fresh: true });
  const v = k.LAY?.at.get(id); if (v) k.fly({ p: Math.max(k.camGoal().p, 30), c: v.x }, 900);
  k.emit(); k.hooks.focus("pane-title");
}
export function walk(k: Panorama, d: number) {
  const o = k.S.ask?.order ?? []; if (!o.length) return;
  const i = o.indexOf(k.S.focus ?? ""); focus(k, o[(i + d + o.length) % o.length]);
}
export function neighbour(k: Panorama, d: number, extend: boolean) {
  const S = k.S, p = S.focus ? k.pOf.get(S.focus) : undefined;
  if (!p) { const f = S.ask?.order[0]; if (f) focus(k, f); return; }
  const row = k.P.filter((q) => q.ta && Math.sign(q.side) === Math.sign(p.side)).sort((a, b) => a.tx - b.tx || a.tree - b.tree), q = row[row.indexOf(p) + d];
  if (!q) return;
  if (extend) { if (!S.sel) S.sel = new Set([p.e.id]); S.sel.add(q.e.id); }
  focus(k, q.e.id, { keepSel: extend });
}
export function closer(k: Panorama) {
  const l = k.level(), v = k.S.focus ? k.LAY?.at.get(k.S.focus) : undefined; if (!v) return;
  if (l === 2) return openPerson(k, k.S.focus);
  k.fly({ p: l === 0 ? 8 : 30, c: v.x });
}
/** Esc: one step back, in one order (decision 2): keys card, the act, the pick, the pane, the zoom, the sun, the question. */
export function back(k: Panorama) {
  const S = k.S;
  if (k.keysOpen) return toggleKeys(k, false);
  if (S.armed) return disarm(k);
  if (S.sel) { S.sel = null; return render(k); }
  if (S.pane?.kind === "person" && S.paneBack) { const b = S.paneBack; S.paneBack = null; return openPane(k, b); }
  if (S.pane) return closePane(k);
  const l = k.level(); if (l === 2) return goStage(k, k.massAt(k.camGoal().c).stage); if (l === 1) return k.fly(k.fitCam());
  if (S.t > 0) return setDay(k, 0);
  if (S.ask?.key !== "needs") ask(k, "needs");
}
export function setDay(k: Panorama, t: number) {
  k.S.t = t; k.relayout(); k.emit(); k.wake();
}
export function clearSel(k: Panorama) { k.S.sel = null; render(k); }
/** A row in the pane opens its person; Close comes back to the list it was opened from. */
export function openRow(k: Panorama, id: string) { k.S.paneBack = k.S.pane ? { ...k.S.pane } : null; openPerson(k, id); }
export function sortBy(k: Panorama, v: "wait" | "score") { k.S.sort = v; openPane(k, { kind: "list" }); }
export function readList(k: Panorama) { k.S.sort = "wait"; openPane(k, { kind: "list", fresh: true }); }
/** A pane drawn for the first time starts at its top; returns whether it was fresh, once. */
export function takeFresh(k: Panorama): boolean { const p = k.S.pane; if (!p?.fresh) return false; p.fresh = false; return true; }
/** The ask box lost the reader: its suggestions and the hover they lit go. */
export function leaveAsk(k: Panorama) { endAsk(k); k.S.hover = null; k.solveSoon(); k.wake(); }
export function toggleKeys(k: Panorama, on: boolean) { k.keysOpen = on; k.emit(); k.solveSoon(); k.wake(); }

/* ------------------------------------------------------------------ acts: always shown first */
export function arm(k: Panorama, kind: ActKind, ids: string[], extra?: { slot?: SnapshotSlot | null }) {
  const S = k.S, m = k.m;
  if (S.armed?.busy) return;
  if (S.t) setDay(k, 0);
  const plan = m.plan(kind, ids.filter((id) => kind === "book" || kind === "link" || kind === "approve" || m.get(id)?.next), extra); if (!plan.people.length) return;
  S.armed = { plan, ghost: null, cam: S.armed ? S.armed.cam : { ...k.camGoal() } };
  const LAY = k.LAY!;
  if (kind === "advance") {
    const ov = new Map(plan.people.map((e) => [e.id, { stage: e.next ?? e.stage }])), L2 = layoutRange(m, k.people(), 0, ov, LAY.gap);
    S.armed.ghost = plan.people.map((e) => { const v = L2.at.get(e.id)!, i = m.STAGES.indexOf(e.next ?? e.stage); return { id: e.id, x: v.x - L2.mass[i].c + LAY.mass[i].c, el: v.el }; });
    const xs = S.armed.ghost.map((g) => ("x" in g ? g.x : 0)).concat(plan.people.map((e) => LAY.at.get(e.id)?.x ?? 0)), a = Math.min(...xs), b = Math.max(...xs), g = k.camGoal();
    if (k.sx(a, g) < S.L + 20 || k.sx(b, g) > k.viewW() - 40) k.fly({ p: k.avail() / (b - a + 24 + (b - a) * 0.2), c: (a + b) / 2 }, 700);
  }
  if (kind === "reject") S.armed.ghost = plan.people.map((e) => ({ id: e.id, gone: true as const }));
  k.emit(); k.wake(); k.hooks.focus("dock-yes");
}
export function disarm(k: Panorama) {
  if (k.S.armed?.busy) return; // the door is answering: the act cannot be called back now
  const c = k.S.armed?.cam; k.S.armed = null; if (c) k.fly(c, 520);
  k.emit(); k.wake(); k.hooks.focus("dock-act");
}
export function tell(k: Panorama, r: Receipt) {
  k.receipt = r;
  if (k.receiptT) clearTimeout(k.receiptT);
  k.receiptT = setTimeout(() => { k.receipt = null; k.emit(); }, 9000);
  k.emit();
}
const rn = receiptN;

/** The act goes to its door. Nothing moves until the door answers; then each person lands where the
 *  answer puts them. A refusal stays on the dock in its own words; a row that moved under the act is
 *  placed where it is now, and the receipt says so. No act offers an undo (frame/receipt.ts). */
export function commit(k: Panorama) {
  const A = k.S.armed; if (!A || A.busy || letterMoved(A.plan)) return;
  A.busy = true; A.fail = null; k.emit();
  void k.hooks.doors.run(A.plan, k.m).then((r) => settle(k, A, r));
}
function settle(k: Panorama, A: Armed, r: ActResult) {
  const S = k.S, m = k.m; A.busy = false;
  if (!r.ok) {
    r.truths.forEach((t) => m.place(t));
    const ls = r.letterState; if (ls) A.plan.people.forEach((e) => { if (e.held) e.held.state = ls; });
    if (A.plan.kind === "approve") k.hooks.reads.again(A.plan.ids[0]);
    if (!r.stale) { A.fail = { code: r.code, letterState: ls }; k.emit(); return; }
    if (S.armed === A) S.armed = null;
    resync(k); k.relayout(); render(k); tell(k, { kind: "moved", plan: A.plan, n: rn() }); return;
  }
  landed(k, A, r);
}
/** The answer came back 2xx. The rest of the act's motion is the winner's: the walk goes on. */
function landed(k: Panorama, A: Armed, r: ActDone) {
  const S = k.S, m = k.m, live = S.armed === A;
  const p = A.plan, order = S.ask?.order.slice() ?? [], i = Math.max(...p.ids.map((id) => order.indexOf(id)));
  const from = p.people.flatMap((e) => { const q = k.pOf.get(e.id); return q ? [[q, q.x, q.el] as const] : []; });
  m.apply(p, r);
  if (live) { S.armed = null; S.sel = null; }
  /* the walk goes on: the next person who has not been decided takes the hand */
  const left = (id: string) => { const e = m.get(id); return e != null && !e.rejected && !p.ids.includes(id); };
  const nxt = order.slice(i + 1).find(left) ?? order.find(left) ?? null;
  resync(k);
  k.relayout();
  if (p.kind === "advance" && !k.calm) from.forEach(([q, x, el], j) => { q.fly = { x, el, t: performance.now() + Math.min(j * 45, 700), ms: 820 }; });
  if (live) {
    if (p.kind !== "approve" && S.pane?.kind !== "person") S.focus = nxt ?? S.focus;
    else if (S.pane?.kind === "person" && p.kind === "reject") { closePane(k, true); S.focus = nxt; }
    const f = S.focus ? m.get(S.focus) : undefined;
    if (!(f && !f.rejected)) S.focus = nxt;
    setTimeout(() => {
      if (!S.armed && !S.pane && S.focus) {
        if (A.cam.p > k.fitP * 1.05) { const v = k.LAY?.at.get(S.focus); if (v) k.fly({ p: A.cam.p, c: v.x }, 700); } else k.fly(k.fitCam(), 600);
      }
    }, k.calm ? 0 : 900);
  }
  render(k); tell(k, { kind: "done", plan: p, result: r, n: rn() }); if (live) k.hooks.focus("dock-act");
}
/** After an act: the question's walk is read again from the people as they now are. */
function resync(k: Panorama) {
  const a = k.S.ask; if (!a) return;
  const list = isChip(a.key) ? askPeople(k.m, a.key) : null;
  if (list) { a.order = list.map((e) => e.id); if (a.ids) a.ids = new Set(a.order); }
  else a.order = a.order.filter((id) => { const e = k.m.get(id); return e != null && !e.rejected; });
}
/* ------------------------------------------------------------------ typed words */
export function suggest(k: Panorama, q0: string) {
  const S = k.S, q = q0.trim(); k.sug = []; k.si = -1;
  if (q.length < 2) { S.preview = null; k.emit(); k.solveSoon(); k.wake(); return; }
  const names = k.m.reads.find(q); S.preview = names.length ? new Set(names.map((e) => e.id)) : null;
  names.slice().sort(byNeed).slice(0, 7).forEach((e) => k.sug.push({ e }));
  const f = q.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  [...new Set(k.m.entries.map((e) => e.job))].filter((r) => r.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().includes(f)).slice(0, 4)
    .forEach((r) => k.sug.push({ role: r, n: k.m.entries.filter((e) => e.job === r).length }));
  if (names.length > 7) k.sug.push({ all: names, q });
  k.emit(); k.solveSoon(); k.wake();
}
export function moveSuggestion(k: Panorama, d: number) {
  if (!k.sug.length) return; k.si = (k.si + d + k.sug.length) % k.sug.length;
  const s = k.sug[k.si]; if ("e" in s) { k.S.hover = s.e.id; k.wake(); }
  k.emit();
}
export function endAsk(k: Panorama) { k.sug = []; k.si = -1; k.S.preview = null; k.emit(); }
export function pick(k: Panorama, s: Suggestion) {
  endAsk(k);
  if ("e" in s) { if (k.S.ask?.ids && !k.S.ask.ids.has(s.e.id)) ask(k, "needs", { keep: true, stay: true }); focus(k, s.e.id, { close: 30 }); k.hooks.focus("canvas"); }
  else if ("role" in s) role(k, s.role);
  else ask(k, "people", { list: s.all.slice().sort(byNeed), about: { kind: "match", q: s.q }, only: true });
}
export function role(k: Panorama, r: string) {
  const xs = k.m.entries.filter((e) => e.job === r).sort(byNeed);
  ask(k, "role", { list: xs, about: { kind: "role", role: r } });
}
/** The form was sent: a highlighted suggestion wins, then a single person, then the words. */
export function send(k: Panorama, text: string) {
  if (k.si >= 0 && k.sug[k.si]) return pick(k, k.sug[k.si]);
  if (k.sug.length === 1 && "e" in k.sug[0]) return pick(k, k.sug[0]);
  if (text.trim()) submit(k, text.trim());
}
const MAP: Partial<Record<Intent["intent"], AskKey>> = { decisions: "needs", needs: "needs", stalled: "late", arrivals: "arrivals", interviews: "interviews", letters: "letters", outbox: "outbox", funnel: "funnel", hired: "hired" };
export function submit(k: Panorama, text: string) {
  const r = k.resolve(text); endAsk(k);
  if (r.intent === "real") { if (k.m.demoCount > 0) return ask(k, "real"); return tell(k, { kind: "unknown", text, n: rn() }); }
  const to = MAP[r.intent];
  if (to) return ask(k, to, r.intent === "decisions" ? { pane: true } : {});
  if (r.intent === "role") return role(k, r.role);
  if (r.intent === "people") { const xs = r.ids.map((id) => k.m.get(id)).filter((e): e is Person => e != null && !e.rejected).sort(byNeed); return ask(k, "people", { list: xs, about: { kind: "name" } }); }
  if (r.intent === "profile") { ask(k, "needs", { keep: true, stay: true }); return openPerson(k, r.id); }
  if (r.intent === "advanceTop" || r.intent === "rejectBelow") {
    ask(k, "needs");
    const xs = k.m.entries.filter((e) => e.gate === "decision" && e.next).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const ids = (r.intent === "advanceTop" ? xs.slice(0, r.n) : xs.filter((e) => (e.score ?? -1) < r.n)).map((e) => e.id);
    if (ids.length) { k.S.sel = new Set(ids); arm(k, r.intent === "advanceTop" ? "advance" : "reject", ids); } else tell(k, { kind: "noneBelow", score: r.n, n: rn() });
    return;
  }
  if (r.intent === "advance" || r.intent === "reject" || r.intent === "book" || r.intent === "letter") {
    ask(k, "needs", { keep: true, stay: true }); focus(k, r.id);
    if (r.intent === "letter") return openPerson(k, r.id);
    return arm(k, r.intent, [r.id]);
  }
  if (r.intent === "drafts") return tell(k, { kind: "noDrafts", n: rn() });
  tell(k, { kind: "unknown", text, n: rn() });
}

/** The acts the dock offers for one person, in order, as the winner ordered them. */
export function actsFor(e: Person): { act: "advance" | "reject" | "book" | "letter"; tone: "affirm" | "secondary" | "danger" }[] {
  const b: { act: "advance" | "reject" | "book" | "letter"; tone: "affirm" | "secondary" | "danger" }[] = [];
  if (e.gate === "calendar") b.push({ act: "book", tone: "affirm" });
  if (e.held && !/released/.test(e.held.state)) b.push({ act: "letter", tone: "secondary" });
  if (e.next) {
    b.unshift({ act: "advance", tone: "affirm" });
    if (e.gate === "calendar") { const x = b.shift()!; b.splice(1, 0, { ...x, tone: "secondary" }); }
    b.push({ act: "reject", tone: "danger" });
  }
  return b;
}

