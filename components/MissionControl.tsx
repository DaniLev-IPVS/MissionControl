"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  CalendarClock,
  CheckCheck,
  Layers,
  ListTodo,
  Flame,
  History,
  Mic,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Radio,
  Search,
  Sunrise,
  Sunset,
  Waves,
} from "lucide-react";
import { LEVELS, LEVEL_LABELS, TODAY_TARGET, isDoneStatus, type Level } from "@/lib/config";
import { dayIsOn } from "@/lib/days";
import { byCarried, isCarried, isDelegated, isIdle, localDay, lowestLevel, makeMain, moveTo, sections, type Lane, type Plan } from "@/lib/flow";
import { useNow, useReminders } from "@/lib/hooks";
import type { Task } from "@/lib/types";
import { useBoard, type Runner } from "@/lib/useBoard";
import { linkBlockers } from "@/app/db-actions";
import { BlockPrompt } from "./BlockPrompt";
import { useLive, type LiveScreen } from "@/lib/useLive";
import { useSpotlightEffect } from "@/lib/liveScreen";
import { useScreenCommands } from "@/lib/screenRunner";
import type { ScreenView } from "@/lib/screen-types";
import { CalendarView } from "./CalendarView";
import { CompanyView } from "./CompanyView";
import { DatabaseView, type Jump, type Navigate } from "./db/DatabaseView";
import type { DbKind } from "@/lib/db-types";
import { DaysView } from "./DaysView";
import { DayWatch } from "./DayWatch";
import { DetailsDrawer } from "./DetailsDrawer";
import { IdleBoard } from "./IdleBoard";
import { LiveButton, LiveDock } from "./LiveVoice";
import { AddSheet, FilterSheet, MoreView, PhoneFilterRow, PhoneFocus, PhoneTopBar, TabBar, useIsPhone } from "./Mobile";
import { NotificationList, NotificationPanel, PHONE_TOAST_MS, ReminderToasts } from "./Notifications";
import { PlanView } from "./PlanView";
import { ProfileSheet } from "./ProfileSheet";
import { Sidebar, VIEW_META, type NavView } from "./Sidebar";
import { PopupBar } from "./PopupBar";
import { SignOutDialog } from "./SignOutDialog";
import { TimelineView } from "./TimelineView";
import { KnowHowView } from "./KnowHowView";
import { TokensView } from "./TokensView";
import { WorriesView } from "./WorriesView";
import { MainCard } from "./MainCard";
import { QuickAdd } from "./QuickAdd";
import { TaskCard } from "./TaskCard";
import { DeptChip, MCContext, Segmented, cx, deptHue, useLatest, useMC, type MC } from "./ui";

type TypeFilter = "all" | "signal" | "noise";
type SortKey = "flow" | "priority" | "due" | "level";
// "more" is the phone's More tab (Days, Tokens, Company, Worries, the day and log out).
// "knowhow": today's tasks split by the yellow check, what you know how to do and what you don't.
type View =
  | "focus" | "plan" | "knowhow" | "worries"
  | "tasks" | "departments" | "sprints" | "blocks"
  | "calendar" | "timeline" | "days" | "tokens" | "company" | "more";
const VIEWS: View[] = ["focus", "plan", "knowhow", "worries", "tasks", "departments", "sprints", "blocks", "calendar", "timeline", "days", "tokens", "company", "more"];
const DB_VIEWS: DbKind[] = ["tasks", "departments", "sprints", "blocks"];
const isDbView = (v: View): v is DbKind => (DB_VIEWS as string[]).includes(v);
const DOCK_KEY = "mc.calendar.docked";

const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2 };
const LEVEL_RANK: Record<string, number> = { project: 0, mission: 1, task: 2 };

