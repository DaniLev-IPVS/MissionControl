// The scheduler's brain: a pure, deterministic function. No I/O, no clock, no randomness:
// the same input always gives the same plan, so it can be tested on fake data
// (scripts/schedule-check.ts) and run anywhere (server or browser).
//
// Two kinds of time:
//   BLOCKS  time reserved for one kind of work ("Tuesday 9-13, Marketing"). Only matching tasks
//           may use it; matching tasks fill their blocks most-urgent first.
//   FREE    working hours outside busy events and blocks. Everything else goes here, most urgent
//           first, earliest slot first. A matching task also goes here when no block before its
//           due date can hold it.
// Pinned slots and the slot in progress never move; nothing is planned before `now`.

import { STATUS_GROUPS, TIME_ZONE } from "./config";

// ---- Settings ---------------------------------------------------------------------------------

/** Working hours of one weekday in the scheduler's time zone ("09:00"-"18:00"), or null = day off. */
export type DayHours = { start: string; end: string } | null;

export type SchedulerSettings = {
  /** Index 0 = Sunday ... 6 = Saturday. */
  hours: DayHours[];
  /** Gap kept between consecutive items (tasks, meetings). */
  bufferMin: number;
  /** A long task is split into chunks no shorter than this. */
  minChunkMin: number;
  /** How far ahead to plan. */
  horizonDays: number;
  /** When a task finishes early, its slot ends there and the next task moves up. */
  pullForward: boolean;
  timeZone: string;
  /** Google calendars whose busy time blocks planning ("primary" = the main calendar). */
  busyCalendarIds: string[];
};

const WORKDAY: DayHours = { start: "09:00", end: "18:00" };
export const DEFAULT_SCHEDULER_SETTINGS: SchedulerSettings = {
  hours: [null, WORKDAY, WORKDAY, WORKDAY, WORKDAY, WORKDAY, null],
  bufferMin: 10,
  minChunkMin: 30,
  horizonDays: 14,
  pullForward: true,
  timeZone: TIME_ZONE,
  busyCalendarIds: ["primary"],
};

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const CAL_ID = /^[\w.@#+-]{1,200}$/;
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function validZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Settings from untrusted input. `strict` throws on the first bad field (for saving from the
 * site); otherwise bad or missing fields fall back to the defaults (for reading what's stored).
 */
export function parseSchedulerSettings(raw: unknown, strict = false): SchedulerSettings {
  const d = DEFAULT_SCHEDULER_SETTINGS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const bad = (what: string) => {
    if (strict) throw new Error(`Bad ${what}`);
  };
  const int = (k: keyof SchedulerSettings, min: number, max: number, def: number) => {
    const v = r[k];
    if (v === undefined) return def;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
      bad(k);
      return def;
    }
    return Math.round(v);
  };
  let hours = d.hours;
  if (r.hours !== undefined) {
    if (!Array.isArray(r.hours) || r.hours.length !== 7) bad("working hours");
    else {
      hours = r.hours.map((h, i): DayHours => {
        if (h === null) return null;
        const o = h as { start?: unknown; end?: unknown };
        const ok =
          typeof o === "object" &&
          typeof o.start === "string" &&
          typeof o.end === "string" &&
          HHMM.test(o.start) &&
          HHMM.test(o.end) &&
          minutesOf(o.start) < minutesOf(o.end);
        if (!ok) {
          bad(`working hours for ${WEEKDAYS[i]}`);
          return d.hours[i];
        }
        return { start: o.start as string, end: o.end as string };
      });
    }
  }
  let busyCalendarIds = d.busyCalendarIds;
  if (r.busyCalendarIds !== undefined) {
    const list = r.busyCalendarIds;
    if (!Array.isArray(list) || list.length > 10 || list.some((x) => typeof x !== "string" || !CAL_ID.test(x))) bad("calendar list");
    else busyCalendarIds = [...new Set(list as string[])];
  }
  let timeZone = d.timeZone;
  if (r.timeZone !== undefined) {
    if (!validZone(r.timeZone)) bad("time zone");
    else timeZone = r.timeZone;
  }
  let pullForward = d.pullForward;
  if (r.pullForward !== undefined) {
    if (typeof r.pullForward !== "boolean") bad("pull-forward switch");
    else pullForward = r.pullForward;
  }
  return {
    hours,
    bufferMin: int("bufferMin", 0, 60, d.bufferMin),
    minChunkMin: int("minChunkMin", 5, 240, d.minChunkMin),
    horizonDays: int("horizonDays", 1, 60, d.horizonDays),
    pullForward,
    timeZone,
    busyCalendarIds,
  };
}

// ---- Time zone helpers (Intl only) ----------------------------------------------------------------

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function partsFmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** How far `tz` is ahead of UTC at instant `t`, in ms. */
function tzOffsetMs(t: number, tz: string) {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const asUTC = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second));
  return asUTC - Math.floor(t / 1000) * 1000;
}

