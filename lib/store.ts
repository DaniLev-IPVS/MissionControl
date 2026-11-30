import "server-only";
import { NEON_BOARD, mcdb } from "./db";
import * as neon from "./neonStore";
import * as notion from "./notion";
import type { Soft } from "./notion";
import type { Day, DayStats, Department, DoneItem, NewTask, Task, TaskPatch, TreeTask } from "./types";

// One way in for the board's data, whichever database holds it.
//   DATA_BACKEND unset   -> everything on Notion (as before).
//   DATA_BACKEND=neon    -> the personal board, departments, sprints and the day log on Neon;
//                           the shared Influity board still read from and written to Notion.

const sharedOn = () => !!process.env.NOTION_TOKEN;

export async function fetchOpenTasks(): Promise<Soft<Task[]>> {
  if (!NEON_BOARD) return notion.fetchOpenTasks();
  const [mine, shared] = await Promise.all([
    neon.fetchOpenTasks(),
    sharedOn() ? notion.fetchSharedOpen() : { value: [] as Task[], warnings: [] },
  ]);
  return { value: [...mine, ...shared.value], warnings: shared.warnings };
}

export async function fetchDoneSince(sinceISO: string): Promise<DoneItem[]> {
  if (!NEON_BOARD) return notion.fetchDoneSince(sinceISO);
  const [mine, shared] = await Promise.all([
    neon.fetchDoneSince(sinceISO),
    sharedOn() ? notion.fetchSharedDoneSince(sinceISO).catch(() => []) : [],
  ]);
  return [...mine, ...shared];
}

export async function fetchAllTasks(): Promise<TreeTask[]> {
  if (!NEON_BOARD) return notion.fetchAllTasks();
  const [mine, shared] = await Promise.all([
    neon.fetchAllTasks(),
    sharedOn() ? notion.fetchSharedAll().catch(() => []) : [],
  ]);
  return [...mine, ...shared];
}

export const fetchDepartments = (): Promise<Department[]> => (NEON_BOARD ? neon.fetchDepartments() : notion.fetchDepartments());
export const fetchCurrentSprintId = (): Promise<string | null> =>
  NEON_BOARD ? neon.fetchCurrentSprintId() : notion.fetchCurrentSprintId();

export async function fetchTitle(id: string): Promise<string> {
  if (!NEON_BOARD) return notion.fetchTitle(id);
  const name = await neon.fetchTitle(id);
  return name !== "Untitled" || !sharedOn() ? name : notion.fetchTitle(id);
}

export async function fetchDaysSafe(sinceDay: string): Promise<Soft<Day[]>> {
  if (!NEON_BOARD) return notion.fetchDaysSafe(sinceDay);
  try {
    return { value: await neon.fetchDays(sinceDay), warnings: [] };
  } catch (err) {
    return { value: [], warnings: [`The day log couldn't load: ${err instanceof Error ? err.message : String(err)}`] };
  }
}

export const createDay = (day: string, signedIn: string, plannedIds: string[]) =>
  NEON_BOARD ? neon.createDay(day, signedIn, plannedIds) : notion.createDay(day, signedIn, plannedIds);

export const updateDay = (
  id: string,
  patch: Partial<DayStats> & { signedIn?: string | null; signedOut?: string | null; notes?: string; plannedIds?: string[] },
) => (NEON_BOARD ? neon.updateDay(id, patch) : notion.updateDay(id, patch));

/** Save a board edit. Returns a warning when only part of it could be saved. */
export async function updateTask(id: string, patch: TaskPatch): Promise<string | null> {
  if (!NEON_BOARD) return notion.updateTaskInNotion(id, patch);
  if ((await neon.neonTaskIds([id])).has(id)) {
    await neon.updateTask(id, patch);
    return null;
  }
  const { estMin, ...rest } = patch;
  if (!Object.keys(rest).length) return estMin !== undefined ? "Influity tasks keep their length in Notion: set it there." : null;
  return notion.updateTaskInNotion(id, rest);
}

/** New tasks go where their parent lives (a split on an Influity task stays on Influity). */
export async function createTask(t: NewTask, sprintId: string | null): Promise<string> {
  if (!NEON_BOARD) return notion.createTaskInNotion(t, sprintId);
  if (t.parentId && sharedOn() && !(await neon.neonTaskIds([t.parentId])).has(t.parentId)) return notion.createTaskInNotion(t, null);
  return neon.createTask(t, sprintId);
}

/** After a failed load: say which part is the problem. */
export async function diagnose(): Promise<string> {
  if (!NEON_BOARD) return notion.diagnoseNotion();
  try {
    const sql = await mcdb();
    if (!sql) return "DATABASE_URL is not set, so the board has nowhere to read from.";
    await sql`SELECT 1 FROM mc_tasks LIMIT 1`;
    return "the database answered, so the problem is elsewhere. Try again in a moment.";
  } catch (err) {
    return `the database didn't answer: ${err instanceof Error ? err.message : String(err)}`;
  }
}
