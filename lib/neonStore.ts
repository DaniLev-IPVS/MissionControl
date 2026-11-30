import "server-only";
import { after } from "next/server";
import { focusFromNotion, FOCUS_NOTION, LEVELS, type Focus, type Level } from "./config";
import { dayOrNull, iso, mcdb, mcdbOrThrow, numOrNull, str, strOrNull, type Row } from "./db";
import type { DbDepartment, DbNewTask, DbSprint, DbTask, DbTaskPatch, SprintStatus } from "./db-types";
import type { Day, DayStats, Department, DoneItem, NewTask, Task, TaskPatch, TreeTask } from "./types";

// The personal board on Neon. Same shapes as lib/notion.ts, so the board, the planner and
// GPT Live don't know which one they're talking to. The Influity board stays on Notion.

const asLevel = (v: unknown): Level | null => ((LEVELS as readonly string[]).includes(str(v)) ? (str(v) as Level) : null);
// Focus is stored by its key ("main"); rows imported from Notion may hold the label ("Main").
const asFocus = (v: unknown): Focus | null => {
  const s = str(v);
  if (!s) return null;
  return (s in FOCUS_NOTION ? (s as Focus) : focusFromNotion(s)) ?? null;
};
const arr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const TASK_COLS = `t.*, t.created_at::text AS created_text, t.updated_at::text AS updated_text,
  COALESCE((SELECT array_agg(department_id) FROM mc_task_departments d WHERE d.task_id = t.id), '{}') AS department_ids,
  COALESCE((SELECT array_agg(blocked_by_id) FROM mc_task_blockers b WHERE b.task_id = t.id), '{}') AS blocked_by_ids`;

function toTask(r: Row): Task {
  return {
    id: str(r.id),
    board: "personal",
    url: "",
    name: str(r.name) || "Untitled",
    status: strOrNull(r.status),
    priority: strOrNull(r.priority),
    level: asLevel(r.level),
    due: strOrNull(r.due),
    start: strOrNull(r.start_date),
    estMin: numOrNull(r.est_min),
    departmentIds: arr(r.department_ids),
    parentId: strOrNull(r.parent_id),
    sprintId: strOrNull(r.sprint_id),
    focus: asFocus(r.focus),
    focusOrder: numOrNull(r.focus_order),
    noise: r.noise === true,
    idleSince: strOrNull(r.idle_since),
    idleReminder: strOrNull(r.idle_reminder),
    idleMinutes: Number(r.idle_minutes) || 0,
    idleLog: str(r.idle_log),
    doneAt: strOrNull(r.done_at),
    doneAs: (strOrNull(r.done_as) as Task["doneAs"]) ?? null,
    missedOn: strOrNull(r.missed_on),
    createdAt: new Date(str(r.created_text)).toISOString(),
    editedAt: new Date(str(r.updated_text)).toISOString(),
  };
}

export function toDbTask(r: Row): DbTask {
  const t = toTask(r);
  return {
    id: t.id,
    name: t.name,
    status: t.status ?? "To Start",
    priority: t.priority,
    level: t.level,
    due: t.due,
    start: t.start ?? null,
    estMin: t.estMin,
    estByAi: r.est_by_ai === true,
    parentId: t.parentId,
    sprintId: t.sprintId,
    departmentIds: t.departmentIds,
    blockedByIds: arr(r.blocked_by_ids),
    focus: t.focus,
    noise: t.noise,
    doneAt: t.doneAt,
    position: Number(r.position) || 0,
    createdAt: t.createdAt,
    updatedAt: t.editedAt,
  };
}

const OPEN = `t.deleted_at IS NULL AND t.status NOT IN ('Done', 'Cancelled')`;

// ---- Board reads ---------------------------------------------------------------------

export async function fetchOpenTasks(): Promise<Task[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(`SELECT ${TASK_COLS} FROM mc_tasks t WHERE ${OPEN}`);
  return rows.map(toTask);
}

export async function fetchDoneSince(sinceISO: string): Promise<DoneItem[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(
    `SELECT ${TASK_COLS} FROM mc_tasks t WHERE t.deleted_at IS NULL AND t.status = 'Done'
     AND (t.done_at >= $1 OR (t.done_at IS NULL AND t.updated_at >= $2::timestamptz))`,
    [sinceISO.slice(0, 10), sinceISO],
  );
  const since = Date.parse(sinceISO);
  return rows
    .map(toTask)
    .filter((t) => !t.doneAt || (t.doneAt.length <= 10 ? t.doneAt >= sinceISO.slice(0, 10) : Date.parse(t.doneAt) >= since))
    .map((t) => ({ id: t.id, name: t.name, doneAs: t.doneAs, focus: t.focus, noise: t.noise }));
}

