// GPT Live's hands. Each tool the voice session calls lands here, in the browser, and goes
// through the same flow functions and server actions as the buttons: the board updates
// instantly, saves to Notion, and reverts with a message if the save fails.

import { applyChanges, signIn, signOut } from "@/app/actions";
import { moveToSprint } from "@/app/db-actions";
import { acceptEstimates, runSchedule } from "@/app/schedule-actions";
import type { MC } from "@/components/ui";
import { CHILD_LEVEL, LEVELS, LEVEL_LABELS, PRIORITIES, type Level } from "./config";
import { checkPlan, dayIsOn, endOfDay } from "./days";
import {
  addTask,
  applyLocal,
  autofill,
  closeIdle,
  commitPlan,
  delegate,
  done,
  draftTask,
  expectAt,
  idle,
  isCarried,
  isDelegated,
  isIdle,
  leftIdle,
  makeMain,
  markBlocked,
  moveTo,
  openUnder,
  resumeIdle,
  sections,
  split,
  takeBack,
  unblock,
  workOnNoise,
  type Lane,
  type Plan,
} from "./flow";
import { EDITABLE_STATUSES, MAX_BOARD_CHARS, MAX_PLAN, TASK_ACTIONS, type TaskAction } from "./live";
import { refreshCalendar, screenState } from "./liveScreen";
import type { DbData } from "./db-types";
import type { WeekData } from "./scheduler";
import type { ScreenCommand } from "./screen-types";
import type { Change, NewTask, Task, TaskPatch } from "./types";
import type { Worry } from "./worry-types";
import { createTasksForWorries } from "./worryTasks";

// ---- Aliases: the model says t12, never a Notion id ----------------------------------------
export type Aliases = { of: (id: string) => string; id: (alias: string) => string | undefined };
export function createAliases(): Aliases {
  const idOf = new Map<string, string>();
  const aliasOf = new Map<string, string>();
  let n = 0;
  return {
    of(id) {
      let a = aliasOf.get(id);
      if (!a) {
        a = `t${++n}`;
        aliasOf.set(id, a);
        idOf.set(a, id);
      }
      return a;
    },
    id: (alias) => idOf.get(alias.trim().toLowerCase()),
  };
}

