import "server-only";
import type { PageObjectResponse } from "@notionhq/client";
import { DAYS_DATA_SOURCE_ID, DEPARTMENTS_DATA_SOURCE_ID, SPRINTS_DATA_SOURCE_ID, TASKS_DATA_SOURCE_ID } from "./config";
import { mcdbOrThrow, NEON_BOARD, setSetting } from "./db";
import { fetchAllPages, levelsUseOldNames, toDay, toTask } from "./notion";

// Copies the personal board out of Notion into Neon: departments, sprints, every task (finished
// ones too) with its relations, and the day log. Each row keeps its Notion page id as its id, so
// delegations, objectives, worries and the day log still point at the right task.
//
// Safe to run again while Notion is still the source: rows are overwritten with Notion's values
// and tasks that are gone from Notion are removed. Once the board runs on Neon it refuses to run,
// because Notion would then overwrite newer work.

type Prop = PageObjectResponse["properties"][string];
const titleOf = (p: PageObjectResponse) => {
  const prop = Object.values(p.properties).find((x) => x.type === "title");
  return prop?.type === "title" ? prop.title.map((t) => t.plain_text).join("") || "Untitled" : "Untitled";
};
const statusName = (p?: Prop) => (p?.type === "status" ? (p.status?.name ?? null) : null);
const dateRange = (p?: Prop) => (p?.type === "date" ? { start: p.date?.start ?? null, end: p.date?.end ?? null } : { start: null, end: null });
const num = (p?: Prop) => (p?.type === "number" ? p.number : p?.type === "unique_id" ? p.unique_id.number : null);
const relation = (p?: Prop) => (p?.type === "relation" ? p.relation.map((r) => r.id) : []);

export type ImportResult = { departments: number; sprints: number; tasks: number; days: number; removed: number };