export async function fetchAllTasks(): Promise<TreeTask[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(`SELECT ${TASK_COLS} FROM mc_tasks t WHERE t.deleted_at IS NULL`);
  return rows.map(toTask).map((t) => {
    const finished = t.status === "Done" || t.status === "Cancelled";
    return {
      id: t.id, board: t.board, name: t.name, status: t.status, level: t.level, parentId: t.parentId,
      departmentIds: t.departmentIds, due: t.due, createdAt: t.createdAt, url: t.url,
      doneAt: t.doneAt ?? (finished ? t.editedAt : null),
    };
  });
}

export async function fetchDepartments(): Promise<Department[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT id, name FROM mc_departments WHERE NOT archived ORDER BY position, name`;
  return rows.map((r) => ({ id: str(r.id), name: str(r.name) }));
}

export async function fetchCurrentSprintId(): Promise<string | null> {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT id FROM mc_sprints WHERE status = 'Current' ORDER BY start_date DESC NULLS LAST LIMIT 1`;
  return rows.length ? str(rows[0].id) : null;
}

export async function fetchTitle(id: string): Promise<string> {
  const sql = await mcdb();
  if (!sql) return "Untitled";
  const rows = await sql`SELECT name FROM mc_tasks WHERE id = ${id} UNION ALL SELECT name FROM mc_sprints WHERE id = ${id} LIMIT 1`;
  return rows.length ? str(rows[0].name) : "Untitled";
}

/** Which of these ids are tasks in Neon (the rest live on the Influity board in Notion). */
export async function neonTaskIds(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT id FROM mc_tasks WHERE id = ANY(${ids})`;
  return new Set(rows.map((r) => str(r.id)));
}

// ---- Day log -------------------------------------------------------------------------

const DAY_COLS = `id, date::text AS day, signed_in, signed_out, planned, done, signal_done, noise_done, planned_done,
  carried_over, idle_minutes, planned_ids, done_ids, notes`;

function toDay(r: Row): Day {
  return {
    id: str(r.id),
    date: str(r.day),
    signedIn: strOrNull(r.signed_in),
    signedOut: strOrNull(r.signed_out),
    planned: Number(r.planned) || 0,
    done: Number(r.done) || 0,
    signalDone: Number(r.signal_done) || 0,
    noiseDone: Number(r.noise_done) || 0,
    plannedDone: Number(r.planned_done) || 0,
    carriedOver: Number(r.carried_over) || 0,
    idleMinutes: Number(r.idle_minutes) || 0,
    plannedIds: arr(r.planned_ids),
    notes: str(r.notes),
  };
}

export async function fetchDays(sinceDay: string): Promise<Day[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(`SELECT ${DAY_COLS} FROM mc_days WHERE date >= $1::date ORDER BY date DESC`, [sinceDay]);
  return rows.map(toDay);
}

export async function createDay(day: string, signedIn: string, plannedIds: string[]): Promise<string> {
  const sql = await mcdbOrThrow();
  const rows = await sql`INSERT INTO mc_days (date, signed_in, planned, planned_ids)
    VALUES (${day}::date, ${signedIn}, ${plannedIds.length}, ${plannedIds})
    ON CONFLICT (date) DO UPDATE SET signed_in = EXCLUDED.signed_in, planned = EXCLUDED.planned, planned_ids = EXCLUDED.planned_ids
    RETURNING id`;
  return str(rows[0].id);
}

export async function updateDay(
  id: string,
  patch: Partial<DayStats> & { signedIn?: string | null; signedOut?: string | null; notes?: string; plannedIds?: string[] },
) {
  const sql = await mcdbOrThrow();
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (patch.signedIn !== undefined) set("signed_in", patch.signedIn);
  if (patch.signedOut !== undefined) set("signed_out", patch.signedOut);
  if (patch.notes !== undefined) set("notes", patch.notes);
  if (patch.plannedIds !== undefined) {
    set("planned_ids", patch.plannedIds);
    set("planned", patch.plannedIds.length);
  }
  const nums: [keyof DayStats, string][] = [
    ["done", "done"], ["signalDone", "signal_done"], ["noiseDone", "noise_done"], ["plannedDone", "planned_done"],
    ["carriedOver", "carried_over"], ["idleMinutes", "idle_minutes"],
  ];
  for (const [k, col] of nums) if (patch[k] !== undefined) set(col, patch[k]);
  if (patch.doneIds !== undefined) set("done_ids", patch.doneIds);
  if (!sets.length) return;
  vals.push(id);
  await sql.query(`UPDATE mc_days SET ${sets.join(", ")} WHERE id = $${vals.length}`, vals);
}

// ---- Task writes ---------------------------------------------------------------------

const COLUMN: Record<string, string> = {
  name: "name", status: "status", priority: "priority", due: "due", focus: "focus", focusOrder: "focus_order",
  noise: "noise", idleSince: "idle_since", idleReminder: "idle_reminder", idleMinutes: "idle_minutes",
  idleLog: "idle_log", doneAt: "done_at", doneAs: "done_as", missedOn: "missed_on",
  // Database view fields
  level: "level", estMin: "est_min", estByAi: "est_by_ai", parentId: "parent_id", sprintId: "sprint_id",
  position: "position", start: "start_date",
};

type AnyPatch = Omit<TaskPatch, "status"> & Omit<DbTaskPatch, "status"> & { status?: string | null };

/** Update one task. Relations given in the patch (departments, blockers) are replaced. */
export async function updateTask(id: string, patch: AnyPatch) {
  const sql = await mcdbOrThrow();
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = COLUMN[k];
    if (!col || v === undefined || (k === "status" && v === null)) continue;
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  }
  // A length set by hand is no longer the AI's guess.
  if (patch.estMin !== undefined && patch.estByAi === undefined) sets.push("est_by_ai = false");
  // Finishing from the Database view stamps the done time the board uses.
  if (patch.status && patch.doneAt === undefined) {
    if (patch.status === "Done") sets.push(`done_at = COALESCE(done_at, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`);
    else if (patch.status !== "Cancelled") sets.push("done_at = NULL");
  }
  if (sets.length) {
    vals.push(id);
    await sql.query(`UPDATE mc_tasks SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
  }
  if (patch.departmentIds) {
    await sql`DELETE FROM mc_task_departments WHERE task_id = ${id}`;
    if (patch.departmentIds.length)
      await sql`INSERT INTO mc_task_departments (task_id, department_id) SELECT ${id}, unnest(${patch.departmentIds}::text[]) ON CONFLICT DO NOTHING`;
  }
  if (patch.blockedByIds) {
    await sql`DELETE FROM mc_task_blockers WHERE task_id = ${id}`;
    const others = patch.blockedByIds.filter((b) => b !== id);
    if (others.length)
      await sql`INSERT INTO mc_task_blockers (task_id, blocked_by_id) SELECT ${id}, unnest(${others}::text[]) ON CONFLICT DO NOTHING`;
  }
}

