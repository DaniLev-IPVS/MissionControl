import "server-only";
import { neon } from "@neondatabase/serverless";
import { BOARD_RULES_SQL } from "./boardRulesSql";
import { USE_MOCK } from "./config";

// Mission Control's own database (Neon): the task board, departments, sprints, the day log,
// saved views, and the scheduler. Notion was the source of truth until the switch; these tables
// keep each imported row's Notion page id as its own id, so every other table that points at a
// task (delegations, objectives, worries, the day log) keeps working across the switch.
//
// Relations work like Notion's:
//   tasks.parent_id   -> tasks        (project > mission > task, any depth)
//   tasks.sprint_id   -> sprints      (one sprint per task)
//   task_departments  -> departments  (many to many: a task can sit under several)
//   task_blockers     -> tasks        (blocked by)

/** True when the board reads and writes Neon instead of Notion. */
export const NEON_BOARD = process.env.DATA_BACKEND === "neon";

export const DB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mc_departments (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name text NOT NULL,
    color text NOT NULL DEFAULT 'gray',
    status text NOT NULL DEFAULT 'Active',
    position double precision NOT NULL DEFAULT 0,
    notion_url text,
    archived boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS mc_sprints (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    number int,
    name text NOT NULL,
    start_date date,
    end_date date,
    status text NOT NULL DEFAULT 'Future',
    goal text NOT NULL DEFAULT '',
    notion_url text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS mc_tasks (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name text NOT NULL,
    status text NOT NULL DEFAULT 'To Start',
    priority text,
    level text,
    due text,
    est_min int,
    est_by_ai boolean NOT NULL DEFAULT false,
    parent_id text,
    sprint_id text,
    focus text,
    focus_order double precision,
    noise boolean NOT NULL DEFAULT false,
    idle_since text,
    idle_reminder text,
    idle_minutes int NOT NULL DEFAULT 0,
    idle_log text NOT NULL DEFAULT '',
    done_at text,
    done_as text,
    missed_on text,
    position double precision NOT NULL DEFAULT 0,
    notion_url text,
    deleted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS mc_tasks_parent ON mc_tasks (parent_id)`,
  `CREATE INDEX IF NOT EXISTS mc_tasks_sprint ON mc_tasks (sprint_id)`,
  `CREATE INDEX IF NOT EXISTS mc_tasks_status ON mc_tasks (status)`,
  `CREATE TABLE IF NOT EXISTS mc_task_departments (
    task_id text NOT NULL,
    department_id text NOT NULL,
    PRIMARY KEY (task_id, department_id)
  )`,
  `CREATE INDEX IF NOT EXISTS mc_task_departments_dept ON mc_task_departments (department_id)`,
  `CREATE TABLE IF NOT EXISTS mc_task_blockers (
    task_id text NOT NULL,
    blocked_by_id text NOT NULL,
    PRIMARY KEY (task_id, blocked_by_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mc_days (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    date date NOT NULL UNIQUE,
    signed_in text,
    signed_out text,
    planned int NOT NULL DEFAULT 0,
    done int NOT NULL DEFAULT 0,
    signal_done int NOT NULL DEFAULT 0,
    noise_done int NOT NULL DEFAULT 0,
    planned_done int NOT NULL DEFAULT 0,
    carried_over int NOT NULL DEFAULT 0,
    idle_minutes int NOT NULL DEFAULT 0,
    planned_ids text[] NOT NULL DEFAULT '{}',
    done_ids text[] NOT NULL DEFAULT '{}',
    notes text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Saved database views: layout, grouping, filters and sorts, like a Notion view tab.
  `CREATE TABLE IF NOT EXISTS mc_views (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    name text NOT NULL,
    config jsonb NOT NULL DEFAULT '{}'::jsonb,
    position double precision NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // What the sprint automation did (rollovers, moved tasks), newest first in the Sprints view.
  `CREATE TABLE IF NOT EXISTS mc_sprint_log (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    sprint_id text,
    summary text NOT NULL
  )`,
  // Key/value settings (sprint length, working hours, scheduler options, the last import).
  `CREATE TABLE IF NOT EXISTS mc_settings (
    key text PRIMARY KEY,
    value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // ---- Scheduler -------------------------------------------------------------------
  // Focus blocks: time you reserve for one kind of work ("4h, Marketing"). Empty filters = any task.
  `CREATE TABLE IF NOT EXISTS mc_blocks (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    label text NOT NULL,
    start_at timestamptz NOT NULL,
    end_at timestamptz NOT NULL,
    department_ids text[] NOT NULL DEFAULT '{}',
    task_ids text[] NOT NULL DEFAULT '{}',
    know_how_only boolean NOT NULL DEFAULT false,
    google_event_id text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Where each task is planned. Pinned slots are never moved by the scheduler.
  `CREATE TABLE IF NOT EXISTS mc_slots (
    id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
    task_id text NOT NULL,
    block_id text,
    start_at timestamptz NOT NULL,
    end_at timestamptz NOT NULL,
    pinned boolean NOT NULL DEFAULT false,
    google_event_id text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS mc_slots_start ON mc_slots (start_at)`,
  `CREATE INDEX IF NOT EXISTS mc_slots_task ON mc_slots (task_id)`,
  // ---- Google Calendar sync (lib/google.ts, lib/scheduler.ts) ---------------------------
  // google_dirty: the row changed since it was last pushed to Google.
  `ALTER TABLE mc_slots ADD COLUMN IF NOT EXISTS google_dirty boolean NOT NULL DEFAULT true`,
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS google_dirty boolean NOT NULL DEFAULT true`,
  `ALTER TABLE mc_slots ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
  // When work starts (a day). Missions and projects show on the calendar from their start.
  `ALTER TABLE mc_tasks ADD COLUMN IF NOT EXISTS start_date text`,
  // Block kinds (area, priority, unknown, known, free), and which block plan made a block.
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'area'`,
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS plan_key text`,
  // Where a plan block would sit with no meetings; it is cut around meetings inside that window.
  // Cleared when you move the block yourself (then it stays where you put it).
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS plan_start timestamptz`,
  `ALTER TABLE mc_blocks ADD COLUMN IF NOT EXISTS plan_end timestamptz`,
  // Google events whose slot or block is gone here, waiting to be deleted in Google.
  `CREATE TABLE IF NOT EXISTS mc_google_trash (
    event_id text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // MCP connectors (ChatGPT, Claude): OAuth clients, one-time codes and tokens. Secrets, codes
  // and tokens are stored as SHA-256 hashes only.
  `CREATE TABLE IF NOT EXISTS mc_oauth_clients (
    id text PRIMARY KEY,
    name text NOT NULL DEFAULT '',
    redirect_uris jsonb NOT NULL DEFAULT '[]',
    secret_hash text,
    created_at timestamptz NOT NULL DEFAULT now(),
    approved_at timestamptz,
    last_used_at timestamptz
  )`,
  `CREATE TABLE IF NOT EXISTS mc_oauth_codes (
    code_hash text PRIMARY KEY,
    client_id text NOT NULL,
    redirect_uri text NOT NULL,
    challenge text NOT NULL,
    scope text NOT NULL DEFAULT '',
    expires_at timestamptz NOT NULL,
    used boolean NOT NULL DEFAULT false
  )`,
  `CREATE TABLE IF NOT EXISTS mc_oauth_tokens (
    token_hash text PRIMARY KEY,
    kind text NOT NULL,
    client_id text NOT NULL,
    scope text NOT NULL DEFAULT '',
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // The board's rules (hierarchy, priority caps and promotion, status through the tree) as
  // triggers on mc_tasks: see lib/boardRules.ts. Last, so every table it touches is in place.
  BOARD_RULES_SQL,
];

let ready: Promise<void> | null = null;

/** The SQL client with every Mission Control table in place, or null without DATABASE_URL. */
export async function mcdb() {
  const u = USE_MOCK && !NEON_BOARD ? undefined : process.env.DATABASE_URL;
  if (!u) return null;
  const sql = neon(u);
  ready ??= (async () => {
    for (const stmt of DB_SCHEMA) await sql.query(stmt);
  })().catch((err) => {
    ready = null;
    throw err;
  });
  await ready;
  return sql;
}

/** Same as mcdb, but throws a readable error when the database isn't connected. */
export async function mcdbOrThrow() {
  const sql = await mcdb();
  if (!sql) throw new Error("The database isn't connected (DATABASE_URL is missing).");
  return sql;
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const sql = await mcdb();
  if (!sql) return fallback;
  const rows = await sql`SELECT value FROM mc_settings WHERE key = ${key}`;
  return rows.length ? (rows[0].value as T) : fallback;
}

export async function setSetting(key: string, value: unknown) {
  const sql = await mcdbOrThrow();
  await sql`INSERT INTO mc_settings (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

// ---- Row helpers -------------------------------------------------------------------
export type Row = Record<string, unknown>;
export const str = (v: unknown) => (typeof v === "string" ? v : "");
export const strOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);
export const numOrNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
export const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : str(v));
export const dayOrNull = (v: unknown) =>
  v instanceof Date ? v.toISOString().slice(0, 10) : str(v).slice(0, 10) || null;
