import "server-only";
import { mcdbOrThrow } from "./db";
import { cascadeStatus } from "./statusCascade";

/**
 * The status changes a batch of edits sets off in the tree on Neon (see lib/statusCascade.ts),
 * as extra changes to save after it. Shared Influity tasks (Notion) aren't in that tree.
 */
export async function cascadeChanges(changes: { id: string; patch: { status?: string | null } }[]) {
  const moved = changes.filter((c) => typeof c.patch.status === "string").map((c) => ({ id: c.id, status: c.patch.status as string }));
  if (!moved.length) return [];
  const sql = await mcdbOrThrow();
  const rows = (await sql`SELECT id, parent_id, status FROM mc_tasks WHERE deleted_at IS NULL`) as { id: string; parent_id: string | null; status: string | null }[];
  const tree = rows.map((r) => ({ id: r.id, parentId: r.parent_id, status: r.status ?? "To Start" }));
  const known = new Set(tree.map((t) => t.id));
  return cascadeStatus(tree, moved.filter((m) => known.has(m.id))).map((c) => ({ id: c.id, patch: { status: c.status } }));
}