/** Create a task (from the board or the Database view). Returns its id. */
export async function createTask(t: (NewTask | DbNewTask) & { focus?: Focus | null; focusOrder?: number | null; noise?: boolean }, sprintId: string | null) {
  const sql = await mcdbOrThrow();
  const status = ("status" in t && t.status) || "To Start";
  const rows = await sql`INSERT INTO mc_tasks
    (name, status, priority, level, due, est_min, parent_id, sprint_id, focus, focus_order, noise, position)
    VALUES (${t.name}, ${status}, ${t.priority ?? null}, ${t.level ?? null}, ${t.due ?? null},
      ${("estMin" in t ? t.estMin : null) ?? null}, ${t.parentId ?? null},
      ${("sprintId" in t && t.sprintId !== undefined ? t.sprintId : sprintId) ?? null},
      ${t.focus ?? null}, ${t.focusOrder ?? null}, ${t.noise ?? false},
      ${Date.now() / 1000})
    RETURNING id`;
  const id = str(rows[0].id);
  // A sub-item takes its parent's departments when none are given, like the board does.
  let depts = t.departmentIds ?? [];
  if (!depts.length && t.parentId) {
    const parent = await sql`SELECT department_id FROM mc_task_departments WHERE task_id = ${t.parentId}`;
    depts = parent.map((r) => str(r.department_id));
  }
  if (depts.length)
    await sql`INSERT INTO mc_task_departments (task_id, department_id) SELECT ${id}, unnest(${depts}::text[]) ON CONFLICT DO NOTHING`;
  // A new task with no length gets the AI's guess right after the response (projects and
  // missions add up their tasks instead).
  const est = "estMin" in t ? t.estMin : null;
  if (!est && (t.level ?? "task") === "task") {
    try {
      after(async () => (await import("./estimate")).estimateTasks([id]));
    } catch {
      // Outside a request (a script): no background guess.
    }
  }
  return id;
}

/** Soft delete: the task and everything under it leave every view (kept for 30 days in the table). */
export async function deleteTasks(ids: string[]) {
  const sql = await mcdbOrThrow();
  await sql`WITH RECURSIVE sub AS (
      SELECT id FROM mc_tasks WHERE id = ANY(${ids})
      UNION SELECT t.id FROM mc_tasks t JOIN sub ON t.parent_id = sub.id
    ) UPDATE mc_tasks SET deleted_at = now(), updated_at = now() WHERE id IN (SELECT id FROM sub)`;
}