export default function MissionControl() {
  const { board, tasks, error, saveError, clearSaveError, lastSync, saving, apply: save } = useBoard();
  // Every board save goes through here: when it turns a task Blocked or BLOCKING, ask what it's
  // linked to (optional). The Database view asks for its own edits.
  const [blockAsk, setBlockAsk] = useState<{ ids: string[]; dir: "by" | "blocking" } | null>(null);
  const apply = useCallback(
    (plan: Plan, run?: Runner) => {
      const was = new Map(tasks.map((t) => [t.id, t]));
      const turned = plan.changes.filter((c) => {
        const t = was.get(c.id);
        return (c.patch.status === "Blocked" || c.patch.status === "BLOCKING") && t && t.status !== c.patch.status && (t.board ?? "personal") === "personal";
      });
      if (turned.length && !run) {
        const first = turned[0].patch.status;
        setBlockAsk({ ids: turned.filter((c) => c.patch.status === first).map((c) => c.id), dir: first === "BLOCKING" ? "blocking" : "by" });
      }
      return save(plan, run);
    },
    [save, tasks], // the board context changes with tasks anyway
  );
  const nowMs = useNow();
  const today = nowMs ? localDay(new Date(nowMs)) : "";

  // UI state
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [adding, setAdding] = useState<null | "type" | "voice">(null);
  const [depts, setDepts] = useState<Set<string>>(new Set());
  const [level, setLevel] = useState<"all" | Level>("all");
  const [type, setType] = useState<TypeFilter>("all");
  const [lowest, setLowest] = useState(false);
  const [hideDone, setHideDone] = useState(true); // on by default; can be switched off
  const [sort, setSort] = useState<SortKey>("flow");
  const [query, setQuery] = useState("");
  const [dragId, setDragId] = useState<string | null>(null);
  const [chosenView, setView] = useState<View>("focus");
  const [planning, setPlanning] = useState(false); // signing in: Plan view in "start my day" mode
  const [signingOut, setSigningOut] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  // The calendar can sit in a panel on the right, beside whatever view is open (desktop).
  const [calendarDocked, setCalendarDockedState] = useState(false);
  const setCalendarDocked = useCallback((on: boolean) => {
    setCalendarDockedState(on);
    localStorage.setItem(DOCK_KEY, on ? "1" : "0");
  }, []);
  useEffect(() => {
    const t = setTimeout(() => setCalendarDockedState(localStorage.getItem(DOCK_KEY) === "1"), 0);
    return () => clearTimeout(t);
  }, []);
  // One database opening another with a filter (a department's tasks, a sprint's tasks).
  const [dbJump, setDbJump] = useState<Jump | null>(null);
  // Phone layout: the + sheet and the filter sheet, and the search field under the top bar.
  const phone = useIsPhone();
  const [sheet, setSheet] = useState<null | "add" | "filters">(null);
  const [searchOpen, setSearchOpen] = useState(false);
  // The More tab only exists on a phone: a wider window shows Focus instead.
  const view: View = !phone && chosenView === "more" ? "focus" : chosenView;

  // A link can open a view directly (?view=calendar, e.g. back from connecting Google).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.has("profile")) {
      // Back from connecting Google from the Profile sheet: open it again.
      // The address is cleaned up when the sheet closes, so a reload on the way still reopens it.
      const t = setTimeout(() => setProfileOpen(true), 0);
      return () => clearTimeout(t);
    }
    const v = q.get("view") as View | null;
    if (!v || !VIEWS.includes(v)) return;
    const t = setTimeout(() => {
      // On a wide screen the calendar opens in its side panel, next to the view you were on.
      if (v === "calendar" && window.innerWidth >= 1024) {
        setCalendarDockedState(true);
        localStorage.setItem(DOCK_KEY, "1");
      } else setView(v);
      window.history.replaceState(null, "", window.location.pathname);
    }, 0);
    return () => clearTimeout(t);
  }, []);

  // Keyboard: N = add, V = add by voice. (L = GPT Live, handled by its own hook.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || el.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "n") {
        e.preventDefault();
        setAdding("type");
      } else if (e.key === "v") {
        e.preventDefault();
        setAdding("voice");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const reminders = useReminders(tasks);

  const ctx: MC | null = useMemo(() => {
    if (!board) return null;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const deptNames = new Map(board.departments.map((d) => [d.id, d.name]));
    return {
      board,
      tasks,
      today,
      apply,
      openDetails: setDetailsId,
      deptName: (id) => deptNames.get(id) ?? "Department",
      taskById: (id) => byId.get(id),
      titleOf: (id) => byId.get(id)?.name ?? board.titles[id] ?? "…",
    };
  }, [board, tasks, today, apply]);

  // The screen, for GPT Live and for Claude Code's screen commands (/api/screen): views,
  // filters and the details panel, changed the same way the tabs and filter chips do.
  const viewRef = useLatest(view);
  const screen: LiveScreen = useMemo(
    () => ({
      screen: {
        view: () => viewRef.current as ScreenView,
        setView: (v) => {
          // "database" opens the Tasks database; on a wide screen "calendar" opens its side panel.
          if (v === "calendar" && window.innerWidth >= 1024) setCalendarDocked(true);
          else setView(v === "database" ? "tasks" : v);
          setPlanning(false);
          setSheet(null);
        },
        setFilters: (f) => {
          if (f.type) setType(f.type);
          if (f.level) setLevel(f.level);
          if (f.sort) setSort(f.sort);
          if (f.departments) setDepts(new Set(f.departments));
          if (typeof f.showDone === "boolean") setHideDone(!f.showDone);
          if (typeof f.search === "string") {
            setQuery(f.search);
            setSearchOpen(!!f.search);
          }
        },
        clearFilters: () => {
          setType("all");
          setLevel("all");
          setLowest(false);
          setSort("flow");
          setQuery("");
          setDepts(new Set());
          setHideDone(true);
        },
        openProfile: () => setProfileOpen(true),
      },
      closeDetails: () => setDetailsId(null),
    }),
    [viewRef, setCalendarDocked],
  );
  const live = useLive(ctx, screen);
  const ctxRef = useLatest(ctx);
  useScreenCommands(ctx ? { mc: () => ctxRef.current!, ...screen } : null);
  useSpotlightEffect();

  const s = useMemo(() => sections(tasks, today), [tasks, today]);
  const lowestIds = useMemo(() => new Set(lowestLevel(tasks).map((t) => t.id)), [tasks]);

  const usedDepts = useMemo(() => {
    if (!board) return [];
    // Counts come from your own board only; the shared Influity tasks from Notion are left out.
    const count = new Map<string, number>();
    tasks
      .filter((t) => t.board !== "influity")
      .forEach((t) => t.departmentIds.forEach((d) => count.set(d, (count.get(d) ?? 0) + 1)));
    return board.departments
      .filter((d) => count.has(d.id))
      .map((d) => ({ ...d, count: count.get(d.id)! }))
      .sort((a, b) => b.count - a.count);
  }, [board, tasks]);

  const visible = useCallback(
    (t: Task) => {
      if (hideDone && isDoneStatus(t.status)) return false;
      if (depts.size && !t.departmentIds.some((d) => depts.has(d))) return false;
      if (level !== "all" && t.level !== level) return false;
      if (lowest && !lowestIds.has(t.id)) return false;
      if (query && !t.name.toLowerCase().includes(query.toLowerCase())) return false;
      return true;
    },
    [hideDone, depts, level, lowest, lowestIds, query],
  );
  const inDept = useCallback((ids: string[]) => !depts.size || ids.some((d) => depts.has(d)), [depts]);
  // Plan and Timeline share department, level and done filters (not lane-only ones).
  const treeVisible = useCallback(
    (t: { status: string | null; departmentIds: string[]; level: Level | null }) =>
      !(hideDone && isDoneStatus(t.status)) &&
      !(depts.size && !t.departmentIds.some((d) => depts.has(d))) &&
      !(level !== "all" && t.level !== level),
    [hideDone, depts, level],
  );

  const sorted = useCallback(
    (list: Task[], fallback: (a: Task, b: Task) => number = () => 0) => {
      const out = list.filter(visible);
      const cmp: Record<SortKey, (a: Task, b: Task) => number> = {
        flow: fallback,
        priority: (a, b) => (PRIORITY_RANK[a.priority ?? ""] ?? 9) - (PRIORITY_RANK[b.priority ?? ""] ?? 9),
        due: (a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999"),
        level: (a, b) => (LEVEL_RANK[a.level ?? ""] ?? 9) - (LEVEL_RANK[b.level ?? ""] ?? 9),
      };
      return sort === "flow" && fallback.length === 0 ? out : out.sort(cmp[sort]);
    },
    [visible, sort],
  );

  const backlogFallback = (a: Task, b: Task) =>
    (PRIORITY_RANK[a.priority ?? ""] ?? 9) - (PRIORITY_RANK[b.priority ?? ""] ?? 9) ||
    (a.due ?? "9999").localeCompare(b.due ?? "9999");
  // What just came up sits on top (newest first); close due dates follow, soonest first.
  const noiseFallback = (a: Task, b: Task) =>
    Number(b.noise) - Number(a.noise) ||
    (a.noise && b.noise ? b.createdAt.localeCompare(a.createdAt) : 0) ||
    (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
    backlogFallback(a, b);

  // Drag and drop between lanes.
  const drop = useCallback(
    (lane: Lane, beforeId: string | null, draggedId: string | null) => {
      const id = draggedId || dragId;
      if (!id) return;
      const task = tasks.find((t) => t.id === id);
      setDragId(null);
      if (!task) return;
      const list = lane === "dashboard" ? s.dashboard : lane === "today" ? s.today : [];
      const idx = beforeId ? list.findIndex((t) => t.id === beforeId) : list.length;
      apply(moveTo(tasks, task, lane, idx < 0 ? list.length : idx, today));
    },
    [dragId, tasks, s, apply, today],
  );

  if (!ctx || !today) {
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <div className="rounded-3xl px-6 py-5 text-sm text-ink-2 glass">
          {error ? `Couldn't load from Notion: ${error}` : "Loading Mission Control…"}
        </div>
      </main>
    );
  }

  const isFocus = view === "focus";
  const activeFilters =
    Number(type !== "all") + Number(level !== "all") + Number(lowest) + Number(sort !== "flow") + Number(!!query) + depts.size +
    Number(!hideDone);
  const signalCount = (s.main ? 1 : 0) + s.dashboard.length + s.today.length;
  const noiseCount = s.noise.length + s.detour.length;
  const showSignal = type !== "noise";
  const showNoise = type !== "signal";
  const showBacklog = type === "all";
  const age = lastSync && nowMs ? Math.round((nowMs - lastSync) / 1000) : null;
  const detailsTask = detailsId ? tasks.find((t) => t.id === detailsId) : undefined;
  // The day runs while anything is in Main, Task switch, Today or Working on noise (idle work
  // included). That, not the day log, decides between "Start your day" and "End your day".
  const dayOn = dayIsOn(tasks);

  // Idle work (handed to AI) lives on the Idle board, not in its lane.
  const active = (t: Task) => !isIdle(t);
  const byIdleStart = (a: Task, b: Task) => (a.idleSince ?? "").localeCompare(b.idleSince ?? "");
  // Delegated work has its own place there: it waits on a person, and it outlives the day.
  const waitingOnAI = (t: Task) => isIdle(t) && !isDelegated(t);
  const idleSignal = s.dashboard.concat(s.today).filter(waitingOnAI).filter(visible).sort(byIdleStart);
  const idleNoise = s.detour.filter(waitingOnAI).filter(visible).sort(byIdleStart);
  const delegated = tasks.filter(isDelegated).filter(visible).sort((a, b) => a.delegatedAt!.localeCompare(b.delegatedAt!));
  const dashboard = sorted(s.dashboard.filter(active));
  const todayList = sorted(s.today.filter(active));
  const noise = sorted(s.noise, noiseFallback);
  const detour = sorted(s.detour.filter(active));
  // The to-do list opens with what was planned or started on an earlier day and not finished.
  // (A project or mission that is merely "in progress" isn't carried over: its open tasks are.)
  const carried = s.backlog
    .filter((t) => isCarried(t) && (!!t.missedOn || lowestIds.has(t.id)))
    .filter(visible)
    .sort(byCarried);
  const carriedIds = new Set(carried.map((t) => t.id));
  const backlog = sorted(s.backlog.filter((t) => !carriedIds.has(t.id)), backlogFallback);
  const syncDot = error ? "bg-danger" : saving ? "animate-pulse bg-warning" : age !== null && age < 10 ? "bg-success" : "bg-warning";
  const syncLabel = error ? "Sync error" : saving ? "Saving…" : age !== null && age < 10 ? "Live" : "Reconnecting";
  const todayWarn =
    s.today.length > TODAY_TARGET.max
      ? `Over ${TODAY_TARGET.max}: move some back`
      : s.today.length < TODAY_TARGET.min
        ? `Plan at least ${TODAY_TARGET.min}`
        : undefined;
  const startDay = () => {
    setPlanning(true);
    setView("plan");
  };
  const listView = view === "focus" || view === "plan" || view === "timeline" || view === "knowhow";
  const navigate: Navigate = (kind, filter) => {
    setView(kind);
    setDbJump({ kind, filter, at: Date.now() });
    window.scrollTo({ top: 0 });
  };
  const docked = calendarDocked && !phone;
  const phoneView = (v: View) => {
    setView(v);
    if (v !== "plan") setPlanning(false);
    setSearchOpen(false);
    setNotesOpen(false);
    window.scrollTo({ top: 0 });
  };

  return (
    <MCContext.Provider value={ctx}>
      {blockAsk && (
        <BlockPrompt
          dir={blockAsk.dir}
          names={blockAsk.ids.map((id) => tasks.find((t) => t.id === id)?.name ?? "task")}
          candidates={tasks
            .filter((t) => (t.board ?? "personal") === "personal" && !blockAsk.ids.includes(t.id))
            .map((t) => ({ id: t.id, name: t.name, hint: (t.parentId && tasks.find((p) => p.id === t.parentId)?.name) || t.level || undefined }))}
          onClose={() => setBlockAsk(null)}
          onSave={async (others) => {
            const a = blockAsk;
            setBlockAsk(null);
            if (!others.length) return;
            const r = await linkBlockers({ ...a, others });
            setLinkNote(r.ok ? `Linked ${r.value?.linked ?? 0} block${r.value?.linked === 1 ? "" : "s"}.` : `Couldn't link: ${r.error}`);
            setTimeout(() => setLinkNote(null), 4000);
          }}
        />
      )}
      {linkNote && (
        <div role="status" className="animate-pop fixed bottom-6 left-1/2 z-[60] -translate-x-1/2 rounded-full px-4 py-2 text-sm glass-strong">{linkNote}</div>
      )}
      {/* Left rail (notification bell) and its panel are part of the layout: the board makes room. */}
      {/* On a phone the bell moves into the top bar and opens as a drop-down instead. */}
      <div className="flex min-h-dvh">
      {!phone && (
        <>
          <Sidebar
            view={view}
            onView={(v) => {
              setView(v);
              if (v !== "plan") setPlanning(false);
              window.scrollTo({ top: 0 });
            }}
            badges={{ focus: { count: signalCount, tone: "signal" } }}
            notifications={{ count: reminders.due.length, open: notesOpen, setOpen: setNotesOpen }}
            onProfile={() => setProfileOpen(true)}
            compact={calendarDocked}
          />
          <NotificationPanel {...reminders} open={notesOpen} setOpen={setNotesOpen} />
        </>
      )}
      <main
        className={cx(
          "mx-auto w-full min-w-0 max-w-[1440px] flex-1 px-4",
          phone ? "space-y-3 pb-[calc(env(safe-area-inset-bottom)+100px)]" : "space-y-5 pb-24 pt-5 sm:px-6 lg:pt-8",
          !phone && notesOpen && "max-md:hidden",
        )}
      >
        {/* ---- Header ---- */}
        {phone ? (
          <>
            <PhoneTopBar
              view={view}
              date={new Date(`${today}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}
              doneToday={board!.doneToday.length}
              sync={{ label: syncLabel, dot: syncDot }}
              signal={signalCount}
              noise={noiseCount}
              searchable={view === "focus" || view === "timeline" || view === "knowhow"}
              searchOpen={searchOpen}
              onSearch={() => {
                if (searchOpen) setQuery("");
                setSearchOpen(!searchOpen);
              }}
              bell={{
                count: reminders.due.length,
                open: notesOpen,
                setOpen: setNotesOpen,
                list: <NotificationList {...reminders} />,
              }}
              onView={phoneView}
            />
            {searchOpen && (view === "focus" || view === "timeline" || view === "knowhow") && (
              <div className="relative">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
                <input
                  autoFocus
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search tasks"
                  aria-label="Search tasks"
                  enterKeyHint="search"
                  className="h-11 w-full rounded-full bg-white/5 pl-10 pr-4 text-[15px] text-ink placeholder:text-ink-3 ring-1 ring-white/12"
                />
              </div>
            )}
          </>
        ) : (
        <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <PageTitle
            view={view as NavView}
            sub={
              view === "focus" ? (
                <>
                  {new Date(`${today}T12:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}
                  {board!.doneToday.length > 0 && <span className="ml-2 text-success">· {board!.doneToday.length} done today</span>}
                </>
              ) : undefined
            }
          />

          <SignalMeter signal={signalCount} noise={noiseCount} />

          <div
            className="flex h-11 items-center gap-2 rounded-full px-3 text-xs font-medium text-ink-3 glass-chip"
            aria-live="polite"
            title={error ?? `Sync: ${syncLabel}`}
          >
            <span className={cx("size-2 rounded-full", syncDot)} />
            <span className="max-xl:sr-only">{syncLabel}</span>
          </div>

          <DayButton on={dayOn} onSignIn={startDay} onSignOut={() => setSigningOut(true)} />

          <button
            type="button"
            onClick={() => setCalendarDocked(!calendarDocked)}
            aria-pressed={calendarDocked}
            title={calendarDocked ? "Close the calendar panel" : "Open the calendar beside this view"}
            className={cx(
              "inline-flex h-11 items-center gap-2 rounded-full px-4 text-sm font-semibold transition-colors",
              calendarDocked ? "bg-primary/25 text-primary-hi ring-1 ring-primary/50" : "text-ink-2 glass-chip hover:text-ink",
            )}
          >
            {calendarDocked ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
            <span className="max-xl:sr-only">Calendar</span>
          </button>

          <div className="flex gap-2">
            <LiveButton live={live} />
            <button
              onClick={() => setAdding("voice")}
              aria-label="Add a task by voice (V)"
              title="Add by voice (V)"
              className="grid size-11 place-items-center rounded-full text-ink-2 glass-chip hover:text-ink"
            >
              <Mic className="size-5" />
            </button>
            <button
              onClick={() => setAdding("type")}
              className="inline-flex h-11 items-center gap-2 rounded-full bg-primary px-5 text-sm font-semibold text-white shadow-[0_8px_30px_-8px_rgb(24_86_255/0.9)] hover:bg-primary-hi"
              title="Add task (N)"
            >
              <Plus className="size-4" /> Add task
            </button>
          </div>
        </header>
        )}

        {/* ---- Pop-ups: one line, filed for you, lands in Noise (on a phone: the + button) ---- */}
        {!phone && <PopupBar />}

        {board?.warnings?.length ? (
          <div role="status" className="rounded-2xl px-4 py-3 text-sm text-ink-2 glass ring-1 ring-warning/40">
            {board.warnings.map((w) => (
              <p key={w}>
                <span className="font-semibold text-warning">Partly loaded:</span> {w}
              </p>
            ))}
          </div>
        ) : null}

        {/* ---- Views (on a phone: the tab bar at the bottom) ---- */}
        {phone && planning && view === "plan" && (
          <p className="flex items-center gap-1.5 rounded-2xl bg-primary/20 px-3 py-2 text-xs font-semibold text-primary-hi">
            <Sunrise className="size-3.5 shrink-0" /> Starting your day: pick from the recommendations, then Start my day
          </p>
        )}
        {!phone && planning && view === "plan" && (
          <p className="inline-flex items-center gap-1.5 rounded-full bg-primary/20 px-3 py-1.5 text-xs font-semibold text-primary-hi">
            <Sunrise className="size-3.5" /> Starting your day: pick from the recommendations, then Start my day
          </p>
        )}

        {/* ---- Filters (on a phone: Signal/Noise and a button that opens the rest in a sheet) ---- */}
        {listView && phone && (
          <PhoneFilterRow
            focus={isFocus}
            type={type}
            setType={setType}
            active={activeFilters - Number(type !== "all") - Number(!!query)}
            onOpen={() => setSheet("filters")}
          />
        )}
        {listView && !phone && (
        <>
        <div className="flex flex-wrap items-center gap-2.5 rounded-3xl p-2.5 glass">
          {isFocus && (
          <Segmented
            label="Signal or noise"
            value={type}
            onChange={setType}
            options={[
              { value: "all", label: "All" },
              { value: "signal", label: "Signal", dot: "#5b87ff" },
              { value: "noise", label: "Noise", dot: "#e89558" },
            ]}
          />
          )}
          <Segmented
            label="Task level"
            value={level}
            onChange={setLevel}
            options={[{ value: "all" as const, label: "All levels" }, ...LEVELS.map((l) => ({ value: l, label: `${LEVEL_LABELS[l]}s` }))]}
          />
          {(
            <button
              onClick={() => setHideDone((v) => !v)}
              aria-pressed={hideDone}
              className={cx(
                "inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors",
                hideDone ? "bg-primary/25 text-primary-hi ring-1 ring-primary/50" : "text-ink-3 glass-chip hover:text-ink",
              )}
              title={hideDone ? "Done tasks are hidden. Click to show them." : "Showing done tasks. Click to hide them."}
            >
              <CheckCheck className="size-3.5" /> Hide done
            </button>
          )}
          {isFocus && (
          <>
          <button
            onClick={() => setLowest((v) => !v)}
            aria-pressed={lowest}
            className={cx(
              "inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors",
              lowest ? "bg-primary/25 text-primary-hi ring-1 ring-primary/50" : "text-ink-3 glass-chip hover:text-ink",
            )}
            title="Only show tasks with no open sub-items"
          >
            <Layers className="size-3.5" /> Lowest level
          </button>
          <label className="inline-flex h-9 items-center gap-2 rounded-full pl-3.5 pr-1 text-xs font-semibold text-ink-3 glass-chip">
            Sort
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortKey)}
              className="h-7 rounded-full bg-transparent pr-2 text-ink"
            >
              <option value="flow">Flow order</option>
              <option value="priority">Priority</option>
              <option value="due">Due date</option>
              <option value="level">Level</option>
            </select>
          </label>
          </>
          )}
          {view !== "plan" && (
          <div className="relative ml-auto min-w-[180px] flex-1 sm:max-w-[260px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search"
              aria-label="Search tasks"
              className="h-9 w-full rounded-full bg-white/5 pl-9 pr-3 text-sm text-ink placeholder:text-ink-3 ring-1 ring-white/10"
            />
          </div>
          )}
          {usedDepts.length > 0 && (
            <div className="flex w-full flex-wrap gap-1.5 border-t border-white/8 pt-2.5" role="group" aria-label="Departments">
              <DeptToggle active={!depts.size} onClick={() => setDepts(new Set())} label="All departments" />
              {usedDepts.map((d) => (
                <DeptToggle
                  key={d.id}
                  active={depts.has(d.id)}
                  hue={deptHue(d.id)}
                  label={d.name}
                  count={d.count}
                  onClick={() =>
                    setDepts((prev) => {
                      const next = new Set(prev);
                      if (next.has(d.id)) next.delete(d.id);
                      else next.add(d.id);
                      return next;
                    })
                  }
                />
              ))}
            </div>
          )}
        </div>

        </>
        )}

        {view === "plan" && (
          <PlanView
            key={planning ? "signin" : "plan"}
            planning={planning}
            visible={treeVisible}
            showDone={!hideDone}
            onDone={() => {
              setPlanning(false);
              setView("focus");
            }}
          />
        )}
        {view === "timeline" && <TimelineView inDept={inDept} hideDone={hideDone} level={level} query={query} />}
        {view === "calendar" && <CalendarView />}
        {isDbView(view) && (
          <DatabaseView kind={view} calendarDocked={docked} onDockCalendar={() => setCalendarDocked(true)} jump={dbJump} navigate={navigate} />
        )}
        {view === "days" && <DaysView />}
        {view === "tokens" && <TokensView />}
        {view === "company" && <CompanyView />}
        {view === "worries" && <WorriesView />}
        {view === "knowhow" && <KnowHowView visible={visible} />}
        {view === "more" && (
          <MoreView
            dayOn={dayOn}
            onStartDay={startDay}
            onEndDay={() => setSigningOut(true)}
            doneCount={board!.doneToday.length}
            signalLeft={signalCount}
            noiseLeft={noiseCount}
            onView={phoneView}
            sync={{ label: syncLabel, dot: syncDot, detail: error ?? undefined }}
            live={live}
            onProfile={() => setProfileOpen(true)}
          />
        )}

        {view === "focus" && phone && (
          <PhoneFocus
            main={s.main}
            dashboard={dashboard}
            today={todayList}
            todayWarn={todayWarn}
            detour={detour}
            noise={noise}
            carried={carried}
            backlog={backlog}
            idleSignal={idleSignal}
            idleNoise={idleNoise}
            delegated={delegated}
            doneToday={
              hideDone
                ? null
                : board!.doneToday
                    .filter((d) => !query || d.name.toLowerCase().includes(query.toLowerCase()))
                    .map((d) => ({ id: d.id, name: d.name, signal: d.doneAs ? d.doneAs === "Signal" : !!d.focus && !d.noise }))
            }
            showSignal={showSignal}
            showNoise={showNoise}
            showBacklog={showBacklog}
            dayOn={dayOn}
            onStartDay={startDay}
          />
        )}

        {view === "focus" && !phone && (
        <>
        {/* ---- Board ---- */}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-12">
          <div className="min-w-0 space-y-5 xl:col-span-8">
            <MainCard task={s.main} onDropTask={(id) => {
              const t = tasks.find((x) => x.id === id);
              setDragId(null);
              if (t) apply(makeMain(tasks, t, today));
            }} />

            <IdleBoard signal={idleSignal} noise={idleNoise} delegated={delegated} showSignal={showSignal} showNoise={showNoise} />

            {showSignal && (
              <LaneSection
                lane="dashboard"
                itemCount={dashboard.length}
                icon={<Radio className="size-4" />}
                title="Next in line"
                subtitle="The task switch · work on these while Main is handed off"
                count={`${dashboard.length}`}
                tone="signal"
                onDrop={drop}
                dragging={!!dragId}
                empty="Drag tasks here, or plan more into Today."
              >
                <div className="grid gap-3 md:grid-cols-3">
                  {dashboard.map((t, i) => (
                    <TaskCard key={t.id} task={t} index={i} onDragStart={setDragId} />
                  ))}
                </div>
              </LaneSection>
            )}

            {showSignal && (
              <LaneSection
                lane="today"
                itemCount={todayList.length}
                icon={<ListTodo className="size-4" />}
                title="Today"
                subtitle="Planned for today · feeds the task switch"
                count={`${s.today.length}`}
                warn={todayWarn}
                tone="signal"
                onDrop={drop}
                dragging={!!dragId}
                empty="Nothing planned. Drag tasks from the to-do list."
              >
                <div className="grid gap-2.5 md:grid-cols-2">
                  {todayList.map((t, i) => (
                    <TaskCard key={t.id} task={t} index={i} onDragStart={setDragId} dense />
                  ))}
                </div>
              </LaneSection>
            )}

            {showBacklog && (
              <LaneSection
                lane="backlog"
                itemCount={backlog.length + carried.length}
                icon={<ListTodo className="size-4" />}
                title="To-do list"
                subtitle="Everything else, waiting to be planned"
                count={`${s.backlog.length}`}
                tone="neutral"
                onDrop={drop}
                dragging={!!dragId}
                empty="All clear."
              >
                {carried.length > 0 && (
                  <section aria-label="Carried over" className="mb-4 rounded-2xl bg-warning/[0.05] p-3 ring-1 ring-warning/25">
                    <h3 className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-warning">
                      <History className="size-3.5" aria-hidden />
                      Carried over
                      <span className="font-mono font-normal text-ink-3">{carried.length}</span>
                    </h3>
                    <p className="mb-2.5 mt-0.5 text-xs text-ink-3">
                      Planned or started on an earlier day and not finished. Left idle comes first.
                    </p>
                    <div className="scroll-thin grid max-h-[46vh] gap-2.5 overflow-y-auto pr-1 md:grid-cols-2">
                      {carried.map((t, i) => (
                        <TaskCard key={t.id} task={t} index={i} onDragStart={setDragId} dense />
                      ))}
                    </div>
                  </section>
                )}
                <Backlog tasks={backlog} grouped={sort === "flow" && !depts.size} onDragStart={setDragId} />
              </LaneSection>
            )}
          </div>

          <div className="min-w-0 space-y-5 xl:col-span-4">
            {showNoise && detour.length > 0 && (
              <LaneSection
                lane="detour"
                itemCount={detour.length}
                icon={<Flame className="size-4" />}
                title="Working on noise"
                subtitle="Not signal. You chose this over what you should be working on."
                count={`${detour.length}`}
                tone="noise"
                strong
                onDrop={drop}
                dragging={!!dragId}
                empty="Nothing here."
              >
                <div className="space-y-2.5">
                  {detour.map((t, i) => (
                    <TaskCard key={t.id} task={t} index={i} onDragStart={setDragId} dense />
                  ))}
                </div>
              </LaneSection>
            )}

            {showNoise && (
              <LaneSection
                lane="noise"
                itemCount={noise.length}
                icon={<Waves className="size-4" />}
                title="Noise that came up"
                subtitle="Unplanned: pop-ups and close due dates. Work on it as noise, or send it to signal."
                count={`${s.noise.length}`}
                tone="noise"
                onDrop={drop}
                dragging={!!dragId}
                empty="No noise. Nice."
              >
                <div className="space-y-2.5">
                  {noise.map((t, i) => (
                    <TaskCard key={t.id} task={t} index={i} onDragStart={setDragId} dense />
                  ))}
                </div>
              </LaneSection>
            )}

            {!hideDone && (
              <section aria-label="Done today" className="rounded-[26px] p-4 glass sm:p-5">
                <header className="mb-3 flex items-center gap-2">
                  <CheckCheck className="size-4 text-success" />
                  <h2 className="text-sm font-bold uppercase tracking-[0.12em] text-ink-2">Done today</h2>
                  <span className="ml-auto font-mono text-xs text-ink-3">{board!.doneToday.length}</span>
                </header>
                {board!.doneToday.length === 0 ? (
                  <p className="text-sm text-ink-3">Nothing finished yet today.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {board!.doneToday
                      .filter((d) => !query || d.name.toLowerCase().includes(query.toLowerCase()))
                      .map((d) => {
                        const signal = d.doneAs ? d.doneAs === "Signal" : !!d.focus && !d.noise;
                        return (
                          <li key={d.id} className="flex items-center gap-2 rounded-xl px-2.5 py-2 text-sm glass-chip">
                            <span className={cx("size-2 shrink-0 rounded-full", signal ? "bg-chart-signal" : "bg-chart-noise")} />
                            <span className="min-w-0 flex-1 truncate text-ink-2 line-through decoration-ink-3/60">{d.name}</span>
                            <span className="text-[11px] font-semibold text-ink-3">{signal ? "Signal" : "Noise"}</span>
                          </li>
                        );
                      })}
                  </ul>
                )}
              </section>
            )}


          </div>
        </div>
        </>
        )}
      </main>
      {docked && (
        <aside aria-label="Calendar" className="sticky top-0 h-dvh w-[min(42vw,560px)] shrink-0 overflow-y-auto border-l border-white/8 bg-black/25 px-4 pb-10 pt-5 scroll-thin lg:pt-8">
          <div className="mb-3 flex items-center gap-2">
            <CalendarClock className="size-4 text-primary-hi" />
            <h2 className="text-sm font-bold uppercase tracking-[0.12em] text-ink-2">Calendar</h2>
            <button
              type="button"
              onClick={() => setCalendarDocked(false)}
              aria-label="Close the calendar panel"
              className="ml-auto grid size-8 place-items-center rounded-full text-ink-3 hover:bg-white/10 hover:text-ink"
            >
              <PanelRightClose className="size-4" />
            </button>
          </div>
          <CalendarView docked />
        </aside>
      )}
      </div>

      {/* ---- Overlays ---- */}
      {/* Toasts sit at the bottom on wide screens; on a phone they drop from the top, over the top bar. */}
      <div
        className={cx(
          "fixed mx-auto flex max-w-md flex-col gap-2",
          phone ? "inset-x-3 top-[calc(env(safe-area-inset-top)+8px)] z-[45]" : "inset-x-4 bottom-4 z-40",
        )}
        aria-live="assertive"
      >
        <DayWatch paused={signingOut} saving={saving} fresh={!error && age !== null && age < 10} onEndDay={() => setSigningOut(true)} />
        <ReminderToasts {...reminders} ms={phone ? PHONE_TOAST_MS : undefined} />
        {saveError && (
          <div role="alert" className="animate-pop flex items-center gap-3 rounded-2xl p-3.5 glass-float ring-1 ring-danger/40">
            <p className="flex-1 text-sm text-ink">{saveError}</p>
            <button onClick={clearSaveError} className="text-xs font-semibold text-ink-2 hover:text-ink">
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* GPT Live sits in the corner on wide screens, and just above the tab bar on a phone. */}
      {phone ? (
        <div className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+84px)] z-40 mx-auto max-w-md">
          <LiveDock live={live} />
        </div>
      ) : (
        <div className="fixed bottom-4 right-4 z-40 w-[23rem]">
          <LiveDock live={live} />
        </div>
      )}

      {phone && <TabBar view={view} onView={phoneView} onAdd={() => setSheet("add")} />}
      {profileOpen && (
        <ProfileSheet
          onClose={() => {
            setProfileOpen(false);
            if (window.location.search.includes("profile")) window.history.replaceState(null, "", window.location.pathname);
          }}
        />
      )}
      {phone && sheet === "add" && (
        <AddSheet
          live={live}
          onClose={() => setSheet(null)}
          onTask={() => {
            setSheet(null);
            setAdding("type");
          }}
        />
      )}
      {phone && sheet === "filters" && (
        <FilterSheet
          focus={isFocus}
          level={level}
          setLevel={setLevel}
          hideDone={hideDone}
          setHideDone={setHideDone}
          lowest={lowest}
          setLowest={setLowest}
          sort={sort}
          setSort={setSort}
          depts={depts}
          setDepts={setDepts}
          usedDepts={usedDepts}
          onReset={() => {
            setLevel("all");
            setHideDone(true);
            setLowest(false);
            setSort("flow");
            setDepts(new Set());
          }}
          onClose={() => setSheet(null)}
        />
      )}

      {detailsTask && <DetailsDrawer task={detailsTask} onClose={() => setDetailsId(null)} />}
      {signingOut && <SignOutDialog onClose={() => setSigningOut(false)} />}
      {adding && <QuickAdd onClose={() => setAdding(null)} startListening={adding === "voice"} />}
    </MCContext.Provider>
  );
}