/** The instant (ms) of wall-clock `hhmm` on `day` (YYYY-MM-DD) in `tz`. "24:00" is the next midnight. */
export function zonedInstant(day: string, hhmm: string, tz: string): number {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3, 5)));
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz); // second pass settles DST edges
}

/** The calendar day (YYYY-MM-DD) of instant `t` in `tz`. */
export function dayInZone(t: number, tz: string): string {
  const p = Object.fromEntries(partsFmt(tz).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Calendar arithmetic on YYYY-MM-DD (no zone involved). */
export function shiftDay(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const weekdayOf = (day: string) => new Date(`${day}T12:00:00Z`).getUTCDay();

/** When a due value runs out: a day is due by the end of that day; an exact time is that time. */
export function deadlineOf(due: string | null, tz: string): number | null {
  if (!due) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) return zonedInstant(shiftDay(due, 1), "00:00", tz);
  const t = Date.parse(due);
  return Number.isNaN(t) ? null : t;
}

// ---- Planner types ------------------------------------------------------------------------------------

export type PlanTask = {
  id: string;
  name?: string;
  estMin: number | null;
  due: string | null;
  priority: string | null;
  departmentIds: string[];
  knowHow?: boolean;
  status: string | null;
  focus: string | null;
  createdAt: string;
  parentId?: string | null;
  /** Its parent, grandparent… (a project block takes everything under the project). */
  ancestorIds?: string[];
  /** Someone else is doing it: nothing to plan for you. */
  delegated?: boolean;
};

/**
 * What a block is kept for:
 *   area      its departments and/or projects (none set: anything)
 *   priority  the most important work: P0/P1, due within 2 days, or in today's plan
 *   unknown   work you don't know how to do yet (discovery)
 *   known     work you know how to do (batch it)
 *   free      anything goes
 */
export const BLOCK_KINDS = ["area", "priority", "unknown", "known", "free"] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];
export const BLOCK_KIND_LABELS: Record<BlockKind, string> = {
  area: "Department or project",
  priority: "High priority",
  unknown: "Discovery (don't know how yet)",
  known: "Know-how (batch it)",
  free: "Free: anything goes",
};
export type PlanInterval = { start: string; end: string };
export type PlanBlock = {
  id: string;
  label?: string;
  start: string;
  end: string;
  departmentIds: string[];
  taskIds: string[];
  knowHowOnly: boolean;
  kind?: BlockKind;
};
/** A slot that stays where it is: pinned, or in progress. */
export type KeptSlot = { taskId: string; blockId: string | null; start: string; end: string };

export type PlanInput = {
  tasks: PlanTask[];
  busy: PlanInterval[];
  blocks: PlanBlock[];
  kept: KeptSlot[];
  settings: SchedulerSettings;
  now: string;
};

export type PlannedSlot = { taskId: string; blockId: string | null; start: string; end: string };
export type AtRisk = {
  taskId: string;
  deadline: string;
  /** Length of the task. */
  neededMin: number;
  /** Planned (or pinned) before the due date. */
  beforeDueMin: number;
  /** Planned after the due date. */
  lateMin: number;
  /** Couldn't be planned at all inside the horizon. */
  unplacedMin: number;
};
export type Unscheduled = { taskId: string; reason: "no-length" | "no-room"; unplacedMin?: number };
export type BlockReport = {
  blockId: string;
  /** Minutes of the block from now on, inside the horizon. */
  totalMin: number;
  /** Minutes of it holding tasks (planned or pinned). */
  usedMin: number;
  /** Minutes still usable (gaps big enough after buffers are counted). */
  freeMin: number;
  /** Matching tasks that didn't fit in their blocks. */
  overflowTaskIds: string[];
};
export type Skipped = { taskId: string; reason: "blocked" | "done" | "delegated" | "has-subtasks" };
export type PlanResult = {
  slots: PlannedSlot[];
  atRisk: AtRisk[];
  unscheduled: Unscheduled[];
  overflowByBlock: Record<string, BlockReport>;
  skipped: Skipped[];
};

// ---- Matching and urgency --------------------------------------------------------------------------

/**
 * Does this task belong in this block?
 *   - listed in the block's tasks: always;
 *   - "know-how only": the task must be ticked know-how (and in one of the departments, if any are set);
 *   - departments set: the task is in one of them;
 *   - no filters at all: any task.
 */
export function blockMatches(
  b: Pick<PlanBlock, "departmentIds" | "taskIds" | "knowHowOnly" | "kind">,
  t: Pick<PlanTask, "id" | "departmentIds" | "knowHow"> & Partial<Pick<PlanTask, "ancestorIds" | "priority" | "focus" | "due">>,
  now = Date.now(),
  tz = "America/Toronto",
) {
  if (b.taskIds.includes(t.id) || t.ancestorIds?.some((a) => b.taskIds.includes(a))) return true;
  const kind = b.kind ?? (b.knowHowOnly ? "known" : "area");
  if (kind === "free") return true;
  if (kind === "priority") {
    const d = deadlineOf(t.due ?? null, tz);
    return t.priority === "P0" || t.priority === "P1" || (d !== null && d - now <= NEAR_DUE_MS) || ["main", "dashboard", "today"].includes(t.focus ?? "");
  }
  if (kind === "unknown") {
    if (t.knowHow) return false;
    return b.departmentIds.length ? t.departmentIds.some((d) => b.departmentIds.includes(d)) : true;
  }
  if ((b.knowHowOnly || kind === "known") && !t.knowHow) return false;
  if (kind === "known" && !b.departmentIds.length) return true;
  if (b.departmentIds.length) return t.departmentIds.some((d) => b.departmentIds.includes(d));
  return b.knowHowOnly || !b.taskIds.length;
}

const NEAR_DUE_MS = 2 * 86400000;
const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2 };
const FOCUS_RANK: Record<string, number> = { main: 0, today: 1 };

