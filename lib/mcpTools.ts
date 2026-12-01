import "server-only";
import { getBoard, getHistory, todayInZone } from "./board";
import { companyForPrompt } from "./company";
import { RULES_TEXT } from "./boardRules";
import { isDoneStatus } from "./config";
import { NEON_BOARD } from "./db";
import * as flow from "./flow";
import { enqueue } from "./screenCommands";
import { SCREEN_VIEWS, type ScreenCommand, type ScreenView } from "./screen-types";
import { compact, find, listTasks, lookup, requireNeon, runTaskRequest } from "./taskApi";
import type { Task } from "./types";

// The tools Mission Control offers over MCP (ChatGPT, Claude). Each one goes through the same
// code as the site, so the board's rules (levels, closed sprints, done-as, lanes) hold.

type Json = Record<string, unknown>;
export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (args: Json, origin: string) => Promise<unknown>;
};

const LANE_IN: Record<string, string | null> = { main: "main", task_switch: "dashboard", today: "today", working_on_noise: "detour", none: null };
const LANE_OUT: Record<string, string> = { main: "main", dashboard: "task_switch", today: "today", detour: "working_on_noise" };
const LEVELS = ["project", "mission", "task"];
const STATUSES = ["To Start", "Unblocked", "Groom", "Backlog", "Blocked", "BLOCKING", "Working on it", "Under Review", "Fulfilled", "Done", "Cancelled"];

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const taskRef = { type: "string", description: "Task id, exact name, or a unique part of its name." };

function boardTask(t: Task, depts: Map<string, string>) {
  return {
    id: t.id,
    name: t.name,
    status: t.status,
    level: t.level,
    priority: t.priority,
    due: t.due,
    est_min: t.estMin,
    lane: t.focus ? LANE_OUT[t.focus] : null,
    noise: t.noise,
    blocked: flow.isBlocked(t),
    board: t.board ?? "personal",
    departments: t.departmentIds.map((d) => depts.get(d) ?? d),
    parent_id: t.parentId,
  };
}

/** Turn the MCP field names into the task API's. */
function patchFrom(a: Json) {
  const p: Json = {};
  for (const k of ["name", "status", "priority", "due", "start", "level", "noise", "parent", "sprint", "departments"]) if (a[k] !== undefined) p[k] = a[k];
  if (a.est_min !== undefined) p.estMin = a.est_min;
  if (a.done_at !== undefined) p.doneAt = a.done_at;
  if (a.lane !== undefined) {
    if (!(String(a.lane) in LANE_IN)) throw new Error("lane must be main, task_switch, today, working_on_noise or none");
    p.focus = LANE_IN[String(a.lane)];
  }
  if (a.lane_order !== undefined) p.focusOrder = a.lane_order;
  return p;
}

const fields = {
  name: { type: "string" },
  status: { type: "string", enum: STATUSES },
  priority: { type: ["string", "null"], enum: ["P0", "P1", "P2", null], description: "Tasks only. At most 3 open P0 and 3 open P1 tasks (blocked ones count); P2 has no limit." },
  level: { type: "string", enum: LEVELS, description: "project > mission > task. A project has no parent, a mission sits under a project (1 to 6 days of work), a task under a mission (5 to 240 minutes)." },
  due: { type: ["string", "null"], description: "YYYY-MM-DD, or null to clear." },
  start: { type: ["string", "null"], description: "When work starts, YYYY-MM-DD. Missions and projects show on the calendar from their start." },
  est_min: { type: ["number", "null"], description: "Estimated minutes, 5 to 240 for a task (split longer work)." },
  parent: { type: ["string", "null"], description: "Parent id or name (one level up), or null to clear." },
  departments: { type: "array", items: { type: "string" }, description: "Department names or ids (replaces the list)." },
  sprint: { type: ["string", "null"], description: "Sprint name or id. Ended sprints take nothing new." },
  lane: { type: "string", enum: Object.keys(LANE_IN), description: "Today's plan: main (the one task now), task_switch (next, up to 3), today (rest of the plan), working_on_noise, or none." },
  lane_order: { type: "number", description: "Order inside the lane, lower first." },
  noise: { type: "boolean", description: "Unplanned pop-up." },
};

function result(r: { ok: boolean; done: string[]; errors: string[] }) {
  if (!r.ok && !r.done.length) throw new Error(r.errors.join("\n"));
  return r;
}

