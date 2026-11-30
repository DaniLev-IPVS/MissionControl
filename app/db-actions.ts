"use server";

import { updateTag } from "next/cache";
import { ALL_STATUSES, BOARD_TAG, LEVELS, PRIORITIES } from "@/lib/config";
import { mcdbOrThrow, NEON_BOARD } from "@/lib/db";
import {
  DB_TYPE,
  DEPARTMENT_COLORS,
  LAYOUTS_FOR,
  SPRINT_STATUSES,
  type DbNewTask,
  type DbTaskPatch,
  type SprintSettings,
  type ViewConfig,
} from "@/lib/db-types";
import { importFromNotion, type ImportResult } from "@/lib/importNotion";
import {
  createDepartment,
  createSprint,
  createTask,
  deleteSprint,
  deleteTasks,
  fetchCurrentSprintId,
  updateDepartment,
  updateSprint,
  updateTask,
} from "@/lib/neonStore";
import { reflowSoon } from "@/lib/scheduler";
import { rolloverSprints, saveSprintSettings } from "@/lib/sprints";

// Writes from the Database view. Server actions are reachable by POST, so validate everything.
// Errors come back as values: production hides thrown messages from the browser.

type Result<T = undefined> = { ok: true; value?: T } | { ok: false; error: string };

const ID = /^[\w-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = (list: readonly string[], v: unknown) => typeof v === "string" && list.includes(v);
const isISO = (s: unknown) => typeof s === "string" && s.length <= 40 && !Number.isNaN(Date.parse(s));

async function run<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    if (!NEON_BOARD) throw new Error("The board still runs on Notion. Import into Neon and switch first.");
    return { ok: true, value: await fn() };
  } catch (err) {
    console.error("database view write failed", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    updateTag(BOARD_TAG);
    updateTag("sprint");
    updateTag("departments");
  }
}

const ids = (v: unknown, what: string) => {
  if (!Array.isArray(v) || v.length > 200 || v.some((x) => typeof x !== "string" || !ID.test(x))) throw new Error(`Bad ${what}`);
  return v as string[];
};
const idOrNull = (v: unknown, what: string) => {
  if (v === null) return null;
  if (typeof v !== "string" || !ID.test(v)) throw new Error(`Bad ${what}`);
  return v;
};

function cleanTaskPatch(p: DbTaskPatch): DbTaskPatch {
  const c: DbTaskPatch = {};
  if (p.name !== undefined) {
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 500) throw new Error("Bad name");
    c.name = p.name.trim();
  }
  if (p.status !== undefined) {
    if (!oneOf(ALL_STATUSES, p.status)) throw new Error("Bad status");
    c.status = p.status;
  }
  if (p.priority !== undefined) {
    if (p.priority !== null && !oneOf(PRIORITIES, p.priority)) throw new Error("Bad priority");
    c.priority = p.priority;
  }
  if (p.level !== undefined) {
    if (p.level !== null && !oneOf(LEVELS, p.level)) throw new Error("Bad level");
    c.level = p.level;
  }
  if (p.due !== undefined) {
    if (p.due !== null && !DAY.test(p.due) && !isISO(p.due)) throw new Error("Bad due date");
    c.due = p.due;
  }
  if (p.estMin !== undefined) {
    if (p.estMin !== null && (!Number.isFinite(p.estMin) || p.estMin < 0 || p.estMin > 100000)) throw new Error("Bad length");
    c.estMin = p.estMin === null ? null : Math.round(p.estMin);
    c.estByAi = false;
  }
  if (p.parentId !== undefined) c.parentId = idOrNull(p.parentId, "parent");
  if (p.sprintId !== undefined) c.sprintId = idOrNull(p.sprintId, "sprint");
  if (p.departmentIds !== undefined) c.departmentIds = ids(p.departmentIds, "departments");
  if (p.blockedByIds !== undefined) c.blockedByIds = ids(p.blockedByIds, "blockers");
  if (p.position !== undefined) {
    if (!Number.isFinite(p.position)) throw new Error("Bad position");
    c.position = p.position;
  }
  return c;
}

