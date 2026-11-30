"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Link2, Search, X } from "lucide-react";
import { cx } from "./ui";

// Asked right after something becomes Blocked or BLOCKING: which task holds it up (or which
// tasks it holds up). Pick one or several, or skip: a link is optional.

export type BlockCandidate = { id: string; name: string; hint?: string };

export function BlockPrompt({
  dir,
  names,
  candidates,
  initial = [],
  onSave,
  onClose,
}: {
  /** "by": what blocks these; "blocking": what these block. */
  dir: "by" | "blocking";
  /** The task(s) just changed, for the heading. */
  names: string[];
  candidates: BlockCandidate[];
  initial?: string[];
  onSave: (others: string[]) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>(initial);
  const [hi, setHi] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const byId = useMemo(() => new Map(candidates.map((c) => [c.id, c])), [candidates]);
  const results = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = candidates.filter((c) => words.every((w) => c.name.toLowerCase().includes(w) || (c.hint ?? "").toLowerCase().includes(w)));
    if (words[0]) hits.sort((a, b) => Number(!a.name.toLowerCase().startsWith(words[0])) - Number(!b.name.toLowerCase().startsWith(words[0])));
    return hits.slice(0, 8);
  }, [q, candidates]);

  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const changed = picked.length !== initial.length || picked.some((id) => !initial.includes(id));
  const who = names.length === 1 ? `“${names[0]}”` : `${names.length} tasks`;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-start justify-center bg-black/30 p-4 pt-[14vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        role="dialog"
        aria-label={dir === "by" ? "Blocked by" : "Blocking"}
        className="animate-pop w-full max-w-md rounded-2xl bg-[#10131d]/95 p-3 shadow-2xl ring-1 ring-white/12 backdrop-blur-xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(h + 1, results.length - 1)); }
          if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
          if (e.key === "Enter") {
            e.preventDefault();
            // Enter picks the highlighted result; with nothing typed it saves what's picked.
            if (q.trim() && results[hi]) { toggle(results[hi].id); setQ(""); setHi(0); }
            else if (changed) onSave(picked);
            else onClose();
          }
        }}
      >
        <div className="flex items-start gap-2 px-1">
          <Link2 className="mt-0.5 size-4 shrink-0 text-danger-hi" />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold">{dir === "by" ? "Blocked by…" : "Blocking…"}</h2>
            <p className="truncate text-xs text-ink-3">
              {dir === "by" ? `What's holding up ${who}? It becomes BLOCKING.` : `What is ${who} holding up? It becomes Blocked.`} Optional.
            </p>
          </div>
          <button type="button" aria-label="Skip" onClick={onClose} className="rounded p-1 text-ink-3 hover:bg-white/8 hover:text-ink">
            <X className="size-4" />
          </button>
        </div>

        {picked.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1 px-1">
            {picked.map((id) => (
              <span key={id} className="inline-flex max-w-full items-center gap-1 rounded-md bg-danger/15 py-0.5 pl-2 pr-1 text-[12px] text-danger-hi ring-1 ring-danger/30">
                <span className="truncate">{byId.get(id)?.name ?? "(a finished or hidden task)"}</span>
                <button type="button" aria-label="Remove link" onClick={() => toggle(id)} className="rounded hover:bg-white/10"><X className="size-3" /></button>
              </span>
            ))}
          </div>
        )}

        <label className="mt-2 flex items-center gap-2 rounded-xl bg-white/8 px-3 py-2">
          <Search className="size-3.5 text-ink-3" />
          <input
            ref={input}
            value={q}
            onChange={(e) => { setQ(e.target.value); setHi(0); }}
            placeholder={dir === "by" ? "Search the task it's waiting on" : "Search the task it holds up"}
            className="w-full bg-transparent text-[13px] outline-none placeholder:text-ink-3"
          />
        </label>

        <ul className="mt-1 max-h-72 overflow-y-auto scroll-thin">
          {results.map((c, i) => {
            const on = picked.includes(c.id);
            return (
              <li key={c.id}>
                <button
                  type="button"
                  onMouseEnter={() => setHi(i)}
                  onClick={() => { toggle(c.id); input.current?.focus(); }}
                  className={cx("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px]", i === hi && "bg-white/8")}
                >
                  <span className={cx("grid size-4 shrink-0 place-items-center rounded-[5px] ring-1", on ? "bg-danger text-white ring-danger" : "ring-white/25")}>
                    {on && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {c.hint && <span className="max-w-40 shrink-0 truncate text-[11.5px] text-ink-3">{c.hint}</span>}
                </button>
              </li>
            );
          })}
          {!results.length && <li className="px-2 py-3 text-[13px] text-ink-3">No open task matches.</li>}
        </ul>

        <div className="mt-2 flex items-center justify-end gap-2 border-t border-white/8 pt-2">
          <span className="mr-auto text-[11.5px] text-ink-3">Enter picks · Esc skips</span>
          <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-xs text-ink-3 hover:bg-white/8 hover:text-ink">
            {initial.length ? "Cancel" : "Skip"}
          </button>
          <button
            type="button"
            disabled={!changed}
            onClick={() => onSave(picked)}
            className="rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
          >
            {picked.length ? `Link ${picked.length}` : initial.length ? "Remove links" : "Link"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