// ---- Database view reads -------------------------------------------------------------

/** Every task for the Database view: open ones, plus finished ones from the last `doneDays` days. */
export async function fetchDbTasks(doneDays = 120): Promise<DbTask[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(
    `SELECT ${TASK_COLS} FROM mc_tasks t WHERE t.deleted_at IS NULL
     AND (t.status NOT IN ('Done', 'Cancelled') OR t.updated_at >= now() - ($1 || ' days')::interval
          OR t.sprint_id IN (SELECT id FROM mc_sprints WHERE status IN ('Current', 'Last')))
     ORDER BY t.position, t.created_at`,
    [String(doneDays)],
  );
  return rows.map(toDbTask);
}

export function toDbSprint(r: Row): DbSprint {
  return {
    id: str(r.id),
    number: numOrNull(r.number),
    name: str(r.name),
    startDate: dayOrNull(r.start_text ?? r.start_date),
    endDate: dayOrNull(r.end_text ?? r.end_date),
    status: (str(r.status) || "Future") as SprintStatus,
    goal: str(r.goal),
  };
}

export const SPRINT_COLS = `id, number, name, start_date::text AS start_text, end_date::text AS end_text, status, goal`;

export async function fetchSprints(): Promise<DbSprint[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(`SELECT ${SPRINT_COLS} FROM mc_sprints ORDER BY start_date DESC NULLS FIRST, number DESC NULLS LAST`);
  return rows.map(toDbSprint);
}

export async function fetchDbDepartments(): Promise<DbDepartment[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT * FROM mc_departments ORDER BY archived, position, name`;
  return rows.map((r) => ({
    id: str(r.id),
    name: str(r.name),
    color: str(r.color) || "gray",
    status: str(r.status) || "Active",
    position: Number(r.position) || 0,
    archived: r.archived === true,
  }));
}

// ---- Departments and sprints ---------------------------------------------------------

export async function createDepartment(name: string, color: string) {
  const sql = await mcdbOrThrow();
  const rows = await sql`INSERT INTO mc_departments (name, color, position)
    VALUES (${name}, ${color}, (SELECT COALESCE(MAX(position), 0) + 1 FROM mc_departments)) RETURNING id`;
  return str(rows[0].id);
}

export async function updateDepartment(id: string, patch: Partial<Pick<DbDepartment, "name" | "color" | "status" | "position" | "archived">>) {
  const sql = await mcdbOrThrow();
  const map: Record<string, string> = { name: "name", color: "color", status: "status", position: "position", archived: "archived" };
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!map[k] || v === undefined) continue;
    vals.push(v);
    sets.push(`${map[k]} = $${vals.length}`);
  }
  if (!sets.length) return;
  vals.push(id);
  await sql.query(`UPDATE mc_departments SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
}

export async function createSprint(s: { name: string; startDate: string | null; endDate: string | null; status: SprintStatus; goal?: string }) {
  const sql = await mcdbOrThrow();
  const rows = await sql`INSERT INTO mc_sprints (number, name, start_date, end_date, status, goal)
    VALUES ((SELECT COALESCE(MAX(number), 0) + 1 FROM mc_sprints), ${s.name}, ${s.startDate}::date, ${s.endDate}::date, ${s.status}, ${s.goal ?? ""})
    RETURNING id`;
  return str(rows[0].id);
}

export async function updateSprint(id: string, patch: Partial<Pick<DbSprint, "name" | "startDate" | "endDate" | "status" | "goal">>) {
  const sql = await mcdbOrThrow();
  const map: Record<string, string> = { name: "name", startDate: "start_date", endDate: "end_date", status: "status", goal: "goal" };
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!map[k] || v === undefined) continue;
    vals.push(v);
    sets.push(`${map[k]} = $${vals.length}${k.endsWith("Date") ? "::date" : ""}`);
  }
  if (!sets.length) return;
  // Only one sprint is Current at a time.
  if (patch.status === "Current") await sql`UPDATE mc_sprints SET status = 'Last' WHERE status = 'Current' AND id <> ${id}`;
  vals.push(id);
  await sql.query(`UPDATE mc_sprints SET ${sets.join(", ")}, updated_at = now() WHERE id = $${vals.length}`, vals);
}

export async function deleteSprint(id: string) {
  const sql = await mcdbOrThrow();
  await sql`UPDATE mc_tasks SET sprint_id = NULL, updated_at = now() WHERE sprint_id = ${id}`;
  await sql`DELETE FROM mc_sprints WHERE id = ${id}`;
}

export { iso };
