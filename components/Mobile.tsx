"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  Ban,
  Bell,
  Bot,
  Boxes,
  Building2,
  CalendarClock,
  CalendarDays,
  CalendarRange,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Coins,
  CornerDownLeft,
  Crosshair,
  Ellipsis,
  Flame,
  History,
  Info,
  LayoutGrid,
  ListChecks,
  Loader2,
  LogOut,
  Mic,
  MicOff,
  Play,
  Plus,
  Scissors,
  Search,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Timer,
  Sunrise,
  Sunset,
  Undo2,
  UserRound,
  Users,
  Waves,
  X,
  Zap,
} from "lucide-react";
import { logout } from "@/app/actions";
import { LEVELS, LEVEL_LABELS, type Level } from "@/lib/config";
import {
  autofill,
  backToNoise,
  blocked,
  delegate,
  expectAt,
  idle,
  isBlocked,
  isDelegated,
  isPopupSignal,
  laneOf,
  leftIdle,
  makeMain,
  markBlocked,
  moveTo,
  resumeIdle,
  sections,
  sendToSignal,
  setKnowHow,
  unblock,
  undelegate,
  workOnNoise,
  type Lane,
  type Plan,
} from "@/lib/flow";
import { askNotificationPermission, formatElapsed, useDictation, useNow } from "@/lib/hooks";
import type { Task } from "@/lib/types";
import type { Live } from "@/lib/useLive";
import { IdleMenu } from "./IdleMenu";
import { addPopup, type Shown } from "./PopupBar";
import { SplitDialog } from "./SplitDialog";
import { KnowHowCheck, cx, deptHue, fmtDay, markDone, useLatest, useMC } from "./ui";

// The phone layout (below 768 px). Same glass, different rules: a slim top bar with the bell,
// rows instead of cards, every action behind ⋯ (or a swipe), anything secondary in a sheet that
// slides up, and the views in a tab bar at the bottom where the thumb is. Wide screens keep the
// desktop board as it was.

const PHONE = "(max-width: 767px)";

/** True on a phone-sized screen. False while rendering on the server. */
export function useIsPhone() {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(PHONE);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(PHONE).matches,
    () => false,
  );
}

export type PhoneView =
  | "focus" | "plan" | "timeline" | "more" | "knowhow" | "days" | "tokens" | "company" | "worries" | "calendar"
  | "tasks" | "departments" | "sprints" | "blocks";
const MORE_VIEWS: PhoneView[] = ["more", "knowhow", "days", "tokens", "company", "worries", "calendar", "tasks", "departments", "sprints", "blocks"];
const VIEW_TITLES: Record<PhoneView, string> = {
  focus: "Focus",
  plan: "Plan",
  timeline: "Timeline",
  more: "More",
  knowhow: "Know-how",
  days: "Days",
  tokens: "Tokens",
  company: "Company",
  worries: "Worries",
  calendar: "Calendar",
  tasks: "Tasks",
  departments: "Departments",
  sprints: "Sprints",
  blocks: "Blocks",
};

// ---- Sheet ---------------------------------------------------------------------------------
/** Slides up from the bottom over a dimmed page. Tap outside or press Escape to close. */
export function Sheet({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useLatest(onClose);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[data-autofocus]");
    if (first) first.focus({ preventScroll: true });
    else ref.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target as HTMLElement).closest("[role=menu]")) close.current();
    };
    window.addEventListener("keydown", onKey);
    // The page behind stays put while the sheet is up.
    const html = document.documentElement;
    const was = html.style.overflow;
    html.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      html.style.overflow = was;
      prev?.focus?.({ preventScroll: true });
    };
  }, [close]);
  return createPortal(
    <div className="fixed inset-0 z-50 flex flex-col justify-end">
      <div className="animate-fade absolute inset-0 bg-black/60" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className="animate-sheet scroll-thin relative max-h-[88dvh] overflow-y-auto overscroll-contain rounded-t-[28px] px-4 pb-[calc(env(safe-area-inset-bottom)+20px)] pt-2.5 glass-menu focus:outline-none"
      >
        <span aria-hidden className="mx-auto mb-3 block h-1 w-10 rounded-full bg-white/25" />
        {children}
      </div>
    </div>,
    document.body,
  );
}

function SheetHead({ title, sub, onClose, children }: { title: string; sub?: ReactNode; onClose: () => void; children?: ReactNode }) {
  return (
    <div className="mb-4 flex items-start gap-2.5">
      <div className="min-w-0 flex-1">
        <h2 className="text-[17px] font-bold leading-snug">{title}</h2>
        {sub && <div className="mt-0.5 text-xs text-ink-3">{sub}</div>}
      </div>
      {children}
      <button onClick={onClose} aria-label="Close" className="-mr-1 -mt-1 grid size-11 shrink-0 place-items-center rounded-full text-ink-3">
        <span className="grid size-8 place-items-center rounded-full glass-chip">
          <X className="size-4" />
        </span>
      </button>
    </div>
  );
}

