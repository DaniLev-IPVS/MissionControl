"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CircleCheck,
  CircleSlash,
  CloudRain,
  Link2,
  Loader2,
  Mic,
  MicOff,
  RotateCcw,
  Search,
  Sparkles,
  Unlink,
  Waves,
} from "lucide-react";
import { attachWorry, setWorryStatus } from "@/app/worry-actions";
import { LEVEL_LABELS, PRIORITIES } from "@/lib/config";
import { isDelegated, isIdle, laneOf } from "@/lib/flow";
import { useDictation } from "@/lib/hooks";
import type { Task } from "@/lib/types";
import { WORRY_STATUS_LABEL, type Worry, type WorryStatus, type WorrySuggestion } from "@/lib/worry-types";
import { createTasksForWorries } from "@/lib/worryTasks";
import { DueBadge, LevelBadge, PriorityPill, cx, useMC } from "./ui";

// The worry dump: say everything that's on your mind. Each worry is tied to the task that already
// tackles it (Task allotted) or set aside with a recommended task for Noise (Worry in). When the
// task is finished the worry is complete; cancelled, and the worry is cancelled too.

const REFRESH_MS = 15_000;

const STATUS_TONE: Record<WorryStatus, string> = {
  worried: "bg-noise/15 text-noise ring-noise/35",
  allotted: "bg-primary/20 text-primary-hi ring-primary/40",
  done: "bg-success/15 text-success ring-success/35",
  cancelled: "bg-white/8 text-ink-3 ring-white/15",
};

export function useWorries() {
  const [worries, setWorries] = useState<Worry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/worries", { cache: "no-store" });
      const data = (await res.json()) as { worries?: Worry[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setWorries(data.worries ?? []);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load the worry list.");
    }
  }, []);
  useEffect(() => {
    // Initial load and a slow refresh, so a task finished elsewhere completes its worry here.
    const first = setTimeout(load, 0);
    const id = setInterval(() => document.visibilityState === "visible" && load(), REFRESH_MS);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [load]);
  return { worries, error, reload: load, setWorries };
}

export function WorriesView() {
  const { worries, error, reload, setWorries } = useWorries();
  const [showPast, setShowPast] = useState(false);

  const groups = useMemo(() => {
    const list = worries ?? [];
    return {
      worried: list.filter((w) => w.status === "worried"),
      allotted: list.filter((w) => w.status === "allotted"),
      past: list
        .filter((w) => w.status === "done" || w.status === "cancelled")
        .sort((a, b) => (b.resolvedAt ?? b.createdAt).localeCompare(a.resolvedAt ?? a.createdAt)),
    };
  }, [worries]);

  return (
    <div className="space-y-5">
      <DumpBox
        onLogged={(fresh) => {
          setWorries((list) => [...fresh, ...(list ?? []).filter((w) => !fresh.some((f) => f.id === w.id))]);
          reload();
        }}
      />

      {error && <p className="rounded-2xl px-4 py-3 text-sm text-danger-hi glass-chip">{error}</p>}
      {!worries && !error && (
        <p className="flex items-center gap-2 px-1 text-sm text-ink-3">
          <Loader2 className="size-4 animate-spin" /> Loading your worries…
        </p>
      )}

      {worries && (
        <>
          <NeedsTask worries={groups.worried} reload={reload} />
          <Section
            title="Task allotted"
            count={groups.allotted.length}
            hint="Already tackled by a task on the board. It completes when that task is done."
          >
            {groups.allotted.length ? (
              groups.allotted.map((w) => <AllottedCard key={w.id} worry={w} reload={reload} />)
            ) : (
              <Empty>No worries tied to a task yet.</Empty>
            )}
          </Section>
          <section className="space-y-2">
            <button
              onClick={() => setShowPast((s) => !s)}
              aria-expanded={showPast}
              className="flex items-center gap-2 px-1 text-xs font-bold uppercase tracking-wider text-ink-3 hover:text-ink"
            >
              Past worries <span className="font-mono text-ink-2">{groups.past.length}</span>
              <span className="font-normal normal-case tracking-normal">{showPast ? "Hide" : "Show"}</span>
            </button>
            {showPast &&
              (groups.past.length ? (
                <div className="space-y-2">
                  {groups.past.map((w) => (
                    <PastCard key={w.id} worry={w} reload={reload} />
                  ))}
                </div>
              ) : (
                <Empty>Nothing resolved yet.</Empty>
              ))}
          </section>
        </>
      )}
    </div>
  );
}

// ---- The dump box ----------------------------------------------------------------------------

