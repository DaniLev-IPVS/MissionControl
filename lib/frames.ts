import "server-only";
import { neon } from "@neondatabase/serverless";
import { USE_MOCK } from "./config";

// Objective and Win Condition: why an item is worth doing, and how you'll know you've won.
// Every project, mission and task can carry both. Like delegation, they live in Neon rather
// than as Notion columns, so the personal board and the shared Influity board both get them
// without adding anything to either. A row exists while at least one of the two is filled in.
// On the mock board the fields simply live on the mock tasks.
//
// The same row carries the know-how check: you already know how to do this task, so it needs
// no discovery and can be batched with others like it.

export type Frame = { objective: string | null; winCondition: string | null; knowHow: boolean };
export type FramePatch = { objective?: string | null; winCondition?: string | null; knowHow?: boolean };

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
    await sql`ALTER TABLE task_frames ADD COLUMN IF NOT EXISTS know_how boolean NOT NULL DEFAULT false`;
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
    const rows = await sql`SELECT task_id, objective, win_condition, know_how FROM task_frames`;
    return Object.fromEntries(
      rows.map((r) => [
        r.task_id as string,
        {
          objective: (r.objective as string | null) || null,
          winCondition: (r.win_condition as string | null) || null,
          knowHow: r.know_how === true,
        },
      ]),
    );
  } catch (err) {
    console.error("reading objectives failed", err);
    return {};
  }
}

/** Save the Objective / Win Condition / know-how part of a task edit. A field left out is kept. Throws when it can't be saved. */
export async function saveFrame(taskId: string, patch: FramePatch) {
  const sql = await ensure();
  if (!sql) throw new Error("Objectives need the database (DATABASE_URL is missing).");
  const setObjective = patch.objective !== undefined;
  const setWin = patch.winCondition !== undefined;
  const setKnow = patch.knowHow !== undefined;
  if (!setObjective && !setWin && !setKnow) return;
  await sql`INSERT INTO task_frames (task_id, objective, win_condition, know_how)
    VALUES (${taskId}, ${patch.objective ?? null}, ${patch.winCondition ?? null}, ${patch.knowHow ?? false})
    ON CONFLICT (task_id) DO UPDATE SET
      objective = CASE WHEN ${setObjective} THEN EXCLUDED.objective ELSE task_frames.objective END,
      win_condition = CASE WHEN ${setWin} THEN EXCLUDED.win_condition ELSE task_frames.win_condition END,
      know_how = CASE WHEN ${setKnow} THEN EXCLUDED.know_how ELSE task_frames.know_how END,
      updated_at = now()`;
  // Nothing left in any field: drop the row.
  await sql`DELETE FROM task_frames WHERE task_id = ${taskId} AND objective IS NULL AND win_condition IS NULL AND NOT know_how`;
}
