/*
 * What the Abacus does when asked (the winner's ask / openRow / openCol / openPerson / closer / back /
 * focus / walk / step / arm / commit / suggest). Each one changes the engine's state and then says so
 * once (`emit`), so React renders once per act, never per frame.
 */
import { askPeople } from "../model/asks.ts";
import { byNeed, fold, letterMoved, type ActKind, type Person } from "../model/model.ts";
import type { Suggestion } from "../model/asks.ts";
import type { SnapshotSlot } from "../model/snapshot.ts";
import { receiptN, type Receipt } from "../frame/receipt.ts";
import type { ActResult } from "../acts/truth.ts";
import type { Abacus } from "./engine.ts";
import { atGate, freeze } from "./rows.ts";
import type { AbaAsk, AbaAskKey, Bead, TapeKind } from "./types.ts";

const TAPES: ReadonlySet<AbaAskKey> = new Set(["interviews", "letters", "outbox", "funnel"]);
const alive = (e: Person | undefined): e is Person => e != null && !e.rejected;
const render = (k: Abacus) => { k.emit(); k.wake(); };

/* ------------------------------------------------------------------ asking */
export function ask(k: Abacus, key: AbaAskKey, o: { list?: Person[]; about?: AbaAsk["about"]; only?: boolean; stay?: boolean } = {}) {
  const S = k.S, list = o.list ?? (key === "people" ? [] : askPeople(k.m, key));
  S.ask = { key, order: (list ?? []).map((e) => e.id), ids: key === "needs" && !o.only ? null : list ? new Set(list.map((e) => e.id)) : null, about: o.about ?? null };
  S.sel = new Set(); S.armed = null; S.preview = null; S.cut = null; S.order = null;
  if (!o.stay) { S.row = S.col = null; S.person = false; S.focus = null; S.near = null; }
  S.tape = TAPES.has(key) ? (key as TapeKind) : null;
  k.rebuild(); k.layout(); render(k);
}
/** After an act: the question's people are read again as they now are. */
function sync(k: Abacus) {
  const a = k.S.ask; if (!a) return;
  const list = a.key !== "people" ? askPeople(k.m, a.key) : null;
  if (list) { a.order = list.map((e) => e.id); if (a.ids) a.ids = new Set(a.order); } else a.order = a.order.filter((id) => alive(k.m.get(id)));
}

