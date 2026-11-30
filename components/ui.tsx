"use client";

import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { Bot, Check, Users, X } from "lucide-react";
import { LEVEL_LABELS, type Level } from "@/lib/config";
import { addDays, done, expectAt, expectBy, fmtExpect, localDay, openUnder, setKnowHow, type Plan } from "@/lib/flow";
import { formatElapsed, useNow } from "@/lib/hooks";
import type { Board, Task } from "@/lib/types";
import type { Runner } from "@/lib/useBoard";

// ---- Shared context -------------------------------------------------------------------
export type MC = {
  board: Board;
  tasks: Task[];
  today: string;
  apply: (plan: Plan, run?: Runner) => Promise<boolean>;
  openDetails: (id: string) => void;
  deptName: (id: string) => string;
  taskById: (id: string) => Task | undefined;
  titleOf: (id: string) => string;
};
export const MCContext = createContext<MC | null>(null);
export function useMC() {
  const v = useContext(MCContext);
  if (!v) throw new Error("useMC outside provider");
  return v;
}

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

// ---- Level -------------------------------------------------------------------------------
const LEVEL_STYLE: Record<Level, string> = {
  project: "text-level-project bg-level-project/12 ring-level-project/30",
  mission: "text-level-mission bg-level-mission/12 ring-level-mission/30",
  task: "text-level-task bg-level-task/12 ring-level-task/30",
};
export function LevelBadge({ level }: { level: Level | null }) {
  if (!level) return null;
  return (
    <span className={cx("inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1", LEVEL_STYLE[level])}>
      <span className="size-1.5 rounded-full bg-current" />
      {LEVEL_LABELS[level]}
    </span>
  );
}

// ---- Department -------------------------------------------------------------------------
const DEPT_HUES = [210, 265, 150, 25, 330, 185, 45, 290, 100, 0];
export function deptHue(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return DEPT_HUES[h % DEPT_HUES.length];
}
export function DeptChip({ id, name }: { id: string; name: string }) {
  const hue = deptHue(id);
  return (
    <span
      className="inline-flex max-w-[14rem] items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[11px] font-medium text-ink-2 glass-chip"
      title={name}
    >
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: `hsl(${hue} 85% 65%)` }} />
      <span className="truncate">{name}</span>
    </span>
  );
}

// ---- Priority / Due -------------------------------------------------------------------------
export function PriorityPill({ p }: { p: string | null }) {
  if (!p) return null;
  const style =
    p === "P0" ? "bg-danger/18 text-danger-hi ring-danger/40" : p === "P1" ? "bg-warning/15 text-warning ring-warning/35" : "bg-white/6 text-ink-2 ring-white/12";
  return <span className={cx("rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ring-1", style)}>{p}</span>;
}

/** Which Notion board a task lives on. */
export function BoardBadge({ board }: { board?: string }) {
  const influity = board === "influity";
  return (
    <span
      title={influity ? "From the Influity Task Board" : "From your Personal Ticket Board"}
      className={cx(
        "rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold ring-1",
        influity ? "bg-noise/12 text-noise ring-noise/35" : "bg-white/5 text-ink-3 ring-white/10",
      )}
    >
      {influity ? "Influity" : "Personal"}
    </span>
  );
}

export function DueBadge({ due, today }: { due: string | null; today: string }) {
  if (!due) return null;
  const overdue = due < today;
  const isToday = due === today;
  const soon = !overdue && !isToday && due <= addDays(today, 2);
  const label = overdue
    ? `Overdue · ${fmtDay(due)}`
    : isToday
      ? "Due today"
      : due === addDays(today, 1)
        ? "Due tomorrow"
        : `Due ${fmtDay(due)}`;
  return (
    <span
      className={cx(
        "rounded-md px-1.5 py-0.5 text-[11px] font-medium",
        overdue ? "bg-danger/18 text-danger-hi" : isToday ? "bg-warning/18 text-warning" : soon ? "bg-warning/10 text-warning/90" : "text-ink-3",
      )}
    >
      {label}
    </span>
  );
}