const NEEDS_PARENT: Record<string, string> = { mission: "project", task: "mission" };

/** Levels nest one way only: project > mission > task. A missing parent is allowed (it shows
 *  under "Missions without a project"), a wrong one isn't. */
async function checkLevels(items: { id: string | null; level?: string | null; parentId?: string | null }[]) {
  const sql = await mcdbOrThrow();
  for (const it of items) {
    if (it.level === undefined && it.parentId === undefined) continue;
    let level = it.level ?? null;
    let parentId = it.parentId ?? null;
    if (it.id && (it.level === undefined || it.parentId === undefined)) {
      const [row] = await sql`SELECT level, parent_id FROM mc_tasks WHERE id = ${it.id}`;
      if (it.level === undefined) level = (row?.level as string) ?? null;
      if (it.parentId === undefined) parentId = (row?.parent_id as string) ?? null;
    }
    if (!parentId || !level) continue;
    if (level === "project") throw new Error("A project is the top line: it can't sit under another item.");
    const [parent] = await sql`SELECT name, level FROM mc_tasks WHERE id = ${parentId}`;
    const want = NEEDS_PARENT[level];
    if (want && parent && parent.level !== want)
      throw new Error(`A ${level} goes under a ${want}, and “${parent.name}” is a ${parent.level ?? "item with no level"}.`);
  }
}

/** Sprints are a timeline: once one has ended, nothing new goes into it. */
async function refuseClosedSprints(sprintIds: (string | null | undefined)[]) {
  const wanted = [...new Set(sprintIds.filter((x): x is string => typeof x === "string" && ID.test(x)))];
  if (!wanted.length) return;
  const sql = await mcdbOrThrow();
  const closed = await sql`SELECT name FROM mc_sprints WHERE id = ANY(${wanted}) AND status IN ('Last', 'Past')`;
  if (closed.length) throw new Error(`${closed[0].name} has ended, so tasks can't be added to it. Put them in the current or a coming sprint.`);
}

/** Edit tasks. A parent can't become its own descendant. */
export async function updateDbTasks(changes: { id: string; patch: DbTaskPatch }[]) {
  return run(async () => {
    if (!Array.isArray(changes) || changes.length > 300) throw new Error("Too many changes at once");
    const clean = changes.map((c) => {
      if (!ID.test(c.id)) throw new Error("Bad id");
      return { id: c.id, patch: cleanTaskPatch(c.patch) };
    });
    const sql = await mcdbOrThrow();
    await refuseClosedSprints(clean.map((c) => c.patch.sprintId));
    await checkLevels(clean.map((c) => ({ id: c.id, level: c.patch.level, parentId: c.patch.parentId })));
    for (const c of clean) {
      if (c.patch.parentId) {
        if (c.patch.parentId === c.id) throw new Error("A task can't be its own parent");
        const loop = await sql`WITH RECURSIVE up AS (
            SELECT id, parent_id FROM mc_tasks WHERE id = ${c.patch.parentId}
            UNION SELECT t.id, t.parent_id FROM mc_tasks t JOIN up ON t.id = up.parent_id
          ) SELECT 1 FROM up WHERE id = ${c.id} LIMIT 1`;
        if (loop.length) throw new Error("That would put a task under one of its own sub-items");
      }
      await updateTask(c.id, c.patch);
    }
    reflowSoon();
  });
}