export type LiveEnv = {
  /** The board as it is right now (latest render). */
  mc: () => MC;
  aliases: Aliases;
  /** Put something on the screen (shared with Claude Code's screen commands). Changes no task. */
  run: (cmd: ScreenCommand) => Promise<Record<string, unknown>>;
  /** Scroll to these items and light them up: what was just changed, shown as it happens. */
  reveal: (ids: string[]) => void;
  /** A line in the Live panel saying what was just changed. */
  note: (text: string) => void;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const real = (tasks: Task[]) => tasks.filter((t) => !t.id.startsWith("tmp-"));
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const quote = (names: string[]) => names.map((n) => `"${n}"`).join(", ");

// ---- The board, as text ----------------------------------------------------------------------
export function describeBoard(mc: MC, a: Aliases): string {
  const { board, today } = mc;
  const tasks = real(mc.tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const kids = new Map<string, number>();
  for (const t of tasks) if (t.parentId) kids.set(t.parentId, (kids.get(t.parentId) ?? 0) + 1);
  const s = sections(tasks, today);

  const line = (t: Task) => {
    const parent = t.parentId ? byId.get(t.parentId) : undefined;
    const waiting = isDelegated(t) && !((expectAt(t.expectBy) ?? Infinity) <= Date.now());
    return [
      a.of(t.id),
      t.level ? LEVEL_LABELS[t.level] : "Task",
      t.name,
      t.departmentIds.map(mc.deptName).join(", ") || "no department",
      parent ? `in ${a.of(parent.id)} "${parent.name}"` : t.parentId ? `in "${mc.titleOf(t.parentId)}"` : "",
      t.priority ?? "",
      t.due ? `due ${t.due}` : "",
      t.estMin ? `~${t.estMin} min` : "",
      t.sprintId ? (t.sprintId === board.currentSprintId ? "current sprint" : `sprint "${mc.titleOf(t.sprintId)}"`) : "",
      t.status ?? "",
      t.noise ? "pop-up" : "",
      isDelegated(t)
        ? waiting
          ? `delegated, waiting${t.expectBy ? ` (answer expected ${t.expectBy})` : ""}`
          : "delegated, the answer is due: follow up"
        : isIdle(t)
          ? "idle: handed to an AI session"
          : "",
      leftIdle(t) && !t.delegatedAt ? "LEFT IDLE when the last day ended" : "",
      t.missedOn && !t.focus ? `carried over: planned ${t.missedOn}, not finished` : "",
      kids.has(t.id) ? `${kids.get(t.id)} open sub-items` : "",
    ]
      .filter(Boolean)
      .join(" | ");
  };
  const block = (title: string, list: Task[], empty = "(none)") =>
    `${title} (${list.length}):\n${list.length ? list.map(line).join("\n") : empty}`;

  const inHands = (t: Task) => !isIdle(t);
  const lanes = [...s.dashboard, ...s.today, ...s.detour];
  const idleNow = lanes.filter((t) => isIdle(t) && !isDelegated(t));
  const delegated = tasks.filter(isDelegated);
  const delegatedIds = new Set(delegated.map((t) => t.id));
  const carried = s.backlog.filter((t) => isCarried(t));
  const carriedIds = new Set(carried.map((t) => t.id));
  const rank = (t: Task) => ({ P0: 0, P1: 1, P2: 2 })[t.priority ?? ""] ?? 3;
  const todo = s.backlog
    .filter((t) => !carriedIds.has(t.id) && !delegatedIds.has(t.id))
    .sort((x, y) => rank(x) - rank(y) || (x.due ?? "9999").localeCompare(y.due ?? "9999"));

  const day = board.day;
  const started = day?.signedIn && !day.signedOut ? ` (started ${new Date(day.signedIn).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})` : "";
  const text = [
    `Today is ${new Date(`${today}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })} (${today}).`,
    dayIsOn(tasks) ? `The day is running${started}.` : "The day has NOT started: nothing is in Main, Task switch or Today.",
    "Line format: alias | level | name | department | parent | priority | due | length | sprint | status | notes",
    "",
    `MAIN (working on right now):\n${s.main ? line(s.main) : "(empty)"}`,
    block("TASK SWITCH (next in line)", s.dashboard.filter(inHands)),
    block("TODAY (planned, after the task switch)", s.today.filter(inHands)),
    block("IDLE (handed to an AI session, waiting)", idleNow),
    block("DELEGATED (handed to a person)", delegated),
    block("WORKING ON NOISE (unplanned, being done anyway)", s.detour.filter(inHands)),
    block("NOISE THAT CAME UP (unplanned, not picked up)", s.noise.filter((t) => !delegatedIds.has(t.id))),
    block("CARRIED OVER (planned or started earlier, not finished)", carried),
    block("TO-DO LIST (everything else that is open)", todo),
    `DONE TODAY (${board.doneToday.length}): ${board.doneToday.map((d) => d.name).join("; ") || "nothing yet"}`,
    `Departments: ${board.departments.map((d) => d.name).join(", ") || "none"}`,
  ].join("\n");
  return text.length > MAX_BOARD_CHARS ? `${text.slice(0, MAX_BOARD_CHARS - 60)}\n… (cut: the board is longer than fits)` : text;
}

/** Today's plan after a change: what the model says back ("Main is now …"). */
function lanesNow(env: LiveEnv) {
  const mc = env.mc();
  const s = sections(real(mc.tasks), mc.today);
  const label = (t: Task) => `${env.aliases.of(t.id)} "${t.name}"${isIdle(t) ? " (idle)" : ""}`;
  return { main: s.main ? label(s.main) : null, task_switch: s.dashboard.map(label), today: s.today.map(label) };
}

// ---- Finding what the user meant ---------------------------------------------------------
/** An alias (t12) or, failing that, an exact name. Waits a moment for items that were just created. */
async function find(env: LiveEnv, ref: unknown): Promise<Task | null> {
  if (typeof ref !== "string" || !ref.trim()) return null;
  const id = env.aliases.id(ref);
  if (id) {
    for (let i = 0; i < 25; i++) {
      const t = env.mc().tasks.find((x) => x.id === id);
      if (t) return t;
      await tick(200); // just created: the board picks it up on its next sync
    }
    return null;
  }
  const name = ref.trim().toLowerCase();
  const hits = real(env.mc().tasks).filter((t) => t.name.toLowerCase() === name);
  return hits.length === 1 ? hits[0] : null;
}

async function findAll(env: LiveEnv, refs: unknown) {
  const found: Task[] = [];
  const unknown: string[] = [];
  for (const ref of Array.isArray(refs) ? refs : [refs]) {
    const t = await find(env, ref);
    if (t && !found.some((x) => x.id === t.id)) found.push(t);
    else if (!t) unknown.push(String(ref));
  }
  return { found, unknown };
}

const unknownNote = (unknown: string[]) =>
  unknown.length ? { unknown: unknown, hint: "These aliases are not on the board. Call get_board and use its aliases." } : {};

function mergeChanges(changes: Change[]): Change[] {
  const map = new Map<string, TaskPatch>();
  for (const c of changes) map.set(c.id, { ...map.get(c.id), ...c.patch });
  return [...map].map(([id, patch]) => ({ id, patch }));
}

/** Save a plan and learn the real ids of anything it created. */
async function save(env: LiveEnv, plan: Plan) {
  let created: { tempId: string; id: string }[] = [];
  const ok = await env.mc().apply(plan, async (changes, creates) => {
    const res = await applyChanges(changes, creates);
    created = res.created;
    return res;
  });
  await tick();
  return { ok, created };
}

const FAILED = { ok: false, error: "The change could not be saved, so it was undone. Tell the user it didn't go through." };

// ---- The tools --------------------------------------------------------------------------------
type Args = Record<string, unknown>;

export async function runLiveTool(name: string, args: Args, env: LiveEnv): Promise<unknown> {
  switch (name) {
    case "get_board":
      return { board: describeBoard(env.mc(), env.aliases) };
    case "recommend_day":
      return recommendDay(env, args);
    case "show_on_screen":
      return env.run({
        action: "show",
        view: args.view as never,
        highlight: Array.isArray(args.highlight) ? (args.highlight as string[]) : undefined,
        open: typeof args.open === "string" ? args.open : undefined,
        close_details: args.close_details === true,
        filters: (args.filters as never) ?? undefined,
        clear_filters: args.clear_filters === true,
      });
    case "get_calendar":
      return getCalendar(env, args);
    case "plan_calendar":
      return planCalendar(env);
    case "set_lengths":
      return setLengths(env, args);
    case "move_to_sprint":
      return moveSprint(env, args);
    case "stage_plan":
      return env.run({ action: "stage_plan", tasks: Array.isArray(args.order) ? (args.order as string[]) : [] });
    case "plan_day":
      return planDay(env, args);
    case "task_action":
      return taskAction(env, args);
    case "add_tasks":
      return addTasks(env, args);
    case "edit_task":
      return editTask(env, args);
    case "split_task":
      return splitTask(env, args);
    case "log_worries":
      return logWorries(env, args);
    case "create_worry_tasks":
      return createWorryTasksTool(env, args);
    case "end_day":
      return endDay(env, args);
    default:
      return { ok: false, error: `Unknown tool "${name}".` };
  }
}

// ---- Calendar ------------------------------------------------------------------------------------
async function fetchWeek(start?: string): Promise<WeekData> {
  const res = await fetch(`/api/schedule${start ? `?start=${start}` : ""}`, { cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as WeekData & { error?: string };
  if (!res.ok || data.error) throw new Error(data.error ?? "Couldn't read the calendar.");
  return data;
}

async function getCalendar(env: LiveEnv, args: Args) {
  const today = env.mc().today;
  const raw = typeof args.day === "string" ? args.day.trim().toLowerCase() : "today";
  const day = raw === "tomorrow" ? dayAfter(today, 1) : DAY.test(raw) ? raw : today;
  let week: WeekData;
  try {
    week = await fetchWeek(day === today ? undefined : day);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (args.show !== false) await env.run({ action: "show", view: "calendar" });
  const tz = week.timeZone;
  const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz });
  const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
  const name = (id: string, fallback?: string) => {
    const t = env.mc().tasks.find((x) => x.id === id);
    return t ? `${env.aliases.of(t.id)} "${t.name}"` : `"${fallback ?? "a task"}"`;
  };
  const slots = week.slots
    .filter((s) => dayOf(s.start) === day)
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((s) => ({ task: name(s.taskId, s.taskName), from: time(s.start), to: time(s.end), now: s.inProgress || undefined, pinned: s.pinned || undefined }));
  const blocks = week.blocks.filter((b) => dayOf(b.start) === day).map((b) => ({ label: b.label, from: time(b.start), to: time(b.end) }));
  const busy = week.busy.filter((b) => dayOf(b.start) === day).map((b) => `${time(b.start)}–${time(b.end)}`);
  if (slots.length) env.reveal(week.slots.filter((s) => dayOf(s.start) === day).map((s) => s.taskId));
  return {
    ok: true,
    day,
    time_zone: tz,
    showing: args.show !== false ? "calendar" : undefined,
    planned: slots,
    focus_blocks: blocks,
    busy_in_google: busy,
    google_connected: week.google.connected,
    at_risk: week.atRisk.slice(0, 8).map((r) => ({ task: name(r.taskId, r.task?.name), due: r.deadline.slice(0, 10), late_or_unplaced_min: r.lateMin + r.unplacedMin })),
    need_a_length: week.noLength.slice(0, 10).map((t) => name(t.id, t.name)),
    no_room: week.noRoom.slice(0, 8).map((u) => name(u.taskId, u.task?.name)),
    last_planned: week.lastPlanAt,
  };
}

/** Run the calendar planner (writes slots and pushes them to Google). Only on a clear ask. */
async function planCalendar(env: LiveEnv) {
  await env.run({ action: "show", view: "calendar" });
  const res = await runSchedule();
  refreshCalendar();
  if (!res.ok) return { ok: false, error: res.error };
  const s = res.summary;
  const byId = new Map(env.mc().tasks.map((t) => [t.id, t]));
  const nm = (id: string) => byId.get(id)?.name ?? "a task";
  env.note(`Calendar planned${s ? `: ${s.planned} slots` : ""}`);
  return {
    ok: true,
    planned_slots: s?.planned,
    changed: s ? { created: s.created, updated: s.updated, removed: s.removed } : undefined,
    at_risk: s?.atRisk.slice(0, 8).map((r) => nm(r.taskId)),
    unscheduled: s?.unscheduled.slice(0, 10).map((u) => `${nm(u.taskId)} (${u.reason === "no-length" ? "needs a length" : "no room"})`),
    message: s?.message,
  };
}

async function setLengths(env: LiveEnv, args: Args) {
  const items = (Array.isArray(args.items) ? args.items : []) as Args[];
  const resolved: { taskId: string; minutes: number; name: string }[] = [];
  const unknown: string[] = [];
  for (const it of items.slice(0, 30)) {
    const t = await find(env, it.task);
    const minutes = Number(it.minutes);
    if (!t) unknown.push(String(it.task));
    else if (Number.isFinite(minutes)) resolved.push({ taskId: t.id, minutes: Math.min(480, Math.max(5, Math.round(minutes))), name: t.name });
  }
  if (!resolved.length) return { ok: false, error: "Nothing to set: give tasks and minutes.", ...unknownNote(unknown) };
  const res = await acceptEstimates(resolved.map(({ taskId, minutes }) => ({ taskId, minutes })));
  if (!res.ok) return { ok: false, error: res.error };
  refreshCalendar();
  env.note(`Lengths set: ${resolved.map((r) => `"${r.name}" ${r.minutes} min`).join(", ")}`);
  env.reveal(res.saved);
  return { ok: true, saved: resolved.filter((r) => res.saved.includes(r.taskId)).map((r) => `${r.name}: ${r.minutes} min`), skipped: res.skipped.length ? res.skipped : undefined, calendar_replanned: res.saved.length > 0, ...unknownNote(unknown) };
}

// ---- Sprints --------------------------------------------------------------------------------------
async function moveSprint(env: LiveEnv, args: Args) {
  const { found, unknown } = await findAll(env, args.tasks);
  if (!found.length) return { ok: false, error: "None of those are on the board.", ...unknownNote(unknown) };
  const res = await fetch("/api/db", { cache: "no-store" });
  const db = (await res.json().catch(() => ({}))) as Partial<DbData> & { error?: string };
  if (!res.ok || db.error) return { ok: false, error: db.error ?? "Couldn't read the sprints." };
  if (!db.enabled) return { ok: false, error: "Sprints can only be changed once the board runs on Neon (Database view)." };
  const want = typeof args.sprint === "string" ? args.sprint.trim().toLowerCase() : "";
  const sprints = db.sprints ?? [];
  const byStatus = (s: string) => sprints.find((x) => x.status.toLowerCase() === s);
  const target =
    want === "none" ? null : (byStatus(want) ?? sprints.find((x) => x.name.toLowerCase() === want) ?? sprints.find((x) => x.name.toLowerCase().includes(want)));
  if (target === undefined)
    return { ok: false, error: `No sprint called "${args.sprint}".`, sprints: sprints.filter((x) => x.status !== "Past").map((x) => `${x.name} (${x.status})`) };
  const r = await moveToSprint(found.map((t) => t.id), target?.id ?? null);
  if (!r.ok) return { ok: false, error: r.error };
  env.note(`${target ? `Moved to ${target.name}` : "Taken out of every sprint"}: ${quote(found.map((t) => t.name))}`);
  return { ok: true, moved: found.map((t) => t.name), sprint: target ? `${target.name} (${target.status})` : "none", ...unknownNote(unknown) };
}

const dayAfter = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

// ---- Worry dump ---------------------------------------------------------------------------------
// The worries from the last log_worries in this browser, for "yes, create them".
let lastWorryIds: number[] = [];

async function fetchWorries(): Promise<Worry[]> {
  const res = await fetch("/api/worries", { cache: "no-store" });
  const data = (await res.json().catch(() => ({}))) as { worries?: Worry[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? "Couldn't read the worry list.");
  return data.worries ?? [];
}

async function logWorries(env: LiveEnv, args: Args) {
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (!text) return { ok: false, error: "Nothing to log: pass what the user said." };
  const res = await fetch("/api/worries", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  const data = (await res.json().catch(() => ({}))) as { worries?: Worry[]; note?: string; error?: string };
  if (!res.ok) return { ok: false, error: data.error ?? "The worries couldn't be logged." };
  const worries = data.worries ?? [];
  lastWorryIds = worries.map((w) => w.id);
  void env.run({ action: "show", view: "worries" });
  const byId = new Map(env.mc().tasks.map((t) => [t.id, t]));
  const covered = worries
    .filter((w) => w.status === "allotted")
    .map((w) => ({ worry: w.text, task: (w.taskId && byId.get(w.taskId)?.name) || w.taskName }));
  const needsTask = worries
    .filter((w) => w.status === "worried")
    .map((w) => ({ worry: w.text, suggested_task: w.suggestion?.name ?? null, due: w.suggestion?.due ?? null }));
  let created = false;
  if (args.create_tasks === true && needsTask.length) created = await createTasksForWorries(env.mc(), worries);
  if (worries.length) env.note(`Logged ${worries.length} ${worries.length === 1 ? "worry" : "worries"}${created ? ", tasks added to Noise" : ""}`);
  return { ok: true, note: data.note, covered, needs_task: needsTask, tasks_created: created };
}

async function createWorryTasksTool(env: LiveEnv, args: Args) {
  let all: Worry[];
  try {
    all = await fetchWorries();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const wanted = args.scope === "all" ? all.filter((w) => w.status === "worried") : all.filter((w) => w.status === "worried" && lastWorryIds.includes(w.id));
  if (!wanted.length) return { ok: false, error: "No worries are waiting for a task." };
  const ok = await createTasksForWorries(env.mc(), wanted);
  if (!ok) return FAILED;
  await tick();
  env.note(`Added ${wanted.length} ${wanted.length === 1 ? "task" : "tasks"} to Noise for your worries`);
  return { ok: true, created_in_noise: wanted.map((w) => w.suggestion?.name ?? w.text) };
}

/** The recommendations, shown on screen: the same list the panel shows, fetched once. */
async function recommendDay(env: LiveEnv, args: Args) {
  const r = await env.run({ action: "recommend", fresh: args.fresh === true });
  if (!r.ok) return r;
  return { ...r, day_running: dayIsOn(env.mc().tasks), max_items: MAX_PLAN, plan_changed: false };
}

async function planDay(env: LiveEnv, args: Args) {
  // "Save it" / "start with that": exactly the draft on screen, as the user left it.
  const onScreen = args.use_screen_draft === true ? screenState().draft?.filter((id) => !id.startsWith("tmp-")) : null;
  if (args.use_screen_draft === true && !onScreen?.length)
    return { ok: false, error: "There is no plan draft on screen. Use stage_plan first, or pass order." };
  const { found, unknown } = onScreen ? await findAll(env, onScreen.map((id) => env.aliases.of(id))) : await findAll(env, args.order);
  if (!found.length) return { ok: false, error: "None of those are on the board.", ...unknownNote(unknown) };
  const picked = found.slice(0, MAX_PLAN);
  const order = picked.map((t) => t.id);
  const { tasks, apply } = env.mc();
  const starting = !dayIsOn(tasks);
  const plan = commitPlan(tasks, order);
  const ok = starting ? await apply(plan, (changes, creates) => signIn(changes, creates, order)) : await apply(plan);
  await tick();
  if (!ok) return FAILED;
  // Remember what was actually planned, so tomorrow's recommendations know what was taken.
  void fetch("/api/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: order }) }).catch(() => {});
  env.note(starting ? `Day started: ${picked.length} planned, Main is "${picked[0].name}"` : `Plan set: ${picked.length} items, Main is "${picked[0].name}"`);
  await env.run({ action: "show", view: "focus" });
  env.reveal(order);
  const check = checkPlan(picked);
  return {
    ok: true,
    started_day: starting,
    now: lanesNow(env),
    load_check: check ? `${check.title}: ${check.detail}` : undefined,
    left_out: found.length > MAX_PLAN ? `Only the first ${MAX_PLAN} fit in a day; the rest stayed on the to-do list.` : undefined,
    ...unknownNote(unknown),
  };
}

const ACTION_WORD: Record<TaskAction, string> = {
  done: "Done",
  blocked: "Blocked",
  unblock: "Unblocked",
  make_main: "Now Main",
  idle: "Handed to AI (idle)",
  resume: "Back from idle",
  delegate: "Delegated",
  take_back: "Taken back",
  work_on_noise: "Working on noise",
  to_today: "Added to Today",
  to_task_switch: "Moved to the Task switch",
  to_todo: "Back to the to-do list",
  to_noise: "Back to Noise",
};

async function taskAction(env: LiveEnv, args: Args) {
  const action = args.action as TaskAction;
  if (!TASK_ACTIONS.includes(action)) return { ok: false, error: `Unknown action. Use one of: ${TASK_ACTIONS.join(", ")}.` };
  const { found, unknown } = await findAll(env, args.tasks);
  if (!found.length) return { ok: false, error: "None of those are on the board.", ...unknownNote(unknown) };
  const { tasks, today } = env.mc();
  const remind = typeof args.remind_in_minutes === "number" && args.remind_in_minutes > 0 ? Math.round(args.remind_in_minutes) : null;
  const expect = typeof args.expect_by === "string" && DAY.test(args.expect_by) ? args.expect_by : undefined;
  const end = Number.MAX_SAFE_INTEGER;

  // Several tasks, one save: each step sees the board the previous one left behind.
  let local = tasks;
  const lane = (t: Task, to: Lane, at: number) => moveTo(local, t, to, at, today);
  const changes: Change[] = [];
  const did: string[] = [];
  const skipped: { task: string; why: string }[] = [];
  for (const target of found) {
    const t = local.find((x) => x.id === target.id);
    const skip = (why: string) => skipped.push({ task: `${env.aliases.of(target.id)} "${target.name}"`, why });
    if (!t) {
      skip("it is no longer open");
      continue;
    }
    let plan: Plan | null = null;
    if (action === "done") {
      const under = openUnder(local, t);
      if (under && args.include_sub_items !== true)
        skip(`it still has ${under} open item${under === 1 ? "" : "s"} under it. Ask the user whether to close those too, then call again with include_sub_items true`);
      else plan = done(local, t, today);
    } else if (action === "blocked") plan = markBlocked(local, t, today);
    else if (action === "unblock") plan = unblock(local, t, today);
    else if (action === "make_main") plan = makeMain(local, t, today);
    else if (action === "idle") {
      if (!t.focus) skip("it isn't in today's lanes. Put it in the plan first (to_today or make_main)");
      else plan = idle(local, t, today, remind);
    } else if (action === "resume") {
      if (!isIdle(t)) skip("it isn't idle");
      else plan = resumeIdle(local, t, today);
    } else if (action === "delegate") plan = delegate(local, t, today, expect);
    else if (action === "take_back") {
      if (!isDelegated(t)) skip("it isn't delegated");
      else plan = takeBack(local, t, today);
    } else if (action === "work_on_noise") plan = workOnNoise(local, t, today);
    else if (action === "to_today") plan = lane(t, "today", end);
    else if (action === "to_task_switch") plan = lane(t, "dashboard", end);
    else if (action === "to_todo") plan = lane(t, "backlog", 0);
    else if (action === "to_noise") plan = lane(t, "noise", 0);
    if (!plan) continue;
    changes.push(...plan.changes);
    local = applyLocal(local, plan.changes);
    did.push(t.name);
  }
  if (!did.length) return { ok: false, nothing_changed: true, skipped, ...unknownNote(unknown) };

  const { ok } = await save(env, { changes: mergeChanges(changes), creates: [] });
  if (!ok) return FAILED;
  env.note(`${ACTION_WORD[action]}: ${quote(did)}`);
  env.reveal(found.filter((t) => did.includes(t.name)).map((t) => t.id));
  return { ok: true, action, applied_to: did, skipped: skipped.length ? skipped : undefined, now: lanesNow(env), ...unknownNote(unknown) };
}

const LANE_OF = { today: "today", task_switch: "dashboard", todo: "backlog", noise: "noise" } as const;

async function addTasks(env: LiveEnv, args: Args) {
  const lane = LANE_OF[args.lane as keyof typeof LANE_OF];
  if (!lane) return { ok: false, error: "lane must be today, task_switch, todo or noise." };
  const items = (Array.isArray(args.items) ? args.items : []).slice(0, 12) as Args[];
  const { tasks, today, board } = env.mc();
  const deptByName = new Map(board.departments.map((d) => [d.name.toLowerCase(), d.id]));

  let current = tasks;
  const plan: Plan = { changes: [], creates: [] };
  const problems: string[] = [];
  for (const item of items) {
    const name = typeof item.name === "string" ? item.name.trim().slice(0, 300) : "";
    if (!name) continue;
    const parent = item.parent ? await find(env, item.parent) : null;
    if (item.parent && !parent) problems.push(`"${name}": parent ${String(item.parent)} isn't on the board, so it was added without one`);
    const level: Level = LEVELS.includes(item.level as Level) ? (item.level as Level) : parent?.level ? CHILD_LEVEL[parent.level] : "task";
    const dept = typeof item.department === "string" ? deptByName.get(item.department.trim().toLowerCase()) : undefined;
    const p = addTask(current, today, {
      name,
      lane,
      level,
      parentId: parent?.id ?? null,
      departmentIds: dept ? [dept] : (parent?.departmentIds ?? []),
      priority: PRIORITIES.includes(item.priority as (typeof PRIORITIES)[number]) ? (item.priority as string) : null,
      due: typeof item.due === "string" && DAY.test(item.due) ? item.due : null,
    });
    plan.creates.push(...p.creates);
    plan.changes.push(...p.changes);
    current = [...applyLocal(current, p.changes), ...p.creates.map(draftTask)];
  }
  if (!plan.creates.length) return { ok: false, error: "Nothing to add: every item needs a name." };

  const { ok, created } = await save(env, { changes: mergeChanges(plan.changes), creates: plan.creates });
  if (!ok) return FAILED;
  const realId = new Map(created.map((c) => [c.tempId, c.id]));
  const made = plan.creates.map((c: NewTask) => ({ task: realId.has(c.tempId) ? env.aliases.of(realId.get(c.tempId)!) : undefined, name: c.name }));
  env.note(`Added to ${{ today: "Today", dashboard: "the Task switch", backlog: "the to-do list", noise: "Noise" }[lane]}: ${quote(made.map((m) => m.name))}`);
  env.reveal(created.map((c) => c.id));
  return { ok: true, created: made, problems: problems.length ? problems : undefined, now: lanesNow(env) };
}

