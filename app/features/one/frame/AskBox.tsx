"use client";

/*
 * The ask box both lenses share (the winner's form.ask): type a name to find one person, or ask a
 * question. Suggestions are the lens's (it knows who matches and lights them while you type); this
 * part owns only the field, the list and the keys inside the field.
 */
import { useRef, useState, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { stateOf, type OneModel } from "../model/model.ts";
import type { Suggestion } from "../model/asks.ts";
import { Mark } from "./Mark";

export type AskBoxProps = {
  m: OneModel;
  placeholder: string;
  sug: Suggestion[];
  si: number;
  /** "role" on the range, "wire" on the abacus. */
  roleWord: "role" | "wire";
  inputRef: RefObject<HTMLInputElement | null>;
  onInput: (q: string) => void;
  onMove: (d: number) => void;
  onSend: (text: string) => void;
  onPick: (s: Suggestion) => void;
  onLeave: () => void;
};

export function AskBox({ m, placeholder, sug, si, roleWord, inputRef, onInput, onMove, onSend, onPick, onLeave }: AskBoxProps) {
  const t = useTranslations("one.lens.frame");
  const [q, setQ] = useState("");
  const listId = "one-sug";
  const formRef = useRef<HTMLFormElement>(null);
  const open = sug.length > 0;
  const clear = () => { setQ(""); inputRef.current?.blur(); };
  return (
    <form
      className="ask"
      role="search"
      autoComplete="off"
      ref={formRef}
      onSubmit={(ev) => { ev.preventDefault(); const text = q; clear(); onSend(text); }}
    >
      <label className="k-field" data-role="one-ask">
        <span className="sr">{t("askLabel")}</span>
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={si >= 0 ? "one-s" + si : undefined}
          placeholder={placeholder}
          value={q}
          data-role="one-ask-input"
          onChange={(ev) => { setQ(ev.target.value); onInput(ev.target.value); }}
          onKeyDown={(ev) => {
            if (ev.key === "Escape") { clear(); return; }
            if (!open || (ev.key !== "ArrowDown" && ev.key !== "ArrowUp")) return;
            ev.preventDefault(); onMove(ev.key === "ArrowDown" ? 1 : -1);
          }}
          onBlur={() => setTimeout(() => { if (document.activeElement !== inputRef.current) onLeave(); }, 160)}
        />
        <kbd className="kp-kbd" aria-hidden="true">/</kbd>
      </label>
      <ul className="sug" id={listId} role="listbox" aria-label={t("matches")} hidden={!open}>
        {sug.map((s, i) => (
          <li
            key={i}
            role="option"
            id={"one-s" + i}
            aria-selected={i === si}
            ref={(el) => { if (el && i === si) el.scrollIntoView({ block: "nearest" }); }}
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => { clear(); onPick(s); }}
          >
            {"e" in s ? (
              <>
                <Mark k={stateOf(s.e)} /><b>{s.e.name}</b><span>{s.e.job}</span>
                <em>{m.label(s.e.stage)} · {s.e.score ?? "—"}{m.demoCount > 0 && !s.e.demo ? " · " + t("suggest.real") : ""}</em>
              </>
            ) : "role" in s ? (
              <><Mark k="ring" /><b>{s.role}</b><span>{t(`suggest.${roleWord}`)}</span><em>{t("suggest.people", { n: s.n })}</em></>
            ) : (
              <><Mark k="ring" /><b>{t("suggest.all", { n: s.all.length, q: s.q })}</b><span /><em>{t("suggest.light")}</em></>
            )}
          </li>
        ))}
      </ul>
    </form>
  );
}