export async function createDbTasks(tasks: DbNewTask[]) {
  return run(async () => {
    if (!Array.isArray(tasks) || tasks.length > 50) throw new Error("Too many new tasks at once");
    const created: { tempId: string; id: string }[] = [];
    await refuseClosedSprints(tasks.map((t) => t.sprintId));
    await checkLevels(tasks.filter((t) => !t.parentId?.startsWith("tmp-")).map((t) => ({ id: null, level: t.level ?? "task", parentId: t.parentId ?? null })));
    const current = await fetchCurrentSprintId();
    for (const t of tasks) {
      if (!ID.test(t.tempId)) throw new Error("Bad temp id");
      const p = cleanTaskPatch({
        name: t.name, status: t.status, priority: t.priority, level: t.level, due: t.due, estMin: t.estMin,
        parentId: t.parentId, sprintId: t.sprintId, departmentIds: t.departmentIds,
      });
      const id = await createTask({ tempId: t.tempId, ...p, name: p.name!, level: p.level ?? "task" }, current);
      created.push({ tempId: t.tempId, id });
    }
    reflowSoon();
    return created;
  });
}

export async function deleteDbTasks(taskIds: string[]) {
  return run(async () => deleteTasks(ids(taskIds, "ids")));
}

// ---- Departments ----------------------------------------------------------------------

export async function createDbDepartment(name: string, color: string) {
  return run(async () => {
    if (typeof name !== "string" || !name.trim() || name.length > 120) throw new Error("Bad name");
    if (!oneOf(DEPARTMENT_COLORS, color)) throw new Error("Bad color");
    return createDepartment(name.trim(), color);
  });
}

export async function updateDbDepartment(id: string, patch: { name?: string; color?: string; archived?: boolean; position?: number }) {
  return run(async () => {
    if (!ID.test(id)) throw new Error("Bad id");
    const c: typeof patch = {};
    if (patch.name !== undefined) {
      if (typeof patch.name !== "string" || !patch.name.trim() || patch.name.length > 120) throw new Error("Bad name");
      c.name = patch.name.trim();
    }
    if (patch.color !== undefined) {
      if (!oneOf(DEPARTMENT_COLORS, patch.color)) throw new Error("Bad color");
      c.color = patch.color;
    }
    if (patch.archived !== undefined) c.archived = Boolean(patch.archived);
    if (patch.position !== undefined) {
      if (!Number.isFinite(patch.position)) throw new Error("Bad position");
      c.position = patch.position;
    }
    await updateDepartment(id, { ...c, status: c.archived === undefined ? undefined : c.archived ? "Archived" : "Active" });
  });
}

// ---- Sprints ----------------------------------------------------------------------------

type SprintInput = { name?: string; startDate?: string | null; endDate?: string | null; status?: string; goal?: string };
function cleanSprint(s: SprintInput) {
  const c: { name?: string; startDate?: string | null; endDate?: string | null; status?: (typeof SPRINT_STATUSES)[number]; goal?: string } = {};
  if (s.name !== undefined) {
    if (typeof s.name !== "string" || !s.name.trim() || s.name.length > 120) throw new Error("Bad sprint name");
    c.name = s.name.trim();
  }
  for (const k of ["startDate", "endDate"] as const) {
    if (s[k] !== undefined) {
      if (s[k] !== null && !DAY.test(s[k] as string)) throw new Error("Bad sprint date");
      c[k] = s[k];
    }
  }
  if (s.status !== undefined) {
    if (!oneOf(SPRINT_STATUSES, s.status)) throw new Error("Bad sprint status");
    c.status = s.status as (typeof SPRINT_STATUSES)[number];
  }
  if (s.goal !== undefined) {
    if (typeof s.goal !== "string" || s.goal.length > 1000) throw new Error("Bad sprint goal");
    c.goal = s.goal.trim();
  }
  if (c.startDate && c.endDate && c.endDate < c.startDate) throw new Error("A sprint can't end before it starts");
  return c;
}

export async function createDbSprint(s: SprintInput) {
  return run(async () => {
    const c = cleanSprint(s);
    return createSprint({ name: c.name ?? "New sprint", startDate: c.startDate ?? null, endDate: c.endDate ?? null, status: c.status ?? "Future", goal: c.goal });
  });
}

