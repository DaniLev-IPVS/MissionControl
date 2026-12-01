import "server-only";
import { describeEffects, simulate, type RuleEdit, type RuleTask } from "./boardRules";
import { mcdbOrThrow, getSetting, setSetting } from "./db";

// The board's rules on the server, before anything is written. The database enforces them anyway
// (triggers, lib/boardRulesSql.ts); checking the whole batch first means a refused batch writes
// nothing at all (the writes after this are one statement each), and the answer can say what the
// rules did on their own ("“Send the invoice” moved up to P0").

/** Every item on the board that isn't deleted, as the rules see it. */
export async function loadRuleTasks(): Promise<RuleTask[]> {
  const sql = await mcdbOrThrow();
  const rows = (await sql`SELECT id, name, parent_id, level, status, priority, position, created_at, est_min, start_date, due
    FROM mc_tasks WHERE deleted_at IS NULL`) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name ?? ""),
    parentId: (r.parent_id as string | null) ?? null,
    level: (r.level as string | null) ?? null,
    status: (r.status as string | null) ?? "To Start",
    priority: (r.priority as string | null) ?? null,
    position: Number(r.position ?? 0),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ""),
    estMin: r.est_min === null || r.est_min === undefined ? null : Number(r.est_min),
    start: (r.start_date as string | null) ?? null,
    due: (r.due as string | null) ?? null,
  }));
}

/** Run a batch through the rules. Throws the first rule it breaks; returns what the rules will do. */
export async function checkRules(edits: RuleEdit[]): Promise<string[]> {
  if (!edits.length) return [];
  const tasks = await loadRuleTasks();
  // New items under a shared Influity task go to Notion, outside these rules (edits of ids that
  // aren't on this board are skipped by simulate itself).
  const here = new Set(tasks.map((t) => t.id));
  const mine = edits.filter((e) => {
    if (!("create" in e)) return true;
    const ok = !e.create.parentId || here.has(e.create.parentId);
    if (ok) here.add(e.create.id);
    return ok;
  });
  const result = simulate(tasks, mine);
  if (!result.ok) throw new Error(result.error);
  return describeEffects(result.effects);
}

/** A new item's place in the order (the end), as createTask gives it. */
export const newRuleTask = (t: { id: string; name: string; level: string | null; parentId: string | null; status?: string | null; priority?: string | null; estMin?: number | null; start?: string | null; due?: string | null }): RuleTask => ({
  id: t.id,
  name: t.name,
  level: t.level,
  parentId: t.parentId,
  status: t.status || "To Start",
  priority: t.priority ?? null,
  position: Date.now() / 1000,
  createdAt: new Date().toISOString(),
  estMin: t.estMin ?? null,
  start: t.start ?? null,
  due: t.due ?? null,
});

// ---- Inbox: where quick captures go until they're sorted -----------------------------------

const INBOX_KEY = "inboxIds";
type Inbox = { projectId: string; missionId: string };

/**
 * Every task belongs to a mission and every mission to a project. A quick capture (a pop-up, a
 * worry, "add this" by voice) that names no home goes to the Inbox project's "Unsorted" mission,
 * made the first time it's needed. Returns the parent a new item of `level` should get.
 */
export async function homeFor(level: string): Promise<string | null> {
  if (level === "project") return null;
  const inbox = await ensureInbox();
  return level === "mission" ? inbox.projectId : inbox.missionId;
}

async function ensureInbox(): Promise<Inbox> {
  const sql = await mcdbOrThrow();
  const saved = await getSetting<Inbox | null>(INBOX_KEY, null);
  if (saved) {
    const rows = (await sql`SELECT id, level, parent_id FROM mc_tasks WHERE deleted_at IS NULL AND id = ANY(${[saved.projectId, saved.missionId]})`) as { id: string; level: string; parent_id: string | null }[];
    const project = rows.find((r) => r.id === saved.projectId && r.level === "project");
    const mission = rows.find((r) => r.id === saved.missionId && r.level === "mission" && r.parent_id === saved.projectId);
    if (project && mission) return saved;
  }
  const [found] = (await sql`SELECT id FROM mc_tasks WHERE deleted_at IS NULL AND level = 'project' AND parent_id IS NULL AND name = 'Inbox'
    ORDER BY created_at LIMIT 1`) as { id: string }[];
  const projectId = found?.id ?? String(((await sql`INSERT INTO mc_tasks (name, level, position) VALUES ('Inbox', 'project', 0) RETURNING id`) as { id: string }[])[0].id);
  const [mfound] = (await sql`SELECT id FROM mc_tasks WHERE deleted_at IS NULL AND level = 'mission' AND parent_id = ${projectId} AND name = 'Unsorted'
    ORDER BY created_at LIMIT 1`) as { id: string }[];
  const missionId = mfound?.id ?? String(((await sql`INSERT INTO mc_tasks (name, level, parent_id, position) VALUES ('Unsorted', 'mission', ${projectId}, 0) RETURNING id`) as { id: string }[])[0].id);
  const inbox = { projectId, missionId };
  await setSetting(INBOX_KEY, inbox);
  return inbox;
}
