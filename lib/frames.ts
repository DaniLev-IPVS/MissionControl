import "server-only";
import { neon } from "@neondatabase/serverless";
import { USE_MOCK } from "./config";

// Objective and Win Condition: why an item is worth doing, and how you'll know you've won.
// Every project, mission and task can carry both. Like delegation, they live in Neon rather
// than as Notion columns, so the personal board and the shared Influity board both get them
// without adding anything to either. A row exists while at least one of the two is filled in.
// On the mock board the fields simply live on the mock tasks.

export type Frame = { objective: string | null; winCondition: string | null };
export type FramePatch = { objective?: string | null; winCondition?: string | null };

const url = () => (USE_MOCK ? undefined : process.env.DATABASE_URL);
let ready: Promise<void> | null = null;

async function ensure() {
  const u = url();
  if (!u) return null;
  const sql = neon(u);
  ready ??= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS task_frames (
      task_id text PRIMARY KEY,
      objective text,
      win_condition text,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`;
  })().catch((err) => {
    ready = null;
    throw err;
  });
  await ready;
  return sql;
}

/** Every Objective / Win Condition, by task id. Empty when the database isn't connected or can't be read. */
export async function getFrames(): Promise<Record<string, Frame>> {
  try {
    const sql = await ensure();
    if (!sql) return {};
    const rows = await sql`SELECT task_id, objective, win_condition FROM task_frames`;
    return Object.fromEntries(
      rows.map((r) => [
        r.task_id as string,
        { objective: (r.objective as string | null) || null, winCondition: (r.win_condition as string | null) || null },
      ]),
    );
  } catch (err) {
    console.error("reading objectives failed", err);
    return {};
  }
}

/** Save the Objective / Win Condition part of a task edit. A field left out is kept. Throws when it can't be saved. */
export async function saveFrame(taskId: string, patch: FramePatch) {
  const sql = await ensure();
  if (!sql) throw new Error("Objectives need the database (DATABASE_URL is missing).");
  const setObjective = patch.objective !== undefined;
  const setWin = patch.winCondition !== undefined;
  if (!setObjective && !setWin) return;
  await sql`INSERT INTO task_frames (task_id, objective, win_condition)
    VALUES (${taskId}, ${patch.objective ?? null}, ${patch.winCondition ?? null})
    ON CONFLICT (task_id) DO UPDATE SET
      objective = CASE WHEN ${setObjective} THEN EXCLUDED.objective ELSE task_frames.objective END,
      win_condition = CASE WHEN ${setWin} THEN EXCLUDED.win_condition ELSE task_frames.win_condition END,
      updated_at = now()`;
  // Nothing left in either field: drop the row.
  await sql`DELETE FROM task_frames WHERE task_id = ${taskId} AND objective IS NULL AND win_condition IS NULL`;
}