async function editTask(env: LiveEnv, args: Args) {
  const t = await find(env, args.task);
  if (!t) return { ok: false, error: "That task isn't on the board.", ...unknownNote([String(args.task)]) };
  const patch: TaskPatch = {};
  const said: string[] = [];
  if (typeof args.name === "string" && args.name.trim() && args.name.trim() !== t.name) {
    patch.name = args.name.trim().slice(0, 300);
    said.push(`renamed to "${patch.name}"`);
  }
  if (typeof args.priority === "string") {
    if (args.priority === "none") patch.priority = null;
    else if (PRIORITIES.includes(args.priority as (typeof PRIORITIES)[number])) patch.priority = args.priority;
    if (patch.priority !== undefined) said.push(patch.priority ? `priority ${patch.priority}` : "priority cleared");
  }
  if (typeof args.due === "string") {
    if (args.due === "none") patch.due = null;
    else if (DAY.test(args.due)) patch.due = args.due;
    else return { ok: false, error: "due must be YYYY-MM-DD or none." };
    said.push(patch.due ? `due ${patch.due}` : "due date cleared");
  }
  if (typeof args.status === "string") {
    if (!(EDITABLE_STATUSES as readonly string[]).includes(args.status))
      return { ok: false, error: `status must be one of: ${EDITABLE_STATUSES.join(", ")}. To finish a task use task_action done.` };
    patch.status = args.status;
    // Cancelled leaves the board: free its lane and close an open idle period.
    if (args.status === "Cancelled") Object.assign(patch, closeIdle(t), { focus: null, focusOrder: null });
    said.push(`status ${args.status}`);
  }
  if (!Object.keys(patch).length) return { ok: false, error: "Nothing to change: give a name, priority, due or status." };

  const { tasks, today } = env.mc();
  const own: Change[] = [{ id: t.id, patch }];
  const refill = patch.status === "Cancelled" ? autofill(applyLocal(tasks, own), today) : [];
  const { ok } = await save(env, { changes: mergeChanges([...own, ...refill]), creates: [] });
  if (!ok) return FAILED;
  env.note(`"${t.name}": ${said.join(", ")}`);
  if (patch.status !== "Cancelled") env.reveal([t.id]);
  return { ok: true, task: `${env.aliases.of(t.id)} "${patch.name ?? t.name}"`, changed: said, now: patch.status === "Cancelled" ? lanesNow(env) : undefined };
}