/** Most urgent first: overdue / due within 2 days, then priority, then Main/Today lanes, then due date, then age. */
export function urgencyCompare(now: number, tz: string) {
  return (a: PlanTask, b: PlanTask) => {
    const da = deadlineOf(a.due, tz);
    const db = deadlineOf(b.due, tz);
    const near = (d: number | null) => (d !== null && d - now <= NEAR_DUE_MS ? 0 : 1);
    return (
      near(da) - near(db) ||
      (near(da) === 0 ? (da ?? 0) - (db ?? 0) : 0) ||
      (PRIORITY_RANK[a.priority ?? ""] ?? 3) - (PRIORITY_RANK[b.priority ?? ""] ?? 3) ||
      (FOCUS_RANK[a.focus ?? ""] ?? 2) - (FOCUS_RANK[b.focus ?? ""] ?? 2) ||
      (da ?? Infinity) - (db ?? Infinity) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id)
    );
  };
}

// ---- Interval maths ----------------------------------------------------------------------------------

type Iv = { start: number; end: number };
type Region = Iv & { blockId: string | null };

const MIN = 60000;
const GRID = 5 * MIN; // slots start on 5-minute marks
const ceilGrid = (t: number) => Math.ceil(t / GRID) * GRID;

/** `region` minus every occupied interval widened by the buffer, starts snapped to the grid. */
function freeSegments(region: Iv, occupied: Iv[], bufferMs: number): Iv[] {
  const out: Iv[] = [];
  let cursor = region.start;
  for (const o of occupied) {
    const s = o.start - bufferMs;
    const e = o.end + bufferMs;
    if (e <= cursor) continue;
    if (s >= region.end) break;
    if (s > cursor) out.push({ start: cursor, end: Math.min(s, region.end) });
    cursor = Math.max(cursor, e);
    if (cursor >= region.end) break;
  }
  if (cursor < region.end) out.push({ start: cursor, end: region.end });
  return out
    .map((g) => ({ start: ceilGrid(g.start), end: g.end }))
    .filter((g) => g.end - g.start >= MIN);
}

/** a minus every interval of `cuts` (both sorted or not). */
function subtract(a: Iv, cuts: Iv[]): Iv[] {
  let pieces: Iv[] = [a];
  for (const c of cuts) {
    pieces = pieces.flatMap((p) => {
      if (c.end <= p.start || c.start >= p.end) return [p];
      const r: Iv[] = [];
      if (c.start > p.start) r.push({ start: p.start, end: c.start });
      if (c.end < p.end) r.push({ start: c.end, end: p.end });
      return r;
    });
  }
  return pieces;
}

const overlapMs = (a: Iv, b: Iv) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

