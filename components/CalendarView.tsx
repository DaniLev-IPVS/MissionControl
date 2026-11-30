"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CalendarDays,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  Clock,
  Link2,
  Loader2,
  Pin,
  PinOff,
  Settings2,
  Sparkles,
  Trash2,
  Unlink,
  Wand2,
} from "lucide-react";
import {
  acceptEstimates,
  createBlock,
  deleteBlock,
  disconnectGoogle,
  estimateMissing,
  moveSlot,
  pinSlot,
  runSchedule,
  saveSettings,
  updateBlock,
  type ActionResult,
  type BlockInput,
} from "@/app/schedule-actions";
import type { EstimateSuggestion } from "@/lib/estimate";
import { useNow } from "@/lib/hooks";
import { BLOCK_KIND_LABELS, BLOCK_KINDS, dayInZone, shiftDay, weekdayOf, WEEKDAYS, zonedInstant, type DayHours, type SchedulerSettings } from "@/lib/schedule";
import type { ScheduleSummary, WeekBlock, WeekData, WeekSlot, WeekTask } from "@/lib/scheduler";
import type { Span } from "@/lib/spans";
import { done } from "@/lib/flow";
import { useLiveScreen } from "@/lib/liveScreen";
import { BlockPlanButton } from "./BlockPlan";
import { cx, deptHue, Modal, Switch, useMC } from "./ui";

// The Calendar view: the week the scheduler planned. Busy time from Google (grey), focus blocks
// (tinted bands that only matching tasks may use), and task slots (department color, at-risk
// marker, pin). "Plan my calendar" re-plans; slots dragged in Google come back pinned.

const HOUR_PX = 48;
const FLASH_COOKIE = "mc_google_flash";

