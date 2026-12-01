import "server-only";
import { after } from "next/server";
import { isBlockedStatus, USE_MOCK } from "./config";
import { lengthOf } from "./length";
import { BLOCK_KINDS, type BlockKind } from "./schedule";
import { computeSpans, type Span } from "./spans";
import { getSetting, iso, mcdb, setSetting, str, strOrNull, type Row } from "./db";
import { getDelegations } from "./delegation";
import { getFrames } from "./frames";
import {
  deleteEvent,
  busyTimes,
  googleConnected,
  GoogleNotConnected,
  googleStatus,
  listChanges,
  saveSyncToken,
  upsertEvent,
  type Busy,
  type GoogleStatus,
} from "./google";
import { mockStore } from "./mock";
import {
  dayInZone,
  parseSchedulerSettings,
  planSchedule,
  shiftDay,
  zonedInstant,
  type AtRisk,
  type BlockReport,
  type KeptSlot,
  type PlanBlock,
  type PlanTask,
  type SchedulerSettings,
  type Unscheduled,
} from "./schedule";
import { fetchDepartments, fetchOpenTasks } from "./store";
import type { Task } from "./types";

// The glue around the pure planner: read everything, plan, write mc_slots, mirror to Google.
//
//   runSchedule()  pull moves made in Google (dragged slot = pinned at its new time), load the
//                  open tasks + know-how + blocks + pinned slots + Google busy time, plan, replace
//                  the unpinned future slots, push the changes to Google, return a summary.
//   reflowSoon()   the same, after the response is sent (call it after task edits).

// ---- Settings -------------------------------------------------------------------------------------

export async function loadSchedulerSettings(): Promise<SchedulerSettings> {
  return parseSchedulerSettings(await getSetting<unknown>("scheduler", {}));
}

export async function saveSchedulerSettings(s: SchedulerSettings) {
  await setSetting("scheduler", s);
}

// ---- Tasks --------------------------------------------------------------------------------------------

/** Open tasks with know-how and delegation merged in, Influity tasks filed under the Influity department. */
export async function loadPlanTasks(): Promise<{ tasks: Task[]; warnings: string[] }> {
  if (USE_MOCK) return { tasks: structuredClone(mockStore().tasks), warnings: [] };
  const [open, frames, delegations, departments] = await Promise.all([
    fetchOpenTasks(),
    getFrames(),
    getDelegations(),
    fetchDepartments().catch(() => []),
  ]);
  const influity = departments.find((d) => d.name.trim().toLowerCase() === "influity")?.id;
  const tasks = open.value.map((t) => ({
    ...t,
    ...(t.board === "influity" && !t.departmentIds.length && influity ? { departmentIds: [influity] } : {}),
    knowHow: frames[t.id]?.knowHow ?? t.knowHow ?? false,
    delegatedAt: delegations[t.id]?.delegatedAt ?? t.delegatedAt ?? null,
  }));
  return { tasks, warnings: open.warnings };
}

export const toPlanTask = (t: Task): PlanTask => ({
  id: t.id,
  name: t.name,
  // No length yet: plan it as an hour (the AI fills real guesses in; you adjust them).
  estMin: lengthOf(t.estMin),
  due: t.due,
  priority: t.priority,
  departmentIds: t.departmentIds,
  knowHow: !!t.knowHow,
  status: t.status,
  focus: t.focus,
  createdAt: t.createdAt,
  parentId: t.parentId,
  delegated: !!t.delegatedAt,
});

// ---- Rows ------------------------------------------------------------------------------------------------

export type SlotRow = {
  id: string;
  taskId: string;
  blockId: string | null;
  start: string;
  end: string;
  pinned: boolean;
  googleEventId: string | null;
  dirty: boolean;
  updatedAt: string;
};
export type BlockRow = PlanBlock & { label: string; kind: BlockKind; planKey: string | null; googleEventId: string | null; dirty: boolean; updatedAt: string };