export function fmtDay(iso: string) {
  return new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// ---- Idle timer -------------------------------------------------------------------------------
export function IdleTimer({ task, large = false }: { task: Task; large?: boolean }) {
  const now = useNow();
  if (!task.idleSince || !now) return null;
  const elapsed = now - Date.parse(task.idleSince);
  // Delegated work waits on a person: the time that matters is when the answer is expected.
  const delegated = !!task.delegatedAt;
  const at = delegated ? expectAt(task.expectBy) : task.idleReminder ? Date.parse(task.idleReminder) : null;
  const remind = at !== null ? at - now : null;
  const late = remind !== null && remind <= 0;
  const Icon = delegated ? Users : Bot;
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full font-mono font-semibold tabular-nums",
        large ? "px-3 py-1 text-sm" : "px-2 py-0.5 text-[11px]",
        late
          ? "bg-warning/20 text-warning ring-1 ring-warning/40"
          : delegated
            ? "bg-delegated/15 text-delegated ring-1 ring-delegated/35"
            : "bg-primary/18 text-primary-hi ring-1 ring-primary/35",
      )}
      title={
        delegated
          ? task.expectBy
            ? `Delegated. Answer expected ${fmtExpect(task.expectBy)}`
            : "Delegated, no answer date set"
          : task.idleReminder
            ? `Handed to AI. Check the session at ${new Date(task.idleReminder).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`
            : "Handed to AI, no reminder set"
      }
    >
      <Icon className={cx(large ? "size-4" : "size-3", !late && !delegated && "animate-pulse")} aria-hidden />
      {delegated ? "delegated" : "idle"} {formatElapsed(elapsed)}
      {delegated ? (
        late ? (
          <span className="font-normal">· follow up</span>
        ) : (
          task.expectBy && <span className="font-normal opacity-70">· by {fmtExpect(task.expectBy)}</span>
        )
      ) : (
        <>
          {remind !== null && !late && <span className="font-normal opacity-70">· check in {formatElapsed(remind)}</span>}
          {late && <span className="font-normal">· check the session</span>}
        </>
      )}
    </span>
  );
}

// ---- Know-how -----------------------------------------------------------------------------------
/**
 * The small yellow check: "I already know how to do this". Known tasks need no discovery, so
 * they can be done back to back; the Know-how view sorts the day by it. Tap to tick or untick.
 * `size` is the visible circle; the tap area is larger ("md" is 44px, for phones).
 */
export function KnowHowCheck({ task, size = "md", label = false, className }: { task: Task; size?: "sm" | "md"; label?: boolean; className?: string }) {
  const { apply } = useMC();
  const on = !!task.knowHow;
  const pending = task.id.startsWith("tmp-");
  const circle = (
    <span
      className={cx(
        "grid shrink-0 place-items-center rounded-full transition-colors",
        size === "sm" ? "size-5" : "size-[22px]",
        on ? "bg-known text-black shadow-[0_0_14px_-3px_rgb(247_195_60/0.8)]" : "text-known/50 ring-[1.5px] ring-known/40 group-hover/know:text-known group-hover/know:ring-known/80",
      )}
    >
      <Check className={size === "sm" ? "size-3" : "size-3.5"} strokeWidth={3} aria-hidden />
    </span>
  );
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        apply(setKnowHow(task, !on));
      }}
      disabled={pending}
      aria-pressed={on}
      aria-label={label ? undefined : `I know how to do "${task.name}"`}
      title={on ? "You know how to do this: batch it with the other known tasks. Click to untick." : "Do you already know how to do this? Tick it if it needs no figuring out."}
      className={cx(
        "group/know inline-flex shrink-0 items-center justify-center disabled:opacity-40",
        label ? cx("h-9 gap-2 rounded-full pl-2 pr-3 text-xs font-semibold glass-chip", on ? "text-known" : "text-ink-3 hover:text-ink") : size === "sm" ? "size-8" : "size-11",
        className,
      )}
    >
      {circle}
      {label && (on ? "I know how" : "Know how?")}
    </button>
  );
}