// ---- Pieces ------------------------------------------------------------------------------
/** The page's name and what it's for, so every view says where you are. */
function PageTitle({ view, sub }: { view: NavView; sub?: ReactNode }) {
  const m = VIEW_META[view] ?? VIEW_META.focus;
  return (
    <div className="mr-auto flex min-w-0 items-center gap-3">
      <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-white/[0.07] text-primary-hi ring-1 ring-white/10">
        <m.icon className="size-5" />
      </span>
      <div className="min-w-0">
        <h1 className="text-xl font-bold leading-tight tracking-tight">{m.label}</h1>
        <p className="truncate text-sm text-ink-3">{sub ?? m.hint}</p>
      </div>
    </div>
  );
}

function SignalMeter({ signal, noise }: { signal: number; noise: number }) {
  const total = signal + noise || 1;
  const pct = Math.round((signal / total) * 100);
  return (
    <div className="flex items-center gap-3 rounded-full px-4 py-2 glass-chip" title="Planned work vs unplanned noise">
      <div className="text-right leading-tight">
        <div className="text-xs font-semibold text-signal">Signal {signal}</div>
        <div className="text-xs font-semibold text-noise">Noise {noise}</div>
      </div>
      <div className="h-8 w-1.5 overflow-hidden rounded-full bg-noise/60" aria-hidden>
        <div className="w-full rounded-full bg-signal" style={{ height: `${pct}%` }} />
      </div>
      <span className="font-mono text-lg font-bold tabular-nums text-ink">{pct}%</span>
    </div>
  );
}

