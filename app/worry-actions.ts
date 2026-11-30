"use server";

import { updateWorry } from "@/lib/worries";
import { WORRY_STATUSES, type WorryStatus } from "@/lib/worry-types";

// Hand edits to the worry list. Server actions are reachable by POST, so validate everything.
// Creating the recommended task goes through createWorryTasks in app/actions.ts (it writes to the board).

const ID = /^[\w-]{1,64}$/;
const okId = (id: unknown) => Number.isInteger(id) && (id as number) > 0;

/** Mark a worry complete or cancelled (unneeded) by hand, or reopen it. */
export async function setWorryStatus(id: number, status: WorryStatus, hasTask = false) {
  if (!okId(id) || !WORRY_STATUSES.includes(status)) return { ok: false, error: "Bad request" };
  try {
    // Reopening goes back to "allotted" when a task is still attached, else to "worried".
    const s: WorryStatus = status === "worried" && hasTask ? "allotted" : status;
    const resolved = s === "done" || s === "cancelled";
    await updateWorry(id, { status: s, resolvedAt: resolved ? new Date().toISOString() : null });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Tie a worry to an existing task (Task allotted), or untie it (back to Worry in). */
export async function attachWorry(id: number, taskId: string | null, taskName: string | null) {
  if (!okId(id) || (taskId !== null && !ID.test(taskId))) return { ok: false, error: "Bad request" };
  try {
    if (taskId) {
      await updateWorry(id, {
        status: "allotted",
        taskId,
        taskName: typeof taskName === "string" ? taskName.slice(0, 300) : null,
        resolvedAt: null,
      });
    } else {
      await updateWorry(id, { status: "worried", taskId: null, taskName: null, resolvedAt: null });
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