/* ------------------------------------------------------------------ levels */
/** The walk stays on the open wire: those the question is about, neediest first. */
export function walkList(k: Abacus): string[] {
  const S = k.S, r = k.ROWS.find((x) => x.job === S.row); if (!r) return S.ask?.order ?? [];
  const want = S.ask?.ids, inCol = (e: Person) => S.col == null || e.stage === k.m.STAGES[S.col];
  return (want ? r.all.filter((e) => want.has(e.id) && inCol(e)) : r.all.filter((e) => atGate(e) && inCol(e))).sort(byNeed).map((e) => e.id);
}
export function openRow(k: Abacus, job: string, id?: string | null) {
  const S = k.S, m = k.m;
  S.armed = null; if (S.row !== job) { S.sel = new Set(); S.cut = null; }
  if (id && S.col != null && m.get(id)?.stage !== m.STAGES[S.col]) S.col = null;
  S.row = job; S.near = job; freeze(k);
  const o = walkList(k), cur = S.focus ? m.get(S.focus) : undefined;
  S.focus = id || (cur && cur.job === job ? cur.id : o[0]) || null;
  k.layout(); render(k);
}
export function openCol(k: Abacus, c: number | null) {
  const S = k.S, m = k.m; S.col = c; S.sel = new Set(); S.cut = null; S.person = false;
  if (S.row && c != null && S.focus && m.get(S.focus)?.stage !== m.STAGES[c]) {
    const cell = k.ROWS.find((x) => x.job === S.row)?.cells[c];
    if (cell) S.focus = (cell.gate.slice().sort(byNeed)[0] ?? cell.rest[0])?.id ?? S.focus;
  }
  k.layout(); render(k);
}
export function openPerson(k: Abacus, id: string | null) {
  const S = k.S, e = id ? k.m.get(id) : undefined; if (!alive(e)) return;
  S.focus = e.id; if (S.row !== e.job) { S.row = e.job; S.near = e.job; S.col = null; }
  freeze(k); S.person = true; k.layout(); render(k); k.hooks.focus("dossier");
}
export function closer(k: Abacus) {
  const S = k.S, e = S.focus ? k.m.get(S.focus) : undefined;
  if (S.row == null) { const job = e ? e.job : S.near ?? k.ROWS[0]?.job; if (job) openRow(k, job, S.focus); return; }
  if (!e) return;
  if (S.col == null) return openCol(k, k.m.STAGES.indexOf(e.stage));
  openPerson(k, e.id);
}
/** One step back, in one order: the keys card, a decision, a pick, the person, the gate, the wire, the question. */
export function back(k: Abacus) {
  const S = k.S;
  if (k.keysOpen) return toggleKeys(k, false);
  if (S.armed) return disarm(k);
  if (S.sel.size) { S.sel = new Set(); S.cut = null; return render(k); }
  if (S.person) { S.person = false; k.layout(); render(k); k.hooks.focus("canvas"); return; }
  if (S.col != null) { S.col = null; k.layout(); return render(k); }
  if (S.row != null) { S.near = S.row; S.row = null; k.layout(); return render(k); }
  if (S.tape || S.ask?.key !== "needs") return ask(k, "needs");
  S.focus = null; render(k);
}
/** The card's trail: back to all wires (0) or to the wire (1). */
export function toLevel(k: Abacus, lv: 0 | 1) {
  const S = k.S; S.person = false; S.armed = null; S.sel = new Set(); S.cut = null; S.col = null; if (lv === 0) S.row = null;
  k.layout(); render(k);
}
export function focus(k: Abacus, id: string) {
  const S = k.S, e = k.m.get(id); if (!e) return;
  S.armed = null; S.focus = id; S.near = e.job;
  if (S.row != null && S.row !== e.job) return openRow(k, e.job, id);
  const c = k.m.STAGES.indexOf(e.stage);
  if (S.col != null && S.row && c !== S.col) return openCol(k, c);
  render(k);
}
export function walk(k: Abacus, d: number) { const o = walkList(k); if (!o.length) return; const i = o.indexOf(k.S.focus ?? ""); focus(k, o[(i + d + o.length) % o.length]); }
/** The arrows: along the wire, or to the nearest bead on the next wire. */
export function step(k: Abacus, dx: number, dy: number) {
  const S = k.S, e = S.focus ? k.m.get(S.focus) : undefined, open = S.row != null;
  if (!e) {
    const r = k.ROWS.find((x) => x.job === S.near) ?? k.ROWS[0]; if (!r) return;
    const f = r.all.filter(atGate).sort(byNeed)[0] ?? r.cells.flatMap((c) => c.rest.concat(c.gate))[0]; if (f) focus(k, f.id); return;
  }
  const p = k.bOf.get(e.id); if (!p) return;
  let best: Bead | null = null, bd = 1e9;
  if ((open && p.plate) || (open && dy)) {
    for (const q of k.B) {
      if (q === p || q.e.job !== e.job || !q.ta) continue;
      const X = q.tx + q.tw / 2 - (p.tx + p.tw / 2), Y = q.ty + q.th / 2 - (p.ty + p.th / 2), along = dx ? X * dx : Y * dy, across = Math.abs(dx ? Y : X);
      if (along < 3) continue; const d = along + across * 2.6; if (d < bd) { bd = d; best = q; }
    }
    if (best) focus(k, best.e.id); return;
  }
  if (dx) {
    const line = k.B.filter((q) => q.ta && q.e.job === e.job && (!open || Math.abs(q.ty - p.ty) < 4)).sort((a, b) => a.tx - b.tx), q = line[line.indexOf(p) + dx];
    if (q) focus(k, q.e.id); return;
  }
  const r = k.ROWS[k.ROWS.findIndex((x) => x.job === e.job) + dy]; if (!r) return;
  for (const z of r.all) { const q = k.bOf.get(z.id); if (!q) continue; const d = Math.abs(q.tx - p.tx); if (d < bd) { bd = d; best = q; } }
  if (best) focus(k, best.e.id);
}
/** A wire button's arrows: the next wire is named, not opened. */
export function nearWire(k: Abacus, job: string, d: number): string | null {
  const i = k.ROWS.findIndex((r) => r.job === job), r = k.ROWS[Math.max(0, Math.min(k.ROWS.length - 1, i + d))];
  if (!r) return null; k.S.near = r.job; render(k); return r.job;
}
export function hoverWire(k: Abacus, job: string) { if (k.S.near !== job) { k.S.near = job; render(k); } }

/* ------------------------------------------------------------------ picking */
export function sortBy(k: Abacus, v: "score" | "wait") { k.S.sort = v; k.layout(); render(k); }
export function clearSel(k: Abacus) { k.S.sel = new Set(); k.S.cut = null; render(k); }
export function toggleSel(k: Abacus, id: string) {
  const S = k.S, e = k.m.get(id); if (!e) return;
  if (S.row == null) openRow(k, e.job, id);
  const s = new Set(S.sel); if (s.has(id)) s.delete(id); else s.add(id); S.sel = s; S.focus = id; render(k);
}
/** The score cut: everyone at the open gate from this score up is picked. */
export function cutAt(k: Abacus, v: number) {
  const S = k.S, c = S.col != null ? k.ROWS.find((r) => r.job === S.row)?.cells[S.col] : undefined; if (!c) return;
  S.cut = v; S.sel = new Set(c.gate.concat(c.rest).filter((e) => e.score != null && e.score >= v).map((e) => e.id));
  render(k); k.hooks.focus("cut");
}