function DeptToggle({
  active,
  onClick,
  label,
  hue,
  count,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  hue?: number;
  count?: number;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cx(
        "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold transition-colors",
        active ? "bg-white/15 text-ink ring-1 ring-white/25" : "text-ink-3 hover:bg-white/8 hover:text-ink",
      )}
    >
      {hue !== undefined && <span className="size-2 rounded-full" style={{ background: `hsl(${hue} 85% 65%)` }} />}
      <span className="max-w-[12rem] truncate">{label}</span>
      {count !== undefined && <span className="font-mono text-[10px] text-ink-3">{count}</span>}
    </button>
  );
}

function LaneSection({
  lane,
  icon,
  title,
  subtitle,
  count,
  warn,
  tone,
  children,
  onDrop,
  dragging,
  empty,
  itemCount,
  strong = false,
}: {
  itemCount: number;
  strong?: boolean; // louder tint and outline (Working on noise)
  lane: Lane;
  icon: ReactNode;
  title: string;
  subtitle: string;
  count: string;
  warn?: string;
  tone: "signal" | "noise" | "neutral";
  children: ReactNode;
  onDrop: (lane: Lane, beforeId: string | null, draggedId: string | null) => void;
  dragging: boolean;
  empty: string;
}) {
  const [over, setOver] = useState(false);
  const hasItems = itemCount > 0;
  const toneCls = {
    signal: "text-signal",
    noise: "text-noise",
    neutral: "text-ink-3",
  }[tone];
  return (
    <section
      aria-label={title}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const card = (e.target as HTMLElement).closest<HTMLElement>("[data-task-id]");
        const dragged = e.dataTransfer.getData("text/plain") || null;
        const before = card?.dataset.taskId ?? null;
        onDrop(lane, before === dragged ? null : before, dragged);
      }}
      className={cx(
        "relative rounded-[26px] p-4 sm:p-5 glass transition-shadow focus-within:z-20",
        tone === "noise" && (strong ? "border-noise/45! bg-noise/[0.07]!" : "bg-noise/[0.035]"),
        over && dragging && "ring-2 ring-primary-hi/70",
      )}
    >
      <div className="mb-3.5 flex items-start justify-between gap-3">
        <div>
          <h2 className={cx("flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em]", toneCls)}>
            {icon}
            {title}
            <span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[11px] tracking-normal text-ink-2">{count}</span>
          </h2>
          <p className="mt-1 text-xs text-ink-3">{subtitle}</p>
        </div>
        {warn && <span className="rounded-full bg-warning/15 px-2.5 py-1 text-[11px] font-semibold text-warning">{warn}</span>}
      </div>
      {hasItems ? children : null}
      {!hasItems && (
        <div className={cx("rounded-2xl border border-dashed px-4 py-6 text-center text-sm", over ? "border-primary-hi text-ink-2" : "border-white/12 text-ink-3")}>
          {empty}
        </div>
      )}
    </section>
  );
}

