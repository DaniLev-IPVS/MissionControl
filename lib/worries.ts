import "server-only";
import { neon } from "@neondatabase/serverless";
import { USE_MOCK } from "./config";
import type { Task, TreeTask } from "./types";
import type { Worry, WorryStatus, WorrySuggestion } from "./worry-types";

// The worry dump, stored in Neon (`worries`). Like delegation and objectives, it needs nothing
// added to Notion: a worry points at a task by id. On the mock board the list lives in memory.
//
// Statuses: worried (logged, no task yet) -> allotted (a task tackles it) -> done / cancelled.
// The task leads: when it is finished the worry is complete, when it is cancelled so is the worry.

export type NewWorry = Pick<Worry, "text" | "detail" | "status" | "taskId" | "taskName" | "suggestion" | "why" | "dumpId">;
export type WorryPatch = Partial<Pick<Worry, "status" | "taskId" | "taskName" | "suggestion" | "resolvedAt" | "text">>;

const url = () => (USE_MOCK ? undefined : process.env.DATABASE_URL);
let ready: Promise<void> | null = null;

async function ensure() {
  const u = url();
  if (!u) return null;
  const sql = neon(u);
  ready ??= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS worries (
      id serial PRIMARY KEY,
      text text NOT NULL,
      detail text NOT NULL DEFAULT '',
      status text NOT NULL DEFAULT 'worried',
      task_id text,
      task_name text,
      suggestion jsonb,
      why text NOT NULL DEFAULT '',
      dump_id text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now(),
      resolved_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`;
  })().catch((err) => {
    ready = null;
    throw err;
  });
  await ready;
  return sql;
}

// ---- Mock store ------------------------------------------------------------------------------
const g = globalThis as unknown as { __mcWorries?: { list: Worry[]; next: number } };
const mock = () => (g.__mcWorries ??= { list: [], next: 1 });

const toWorry = (r: Record<string, unknown>): Worry => ({
  id: Number(r.id),
  text: String(r.text ?? ""),
  detail: String(r.detail ?? ""),
  status: r.status as WorryStatus,
  taskId: (r.task_id as string | null) ?? null,
  taskName: (r.task_name as string | null) ?? null,
  suggestion: (r.suggestion as WorrySuggestion | null) ?? null,
  why: String(r.why ?? ""),
  dumpId: String(r.dump_id ?? ""),
  createdAt: new Date(r.created_at as string).toISOString(),
  resolvedAt: r.resolved_at ? new Date(r.resolved_at as string).toISOString() : null,
});

export function worriesAvailable() {
  return USE_MOCK || !!url();
}

async function readAll(): Promise<Worry[]> {
  if (USE_MOCK) return structuredClone(mock().list).sort((a, b) => b.id - a.id);
  const sql = await ensure();
  if (!sql) throw new Error("The worry list needs the database (DATABASE_URL is missing).");
  const rows = await sql`SELECT * FROM worries ORDER BY created_at DESC, id DESC LIMIT 500`;
  return rows.map(toWorry);
}

export async function addWorries(list: NewWorry[]): Promise<Worry[]> {
  const now = new Date().toISOString();
  if (USE_MOCK) {
    const s = mock();
    const made = list.map((w) => ({ ...w, id: s.next++, createdAt: now, resolvedAt: null }));
    s.list.push(...made);
    return structuredClone(made);
  }
  const sql = await ensure();
  if (!sql) throw new Error("The worry list needs the database (DATABASE_URL is missing).");
  const out: Worry[] = [];
  for (const w of list) {
    const [row] = await sql`INSERT INTO worries (text, detail, status, task_id, task_name, suggestion, why, dump_id)
      VALUES (${w.text}, ${w.detail}, ${w.status}, ${w.taskId}, ${w.taskName}, ${w.suggestion ? JSON.stringify(w.suggestion) : null}::jsonb, ${w.why}, ${w.dumpId})
      RETURNING *`;
    out.push(toWorry(row));
  }
  return out;
}

export async function updateWorry(id: number, patch: WorryPatch) {
  if (USE_MOCK) {
    const w = mock().list.find((x) => x.id === id);
    if (!w) throw new Error("Worry not found");
    Object.assign(w, patch);
    return;
  }
  const sql = await ensure();
  if (!sql) throw new Error("The worry list needs the database (DATABASE_URL is missing).");
  const has = (k: keyof WorryPatch) => patch[k] !== undefined;
  await sql`UPDATE worries SET
      status = CASE WHEN ${has("status")} THEN ${patch.status ?? null} ELSE status END,
      task_id = CASE WHEN ${has("taskId")} THEN ${patch.taskId ?? null} ELSE task_id END,
      task_name = CASE WHEN ${has("taskName")} THEN ${patch.taskName ?? null} ELSE task_name END,
      suggestion = CASE WHEN ${has("suggestion")} THEN ${patch.suggestion ? JSON.stringify(patch.suggestion) : null}::jsonb ELSE suggestion END,
      resolved_at = CASE WHEN ${has("resolvedAt")} THEN ${patch.resolvedAt ?? null}::timestamptz ELSE resolved_at END,
      text = CASE WHEN ${has("text")} THEN ${patch.text ?? null} ELSE text END,
      updated_at = now()
    WHERE id = ${id}`;
}

/**
 * Every worry, newest first, with its status brought in line with its task: a finished task
 * completes the worry, a cancelled one cancels it, and a task that came back (reopened) puts
 * a completed worry back to allotted. `open` is the board's open tasks; `tree` (every task,
 * finished ones included) is only read when an attached task is missing from the board.
 */
export async function listWorries(open: Task[], tree: () => Promise<TreeTask[]>): Promise<Worry[]> {
  const list = await readAll();
  const openIds = new Set(open.map((t) => t.id));
  const attached = list.filter((w) => w.taskId && !w.taskId.startsWith("tmp-") && (w.status === "allotted" || w.status === "done"));
  const missing = attached.filter((w) => w.status === "allotted" && !openIds.has(w.taskId!));
  const all = missing.length ? await tree().catch(() => [] as TreeTask[]) : [];
  const byId = new Map(all.map((t) => [t.id, t]));

  for (const w of attached) {
    let patch: WorryPatch | null = null;
    if (w.status === "allotted" && !openIds.has(w.taskId!)) {
      const t = byId.get(w.taskId!);
      if (t?.status === "Done") patch = { status: "done", resolvedAt: t.doneAt ?? new Date().toISOString() };
      else if (t?.status === "Cancelled") patch = { status: "cancelled", resolvedAt: new Date().toISOString() };
    } else if (w.status === "done" && openIds.has(w.taskId!)) {
      patch = { status: "allotted", resolvedAt: null }; // the task was reopened
    }
    if (patch) {
      await updateWorry(w.id, patch).catch((err) => console.error("syncing a worry failed", w.id, err));
      Object.assign(w, patch);
    }
  }
  return list;
}
