import { revalidateTag } from "next/cache";
import { connection, type NextRequest } from "next/server";
import { todayInZone } from "@/lib/board";
import { BOARD_TAG, isDoneStatus } from "@/lib/config";
import { NEON_BOARD } from "@/lib/db";
import type { DbDepartment, DbNewTask, DbSprint, DbTaskPatch, DbTask } from "@/lib/db-types";
import { createTasksChecked, updateTasksChecked } from "@/lib/dbWrites";
import * as flow from "@/lib/flow";
import { deleteTasks, fetchDbDepartments, fetchDbTasks, fetchSprints } from "@/lib/neonStore";
import { fetchOpenTasks } from "@/lib/store";
import { writeChanges } from "@/lib/taskWrites";
import type { TaskPatch } from "@/lib/types";

// The task database for Claude Code and scripts (`npm run board`). Same checks as the site.
//   GET  ?q=text&done=1          personal tasks (open; with done=1 also recently finished)
//   POST { do: [{ op, task }] }   board moves with the board's own rules: done, blocked, unblock, main
//        { update: [{ task, patch }] }   edit fields (any of the columns below)
//        { create: [{ name, level, parent, departments, sprint, status, priority, due, estMin, focus, noise }] }
//        { delete: [task] }
// `task`, `parent`, `departments` and `sprint` take an id, an exact name or a unique part of one.
// Login: the site's session cookie, or `Authorization: Bearer $MC_SCREEN_TOKEN` (see proxy.ts).

type Ref = string;
type Lookup = { tasks: DbTask[]; depts: DbDepartment[]; sprints: DbSprint[] };

const BOARD_KEYS = ["name", "status", "priority", "due", "focus", "focusOrder", "noise", "doneAt", "doneAs", "missedOn", "objective", "winCondition", "knowHow"] as const;
const DB_KEYS = ["level", "estMin", "position"] as const;

function find<T extends { id: string; name: string }>(list: T[], ref: Ref, what: string): T {
  if (typeof ref !== "string" || !ref.trim()) throw new Error(`Name the ${what}.`);
  const r = ref.trim();
  const byId = list.find((x) => x.id === r || x.id.replace(/-/g, "") === r.replace(/-/g, ""));
  if (byId) return byId;
  const same = list.filter((x) => x.name.trim() === r);
  if (same.length === 1) return same[0];
  const low = r.toLowerCase();
  const exact = list.filter((x) => x.name.trim().toLowerCase() === low);
  if (exact.length === 1) return exact[0];
  const part = exact.length ? exact : list.filter((x) => x.name.toLowerCase().includes(low));
  if (part.length === 1) return part[0];
  if (!part.length) throw new Error(`No ${what} matches “${r}”.`);
  throw new Error(`“${r}” matches ${part.length} ${what}s: ${part.slice(0, 6).map((x) => `${x.name} (${x.id})`).join("; ")}. Use the id.`);
}

async function lookup(): Promise<Lookup> {
  const [tasks, depts, sprints] = await Promise.all([fetchDbTasks(3650), fetchDbDepartments(), fetchSprints()]);
  return { tasks, depts, sprints };
}

function compact(t: DbTask, l: Lookup) {
  const parent = t.parentId ? l.tasks.find((x) => x.id === t.parentId) : null;
  return {
    id: t.id,
    name: t.name,
    status: t.status,
    level: t.level,
    priority: t.priority,
    due: t.due,
    estMin: t.estMin,
    parent: parent ? parent.name : null,
    parentId: t.parentId,
    departments: t.departmentIds.map((id) => l.depts.find((d) => d.id === id)?.name ?? id),
    sprint: l.sprints.find((s) => s.id === t.sprintId)?.name ?? null,
    focus: t.focus,
    noise: t.noise,
    doneAt: t.doneAt,
  };
}