function Backlog({ tasks, grouped, onDragStart }: { tasks: Task[]; grouped: boolean; onDragStart: (id: string) => void }) {
  const { deptName } = useMC();
  if (!grouped) {
    return (
      <div className="scroll-thin grid max-h-[70vh] gap-2.5 overflow-y-auto pr-1 md:grid-cols-2">
        {tasks.map((t, i) => (
          <TaskCard key={t.id} task={t} index={i} onDragStart={onDragStart} dense />
        ))}
      </div>
    );
  }
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const key = t.departmentIds[0] ?? "";
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  return (
    <div className="scroll-thin max-h-[70vh] space-y-4 overflow-y-auto pr-1">
      {[...groups].map(([dept, list]) => (
        <div key={dept || "none"} className="space-y-2">
          <div className="flex items-center gap-2">
            {dept ? <DeptChip id={dept} name={deptName(dept)} /> : <span className="text-xs text-ink-3">No department</span>}
            <span className="font-mono text-[11px] text-ink-3">{list.length}</span>
          </div>
          <div className="grid gap-2.5 md:grid-cols-2">
            {list.map((t, i) => (
              <TaskCard key={t.id} task={t} index={i} onDragStart={onDragStart} dense />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}


function DayButton({ on, onSignIn, onSignOut }: { on: boolean; onSignIn: () => void; onSignOut: () => void }) {
  if (on)
    return (
      <button
        onClick={onSignOut}
        className="inline-flex h-11 items-center gap-2 rounded-full px-4 text-sm font-semibold text-ink glass-chip hover:bg-white/12"
        title="Log the day and clear Main, Task switch, Today and Idle. The to-do list stays."
      >
        <Sunset className="size-4 text-noise" /> End your day
      </button>
    );
  return (
    <button
      onClick={onSignIn}
      className="inline-flex h-11 items-center gap-2 rounded-full bg-success/90 px-4 text-sm font-semibold text-[#04210f] shadow-[0_8px_30px_-8px_rgb(7_202_107/0.8)] hover:bg-success"
      title="Nothing is in Main, Today or Idle. Get recommendations and pick today's tasks."
    >
      <Sunrise className="size-4" /> Start your day
    </button>
  );
}