// ---- Top bar and bell ------------------------------------------------------------------------
export function PhoneTopBar({
  view,
  date,
  doneToday,
  sync,
  signal,
  noise,
  searchable,
  searchOpen,
  onSearch,
  bell,
  onView,
}: {
  view: PhoneView;
  date: string;
  doneToday: number;
  sync: { label: string; dot: string };
  signal: number;
  noise: number;
  searchable: boolean;
  searchOpen: boolean;
  onSearch: () => void;
  bell: { count: number; open: boolean; setOpen: (open: boolean) => void; list: ReactNode };
  onView: (v: PhoneView) => void;
}) {
  const pct = Math.round((signal / (signal + noise || 1)) * 100);
  const sub = MORE_VIEWS.includes(view) && view !== "more";
  return (
    <>
      <header className="sticky top-0 z-40 -mx-4 flex h-[calc(env(safe-area-inset-top)+60px)] items-center gap-2 bg-bg/70 px-4 pt-[env(safe-area-inset-top)] backdrop-blur-xl">
        {sub ? (
          <button onClick={() => onView("more")} aria-label="Back to More" className="-ml-2 grid size-11 shrink-0 place-items-center rounded-full text-ink-2">
            <ChevronLeft className="size-5" />
          </button>
        ) : (
          <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-primary shadow-[0_6px_20px_-4px_rgb(24_86_255/0.8)]" aria-hidden>
            <Zap className="size-4 text-white" />
          </span>
        )}
        <div className="min-w-0 flex-1 leading-tight">
          <h1 className="text-[17px] font-bold tracking-tight">{VIEW_TITLES[view]}</h1>
          <p className="flex items-center gap-1.5 truncate text-[11.5px] text-ink-3" title={sync.label}>
            <span className={cx("size-1.5 shrink-0 rounded-full", sync.dot)} aria-hidden />
            <span className="sr-only">{sync.label}. </span>
            {date}
            {doneToday > 0 && <span className="text-success">· {doneToday} done</span>}
          </p>
        </div>
        <span
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 glass-chip"
          role="img"
          aria-label={`Signal ${pct}%: ${signal} signal, ${noise} noise`}
          title={`Signal ${signal} · Noise ${noise}`}
        >
          <span className="flex h-3.5 w-1 flex-col-reverse overflow-hidden rounded-full bg-noise/60" aria-hidden>
            <span className="w-full rounded-full bg-signal" style={{ height: `${pct}%` }} />
          </span>
          <span className="font-mono text-xs font-bold tabular-nums" aria-hidden>
            {pct}%
          </span>
        </span>
        {searchable && (
          <button
            onClick={onSearch}
            aria-expanded={searchOpen}
            aria-label={searchOpen ? "Close search" : "Search tasks"}
            className="grid size-11 shrink-0 place-items-center"
          >
            <span className={cx("grid size-9 place-items-center rounded-full", searchOpen ? "bg-white/14 text-ink" : "text-ink-2 glass-chip")}>
              {searchOpen ? <X className="size-4" /> : <Search className="size-4" />}
            </span>
          </button>
        )}
        <button
          onClick={() => bell.setOpen(!bell.open)}
          aria-expanded={bell.open}
          aria-controls="bell-drop"
          aria-label={bell.open ? "Close notifications" : bell.count ? `Notifications: ${bell.count} to check` : "Notifications"}
          className="-mr-1.5 grid size-11 shrink-0 place-items-center"
        >
          <span
            className={cx(
              "relative grid size-9 place-items-center rounded-full",
              bell.open ? "bg-white/14 text-ink" : "glass-chip",
              !bell.open && (bell.count ? "animate-bell text-warning ring-1 ring-warning/50" : "text-ink-2"),
            )}
          >
            {bell.open ? <X className="size-4" /> : <Bell className="size-4" />}
            {bell.count > 0 && !bell.open && (
              <span className="absolute -right-1 -top-1 grid min-w-[18px] place-items-center rounded-full bg-warning px-1 font-mono text-[10px] font-bold text-black">
                {bell.count}
              </span>
            )}
          </span>
        </button>
      </header>
      {bell.open && (
        <>
          <div className="animate-fade fixed inset-0 z-30 bg-black/50" onClick={() => bell.setOpen(false)} aria-hidden />
          <section
            id="bell-drop"
            aria-label="Notifications"
            className="animate-drop scroll-thin fixed inset-x-2 top-[calc(env(safe-area-inset-top)+58px)] z-50 max-h-[72dvh] overflow-y-auto overscroll-contain rounded-3xl p-4 glass-menu"
          >
            {bell.list}
          </section>
        </>
      )}
    </>
  );
}

// ---- Tab bar --------------------------------------------------------------------------------
export function TabBar({ view, onView, onAdd }: { view: PhoneView; onView: (v: PhoneView) => void; onAdd: () => void }) {
  const tab = (v: PhoneView, label: string, icon: ReactNode) => {
    const on = v === "more" ? MORE_VIEWS.includes(view) : view === v;
    return (
      <button
        onClick={() => onView(v)}
        aria-current={on ? "page" : undefined}
        className={cx("flex h-full w-16 flex-col items-center justify-center gap-0.5 text-[10.5px] font-semibold", on ? "text-ink" : "text-ink-3")}
      >
        <span className={cx("grid h-[26px] w-11 place-items-center rounded-full", on && "bg-primary-hi/22 text-primary-hi")}>{icon}</span>
        {label}
      </button>
    );
  };
  return (
    <nav
      aria-label="Views"
      className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+10px)] z-40 flex h-[62px] items-center justify-around rounded-[31px] px-1 glass-menu"
    >
      {tab("focus", "Focus", <Crosshair className="size-[18px]" />)}
      {tab("plan", "Plan", <ListChecks className="size-[18px]" />)}
      <button
        onClick={onAdd}
        aria-label="Add: something came up, a task, or talk to the board"
        className="-mt-7 grid size-[52px] shrink-0 place-items-center rounded-full bg-primary text-white shadow-[0_10px_30px_-6px_rgb(24_86_255/0.95),0_0_0_4px_rgb(5_6_11/0.9)] active:scale-95"
      >
        <Plus className="size-[22px]" strokeWidth={2.4} />
      </button>
      {tab("timeline", "Timeline", <CalendarRange className="size-[18px]" />)}
      {tab("more", "More", <LayoutGrid className="size-[18px]" />)}
    </nav>
  );
}

