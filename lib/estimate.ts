import "server-only";
import { z } from "zod";
import { aiMode, generateJSON } from "./ai";
import { isBlockedStatus } from "./config";
import { mcdb, str } from "./db";
import { LENGTH_STEPS, snapLength } from "./length";
import { loadPlanTasks } from "./scheduler";
import type { Task } from "./types";

// AI fills in missing lengths. The planner can't place a task without one, so tasks with no
// estimate are listed under "Unscheduled"; this asks the fast model for minutes and a one-line
// reason, using tasks that already have a length as examples. Nothing is saved until accepted.

export type EstimateSuggestion = {
  taskId: string;
  name: string;
  minutes: number;
  reason: string;
  /** False for Influity tasks (they live in Notion, not in mc_tasks): shown, but can't be saved. */
  savable: boolean;
};

export type EstimateResult = { ok: boolean; suggestions: EstimateSuggestion[]; message?: string };

const MAX_TASKS = 40;
const clampMin = (m: number) => snapLength(m);

const Answer = z.object({
  estimates: z.array(
    z.object({
      id: z.string(),
      minutes: z.number(),
      reason: z.string(),
    }),
  ),
});

function pathOf(t: Task, byId: Map<string, Task>) {
  const names = [t.name];
  let p = t.parentId ? byId.get(t.parentId) : undefined;
  for (let i = 0; p && i < 4; i++) {
    names.unshift(p.name);
    p = p.parentId ? byId.get(p.parentId) : undefined;
  }
  return names.join(" › ");
}

/** Suggested lengths for open tasks that have none. */
export async function suggestEstimates(skip: string[] = []): Promise<EstimateResult> {
  if (!aiMode()) return { ok: false, suggestions: [], message: "AI isn't configured (no ANTHROPIC_API_KEY or AI Gateway), so lengths can't be suggested." };
  const { tasks } = await loadPlanTasks();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const parents = new Set(tasks.map((t) => t.parentId).filter(Boolean));
  const missing = tasks
    .filter((t) => !t.estMin && !parents.has(t.id) && !t.delegatedAt && !isBlockedStatus(t.status) && !skip.includes(t.id))
    .slice(0, MAX_TASKS);
  if (!missing.length) return { ok: true, suggestions: [], message: "Every plannable task already has a length." };

  // Examples: lengths you set yourself first, then recent ones.
  const sql = await mcdb();
  let examples: { name: string; minutes: number }[] = [];
  let inDb = new Set<string>();
  if (sql) {
    const rows = await sql`SELECT name, est_min FROM mc_tasks
      WHERE est_min IS NOT NULL AND est_min > 0 AND deleted_at IS NULL
      ORDER BY est_by_ai, updated_at DESC LIMIT 40`;
    examples = rows.map((r) => ({ name: str(r.name), minutes: Number(r.est_min) }));
    const ids = missing.map((t) => t.id);
    inDb = new Set((await sql`SELECT id FROM mc_tasks WHERE id = ANY(${ids}) AND deleted_at IS NULL`).map((r) => str(r.id)));
  }
  if (examples.length < 5)
    examples.push(...tasks.filter((t) => t.estMin).slice(0, 20).map((t) => ({ name: pathOf(t, byId), minutes: t.estMin! })));

  const system = [
    "You estimate how long tasks take for Dani, a founder who runs several companies.",
    `For each task give the focused working time in minutes, one of: ${LENGTH_STEPS.join(", ")} (4 hours at most; longer work should be split), and a one-line reason.`,
    "When you have no real idea: 15 for a short, simple task; 60 for a longer one. Dani adjusts them later.",
    "A task is one sitting of real work, not the waiting around it. Calls and quick admin are short; writing, building and research are longer.",
    "Match the scale of the examples: they are lengths Dani already set for his own tasks.",
    "Answer for every id given, with the id exactly as written.",
  ].join("\n");
  const user = [
    "Examples (task: minutes):",
    ...examples.map((e) => `- ${e.name}: ${e.minutes}`),
    "",
    "Estimate these (id | where it sits | priority | due):",
    ...missing.map((t) => `- ${t.id} | ${pathOf(t, byId)} | ${t.priority ?? "-"} | ${t.due ?? "-"}`),
  ].join("\n");

  let answer: z.infer<typeof Answer>;
  try {
    answer = await generateJSON({ system, messages: [{ role: "user", content: user }], schema: Answer, fast: true, effort: "low" });
  } catch (err) {
    return { ok: false, suggestions: [], message: `The AI couldn't estimate: ${err instanceof Error ? err.message : String(err)}` };
  }
  const wanted = new Map(missing.map((t) => [t.id, t]));
  const suggestions: EstimateSuggestion[] = [];
  for (const e of answer.estimates) {
    const t = wanted.get(e.id);
    if (!t || !Number.isFinite(e.minutes)) continue;
    wanted.delete(e.id);
    suggestions.push({
      taskId: t.id,
      name: t.name,
      minutes: clampMin(e.minutes),
      reason: e.reason.trim().slice(0, 200),
      savable: inDb.has(t.id),
    });
  }
  const influity = suggestions.filter((s) => !s.savable).length;
  return {
    ok: true,
    suggestions,
    message: influity ? `${influity} of these live on the Influity board in Notion and can't be saved from here.` : undefined,
  };
}