const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
export const toSlot = (r: Row): SlotRow => ({
  id: str(r.id),
  taskId: str(r.task_id),
  blockId: strOrNull(r.block_id),
  start: iso(r.start_at),
  end: iso(r.end_at),
  pinned: r.pinned === true,
  googleEventId: strOrNull(r.google_event_id),
  dirty: r.google_dirty === true,
  updatedAt: str(r.updated_text),
});
export const toBlock = (r: Row): BlockRow => ({
  id: str(r.id),
  label: str(r.label),
  start: iso(r.start_at),
  end: iso(r.end_at),
  departmentIds: arr(r.department_ids),
  taskIds: arr(r.task_ids),
  knowHowOnly: r.know_how_only === true,
  kind: (BLOCK_KINDS as readonly string[]).includes(str(r.kind)) ? (str(r.kind) as BlockKind) : r.know_how_only === true ? "known" : "area",
  planKey: strOrNull(r.plan_key),
  googleEventId: strOrNull(r.google_event_id),
  dirty: r.google_dirty === true,
  updatedAt: str(r.updated_text),
});
const SLOT_COLS = `*, updated_at::text AS updated_text`;

type Sql = NonNullable<Awaited<ReturnType<typeof mcdb>>>;

// ---- A lease so two runs (two edits, two server instances) never write slots at once ---------

async function lock(sql: Sql, key: string, ms = 120_000): Promise<string | null> {
  const token = crypto.randomUUID();
  const value = JSON.stringify({ token, until: new Date(Date.now() + ms).toISOString() });
  const rows = await sql`INSERT INTO mc_settings (key, value) VALUES (${key}, ${value}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    WHERE (mc_settings.value->>'until')::timestamptz < now()
    RETURNING key`;
  return rows.length ? token : null;
}
async function unlock(sql: Sql, key: string, token: string) {
  await sql`DELETE FROM mc_settings WHERE key = ${key} AND value->>'token' = ${token}`.catch(() => null);
}

// ---- Google: read back what was moved there -------------------------------------------------------

const sameMinute = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) < 60_000;

/** Slots dragged in Google become pinned at their new time; deleted ones are dropped (and re-planned). */
export async function pullGoogleChanges(sql: Sql) {
  const out = { moved: 0, removed: 0, blocksMoved: 0, blocksRemoved: 0 };
  const { events, syncToken } = await listChanges();
  if (events.length) {
    const ids = events.map((e) => e.eventId);
    const slots = (await sql.query(`SELECT ${SLOT_COLS} FROM mc_slots WHERE google_event_id = ANY($1)`, [ids])).map(toSlot);
    const blocks = (await sql.query(`SELECT ${SLOT_COLS} FROM mc_blocks WHERE google_event_id = ANY($1)`, [ids])).map(toBlock);
    const slotBy = new Map(slots.map((s) => [s.googleEventId!, s]));
    const blockBy = new Map(blocks.map((b) => [b.googleEventId!, b]));
    for (const ev of events) {
      const slot = slotBy.get(ev.eventId);
      if (slot) {
        if (slot.dirty) continue; // changed here and not pushed yet: this side wins
        if (ev.cancelled) {
          await sql`DELETE FROM mc_slots WHERE id = ${slot.id}`;
          out.removed++;
        } else if (ev.start && ev.end && (!sameMinute(ev.start, slot.start) || !sameMinute(ev.end, slot.end))) {
          await sql`UPDATE mc_slots SET start_at = ${ev.start}, end_at = ${ev.end}, pinned = true, block_id = NULL,
            google_dirty = false, updated_at = now() WHERE id = ${slot.id}`;
          out.moved++;
        }
        continue;
      }
      const block = blockBy.get(ev.eventId);
      if (block && !block.dirty) {
        if (ev.cancelled) {
          await sql.transaction([
            sql`UPDATE mc_slots SET block_id = NULL WHERE block_id = ${block.id}`,
            sql`DELETE FROM mc_blocks WHERE id = ${block.id}`,
          ]);
          out.blocksRemoved++;
        } else if (ev.start && ev.end && (!sameMinute(ev.start, block.start) || !sameMinute(ev.end, block.end))) {
          await sql`UPDATE mc_blocks SET start_at = ${ev.start}, end_at = ${ev.end}, plan_start = NULL, plan_end = NULL,
            google_dirty = false, updated_at = now() WHERE id = ${block.id}`;
          out.blocksMoved++;
        }
      }
    }
  }
  await saveSyncToken(syncToken);
  return out;
}

// ---- Google: push what changed here ------------------------------------------------------------------