// ---- + sheet ---------------------------------------------------------------------------------
export function AddSheet({ onClose, onTask, live }: { onClose: () => void; onTask: () => void; live: Live }) {
  const mc = useMC();
  const latest = useLatest(mc);
  const [text, setText] = useState("");
  const [results, setResults] = useState<{ key: number; raw: string; state: "sorting" | "added" | "failed"; items: Shown[] }[]>([]);
  const seq = useRef(0);
  const voice = useDictation(setText);
  const liveOn = live.state !== "off";

  async function submit() {
    const raw = text.replace(/\s+/g, " ").trim();
    if (!raw) return;
    voice.stop();
    setText("");
    const key = ++seq.current;
    setResults((r) => [{ key, raw, state: "sorting" as const, items: [] }, ...r].slice(0, 3));
    const { ok, items } = await addPopup(raw, () => latest.current);
    setResults((r) => r.map((e) => (e.key === key ? { ...e, state: ok ? "added" : "failed", items } : e)));
  }

  return (
    <Sheet label="Add" onClose={onClose}>
      <SheetHead title="Something came up?" sub="Say it or type it. Several things at once is fine." onClose={onClose} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="relative">
          <textarea
            data-autofocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            rows={3}
            enterKeyHint="send"
            placeholder={voice.listening ? "Listening…" : "Call the bank, send the deck for review…"}
            aria-label="What came up"
            className="block h-[104px] w-full resize-none rounded-[18px] bg-white/5 py-3.5 pl-3.5 pr-14 text-[15px] leading-snug text-ink ring-1 ring-white/14 placeholder:text-ink-3 focus-visible:ring-2 focus-visible:ring-primary-hi focus-visible:outline-none!"
          />
          {voice.supported && (
            <button
              type="button"
              onClick={() => (voice.listening ? voice.stop() : voice.start(text))}
              aria-label={voice.listening ? "Stop dictation" : "Dictate"}
              aria-pressed={voice.listening}
              className={cx(
                "absolute bottom-2.5 right-2.5 grid size-10 place-items-center rounded-full",
                voice.listening ? "animate-pulse bg-danger text-white" : "bg-primary-hi/20 text-primary-hi",
              )}
            >
              {voice.listening ? <MicOff className="size-[18px]" /> : <Mic className="size-[18px]" />}
            </button>
          )}
        </div>
        {voice.error && <p className="mt-1.5 px-1 text-xs text-danger-hi">{voice.error}</p>}
        <p className="mx-1 mt-2.5 text-xs leading-snug text-ink-3">
          Sonnet names each thing and files it under its mission. It lands in <span className="font-semibold text-noise">Noise</span>, so
          today&apos;s plan stays as it is.
        </p>
        <button
          type="submit"
          disabled={!text.trim()}
          className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-full bg-primary text-sm font-bold text-white shadow-[0_10px_30px_-8px_rgb(24_86_255/0.9)] disabled:opacity-40 disabled:shadow-none"
        >
          Add to noise <CornerDownLeft className="size-4" aria-hidden />
        </button>
      </form>

      {results.length > 0 && (
        <ul className="mt-3 space-y-1.5" aria-live="polite">
          {results.flatMap((e) =>
            e.state === "sorting" ? (
              <li key={e.key} className="flex items-center gap-2 rounded-2xl px-3 py-2.5 text-sm glass-chip">
                <Loader2 className="size-4 shrink-0 animate-spin text-noise" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-ink">{e.raw}</span>
                <span className="shrink-0 text-xs text-ink-3">sorting…</span>
              </li>
            ) : (
              e.items.map((it, i) => (
                <li key={`${e.key}-${i}`} className="flex items-center gap-2 rounded-2xl px-3 py-2.5 text-sm glass-chip">
                  <span className={cx("size-2 shrink-0 rounded-full", e.state === "failed" ? "bg-danger" : "bg-noise")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-ink">{it.name}</span>
                  <span className={cx("max-w-[45%] shrink-0 truncate text-xs", e.state === "failed" ? "text-danger-hi" : "text-ink-3")}>
                    {e.state === "failed" ? "couldn't be saved" : it.container ? "on the board" : it.where || "in Noise"}
                  </span>
                </li>
              ))
            ),
          )}
        </ul>
      )}

      <div className="mt-4 overflow-hidden rounded-[18px] glass">
        <SheetRow icon={<Plus className="size-[17px] text-ink-2" />} label="Add a planned task" hint="pick the lane" onClick={onTask} chevron />
        <SheetRow
          icon={<AudioLines className="size-[17px] text-level-project" />}
          label={liveOn ? "End the live session" : "Talk to the board"}
          hint={liveOn ? undefined : "by voice"}
          onClick={() => {
            if (liveOn) live.stop();
            else void live.start();
            onClose();
          }}
          divided
        />
      </div>
    </Sheet>
  );
}

function SheetRow({
  icon,
  label,
  hint,
  onClick,
  divided,
  chevron,
  tone,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  onClick: () => void;
  divided?: boolean;
  chevron?: boolean;
  tone?: "danger";
}) {
  return (
    <button
      onClick={onClick}
      className={cx(
        "flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2 text-left active:bg-white/5",
        divided && "border-t border-white/[0.07]",
        tone === "danger" && "text-danger-hi",
      )}
    >
      <span className="grid size-5 shrink-0 place-items-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-sm font-semibold">{label}</span>
      {hint && <span className="max-w-[48%] shrink-0 truncate text-right text-[11.5px] font-medium text-ink-3">{hint}</span>}
      {chevron && <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />}
    </button>
  );
}

// ---- Rows ------------------------------------------------------------------------------------
/** One line of what matters about a task: flags first, then where it belongs and when it's due. */
function RowMeta({ task }: { task: Task }) {
  const { deptName, taskById, titleOf, today } = useMC();
  const now = useNow();
  const parts: ReactNode[] = [];
  if (isBlocked(task)) parts.push(<span className="font-semibold text-danger-hi">Blocked</span>);
  if (task.idleSince && now) {
    const delegated = !!task.delegatedAt;
    const at = delegated ? expectAt(task.expectBy) : task.idleReminder ? Date.parse(task.idleReminder) : null;
    const late = at !== null && at <= now;
    parts.push(
      <span className={cx("font-semibold", late ? "text-warning" : delegated ? "text-delegated" : "text-primary-hi")}>
        {late ? (delegated ? "Follow up" : "Check the session") : `${delegated ? "Delegated" : "Idle"} ${formatElapsed(now - Date.parse(task.idleSince))}`}
      </span>,
    );
  } else if (task.delegatedAt) {
    parts.push(<span className="font-semibold text-delegated">Delegated</span>);
  }
  if (isPopupSignal(task)) parts.push(<span className="font-semibold text-popup">Pop-up</span>);
  else if (task.noise) parts.push(<span className="font-semibold text-noise">Pop-up</span>);
  if (leftIdle(task) && !task.delegatedAt) parts.push(<span className="font-semibold text-primary-hi">Left idle</span>);
  if (task.missedOn) parts.push(<span className="font-semibold text-warning">Missed {fmtDay(task.missedOn)}</span>);
  if (task.parentId) parts.push(<span className="text-ink-2">{taskById(task.parentId)?.name ?? titleOf(task.parentId)}</span>);
  const dept = task.departmentIds[0];
  if (dept)
    parts.push(
      <span>
        <span className="mr-1 inline-block size-1.5 rounded-full align-[1px]" style={{ background: `hsl(${deptHue(dept)} 85% 65%)` }} aria-hidden />
        {deptName(dept)}
      </span>,
    );
  if (task.priority)
    parts.push(
      <span className={cx("font-mono font-semibold", task.priority === "P0" ? "text-danger-hi" : task.priority === "P1" ? "text-warning" : "")}>
        {task.priority}
      </span>,
    );
  if (task.due) {
    const overdue = task.due < today;
    const isToday = task.due === today;
    parts.push(
      <span className={cx(overdue ? "font-semibold text-danger-hi" : isToday && "font-semibold text-warning")}>
        {overdue ? `Overdue ${fmtDay(task.due)}` : isToday ? "Due today" : `Due ${fmtDay(task.due)}`}
      </span>,
    );
  }
  if (task.estMin) parts.push(<span>~{task.estMin} min</span>);
  if (!parts.length && task.level) parts.push(<span>{LEVEL_LABELS[task.level]}</span>);
  return (
    <p className="truncate text-[11.5px] leading-snug text-ink-3">
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && <span aria-hidden> · </span>}
          {p}
        </span>
      ))}
    </p>
  );
}

/** Right swipe marks it done, left swipe opens Move. Vertical scrolling is left to the browser. */
function useSwipe(onRight: () => void, onLeft: () => void, enabled: boolean) {
  const [dx, setDx] = useState(0);
  const start = useRef<{ x: number; y: number; axis: "x" | "y" | null } | null>(null);
  if (!enabled) return { dx: 0, handlers: {} };
  return {
    dx,
    handlers: {
      onTouchStart: (e: React.TouchEvent) => {
        const t = e.touches[0];
        start.current = { x: t.clientX, y: t.clientY, axis: null };
      },
      onTouchMove: (e: React.TouchEvent) => {
        const s = start.current;
        if (!s) return;
        const t = e.touches[0];
        const x = t.clientX - s.x;
        const y = t.clientY - s.y;
        if (!s.axis) {
          if (Math.abs(x) < 8 && Math.abs(y) < 8) return;
          s.axis = Math.abs(x) > Math.abs(y) ? "x" : "y";
        }
        if (s.axis === "x") setDx(Math.max(-140, Math.min(140, x)));
      },
      onTouchEnd: () => {
        const d = dx;
        start.current = null;
        setDx(0);
        if (d > 90) onRight();
        else if (d < -90) onLeft();
      },
      onTouchCancel: () => {
        start.current = null;
        setDx(0);
      },
    },
  };
}