/** Save accepted lengths to mc_tasks (est_by_ai = true). Tasks that aren't in mc_tasks are skipped. */
export async function saveEstimates(items: { taskId: string; minutes: number }[]) {
  const sql = await mcdb();
  if (!sql) throw new Error("Saving lengths needs the database (DATABASE_URL is missing).");
  const ids = items.map((i) => i.taskId);
  const known = new Set((await sql`SELECT id FROM mc_tasks WHERE id = ANY(${ids}) AND deleted_at IS NULL`).map((r) => str(r.id)));
  const saved: string[] = [];
  const skipped: { taskId: string; reason: string }[] = [];
  const queries = [];
  for (const i of items) {
    if (!known.has(i.taskId)) {
      skipped.push({ taskId: i.taskId, reason: "Lives on the Influity board in Notion: set its length there." });
      continue;
    }
    queries.push(sql`UPDATE mc_tasks SET est_min = ${clampMin(i.minutes)}, est_by_ai = true, updated_at = now() WHERE id = ${i.taskId}`);
    saved.push(i.taskId);
  }
  if (queries.length) await sql.transaction(queries);
  return { saved, skipped };
}

/** Estimate and save every open plannable task with no length, in batches. Returns how many. */
export async function estimateAllMissing(maxRounds = 8): Promise<{ saved: number; message?: string }> {
  let saved = 0;
  const seen = new Set<string>();
  for (let round = 0; round < maxRounds; round++) {
    const r = await suggestEstimates([...seen]);
    if (!r.ok) return { saved, message: r.message };
    const fresh = r.suggestions.filter((s) => s.savable && !seen.has(s.taskId));
    r.suggestions.forEach((s) => seen.add(s.taskId));
    if (!fresh.length) break;
    saved += (await saveEstimates(fresh)).saved.length;
  }
  return { saved };
}

/** New tasks get a length guess right after they're made (in the background). */
export async function estimateTasks(ids: string[]) {
  if (!ids.length || !aiMode()) return;
  const sql = await mcdb();
  if (!sql) return;
  const rows = await sql`WITH RECURSIVE up AS (
      SELECT t.id AS leaf, t.id, t.name, t.parent_id, 0 AS depth FROM mc_tasks t WHERE t.id = ANY(${ids}) AND t.est_min IS NULL AND t.deleted_at IS NULL
      UNION ALL SELECT up.leaf, p.id, p.name, p.parent_id, up.depth + 1 FROM mc_tasks p JOIN up ON p.id = up.parent_id WHERE up.depth < 4
    ) SELECT leaf, string_agg(name, ' › ' ORDER BY depth DESC) AS path FROM up GROUP BY leaf`;
  if (!rows.length) return;
  const examples = await sql`SELECT name, est_min FROM mc_tasks WHERE est_min IS NOT NULL AND est_min > 0 AND deleted_at IS NULL
    ORDER BY est_by_ai, updated_at DESC LIMIT 30`;
  try {
    const answer = await generateJSON({
      system: [
        "You estimate how long tasks take for Dani, a founder who runs several companies.",
        `Give the focused working time in minutes, one of: ${LENGTH_STEPS.join(", ")}, and a one-line reason.`,
        "When you have no real idea: 15 for a short, simple task; 60 for a longer one.",
        "Answer for every id given, with the id exactly as written.",
      ].join("\n"),
      messages: [{
        role: "user",
        content: ["Examples (task: minutes):", ...examples.map((e) => `- ${str(e.name)}: ${Number(e.est_min)}`), "", "Estimate these (id | where it sits):", ...rows.map((r) => `- ${str(r.leaf)} | ${str(r.path)}`)].join("\n"),
      }],
      schema: Answer,
      fast: true,
      effort: "low",
    });
    const want = new Set(rows.map((r) => str(r.leaf)));
    const items = answer.estimates.filter((e) => want.has(e.id) && Number.isFinite(e.minutes)).map((e) => ({ taskId: e.id, minutes: e.minutes }));
    if (items.length) await sql.transaction(items.map((i) => sql`UPDATE mc_tasks SET est_min = ${snapLength(i.minutes)}, est_by_ai = true WHERE id = ${i.taskId} AND est_min IS NULL`));
  } catch (err) {
    console.error("estimating new tasks failed", err);
  }
}