/** Keeps `list` sorted by start. */
function insertSorted(list: Iv[], iv: Iv) {
  let i = list.length;
  while (i > 0 && list[i - 1].start > iv.start) i--;
  list.splice(i, 0, iv);
}

// ---- The planner -------------------------------------------------------------------------------------------

export function planSchedule(input: PlanInput): PlanResult {
  const { settings: s } = input;
  const tz = s.timeZone;
  const nowMs = Date.parse(input.now);
  const start = ceilGrid(nowMs);
  const today = dayInZone(nowMs, tz);
  const horizonEnd = zonedInstant(shiftDay(today, s.horizonDays), "00:00", tz);
  const bufferMs = s.bufferMin * MIN;
  const minChunk = s.minChunkMin;

  // Everything that already takes time: busy events and kept slots.
  const occupied: Iv[] = [];
  for (const b of input.busy) {
    const iv = { start: Date.parse(b.start), end: Date.parse(b.end) };
    if (iv.end > nowMs && iv.end > iv.start) insertSorted(occupied, iv);
  }
  const keptByTask = new Map<string, Iv[]>();
  for (const k of input.kept) {
    const iv = { start: Date.parse(k.start), end: Date.parse(k.end) };
    if (iv.end <= nowMs || iv.end <= iv.start) continue;
    insertSorted(occupied, iv);
    keptByTask.set(k.taskId, [...(keptByTask.get(k.taskId) ?? []), iv]);
  }

  // Blocks from now on, inside the horizon.
  const blockRegions = new Map<string, Region>();
  const sortedBlocks = [...input.blocks].sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id));
  for (const b of sortedBlocks) {
    const r = { start: Math.max(Date.parse(b.start), start), end: Math.min(Date.parse(b.end), horizonEnd), blockId: b.id };
    if (r.end > r.start) blockRegions.set(b.id, r);
  }
  // Every block (past and future) is cut out of free time.
  const allBlockIvs = input.blocks.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));

  // Free regions: working hours minus blocks.
  const freeRegions: Region[] = [];
  for (let i = 0; i <= s.horizonDays; i++) {
    const day = shiftDay(today, i);
    const h = s.hours[weekdayOf(day)];
    if (!h) continue;
    const win = { start: Math.max(zonedInstant(day, h.start, tz), start), end: Math.min(zonedInstant(day, h.end, tz), horizonEnd) };
    if (win.end <= win.start) continue;
    for (const p of subtract(win, allBlockIvs)) freeRegions.push({ ...p, blockId: null });
  }

  // ---- Which tasks to plan
  const skipped: Skipped[] = [];
  const unscheduled: Unscheduled[] = [];
  const parents = new Set(input.tasks.map((t) => t.parentId).filter((p): p is string => !!p));
  const plan: PlanTask[] = [];
  for (const t of input.tasks) {
    if ((STATUS_GROUPS.done as readonly string[]).includes(t.status ?? "")) skipped.push({ taskId: t.id, reason: "done" });
    else if ((STATUS_GROUPS.blocked as readonly string[]).includes(t.status ?? "")) skipped.push({ taskId: t.id, reason: "blocked" });
    else if (t.delegated) skipped.push({ taskId: t.id, reason: "delegated" });
    else if (parents.has(t.id)) skipped.push({ taskId: t.id, reason: "has-subtasks" });
    else if (!t.estMin || t.estMin <= 0) unscheduled.push({ taskId: t.id, reason: "no-length" });
    else plan.push(t);
  }
  plan.sort(urgencyCompare(nowMs, tz));

  const placed = new Map<string, Iv[]>();
  const slots: PlannedSlot[] = [];
  const remaining = new Map<string, number>();
  const deadlines = new Map<string, number | null>();
  for (const t of plan) {
    const keptMin = (keptByTask.get(t.id) ?? []).reduce((a, iv) => a + Math.max(0, iv.end - Math.max(iv.start, nowMs)) / MIN, 0);
    remaining.set(t.id, Math.max(0, Math.round(t.estMin! - keptMin)));
    deadlines.set(t.id, deadlineOf(t.due, tz));
  }

  /** The next piece of `t` that fits in `regions` (earliest first), ending by `until`. */
  const nextPiece = (rem: number, regions: Region[], until: number | null) => {
    for (const r of regions) {
      const region = { start: r.start, end: until === null ? r.end : Math.min(r.end, until) };
      if (region.end <= region.start) continue;
      for (const g of freeSegments(region, occupied, bufferMs)) {
        const avail = Math.floor((g.end - g.start) / MIN);
        let take = 0;
        if (avail >= rem) take = rem;
        else if (rem >= minChunk && avail >= minChunk) {
          take = avail;
          if (rem - take < minChunk) take = rem - minChunk; // leave a remainder that's still a real chunk
          if (take < minChunk) take = 0;
        }
        if (take > 0) return { start: g.start, end: g.start + take * MIN, blockId: r.blockId };
      }
    }
    return null;
  };

  const place = (t: PlanTask, regions: Region[], until: number | null) => {
    let rem = remaining.get(t.id)!;
    while (rem > 0) {
      const p = nextPiece(rem, regions, until);
      if (!p) break;
      const iv = { start: p.start, end: p.end };
      insertSorted(occupied, iv);
      placed.set(t.id, [...(placed.get(t.id) ?? []), iv]);
      slots.push({ taskId: t.id, blockId: p.blockId, start: new Date(p.start).toISOString(), end: new Date(p.end).toISOString() });
      rem -= Math.round((p.end - p.start) / MIN);
    }
    remaining.set(t.id, rem);
  };

  const matchingRegions = (t: PlanTask) =>
    sortedBlocks.filter((b) => blockRegions.has(b.id) && blockMatches(b, t, nowMs, input.settings.timeZone)).map((b) => blockRegions.get(b.id)!);

  // Pass 1, BLOCK MODE: matching tasks fill their blocks (before their due date), most urgent first.
  const overflowOf = new Map<string, string[]>(); // blockId -> task ids
  for (const t of plan) {
    const regions = matchingRegions(t);
    if (!regions.length || !remaining.get(t.id)) continue;
    place(t, regions, deadlines.get(t.id) ?? null);
    if (remaining.get(t.id)! > 0) for (const r of regions) overflowOf.set(r.blockId!, [...(overflowOf.get(r.blockId!) ?? []), t.id]);
  }

  // Pass 2, FREE MODE: everything left goes into free time, most urgent first, earliest first.
  // What can't make its due date is still planned after it (blocks it matches included), and flagged.
  for (const t of plan) {
    if (!remaining.get(t.id)) continue;
    const deadline = deadlines.get(t.id) ?? null;
    place(t, freeRegions, deadline);
    if (remaining.get(t.id)! > 0 && deadline !== null) {
      const late = [...freeRegions, ...matchingRegions(t)].sort((a, b) => a.start - b.start);
      place(t, late, null);
    }
  }

  // ---- Reports
  const atRisk: AtRisk[] = [];
  for (const t of plan) {
    const rem = remaining.get(t.id)!;
    const deadline = deadlines.get(t.id) ?? null;
    if (deadline === null) {
      if (rem > 0) unscheduled.push({ taskId: t.id, reason: "no-room", unplacedMin: rem });
      continue;
    }
    const before = (ivs: Iv[]) => ivs.reduce((a, iv) => a + overlapMs({ start: Math.max(iv.start, nowMs), end: iv.end }, { start: nowMs, end: deadline }), 0) / MIN;
    const mine = placed.get(t.id) ?? [];
    const kept = keptByTask.get(t.id) ?? [];
    const beforeDueMin = Math.round(before(mine) + before(kept));
    const placedMin = mine.reduce((a, iv) => a + (iv.end - iv.start) / MIN, 0);
    const lateMin = Math.round(placedMin - before(mine));
    if (beforeDueMin < t.estMin!) {
      atRisk.push({
        taskId: t.id,
        deadline: new Date(deadline).toISOString(),
        neededMin: t.estMin!,
        beforeDueMin,
        lateMin,
        unplacedMin: rem,
      });
    }
  }

  const overflowByBlock: Record<string, BlockReport> = {};
  const taskIvs = [...[...keptByTask.values()].flat(), ...[...placed.values()].flat()];
  for (const [id, r] of blockRegions) {
    overflowByBlock[id] = {
      blockId: id,
      totalMin: Math.round((r.end - r.start) / MIN),
      usedMin: Math.round(taskIvs.reduce((a, iv) => a + overlapMs(iv, r), 0) / MIN),
      freeMin: Math.floor(freeSegments(r, occupied, bufferMs).reduce((a, g) => a + (g.end - g.start), 0) / MIN),
      overflowTaskIds: overflowOf.get(id) ?? [],
    };
  }

  slots.sort((a, b) => a.start.localeCompare(b.start) || a.taskId.localeCompare(b.taskId));
  return { slots, atRisk, unscheduled, overflowByBlock, skipped };
}