const fmtLen = (m: number) => (m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m} min`);

/** Mirror dirty slots and blocks (from now on) to the Mission Control calendar, and delete trashed events. */
export async function pushToGoogle(sql: Sql, names?: Map<string, Task>) {
  const out = { created: 0, updated: 0, deleted: 0, errors: [] as string[] };
  const token = await lock(sql, "scheduler_push_lock", 240_000);
  if (!token) return out; // another push is running and will pick these up
  try {
    const tasks = names ?? new Map((await loadPlanTasks()).tasks.map((t) => [t.id, t]));
    const last = await getSetting<{ atRisk?: AtRisk[] } | null>("scheduler_last", null);
    const risky = new Set((last?.atRisk ?? []).map((a) => a.taskId));

    for (const r of await sql`SELECT event_id FROM mc_google_trash LIMIT 200`) {
      try {
        await deleteEvent(str(r.event_id));
        await sql`DELETE FROM mc_google_trash WHERE event_id = ${str(r.event_id)}`;
        out.deleted++;
      } catch (err) {
        out.errors.push(err instanceof Error ? err.message : String(err));
        if (err instanceof GoogleNotConnected) return out;
      }
    }

    const slots = (await sql.query(`SELECT ${SLOT_COLS} FROM mc_slots WHERE google_dirty AND end_at > now() ORDER BY start_at LIMIT 200`)).map(toSlot);
    for (const s of slots) {
      const t = tasks.get(s.taskId);
      const len = Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60000);
      const lines = [
        `Planned by Mission Control · ${fmtLen(len)}${t?.estMin && t.estMin !== len ? ` of ${fmtLen(t.estMin)}` : ""}`,
        t?.priority ? `Priority ${t.priority}` : "",
        t?.due ? `Due ${t.due}` : "",
        risky.has(s.taskId) ? "At risk: won't be finished before it's due." : "",
        s.pinned ? "Pinned: the planner won't move it." : "Drag it to another time and it stays pinned there.",
      ].filter(Boolean);
      try {
        const id = await upsertEvent(
          {
            kind: "slot",
            id: s.id,
            summary: `${risky.has(s.taskId) ? "(at risk) " : ""}${t?.name ?? "Task"}`,
            description: lines.join("\n"),
            start: s.start,
            end: s.end,
            colorId: risky.has(s.taskId) ? "11" : s.pinned ? "9" : undefined, // red / blueberry
          },
          s.googleEventId,
        );
        // Changed again while it was being pushed? Then it stays dirty for the next push.
        await sql`UPDATE mc_slots SET google_event_id = ${id}, google_dirty = (updated_at::text <> ${s.updatedAt}) WHERE id = ${s.id}`;
        if (s.googleEventId) out.updated++;
        else out.created++;
      } catch (err) {
        out.errors.push(err instanceof Error ? err.message : String(err));
        if (err instanceof GoogleNotConnected) return out;
      }
    }

    const blocks = (await sql.query(`SELECT ${SLOT_COLS} FROM mc_blocks WHERE google_dirty AND end_at > now() ORDER BY start_at LIMIT 100`)).map(toBlock);
    for (const b of blocks) {
      try {
        const id = await upsertEvent(
          {
            kind: "block",
            id: b.id,
            summary: `Block: ${b.label}`,
            description: "Time reserved in Mission Control. Only matching tasks are planned here.",
            start: b.start,
            end: b.end,
            colorId: "8", // graphite
            transparent: true,
          },
          b.googleEventId,
        );
        await sql`UPDATE mc_blocks SET google_event_id = ${id}, google_dirty = (updated_at::text <> ${b.updatedAt}) WHERE id = ${b.id}`;
        if (b.googleEventId) out.updated++;
        else out.created++;
      } catch (err) {
        out.errors.push(err instanceof Error ? err.message : String(err));
        if (err instanceof GoogleNotConnected) return out;
      }
    }
    return out;
  } finally {
    await unlock(sql, "scheduler_push_lock", token);
  }
}

// ---- The run -------------------------------------------------------------------------------------------------

export type LastPlan = {
  at: string;
  atRisk: AtRisk[];
  unscheduled: Unscheduled[];
  overflowByBlock: Record<string, BlockReport>;
  planned: number;
  /** The meetings this plan went around ("start|end"), up to `until`: a change means it's time to re-plan. */
  meetings?: string[];
  until?: string;
};

export type ScheduleSummary = {
  ok: boolean;
  /** Another run held the lock: nothing was changed. */
  busy?: boolean;
  message?: string;
  at: string;
  planned: number; // slots from now on that the planner placed
  created: number;
  updated: number;
  removed: number;
  atRisk: AtRisk[];
  unscheduled: Unscheduled[];
  overflowByBlock: Record<string, BlockReport>;
  google: {
    connected: boolean;
    pulled?: { moved: number; removed: number; blocksMoved: number; blocksRemoved: number };
    pushed?: { created: number; updated: number; deleted: number; errors: string[] } | "later";
  };
  warnings: string[];
};

const emptySummary = (message: string, extra: Partial<ScheduleSummary> = {}): ScheduleSummary => ({
  ok: false,
  message,
  at: new Date().toISOString(),
  planned: 0,
  created: 0,
  updated: 0,
  removed: 0,
  atRisk: [],
  unscheduled: [],
  overflowByBlock: {},
  google: { connected: false },
  warnings: [],
  ...extra,
});

export type RunOptions = {
  /** Read moves made in Google first (default true). */
  pull?: boolean;
  /** Push to Google now, after the response (needs a request scope), or not at all. Default "now". */
  push?: "now" | "after" | "skip";
};

export async function runSchedule(opts: RunOptions = {}): Promise<ScheduleSummary> {
  const sql = await mcdb();
  if (!sql) return emptySummary("The scheduler needs the database (DATABASE_URL is missing).");
  const token = await lock(sql, "scheduler_lock");
  if (!token) return emptySummary("A plan is already being made. Try again in a moment.", { busy: true });
  const warnings: string[] = [];
  try {
    const settings = await loadSchedulerSettings();
    const connected = await googleConnected().catch(() => false);
    const google: ScheduleSummary["google"] = { connected };

    // 1. Moves made in Google come first: a dragged slot is pinned before anything is planned.
    if (connected && opts.pull !== false) {
      try {
        google.pulled = await pullGoogleChanges(sql);
      } catch (err) {
        warnings.push(`Couldn't read changes from Google: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. The block plan keeps the coming days filled (days that already have plan blocks stay as they are).
    try {
      const { applyBlockPlan, loadBlockPlan } = await import("./blockPlan");
      const bp = await loadBlockPlan();
      if (bp.enabled && bp.autoFill) await applyBlockPlan({ replace: false });
    } catch (err) {
      warnings.push(`Couldn't add the planned blocks: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 3. Everything the planner needs.
    const now = new Date();
    const nowISO = now.toISOString();
    const tz = settings.timeZone;
    const horizonEnd = new Date(zonedInstant(shiftDay(dayInZone(now.getTime(), tz), settings.horizonDays), "00:00", tz)).toISOString();
    const [{ tasks, warnings: taskWarnings }, blockRows, slotRows] = await Promise.all([
      loadPlanTasks(),
      sql.query(`SELECT ${SLOT_COLS} FROM mc_blocks WHERE end_at > now() ORDER BY start_at`),
      sql.query(`SELECT ${SLOT_COLS} FROM mc_slots WHERE end_at > now() ORDER BY start_at`),
    ]);
    warnings.push(...taskWarnings);
    let blocks = blockRows.map(toBlock);
    const slots = slotRows.map(toSlot);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    // A board that only partly loaded can't tell "finished" from "didn't load": keep those slots.
    const complete = taskWarnings.length === 0;

    const busy: Busy[] = [];
    if (connected) {
      try {
        busy.push(...(await busyTimes(nowISO, horizonEnd, settings.busyCalendarIds)));
      } catch (err) {
        // Planning over meetings would be worse than not planning.
        return emptySummary(`Couldn't read your busy times from Google, so nothing was changed: ${err instanceof Error ? err.message : String(err)}`, {
          google,
          warnings,
        });
      }
    }

    // Plan blocks give way to meetings: each keeps the free part of its window.
    try {
      const { fitPlanBlocks } = await import("./blockPlan");
      if (await fitPlanBlocks(busy, horizonEnd)) blocks = (await sql.query(`SELECT ${SLOT_COLS} FROM mc_blocks WHERE end_at > now() ORDER BY start_at`)).map(toBlock);
    } catch (err) {
      warnings.push(`Couldn't fit the planned blocks around meetings: ${err instanceof Error ? err.message : String(err)}`);
    }

    const meetingKeys = busy.map((b) => `${b.start}|${b.end}`);

    const kept: KeptSlot[] = [];
    const replaceable: typeof slots = [];
    const dropIds: string[] = [];
    const trash: string[] = [];
    const shorten: string[] = [];
    for (const s of slots) {
      const inProgress = Date.parse(s.start) <= now.getTime();
      const open = byId.has(s.taskId);
      if (!open && complete) {
        // The task is finished (or gone).
        if (inProgress) {
          if (settings.pullForward) shorten.push(s.id); // ends now; the next task moves up
          else busy.push({ start: s.start, end: s.end });
        } else {
          dropIds.push(s.id);
          if (s.googleEventId) trash.push(s.googleEventId);
        }
        continue;
      }
      if (!open) busy.push({ start: s.start, end: s.end });
      else if (s.pinned || inProgress) kept.push({ taskId: s.taskId, blockId: s.blockId, start: s.start, end: s.end });
      else replaceable.push(s);
    }

    // 4. Plan.
    const result = planSchedule({
      tasks: tasks.map((t) => {
        // A project block takes everything under the project: give each task its ancestors.
        const ancestorIds: string[] = [];
        for (let p = t.parentId ? byId.get(t.parentId) : undefined, i = 0; p && i < 6; p = p.parentId ? byId.get(p.parentId) : undefined, i++) ancestorIds.push(p.id);
        return { ...toPlanTask(t), ancestorIds };
      }),
      busy,
      blocks: blocks.map(({ id, label, start, end, departmentIds, taskIds, knowHowOnly, kind }) => ({ id, label, start, end, departmentIds, taskIds, knowHowOnly, kind })),
      kept,
      settings,
      now: nowISO,
    });

    // 5. Replace the unpinned future slots, reusing rows (and their Google events) task by task.
    const pool = new Map<string, typeof slots>();
    for (const s of replaceable) pool.set(s.taskId, [...(pool.get(s.taskId) ?? []), s]);
    const queries = [];
    let created = 0;
    let updated = 0;
    for (const p of result.slots) {
      const old = pool.get(p.taskId)?.shift();
      if (old) {
        if (old.start === p.start && old.end === p.end && old.blockId === p.blockId) continue;
        queries.push(sql`UPDATE mc_slots SET start_at = ${p.start}, end_at = ${p.end}, block_id = ${p.blockId},
          google_dirty = true, updated_at = now() WHERE id = ${old.id}`);
        updated++;
      } else {
        queries.push(sql`INSERT INTO mc_slots (id, task_id, block_id, start_at, end_at, pinned, google_dirty)
          VALUES (${crypto.randomUUID()}, ${p.taskId}, ${p.blockId}, ${p.start}, ${p.end}, false, true)`);
        created++;
      }
    }
    for (const rest of pool.values())
      for (const s of rest) {
        dropIds.push(s.id);
        if (s.googleEventId) trash.push(s.googleEventId);
      }
    if (dropIds.length) queries.push(sql`DELETE FROM mc_slots WHERE id = ANY(${dropIds})`);
    for (const e of trash) queries.push(sql`INSERT INTO mc_google_trash (event_id) VALUES (${e}) ON CONFLICT DO NOTHING`);
    if (shorten.length)
      queries.push(sql`UPDATE mc_slots SET end_at = ${nowISO}, google_dirty = true, updated_at = now() WHERE id = ANY(${shorten})`);
    // History older than a month isn't needed.
    queries.push(sql`DELETE FROM mc_slots WHERE end_at < now() - interval '30 days'`);
    await sql.transaction(queries);

    const last: LastPlan = {
      at: nowISO,
      atRisk: result.atRisk,
      unscheduled: result.unscheduled,
      overflowByBlock: result.overflowByBlock,
      planned: result.slots.length,
      meetings: connected ? meetingKeys : undefined,
      until: horizonEnd,
    };
    await setSetting("scheduler_last", last);

    // 6. Mirror to Google.
    if (connected && opts.push !== "skip") {
      if (opts.push === "after") {
        google.pushed = "later";
        after(() => pushToGoogle(sql, byId).catch((err) => console.error("pushing to Google failed", err)));
      } else {
        google.pushed = await pushToGoogle(sql, byId);
        if (google.pushed.errors.length) warnings.push(`Google: ${google.pushed.errors[0]}`);
      }
    }

    return {
      ok: true,
      at: nowISO,
      planned: result.slots.length,
      created,
      updated,
      removed: dropIds.length,
      atRisk: result.atRisk,
      unscheduled: result.unscheduled,
      overflowByBlock: result.overflowByBlock,
      google,
      warnings,
    };
  } catch (err) {
    console.error("scheduling failed", err);
    return emptySummary(`Planning failed: ${err instanceof Error ? err.message : String(err)}`, { warnings });
  } finally {
    await unlock(sql, "scheduler_lock", token);
  }
}