/* ------------------------------------------------------------------ acts: always shown first */
export function arm(k: Abacus, kind: ActKind, ids: (string | null)[], extra?: { slot?: SnapshotSlot | null }) {
  const S = k.S, m = k.m;
  if (S.armed?.busy) return;
  const plan = m.plan(kind, ids.filter((id): id is string => id != null && (kind === "book" || kind === "link" || kind === "approve" || m.get(id)?.next != null)), extra);
  if (!plan.people.length) return; const first = plan.people[0];
  S.person = false;
  if (S.row == null || !plan.people.some((e) => e.job === S.row)) { S.row = first.job; S.near = first.job; S.col = null; freeze(k); }
  S.focus = first.id; S.armed = { plan }; if (plan.people.length > 1) S.sel = new Set(plan.ids);
  k.layout(); render(k); k.hooks.focus("card-yes");
}
/** The card's act buttons: the picked people when there are some, else the person in hand. */
export function act(k: Abacus, kind: ActKind) { const S = k.S; arm(k, kind, S.sel.size && kind !== "approve" ? [...S.sel] : [S.focus]); }
export function slot(k: Abacus, i: number) { const A = k.S.armed; if (A) arm(k, "book", A.plan.ids, { slot: k.m.slots[i] ?? null }); }
export function disarm(k: Abacus) { if (k.S.armed?.busy) return; k.S.armed = null; render(k); k.hooks.focus("card-act"); }
export function tell(k: Abacus, r: Receipt) {
  k.receipt = r;
  if (k.receiptT) clearTimeout(k.receiptT);
  k.receiptT = setTimeout(() => { k.receipt = null; k.emit(); }, 9000);
  k.emit();
}
/** The act goes to its door; a bead moves only after a 2xx, to where the answer puts it. A refusal
 *  stays on the card in its own words; a row that moved under the act is placed where it is now.
 *  No act offers an undo (frame/receipt.ts). */
export function commit(k: Abacus) {
  const A = k.S.armed; if (!A || A.busy || letterMoved(A.plan)) return;
  A.busy = true; A.fail = null; k.emit();
  void k.hooks.doors.run(A.plan, k.m).then((r) => settle(k, A, r));
}
function settle(k: Abacus, A: NonNullable<Abacus["S"]["armed"]>, r: ActResult) {
  const S = k.S, m = k.m; A.busy = false;
  if (!r.ok) {
    r.truths.forEach((t) => m.place(t));
    const ls = r.letterState; if (ls) A.plan.people.forEach((e) => { if (e.held) e.held.state = ls; });
    if (A.plan.kind === "approve") k.hooks.reads.again(A.plan.ids[0]);
    if (!r.stale) { A.fail = { code: r.code, letterState: ls }; k.emit(); return; }
    if (S.armed === A) S.armed = null;
    sync(k); k.rebuild(); k.layout(); render(k); tell(k, { kind: "moved", plan: A.plan, n: receiptN() }); return;
  }
  const p = A.plan, live = S.armed === A, o = walkList(k), i = Math.max(...p.ids.map((id) => o.indexOf(id)));
  const ok = (id: string) => alive(m.get(id)) && !p.ids.includes(id);
  const nxt = o.slice(i + 1).find(ok) ?? o.find(ok) ?? null;
  m.apply(p, r);
  if (live) { S.armed = null; S.sel = new Set(); S.cut = null; }
  if (!k.calm) p.people.forEach((e, j) => { const q = k.bOf.get(e.id); if (q && e.rejected) { q.fall = true; q.vy = -0.18 - (j % 4) * 0.03; } });
  sync(k); k.rebuild(); if (S.row && !k.ROWS.some((x) => x.job === S.row)) { S.row = null; S.col = null; }
  if (live) S.focus = p.kind === "approve" ? p.ids[0] : nxt;
  k.layout(); render(k); tell(k, { kind: "done", plan: p, result: r, n: receiptN() }); if (live) k.hooks.focus("card-act");
}

