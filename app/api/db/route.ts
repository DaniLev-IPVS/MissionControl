import { connection } from "next/server";
import { getSetting, mcdb, NEON_BOARD } from "@/lib/db";
import type { DbBlock, DbData, SavedView, ViewConfig } from "@/lib/db-types";
import { fetchDbDepartments, fetchDbTasks, fetchSprints } from "@/lib/neonStore";
import { fetchSprintLog, getSprintSettings, maybeRollover } from "@/lib/sprints";

// Everything the Database view shows: tasks with their relations, departments, sprints,
// saved views and the sprint log. Read straight from Neon (no cache: it's one person's tool).

/** Focus blocks with the tasks the planner put inside them (most recent 400). */
async function fetchBlocks(sql: NonNullable<Awaited<ReturnType<typeof mcdb>>>): Promise<DbBlock[]> {
  const rows = await sql`SELECT b.id, b.label, b.start_at::text AS s, b.end_at::text AS e, b.department_ids, b.task_ids, b.know_how_only, b.kind, b.plan_key,
      COALESCE((SELECT json_agg(json_build_object('taskId', x.task_id, 'start', x.start_at, 'end', x.end_at) ORDER BY x.start_at)
        FROM mc_slots x WHERE x.block_id = b.id), '[]') AS slots
    FROM mc_blocks b ORDER BY b.start_at DESC LIMIT 400`;
  return rows.map((r) => ({
    id: String(r.id),
    label: String(r.label ?? ""),
    start: new Date(String(r.s)).toISOString(),
    end: new Date(String(r.e)).toISOString(),
    departmentIds: (r.department_ids as string[]) ?? [],
    taskIds: (r.task_ids as string[]) ?? [],
    knowHowOnly: r.know_how_only === true,
    kind: (["area", "priority", "unknown", "known", "free"].includes(String(r.kind)) ? String(r.kind) : r.know_how_only === true ? "known" : "area") as DbBlock["kind"],
    fromPlan: !!r.plan_key,
    slots: ((r.slots as { taskId: string; start: string; end: string }[]) ?? []).map((x) => ({
      taskId: x.taskId, start: new Date(x.start).toISOString(), end: new Date(x.end).toISOString(),
    })),
  }));
}

export async function GET() {
  await connection();
  try {
    const sql = await mcdb();
    const lastImport = sql ? await getSetting<DbData["lastImport"]>("lastImport", null) : null;
    if (!sql || !NEON_BOARD) {
      // Before the switch: show what was imported so far, read-only.
      const preview = sql && lastImport;
      const data: DbData = {
        enabled: false,
        configured: !!sql,
        tasks: preview ? await fetchDbTasks() : [],
        departments: preview ? await fetchDbDepartments() : [],
        sprints: preview ? await fetchSprints() : [],
        blocks: sql ? await fetchBlocks(sql).catch(() => []) : [],
        views: [],
        sprintLog: [],
        sprintSettings: await getSprintSettings(),
        lastImport,
      };
      return Response.json(data, { headers: { "Cache-Control": "no-store" } });
    }
    await maybeRollover();
    const [tasks, departments, sprints, blocks, viewRows, sprintLog, sprintSettings] = await Promise.all([
      fetchDbTasks(),
      fetchDbDepartments(),
      fetchSprints(),
      fetchBlocks(sql),
      sql`SELECT id, name, config, position FROM mc_views ORDER BY position`,
      fetchSprintLog(),
      getSprintSettings(),
    ]);
    const views: SavedView[] = viewRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      config: { db: "tasks", groupBy: null, boardBy: null, filters: [], sorts: [], showDone: false, nest: true, hidden: [], columns: null, layout: "table", ...(r.config as Partial<ViewConfig>) },
      position: Number(r.position) || 0,
    }));
    const data: DbData = { enabled: true, configured: true, tasks, departments, sprints, blocks, views, sprintLog, sprintSettings, lastImport };
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("database view fetch failed", err);
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
