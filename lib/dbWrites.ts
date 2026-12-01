import "server-only";
import { ALL_STATUSES, LEVELS, PRIORITIES } from "./config";
import { checkRules, homeFor, newRuleTask } from "./ruleWrites";
import { mcdbOrThrow } from "./db";
import type { DbNewTask, DbTaskPatch } from "./db-types";
import { createTask, fetchCurrentSprintId, updateTask } from "./neonStore";
import { snapLength } from "./length";
import { reflowSoon } from "./scheduler";

// Checked writes for the task database (levels, closed sprints, loops), shared by the Database
// view's server actions and /api/tasks.

const ID = /^[\w-]{1,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const oneOf = (list: readonly string[], v: unknown) => typeof v === "string" && list.includes(v);
const isISO = (s: unknown) => typeof s === "string" && s.length <= 40 && !Number.isNaN(Date.parse(s));
const ids = (v: unknown, what: string) => {
  if (!Array.isArray(v) || v.length > 200 || v.some((x) => typeof x !== "string" || !ID.test(x))) throw new Error(`Bad ${what}`);
  return v as string[];
};
const idOrNull = (v: unknown, what: string) => {
  if (v === null) return null;
  if (typeof v !== "string" || !ID.test(v)) throw new Error(`Bad ${what}`);
  return v;
};

export function cleanTaskPatch(p: DbTaskPatch): DbTaskPatch {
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
  if (p.start !== undefined) {
    if (p.start !== null && !DAY.test(p.start)) throw new Error("Bad start date");
    c.start = p.start;
  }
  if (p.estMin !== undefined) {
    if (p.estMin !== null && (!Number.isFinite(p.estMin) || p.estMin <= 0 || p.estMin > 240)) throw new Error("Bad length (5 minutes to 4 hours)");
    c.estMin = p.estMin === null ? null : snapLength(p.estMin);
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
  if (p.doneAt !== undefined) {
    if (p.doneAt !== null && !DAY.test(p.doneAt) && !isISO(p.doneAt)) throw new Error("Bad done date");
    // A bare day counts as midday, so it lands on that day in any time zone near ours.
    c.doneAt = p.doneAt === null ? null : DAY.test(p.doneAt) ? `${p.doneAt}T12:00:00.000Z` : new Date(p.doneAt).toISOString();
  }
  return c;
}

/** Sprints are a timeline: once one has ended, nothing new goes into it. */
export async function refuseClosedSprints(sprintIds: (string | null | undefined)[]) {
  const wanted = [...new Set(sprintIds.filter((x): x is string => typeof x === "string" && ID.test(x)))];
  if (!wanted.length) return;
  const sql = await mcdbOrThrow();
  const closed = await sql`SELECT name FROM mc_sprints WHERE id = ANY(${wanted}) AND status IN ('Last', 'Past')`;
  if (closed.length) throw new Error(`${closed[0].name} has ended, so tasks can't be added to it. Put them in the current or a coming sprint.`);
}

const RULE_KEYS = ["name", "status", "priority", "level", "parentId", "estMin", "start", "due"] as const;

/** Edit tasks. A parent can't become its own descendant, and the board's rules hold (lib/boardRules.ts).
 *  Returns what the rules did on their own (promotions), as short sentences. */
export async function updateTasksChecked(changes: { id: string; patch: DbTaskPatch }[]): Promise<{ notes: string[] }> {
  {
    if (!Array.isArray(changes) || changes.length > 300) throw new Error("Too many changes at once");
    const clean = changes.map((c) => {
      if (!ID.test(c.id)) throw new Error("Bad id");
      return { id: c.id, patch: cleanTaskPatch(c.patch) };
    });
    const sql = await mcdbOrThrow();
    await refuseClosedSprints(clean.map((c) => c.patch.sprintId));
    for (const c of clean) {
      if (c.patch.parentId) {
        if (c.patch.parentId === c.id) throw new Error("A task can't be its own parent");
        const loop = await sql`WITH RECURSIVE up AS (
            SELECT id, parent_id FROM mc_tasks WHERE id = ${c.patch.parentId}
            UNION SELECT t.id, t.parent_id FROM mc_tasks t JOIN up ON t.id = up.parent_id
          ) SELECT 1 FROM up WHERE id = ${c.id} LIMIT 1`;
        if (loop.length) throw new Error("That would put a task under one of its own sub-items");
      }
    }
    // Checked as one batch first; the database moves statuses through the tree and promotes as each lands.
    const notes = await checkRules(
      clean
        .map((c) => ({ id: c.id, patch: Object.fromEntries(RULE_KEYS.filter((k) => c.patch[k] !== undefined).map((k) => [k, c.patch[k]])) }))
        .filter((c) => Object.keys(c.patch).length),
    );
    for (const c of clean) await updateTask(c.id, c.patch);
    reflowSoon();
    return { notes };
  }
}

export async function createTasksChecked(tasks: DbNewTask[]) {
  {
    if (!Array.isArray(tasks) || tasks.length > 50) throw new Error("Too many new tasks at once");
    const created: { tempId: string; id: string }[] = [];
    await refuseClosedSprints(tasks.map((t) => t.sprintId));
    const clean = tasks.map((t) => {
      if (!ID.test(t.tempId)) throw new Error("Bad temp id");
      const p = cleanTaskPatch({
        name: t.name, status: t.status, priority: t.priority, level: t.level, due: t.due, estMin: t.estMin,
        parentId: t.parentId, sprintId: t.sprintId, departmentIds: t.departmentIds,
      });
      return { tempId: t.tempId, ...p, name: p.name!, level: p.level ?? "task" };
    });
    // Every task needs a mission and every mission a project: one with no home goes to the Inbox.
    for (const t of clean) if (!t.parentId && t.level !== "project") t.parentId = await homeFor(t.level);
    await checkRules(clean.map((t) => ({
      create: newRuleTask({ id: t.tempId, name: t.name, level: t.level, parentId: t.parentId ?? null, status: t.status, priority: t.priority, estMin: t.estMin, due: t.due }),
    })));
    const current = await fetchCurrentSprintId();
    // A new item may sit under one made earlier in the same batch: swap its temp id for the real one.
    const realId = new Map<string, string>();
    for (const t of clean) {
      const parentId = t.parentId?.startsWith("tmp-") ? realId.get(t.parentId) ?? null : t.parentId;
      const id = await createTask({ ...t, parentId }, current);
      realId.set(t.tempId, id);
      created.push({ tempId: t.tempId, id });
    }
    reflowSoon();
    return created;
  }
}

