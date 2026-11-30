import { connection } from "next/server";
import { getSetting, mcdb, NEON_BOARD } from "@/lib/db";
import { DEFAULT_VIEW, type DbData, type SavedView, type ViewConfig } from "@/lib/db-types";
import { fetchDbDepartments, fetchDbTasks, fetchSprints } from "@/lib/neonStore";
import { fetchSprintLog, getSprintSettings, maybeRollover } from "@/lib/sprints";

// Everything the Database view shows: tasks with their relations, departments, sprints,
// saved views and the sprint log. Read straight from Neon (no cache: it's one person's tool).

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
        views: [],
        sprintLog: [],
        sprintSettings: await getSprintSettings(),
        lastImport,
      };
      return Response.json(data, { headers: { "Cache-Control": "no-store" } });
    }
    await maybeRollover();
    const [tasks, departments, sprints, viewRows, sprintLog, sprintSettings] = await Promise.all([
      fetchDbTasks(),
      fetchDbDepartments(),
      fetchSprints(),
      sql`SELECT id, name, config, position FROM mc_views ORDER BY position`,
      fetchSprintLog(),
      getSprintSettings(),
    ]);
    const views: SavedView[] = viewRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      config: { ...DEFAULT_VIEW, ...(r.config as Partial<ViewConfig>) },
      position: Number(r.position) || 0,
    }));
    const data: DbData = { enabled: true, configured: true, tasks, departments, sprints, views, sprintLog, sprintSettings, lastImport };
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("database view fetch failed", err);
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