function DumpBox({ onLogged }: { onLogged: (worries: Worry[]) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const voice = useDictation(setText);

  async function submit() {
    const said = text.trim();
    if (!said || busy) return;
    voice.stop();
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/worries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: said }),
      });
      const data = (await res.json().catch(() => ({}))) as { worries?: Worry[]; note?: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? "Couldn't sort them.");
      const fresh = data.worries ?? [];
      const covered = fresh.filter((w) => w.status === "allotted").length;
      const open = fresh.length - covered;
      setText("");
      onLogged(fresh);
      setResult({
        ok: true,
        text:
          data.note ??
          `Logged ${fresh.length} ${fresh.length === 1 ? "worry" : "worries"}: ${covered} already ${covered === 1 ? "has" : "have"} a task, ${open} ${open === 1 ? "needs" : "need"} one.`,
      });
    } catch (err) {
      setResult({ ok: false, text: err instanceof Error ? err.message : "Couldn't sort them." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Worry dump" className="space-y-3 rounded-[28px] p-5 glass-strong sm:p-6">
      <div>
        <h2 className="inline-flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.16em] text-noise">
          <CloudRain className="size-3.5" /> Worry dump
        </h2>
        <p className="mt-1.5 text-sm text-ink-2">
          Say everything that&apos;s on your mind. Each worry is tied to the task that already tackles it, or gets a suggested task for Noise.
        </p>
      </div>
      <div className="rounded-2xl bg-white/5 ring-1 ring-white/10 transition-shadow has-[textarea:focus]:ring-2 has-[textarea:focus]:ring-primary-hi">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          rows={4}
          aria-label="What's worrying you"
          placeholder={voice.listening ? "Listening…" : "I'm worried that… Ramble as long as you like."}
          className="field-sizing-content block max-h-80 min-h-28 w-full resize-none bg-transparent px-4 py-3 text-sm leading-relaxed text-ink placeholder:text-ink-3 focus-visible:outline-none!"
        />
        <div className="flex items-center justify-between gap-2 border-t border-white/8 px-2 py-2">
          <span className="hidden pl-2 text-xs text-ink-3 sm:inline">⌘ Enter to sort</span>
          <div className="ml-auto flex items-center gap-1.5">
            {voice.supported && (
              <button
                type="button"
                onClick={() => (voice.listening ? voice.stop() : voice.start(text))}
                aria-label={voice.listening ? "Stop dictation" : "Dictate your worries"}
                aria-pressed={voice.listening}
                className={cx(
                  "grid size-9 place-items-center rounded-full transition-colors",
                  voice.listening ? "animate-pulse bg-danger text-white" : "text-ink-3 hover:bg-white/10 hover:text-ink",
                )}
              >
                {voice.listening ? <MicOff className="size-4" /> : <Mic className="size-4" />}
              </button>
            )}
            <button
              onClick={submit}
              disabled={!text.trim() || busy}
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-hi disabled:opacity-40"
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
              {busy ? "Sorting…" : "Sort my worries"}
            </button>
          </div>
        </div>
      </div>
      {voice.error && <p className="text-xs text-danger-hi">{voice.error}</p>}
      {result && (
        <p role="status" className={cx("text-sm", result.ok ? "text-ink-2" : "text-danger-hi")}>
          {result.text}
        </p>
      )}
    </section>
  );
}

// ---- Lists -------------------------------------------------------------------------------------

function Section({ title, count, hint, action, children }: { title: string; count: number; hint: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-end justify-between gap-2 px-1">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-ink-3">
            {title} <span className="ml-1 font-mono text-ink-2">{count}</span>
          </h3>
          <p className="mt-0.5 text-xs text-ink-3">{hint}</p>
        </div>
        {action}
      </div>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="rounded-2xl px-4 py-3 text-sm text-ink-3 glass-chip">{children}</p>;
}

function StatusChip({ status }: { status: WorryStatus }) {
  return (
    <span className={cx("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1", STATUS_TONE[status])}>
      {WORRY_STATUS_LABEL[status]}
    </span>
  );
}

function WorryHead({ worry }: { worry: Worry }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="font-medium leading-snug text-ink">{worry.text}</p>
        {worry.detail && <p className="mt-1 text-xs leading-relaxed text-ink-3">{worry.detail}</p>}
      </div>
      <StatusChip status={worry.status} />
    </div>
  );
}

function SmallButton({ onClick, children, tone = "neutral", disabled }: { onClick: () => void; children: React.ReactNode; tone?: "neutral" | "noise" | "primary"; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cx(
        "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition-colors disabled:opacity-40",
        tone === "noise" && "bg-noise/20 text-noise hover:bg-noise/30",
        tone === "primary" && "bg-primary/25 text-primary-hi hover:bg-primary/35",
        tone === "neutral" && "text-ink-3 glass-chip hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

/** Worry in: nothing on the board tackles it yet. Recommend a task for Noise. */
function NeedsTask({ worries, reload }: { worries: Worry[]; reload: () => void }) {
  const mc = useMC();
  const [edits, setEdits] = useState<Record<number, Partial<WorrySuggestion>>>({});
  const [busy, setBusy] = useState(false);
  const withEdits = (w: Worry): Worry => ({
    ...w,
    suggestion: { ...(w.suggestion ?? { name: w.text, parentId: null, departmentIds: [], due: null, priority: null, where: "" }), ...edits[w.id] },
  });

  const create = async (list: Worry[]) => {
    setBusy(true);
    await createTasksForWorries(mc, list.map(withEdits));
    setBusy(false);
    reload();
  };

  return (
    <Section
      title="Needs a task"
      count={worries.length}
      hint="Nothing on the board tackles these yet. Create the suggested task in Noise, tie it to one you have, or let it go."
      action={
        worries.length > 1 && (
          <SmallButton tone="noise" onClick={() => create(worries)} disabled={busy}>
            <Waves className="size-3.5" /> Create all {worries.length} in Noise
          </SmallButton>
        )
      }
    >
      {worries.length ? (
        worries.map((w) => (
          <article key={w.id} className="space-y-3 rounded-2xl p-4 glass">
            <WorryHead worry={w} />
            <SuggestionEditor
              suggestion={withEdits(w).suggestion!}
              why={w.why}
              onChange={(patch) => setEdits((e) => ({ ...e, [w.id]: { ...e[w.id], ...patch } }))}
            />
            <div className="flex flex-wrap items-center gap-1.5">
              <SmallButton tone="noise" onClick={() => create([w])} disabled={busy}>
                <Waves className="size-3.5" /> Create in Noise
              </SmallButton>
              <AttachButton worry={w} reload={reload} />
              <SmallButton
                onClick={async () => {
                  await setWorryStatus(w.id, "cancelled");
                  reload();
                }}
              >
                <CircleSlash className="size-3.5" /> Unneeded
              </SmallButton>
            </div>
          </article>
        ))
      ) : (
        <Empty>Every worry has a task. Nothing left on the side.</Empty>
      )}
    </Section>
  );
}

function SuggestionEditor({ suggestion, why, onChange }: { suggestion: WorrySuggestion; why: string; onChange: (p: Partial<WorrySuggestion>) => void }) {
  return (
    <div className="space-y-2 rounded-xl bg-white/4 p-3 ring-1 ring-white/8">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-3">Suggested task</p>
      <input
        value={suggestion.name}
        onChange={(e) => onChange({ name: e.target.value })}
        aria-label="Suggested task name"
        className="h-9 w-full rounded-lg bg-white/5 px-3 text-sm text-ink ring-1 ring-white/10"
      />
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <label className="inline-flex items-center gap-1.5">
          Due
          <input
            type="date"
            value={suggestion.due ?? ""}
            onChange={(e) => onChange({ due: e.target.value || null })}
            aria-label="Recommended deadline"
            className="h-8 rounded-lg bg-white/5 px-2 text-xs text-ink ring-1 ring-white/10"
          />
        </label>
        <label className="inline-flex items-center gap-1.5">
          Priority
          <select
            value={suggestion.priority ?? ""}
            onChange={(e) => onChange({ priority: (e.target.value || null) as WorrySuggestion["priority"] })}
            aria-label="Recommended priority"
            className="h-8 rounded-lg bg-white/5 px-2 text-xs text-ink ring-1 ring-white/10"
          >
            <option value="">None</option>
            {PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        {suggestion.where && <span className="text-ink-2">in {suggestion.where}</span>}
      </div>
      {why && <p className="text-xs text-ink-3">{why}</p>}
    </div>
  );
}

/** Where the task sits on the board, in Signal / Noise terms. */
function laneWord(t: Task, today: string): { word: string; tone: string } {
  if (isDelegated(t)) return { word: "Delegated", tone: "text-ink-2" };
  if (isIdle(t)) return { word: "Idle", tone: "text-ink-2" };
  const lane = laneOf(t, today);
  if (lane === "main" || lane === "dashboard" || lane === "today") return { word: "Signal", tone: "text-primary-hi" };
  if (lane === "noise" || lane === "detour") return { word: "Noise", tone: "text-noise" };
  return { word: "To-do list", tone: "text-ink-2" };
}

function AllottedCard({ worry, reload }: { worry: Worry; reload: () => void }) {
  const { taskById, today, openDetails } = useMC();
  const task = worry.taskId ? taskById(worry.taskId) : undefined;
  const lane = task ? laneWord(task, today) : null;
  return (
    <article className="space-y-3 rounded-2xl p-4 glass">
      <WorryHead worry={worry} />
      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-white/4 p-3 ring-1 ring-white/8">
        <Link2 className="size-3.5 shrink-0 text-primary-hi" aria-hidden />
        {task ? (
          <>
            <span className={cx("text-[11px] font-bold uppercase tracking-wider", lane!.tone)}>{lane!.word}</span>
            <LevelBadge level={task.level} />
            <button onClick={() => openDetails(task.id)} className="min-w-0 flex-1 truncate text-left text-sm font-medium text-ink hover:underline">
              {task.name}
            </button>
            <PriorityPill p={task.priority} />
            <DueBadge due={task.due} today={today} />
          </>
        ) : (
          <span className="text-sm text-ink-3">
            {worry.taskName ?? "Its task"} <span className="text-xs">(not on the board right now; checking whether it&apos;s finished)</span>
          </span>
        )}
      </div>
      {worry.why && <p className="text-xs text-ink-3">{worry.why}</p>}
      <div className="flex flex-wrap items-center gap-1.5">
        <AttachButton worry={worry} reload={reload} label="Tie to another task" />
        <SmallButton
          onClick={async () => {
            await attachWorry(worry.id, null, null);
            reload();
          }}
        >
          <Unlink className="size-3.5" /> Untie
        </SmallButton>
        <SmallButton
          onClick={async () => {
            await setWorryStatus(worry.id, "cancelled");
            reload();
          }}
        >
          <CircleSlash className="size-3.5" /> Unneeded
        </SmallButton>
      </div>
    </article>
  );
}

function PastCard({ worry, reload }: { worry: Worry; reload: () => void }) {
  return (
    <article className="flex flex-wrap items-center gap-3 rounded-2xl px-4 py-3 glass-chip">
      {worry.status === "done" ? (
        <CircleCheck className="size-4 shrink-0 text-success" aria-hidden />
      ) : (
        <CircleSlash className="size-4 shrink-0 text-ink-3" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className={cx("text-sm leading-snug", worry.status === "done" ? "text-ink" : "text-ink-3 line-through decoration-ink-3/50")}>{worry.text}</p>
        <p className="mt-0.5 text-xs text-ink-3">
          {WORRY_STATUS_LABEL[worry.status]}
          {worry.resolvedAt ? ` ${new Date(worry.resolvedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""}
          {worry.taskName ? ` · ${worry.taskName}` : ""}
        </p>
      </div>
      <SmallButton
        onClick={async () => {
          // A finished task can't tackle it again: reopen it untied. A cancelled worry keeps its task.
          if (worry.status === "done") await attachWorry(worry.id, null, null);
          else await setWorryStatus(worry.id, "worried", !!worry.taskId);
          reload();
        }}
      >
        <RotateCcw className="size-3.5" /> Reopen
      </SmallButton>
    </article>
  );
}

// ---- Tie a worry to an existing task ----------------------------------------------------------

function AttachButton({ worry, reload, label = "Tie to a task" }: { worry: Worry; reload: () => void; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <SmallButton tone="primary" onClick={() => setOpen((o) => !o)}>
        <Link2 className="size-3.5" /> {label}
      </SmallButton>
      {open && (
        <TaskPicker
          exclude={worry.taskId}
          onClose={() => setOpen(false)}
          onPick={async (t) => {
            setOpen(false);
            await attachWorry(worry.id, t.id, t.name);
            reload();
          }}
        />
      )}
    </div>
  );
}

function TaskPicker({ onPick, onClose, exclude }: { onPick: (t: Task) => void; onClose: () => void; exclude: string | null }) {
  const { tasks, deptName } = useMC();
  const [q, setQ] = useState("");
  const matches = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return tasks
      .filter((t) => !t.id.startsWith("tmp-") && t.id !== exclude)
      .filter((t) => words.every((w) => t.name.toLowerCase().includes(w)))
      .slice(0, 8);
  }, [tasks, q, exclude]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div className="absolute left-0 top-10 z-30 w-80 max-w-[85vw] space-y-1 rounded-2xl p-2 glass-menu">
      <label className="flex h-9 items-center gap-2 rounded-xl bg-white/5 px-3 ring-1 ring-white/10">
        <Search className="size-3.5 text-ink-3" aria-hidden />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Find a task, mission or project"
          aria-label="Find a task"
          className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-3 focus-visible:outline-none!"
        />
      </label>
      <ul className="scroll-thin max-h-72 overflow-y-auto">
        {matches.map((t) => (
          <li key={t.id}>
            <button onClick={() => onPick(t)} className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/8">
              <span className="mt-0.5 shrink-0 text-[10px] font-semibold uppercase text-ink-3">{t.level ? LEVEL_LABELS[t.level] : "Task"}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-ink">{t.name}</span>
                {t.departmentIds[0] && <span className="block truncate text-[11px] text-ink-3">{deptName(t.departmentIds[0])}</span>}
              </span>
            </button>
          </li>
        ))}
        {!matches.length && <li className="px-2 py-2 text-xs text-ink-3">No open item matches.</li>}
      </ul>
    </div>
  );
}
