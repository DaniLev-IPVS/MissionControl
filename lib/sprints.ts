import "server-only";
import { TIME_ZONE } from "./config";
import { getSetting, mcdb, mcdbOrThrow, setSetting, str } from "./db";
import { DEFAULT_SPRINT_SETTINGS, type DbSprint, type SprintLogEntry, type SprintSettings } from "./db-types";
import { SPRINT_COLS, toDbSprint } from "./neonStore";

// Automatic sprints, the way Notion runs them: fixed-length sprints back to back, one Current,
// the one before it Last, older ones Past, and one Next and one Future always waiting.
// When the Current sprint ends:
//   - it becomes Last (the old Last becomes Past),
//   - Next becomes Current (dates set if it had none),
//   - its unfinished tasks move into the new Current sprint (carry-over),
//   - a new Future sprint is added so there is always one ahead,
//   - open tasks with no sprint whose due date falls inside a sprint join it (assign by due).
// Every run writes what it did to the sprint log.

const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function addDays(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The Monday on or before `day`. */
function mondayOf(day: string) {
  const d = new Date(`${day}T12:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  return addDays(day, -back);
}

export async function getSprintSettings(): Promise<SprintSettings> {
  return { ...DEFAULT_SPRINT_SETTINGS, ...(await getSetting<Partial<SprintSettings>>("sprints", {})) };
}

export async function saveSprintSettings(patch: Partial<SprintSettings>) {
  const next = { ...(await getSprintSettings()), ...patch };
  if (!Number.isInteger(next.lengthDays) || next.lengthDays < 1 || next.lengthDays > 60) throw new Error("Sprint length must be 1 to 60 days");
  await setSetting("sprints", next);
  return next;
}

async function log(sprintId: string | null, summary: string) {
  const sql = await mcdbOrThrow();
  await sql`INSERT INTO mc_sprint_log (sprint_id, summary) VALUES (${sprintId}, ${summary})`;
}

export async function fetchSprintLog(limit = 30): Promise<SprintLogEntry[]> {
  const sql = await mcdb();
  if (!sql) return [];
  const rows = await sql`SELECT id, at::text AS at, sprint_id, summary FROM mc_sprint_log ORDER BY at DESC LIMIT ${limit}`;
  return rows.map((r) => ({ id: Number(r.id), at: new Date(str(r.at)).toISOString(), sprintId: (r.sprint_id as string) ?? null, summary: str(r.summary) }));
}

async function all(): Promise<DbSprint[]> {
  const sql = await mcdbOrThrow();
  const rows = await sql.query(`SELECT ${SPRINT_COLS} FROM mc_sprints ORDER BY start_date NULLS LAST, number NULLS LAST`);
  return rows.map(toDbSprint);
}

async function nextNumber() {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT COALESCE(MAX(number), 0) + 1 AS n FROM mc_sprints`;
  return Number(rows[0].n);
}

async function insert(status: DbSprint["status"], start: string, end: string) {
  const sql = await mcdbOrThrow();
  const n = await nextNumber();
  const rows = await sql`INSERT INTO mc_sprints (number, name, start_date, end_date, status)
    VALUES (${n}, ${`Sprint ${n}`}, ${start}::date, ${end}::date, ${status}) RETURNING id`;
  return str(rows[0].id);
}

/** Days a sprint spans (its own dates when it has both, else the default length). */
function spanOf(s: DbSprint, len: number) {
  if (!s.startDate || !s.endDate) return len;
  const days = Math.round((Date.parse(`${s.endDate}T12:00:00Z`) - Date.parse(`${s.startDate}T12:00:00Z`)) / 86400000) + 1;
  return days > 0 && days <= 120 ? days : len;
}

let lastCheck = 0;

/** Cheap guard for busy paths: runs the rollover at most every 10 minutes per server instance. */
export async function maybeRollover() {
  if (Date.now() - lastCheck < 600_000) return null;
  lastCheck = Date.now();
  try {
    return await rolloverSprints();
  } catch (err) {
    console.error("sprint rollover failed", err);
    return null;
  }
}

/** Bring the sprints up to date with today. Returns a summary of what changed (empty = nothing to do). */
export async function rolloverSprints(day = today()): Promise<string[]> {
  const sql = await mcdbOrThrow();
  const settings = await getSprintSettings();
  const len = settings.lengthDays;
  const done: string[] = [];

  // At most a year of catching up, so a broken date can't loop forever.
  for (let guard = 0; guard < 60; guard++) {
    const sprints = await all();
    let current = sprints.find((s) => s.status === "Current");

    if (!current) {
      // No Current sprint: start one this week (or promote Next).
      const next = sprints.find((s) => s.status === "Next");
      const start = mondayOf(day);
      const end = addDays(start, len - 1);
      if (next) {
        await sql`UPDATE mc_sprints SET status = 'Current',
          start_date = COALESCE(start_date, ${start}::date), end_date = COALESCE(end_date, ${end}::date), updated_at = now()
          WHERE id = ${next.id}`;
        done.push(`${next.name} is now the current sprint.`);
      } else {
        const id = await insert("Current", start, end);
        done.push(`Started a new current sprint (${start} to ${end}).`);
        await log(id, done[done.length - 1]);
      }
      continue;
    }

    // Fill in missing dates on the Current sprint.
    if (!current.startDate || !current.endDate) {
      const start = current.startDate ?? mondayOf(day);
      const end = current.endDate ?? addDays(start, len - 1);
      await sql`UPDATE mc_sprints SET start_date = ${start}::date, end_date = ${end}::date, updated_at = now() WHERE id = ${current.id}`;
      current = { ...current, startDate: start, endDate: end };
    }

    if (current.endDate! >= day) break; // still running

    // The Current sprint has ended: roll over.
    const start = addDays(current.endDate!, 1);
    const end = addDays(start, len - 1);
    // Next takes over (or the earliest Future when there's no Next). It starts the day after
    // the old sprint ended and keeps its own length, so a longer sprint you planned stays longer.
    const next =
      sprints.find((s) => s.status === "Next") ??
      sprints.filter((s) => s.status === "Future").sort((a, b) => (a.startDate ?? "9").localeCompare(b.startDate ?? "9"))[0];
    await sql`UPDATE mc_sprints SET status = 'Past', updated_at = now() WHERE status = 'Last'`;
    await sql`UPDATE mc_sprints SET status = 'Last', updated_at = now() WHERE id = ${current.id}`;
    let nextId: string;
    if (next) {
      nextId = next.id;
      const end2 = addDays(start, spanOf(next, len) - 1);
      await sql`UPDATE mc_sprints SET status = 'Current', start_date = ${start}::date, end_date = ${end2}::date, updated_at = now()
        WHERE id = ${next.id}`;
    } else {
      nextId = await insert("Current", start, end);
    }
    let moved = 0;
    if (settings.carryOver) {
      const rows = await sql`UPDATE mc_tasks SET sprint_id = ${nextId}, updated_at = now()
        WHERE sprint_id = ${current.id} AND deleted_at IS NULL AND status NOT IN ('Done', 'Cancelled') RETURNING id`;
      moved = rows.length;
    }
    const nextName = (await sql`SELECT name FROM mc_sprints WHERE id = ${nextId}`)[0]?.name ?? "the next sprint";
    const line = `${current.name} ended. ${nextName} started${moved ? `, with ${moved} unfinished task${moved === 1 ? "" : "s"} carried over` : ""}.`;
    done.push(line);
    await log(nextId, line);
  }

  // Keep one Next and at least one Future ahead, dated back to back after the Current sprint.
  const sprints = await all();
  const current = sprints.find((s) => s.status === "Current");
  if (current?.endDate) {
    const futures = sprints.filter((s) => s.status === "Future").sort((a, b) => (a.startDate ?? "9").localeCompare(b.startDate ?? "9") || (a.number ?? 0) - (b.number ?? 0));
    let next = sprints.find((s) => s.status === "Next");
    if (!next && futures.length) {
      next = futures.shift()!;
      await sql`UPDATE mc_sprints SET status = 'Next', updated_at = now() WHERE id = ${next.id}`;
    }
    let after = current.endDate;
    for (const sp of [next, ...futures]) {
      if (!sp) continue;
      const start = addDays(after, 1);
      const end = addDays(start, spanOf(sp, len) - 1);
      if (sp.startDate !== start || sp.endDate !== end)
        await sql`UPDATE mc_sprints SET start_date = ${start}::date, end_date = ${end}::date, updated_at = now() WHERE id = ${sp.id}`;
      after = end;
    }
    for (const status of ["Next", "Future"] as const) {
      if (status === "Next" ? next : futures.length) continue;
      const start = addDays(after, 1);
      const end = addDays(start, len - 1);
      await insert(status, start, end);
      done.push(`Added ${status === "Next" ? "the next" : "a future"} sprint (${start} to ${end}).`);
      after = end;
      if (status === "Next") next = { id: "new" } as DbSprint;
    }
  }

  if (settings.assignByDue) {
    const rows = await sql`UPDATE mc_tasks t SET sprint_id = s.id, updated_at = now()
      FROM mc_sprints s
      WHERE t.sprint_id IS NULL AND t.deleted_at IS NULL AND t.status NOT IN ('Done', 'Cancelled')
        AND t.due IS NOT NULL AND s.status IN ('Current', 'Next', 'Future')
        AND left(t.due, 10)::date BETWEEN s.start_date AND s.end_date
      RETURNING t.id`;
    if (rows.length) {
      const line = `Filed ${rows.length} task${rows.length === 1 ? "" : "s"} with no sprint into the sprint their due date falls in.`;
      done.push(line);
      await log(null, line);
    }
  }
  return done;
}