export function TaskRow({ task, onOpen }: { task: Task; onOpen: (id: string, startWith?: SheetStart) => void }) {
  const mc = useMC();
  const lane = laneOf(task, mc.today);
  const pending = task.id.startsWith("tmp-");
  const { dx, handlers } = useSwipe(() => markDone(mc, task), () => onOpen(task.id, "move"), !pending);
  const accent = isBlocked(task)
    ? "bg-danger-hi"
    : lane === "detour"
      ? "bg-noise"
      : isPopupSignal(task)
        ? "bg-popup"
        : task.delegatedAt
          ? "bg-delegated"
          : task.idleSince
            ? "bg-primary-hi"
            : null;
  return (
    <li className={cx("relative overflow-hidden", pending && "opacity-60")} data-task-id={task.id}>
      {dx !== 0 && (
        <div aria-hidden className="absolute inset-0 flex items-center justify-between px-5 text-xs font-bold">
          <span className="flex items-center gap-1.5 text-success" style={{ opacity: Math.max(0, Math.min(1, dx / 90)) }}>
            <Check className="size-4" /> Done
          </span>
          <span className="flex items-center gap-1.5 text-primary-hi" style={{ opacity: Math.max(0, Math.min(1, -dx / 90)) }}>
            Move <ArrowRight className="size-4" />
          </span>
        </div>
      )}
      <div
        {...handlers}
        style={dx ? { transform: `translateX(${dx}px)` } : undefined}
        className={cx("relative flex min-h-[54px] touch-pan-y items-center pr-1", dx ? "bg-[rgb(18_21_34)]" : "transition-transform")}
      >
        {accent && <span className={cx("absolute bottom-2.5 left-0 top-2.5 w-[3px] rounded-r-full", accent)} aria-hidden />}
        <button
          onClick={() => markDone(mc, task)}
          disabled={pending}
          aria-label={`Mark "${task.name}" done`}
          className="group grid size-11 shrink-0 place-items-center pl-1.5"
        >
          <span className="grid size-[22px] place-items-center rounded-full ring-[1.5px] ring-white/30 transition-colors group-active:bg-success group-active:ring-success">
            <Check className="size-3 text-transparent group-active:text-black" strokeWidth={3} />
          </span>
        </button>
        <button onClick={() => onOpen(task.id)} className="min-w-0 flex-1 py-2 pl-1 text-left">
          <p className="truncate text-[14px] font-medium leading-snug text-ink">{task.name}</p>
          <RowMeta task={task} />
        </button>
        <KnowHowCheck task={task} className="-mr-1.5" />
        <button onClick={() => onOpen(task.id)} aria-label={`Actions for "${task.name}"`} className="grid size-11 shrink-0 place-items-center text-ink-3">
          <Ellipsis className="size-[18px]" />
        </button>
      </div>
    </li>
  );
}

function Rows({ tasks, onOpen, empty }: { tasks: Task[]; onOpen: (id: string, s?: SheetStart) => void; empty?: string }) {
  if (!tasks.length) return empty ? <p className="px-4 pb-4 pt-1 text-[13px] text-ink-3">{empty}</p> : null;
  return (
    <ul className="divide-y divide-white/[0.07]">
      {tasks.map((t) => (
        <TaskRow key={t.id} task={t} onOpen={onOpen} />
      ))}
    </ul>
  );
}

// ---- Task sheet ------------------------------------------------------------------------------
export type SheetStart = "idle" | "delegate" | "move";

const MOVE_LANES: { lane: Lane; label: string }[] = [
  { lane: "main", label: "Main" },
  { lane: "dashboard", label: "Next in line" },
  { lane: "today", label: "Today" },
  { lane: "backlog", label: "To-do" },
  { lane: "noise", label: "Noise" },
];