// ---- Re-plan in the background -----------------------------------------------------------------------------

let queued = false;

/**
 * Re-plan the calendar after the response is sent, so the caller doesn't wait. Safe to call
 * several times in one request: it runs once. Outside a request (scripts) it runs detached.
 */
export function reflowSoon() {
  if (queued) return;
  queued = true;
  const job = async () => {
    queued = false;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await runSchedule();
        if (!res.busy) {
          if (!res.ok && res.message) console.warn("re-plan:", res.message);
          return;
        }
        await new Promise((r) => setTimeout(r, 5000)); // another run is finishing: plan again after it
      }
    } catch (err) {
      console.error("re-plan failed", err);
    }
  };
  try {
    after(job);
  } catch {
    void job();
  }
}

// ---- The week, for the Calendar view ------------------------------------------------------------------------

export type WeekTask = {
  id: string;
  name: string;
  departmentIds: string[];
  priority: string | null;
  due: string | null;
  estMin: number | null;
  board: string;
};
export type WeekSlot = SlotRowPublic & { taskName: string; atRisk: boolean; inProgress: boolean };
type SlotRowPublic = Pick<SlotRow, "id" | "taskId" | "blockId" | "start" | "end" | "pinned">;
export type WeekBlock = Pick<BlockRow, "id" | "label" | "start" | "end" | "departmentIds" | "taskIds" | "knowHowOnly" | "kind" | "planKey"> & {
  report: BlockReport | null;
};
export type WeekData = {
  start: string; // YYYY-MM-DD, first day shown
  days: string[]; // the 7 days
  timeZone: string;
  now: string;
  settings: SchedulerSettings;
  google: GoogleStatus;
  database: boolean;
  busy: Busy[];
  blocks: WeekBlock[];
  slots: WeekSlot[];
  lastPlanAt: string | null;
  atRisk: (AtRisk & { task: WeekTask | null })[];
  /** Open tasks that can't be planned because they have no length (live). */
  noLength: WeekTask[];
  /** Tasks with a length that didn't fit inside the horizon (from the last plan). */
  noRoom: (Unscheduled & { task: WeekTask | null })[];
  /** Missions (over days) and projects (over weeks) that touch these 7 days. */
  spans: Span[];
  warnings: string[];
};