/* ------------------------------------------------------------------ typed words */
export function suggest(k: Abacus, q0: string) {
  const S = k.S, m = k.m, q = q0.trim(); k.sug = []; k.si = -1;
  if (q.length < 2) { S.preview = null; render(k); return; }
  const names = m.reads.find(q), f = fold(q), sug: Suggestion[] = [];
  names.slice().sort(byNeed).slice(0, 7).forEach((e) => sug.push({ e }));
  const rs = [...new Set(m.entries.map((e) => e.job))].filter((r) => fold(r).includes(f));
  rs.slice(0, 4).forEach((r) => sug.push({ role: r, n: m.entries.filter((e) => e.job === r).length }));
  if (names.length > 7) sug.push({ all: names, q });
  k.sug = sug;
  S.preview = names.length ? new Set(names.map((e) => e.id)) : rs.length ? new Set(m.entries.filter((e) => rs.includes(e.job)).map((e) => e.id)) : null;
  render(k);
}
export function moveSuggestion(k: Abacus, d: number) {
  if (!k.sug.length) return; k.si = (k.si + d + k.sug.length) % k.sug.length;
  const s = k.sug[k.si]; if ("e" in s) k.S.hover = s.e.id; render(k);
}
export function endAsk(k: Abacus) { k.sug = []; k.si = -1; k.S.preview = null; render(k); }
export function leaveAsk(k: Abacus) { k.S.hover = null; endAsk(k); }
function find(k: Abacus, e: Person) {
  const S = k.S; if (S.ask?.key !== "needs") ask(k, "needs");
  S.focus = e.id; S.col = k.m.STAGES.indexOf(e.stage); S.person = false; openRow(k, e.job, e.id); k.hooks.focus("canvas");
}
export function pick(k: Abacus, s: Suggestion) {
  endAsk(k);
  if ("e" in s) find(k, s.e);
  else if ("role" in s) { ask(k, "needs"); openRow(k, s.role); k.hooks.focus("canvas"); }
  else ask(k, "people", { list: s.all, about: { kind: "match", q: s.q, n: s.all.length }, only: true });
}
/** The form was sent: a highlighted suggestion wins, then a single person, then the words. */
export function send(k: Abacus, text: string) {
  if (k.si >= 0 && k.sug[k.si]) return pick(k, k.sug[k.si]);
  if (k.sug.length === 1) return pick(k, k.sug[0]);
  if (text.trim()) submit(k, text.trim());
}
const MAP: Partial<Record<string, AbaAskKey>> = { decisions: "needs", needs: "needs", stalled: "late", arrivals: "arrivals", interviews: "interviews", letters: "letters", outbox: "outbox", funnel: "funnel" };
export function submit(k: Abacus, text: string) {
  const m = k.m, r = k.resolve(text); endAsk(k);
  if (r.intent === "real") return m.demoCount > 0 ? ask(k, "real") : tell(k, { kind: "unknown", text, n: receiptN() });
  if (r.intent === "hired") { ask(k, "needs"); return openCol(k, m.STAGES.length - 1); }
  const to = MAP[r.intent]; if (to) return ask(k, to);
  if (r.intent === "role") { ask(k, "needs"); return openRow(k, r.role); }
  if (r.intent === "people") { const xs = r.ids.map((id) => m.get(id)).filter(alive); return ask(k, "people", { list: xs, about: { kind: "name", n: xs.length } }); }
  if (r.intent === "profile") { const e = m.get(r.id); if (alive(e)) find(k, e); return; }
  if (r.intent === "advanceTop" || r.intent === "rejectBelow") {
    ask(k, "needs");
    const xs = m.entries.filter((e) => e.gate === "decision" && e.next).sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    const ids = (r.intent === "advanceTop" ? xs.slice(0, r.n) : xs.filter((e) => (e.score ?? -1) < r.n)).map((e) => e.id);
    return ids.length ? arm(k, r.intent === "advanceTop" ? "advance" : "reject", ids) : tell(k, { kind: "noneBelow", score: r.n, n: receiptN() });
  }
  if (r.intent === "advance" || r.intent === "reject" || r.intent === "book") { ask(k, "needs"); return arm(k, r.intent, [r.id]); }
  if (r.intent === "letter") return openPerson(k, r.id);
  if (r.intent === "drafts") return tell(k, { kind: "noDrafts", n: receiptN() });
  tell(k, { kind: "unknown", text, n: receiptN() });
}
export function toggleKeys(k: Abacus, on: boolean) { k.keysOpen = on; k.emit(); }

/** A row on the tape: a letter or a message opens the person; anything else, their wire. */
export function tapeRow(k: Abacus, id: string) {
  const S = k.S, e = k.m.get(id); if (!e) return; S.col = null; S.person = false;
  if (S.ask?.key === "letters" || S.ask?.key === "outbox") openPerson(k, e.id); else openRow(k, e.job, e.id);
}