// ---- Time helpers (in the scheduler's time zone, not the browser's) -----------------------------------

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions) {
  const key = tz + JSON.stringify(opts);
  let f = fmtCache.get(key);
  if (!f) fmtCache.set(key, (f = new Intl.DateTimeFormat(undefined, { timeZone: tz, ...opts })));
  return f;
}
const fmtTime = (iso: string | number, tz: string) => fmt(tz, { hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const fmtDayLabel = (day: string, opts: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(undefined, { timeZone: "UTC", ...opts }).format(new Date(`${day}T12:00:00Z`));
function hhmmIn(iso: string, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return `${p.hour}:${p.minute}`;
}
const lenMin = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);
export function fmtLen(m: number) {
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}
const mondayOf = (day: string) => shiftDay(day, -((weekdayOf(day) + 6) % 7));

/** Where an interval sits inside one day column, in minutes from midnight; null when it's not on that day. */
function onDay(start: string, end: string, day: string, tz: string) {
  const ds = zonedInstant(day, "00:00", tz);
  const de = zonedInstant(shiftDay(day, 1), "00:00", tz);
  const s = Math.max(Date.parse(start), ds);
  const e = Math.min(Date.parse(end), de);
  return e > s ? { top: (s - ds) / 60000, bottom: (e - ds) / 60000 } : null;
}

type Placed<T> = { item: T; top: number; bottom: number; lane: number; lanes: number };
/** Side-by-side lanes for items that overlap (a pinned task over a meeting, say). */
function layLanes<T>(items: { item: T; top: number; bottom: number }[]): Placed<T>[] {
  const sorted = [...items].sort((a, b) => a.top - b.top || b.bottom - a.bottom);
  const out: Placed<T>[] = [];
  let cluster: Placed<T>[] = [];
  let clusterEnd = -1;
  let laneEnds: number[] = [];
  const close = () => {
    for (const p of cluster) p.lanes = laneEnds.length;
    cluster = [];
    laneEnds = [];
  };
  for (const it of sorted) {
    if (it.top >= clusterEnd) close();
    let lane = laneEnds.findIndex((e) => e <= it.top);
    if (lane === -1) lane = laneEnds.push(it.bottom) - 1;
    else laneEnds[lane] = it.bottom;
    const p = { ...it, lane, lanes: 1 };
    cluster.push(p);
    out.push(p);
    clusterEnd = Math.max(clusterEnd, it.bottom);
  }
  close();
  return out;
}

function summaryText(s: ScheduleSummary | undefined) {
  if (!s) return "Saved.";
  const parts = [`Planned ${s.planned} slot${s.planned === 1 ? "" : "s"}`];
  if (s.atRisk.length) parts.push(`${s.atRisk.length} at risk`);
  const noLen = s.unscheduled.filter((u) => u.reason === "no-length").length;
  if (noLen) parts.push(`${noLen} without a length`);
  if (s.google.pulled?.moved) parts.push(`${s.google.pulled.moved} moved in Google, now pinned`);
  if (s.warnings.length) parts.push(s.warnings[0]);
  return parts.join(" · ");
}

type Note = { text: string; tone: "ok" | "error" };

// ---- The view -------------------------------------------------------------------------------------------

/** One numbered first step on the empty calendar. */
function Step({
  n, done, title, text, action,
}: { n: number; done: boolean; title: string; text: string; action?: { label: string; onClick?: () => void; href?: string; primary?: boolean } }) {
  const cls = cx(
    "mt-3 inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold",
    action?.primary ? "bg-primary text-white hover:bg-primary/90" : "text-ink-2 glass-chip hover:text-ink",
  );
  return (
    <div className={cx("flex flex-col rounded-[22px] p-4 glass", done && "opacity-70")}>
      <div className="flex items-center gap-2.5">
        <span className={cx("grid size-7 shrink-0 place-items-center rounded-full text-xs font-bold", done ? "bg-success/20 text-success" : "bg-white/10 text-ink-2")}>
          {done ? <Check className="size-3.5" strokeWidth={3} /> : n}
        </span>
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      <p className="mt-2 flex-1 text-[13px] text-ink-3">{text}</p>
      {action && (action.href ? <a href={action.href} className={cls}>{action.label}</a> : <button type="button" onClick={action.onClick} className={cls}>{action.label}</button>)}
    </div>
  );
}

/** `docked`: shown in the side panel next to a database, so one day at a time on an hour grid. */
export function CalendarView({ docked = false }: { docked?: boolean } = {}) {
  const { board, today, taskById, openDetails, tasks, apply } = useMC();
  const [start, setStart] = useState(() => mondayOf(today));
  const [data, setData] = useState<WeekData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "block"; block: WeekBlock | null; day: string }
    | { kind: "slot"; slot: WeekSlot }
    | { kind: "estimate" }
    | { kind: "settings" }
    | { kind: "setup" }
  >(null);
  const [phoneDay, setPhoneDay] = useState(today);
  const scroller = useRef<HTMLDivElement>(null);
  const now = useNow();

  const load = useCallback(
    () =>
      fetch(`/api/schedule?start=${start}`, { cache: "no-store" })
        .then((r) => r.json())
        .then((d) => {
          if (d.error) setError(d.error);
          else {
            setData(d as WeekData);
            setError(null);
          }
        })
        .catch((e) => setError(String(e))),
    [start],
  );

  // GPT Live or Claude Code re-planned or changed the calendar: show it right away.
  const calendarSeq = useLiveScreen((s) => s.calendarSeq);
  useEffect(() => {
    load();
    const id = setInterval(load, 30000);
    return () => clearInterval(id);
  }, [load]);
  useEffect(() => {
    if (calendarSeq) void load();
  }, [calendarSeq, load]);

  // Back from Google's consent screen: say how it went (once).
  useEffect(() => {
    const raw = document.cookie.split("; ").find((c) => c.startsWith(`${FLASH_COOKIE}=`));
    if (!raw) return;
    document.cookie = `${FLASH_COOKIE}=; path=/; max-age=0`;
    let flash: { google?: string; reason?: string } = {};
    try {
      flash = JSON.parse(decodeURIComponent(raw.slice(FLASH_COOKIE.length + 1)));
    } catch {
      return;
    }
    const t = setTimeout(() => {
      if (flash.google === "connected") setNote({ tone: "ok", text: "Google Calendar connected. Planning your week into the “Mission Control” calendar…" });
      else if (flash.google === "missing-env") setDialog({ kind: "setup" });
      else if (flash.google === "error") setNote({ tone: "error", text: `Google wasn't connected: ${flash.reason ?? "unknown error"}` });
    }, 0);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), note.tone === "error" ? 9000 : 6000);
    return () => clearTimeout(t);
  }, [note]);

  const tz = data?.timeZone ?? "America/Toronto";
  const settings = data?.settings;

  // Scroll the grid to the start of the working day when the week (or the hours) change.
  const firstHour = useMemo(() => {
    const starts = (settings?.hours ?? []).filter((h): h is NonNullable<DayHours> => !!h).map((h) => Number(h.start.slice(0, 2)));
    return starts.length ? Math.max(0, Math.min(...starts) - 1) : 8;
  }, [settings]);
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = firstHour * HOUR_PX;
  }, [firstHour, start, data === null]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(name: string, fn: () => Promise<ActionResult>, success?: (r: ActionResult & { ok: true }) => string) {
    setBusy(name);
    try {
      const res = await fn();
      if (!res.ok) setNote({ tone: "error", text: res.error });
      else setNote({ tone: "ok", text: success ? success(res) : summaryText(res.summary) });
      await load();
      return res.ok;
    } finally {
      setBusy(null);
    }
  }

  const deptOf = (taskId: string) => taskById(taskId)?.departmentIds[0] ?? null;
  const deptName = (id: string) => board.departments.find((d) => d.id === id)?.name ?? "Department";
  // A slot's box: ticks the task off the board's way (sub-items too), or reopens a finished one.
  const isDone = (taskId: string) => !taskById(taskId);
  const toggleDone = async (s: WeekSlot) => {
    const t = taskById(s.taskId);
    const ok = t
      ? await apply(done(tasks, t, today))
      : await apply({ changes: [{ id: s.taskId, patch: { status: "To Start", doneAt: null, doneAs: null } }], creates: [] });
    if (ok) setNote({ tone: "ok", text: t ? `Done: ${s.taskName}` : `Reopened: ${s.taskName}` });
    void load();
  };

  if (error && !data) return <div className="rounded-3xl p-5 text-sm text-danger-hi glass">Couldn&apos;t load the calendar: {error}</div>;
  if (!data) return <div className="rounded-3xl p-5 text-sm text-ink-3 glass">Loading the calendar…</div>;

  const days = data.days;
  const thisWeek = days.includes(today);
  const shownDay = days.includes(phoneDay) ? phoneDay : thisWeek ? today : days[0];
  const g = data.google;
  const blockLabel = (b: WeekBlock) =>
    b.label || (b.departmentIds.length ? b.departmentIds.map(deptName).join(", ") : b.knowHowOnly ? "Know-how" : "Focus block");

  return (
    <div className="space-y-5">
      {/* ---- Controls */}
      <section className="flex flex-wrap items-center gap-2 rounded-[26px] p-3 glass" aria-label="Calendar controls">
        <div className="flex items-center gap-1">
          <button onClick={() => setStart(shiftDay(start, -7))} aria-label="Previous week" className="rounded-full p-2 text-ink-2 hover:bg-white/10 hover:text-ink">
            <ChevronLeft className="size-4" />
          </button>
          <button
            onClick={() => {
              setStart(mondayOf(today));
              setPhoneDay(today);
            }}
            disabled={thisWeek}
            className="rounded-full px-3 py-1.5 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50"
          >
            Today
          </button>
          <button onClick={() => setStart(shiftDay(start, 7))} aria-label="Next week" className="rounded-full p-2 text-ink-2 hover:bg-white/10 hover:text-ink">
            <ChevronRight className="size-4" />
          </button>
          <h2 className="ml-1 text-sm font-semibold">
            {fmtDayLabel(days[0], { month: "short", day: "numeric" })} – {fmtDayLabel(days[6], { month: "short", day: "numeric" })}
          </h2>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            onClick={() => act("plan", runSchedule)}
            disabled={!!busy || !data.database}
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-xs font-semibold text-white shadow-[0_8px_24px_-8px_rgb(24_86_255/0.8)] hover:bg-primary/90 disabled:opacity-50"
          >
            {busy === "plan" ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
            Plan my calendar
          </button>
          <button
            onClick={() => setDialog({ kind: "block", block: null, day: thisWeek ? today : days[0] })}
            disabled={!data.database}
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50"
          >
            <CalendarPlus className="size-3.5" /> Add block
          </button>
          <BlockPlanButton
            onSaved={() => void load()}
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50"
          />
          <button
            onClick={() => setDialog({ kind: "estimate" })}
            disabled={!data.noLength.length}
            title={data.noLength.length ? undefined : "Every task has a length"}
            className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50"
          >
            <Sparkles className="size-3.5 text-known" /> Fill missing lengths
            {data.noLength.length > 0 && <span className="rounded-full bg-white/10 px-1.5 font-mono text-[10px]">{data.noLength.length}</span>}
          </button>
          {g.connected ? (
            <button
              onClick={() => {
                if (window.confirm("Disconnect Google Calendar?\n\nThe “Mission Control” calendar and its events stay in Google; they just stop updating."))
                  act("google", disconnectGoogle, () => "Google Calendar disconnected.");
              }}
              disabled={!!busy}
              title="Connected to Google Calendar. Click to disconnect."
              className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-success glass-chip hover:text-ink"
            >
              <Unlink className="size-3.5" /> Google connected
            </button>
          ) : g.configured ? (
            <a href="/api/google/connect" className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-ink-2 glass-chip hover:text-ink">
              <Link2 className="size-3.5" /> Connect Google
            </a>
          ) : (
            <button onClick={() => setDialog({ kind: "setup" })} className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-ink-3 glass-chip hover:text-ink">
              <Link2 className="size-3.5" /> Connect Google
            </button>
          )}
          <button onClick={() => setDialog({ kind: "settings" })} aria-label="Scheduler settings" className="grid size-9 place-items-center rounded-full text-ink-2 glass-chip hover:text-ink">
            <Settings2 className="size-4" />
          </button>
        </div>
      </section>

      {(note || g.lastError || data.warnings.length > 0) && (
        <div className="space-y-2" aria-live="polite">
          {note && (
            <p className={cx("rounded-2xl px-4 py-2.5 text-sm glass", note.tone === "error" ? "text-danger-hi" : "text-ink-2")}>{note.text}</p>
          )}
          {!g.connected && g.lastError && <p className="rounded-2xl px-4 py-2.5 text-sm text-warning glass">{g.lastError}</p>}
          {data.warnings.map((w) => (
            <p key={w} className="rounded-2xl px-4 py-2.5 text-sm text-warning glass">{w}</p>
          ))}
        </div>
      )}

      {/* ---- First steps, until the first plan lands */}
      {data.database && !data.lastPlanAt && data.slots.length === 0 && (
        <section aria-label="Get started" className={cx("grid gap-3", !docked && "md:grid-cols-3")}>
          <Step
            n={1}
            done={data.noLength.length === 0}
            title="Give tasks a length"
            text={data.noLength.length ? `${data.noLength.length} open task${data.noLength.length === 1 ? " has" : "s have"} no length, so they can't be planned.` : "Every open task has a length."}
            action={data.noLength.length > 0 ? { label: "Fill with AI", onClick: () => setDialog({ kind: "estimate" }) } : undefined}
          />
          <Step
            n={2}
            done={g.connected}
            title="Connect Google Calendar"
            text={g.connected ? "Your busy times are read, and the plan goes into a “Mission Control” calendar." : "Optional: plans around your meetings and puts the plan in your calendar."}
            action={g.connected ? undefined : g.configured ? { label: "Connect", href: "/api/google/connect" } : { label: "How to set up", onClick: () => setDialog({ kind: "setup" }) }}
          />
          <Step
            n={3}
            done={false}
            title="Plan your week"
            text="Fills your working hours, most urgent first. Add a block to keep time for one kind of work."
            action={{ label: busy === "plan" ? "Planning…" : "Plan my calendar", onClick: () => act("plan", runSchedule), primary: true }}
          />
        </section>
      )}

      {/* ---- Week grid (640px and up) */}
      {docked && (
        <section className="space-y-3" aria-label="Day">
          <div className="scroll-thin -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="tablist" aria-label="Day">
            {days.map((d) => (
              <button
                key={d}
                role="tab"
                aria-selected={d === shownDay}
                onClick={() => setPhoneDay(d)}
                className={cx("flex min-w-11 flex-1 flex-col items-center rounded-2xl px-2 py-1.5 text-xs", d === shownDay ? "bg-white/14 text-ink" : "text-ink-3 glass-chip")}
              >
                <span className="text-[10px] font-semibold uppercase">{fmtDayLabel(d, { weekday: "short" })}</span>
                <span className={cx("text-sm font-semibold", d === today && "text-primary-hi")}>{Number(d.slice(8))}</span>
              </button>
            ))}
          </div>
          <SpanLane spans={data.spans} days={[shownDay]} today={today} onOpen={openDetails} deptHueOf={(t) => (t.departmentIds[0] ? deptHue(t.departmentIds[0]) : 265)} />
          <div className="overflow-hidden rounded-[22px] glass">
            <div ref={scroller} className="scroll-thin relative max-h-[calc(100dvh-20rem)] overflow-y-auto">
              <div className="grid grid-cols-[3.25rem_minmax(0,1fr)]" style={{ height: 24 * HOUR_PX }}>
                <div className="relative">
                  {Array.from({ length: 24 }, (_, h) => (
                    <span key={h} className="absolute right-2 -translate-y-1/2 font-mono text-[10px] text-ink-3" style={{ top: h * HOUR_PX }}>
                      {h === 0 ? "" : fmtTime(zonedInstant(shownDay, `${String(h).padStart(2, "0")}:00`, tz), tz).replace(":00", "")}
                    </span>
                  ))}
                </div>
                <DayColumn
                  day={shownDay}
                  data={data}
                  tz={tz}
                  now={now}
                  deptOf={deptOf}
                  blockLabel={blockLabel}
                  busyAction={busy}
                  onBlock={(b) => setDialog({ kind: "block", block: b, day: shownDay })}
                  onSlot={(sl) => setDialog({ kind: "slot", slot: sl })}
                  onPin={(sl) => act(`pin-${sl.id}`, () => pinSlot(sl.id, !sl.pinned), () => (sl.pinned ? "Unpinned: the planner may move it again." : "Pinned where it is."))}
                  isDone={isDone}
                  onDone={toggleDone}
                />
              </div>
            </div>
          </div>
        </section>
      )}

      <section className={cx("hidden overflow-hidden rounded-[26px] glass", !docked && "sm:block")} aria-label="Week">
        <div className="grid grid-cols-[3.25rem_repeat(7,minmax(0,1fr))] border-b border-white/8">
          <div />
          {days.map((d) => {
            const off = !settings?.hours[weekdayOf(d)];
            return (
              <div key={d} className={cx("px-2 py-2.5 text-center", off && "opacity-60")}>
                <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-ink-3">{fmtDayLabel(d, { weekday: "short" })}</p>
                <p className={cx("mx-auto mt-0.5 grid size-7 place-items-center rounded-full text-sm font-semibold", d === today ? "bg-primary text-white" : "text-ink")}>
                  {Number(d.slice(8))}
                </p>
              </div>
            );
          })}
        </div>
        <SpanLane spans={data.spans} days={days} today={today} onOpen={openDetails} deptHueOf={(t) => (t.departmentIds[0] ? deptHue(t.departmentIds[0]) : 265)} week />
        <div ref={docked ? undefined : scroller} className="scroll-thin relative max-h-[min(70dvh,720px)] overflow-y-auto">
          <div className="grid grid-cols-[3.25rem_repeat(7,minmax(0,1fr))]" style={{ height: 24 * HOUR_PX }}>
            <div className="relative">
              {Array.from({ length: 24 }, (_, h) => (
                <span key={h} className="absolute right-2 -translate-y-1/2 font-mono text-[10px] text-ink-3" style={{ top: h * HOUR_PX }}>
                  {h === 0 ? "" : fmtTime(zonedInstant(days[0], `${String(h).padStart(2, "0")}:00`, tz), tz).replace(":00", "")}
                </span>
              ))}
            </div>
            {days.map((d) => (
              <DayColumn
                key={d}
                day={d}
                data={data}
                tz={tz}
                now={now}
                deptOf={deptOf}
                blockLabel={blockLabel}
                busyAction={busy}
                onBlock={(b) => setDialog({ kind: "block", block: b, day: d })}
                onSlot={(s) => setDialog({ kind: "slot", slot: s })}
                onPin={(s) => act(`pin-${s.id}`, () => pinSlot(s.id, !s.pinned), () => (s.pinned ? "Unpinned: the planner may move it again." : "Pinned where it is."))}
                isDone={isDone}
                onDone={toggleDone}
              />
            ))}
          </div>
        </div>
      </section>

      {/* ---- Day by day (phones) */}
      <section className={cx("space-y-3 sm:hidden", docked && "hidden")} aria-label="Day by day">
        <div className="scroll-thin -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1" role="tablist" aria-label="Day">
          {days.map((d) => (
            <button
              key={d}
              role="tab"
              aria-selected={d === shownDay}
              onClick={() => setPhoneDay(d)}
              className={cx(
                "flex min-w-12 flex-col items-center rounded-2xl px-2.5 py-1.5 text-xs",
                d === shownDay ? "bg-white/14 text-ink" : "text-ink-3 glass-chip",
              )}
            >
              <span className="text-[10px] font-semibold uppercase">{fmtDayLabel(d, { weekday: "short" })}</span>
              <span className={cx("text-sm font-semibold", d === today && "text-primary-hi")}>{Number(d.slice(8))}</span>
            </button>
          ))}
        </div>
        <SpanLane spans={data.spans} days={[shownDay]} today={today} onOpen={openDetails} deptHueOf={(t) => (t.departmentIds[0] ? deptHue(t.departmentIds[0]) : 265)} />
        <DayList
          day={shownDay}
          data={data}
          tz={tz}
          deptOf={deptOf}
          blockLabel={blockLabel}
          onBlock={(b) => setDialog({ kind: "block", block: b, day: shownDay })}
          onSlot={(s) => setDialog({ kind: "slot", slot: s })}
          isDone={isDone}
          onDone={toggleDone}
        />
      </section>

      {/* ---- Lists */}
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="rounded-[26px] p-5 glass" aria-label="At risk">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em] text-ink-2">
            <AlertTriangle className="size-4 text-warning" /> At risk
            <span className="font-mono text-xs font-normal text-ink-3">{data.atRisk.length}</span>
          </h3>
          {data.atRisk.length ? (
            <ul className="space-y-1.5">
              {data.atRisk.map((a) => (
                <TaskRow key={a.taskId} task={a.task} onOpen={() => openDetails(a.taskId)}>
                  <span className="text-warning">
                    {a.beforeDueMin ? `${fmtLen(a.beforeDueMin)} of ${fmtLen(a.neededMin)} fit` : `none of ${fmtLen(a.neededMin)} fits`} before {fmtTime(a.deadline, tz)}{" "}
                    {fmtDayLabel(dayInZone(Date.parse(a.deadline) - 1, tz), { month: "short", day: "numeric" })}
                    {a.lateMin ? ` · ${fmtLen(a.lateMin)} planned late` : ""}
                    {a.unplacedMin ? ` · ${fmtLen(a.unplacedMin)} not planned` : ""}
                  </span>
                </TaskRow>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-ink-3">{data.lastPlanAt ? "Everything with a due date fits before it." : "Plan your calendar to see what's at risk."}</p>
          )}
        </section>

        <section className="rounded-[26px] p-5 glass" aria-label="Unscheduled">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em] text-ink-2">
              <Clock className="size-4 text-ink-3" /> Unscheduled
              <span className="font-mono text-xs font-normal text-ink-3">{data.noLength.length + data.noRoom.length}</span>
            </h3>
            {data.noLength.length > 0 && (
              <button onClick={() => setDialog({ kind: "estimate" })} className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold text-known glass-chip">
                <Sparkles className="size-3" /> Fill with AI
              </button>
            )}
          </div>
          {data.noRoom.length > 0 && (
            <>
              <p className="mb-1.5 text-xs text-ink-3">No room in the next {settings?.horizonDays} days</p>
              <ul className="mb-4 space-y-1.5">
                {data.noRoom.map((u) => (
                  <TaskRow key={u.taskId} task={u.task} onOpen={() => openDetails(u.taskId)}>
                    <span className="text-ink-3">{fmtLen(u.unplacedMin ?? 0)} didn&apos;t fit</span>
                  </TaskRow>
                ))}
              </ul>
            </>
          )}
          {data.noLength.length ? (
            <>
              <p className="mb-1.5 text-xs text-ink-3">No length yet, so they can&apos;t be planned</p>
              <ul className="scroll-thin max-h-72 space-y-1.5 overflow-y-auto">
                {data.noLength.map((t) => (
                  <TaskRow key={t.id} task={t} onOpen={() => openDetails(t.id)} />
                ))}
              </ul>
            </>
          ) : (
            !data.noRoom.length && <p className="text-sm text-ink-3">Every task has a length and a place.</p>
          )}
        </section>
      </div>

      {/* ---- Dialogs */}
      {dialog?.kind === "block" && (
        <BlockDialog
          block={dialog.block}
          day={dialog.day}
          tz={tz}
          departments={board.departments}
          onClose={() => setDialog(null)}
          onSave={async (input) => {
            const ok = await act("block", () => (dialog.block ? updateBlock(dialog.block.id, input) : createBlock(input)));
            if (ok) setDialog(null);
          }}
          onDelete={
            dialog.block
              ? async () => {
                  const ok = await act("block", () => deleteBlock(dialog.block!.id));
                  if (ok) setDialog(null);
                }
              : undefined
          }
          saving={busy === "block"}
        />
      )}
      {dialog?.kind === "slot" && (
        <SlotDialog
          slot={dialog.slot}
          tz={tz}
          saving={busy === "slot"}
          onClose={() => setDialog(null)}
          onOpenTask={() => {
            openDetails(dialog.slot.taskId);
            setDialog(null);
          }}
          onPin={async () => {
            const s = dialog.slot;
            if (await act("slot", () => pinSlot(s.id, !s.pinned), () => (s.pinned ? "Unpinned." : "Pinned where it is."))) setDialog(null);
          }}
          onMove={async (from, to) => {
            if (await act("slot", () => moveSlot(dialog.slot.id, from, to), (r) => `Moved and pinned. ${summaryText(r.summary)}`)) setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "estimate" && <EstimateDialog onClose={() => setDialog(null)} onSaved={(text) => { setNote({ tone: "ok", text }); load(); }} />}
      {dialog?.kind === "settings" && settings && (
        <SettingsDialog
          settings={settings}
          saving={busy === "settings"}
          onClose={() => setDialog(null)}
          onSave={async (s) => {
            if (await act("settings", () => saveSettings(s), (r) => `Settings saved. ${summaryText(r.summary)}`)) setDialog(null);
          }}
        />
      )}
      {dialog?.kind === "setup" && <SetupDialog missing={g.missingEnv} onClose={() => setDialog(null)} />}
    </div>
  );
}

// ---- One day column of the week grid ---------------------------------------------------------------------

function DayColumn({
  day,
  data,
  tz,
  now,
  deptOf,
  blockLabel,
  busyAction,
  onBlock,
  onSlot,
  onPin,
  isDone,
  onDone,
}: {
  day: string;
  data: WeekData;
  tz: string;
  now: number;
  deptOf: (taskId: string) => string | null;
  blockLabel: (b: WeekBlock) => string;
  busyAction: string | null;
  onBlock: (b: WeekBlock) => void;
  onSlot: (s: WeekSlot) => void;
  onPin: (s: WeekSlot) => void;
  isDone: (taskId: string) => boolean;
  onDone: (s: WeekSlot) => void;
}) {
  const hours = data.settings.hours[weekdayOf(day)];
  const work = hours ? { top: Number(hours.start.slice(0, 2)) * 60 + Number(hours.start.slice(3)), bottom: Number(hours.end.slice(0, 2)) * 60 + Number(hours.end.slice(3)) } : null;
  const blocks = data.blocks.map((b) => ({ b, at: onDay(b.start, b.end, day, tz) })).filter((x) => x.at);
  type Item = { kind: "busy"; start: string; end: string } | { kind: "slot"; slot: WeekSlot };
  const items = layLanes<Item>([
    ...data.busy.flatMap((b) => {
      const at = onDay(b.start, b.end, day, tz);
      return at ? [{ item: { kind: "busy" as const, start: b.start, end: b.end }, ...at }] : [];
    }),
    ...data.slots.flatMap((s) => {
      const at = onDay(s.start, s.end, day, tz);
      return at ? [{ item: { kind: "slot" as const, slot: s }, ...at }] : [];
    }),
  ]);
  const nowAt = now ? onDay(new Date(now).toISOString(), new Date(now + 60000).toISOString(), day, tz) : null;
  const px = (m: number) => (m / 60) * HOUR_PX;

  return (
    <div className="relative border-l border-white/6">
      {/* hour lines + working hours */}
      {Array.from({ length: 24 }, (_, h) => (
        <div key={h} className="absolute inset-x-0 border-t border-white/[0.05]" style={{ top: h * HOUR_PX }} aria-hidden />
      ))}
      {work && <div className="absolute inset-x-0 bg-white/[0.035]" style={{ top: px(work.top), height: px(work.bottom - work.top) }} aria-hidden />}

      {/* blocks: tinted bands under everything */}
      {blocks.map(({ b, at }) => {
        const hue = b.departmentIds[0] ? deptHue(b.departmentIds[0]) : null;
        const color = hue === null ? ({ known: "247 195 60", priority: "255 99 99", unknown: "255 150 70", free: "160 160 175", area: "91 135 255" }[b.kind] ?? "91 135 255") : null;
        const bg = hue !== null ? `hsl(${hue} 85% 60% / 0.12)` : `rgb(${color} / 0.12)`;
        const edge = hue !== null ? `hsl(${hue} 85% 65% / 0.55)` : `rgb(${color} / 0.55)`;
        const r = b.report;
        return (
          <button
            key={b.id}
            onClick={() => onBlock(b)}
            className="absolute inset-x-0.5 overflow-hidden rounded-lg border-l-2 px-1.5 pt-0.5 text-left"
            style={{ top: px(at!.top), height: px(at!.bottom - at!.top), background: bg, borderColor: edge }}
            title={`${blockLabel(b)} · ${fmtTime(b.start, tz)}–${fmtTime(b.end, tz)}${r ? ` · ${fmtLen(r.freeMin)} free` : ""}`}
          >
            <span className="block truncate text-[10px] font-semibold uppercase tracking-wide text-ink-2">{blockLabel(b)}</span>
            {r && (
              <span className={cx("block truncate text-[10px]", r.overflowTaskIds.length ? "text-warning" : "text-ink-3")}>
                {fmtLen(r.freeMin)} free{r.overflowTaskIds.length ? ` · ${r.overflowTaskIds.length} didn't fit` : ""}
              </span>
            )}
          </button>
        );
      })}

      {/* busy events and task slots */}
      {items.map((p) => {
        const style = {
          top: px(p.top) + 1,
          height: Math.max(px(p.bottom - p.top) - 2, 14),
          left: `calc(${(p.lane / p.lanes) * 100}% + 3px)`,
          width: `calc(${100 / p.lanes}% - 6px)`,
        };
        if (p.item.kind === "busy")
          return (
            <div
              key={`busy-${p.item.start}-${p.top}`}
              className="absolute overflow-hidden rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-ink-3 ring-1 ring-white/10 [background-image:repeating-linear-gradient(135deg,transparent_0_6px,rgb(255_255_255/0.04)_6px_12px)]"
              style={style}
              title={`Busy · ${fmtTime(p.item.start, tz)}–${fmtTime(p.item.end, tz)}`}
            >
              Busy
            </div>
          );
        const s = p.item.slot;
        const dept = deptOf(s.taskId);
        const hue = dept ? deptHue(dept) : 220;
        const len = lenMin(s.start, s.end);
        const short = p.bottom - p.top < 40;
        return (
          <div
            key={s.id}
            data-task-id={s.taskId}
            className={cx(
              "group absolute overflow-hidden rounded-md border-l-[3px] text-left shadow-[0_6px_16px_-8px_rgb(0_0_0/0.8)]",
              s.inProgress && "ring-1 ring-primary-hi/70",
              Date.parse(s.end) < now && "opacity-50",
            )}
            style={{ ...style, background: `hsl(${hue} 45% 22% / 0.92)`, borderColor: `hsl(${hue} 85% 65%)` }}
          >
            <DoneBox done={isDone(s.taskId)} name={s.taskName} onClick={() => onDone(s)} className="absolute left-1 top-1" />
            <button onClick={() => onSlot(s)} className={cx("block size-full py-0.5 pl-6 pr-6 text-left", isDone(s.taskId) && "line-through decoration-ink-3")} title={`${s.taskName} · ${fmtTime(s.start, tz)}–${fmtTime(s.end, tz)} · ${fmtLen(len)}`}>
              <span className={cx("flex items-start gap-1 text-[11px] font-semibold leading-tight text-ink", short ? "truncate" : "line-clamp-2")}>
                {s.atRisk && <AlertTriangle className="mt-px size-3 shrink-0 text-warning" aria-label="At risk" />}
                <span className={short ? "truncate" : ""}>{s.taskName}</span>
              </span>
              {!short && <span className="block text-[10px] text-ink-2">{fmtTime(s.start, tz)} · {fmtLen(len)}</span>}
            </button>
            <button
              onClick={() => onPin(s)}
              disabled={busyAction === `pin-${s.id}`}
              aria-label={s.pinned ? `Unpin ${s.taskName}` : `Pin ${s.taskName}`}
              title={s.pinned ? "Pinned: the planner won't move it. Click to unpin." : "Pin it here"}
              className={cx(
                "absolute right-0.5 top-0.5 grid size-5 place-items-center rounded",
                s.pinned ? "text-primary-hi" : "text-ink-3 opacity-0 hover:text-ink group-hover:opacity-100 focus-visible:opacity-100",
              )}
            >
              {s.pinned ? <Pin className="size-3" fill="currentColor" /> : <Pin className="size-3" />}
            </button>
          </div>
        );
      })}

      {nowAt && (
        <div className="pointer-events-none absolute inset-x-0 z-10 flex items-center" style={{ top: px(nowAt.top) }} aria-hidden>
          <span className="-ml-1 size-2 rounded-full bg-danger-hi" />
          <span className="h-px flex-1 bg-danger-hi" />
        </div>
      )}
    </div>
  );
}

// ---- One day as a list (phones) ------------------------------------------------------------------------------

function DayList({
  day,
  data,
  tz,
  deptOf,
  blockLabel,
  onBlock,
  onSlot,
  isDone,
  onDone,
}: {
  day: string;
  data: WeekData;
  tz: string;
  deptOf: (taskId: string) => string | null;
  blockLabel: (b: WeekBlock) => string;
  onBlock: (b: WeekBlock) => void;
  onSlot: (s: WeekSlot) => void;
  isDone: (taskId: string) => boolean;
  onDone: (s: WeekSlot) => void;
}) {
  type Row = { at: number; key: string; node: React.ReactNode };
  const rows: Row[] = [];
  for (const b of data.blocks) {
    if (!onDay(b.start, b.end, day, tz)) continue;
    const r = b.report;
    rows.push({
      at: Date.parse(b.start) - 1, // a block heads the tasks inside it
      key: `b-${b.id}`,
      node: (
        <button onClick={() => onBlock(b)} className="flex w-full items-center gap-3 rounded-2xl border border-dashed border-white/15 px-3 py-2.5 text-left">
          <span className="w-16 shrink-0 font-mono text-[11px] text-ink-3">{fmtTime(b.start, tz)}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-ink-2">{blockLabel(b)}</span>
            <span className={cx("block text-xs", r?.overflowTaskIds.length ? "text-warning" : "text-ink-3")}>
              Block until {fmtTime(b.end, tz)}
              {r ? ` · ${fmtLen(r.freeMin)} free` : ""}
              {r?.overflowTaskIds.length ? ` · ${r.overflowTaskIds.length} didn't fit` : ""}
            </span>
          </span>
        </button>
      ),
    });
  }
  for (const b of data.busy) {
    if (!onDay(b.start, b.end, day, tz)) continue;
    rows.push({
      at: Date.parse(b.start),
      key: `busy-${b.start}`,
      node: (
        <div className="flex items-center gap-3 rounded-2xl bg-white/5 px-3 py-2.5 text-sm text-ink-3">
          <span className="w-16 shrink-0 font-mono text-[11px]">{fmtTime(b.start, tz)}</span>
          Busy until {fmtTime(b.end, tz)}
        </div>
      ),
    });
  }
  for (const s of data.slots) {
    if (!onDay(s.start, s.end, day, tz)) continue;
    const dept = deptOf(s.taskId);
    const hue = dept ? deptHue(dept) : 220;
    rows.push({
      at: Date.parse(s.start),
      key: `s-${s.id}`,
      node: (
        <div className="flex items-center gap-2">
        <DoneBox done={isDone(s.taskId)} name={s.taskName} onClick={() => onDone(s)} big />
        <button
          onClick={() => onSlot(s)}
          data-task-id={s.taskId}
          className={cx("flex min-w-0 flex-1 items-center gap-3 rounded-2xl border-l-[3px] px-3 py-2.5 text-left glass", s.inProgress && "ring-1 ring-primary-hi/60", isDone(s.taskId) && "opacity-60")}
          style={{ borderLeftColor: `hsl(${hue} 85% 65%)` }}
        >
          <span className="w-16 shrink-0 font-mono text-[11px] text-ink-3">{fmtTime(s.start, tz)}</span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-sm font-semibold text-ink">
              {s.atRisk && <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-label="At risk" />}
              <span className="truncate">{s.taskName}</span>
            </span>
            <span className="block text-xs text-ink-3">{fmtLen(lenMin(s.start, s.end))}</span>
          </span>
          {s.pinned && <Pin className="size-3.5 shrink-0 text-primary-hi" fill="currentColor" aria-label="Pinned" />}
        </button>
        </div>
      ),
    });
  }
  rows.sort((a, b) => a.at - b.at);
  if (!rows.length)
    return (
      <p className="rounded-3xl p-5 text-sm text-ink-3 glass">
        {data.settings.hours[weekdayOf(day)] ? "Nothing planned this day yet." : "Day off. Nothing planned."}
      </p>
    );
  return <ul className="space-y-2">{rows.map((r) => <li key={r.key}>{r.node}</li>)}</ul>;
}

// ---- Small pieces ---------------------------------------------------------------------------------------------

/** A task's done box on the calendar. */
function DoneBox({ done: isDone, name, onClick, className, big = false }: { done: boolean; name: string; onClick: () => void; className?: string; big?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={isDone}
      aria-label={isDone ? `Reopen ${name}` : `Mark ${name} done`}
      title={isDone ? "Done. Click to reopen." : "Mark done"}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cx(
        "z-[1] grid shrink-0 place-items-center rounded-[5px] ring-1 transition-colors",
        big ? "size-5" : "size-4",
        isDone ? "bg-success text-[#04210f] ring-success" : "bg-black/20 ring-white/40 hover:ring-success",
        className,
      )}
    >
      {isDone && <Check className={big ? "size-3.5" : "size-3"} strokeWidth={3} />}
    </button>
  );
}

const LANE_KEY = "mc.calendar.lane";

/**
 * Missions (over days) and projects (over weeks) above the hours: tasks sit inside a day, the
 * work they belong to spans it. Drag the bottom edge to give it more or less room.
 */
function SpanLane({
  spans,
  days,
  today,
  onOpen,
  deptHueOf,
  week = false,
}: {
  spans: Span[];
  days: string[];
  today: string;
  onOpen: (id: string) => void;
  deptHueOf: (s: Span) => number;
  week?: boolean;
}) {
  const [height, setHeight] = useState(76);
  useEffect(() => {
    const t = setTimeout(() => {
      const v = Number(localStorage.getItem(LANE_KEY));
      if (v >= 24 && v <= 360) setHeight(v);
    }, 0);
    return () => clearTimeout(t);
  }, []);
  const first = days[0];
  const last = days[days.length - 1];
  const shown = spans.filter((s) => s.end >= first && s.start <= last);
  if (!shown.length) return null;

  const drag = (e: React.PointerEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = height;
    let h = h0;
    const move = (ev: PointerEvent) => {
      h = Math.max(24, Math.min(360, h0 + ev.clientY - y0));
      setHeight(h);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      localStorage.setItem(LANE_KEY, String(Math.round(h)));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // Rows: projects first (thin), then missions, packed so bars don't overlap.
  const pack = (list: Span[]) => {
    const rows: string[] = [];
    return list
      .sort((a, b) => a.start.localeCompare(b.start) || b.end.localeCompare(a.end))
      .map((s) => {
        let r = rows.findIndex((end) => end < s.start);
        if (r < 0) r = rows.push(s.end) - 1;
        else rows[r] = s.end;
        return { s, r };
      });
  };
  const projects = pack(shown.filter((s) => s.level === "project"));
  const missions = pack(shown.filter((s) => s.level === "mission"));
  const pRows = projects.reduce((a, x) => Math.max(a, x.r + 1), 0);
  const fmtH = (m: number) => (m < 60 ? `${m}m` : `${Math.round((m / 60) * 10) / 10}h`);
  const dayCount = (s: Span) => Math.round((Date.parse(`${s.end}T12:00:00Z`) - Date.parse(`${s.start}T12:00:00Z`)) / 864e5) + 1;
  const dayN = (s: Span) => Math.round((Date.parse(`${(days.includes(today) ? today : first)}T12:00:00Z`) - Date.parse(`${s.start}T12:00:00Z`)) / 864e5) + 1;

  const bar = ({ s, r }: { s: Span; r: number }) => {
    const hue = deptHueOf(s);
    const si = Math.max(0, days.indexOf(s.start < first ? first : s.start));
    const ei = days.indexOf(s.end > last ? last : s.end);
    const isProject = s.level === "project";
    const title = `${isProject ? "Project" : "Mission"}: ${s.name} · ${s.start === s.end ? s.start : `${s.start} → ${s.end}`} · ${fmtH(s.minutes)} of work left`;
    return (
      <button
        key={s.id}
        type="button"
        onClick={() => onOpen(s.id)}
        title={title}
        className={cx(
          "flex min-w-0 items-center gap-1.5 overflow-hidden text-left",
          isProject ? "h-[18px] rounded px-1.5 text-[10px] font-semibold uppercase tracking-wide text-ink-2" : "h-6 rounded-md border-l-[3px] px-1.5 text-[11.5px] font-semibold text-ink",
          s.start < first && "rounded-l-none",
          s.end > last && "rounded-r-none",
        )}
        style={{
          gridColumn: week ? `${si + 2} / ${ei + 3}` : "2 / 3",
          gridRow: isProject ? r + 1 : pRows + r + 1,
          background: isProject ? `hsl(${hue} 60% 55% / 0.16)` : `hsl(${hue} 45% 24% / 0.95)`,
          borderColor: `hsl(${hue} 85% 65%)`,
        }}
      >
        <span className="truncate">{s.name}</span>
        {!isProject && (
          <span className="shrink-0 font-normal text-[10px] text-ink-3">
            {fmtH(s.minutes)}
            {!week && dayCount(s) > 1 ? ` · day ${Math.max(1, Math.min(dayCount(s), dayN(s)))} of ${dayCount(s)}` : ""}
          </span>
        )}
      </button>
    );
  };

  return (
    <div className={cx(!week && "overflow-hidden rounded-[22px] glass", week && "border-b border-white/8")}>
      <div className="scroll-thin overflow-y-auto" style={{ height }}>
        <div
          className="grid gap-x-1 gap-y-1 py-1.5 pr-1.5"
          style={{ gridTemplateColumns: week ? "3.25rem repeat(7, minmax(0, 1fr))" : "3.25rem minmax(0, 1fr)", gridAutoRows: "min-content" }}
        >
          <span className="col-start-1 row-start-1 self-center pr-2 text-right text-[9.5px] font-semibold uppercase tracking-wide text-ink-3">
            {pRows ? "Projects" : "Missions"}
          </span>
          {pRows > 0 && missions.length > 0 && (
            <span className="col-start-1 self-center pr-2 text-right text-[9.5px] font-semibold uppercase tracking-wide text-ink-3" style={{ gridRow: pRows + 1 }}>
              Missions
            </span>
          )}
          {projects.map(bar)}
          {missions.map(bar)}
        </div>
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Drag to resize the missions row"
        title="Drag to give missions more or less room"
        onPointerDown={drag}
        className="flex h-2.5 cursor-row-resize touch-none items-center justify-center border-t border-white/6 hover:bg-white/5"
      >
        <span className="h-0.5 w-8 rounded-full bg-white/20" />
      </div>
    </div>
  );
}

function TaskRow({ task, onOpen, children }: { task: WeekTask | null; onOpen: () => void; children?: React.ReactNode }) {
  if (!task) return null;
  const hue = task.departmentIds[0] ? deptHue(task.departmentIds[0]) : null;
  return (
    <li>
      <button onClick={onOpen} className="flex w-full items-start gap-2.5 rounded-xl px-2 py-1.5 text-left hover:bg-white/5">
        <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: hue === null ? "rgb(255 255 255 / 0.3)" : `hsl(${hue} 85% 65%)` }} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm text-ink">{task.name}</span>
          <span className="block text-xs text-ink-3">
            {[task.priority, task.due ? `due ${fmtDayLabel(task.due.slice(0, 10), { month: "short", day: "numeric" })}` : null, task.estMin ? fmtLen(task.estMin) : null, task.board === "influity" ? "Influity" : null]
              .filter(Boolean)
              .join(" · ")}
            {children && <> {task.priority || task.due || task.estMin ? "· " : ""}{children}</>}
          </span>
        </span>
      </button>
    </li>
  );
}

const field = "h-9 w-full min-w-0 rounded-xl bg-white/5 px-3 text-sm text-ink ring-1 ring-white/10 [color-scheme:dark] focus:ring-primary-hi/60";
const label = "mb-1 block text-xs font-semibold text-ink-3";
const primaryBtn = "inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-sm font-semibold text-white hover:bg-primary/90 disabled:opacity-50";
const ghostBtn = "inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-sm font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50";

function BlockDialog({
  block,
  day,
  tz,
  departments,
  saving,
  onClose,
  onSave,
  onDelete,
}: {
  block: WeekBlock | null;
  day: string;
  tz: string;
  departments: { id: string; name: string }[];
  saving: boolean;
  onClose: () => void;
  onSave: (b: BlockInput) => void;
  onDelete?: () => void;
}) {
  const { tasks } = useMC();
  const projects = tasks.filter((t) => t.level === "project" && t.board !== "influity");
  const [form, setForm] = useState<BlockInput>(() =>
    block
      ? {
          day: dayInZone(Date.parse(block.start), tz),
          start: hhmmIn(block.start, tz),
          end: hhmmIn(block.end, tz) === "00:00" ? "24:00" : hhmmIn(block.end, tz),
          label: block.label,
          departmentIds: block.departmentIds,
          taskIds: block.taskIds,
          knowHowOnly: block.knowHowOnly,
          kind: block.kind,
        }
      : { day, start: "09:00", end: "11:00", label: "", departmentIds: [], taskIds: [], knowHowOnly: false, kind: "area" },
  );
  const set = (p: Partial<BlockInput>) => setForm((f) => ({ ...f, ...p }));
  const toggleDept = (id: string) =>
    set({ departmentIds: form.departmentIds.includes(id) ? form.departmentIds.filter((d) => d !== id) : [...form.departmentIds, id] });
  const kind = form.kind ?? (form.knowHowOnly ? "known" : "area");
  const any = kind === "free" || (kind === "area" && !form.departmentIds.length && !form.taskIds?.length);
  const toggleProject = (id: string) => set({ taskIds: form.taskIds?.includes(id) ? form.taskIds.filter((x) => x !== id) : [...(form.taskIds ?? []), id] });
  return (
    <Modal title={block ? "Edit block" : "Add a block"} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ ...form, end: form.end === "00:00" ? "24:00" : form.end });
        }}
      >
        <div>
          <label className={label} htmlFor="blk-label">Label</label>
          <input id="blk-label" data-autofocus value={form.label} maxLength={80} onChange={(e) => set({ label: e.target.value })} placeholder="Marketing deep work" className={field} />
        </div>
        <div className="grid grid-cols-[1.4fr_1fr_1fr] gap-2">
          <div>
            <label className={label} htmlFor="blk-day">Day</label>
            <input id="blk-day" type="date" required value={form.day} onChange={(e) => set({ day: e.target.value })} className={field} />
          </div>
          <div>
            <label className={label} htmlFor="blk-start">From</label>
            <input id="blk-start" type="time" required step={300} value={form.start} onChange={(e) => set({ start: e.target.value })} className={field} />
          </div>
          <div>
            <label className={label} htmlFor="blk-end">To</label>
            <input id="blk-end" type="time" required step={300} value={form.end === "24:00" ? "00:00" : form.end} onChange={(e) => set({ end: e.target.value })} className={field} />
          </div>
        </div>
        <div>
          <p className={label}>What it&apos;s for</p>
          <div className="flex flex-wrap gap-1.5">
            {BLOCK_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                aria-pressed={kind === k}
                onClick={() => set({ kind: k, knowHowOnly: k === "known", ...(k === "area" ? {} : { taskIds: [] }) })}
                className={cx("rounded-full px-2.5 py-1 text-xs font-semibold", kind === k ? "bg-primary text-white" : "text-ink-3 glass-chip hover:text-ink")}
              >
                {BLOCK_KIND_LABELS[k]}
              </button>
            ))}
          </div>
        </div>
        {kind === "area" && projects.length > 0 && (
          <div>
            <p className={label}>Projects</p>
            <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
              {projects.map((p) => {
                const on = !!form.taskIds?.includes(p.id);
                return (
                  <button key={p.id} type="button" aria-pressed={on} onClick={() => toggleProject(p.id)}
                    className={cx("rounded-full px-2.5 py-1 text-xs font-medium", on ? "bg-level-project/25 text-ink ring-1 ring-level-project/60" : "text-ink-3 glass-chip hover:text-ink")}>
                    {p.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {kind !== "free" && kind !== "priority" && (
        <div>
          <p className={label}>{kind === "area" ? "Departments" : "Only in these departments (optional)"}</p>
          <div className="flex flex-wrap gap-1.5">
            {departments.map((d) => {
              const on = form.departmentIds.includes(d.id);
              return (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleDept(d.id)}
                  className={cx("inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", on ? "bg-white/15 text-ink ring-1 ring-white/25" : "text-ink-3 glass-chip hover:text-ink")}
                >
                  <span className="size-1.5 rounded-full" style={{ background: `hsl(${deptHue(d.id)} 85% 65%)` }} />
                  {d.name}
                </button>
              );
            })}
          </div>
        </div>
        )}
        <p className="text-xs text-ink-3">
          {any
            ? "No filter: any task may use this time."
            : "Only matching tasks are planned in this block; everything else stays out of it."}{" "}
          Times are in {tz.replace("_", " ")}.
        </p>
        <div className="flex items-center justify-between gap-2 pt-1">
          {onDelete ? (
            <button
              type="button"
              disabled={saving}
              onClick={() => window.confirm("Delete this block? Its tasks will be re-planned.") && onDelete()}
              className="inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-sm font-semibold text-danger-hi hover:bg-danger/10 disabled:opacity-50"
            >
              <Trash2 className="size-4" /> Delete
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className={ghostBtn}>Cancel</button>
            <button type="submit" disabled={saving} className={primaryBtn}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {block ? "Save" : "Add block"}
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function SlotDialog({
  slot,
  tz,
  saving,
  onClose,
  onOpenTask,
  onPin,
  onMove,
}: {
  slot: WeekSlot;
  tz: string;
  saving: boolean;
  onClose: () => void;
  onOpenTask: () => void;
  onPin: () => void;
  onMove: (start: string, end: string) => void;
}) {
  const [day, setDay] = useState(() => dayInZone(Date.parse(slot.start), tz));
  const [time, setTime] = useState(() => hhmmIn(slot.start, tz));
  const len = lenMin(slot.start, slot.end);
  const moved = day !== dayInZone(Date.parse(slot.start), tz) || time !== hhmmIn(slot.start, tz);
  return (
    <Modal title={slot.taskName} onClose={onClose}>
      <div className="space-y-4">
        <p className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
          <CalendarDays className="size-4 text-ink-3" />
          {fmtDayLabel(dayInZone(Date.parse(slot.start), tz), { weekday: "long", month: "short", day: "numeric" })}, {fmtTime(slot.start, tz)}–{fmtTime(slot.end, tz)} · {fmtLen(len)}
          {slot.atRisk && <span className="inline-flex items-center gap-1 text-warning"><AlertTriangle className="size-3.5" /> at risk</span>}
          {slot.inProgress && <span className="text-primary-hi">· in progress</span>}
        </p>
        <div>
          <p className={label}>Move to</p>
          <div className="grid grid-cols-[1.4fr_1fr] gap-2">
            <input type="date" aria-label="Day" value={day} onChange={(e) => setDay(e.target.value)} className={field} />
            <input type="time" aria-label="Start time" step={300} value={time} onChange={(e) => setTime(e.target.value)} className={field} />
          </div>
          <p className="mt-1.5 text-xs text-ink-3">A moved slot is pinned: the planner works around it. Dragging it in Google Calendar does the same.</p>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button type="button" onClick={onOpenTask} className={ghostBtn}>Open task</button>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={onPin} disabled={saving} className={ghostBtn}>
              {slot.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              {slot.pinned ? "Unpin" : "Pin here"}
            </button>
            <button
              type="button"
              disabled={saving || !moved || !day || !time}
              onClick={() => {
                const s = zonedInstant(day, time, tz);
                onMove(new Date(s).toISOString(), new Date(s + len * 60000).toISOString());
              }}
              className={primaryBtn}
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              Move
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function EstimateDialog({ onClose, onSaved }: { onClose: () => void; onSaved: (text: string) => void }) {
  const [rows, setRows] = useState<(EstimateSuggestion & { keep: boolean })[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    estimateMissing().then((res) => {
      if (!alive) return;
      setRows(res.suggestions.map((s) => ({ ...s, keep: s.savable })));
      setMessage(res.message ?? null);
    });
    return () => {
      alive = false;
    };
  }, []);

  const chosen = (rows ?? []).filter((r) => r.keep && r.savable);
  return (
    <Modal title="Fill missing lengths with AI" onClose={onClose} wide>
      {!rows ? (
        <p className="flex items-center gap-2 text-sm text-ink-3"><Loader2 className="size-4 animate-spin" /> Estimating from the lengths you&apos;ve set before…</p>
      ) : (
        <div className="space-y-3">
          {message && <p className="text-sm text-ink-3">{message}</p>}
          {rows.length > 0 && (
            <ul className="scroll-thin max-h-[55dvh] space-y-1.5 overflow-y-auto pr-1">
              {rows.map((r, i) => (
                <li key={r.taskId} className={cx("flex items-start gap-3 rounded-2xl px-3 py-2.5 glass-chip", !r.savable && "opacity-60")}>
                  <input
                    type="checkbox"
                    checked={r.keep && r.savable}
                    disabled={!r.savable}
                    onChange={(e) => setRows((rs) => rs!.map((x, j) => (j === i ? { ...x, keep: e.target.checked } : x)))}
                    aria-label={`Use the length for ${r.name}`}
                    className="mt-1 size-4 accent-[var(--color-primary)]"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm text-ink">{r.name}</span>
                    <span className="block text-xs text-ink-3">{r.savable ? r.reason : "Influity task: set its length in Notion."}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <input
                      type="number"
                      min={5}
                      max={480}
                      step={5}
                      value={r.minutes}
                      disabled={!r.savable}
                      onChange={(e) => setRows((rs) => rs!.map((x, j) => (j === i ? { ...x, minutes: Number(e.target.value) } : x)))}
                      aria-label={`Minutes for ${r.name}`}
                      className="h-8 w-16 rounded-lg bg-white/5 px-2 text-right font-mono text-sm text-ink ring-1 ring-white/10"
                    />
                    <span className="text-xs text-ink-3">min</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className={ghostBtn}>Cancel</button>
            <button
              type="button"
              disabled={saving || !chosen.length || chosen.some((r) => !(r.minutes >= 5 && r.minutes <= 480))}
              onClick={async () => {
                setSaving(true);
                const res = await acceptEstimates(chosen.map((r) => ({ taskId: r.taskId, minutes: r.minutes })));
                setSaving(false);
                if (!res.ok) return setMessage(res.error);
                onSaved(`Saved ${res.saved.length} length${res.saved.length === 1 ? "" : "s"} and re-planned.${res.skipped.length ? ` ${res.skipped.length} skipped (Influity).` : ""}`);
                onClose();
              }}
              className={primaryBtn}
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              Save {chosen.length || ""} length{chosen.length === 1 ? "" : "s"}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function SettingsDialog({
  settings,
  saving,
  onClose,
  onSave,
}: {
  settings: SchedulerSettings;
  saving: boolean;
  onClose: () => void;
  onSave: (s: SchedulerSettings) => void;
}) {
  const [s, setS] = useState(settings);
  const [calendars, setCalendars] = useState(settings.busyCalendarIds.join(", "));
  const setHours = (i: number, h: DayHours) => setS((x) => ({ ...x, hours: x.hours.map((y, j) => (j === i ? h : y)) }));
  const order = [1, 2, 3, 4, 5, 6, 0]; // Monday first
  const num = (k: "bufferMin" | "minChunkMin" | "horizonDays", min: number, max: number, text: string, unit: string) => (
    <div>
      <label className={label} htmlFor={`set-${k}`}>{text}</label>
      <span className="flex items-center gap-1.5">
        <input id={`set-${k}`} type="number" min={min} max={max} value={s[k]} onChange={(e) => setS((x) => ({ ...x, [k]: Number(e.target.value) }))} className={field} />
        <span className="text-xs text-ink-3">{unit}</span>
      </span>
    </div>
  );
  return (
    <Modal title="Scheduler settings" onClose={onClose} wide>
      <form
        className="space-y-5"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ ...s, busyCalendarIds: calendars.split(",").map((c) => c.trim()).filter(Boolean) });
        }}
      >
        <div>
          <p className={label}>Working hours ({s.timeZone.replace("_", " ")})</p>
          <ul className="space-y-1.5">
            {order.map((i) => {
              const h = s.hours[i];
              return (
                <li key={i} className="flex items-center gap-3">
                  <Switch checked={!!h} onChange={(on) => setHours(i, on ? { start: "09:00", end: "18:00" } : null)} label={`Work on ${WEEKDAYS[i]}`} />
                  <span className="w-24 text-sm text-ink-2">{WEEKDAYS[i]}</span>
                  {h ? (
                    <>
                      <input type="time" step={300} aria-label={`${WEEKDAYS[i]} start`} value={h.start} onChange={(e) => setHours(i, { ...h, start: e.target.value })} className={cx(field, "w-28")} />
                      <span className="text-ink-3">–</span>
                      <input type="time" step={300} aria-label={`${WEEKDAYS[i]} end`} value={h.end === "24:00" ? "00:00" : h.end} onChange={(e) => setHours(i, { ...h, end: e.target.value === "00:00" ? "24:00" : e.target.value })} className={cx(field, "w-28")} />
                    </>
                  ) : (
                    <span className="text-sm text-ink-3">Day off</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {num("bufferMin", 0, 60, "Buffer between items", "min")}
          {num("minChunkMin", 5, 240, "Shortest chunk", "min")}
          {num("horizonDays", 1, 60, "Plan ahead", "days")}
        </div>
        <label className="flex items-center justify-between gap-3 rounded-2xl px-3 py-2.5 glass-chip">
          <span>
            <span className="block text-sm font-semibold text-ink">When a task finishes early, pull the next one forward</span>
            <span className="block text-xs text-ink-3">Its slot ends when you mark it done, and the rest of the day moves up.</span>
          </span>
          <Switch checked={s.pullForward} onChange={(on) => setS((x) => ({ ...x, pullForward: on }))} label="Pull the next task forward" />
        </label>
        <div>
          <label className={label} htmlFor="set-cals">Google calendars that count as busy</label>
          <input id="set-cals" value={calendars} onChange={(e) => setCalendars(e.target.value)} placeholder="primary" className={field} />
          <p className="mt-1 text-xs text-ink-3">Comma-separated calendar ids; “primary” is your main calendar. Only free/busy times are read.</p>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={ghostBtn}>Cancel</button>
          <button type="submit" disabled={saving} className={primaryBtn}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            Save and re-plan
          </button>
        </div>
      </form>
    </Modal>
  );
}

function SetupDialog({ missing, onClose }: { missing: string[]; onClose: () => void }) {
  return (
    <Modal title="Connect Google Calendar" onClose={onClose}>
      <div className="space-y-3 text-sm text-ink-2">
        <p>Google isn&apos;t set up on the server yet. Add these in Vercel (Project → Settings → Environment Variables), then redeploy:</p>
        <ul className="space-y-1 font-mono text-xs">
          {(missing.length ? missing : ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]).map((m) => (
            <li key={m} className="rounded-lg bg-white/5 px-2 py-1 text-ink">{m}</li>
          ))}
        </ul>
        <p className="text-xs text-ink-3">
          They come from a Google Cloud OAuth client (type “Web application”) with the redirect URI
          <span className="font-mono"> /api/google/callback</span> on this site. Mission Control only asks to manage its own
          “Mission Control” calendar and to see when you&apos;re busy.
        </p>
        <div className="flex justify-end">
          <button onClick={onClose} className={ghostBtn}>Got it</button>
        </div>
      </div>
    </Modal>
  );
}
