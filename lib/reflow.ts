import "server-only";
import { z } from "zod";
import { aiMode, generateJSON } from "./ai";
import { mcdbOrThrow } from "./db";
import { busyTimes, googleConnected } from "./google";
import { BLOCK_KIND_LABELS, dayInZone, weekdayOf, zonedInstant, type BlockKind } from "./schedule";
import { loadSchedulerSettings } from "./scheduler";

// When you drag a task onto a time that already holds a locked task, the locked one has to go
// somewhere. Claude looks at both tasks (priority, due date, which block each sits in) and decides
// for each one: push it later the same day, swap it into the time you dragged from, or release it
// so the planner finds it a better place. Without AI the rule is simple: push it later.
// Suggestions (unlocked tasks) never need this: the planner re-places them after every move.

type Decision = "push" | "swap" | "release";
const MIN = 60_000;

const Answer = z.object({
  decisions: z.array(z.object({ slotId: z.string(), action: z.enum(["push", "swap", "release"]), why: z.string() })),
});

export type ReflowNote = { taskName: string; action: Decision; why: string; start?: string };

export async function resolveDrop(slotId: string, from: { start: string; end: string } | null): Promise<ReflowNote[]> {
  const sql = await mcdbOrThrow();
  const [moved] = await sql`SELECT id, task_id, start_at, end_at FROM mc_slots WHERE id = ${slotId}`;
  if (!moved) return [];
  const s = Date.parse(String(moved.start_at));
  const e = Date.parse(String(moved.end_at));
  const conflicts = await sql`SELECT id, task_id, start_at, end_at FROM mc_slots
    WHERE id <> ${slotId} AND pinned AND start_at > now() AND start_at < ${new Date(e).toISOString()} AND end_at > ${new Date(s).toISOString()}
    ORDER BY start_at`;
  if (!conflicts.length) return [];

  const settings = await loadSchedulerSettings();
  const tz = settings.timeZone;
  const day = dayInZone(s, tz);
  const hours = settings.hours[weekdayOf(day)];
  const dayEnd = hours ? zonedInstant(day, hours.end, tz) : zonedInstant(day, "23:59", tz);
  const dayFrom = new Date(zonedInstant(day, "00:00", tz)).toISOString();
  const dayTo = new Date(dayEnd + 6 * 3600_000).toISOString();

  const meetings = (await googleConnected().catch(() => false)) ? await busyTimes(dayFrom, dayTo, settings.busyCalendarIds).catch(() => []) : [];
  const ids = [String(moved.task_id), ...conflicts.map((c) => String(c.task_id))];
  const taskRows = await sql`SELECT id, name, priority, due FROM mc_tasks WHERE id = ANY(${ids})`;
  const task = new Map(taskRows.map((t) => [String(t.id), t]));
  const blocks = await sql`SELECT label, kind, start_at, end_at FROM mc_blocks WHERE start_at < ${dayTo} AND end_at > ${dayFrom} ORDER BY start_at`;
  const blockAt = (t: number) => blocks.find((b) => Date.parse(String(b.start_at)) <= t && Date.parse(String(b.end_at)) > t);
  const fmt = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(t));
  const describe = (taskId: string, start: number, end: number) => {
    const t = task.get(taskId);
    const b = blockAt(start);
    return `${t ? String(t.name) : "Task"} | ${fmt(start)}–${fmt(end)} | priority ${t?.priority ?? "none"} | due ${t?.due ? String(t.due).slice(0, 10) : "none"} | block ${b ? `${b.label} (${BLOCK_KIND_LABELS[(b.kind as BlockKind) ?? "area"] ?? b.kind})` : "none"}`;
  };

  // Ask Claude; fall back to pushing everything later.
  const decided = new Map<string, { action: Decision; why: string }>();
  if (aiMode()) {
    try {
      const answer = await Promise.race([
        generateJSON({
          schema: Answer,
          effort: "low",
          fast: true,
          system: `You keep Dani's calendar in order. He just dragged a task onto a time that already holds locked tasks. His drag always wins its spot. For each task in the way, choose:
- push: keep it today, right after the dragged task (or the next free time)
- swap: put it in the time the dragged task came from${from ? "" : " (not possible here: the task wasn't on the calendar before)"}
- release: unlock it so the planner finds a better place (use when it is low priority, not due soon, or fits better in another block)
Prefer push for P0/P1 or anything due today or tomorrow, swap when the old time suits it (same kind of block), release otherwise. One short reason each.`,
          messages: [
            {
              role: "user",
              content: `Dragged: ${describe(String(moved.task_id), s, e)}${from ? ` (came from ${fmt(Date.parse(from.start))}–${fmt(Date.parse(from.end))}, block ${blockAt(Date.parse(from.start))?.label ?? "none"})` : ""}
In the way:
${conflicts.map((c) => `- slotId ${c.id}: ${describe(String(c.task_id), Date.parse(String(c.start_at)), Date.parse(String(c.end_at)))}`).join("\n")}
Meetings that day: ${meetings.map((m) => `${fmt(Date.parse(m.start))}–${fmt(Date.parse(m.end))}`).join(", ") || "none"}
Working day ends ${hours ? hours.end : "—"}.`,
            },
          ],
        }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 9000)),
      ]);
      for (const d of answer.decisions) decided.set(d.slotId, { action: d.action, why: d.why });
    } catch (err) {
      console.error("reflow AI failed; pushing instead", err);
    }
  }

  // Taken time that day: meetings and every other locked task (not the ones being moved).
  const moving = new Set(conflicts.map((c) => String(c.id)));
  const others = await sql`SELECT id, start_at, end_at FROM mc_slots WHERE pinned AND id <> ${slotId} AND start_at < ${dayTo} AND end_at > ${dayFrom}`;
  const taken: [number, number][] = [
    [s, e],
    ...meetings.map((m) => [Date.parse(m.start), Date.parse(m.end)] as [number, number]),
    ...others.filter((o) => !moving.has(String(o.id))).map((o) => [Date.parse(String(o.start_at)), Date.parse(String(o.end_at))] as [number, number]),
  ];
  const free = (a: number, b: number) => taken.every(([x, y]) => b <= x || a >= y);
  const firstGap = (after: number, len: number) => {
    for (let t = Math.ceil(after / (5 * MIN)) * 5 * MIN; t + len <= dayEnd; t += 5 * MIN) if (free(t, t + len)) return t;
    return null;
  };

  const notes: ReflowNote[] = [];
  for (const c of conflicts) {
    const id = String(c.id);
    const len = Date.parse(String(c.end_at)) - Date.parse(String(c.start_at));
    const name = String(task.get(String(c.task_id))?.name ?? "Task");
    let { action, why } = decided.get(id) ?? { action: "push" as Decision, why: "It stays today, right after the task you moved." };
    let at: number | null = null;
    if (action === "swap" && from) {
      const fs = Date.parse(from.start);
      if (free(fs, fs + len)) at = fs;
      else action = "push";
    } else if (action === "swap") action = "push";
    if (action === "push") {
      at = firstGap(e, len);
      if (at === null) {
        action = "release";
        why = "No room left today, so the planner will find it a new time.";
      }
    }
    if (action === "release") {
      await sql`UPDATE mc_slots SET pinned = false, google_dirty = true, updated_at = now() WHERE id = ${id}`;
      notes.push({ taskName: name, action, why });
      continue;
    }
    taken.push([at!, at! + len]);
    await sql`UPDATE mc_slots SET start_at = ${new Date(at!).toISOString()}, end_at = ${new Date(at! + len).toISOString()}, block_id = NULL,
      google_dirty = true, updated_at = now() WHERE id = ${id}`;
    notes.push({ taskName: name, action, why, start: new Date(at!).toISOString() });
  }
  return notes;
}