export const TOOLS: Tool[] = [
  {
    name: "get_board",
    title: "Today's board",
    description:
      "Mission Control's board right now: Main (the one task being worked on), Task switch (next up), Today (the rest of today's plan), noise that came up, blocked work, and what was finished today. Start here for 'what am I working on' or 'what's my plan'.",
    inputSchema: { type: "object", properties: { include_backlog: { type: "boolean", description: "Also list the open to-do list (can be long)." } } },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const b = await getBoard();
      const today = todayInZone();
      const depts = new Map(b.departments.map((d) => [d.id, d.name]));
      const s = flow.sections(b.tasks, today);
      const f = (t: Task) => boardTask(t, depts);
      return {
        today,
        day: b.day ? { signed_in: b.day.signedIn, signed_out: b.day.signedOut, planned: b.day.planned, done: b.day.done } : null,
        main: s.main ? f(s.main) : null,
        task_switch: s.dashboard.map(f),
        today_plan: s.today.map(f),
        working_on_noise: s.detour.map(f),
        noise: s.noise.slice(0, 25).map(f),
        blocked: b.tasks.filter(flow.isBlocked).map(f),
        done_today: b.doneToday.map((d) => ({ id: d.id, name: d.name, done_as: d.doneAs })),
        open_count: b.tasks.length,
        ...(a.include_backlog ? { backlog: s.backlog.map(f) } : {}),
        warnings: b.warnings,
      };
    },
  },
  {
    name: "search_tasks",
    title: "Find tasks",
    description: "Search Dani's personal tasks (projects, missions, tasks) by name, with optional filters. Returns ids for the other tools.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Part of a name. Empty for everything." },
        level: { type: "string", enum: LEVELS },
        status: { type: "string", enum: STATUSES },
        department: { type: "string", description: "Department name." },
        include_done: { type: "boolean" },
        limit: { type: "number", description: "Default 50, at most 300." },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const { tasks } = await listTasks(str(a.query) ?? "", a.include_done === true);
      const dept = str(a.department)?.toLowerCase();
      const out = tasks.filter(
        (t) =>
          (!a.level || t.level === a.level) &&
          (!a.status || t.status === a.status) &&
          (!dept || t.departments.some((d) => d.toLowerCase().includes(dept))),
      );
      const limit = Math.min(300, Math.max(1, Number(a.limit) || 50));
      return { count: out.length, tasks: out.slice(0, limit).map((t) => ({ ...t, lane: t.focus ? LANE_OUT[t.focus] : null })) };
    },
  },
  {
    name: "get_task",
    title: "Task details",
    description: "One task with its parent chain and the items under it.",
    inputSchema: { type: "object", properties: { task: taskRef }, required: ["task"] },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      requireNeon();
      const l = await lookup();
      const t = find(l.tasks, String(a.task ?? ""), "task");
      const chain = [];
      for (let p = t.parentId ? l.tasks.find((x) => x.id === t.parentId) : undefined, i = 0; p && i < 6; p = p.parentId ? l.tasks.find((x) => x.id === p!.parentId) : undefined, i++)
        chain.unshift({ id: p.id, name: p.name, level: p.level });
      const kids = l.tasks.filter((x) => x.parentId === t.id).sort((x, y) => x.position - y.position);
      return { ...compact(t, l), lane: t.focus ? LANE_OUT[t.focus] : null, parents: chain, children: kids.map((k) => ({ id: k.id, name: k.name, level: k.level, status: k.status, done: isDoneStatus(k.status) })) };
    },
  },
  {
    name: "create_task",
    title: "Add a task",
    description: "Add a project, mission or task to Dani's personal board. A task needs a mission as parent and a mission a project (with none given it goes to the Inbox). New items go into the current sprint unless told otherwise. A sub-item takes its parent's departments when none are given.",
    inputSchema: { type: "object", properties: fields, required: ["name"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (a) => {
      const p = patchFrom(a);
      const c: Json = { ...p, level: a.level ?? "task" };
      if ("focus" in p) c.focus = p.focus;
      return result(await runTaskRequest({ create: [c] }));
    },
  },
  {
    name: "update_task",
    title: "Change a task",
    description: "Change any fields of a task: name, status, priority, level, due date, length, parent, departments, sprint, lane, noise. Only the fields you pass change. To finish work prefer task_action 'done', which also handles sub-items.",
    inputSchema: { type: "object", properties: { task: taskRef, ...fields, done_at: { type: ["string", "null"], description: "When it was finished (ISO or YYYY-MM-DD)." } }, required: ["task"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: async (a) => result(await runTaskRequest({ update: [{ task: String(a.task ?? ""), patch: patchFrom(a) }] })),
  },
  {
    name: "task_action",
    title: "Board move",
    description:
      "The board's own moves, with its rules: done (finishes it and everything open under it, counted as signal or noise), blocked, unblock, main (make it the one task being worked on now). Works on Influity tasks too.",
    inputSchema: { type: "object", properties: { task: taskRef, action: { type: "string", enum: ["done", "blocked", "unblock", "main"] } }, required: ["task", "action"] },
    annotations: { readOnlyHint: false, destructiveHint: false },
    run: async (a) => result(await runTaskRequest({ do: [{ op: String(a.action ?? ""), task: String(a.task ?? "") }] })),
  },
  {
    name: "delete_task",
    title: "Delete a task",
    description: "Delete a task and everything under it (kept 30 days in the database, then gone). Only when Dani asks to delete; to close work use task_action done or status Cancelled.",
    inputSchema: { type: "object", properties: { task: taskRef }, required: ["task"] },
    annotations: { readOnlyHint: false, destructiveHint: true },
    run: async (a) => result(await runTaskRequest({ delete: [String(a.task ?? "")] })),
  },
  {
    name: "fill_missing_lengths",
    title: "Guess missing lengths",
    description: "The AI guesses a length (5 minutes to 4 hours) for every open task that has none, and saves it. Dani adjusts them later.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    run: async () => result(await runTaskRequest({ estimate: "missing" })),
  },
  {
    name: "list_departments_and_sprints",
    title: "Departments and sprints",
    description: "Every department (company or area) and sprint (two-week periods: Current, Next, Future; Last and Past are closed).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => {
      const { departments, sprints } = await listTasks("", false);
      return { departments, sprints };
    },
  },
  {
    name: "get_day_log",
    title: "Day log",
    description: "The last days: signed in and out, planned, done, signal versus noise, idle minutes, notes.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "How many days back (default 14, at most 60)." } } },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const days = Math.min(60, Math.max(1, Number(a.days) || 14));
      const h = await getHistory(days);
      return h.map((d) => ({ date: d.date, signed_in: d.signedIn, signed_out: d.signedOut, planned: d.planned, done: d.done, signal_done: d.signalDone, noise_done: d.noiseDone, planned_done: d.plannedDone, carried_over: d.carriedOver, idle_minutes: d.idleMinutes, notes: d.notes }));
    },
  },
  {
    name: "get_company",
    title: "Company goals and priorities",
    description: "The company master: entities, each project's goal and roadmap, the priority order between projects (project #1 is the main one), and recent pivots. Use it to tell signal from noise when planning.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    run: async () => ({ company: await companyForPrompt() }),
  },
  {
    name: "show_on_screen",
    title: "Show on the board",
    description: "Put something on Dani's open Mission Control tab: switch view, light up items, or open one item's details. Display only, changes nothing.",
    inputSchema: {
      type: "object",
      properties: {
        view: { type: "string", enum: [...SCREEN_VIEWS] },
        highlight: { type: "array", items: { type: "string" }, description: "Task names or ids to light up." },
        open: { type: "string", description: "Task name or id to open." },
      },
    },
    annotations: { readOnlyHint: true },
    run: async (a) => {
      const cmd: Extract<ScreenCommand, { action: "show" }> = { action: "show" };
      if (a.view && (SCREEN_VIEWS as readonly string[]).includes(String(a.view))) cmd.view = a.view as ScreenView;
      if (Array.isArray(a.highlight)) cmd.highlight = a.highlight.map(String).slice(0, 20);
      if (typeof a.open === "string") cmd.open = a.open;
      const id = await enqueue(cmd, "mcp");
      return { queued: id, note: "The open Mission Control tab shows it within about 2 seconds." };
    },
  },
  // ChatGPT's search/fetch convention (deep research and company knowledge use these names).
  {
    name: "search",
    title: "Search Mission Control",
    description: "Search tasks by name. Returns ids to pass to fetch.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true },
    run: async (a, origin) => {
      const { tasks } = await listTasks(str(a.query) ?? "", true);
      return { results: tasks.slice(0, 20).map((t) => ({ id: t.id, title: `${t.name} (${t.level ?? "item"}, ${t.status})`, url: `${origin}/?view=tasks` })) };
    },
  },
  {
    name: "fetch",
    title: "Fetch a task",
    description: "The full record of one task by id.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { readOnlyHint: true },
    run: async (a, origin) => {
      requireNeon();
      const l = await lookup();
      const t = find(l.tasks, String(a.id ?? ""), "task");
      const c = compact(t, l);
      const kids = l.tasks.filter((x) => x.parentId === t.id).map((k) => `- ${k.name} (${k.status})`);
      const text = [
        `${c.name}`,
        `Level: ${c.level ?? "-"} · Status: ${c.status} · Priority: ${c.priority ?? "-"} · Due: ${c.due ?? "-"}`,
        `Parent: ${c.parent ?? "-"} · Departments: ${c.departments.join(", ") || "-"} · Sprint: ${c.sprint ?? "-"}`,
        kids.length ? `Under it:\n${kids.join("\n")}` : "",
      ].filter(Boolean).join("\n");
      return { id: t.id, title: t.name, text, url: `${origin}/?view=tasks`, metadata: c };
    },
  },
];

export const SERVER_INSTRUCTIONS = `Mission Control is Dani's Signal/Noise focus board (time zone America/Toronto).
${RULES_TEXT}
Edits that break a rule are refused with the reason: pass it on. Today's plan has lanes: main (one task now), task_switch (next, up to 3), today (rest, 2 to 6); signal = those lanes, noise = unplanned pop-ups.
Start with get_board for the day, get_company for priorities (project #1 is the main project; other work is noise unless due or blocking).
Change tasks with update_task / create_task, and finish or block with task_action (it applies the board's rules). Ask before changing more than 10 tasks, finishing a project or mission, or deleting.${NEON_BOARD ? "" : "\nThe personal board is still on Notion here, so editing tools may refuse."}`;
