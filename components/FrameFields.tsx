"use client";

import { useEffect, useState } from "react";
import { Compass, Flag, Info, Loader2, Sparkles } from "lucide-react";
import { LEVEL_LABELS, type Level } from "@/lib/config";
import type { Task } from "@/lib/types";
import { cx, useLatest, useMC } from "./ui";

// Objective and Win Condition: why an item is worth doing, and how you'll know you've won.
// They sit beside the Signal / Noise system and change nothing about it.

const PROMPTS: Record<Level, { objective: string; win: string }> = {
  project: { objective: "What larger outcome are we after, and why?", win: "What outcome shows the project succeeded?" },
  mission: { objective: "What milestone or problem are we tackling?", win: "What result shows the mission succeeded?" },
  task: { objective: "What result or discovery am I after right now?", win: "What confirms this is done?" },
};

type Draft = { objective: string; winCondition: string };

/** Editable Objective and Win Condition, with "Draft with AI". Used in the Details drawer,
 *  keyed by task id so switching items starts fresh. */
export function FrameSection({ task }: { task: Task }) {
  const { apply } = useMC();
  const level = task.level ?? "task";
  const prompts = PROMPTS[level];
  // null = not being edited: show what's saved.
  const [objective, setObjective] = useState<string | null>(null);
  const [win, setWin] = useState<string | null>(null);
  const [drafted, setDrafted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const shownObjective = objective ?? task.objective ?? "";
  const shownWin = win ?? task.winCondition ?? "";

  const save = async (patch: { objective?: string | null; winCondition?: string | null }) => {
    await apply({ changes: [{ id: task.id, patch }], creates: [] });
  };

  // Typed edits save when the field loses focus. An AI draft waits for Keep.
  const blurObjective = () => {
    if (drafted || objective === null) return;
    if (objective.trim() !== (task.objective ?? "")) save({ objective: objective.trim() || null });
    setObjective(null);
  };
  const blurWin = () => {
    if (drafted || win === null) return;
    if (win.trim() !== (task.winCondition ?? "")) save({ winCondition: win.trim() || null });
    setWin(null);
  };

  // Closing the drawer (Escape, the X) removes a focused field without a blur: save what was typed.
  // An AI draft that wasn't kept is dropped.
  const flush = useLatest(() => {
    if (drafted) return;
    const patch: { objective?: string | null; winCondition?: string | null } = {};
    if (objective !== null && objective.trim() !== (task.objective ?? "")) patch.objective = objective.trim() || null;
    if (win !== null && win.trim() !== (task.winCondition ?? "")) patch.winCondition = win.trim() || null;
    if (Object.keys(patch).length) save(patch);
  });
  useEffect(() => () => flush.current(), [flush]);

  const draft = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/frame", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: task.id }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<Draft> & { error?: string };
      if (!res.ok || !data.objective || !data.winCondition) throw new Error(data.error ?? "Couldn't draft them.");
      setObjective(data.objective);
      setWin(data.winCondition);
      setDrafted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't draft them.");
    } finally {
      setBusy(false);
    }
  };

  const keep = () => {
    save({ objective: shownObjective.trim() || null, winCondition: shownWin.trim() || null });
    setObjective(null);
    setWin(null);
    setDrafted(false);
  };
  const discard = () => {
    setObjective(null);
    setWin(null);
    setDrafted(false);
  };

  const pending = task.id.startsWith("tmp-");
  const field = cx(
    "field-sizing-content min-h-[3.25rem] w-full resize-none rounded-xl bg-white/5 px-3 py-2 text-sm leading-snug text-ink ring-1 placeholder:text-ink-3/80 focus:bg-white/8",
    drafted ? "ring-primary/60" : "ring-white/10",
  );

  return (
    <section aria-label="Objective and win condition" className="space-y-3 rounded-2xl p-4 glass-chip">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wider text-ink-3">Why &amp; finish line</h3>
        {!drafted && (
          <button
            onClick={draft}
            disabled={busy || pending}
            title={pending ? "Wait until it's saved" : `Draft both from this ${LEVEL_LABELS[level].toLowerCase()} and what it sits under`}
            className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-semibold text-primary-hi hover:bg-primary/20 disabled:opacity-50"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
            {busy ? "Drafting…" : task.objective || task.winCondition ? "Sharpen with AI" : "Draft with AI"}
          </button>
        )}
      </div>

      <label className="block space-y-1.5">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
          <Compass className="size-3.5 text-primary-hi" aria-hidden /> Objective
        </span>
        <textarea
          aria-label="Objective"
          value={shownObjective}
          rows={2}
          maxLength={1000}
          placeholder={prompts.objective}
          onChange={(e) => setObjective(e.target.value)}
          onBlur={blurObjective}
          className={field}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="flex items-center gap-1.5 text-xs font-semibold text-ink-2">
          <Flag className="size-3.5 text-success" aria-hidden /> Win condition
        </span>
        <textarea
          aria-label="Win condition"
          value={shownWin}
          rows={2}
          maxLength={1000}
          placeholder={prompts.win}
          onChange={(e) => setWin(e.target.value)}
          onBlur={blurWin}
          className={field}
        />
      </label>

      {drafted && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-ink-3">AI draft. Edit it if you like, then keep it.</span>
          <div className="flex gap-1.5">
            <button onClick={discard} className="h-8 rounded-full px-3 text-xs font-semibold text-ink-3 hover:bg-white/10 hover:text-ink">
              Discard
            </button>
            <button onClick={keep} className="h-8 rounded-full bg-primary px-3 text-xs font-semibold text-white hover:bg-primary-hi">
              Keep
            </button>
          </div>
        </div>
      )}
      {error && <p className="text-xs text-danger-hi">{error}</p>}
    </section>
  );
}

