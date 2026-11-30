import "server-only";
import { STATUS_GROUPS, isBlockedStatus, isDoneStatus } from "./config";
import { cascadeChanges } from "./cascadeWrites";
import { mcdbOrThrow } from "./db";
import { updateTask } from "./neonStore";
import { reflowSoon } from "./scheduler";

// "Blocked by" links (mc_task_blockers: task_id is blocked by blocked_by_id), set together with
// both statuses so blocked and blocking never need two separate edits:
//   dir "by":       `ids` are blocked by `others`  -> ids Blocked, others BLOCKING
//   dir "blocking": `ids` are blocking `others`    -> ids BLOCKING, others Blocked
// The blocking side keeps a status that says more (in progress, blocked itself, finished).
// `replace` swaps the links in that direction for exactly these (editing one task's links).

export type BlockLinkInput = { ids: string[]; dir: "by" | "blocking"; others: string[]; replace?: boolean };

const isDoing = (s: string) => (STATUS_GROUPS.doing as readonly string[]).includes(s);

export async function saveBlockLinks({ ids, dir, others, replace = false }: BlockLinkInput) {
  const sql = await mcdbOrThrow();
  const rows = (await sql`SELECT id, status FROM mc_tasks WHERE deleted_at IS NULL AND id = ANY(${[...ids, ...others]})`) as { id: string; status: string | null }[];
  const status = new Map(rows.map((r) => [r.id, r.status ?? "To Start"]));
  const mine = ids.filter((id) => status.has(id));
  const theirs = others.filter((id) => status.has(id) && !mine.includes(id));
  if (!mine.length) throw new Error("Links work on tasks in Mission Control's own board (not the shared Influity board).");

  const blocked = dir === "by" ? mine : theirs;
  const blockers = dir === "by" ? theirs : mine;
  const pairs = dir === "by" ? mine.flatMap((a) => theirs.map((b) => [a, b])) : mine.flatMap((b) => theirs.map((a) => [a, b]));

  if (replace) {
    if (dir === "by") await sql`DELETE FROM mc_task_blockers WHERE task_id = ANY(${mine})`;
    else await sql`DELETE FROM mc_task_blockers WHERE blocked_by_id = ANY(${mine})`;
  }
  if (pairs.length)
    await sql`INSERT INTO mc_task_blockers (task_id, blocked_by_id)
      SELECT * FROM unnest(${pairs.map((p) => p[0])}::text[], ${pairs.map((p) => p[1])}::text[]) ON CONFLICT DO NOTHING`;

  // Only tasks that now have a link on that side change status.
  const linked = new Set(pairs.flat());
  const changes: { id: string; patch: { status: string } }[] = [];
  for (const id of blocked) {
    const s = status.get(id)!;
    if (linked.has(id) && !isDoneStatus(s) && s !== "Blocked") changes.push({ id, patch: { status: "Blocked" } });
  }
  for (const id of blockers) {
    const s = status.get(id)!;
    if (linked.has(id) && !isDoneStatus(s) && !isBlockedStatus(s) && !isDoing(s)) changes.push({ id, patch: { status: "BLOCKING" } });
  }
  for (const c of [...changes, ...(await cascadeChanges(changes))]) await updateTask(c.id, c.patch);
  if (pairs.length || changes.length || replace) reflowSoon();
  return { linked: pairs.length, statuses: changes.length };
}