// ---- Delegated ---------------------------------------------------------------------------------
/** A small on/off switch. */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative h-6 w-10 shrink-0 rounded-full transition-colors disabled:opacity-40",
        checked ? "bg-delegated" : "bg-white/15 hover:bg-white/25",
      )}
    >
      <span className={cx("absolute left-0.5 top-0.5 size-5 rounded-full bg-white shadow transition-transform", checked && "translate-x-4")} />
    </button>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
/** Split a stored "expect by" into what a date field and a time field show. */
function expectParts(value: string | null | undefined) {
  if (!value) return { date: "", time: "" };
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { date: value, time: "" };
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return { date: "", time: "" };
  return { date: localDay(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` };
}
/** A day alone, or a day and a time: the time is optional. */
export const joinExpect = (date: string, time: string) => (!date ? null : time ? new Date(`${date}T${time}:00`).toISOString() : date);

/** When the answer to a delegated task is expected: a date, and optionally a time. Saves on change. */
export function ExpectByField({ task, className }: { task: Task; className?: string }) {
  const { apply, today } = useMC();
  const { date, time } = expectParts(task.expectBy);
  const save = (d: string, t: string) => {
    const next = joinExpect(d, d ? t : "");
    if (next !== (task.expectBy ?? null)) apply(expectBy(task, next));
  };
  const field = "h-8 min-w-0 rounded-lg bg-white/5 px-2 text-xs text-ink ring-1 ring-white/10 [color-scheme:dark]";
  return (
    <span className={cx("inline-flex flex-wrap items-center gap-1.5", className)}>
      <input type="date" value={date} min={today} onChange={(e) => save(e.target.value, time)} aria-label="Answer expected on" className={field} />
      <input
        type="time"
        value={time}
        // A time on its own means today.
        onChange={(e) => save(date || today, e.target.value)}
        aria-label="At (optional time)"
        title="Optional time. Without one, you're reminded that morning."
        className={field}
      />
    </span>
  );
}

// ---- Modal ---------------------------------------------------------------------------------------
/** Done, with a check first when it would also close sub-items. */
export function markDone(mc: Pick<MC, "tasks" | "today" | "apply">, task: Task) {
  const n = openUnder(mc.tasks, task);
  if (n && !window.confirm(`Mark "${task.name}" done?\n\nThis also marks the ${n} open item${n === 1 ? "" : "s"} under it as done.`)) return;
  return mc.apply(done(mc.tasks, task, mc.today));
}

/** A ref that always holds the latest value, for effects that should run once. */
export function useLatest<T>(value: T) {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

export function Modal({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useLatest(onClose);
  // Focus once when it opens. (Re-running on every render would steal focus from
  // whatever you're typing in each time the board refreshes.)
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first =
      ref.current?.querySelector<HTMLElement>("[data-autofocus]") ??
      ref.current?.querySelector<HTMLElement>("input, textarea, button");
    first?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      prev?.focus?.();
    };
  }, [close]);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 p-4 backdrop-blur-md sm:items-center" onMouseDown={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        // Never taller than the screen: a long dialog scrolls inside, so its buttons stay reachable.
        className={cx("animate-pop scroll-thin max-h-[calc(100dvh-2rem)] w-full overflow-y-auto rounded-3xl p-5 glass-sheet", wide ? "max-w-2xl" : "max-w-lg")}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="rounded-full p-1.5 text-ink-3 hover:bg-white/10 hover:text-ink">
            <X className="size-4" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: { value: T; label: string; dot?: string }[];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-full p-1 glass-chip">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors",
            value === o.value ? "bg-white/14 text-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.15)]" : "text-ink-3 hover:text-ink",
          )}
        >
          {o.dot && <span className="size-1.5 rounded-full" style={{ background: o.dot }} />}
          {o.label}
        </button>
      ))}
    </div>
  );
}