async function splitTask(env: LiveEnv, args: Args) {
  const t = await find(env, args.task);
  if (!t) return { ok: false, error: "That task isn't on the board.", ...unknownNote([String(args.task)]) };
  const parts = (Array.isArray(args.parts) ? args.parts : []).map((p) => String(p).trim().slice(0, 300)).filter(Boolean).slice(0, 10);
  if (parts.length < 2) return { ok: false, error: "A split needs at least two parts." };
  const { tasks, today } = env.mc();
  const plan = split(tasks, t, parts, today);
  const { ok, created } = await save(env, plan);
  if (!ok) return FAILED;
  const realId = new Map(created.map((c) => [c.tempId, c.id]));
  env.note(`Split "${t.name}" into ${parts.length}: ${quote(parts)}`);
  env.reveal([t.id, ...created.map((c) => c.id)]);
  return {
    ok: true,
    kept: plan.changes.some((c) => c.id === t.id && c.patch.name) ? `${env.aliases.of(t.id)} is now "${parts[0]}"` : `${env.aliases.of(t.id)} "${t.name}" is the parent`,
    created: plan.creates.map((c) => ({ task: realId.has(c.tempId) ? env.aliases.of(realId.get(c.tempId)!) : undefined, name: c.name })),
    now: lanesNow(env),
  };
}

async function endDay(env: LiveEnv, args: Args) {
  const { board, tasks, apply } = env.mc();
  if (!dayIsOn(tasks)) return { ok: false, error: "No day is running: nothing is in Main, Task switch or Today, so there is nothing to end." };
  const day = board.day;
  const { carried, stats, changes, returnIds, dropIds, idleLogs } = endOfDay(board, tasks);
  const notes = (typeof args.notes === "string" && args.notes.trim() ? args.notes.trim() : (day?.notes ?? "")).slice(0, 2000);
  const ok = await apply({ changes, creates: [] }, () => signOut(day?.id ?? null, stats, notes, returnIds, dropIds, undefined, idleLogs));
  await tick();
  if (!ok) return FAILED;
  env.note(`Day ended: ${stats.done} done, ${carried.length} back on the to-do list`);
  void env.run({ action: "show", view: "focus" });
  return {
    ok: true,
    done: stats.done,
    signal_done: stats.signalDone,
    noise_done: stats.noiseDone,
    planned_done: `${stats.plannedDone} of ${stats.planned}`,
    idle_minutes: stats.idleMinutes,
    back_on_the_todo_list: carried.slice(0, 10).map((t) => t.name),
    notes_saved: !!notes,
  };
}