export async function importFromNotion({ force = false } = {}): Promise<ImportResult> {
  if (NEON_BOARD && !force) throw new Error("The board already runs on Neon, so importing from Notion would overwrite newer changes.");
  if (!process.env.NOTION_TOKEN) throw new Error("NOTION_TOKEN isn't set, so there's nothing to import from.");
  const sql = await mcdbOrThrow();

  const [deptPages, sprintPages, taskPages, dayPages, oldNames] = await Promise.all([
    fetchAllPages(DEPARTMENTS_DATA_SOURCE_ID),
    fetchAllPages(SPRINTS_DATA_SOURCE_ID),
    fetchAllPages(TASKS_DATA_SOURCE_ID),
    fetchAllPages(DAYS_DATA_SOURCE_ID),
    levelsUseOldNames(),
  ]);

  // ---- Departments
  const depts = deptPages.map((p, i) => {
    const status = statusName(p.properties["Status"]);
    return { id: p.id, name: titleOf(p), status: status === "Canceled" ? "Archived" : "Active", archived: status === "Canceled", position: i, notion_url: p.url };
  });
  await sql.query(
    `INSERT INTO mc_departments (id, name, status, archived, position, notion_url)
     SELECT id, name, status, archived, position, notion_url FROM jsonb_to_recordset($1::jsonb)
       AS x(id text, name text, status text, archived boolean, position float8, notion_url text)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, archived = EXCLUDED.archived,
       notion_url = EXCLUDED.notion_url, updated_at = now()`,
    [JSON.stringify(depts)],
  );

  // ---- Sprints
  const sprints = sprintPages.map((p) => {
    const d = dateRange(p.properties["Dates"]);
    return {
      id: p.id,
      number: num(p.properties["Sprint ID"]),
      name: titleOf(p),
      start_date: d.start?.slice(0, 10) ?? null,
      end_date: (d.end ?? null)?.slice(0, 10) ?? null,
      status: statusName(p.properties["Sprint status"]) ?? "Future",
      notion_url: p.url,
    };
  });
  await sql.query(
    `INSERT INTO mc_sprints (id, number, name, start_date, end_date, status, notion_url)
     SELECT id, number, name, start_date, end_date, status, notion_url FROM jsonb_to_recordset($1::jsonb)
       AS x(id text, number int, name text, start_date date, end_date date, status text, notion_url text)
     ON CONFLICT (id) DO UPDATE SET number = EXCLUDED.number, name = EXCLUDED.name, start_date = EXCLUDED.start_date,
       end_date = EXCLUDED.end_date, status = EXCLUDED.status, notion_url = EXCLUDED.notion_url, updated_at = now()`,
    [JSON.stringify(sprints)],
  );

  // ---- Tasks (the hidden Mission Control data row is already left out by fetchAllPages)
  // The board's rules hold for imports too (the database refuses anything else): only tasks keep a
  // priority, a task's length is 5 to 240 minutes, and parents are written before their children.
  const tasks = sortParentsFirst(taskPages.map((p, i) => {
    const t = toTask(p, oldNames);
    return {
      id: t.id, name: t.name, status: t.status ?? "To Start", priority: t.level === "project" || t.level === "mission" ? null : t.priority,
      level: t.level, due: t.due,
      est_min: t.estMin === null ? null : t.level === "task" ? Math.min(240, Math.max(5, Math.round(t.estMin))) : Math.round(t.estMin),
      parent_id: t.parentId, sprint_id: t.sprintId,
      focus: t.focus, focus_order: t.focusOrder, noise: t.noise, idle_since: t.idleSince, idle_reminder: t.idleReminder,
      idle_minutes: Math.round(t.idleMinutes), idle_log: t.idleLog, done_at: t.doneAt, done_as: t.doneAs,
      missed_on: t.missedOn, position: i, notion_url: p.url, created_at: t.createdAt, updated_at: t.editedAt,
    };
  }));
  // In chunks: one request per few hundred rows keeps each statement small.
  for (let i = 0; i < tasks.length; i += 300) {
    await sql.query(
      `INSERT INTO mc_tasks (id, name, status, priority, level, due, est_min, parent_id, sprint_id, focus, focus_order, noise,
         idle_since, idle_reminder, idle_minutes, idle_log, done_at, done_as, missed_on, position, notion_url, created_at, updated_at, deleted_at)
       SELECT id, name, status, priority, level, due, est_min, parent_id, sprint_id, focus, focus_order, noise,
         idle_since, idle_reminder, idle_minutes, idle_log, done_at, done_as, missed_on, position, notion_url, created_at, updated_at, NULL
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, name text, status text, priority text, level text, due text, est_min int,
         parent_id text, sprint_id text, focus text, focus_order float8, noise boolean, idle_since text, idle_reminder text,
         idle_minutes int, idle_log text, done_at text, done_as text, missed_on text, position float8, notion_url text,
         created_at timestamptz, updated_at timestamptz)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, priority = EXCLUDED.priority,
         level = EXCLUDED.level, due = EXCLUDED.due, est_min = EXCLUDED.est_min, parent_id = EXCLUDED.parent_id,
         sprint_id = EXCLUDED.sprint_id, focus = EXCLUDED.focus, focus_order = EXCLUDED.focus_order, noise = EXCLUDED.noise,
         idle_since = EXCLUDED.idle_since, idle_reminder = EXCLUDED.idle_reminder, idle_minutes = EXCLUDED.idle_minutes,
         idle_log = EXCLUDED.idle_log, done_at = EXCLUDED.done_at, done_as = EXCLUDED.done_as, missed_on = EXCLUDED.missed_on,
         notion_url = EXCLUDED.notion_url, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at, deleted_at = NULL`,
      [JSON.stringify(tasks.slice(i, i + 300))],
    );
  }
  const ids = tasks.map((t) => t.id);
  const removed = await sql`UPDATE mc_tasks SET deleted_at = now()
    WHERE notion_url IS NOT NULL AND deleted_at IS NULL AND NOT (id = ANY(${ids})) RETURNING id`;

  // Relations: departments and blockers, replaced for every imported task.
  const links = taskPages.flatMap((p) =>
    relation(p.properties["Departments"] ?? p.properties["My Projects"]).map((d) => ({ task_id: p.id, department_id: d })),
  );
  const blockers = taskPages.flatMap((p) => relation(p.properties["Blocked by"]).map((b) => ({ task_id: p.id, blocked_by_id: b })));
  await sql`DELETE FROM mc_task_departments WHERE task_id = ANY(${ids})`;
  await sql`DELETE FROM mc_task_blockers WHERE task_id = ANY(${ids})`;
  for (let i = 0; i < links.length; i += 1000)
    await sql.query(
      `INSERT INTO mc_task_departments SELECT task_id, department_id FROM jsonb_to_recordset($1::jsonb) AS x(task_id text, department_id text) ON CONFLICT DO NOTHING`,
      [JSON.stringify(links.slice(i, i + 1000))],
    );
  for (let i = 0; i < blockers.length; i += 1000)
    await sql.query(
      `INSERT INTO mc_task_blockers SELECT task_id, blocked_by_id FROM jsonb_to_recordset($1::jsonb) AS x(task_id text, blocked_by_id text) ON CONFLICT DO NOTHING`,
      [JSON.stringify(blockers.slice(i, i + 1000))],
    );

  // ---- Day log
  const days = dayPages
    .map((p) => {
      const d = toDay(p);
      const doneIds = relation(p.properties["Done Tasks"]);
      return d.date
        ? {
            id: d.id, date: d.date, signed_in: d.signedIn, signed_out: d.signedOut, planned: d.planned, done: d.done,
            signal_done: d.signalDone, noise_done: d.noiseDone, planned_done: d.plannedDone, carried_over: d.carriedOver,
            idle_minutes: Math.round(d.idleMinutes), planned_ids: d.plannedIds, done_ids: doneIds, notes: d.notes,
          }
        : null;
    })
    .filter(Boolean);
  if (days.length)
    await sql.query(
      `INSERT INTO mc_days (id, date, signed_in, signed_out, planned, done, signal_done, noise_done, planned_done, carried_over,
         idle_minutes, planned_ids, done_ids, notes)
       SELECT id, date, signed_in, signed_out, planned, done, signal_done, noise_done, planned_done, carried_over,
         idle_minutes, ARRAY(SELECT jsonb_array_elements_text(planned_ids)), ARRAY(SELECT jsonb_array_elements_text(done_ids)), notes
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, date date, signed_in text, signed_out text, planned int, done int,
         signal_done int, noise_done int, planned_done int, carried_over int, idle_minutes int, planned_ids jsonb, done_ids jsonb, notes text)
       ON CONFLICT (date) DO UPDATE SET signed_in = EXCLUDED.signed_in, signed_out = EXCLUDED.signed_out, planned = EXCLUDED.planned,
         done = EXCLUDED.done, signal_done = EXCLUDED.signal_done, noise_done = EXCLUDED.noise_done,
         planned_done = EXCLUDED.planned_done, carried_over = EXCLUDED.carried_over, idle_minutes = EXCLUDED.idle_minutes,
         planned_ids = EXCLUDED.planned_ids, done_ids = EXCLUDED.done_ids, notes = EXCLUDED.notes`,
      [JSON.stringify(days)],
    );

  const result: ImportResult = { departments: depts.length, sprints: sprints.length, tasks: tasks.length, days: days.length, removed: removed.length };
  await setSetting("lastImport", { at: new Date().toISOString(), counts: result });
  return result;
}

/** Rows ordered so every parent comes before the items under it (the rules check parents). */
function sortParentsFirst<T extends { id: string; parent_id: string | null }>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const depth = (r: T) => {
    let d = 0;
    for (let p = r.parent_id, seen = new Set<string>(); p && byId.has(p) && !seen.has(p) && d < 20; p = byId.get(p)!.parent_id) { seen.add(p); d++; }
    return d;
  };
  return rows.map((r) => [depth(r), r] as const).sort((a, b) => a[0] - b[0]).map(([, r]) => r);
}
