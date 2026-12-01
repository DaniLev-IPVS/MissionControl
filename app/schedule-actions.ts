"use server";

import { updateTag } from "next/cache";
import { BOARD_TAG } from "@/lib/config";
import { mcdbOrThrow } from "@/lib/db";
import { saveEstimates, suggestEstimates, type EstimateResult } from "@/lib/estimate";
import { disconnect, listCalendars, type GoogleCalendar } from "@/lib/google";
import type { ReflowNote } from "@/lib/reflow";
import { BLOCK_KINDS, parseSchedulerSettings, zonedInstant, type BlockKind } from "@/lib/schedule";
import { loadSchedulerSettings, runSchedule as run, saveSchedulerSettings, type ScheduleSummary } from "@/lib/scheduler";

// The Calendar view's edits. Server actions are reachable by POST, so validate everything.
// Errors come back as values: production hides thrown messages from the browser.

export type ActionResult = { ok: true; summary?: ScheduleSummary; reflow?: ReflowNote[] } | { ok: false; error: string };

const ID = /^[\w-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const isISO = (s: unknown): s is string => typeof s === "string" && s.length <= 40 && !Number.isNaN(Date.parse(s));
const MAX_BLOCK_MS = 16 * 3600_000;

async function wrap(fn: () => Promise<ScheduleSummary | void>, reflow?: ReflowNote[]): Promise<ActionResult> {
  try {
    const summary = await fn();
    const extra = reflow?.length ? { reflow } : {};
    return summary ? { ok: true, summary, ...extra } : { ok: true, ...extra };
  } catch (err) {
    console.error("calendar action failed", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Re-plan now (slots are written before this returns); the Google push runs after the response. */
const replan = () => run({ push: "after" });

/** "Plan my calendar": pull Google moves, plan, write, push. */
export async function runSchedule(): Promise<ActionResult> {
  return wrap(async () => {
    const summary = await run({ push: "now" });
    if (!summary.ok) throw new Error(summary.message ?? "Planning failed");
    return summary;
  });
}

// ---- Blocks -------------------------------------------------------------------------------------------

export type BlockInput = {
  day: string; // YYYY-MM-DD in the scheduler's time zone
  start: string; // HH:MM
  end: string; // HH:MM ("24:00" = midnight)
  label: string;
  departmentIds: string[];
  taskIds?: string[];
  knowHowOnly: boolean;
  kind?: BlockKind;
};

async function cleanBlock(b: BlockInput) {
  if (!b || typeof b !== "object") throw new Error("Bad block");
  if (typeof b.day !== "string" || !DAY.test(b.day) || Number.isNaN(Date.parse(`${b.day}T12:00:00Z`))) throw new Error("Bad day");
  if (typeof b.start !== "string" || !HHMM.test(b.start) || typeof b.end !== "string" || !HHMM.test(b.end)) throw new Error("Bad time");
  if (typeof b.label !== "string" || b.label.trim().length > 80) throw new Error("Bad label");
  const departmentIds = Array.isArray(b.departmentIds) ? b.departmentIds : [];
  const taskIds = Array.isArray(b.taskIds) ? b.taskIds : [];
  if (departmentIds.length > 20 || departmentIds.some((d) => typeof d !== "string" || !ID.test(d))) throw new Error("Bad department");
  if (taskIds.length > 50 || taskIds.some((d) => typeof d !== "string" || !ID.test(d))) throw new Error("Bad task");
  if (typeof b.knowHowOnly !== "boolean") throw new Error("Bad know-how switch");
  if (b.kind !== undefined && !(BLOCK_KINDS as readonly string[]).includes(b.kind)) throw new Error("Bad block kind");
  const kind: BlockKind = b.kind ?? (b.knowHowOnly ? "known" : "area");
  const { timeZone } = await loadSchedulerSettings();
  const start = zonedInstant(b.day, b.start, timeZone);
  const end = zonedInstant(b.day, b.end, timeZone);
  if (end <= start) throw new Error("The block has to end after it starts.");
  if (end - start > MAX_BLOCK_MS) throw new Error("A block can be 16 hours at most.");
  return {
    label: b.label.trim() || "Focus block",
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    departmentIds: [...new Set(departmentIds)],
    taskIds: [...new Set(taskIds)],
    knowHowOnly: kind === "known",
    kind,
  };
}

export async function createBlock(input: BlockInput): Promise<ActionResult> {
  return wrap(async () => {
    const b = await cleanBlock(input);
    const sql = await mcdbOrThrow();
    await sql`INSERT INTO mc_blocks (id, label, start_at, end_at, department_ids, task_ids, know_how_only, kind, google_dirty)
      VALUES (${crypto.randomUUID()}, ${b.label}, ${b.start}, ${b.end}, ${b.departmentIds}, ${b.taskIds}, ${b.knowHowOnly}, ${b.kind}, true)`;
    return replan();
  });
}

export async function updateBlock(id: string, input: BlockInput): Promise<ActionResult> {
  return wrap(async () => {
    if (typeof id !== "string" || !ID.test(id)) throw new Error("Bad id");
    const b = await cleanBlock(input);
    const sql = await mcdbOrThrow();
    const rows = await sql`UPDATE mc_blocks SET label = ${b.label},
      plan_start = CASE WHEN start_at = ${b.start}::timestamptz AND end_at = ${b.end}::timestamptz THEN plan_start END,
      plan_end = CASE WHEN start_at = ${b.start}::timestamptz AND end_at = ${b.end}::timestamptz THEN plan_end END,
      start_at = ${b.start}, end_at = ${b.end},
      department_ids = ${b.departmentIds}, task_ids = ${b.taskIds}, know_how_only = ${b.knowHowOnly}, kind = ${b.kind},
      google_dirty = true, updated_at = now() WHERE id = ${id} RETURNING id`;
    if (!rows.length) throw new Error("That block no longer exists.");
    return replan();
  });
}

export async function deleteBlock(id: string): Promise<ActionResult> {
  return wrap(async () => {
    if (typeof id !== "string" || !ID.test(id)) throw new Error("Bad id");
    const sql = await mcdbOrThrow();
    await sql.transaction([
      sql`INSERT INTO mc_google_trash (event_id) SELECT google_event_id FROM mc_blocks WHERE id = ${id} AND google_event_id IS NOT NULL ON CONFLICT DO NOTHING`,
      sql`UPDATE mc_slots SET block_id = NULL WHERE block_id = ${id}`,
      sql`DELETE FROM mc_blocks WHERE id = ${id}`,
    ]);
    return replan();
  });
}

// ---- Slots --------------------------------------------------------------------------------------------

/** Pin a slot where it is (the planner won't move it), or unpin it (it's free to move again). */
export async function pinSlot(id: string, pinned: boolean): Promise<ActionResult> {
  return wrap(async () => {
    if (typeof id !== "string" || !ID.test(id) || typeof pinned !== "boolean") throw new Error("Bad request");
    const sql = await mcdbOrThrow();
    const rows = await sql`UPDATE mc_slots SET pinned = ${pinned}, google_dirty = true, updated_at = now() WHERE id = ${id} RETURNING id`;
    if (!rows.length) throw new Error("That slot no longer exists.");
    return replan();
  });
}

/**
 * Move a slot to a new time. A moved slot is locked there; locked tasks already at that time are
 * pushed later, swapped into the old time or released to the planner (Claude decides, see lib/reflow.ts).
 */
export async function moveSlot(id: string, start: string, end: string): Promise<ActionResult> {
  const notes: ReflowNote[] = [];
  return wrap(async () => {
    if (typeof id !== "string" || !ID.test(id) || !isISO(start) || !isISO(end)) throw new Error("Bad request");
    const s = Date.parse(start);
    const e = Date.parse(end);
    if (e <= s) throw new Error("The slot has to end after it starts.");
    if (e - s > MAX_BLOCK_MS) throw new Error("A slot can be 16 hours at most.");
    if (Math.abs(s - Date.now()) > 400 * 86400_000) throw new Error("That's too far away.");
    const sql = await mcdbOrThrow();
    const [prev] = await sql`SELECT start_at, end_at FROM mc_slots WHERE id = ${id}`;
    const rows = await sql`UPDATE mc_slots SET start_at = ${new Date(s).toISOString()}, end_at = ${new Date(e).toISOString()},
      pinned = true, block_id = NULL, google_dirty = true, updated_at = now() WHERE id = ${id} RETURNING id`;
    if (!rows.length) throw new Error("That slot no longer exists.");
    const { resolveDrop } = await import("@/lib/reflow");
    const from = prev && Date.parse(String(prev.start_at)) > Date.now() ? { start: new Date(String(prev.start_at)).toISOString(), end: new Date(String(prev.end_at)).toISOString() } : null;
    notes.push(...(await resolveDrop(id, from)));
    return replan();
  }, notes);
}

/** Move or resize a block (dragged on the calendar). It stays where you put it, even if it came from the block plan. */
export async function moveBlock(id: string, start: string, end: string): Promise<ActionResult> {
  return wrap(async () => {
    if (typeof id !== "string" || !ID.test(id) || !isISO(start) || !isISO(end)) throw new Error("Bad request");
    const s = Date.parse(start);
    const e = Date.parse(end);
    if (e <= s || e - s > MAX_BLOCK_MS) throw new Error("A block runs from 5 minutes to 16 hours.");
    const sql = await mcdbOrThrow();
    const rows = await sql`UPDATE mc_blocks SET start_at = ${new Date(s).toISOString()}, end_at = ${new Date(e).toISOString()},
      plan_start = NULL, plan_end = NULL, google_dirty = true, updated_at = now() WHERE id = ${id} RETURNING id`;
    if (!rows.length) throw new Error("That block no longer exists.");
    return replan();
  });
}

// ---- Settings -----------------------------------------------------------------------------------------

export async function saveSettings(raw: unknown): Promise<ActionResult> {
  return wrap(async () => {
    const current = await loadSchedulerSettings();
    const patch = raw && typeof raw === "object" ? raw : {};
    const next = parseSchedulerSettings({ ...current, ...patch }, true);
    await saveSchedulerSettings(next);
    return replan();
  });
}

// ---- Lengths ------------------------------------------------------------------------------------------

/** Ask the AI for lengths of tasks that have none. Nothing is saved. */
export async function estimateMissing(): Promise<EstimateResult> {
  try {
    return await suggestEstimates();
  } catch (err) {
    console.error("estimating failed", err);
    return { ok: false, suggestions: [], message: err instanceof Error ? err.message : String(err) };
  }
}

export type AcceptResult = { ok: true; saved: string[]; skipped: { taskId: string; reason: string }[] } | { ok: false; error: string };

/** Save the accepted (possibly edited) lengths, then re-plan. */
export async function acceptEstimates(items: { taskId: string; minutes: number }[]): Promise<AcceptResult> {
  try {
    if (!Array.isArray(items) || items.length > 100) throw new Error("Bad request");
    const clean = items.map((i) => {
      if (!i || typeof i.taskId !== "string" || !ID.test(i.taskId)) throw new Error("Bad task");
      if (typeof i.minutes !== "number" || !Number.isFinite(i.minutes) || i.minutes < 5 || i.minutes > 480)
        throw new Error("A length has to be between 5 and 480 minutes.");
      return { taskId: i.taskId, minutes: Math.round(i.minutes) };
    });
    const res = await saveEstimates(clean);
    updateTag(BOARD_TAG); // the board shows lengths too
    if (res.saved.length) await replan();
    return { ok: true, ...res };
  } catch (err) {
    console.error("saving lengths failed", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---- Google -------------------------------------------------------------------------------------------

/** Forget the Google connection (the token is revoked; the calendar and its events stay in Google). */
export async function disconnectGoogle(): Promise<ActionResult> {
  return wrap(async () => {
    await disconnect();
  });
}

export type CalendarsResult = { ok: true; calendars: (GoogleCalendar & { selected: boolean })[] } | { ok: false; error: string };

/** Your Google calendars, and which of them count (their meetings show and are planned around). */
export async function googleCalendars(): Promise<CalendarsResult> {
  try {
    const [cals, settings] = await Promise.all([listCalendars(), loadSchedulerSettings()]);
    const on = new Set(settings.busyCalendarIds);
    return { ok: true, calendars: cals.map((c) => ({ ...c, selected: on.has(c.id) || (c.primary && on.has("primary")) })) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Turn a calendar on or off, then re-plan around the meetings that now count. */
export async function setCalendarSelected(calendarId: string, selected: boolean): Promise<ActionResult> {
  return wrap(async () => {
    if (typeof calendarId !== "string" || calendarId.length > 200 || typeof selected !== "boolean") throw new Error("Bad request");
    const [cals, current] = await Promise.all([listCalendars(), loadSchedulerSettings()]);
    const primaryId = cals.find((c) => c.primary)?.id;
    const ids = new Set(current.busyCalendarIds.map((id) => (id === "primary" && primaryId ? primaryId : id)));
    if (selected) ids.add(calendarId);
    else ids.delete(calendarId);
    const next = parseSchedulerSettings({ ...current, busyCalendarIds: [...ids] }, true);
    await saveSchedulerSettings(next);
    return replan();
  });
}