/** Read-only Objective and Win Condition for the Main card. Falls back to the nearest parent's
 *  Objective (labelled) when the task has none of its own; offers to add them otherwise. */
export function FrameSummary({ task }: { task: Task }) {
  const { taskById, openDetails } = useMC();
  let inherited: { level: string; objective: string } | null = null;
  if (!task.objective) {
    for (let id = task.parentId, hops = 0; id && hops < 4; hops++) {
      const p = taskById(id);
      if (!p) break;
      if (p.objective) {
        inherited = { level: p.level ? LEVEL_LABELS[p.level] : "Parent", objective: p.objective };
        break;
      }
      id = p.parentId;
    }
  }

  if (!task.objective && !task.winCondition && !inherited) {
    return (
      <button
        onClick={() => openDetails(task.id)}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-3 hover:text-ink"
      >
        <Compass className="size-3.5" aria-hidden /> Add why &amp; finish line
      </button>
    );
  }

  return (
    <dl className="space-y-1.5 text-sm leading-snug">
      {task.objective ? (
        <div className="flex gap-2">
          <dt className="mt-0.5 shrink-0">
            <Compass className="size-4 text-primary-hi" aria-label="Objective" />
          </dt>
          <dd className="text-ink-2">{task.objective}</dd>
        </div>
      ) : (
        inherited && (
          <div className="flex gap-2">
            <dt className="mt-0.5 shrink-0">
              <Compass className="size-4 text-ink-3" aria-label={`${inherited.level} objective`} />
            </dt>
            <dd className="text-ink-3">
              <span className="font-semibold">{inherited.level}:</span> {inherited.objective}
            </dd>
          </div>
        )
      )}
      {task.winCondition ? (
        <div className="flex gap-2">
          <dt className="mt-0.5 shrink-0">
            <Flag className="size-4 text-success" aria-label="Win condition" />
          </dt>
          <dd className="text-ink">{task.winCondition}</dd>
        </div>
      ) : (
        <div className="flex gap-2">
          <dt className="mt-0.5 shrink-0">
            <Info className="size-4 text-ink-3" aria-hidden />
          </dt>
          <dd>
            <button onClick={() => openDetails(task.id)} className="text-xs font-medium text-ink-3 hover:text-ink">
              Add a win condition
            </button>
          </dd>
        </div>
      )}
    </dl>
  );
}
