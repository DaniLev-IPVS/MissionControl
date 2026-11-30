import "server-only";
import { neon } from "@neondatabase/serverless";
import { cacheLife, cacheTag } from "next/cache";
import { USE_MOCK } from "./config";
import type { ScreenCommand } from "./screen-types";

// Screen commands from outside the browser (Claude Code, scripts): "pull up the
// recommendations", "show me Sales", "open this task". Stored in Neon (`screen_commands`);
// the open board picks them up on its next check (about every 2 seconds), runs them the same
// way GPT Live does, and posts back what it showed.
//
// The browser's check is served from cache: it only reaches Neon after a new command has
// cleared the cache, so an idle board costs nothing.

export const SCREEN_TAG = "screen";
/** A tab that opens later doesn't replay old commands: only this recent ones are handed out. */
export const FRESH_MS = 90_000;

export type QueuedCommand = { id: number; cmd: ScreenCommand; createdAt: string };

const url = () => (USE_MOCK ? undefined : process.env.DATABASE_URL);
let ready: Promise<void> | null = null;

async function ensure() {
  const u = url();
  if (!u) return null;
  const sql = neon(u);
  ready ??= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS screen_commands (
      id serial PRIMARY KEY,
      cmd jsonb NOT NULL,
      source text NOT NULL DEFAULT '',
      result jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      done_at timestamptz
    )`;
  })().catch((err) => {
    ready = null;
    throw err;
  });
  await ready;
  return sql;
}

// ---- Mock store (no database) -----------------------------------------------------------
type MockRow = QueuedCommand & { result: unknown; doneAt: string | null };
const g = globalThis as unknown as { __mcScreen?: { list: MockRow[]; next: number } };
const mock = () => (g.__mcScreen ??= { list: [], next: 1 });

export async function enqueue(cmd: ScreenCommand, source: string): Promise<number> {
  const sql = await ensure();
  if (!sql) {
    const m = mock();
    const row: MockRow = { id: m.next++, cmd, createdAt: new Date().toISOString(), result: null, doneAt: null };
    m.list = [...m.list.slice(-50), row];
    return row.id;
  }
  const rows = await sql`INSERT INTO screen_commands (cmd, source) VALUES (${JSON.stringify(cmd)}::jsonb, ${source}) RETURNING id`;
  // Keep the table small: commands are only useful for a minute or two.
  void sql`DELETE FROM screen_commands WHERE created_at < now() - interval '1 day'`.catch(() => {});
  return Number(rows[0].id);
}

/** Recent commands, for the open board. Cached until a new command clears the tag. */
export async function recentCommands(): Promise<QueuedCommand[]> {
  "use cache: remote";
  cacheTag(SCREEN_TAG);
  cacheLife({ revalidate: 300, expire: 3600 });
  const sql = await ensure();
  if (!sql) return mock().list.map(({ id, cmd, createdAt }) => ({ id, cmd, createdAt }));
  const rows = await sql`SELECT id, cmd, created_at FROM screen_commands WHERE created_at > now() - interval '10 minutes' ORDER BY id`;
  return rows.map((r) => ({ id: Number(r.id), cmd: r.cmd as ScreenCommand, createdAt: new Date(r.created_at as string).toISOString() }));
}

/** The first answer wins (two open tabs may both run a command). */
export async function saveResult(id: number, result: unknown) {
  const sql = await ensure();
  if (!sql) {
    const row = mock().list.find((r) => r.id === id);
    if (row && !row.doneAt) Object.assign(row, { result, doneAt: new Date().toISOString() });
    return;
  }
  await sql`UPDATE screen_commands SET result = ${JSON.stringify(result ?? null)}::jsonb, done_at = now() WHERE id = ${id} AND done_at IS NULL`;
}

export async function readResult(id: number): Promise<{ done: boolean; result: unknown }> {
  const sql = await ensure();
  if (!sql) {
    const row = mock().list.find((r) => r.id === id);
    return { done: !!row?.doneAt, result: row?.result ?? null };
  }
  const rows = await sql`SELECT result, done_at FROM screen_commands WHERE id = ${id}`;
  return { done: !!rows[0]?.done_at, result: rows[0]?.result ?? null };
}

/** Wait for the board to run a command, up to `ms`. */
export async function waitForResult(id: number, ms: number) {
  const until = Date.now() + ms;
  for (;;) {
    const r = await readResult(id);
    if (r.done || Date.now() >= until) return r;
    await new Promise((res) => setTimeout(res, 700));
  }
}