export async function GET(request: NextRequest) {
  await connection();
  if (!NEON_BOARD) return Response.json({ error: "The board still runs on Notion." }, { status: 409 });
  const q = request.nextUrl.searchParams.get("q")?.trim().toLowerCase() ?? "";
  const withDone = request.nextUrl.searchParams.get("done") === "1";
  const l = await lookup();
  const tasks = l.tasks
    .filter((t) => (withDone || !isDoneStatus(t.status)) && (!q || t.name.toLowerCase().includes(q) || t.id === q))
    .sort((a, b) => a.position - b.position)
    .map((t) => compact(t, l));
  return Response.json(
    { tasks, departments: l.depts.map((d) => ({ id: d.id, name: d.name, archived: d.archived })), sprints: l.sprints.map((s) => ({ id: s.id, name: s.name, status: s.status, start: s.startDate, end: s.endDate })) },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST(request: NextRequest) {
  await connection();
  if (!NEON_BOARD) return Response.json({ error: "The board still runs on Notion." }, { status: 409 });
  const body = (await request.json().catch(() => null)) as {
    do?: { op: string; task: Ref }[];
    update?: { task: Ref; patch: Record<string, unknown> }[];
    create?: Record<string, unknown>[];
    delete?: Ref[];
  } | null;
  if (!body || typeof body !== "object") return Response.json({ error: "Send JSON: { do | update | create | delete }." }, { status: 400 });
  const done: string[] = [];
  const errors: string[] = [];
  try {
    const l = await lookup();
    const task = (ref: Ref) => find(l.tasks, ref, "task");

    // Board moves: the same plan the site would make (sub-items, lanes, done-as, idle).
    for (const d of (body.do ?? []).slice(0, 30)) {
      try {
        // The open board, Influity tasks included (their writes go to Notion, as on the site).
        const board = (await fetchOpenTasks()).value;
        const t = find(board, d.task, "open task");
        const today = todayInZone();
        const plan =
          d.op === "done" ? flow.done(board, t, today)
          : d.op === "blocked" ? flow.markBlocked(board, t, today)
          : d.op === "unblock" ? flow.unblock(board, t, today)
          : d.op === "main" ? flow.makeMain(board, t, today)
          : null;
        if (!plan) throw new Error(`Unknown op “${d.op}”. Use done, blocked, unblock or main.`);
        const res = await writeChanges(plan.changes, plan.creates);
        if (res.errors.length) throw new Error(res.errors[0]);
        done.push(`${d.op}: ${t.name}`);
      } catch (err) {
        errors.push(`${d.op} ${d.task}: ${msg(err)}`);
      }
    }

    // Field edits.
    for (const u of (body.update ?? []).slice(0, 200)) {
      try {
        const t = task(u.task);
        const p = u.patch ?? {};
        const boardPatch: Record<string, unknown> = {};
        const dbPatch: DbTaskPatch = {};
        for (const k of BOARD_KEYS) if (p[k] !== undefined) boardPatch[k] = p[k];
        for (const k of DB_KEYS) if (p[k] !== undefined) (dbPatch as Record<string, unknown>)[k] = p[k];
        if (typeof boardPatch.due === "string") boardPatch.due = boardPatch.due.slice(0, 10);
        if (p.parent !== undefined || p.parentId !== undefined) {
          const ref = (p.parent ?? p.parentId) as Ref | null;
          dbPatch.parentId = ref === null || ref === "" ? null : find(l.tasks, ref, "parent").id;
        }
        if (p.sprint !== undefined || p.sprintId !== undefined) {
          const ref = (p.sprint ?? p.sprintId) as Ref | null;
          dbPatch.sprintId = ref === null || ref === "" ? null : find(l.sprints, ref, "sprint").id;
        }
        if (p.departments !== undefined || p.departmentIds !== undefined) {
          const refs = (p.departments ?? p.departmentIds) as Ref[];
          if (!Array.isArray(refs)) throw new Error("departments is a list");
          dbPatch.departmentIds = refs.map((r) => find(l.depts, r, "department").id);
        }
        // Finishing by hand still counts like the board: signal if it sat in a lane.
        if (boardPatch.status === "Done" && boardPatch.doneAs === undefined && !isDoneStatus(t.status))
          boardPatch.doneAs = t.focus && t.focus !== "detour" ? "Signal" : "Noise";
        if (Object.keys(dbPatch).length) await updateTasksChecked([{ id: t.id, patch: dbPatch }]);
        if (Object.keys(boardPatch).length) {
          const res = await writeChanges([{ id: t.id, patch: boardPatch as TaskPatch }], []);
          if (res.errors.length) throw new Error(res.errors[0]);
        }
        done.push(`updated: ${t.name}`);
      } catch (err) {
        errors.push(`update ${u.task}: ${msg(err)}`);
      }
    }

    // New items. Parents named in the same batch must already exist (create them first).
    for (const [i, c] of (body.create ?? []).slice(0, 50).entries()) {
      try {
        const nt: DbNewTask = {
          tempId: `api-${Date.now()}-${i}`,
          name: String(c.name ?? ""),
          level: (c.level as DbNewTask["level"]) ?? "task",
          status: c.status as string | undefined,
          priority: (c.priority as string | null | undefined) ?? undefined,
          due: typeof c.due === "string" ? c.due.slice(0, 10) : undefined,
          estMin: c.estMin as number | undefined,
          parentId: c.parent ? find((await lookup()).tasks, c.parent as Ref, "parent").id : undefined,
          sprintId: c.sprint ? find(l.sprints, c.sprint as Ref, "sprint").id : undefined,
          departmentIds: Array.isArray(c.departments) ? (c.departments as Ref[]).map((r) => find(l.depts, r, "department").id) : undefined,
        };
        const [made] = await createTasksChecked([nt]);
        const lane: Record<string, unknown> = {};
        if (c.focus !== undefined) lane.focus = c.focus;
        if (c.focusOrder !== undefined) lane.focusOrder = c.focusOrder;
        if (c.noise !== undefined) lane.noise = c.noise;
        if (Object.keys(lane).length) await writeChanges([{ id: made.id, patch: lane as TaskPatch }], []);
        done.push(`created: ${nt.name} (${made.id})`);
      } catch (err) {
        errors.push(`create ${String(c.name ?? "")}: ${msg(err)}`);
      }
    }

    if (body.delete?.length) {
      try {
        const list = body.delete.slice(0, 100).map((r) => task(r));
        await deleteTasks(list.map((t) => t.id));
        done.push(...list.map((t) => `deleted: ${t.name}`));
      } catch (err) {
        errors.push(`delete: ${msg(err)}`);
      }
    }
  } catch (err) {
    errors.push(msg(err));
  } finally {
    revalidateTag(BOARD_TAG, { expire: 0 });
    revalidateTag("sprint", { expire: 0 });
    revalidateTag("departments", { expire: 0 });
  }
  return Response.json({ ok: errors.length === 0, done, errors }, { status: errors.length && !done.length ? 400 : 200 });
}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