export async function updateDbSprint(id: string, s: SprintInput) {
  return run(async () => {
    if (!ID.test(id)) throw new Error("Bad id");
    await updateSprint(id, cleanSprint(s));
  });
}

export async function deleteDbSprint(id: string) {
  return run(async () => {
    if (!ID.test(id)) throw new Error("Bad id");
    await deleteSprint(id);
  });
}

/** Move tasks into a sprint (or out of every sprint with null). */
export async function moveToSprint(taskIds: string[], sprintId: string | null) {
  return run(async () => {
    const list = ids(taskIds, "ids");
    const target = idOrNull(sprintId, "sprint");
    await refuseClosedSprints([target]);
    const sql = await mcdbOrThrow();
    await sql`UPDATE mc_tasks SET sprint_id = ${target}, updated_at = now() WHERE id = ANY(${list})`;
  });
}

export async function rolloverNow() {
  return run(async () => rolloverSprints());
}

export async function saveDbSprintSettings(patch: Partial<SprintSettings>) {
  return run(async () => {
    const c: Partial<SprintSettings> = {};
    if (patch.lengthDays !== undefined) c.lengthDays = Number(patch.lengthDays);
    if (patch.carryOver !== undefined) c.carryOver = Boolean(patch.carryOver);
    if (patch.assignByDue !== undefined) c.assignByDue = Boolean(patch.assignByDue);
    return saveSprintSettings(c);
  });
}

// ---- Saved views -------------------------------------------------------------------------

function cleanView(v: ViewConfig): ViewConfig {
  const json = JSON.stringify(v ?? {});
  if (json.length > 20000) throw new Error("That view is too big");
  const c = JSON.parse(json) as ViewConfig;
  if (!oneOf(Object.keys(DB_TYPE), c.db)) throw new Error("Bad database");
  if (!LAYOUTS_FOR[DB_TYPE[c.db]].includes(c.layout)) throw new Error("That layout isn't available for this database");
  return {
    db: c.db,
    layout: c.layout,
    groupBy: typeof c.groupBy === "string" ? c.groupBy : null,
    boardBy: typeof c.boardBy === "string" ? c.boardBy : null,
    filters: Array.isArray(c.filters) ? c.filters : [],
    sorts: Array.isArray(c.sorts) ? c.sorts : [],
    showDone: Boolean(c.showDone),
    nest: c.nest !== false,
    hidden: Array.isArray(c.hidden) ? c.hidden : [],
    columns: Array.isArray(c.columns) ? c.columns.filter((k) => typeof k === "string").slice(0, 40) : null,
  };
}

export async function saveDbView(id: string | null, name: string, config: ViewConfig) {
  return run(async () => {
    if (typeof name !== "string" || !name.trim() || name.length > 60) throw new Error("Bad view name");
    const sql = await mcdbOrThrow();
    const c = JSON.stringify(cleanView(config));
    if (id) {
      if (!ID.test(id)) throw new Error("Bad id");
      await sql`UPDATE mc_views SET name = ${name.trim()}, config = ${c}::jsonb, updated_at = now() WHERE id = ${id}`;
      return id;
    }
    const rows = await sql`INSERT INTO mc_views (name, config, position)
      VALUES (${name.trim()}, ${c}::jsonb, (SELECT COALESCE(MAX(position), 0) + 1 FROM mc_views)) RETURNING id`;
    return rows[0].id as string;
  });
}

export async function deleteDbView(id: string) {
  return run(async () => {
    if (!ID.test(id)) throw new Error("Bad id");
    const sql = await mcdbOrThrow();
    await sql`DELETE FROM mc_views WHERE id = ${id}`;
  });
}

// ---- Import --------------------------------------------------------------------------------

/** Copy the personal board out of Notion. Works before the switch (that's when it's needed). */
export async function importNotionNow(): Promise<Result<ImportResult>> {
  try {
    return { ok: true, value: await importFromNotion() };
  } catch (err) {
    console.error("notion import failed", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