export function TaskSheet({ task, onClose, startWith }: { task: Task; onClose: () => void; startWith?: SheetStart }) {
  const mc = useMC();
  const { tasks, today, apply, openDetails } = mc;
  const lane = laneOf(task, today);
  const [hand, setHand] = useState<null | "idle" | "delegate">(startWith === "idle" || startWith === "delegate" ? startWith : null);
  const [splitting, setSplitting] = useState(false);
  const moveRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (startWith === "move") moveRef.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus({ preventScroll: true });
  }, [startWith]);

  if (splitting) return <SplitDialog task={task} onClose={onClose} />;

  const run = (plan: Plan) => {
    apply(plan);
    onClose();
  };
  const done = () => {
    markDone(mc, task);
    onClose();
  };

  type Tile = { label: string; icon: ReactNode; onClick: () => void; tone: "primary" | "success" | "danger" | "noise" | "neutral" };
  const T = {
    start: { label: task.idleSince ? "Resume" : "Start", icon: <Play className="size-[18px]" fill="currentColor" />, onClick: () => run(makeMain(tasks, task, today)), tone: "primary" },
    done: { label: "Done", icon: <Check className="size-[18px]" strokeWidth={2.4} />, onClick: done, tone: "success" },
    blocked: { label: "Blocked", icon: <Ban className="size-[18px]" />, onClick: () => run(lane === "main" ? blocked(tasks, task, today) : markBlocked(tasks, task, today)), tone: "danger" },
    back: { label: "Back to it", icon: <Play className="size-[18px]" fill="currentColor" />, onClick: () => run(resumeIdle(tasks, task, today)), tone: "primary" },
    unblock: { label: "Unblock", icon: <Undo2 className="size-[18px]" />, onClick: () => run(unblock(tasks, task, today)), tone: "primary" },
    work: { label: "Work on it", icon: <Play className="size-[18px]" fill="currentColor" />, onClick: () => run(workOnNoise(tasks, task, today)), tone: "noise" },
    putDown: { label: "Put down", icon: <Undo2 className="size-[18px]" />, onClick: () => run(backToNoise(tasks, task, today)), tone: "neutral" },
    signal: { label: "To signal", icon: <ArrowUpRight className="size-[18px]" />, onClick: () => run(sendToSignal(tasks, task, today)), tone: "primary" },
    split: { label: "Split", icon: <Scissors className="size-[18px]" />, onClick: () => setSplitting(true), tone: "neutral" },
  } satisfies Record<string, Tile>;
  const tiles: Tile[] = task.idleSince
    ? [T.back, T.done, T.blocked]
    : isBlocked(task)
      ? [T.unblock, T.done, T.start]
      : lane === "noise"
        ? [T.work, T.signal, T.done]
        : lane === "detour"
          ? [T.putDown, T.signal, T.done]
          : lane === "main"
            ? [T.done, T.blocked, T.split]
            : [T.start, T.done, T.blocked];
  const toneCls = {
    primary: "bg-primary text-white shadow-[0_10px_30px_-10px_rgb(24_86_255/0.9)]",
    success: "text-success glass-chip",
    danger: "text-danger-hi glass-chip",
    noise: "bg-noise/20 text-noise ring-1 ring-noise/40",
    neutral: "text-ink glass-chip",
  };
  const current: Lane = lane === "detour" ? "noise" : lane;
  const canIdle = !task.idleSince && (lane === "main" || lane === "dashboard" || lane === "today" || lane === "detour");

  return (
    <Sheet label={task.name} onClose={onClose}>
      <SheetHead title={task.name} sub={<RowMeta task={task} />} onClose={onClose} />

      <div className="grid grid-cols-3 gap-2">
        {tiles.map((t) => (
          <button
            key={t.label}
            onClick={t.onClick}
            className={cx("flex h-16 flex-col items-center justify-center gap-1 rounded-[18px] text-[12.5px] font-bold active:scale-[0.97]", toneCls[t.tone])}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>

      <div className="mt-4" ref={moveRef}>
        <h3 className="mx-1 mb-2 text-[11px] font-bold uppercase tracking-[0.12em] text-ink-3">Move to</h3>
        <div role="group" aria-label="Move to" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 [scrollbar-width:none]">
          {MOVE_LANES.map(({ lane: l, label }) => {
            const on = l === current;
            return (
              <button
                key={l}
                disabled={on}
                aria-current={on ? "true" : undefined}
                onClick={() => run(l === "main" ? makeMain(tasks, task, today) : moveTo(tasks, task, l, 999, today))}
                className={cx(
                  "h-11 shrink-0 rounded-full px-4 text-[13px] font-semibold",
                  on ? "bg-primary-hi/22 text-primary-hi ring-1 ring-primary-hi/50" : l === "noise" ? "text-noise glass-chip" : "text-ink-2 glass-chip",
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-4 overflow-hidden rounded-[18px] glass">
        <button
          role="switch"
          aria-checked={!!task.knowHow}
          onClick={() => apply(setKnowHow(task, !task.knowHow))}
          className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2 text-left active:bg-white/5"
        >
          <span className="grid size-5 shrink-0 place-items-center">
            <Check className="size-[17px] text-known" strokeWidth={2.6} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">I know how to do this</span>
            <span className="block text-[11.5px] text-ink-3">No figuring out: batch it with the others</span>
          </span>
          <span className={cx("relative h-7 w-[46px] shrink-0 rounded-full transition-colors", task.knowHow ? "bg-known" : "bg-white/14")} aria-hidden>
            <span className={cx("absolute top-[3px] size-[22px] rounded-full transition-all", task.knowHow ? "left-[21px] bg-black/80" : "left-[3px] bg-ink-2")} />
          </span>
        </button>
        {canIdle && (
          <SheetRow icon={<Bot className="size-[17px] text-primary-hi" />} label="Hand to AI" hint="remind me in…" onClick={() => setHand("idle")} divided />
        )}
        {hand === "idle" && (
          <Hand task={task} delegated={false} onDone={onClose} onClose={() => setHand(null)} />
        )}
        {isDelegated(task) ? (
          <SheetRow
            icon={<Check className="size-[17px] text-delegated" />}
            label="Got the answer"
            hint="no longer delegated"
            onClick={() => run(undelegate(task))}
            divided
          />
        ) : (
          <SheetRow
            icon={<Users className="size-[17px] text-delegated" />}
            label="Delegate to someone"
            hint="answer by…"
            onClick={() => setHand("delegate")}
            divided
          />
        )}
        {hand === "delegate" && <Hand task={task} delegated onDone={onClose} onClose={() => setHand(null)} />}
        {isPopupSignal(task) && lane !== "noise" && (
          <SheetRow icon={<Waves className="size-[17px] text-noise" />} label="Back to noise" hint="out of signal" onClick={() => run(backToNoise(tasks, task, today))} divided />
        )}
        {lane !== "main" && (
          <SheetRow icon={<Scissors className="size-[17px] text-ink-2" />} label="Split into smaller tasks" onClick={() => setSplitting(true)} divided />
        )}
        <SheetRow
          icon={<Info className="size-[17px] text-ink-2" />}
          label="Objective, win condition, details"
          onClick={() => {
            onClose();
            openDetails(task.id);
          }}
          divided
          chevron
        />
      </div>
    </Sheet>
  );
}

/** The idle menu, opened inline in the task sheet. */
function Hand({ task, delegated, onDone, onClose }: { task: Task; delegated: boolean; onDone: () => void; onClose: () => void }) {
  const { tasks, today, apply } = useMC();
  return (
    <div className="border-t border-white/[0.07] p-2">
      <IdleMenu
        className="w-full! bg-transparent! shadow-none! border-0! p-0!"
        startDelegated={delegated}
        onClose={onClose}
        onPick={(min) => {
          if (min) askNotificationPermission();
          apply(idle(tasks, task, today, min));
          onDone();
        }}
        onDelegate={(when) => {
          askNotificationPermission();
          apply(delegate(tasks, task, today, when));
          onDone();
        }}
      />
    </div>
  );
}

// ---- Focus home ------------------------------------------------------------------------------
function NowCard({ task, onOpen }: { task: Task | null; onOpen: (id: string, s?: SheetStart) => void }) {
  const mc = useMC();
  const { tasks, today, apply, openDetails } = mc;
  const s = sections(tasks, today);
  if (!task) {
    const next = autofill(tasks, today);
    return (
      <section aria-label="Now" className="rounded-[24px] p-4 glass-strong">
        <NowLabel />
        <p className="mt-2 text-[17px] font-semibold text-ink-2">Nothing in focus.</p>
        <p className="mt-0.5 text-[13px] text-ink-3">
          {s.dashboard.length || s.today.length ? "Start the next task in line." : "Plan a few tasks into Today, then start the first one."}
        </p>
        {next.length > 0 && (
          <button
            onClick={() => apply({ changes: next, creates: [] })}
            className="mt-3 inline-flex h-10 items-center gap-2 rounded-full bg-primary px-4 text-sm font-semibold text-white"
          >
            <Sparkles className="size-4" /> Start next in line
          </button>
        )}
      </section>
    );
  }
  const popup = isPopupSignal(task);
  return (
    <section aria-label="Now: what you should be working on" className={cx("relative overflow-hidden rounded-[24px] p-4 glass-strong", popup && "border-popup/50!")}>
      <div className={cx("pointer-events-none absolute -right-20 -top-20 size-56 rounded-full blur-3xl", popup ? "bg-popup/20" : "bg-primary/30")} aria-hidden />
      <div className="relative">
        <div className="-my-2.5 -mr-2.5 flex items-center justify-between">
          <NowLabel />
          <KnowHowCheck task={task} />
        </div>
        {s.detour.length > 0 && (
          <p role="status" className="mt-2 truncate text-xs font-semibold text-noise">
            <Waves className="mr-1 inline size-3.5 align-[-2px]" aria-hidden />
            On noise instead: {s.detour[0].name}
            {s.detour.length > 1 ? ` +${s.detour.length - 1}` : ""}
          </p>
        )}
        <h2 className="mt-2 line-clamp-3 text-[19px] font-semibold leading-snug tracking-tight text-ink">{task.name}</h2>
        <div className="mt-1">
          <RowMeta task={task} />
        </div>
        <div className="mt-3.5 flex gap-2">
          <button
            onClick={() => markDone(mc, task)}
            className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full bg-success/15 text-[13px] font-bold text-success ring-1 ring-success/30 active:scale-[0.98]"
          >
            <Check className="size-4" strokeWidth={2.4} /> Done
          </button>
          <button
            onClick={() => onOpen(task.id, "idle")}
            className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full text-[13px] font-bold text-primary-hi glass-chip active:scale-[0.98]"
          >
            <Bot className="size-4" /> Hand off
          </button>
          <button onClick={() => openDetails(task.id)} aria-label="Details" className="grid size-10 shrink-0 place-items-center rounded-full text-ink-2 glass-chip">
            <Info className="size-4" />
          </button>
          <button onClick={() => onOpen(task.id)} aria-label={`More actions for "${task.name}"`} className="grid size-10 shrink-0 place-items-center rounded-full text-ink-2 glass-chip">
            <Ellipsis className="size-4" />
          </button>
        </div>
      </div>
    </section>
  );
}

function NowLabel() {
  return (
    <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.16em] text-primary-hi">
      <Crosshair className="size-3.5" aria-hidden /> Now
    </p>
  );
}

function LaneHead({ title, count, tone, warn, icon }: { title: string; count: number; tone: string; warn?: string; icon?: ReactNode }) {
  return (
    <h2 className={cx("flex items-center gap-2 px-4 pb-1 pt-3.5 text-[11px] font-bold uppercase tracking-[0.12em]", tone)}>
      {icon}
      {title}
      <span className="rounded-full bg-white/8 px-1.5 py-px font-mono text-[10.5px] font-semibold tracking-normal text-ink-2">{count}</span>
      {warn && <span className="ml-auto rounded-full bg-warning/15 px-2 py-0.5 text-[10.5px] font-semibold normal-case tracking-normal text-warning">{warn}</span>}
    </h2>
  );
}

/** A section that stays folded to one line until you open it. */
function Fold({
  title,
  count,
  tone,
  icon,
  open,
  onToggle,
  children,
  tint,
}: {
  title: string;
  count: number;
  tone: string;
  icon: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  tint?: string;
}) {
  return (
    <section aria-label={title} className={cx("overflow-hidden rounded-[20px] glass", tint)}>
      <button onClick={onToggle} aria-expanded={open} className="flex h-[52px] w-full items-center gap-2.5 px-4 text-left">
        <span className={tone}>{icon}</span>
        <span className={cx("text-[12px] font-bold uppercase tracking-[0.12em]", tone)}>{title}</span>
        <span className="rounded-full bg-white/8 px-1.5 py-px font-mono text-[10.5px] font-semibold text-ink-2">{count}</span>
        <ChevronDown className={cx("ml-auto size-4 text-ink-3 transition-transform", open && "rotate-180")} aria-hidden />
      </button>
      {open && <div className="border-t border-white/[0.07]">{children}</div>}
    </section>
  );
}

const BACKLOG_PAGE = 40;

export function PhoneFocus({
  main,
  dashboard,
  today,
  todayWarn,
  detour,
  noise,
  carried,
  backlog,
  idleSignal,
  idleNoise,
  delegated,
  doneToday,
  showSignal,
  showNoise,
  showBacklog,
  dayOn,
  onStartDay,
}: {
  main: Task | null;
  dashboard: Task[];
  today: Task[];
  todayWarn?: string;
  detour: Task[];
  noise: Task[];
  carried: Task[];
  backlog: Task[];
  idleSignal: Task[];
  idleNoise: Task[];
  delegated: Task[];
  doneToday: { id: string; name: string; signal: boolean }[] | null;
  showSignal: boolean;
  showNoise: boolean;
  showBacklog: boolean;
  dayOn: boolean;
  onStartDay: () => void;
}) {
  const { tasks } = useMC();
  const [sheet, setSheet] = useState<{ id: string; startWith?: SheetStart } | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [backlogShown, setBacklogShown] = useState(BACKLOG_PAGE);
  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const openSheet = (id: string, startWith?: SheetStart) => setSheet({ id, startWith });
  const sheetTask = sheet ? tasks.find((t) => t.id === sheet.id) : undefined;
  const idleList = [...(showSignal ? idleSignal : []), ...(showNoise ? idleNoise : [])];
  const idleCount = idleList.length + delegated.length;

  return (
    <div className="space-y-3">
      {!dayOn && (
        <button
          onClick={onStartDay}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-success/90 text-sm font-bold text-[#04210f] shadow-[0_8px_30px_-8px_rgb(7_202_107/0.8)]"
        >
          <Sunrise className="size-4" /> Start your day
        </button>
      )}

      {showSignal && <NowCard task={main} onOpen={openSheet} />}

      {showNoise && detour.length > 0 && (
        <section aria-label="Working on noise" className="overflow-hidden rounded-[20px] glass border-noise/45! bg-noise/[0.07]!">
          <LaneHead title="Working on noise" count={detour.length} tone="text-noise" icon={<Flame className="size-3.5" />} />
          <Rows tasks={detour} onOpen={openSheet} />
        </section>
      )}

      {idleCount > 0 && (
        <Fold
          title="With AI · Delegated"
          count={idleCount}
          tone="text-primary-hi"
          icon={<Bot className="size-4" />}
          open={!!open.idle}
          onToggle={() => toggle("idle")}
        >
          <Rows tasks={[...idleList, ...delegated]} onOpen={openSheet} />
        </Fold>
      )}

      {showSignal && (
        <section aria-label="Next in line and Today" className="overflow-hidden rounded-[20px] glass">
          <LaneHead title="Next in line" count={dashboard.length} tone="text-signal" />
          <Rows tasks={dashboard} onOpen={openSheet} empty="Nothing next. Move a task here from Today." />
          <div className="border-t border-white/[0.07]">
            <LaneHead title="Today" count={today.length} tone="text-signal" warn={todayWarn} />
            <Rows tasks={today} onOpen={openSheet} empty="Nothing planned. Move tasks in from the to-do list." />
          </div>
        </section>
      )}

      {showNoise && (
        <Fold
          title="Noise"
          count={noise.length}
          tone="text-noise"
          icon={<Waves className="size-4" />}
          open={!!open.noise || !showSignal}
          onToggle={() => toggle("noise")}
          tint="bg-noise/[0.035]!"
        >
          <Rows tasks={noise} onOpen={openSheet} empty="No noise. Nice." />
        </Fold>
      )}

      {showBacklog && (
        <Fold
          title="To-do"
          count={carried.length + backlog.length}
          tone="text-ink-2"
          icon={<ListChecks className="size-4" />}
          open={!!open.backlog}
          onToggle={() => toggle("backlog")}
        >
          {carried.length > 0 && (
            <div className="border-b border-white/[0.07] bg-warning/[0.04]">
              <LaneHead title="Carried over" count={carried.length} tone="text-warning" icon={<History className="size-3.5" />} />
              <Rows tasks={carried} onOpen={openSheet} />
            </div>
          )}
          <Rows tasks={backlog.slice(0, backlogShown)} onOpen={openSheet} empty="All clear." />
          {backlog.length > backlogShown && (
            <button
              onClick={() => setBacklogShown((n) => n + BACKLOG_PAGE)}
              className="h-12 w-full border-t border-white/[0.07] text-[13px] font-semibold text-primary-hi"
            >
              Show {Math.min(BACKLOG_PAGE, backlog.length - backlogShown)} more of {backlog.length - backlogShown}
            </button>
          )}
        </Fold>
      )}

      {doneToday && (
        <Fold
          title="Done today"
          count={doneToday.length}
          tone="text-success"
          icon={<CheckCheck className="size-4" />}
          open={!!open.done}
          onToggle={() => toggle("done")}
        >
          {doneToday.length === 0 ? (
            <p className="px-4 py-3 text-[13px] text-ink-3">Nothing finished yet today.</p>
          ) : (
            <ul className="divide-y divide-white/[0.07]">
              {doneToday.map((d) => (
                <li key={d.id} className="flex min-h-[46px] items-center gap-3 px-4">
                  <span className={cx("size-2 shrink-0 rounded-full", d.signal ? "bg-chart-signal" : "bg-chart-noise")} aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink-2 line-through decoration-ink-3/60">{d.name}</span>
                  <span className="text-[11px] font-semibold text-ink-3">{d.signal ? "Signal" : "Noise"}</span>
                </li>
              ))}
            </ul>
          )}
        </Fold>
      )}

      {sheetTask && <TaskSheet key={sheetTask.id} task={sheetTask} startWith={sheet?.startWith} onClose={() => setSheet(null)} />}
    </div>
  );
}

// ---- Filters ---------------------------------------------------------------------------------
function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string; dot?: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-0.5 rounded-full p-[3px] glass-chip">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={cx(
            "flex h-[34px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[12.5px] font-semibold",
            value === o.value ? "bg-white/14 text-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.15)]" : "text-ink-3",
          )}
        >
          {o.dot && <span className="size-1.5 rounded-full" style={{ background: o.dot }} aria-hidden />}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export type TypeFilter = "all" | "signal" | "noise";
export type SortKey = "flow" | "priority" | "due" | "level";

/** Under the top bar: Signal or Noise, and the button that opens the rest of the filters. */
export function PhoneFilterRow({
  focus,
  type,
  setType,
  active,
  onOpen,
}: {
  focus: boolean;
  type: TypeFilter;
  setType: (t: TypeFilter) => void;
  active: number;
  onOpen: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      {focus && (
        <div className="min-w-0 flex-1">
          <Seg
            label="Signal or noise"
            value={type}
            onChange={setType}
            options={[
              { value: "all", label: "All" },
              { value: "signal", label: "Signal", dot: "#5b87ff" },
              { value: "noise", label: "Noise", dot: "#e89558" },
            ]}
          />
        </div>
      )}
      <button
        onClick={onOpen}
        className={cx("flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold text-ink-2 glass-chip", !focus && "ml-auto")}
      >
        <SlidersHorizontal className="size-4" /> Filter
        {active > 0 && <span className="rounded-full bg-primary px-1.5 font-mono text-[11px] text-white">{active}</span>}
      </button>
    </div>
  );
}

function Toggle({ label, hint, checked, onChange, divided }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; divided?: boolean }) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={cx("flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2 text-left", divided && "border-t border-white/[0.07]")}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{label}</span>
        {hint && <span className="block text-[11.5px] text-ink-3">{hint}</span>}
      </span>
      <span className={cx("relative h-7 w-[46px] shrink-0 rounded-full transition-colors", checked ? "bg-primary" : "bg-white/14")} aria-hidden>
        <span className={cx("absolute top-[3px] size-[22px] rounded-full transition-all", checked ? "left-[21px] bg-white" : "left-[3px] bg-ink-2")} />
      </span>
    </button>
  );
}

export function FilterSheet({
  focus,
  level,
  setLevel,
  hideDone,
  setHideDone,
  lowest,
  setLowest,
  sort,
  setSort,
  depts,
  setDepts,
  usedDepts,
  onReset,
  onClose,
}: {
  focus: boolean;
  level: "all" | Level;
  setLevel: (l: "all" | Level) => void;
  hideDone: boolean;
  setHideDone: (v: boolean) => void;
  lowest: boolean;
  setLowest: (v: boolean) => void;
  sort: SortKey;
  setSort: (s: SortKey) => void;
  depts: Set<string>;
  setDepts: (d: Set<string>) => void;
  usedDepts: { id: string; name: string; count: number }[];
  onReset: () => void;
  onClose: () => void;
}) {
  const lbl = "mx-1 mb-2 text-[11px] font-bold uppercase tracking-[0.12em] text-ink-3";
  return (
    <Sheet label="Filter" onClose={onClose}>
      <SheetHead title="Filter" onClose={onClose}>
        <button onClick={onReset} className="-mt-1 h-11 px-2 text-[13px] font-semibold text-primary-hi">
          Reset
        </button>
      </SheetHead>
      <div className="space-y-4">
        <div>
          <h3 className={lbl}>Level</h3>
          <Seg
            label="Level"
            value={level}
            onChange={setLevel}
            options={[{ value: "all" as const, label: "All" }, ...LEVELS.map((l) => ({ value: l, label: `${LEVEL_LABELS[l]}s` }))]}
          />
        </div>
        <div className="overflow-hidden rounded-[18px] glass">
          <Toggle label="Hide done" checked={hideDone} onChange={setHideDone} />
          {focus && <Toggle label="Lowest level only" hint="Tasks with no open sub-items" checked={lowest} onChange={setLowest} divided />}
        </div>
        {focus && (
          <div>
            <h3 className={lbl}>Sort</h3>
            <Seg
              label="Sort"
              value={sort}
              onChange={setSort}
              options={[
                { value: "flow", label: "Flow" },
                { value: "priority", label: "Priority" },
                { value: "due", label: "Due" },
                { value: "level", label: "Level" },
              ]}
            />
          </div>
        )}
        {usedDepts.length > 0 && (
          <div>
            <h3 className={lbl}>Departments</h3>
            <div role="group" aria-label="Departments" className="flex flex-wrap gap-1.5">
              <DeptPill on={!depts.size} label="All" onClick={() => setDepts(new Set())} />
              {usedDepts.map((d) => (
                <DeptPill
                  key={d.id}
                  on={depts.has(d.id)}
                  label={d.name}
                  count={d.count}
                  hue={deptHue(d.id)}
                  onClick={() => {
                    const next = new Set(depts);
                    if (next.has(d.id)) next.delete(d.id);
                    else next.add(d.id);
                    setDepts(next);
                  }}
                />
              ))}
            </div>
          </div>
        )}
        <button onClick={onClose} className="h-12 w-full rounded-full bg-primary text-sm font-bold text-white shadow-[0_10px_30px_-8px_rgb(24_86_255/0.9)]">
          Show tasks
        </button>
      </div>
    </Sheet>
  );
}

function DeptPill({ on, label, count, hue, onClick }: { on: boolean; label: string; count?: number; hue?: number; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={cx(
        "inline-flex h-9 max-w-full items-center gap-1.5 rounded-full px-3 text-[12.5px] font-semibold",
        on ? "bg-white/15 text-ink ring-1 ring-white/25" : "text-ink-2 glass-chip",
      )}
    >
      {hue !== undefined && <span className="size-[7px] shrink-0 rounded-full" style={{ background: `hsl(${hue} 85% 65%)` }} aria-hidden />}
      <span className="truncate">{label}</span>
      {count !== undefined && <span className="font-mono text-[10.5px] text-ink-3">{count}</span>}
    </button>
  );
}

// ---- More ------------------------------------------------------------------------------------
export function MoreView({
  dayOn,
  onStartDay,
  onEndDay,
  doneCount,
  signalLeft,
  noiseLeft,
  onView,
  sync,
  live,
  onProfile,
}: {
  onProfile: () => void;
  dayOn: boolean;
  onStartDay: () => void;
  onEndDay: () => void;
  doneCount: number;
  signalLeft: number;
  noiseLeft: number;
  onView: (v: PhoneView) => void;
  sync: { label: string; dot: string; detail?: string };
  live: Live;
}) {
  const liveOn = live.state !== "off";
  const tile = (v: PhoneView, label: string, hint: string, icon: ReactNode, tint: string) => (
    <button onClick={() => onView(v)} className="flex h-24 flex-col items-start justify-between rounded-[20px] p-3.5 text-left glass active:scale-[0.98]">
      <span className={cx("grid size-8 place-items-center rounded-[10px]", tint)}>{icon}</span>
      <span className="w-full min-w-0">
        <b className="block text-sm font-bold">{label}</b>
        <small className="block truncate text-[11.5px] text-ink-3">{hint}</small>
      </span>
    </button>
  );
  return (
    <div className="space-y-3">
      <section aria-label="Your day" className="flex items-center gap-3 rounded-[22px] p-3.5 glass-strong">
        <span className={cx("grid size-8 shrink-0 place-items-center rounded-[10px]", dayOn ? "bg-noise/18 text-noise" : "bg-success/18 text-success")}>
          {dayOn ? <Sunset className="size-[17px]" /> : <Sunrise className="size-[17px]" />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-bold">{dayOn ? "Your day is running" : "Your day hasn't started"}</p>
          <p className="truncate text-[11.5px] text-ink-3">
            {doneCount} done · {signalLeft} signal left · {noiseLeft} noise
          </p>
        </div>
        {dayOn ? (
          <button onClick={onEndDay} className="h-10 shrink-0 rounded-full px-4 text-[13px] font-semibold glass-chip">
            End day
          </button>
        ) : (
          <button onClick={onStartDay} className="h-10 shrink-0 rounded-full bg-success/90 px-4 text-[13px] font-semibold text-[#04210f]">
            Start day
          </button>
        )}
      </section>

      <button
        onClick={onProfile}
        className="flex min-h-[60px] w-full items-center gap-3 rounded-[20px] px-3.5 py-2.5 text-left glass active:scale-[0.99]"
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary to-level-project text-white">
          <UserRound className="size-[17px]" />
        </span>
        <span className="min-w-0 flex-1">
          <b className="block text-sm font-bold">Profile & integrations</b>
          <small className="block truncate text-[11.5px] text-ink-3">Claude, GPT Live, Google Calendar, Notion</small>
        </span>
        <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
      </button>

      <button
        onClick={() => onView("knowhow")}
        className="flex min-h-[60px] w-full items-center gap-3 rounded-[20px] px-3.5 py-2.5 text-left glass active:scale-[0.99]"
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-known/18 text-known">
          <Check className="size-[17px]" strokeWidth={2.6} />
        </span>
        <span className="min-w-0 flex-1">
          <b className="block text-sm font-bold">Know-how</b>
          <small className="block truncate text-[11.5px] text-ink-3">Today&apos;s tasks: what you know how to do, and what you don&apos;t</small>
        </span>
        <ChevronRight className="size-4 shrink-0 text-ink-3" aria-hidden />
      </button>

      <div className="grid grid-cols-2 gap-2.5">
        {tile("calendar", "Calendar", "Your week, planned", <CalendarClock className="size-[17px]" />, "bg-warning/16 text-warning")}
        {tile("tasks", "Tasks", "Every task, any view", <Table2 className="size-[17px]" />, "bg-level-mission/18 text-level-mission")}
        {tile("departments", "Departments", "Companies and areas", <Building2 className="size-[17px]" />, "bg-level-task/16 text-level-task")}
        {tile("sprints", "Sprints", "Now, next, and the past", <Timer className="size-[17px]" />, "bg-primary-hi/18 text-primary-hi")}
        {tile("blocks", "Blocks", "Time kept for one thing", <Boxes className="size-[17px]" />, "bg-level-project/18 text-level-project")}
        {tile("days", "Days", "The day log", <CalendarDays className="size-[17px]" />, "bg-primary-hi/18 text-primary-hi")}
        {tile("tokens", "Tokens", "One per finished task", <Coins className="size-[17px]" />, "bg-success/16 text-success")}
        {tile("company", "Company", "Goals, roadmaps, priority", <Building2 className="size-[17px]" />, "bg-level-project/18 text-level-project")}
        {tile("worries", "Worries", "Get it out of your head", <Cloud className="size-[17px]" />, "bg-delegated/16 text-delegated")}
      </div>

      <div className="overflow-hidden rounded-[18px] glass">
        <div className="flex min-h-[52px] items-center gap-3 px-3.5" title={sync.detail}>
          <span className="grid size-5 place-items-center" aria-hidden>
            <span className={cx("size-2 rounded-full", sync.dot)} />
          </span>
          <span className="flex-1 text-sm font-semibold">{sync.label}</span>
          <span className="text-[11.5px] text-ink-3">Notion</span>
        </div>
        <SheetRow
          icon={<AudioLines className="size-4 text-level-project" />}
          label={liveOn ? "End the live session" : "Talk to the board"}
          onClick={() => (liveOn ? live.stop() : void live.start())}
          divided
          chevron={!liveOn}
        />
        <form action={logout}>
          <button className="flex min-h-[52px] w-full items-center gap-3 border-t border-white/[0.07] px-3.5 text-left text-danger-hi">
            <span className="grid size-5 place-items-center">
              <LogOut className="size-4" />
            </span>
            <span className="flex-1 text-sm font-semibold">Log out</span>
          </button>
        </form>
      </div>
    </div>
  );
}