const busyCache = new Map<string, { at: number; busy: Busy[] }>();

/** Everything the Calendar view shows for the 7 days from `start`. */
export async function getWeek(start: string, tasks: Task[]): Promise<WeekData> {
  const settings = await loadSchedulerSettings();
  const tz = settings.timeZone;
  const days = Array.from({ length: 7 }, (_, i) => shiftDay(start, i));
  const from = new Date(zonedInstant(start, "00:00", tz)).toISOString();
  const to = new Date(zonedInstant(shiftDay(start, 7), "00:00", tz)).toISOString();
  const warnings: string[] = [];
  const google = await googleStatus();
  const sql = await mcdb();

  const toWeekTask = (t: Task): WeekTask => ({
    id: t.id,
    name: t.name,
    departmentIds: t.departmentIds,
    priority: t.priority,
    due: t.due,
    estMin: t.estMin,
    board: t.board ?? "personal",
  });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const parents = new Set(tasks.map((t) => t.parentId).filter(Boolean));
  const noLength = tasks
    .filter((t) => !t.estMin && !parents.has(t.id) && !t.delegatedAt && !isBlockedStatus(t.status))
    .map(toWeekTask);

  if (!sql) {
    return {
      start, days, timeZone: tz, now: new Date().toISOString(), settings, google, database: false, busy: [], blocks: [], slots: [],
      lastPlanAt: null, atRisk: [], noLength, noRoom: [], spans: [], warnings: ["The scheduler needs the database (DATABASE_URL is missing)."],
    };
  }

  const [blockRows, slotRows, last] = await Promise.all([
    sql`SELECT * FROM mc_blocks WHERE end_at > ${from} AND start_at < ${to} ORDER BY start_at`,
    sql`SELECT * FROM mc_slots WHERE end_at > ${from} AND start_at < ${to} ORDER BY start_at`,
    getSetting<LastPlan | null>("scheduler_last", null),
  ]);
  const slots = slotRows.map(toSlot);

  // Names of tasks that are no longer open (finished work stays on the calendar as history).
  const missing = [...new Set(slots.map((s) => s.taskId).filter((id) => !byId.has(id)))];
  const doneNames = new Map<string, string>();
  if (missing.length) for (const r of await sql`SELECT id, name FROM mc_tasks WHERE id = ANY(${missing})`) doneNames.set(str(r.id), str(r.name));

  let busy: Busy[] = [];
  if (google.connected) {
    const key = `${from}|${to}|${settings.busyCalendarIds.join(",")}`;
    const hit = busyCache.get(key);
    if (hit && Date.now() - hit.at < 60_000) busy = hit.busy;
    else {
      try {
        busy = await busyTimes(from, to, settings.busyCalendarIds);
        busyCache.set(key, { at: Date.now(), busy });
      } catch (err) {
        warnings.push(`Couldn't read busy times from Google: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // A meeting was added, moved or cancelled in Google since the last plan: re-plan in the background
  // so blocks and suggestions move around it (the calendar picks the new plan up on its next refresh).
  if (google.connected && last?.meetings && last.until && Date.now() - Date.parse(last.at) > 60_000) {
    const nowISO = new Date().toISOString();
    const since = from > nowISO ? from : nowISO; // only what this week shows, from now on
    const until = to < last.until ? to : last.until;
    const inWindow = (k: string) => {
      const [a, b] = k.split("|");
      return b > since && a < until;
    };
    const seen = busy.map((b) => `${new Date(b.start).toISOString()}|${new Date(b.end).toISOString()}`).filter(inWindow).sort().join(",");
    const planned = last.meetings.map((k) => k.split("|").map((x) => new Date(x).toISOString()).join("|")).filter(inWindow).sort().join(",");
    if (from < until && seen !== planned) after(() => runSchedule({ push: "now" }).then(() => undefined).catch((err) => console.error("re-plan after a meeting change failed", err)));
  }

  let spans: Span[] = [];
  try {
    spans = await computeSpans(sql as never, tasks, settings, days[0], days[6]);
  } catch (err) {
    warnings.push(`Couldn't work out the missions: ${err instanceof Error ? err.message : String(err)}`);
  }
  const risky = new Set((last?.atRisk ?? []).map((a) => a.taskId));
  const now = Date.now();
  return {
    start,
    days,
    timeZone: tz,
    now: new Date(now).toISOString(),
    settings,
    google,
    database: true,
    busy,
    blocks: blockRows.map(toBlock).map(({ id, label, start, end, departmentIds, taskIds, knowHowOnly, kind, planKey }) => ({
      id, label, start, end, departmentIds, taskIds, knowHowOnly, kind, planKey, report: last?.overflowByBlock[id] ?? null,
    })),
    slots: slots.map((s) => ({
      id: s.id,
      taskId: s.taskId,
      blockId: s.blockId,
      start: s.start,
      end: s.end,
      pinned: s.pinned,
      taskName: byId.get(s.taskId)?.name ?? doneNames.get(s.taskId) ?? "Finished task",
      atRisk: risky.has(s.taskId),
      inProgress: Date.parse(s.start) <= now && now < Date.parse(s.end),
    })),
    lastPlanAt: last?.at ?? null,
    atRisk: (last?.atRisk ?? []).filter((a) => byId.has(a.taskId)).map((a) => ({ ...a, task: toWeekTask(byId.get(a.taskId)!) })),
    noLength,
    noRoom: (last?.unscheduled ?? [])
      .filter((u) => u.reason === "no-room" && byId.has(u.taskId))
      .map((u) => ({ ...u, task: toWeekTask(byId.get(u.taskId)!) })),
    spans,
    warnings,
  };
}
