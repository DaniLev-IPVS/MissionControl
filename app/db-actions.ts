"use server";

import { updateTag } from "next/cache";
import { BOARD_TAG } from "@/lib/config";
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
  deleteSprint,
  deleteTasks,
  updateDepartment,
  updateSprint,
} from "@/lib/neonStore";
import { createTasksChecked, refuseClosedSprints, updateTasksChecked } from "@/lib/dbWrites";
import { saveBlockLinks } from "@/lib/blockLinks";
import { rolloverSprints, saveSprintSettings } from "@/lib/sprints";

// Writes from the Database view. Server actions are reachable by POST, so validate everything.
// Errors come back as values: production hides thrown messages from the browser.

type Result<T = undefined> = { ok: true; value?: T } | { ok: false; error: string };

const ID = /^[\w-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = (list: readonly string[], v: unknown) => typeof v === "string" && list.includes(v);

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

/** Edit tasks. A parent can't become its own descendant. */
export async function updateDbTasks(changes: { id: string; patch: DbTaskPatch }[]) {
  return run(async () => updateTasksChecked(changes));
}

export async function createDbTasks(tasks: DbNewTask[]) {
  return run(async () => createTasksChecked(tasks));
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

/** Link tasks as blocked by / blocking each other, and set both statuses (lib/blockLinks.ts). */
export async function linkBlockers(input: { ids: string[]; dir: "by" | "blocking"; others: string[]; replace?: boolean }) {
  return run(async () => {
    if (input.dir !== "by" && input.dir !== "blocking") throw new Error("Bad direction");
    const mine = ids(input.ids, "tasks");
    const others = ids(input.others, "tasks");
    if (!mine.length || mine.length > 100 || others.length > 50) throw new Error("Too many links at once");
    return saveBlockLinks({ ids: mine, dir: input.dir, others, replace: input.replace === true });
  });
}
