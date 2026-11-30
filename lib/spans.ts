import "server-only";
import { isDoneStatus } from "./config";
import { lengthOf } from "./length";
import { dayInZone, shiftDay, weekdayOf, type SchedulerSettings } from "./schedule";
import type { Task } from "./types";

// Missions and projects on the calendar. Tasks sit inside a day at a time; a mission lasts as
// long as its open tasks add up to (at least one day, never hours); a project runs from its
// first mission to its last. Unknown lengths count as an hour.
//
// Only work with a start date is on the calendar: a mission starts on its own Start date, or the
// earliest Start of a task under it; it runs for as many working days as its open tasks add up
// to (and at least until its last planned slot). A project starts on its own Start, or its
// first mission's, and ends with its last mission (or after its own work, with no missions).

export type Span = {
  id: string;
  name: string;
  level: "mission" | "project";
  start: string; // YYYY-MM-DD
  end: string; // YYYY-MM-DD, inclusive
  minutes: number; // open work inside it
  parentId: string | null;
  departmentIds: string[];
};

type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<Record<string, unknown>[]>;

export async function computeSpans(sql: Sql, tasks: Task[], settings: SchedulerSettings, from: string, to: string): Promise<Span[]> {
  const tz = settings.timeZone;
  const dayMin = (day: string) => {
    const h = settings.hours[weekdayOf(day)];
    if (!h) return 0;
    return Number(h.end.slice(0, 2)) * 60 + Number(h.end.slice(3)) - (Number(h.start.slice(0, 2)) * 60 + Number(h.start.slice(3)));
  };
  const workdays = settings.hours.filter(Boolean).length || 5;
  const avgDay = Math.max(60, settings.hours.reduce((a, _, i) => a + dayMin(shiftDay("2026-01-04", i)), 0) / workdays); // 2026-01-04 is a Sunday
  const nextWorkday = (day: string) => {
    let d = day;
    for (let i = 0; i < 14 && !dayMin(d); i++) d = shiftDay(d, 1);
    return d;
  };
  /** The day `n` working days after `day` (n = 1 is `day` itself, when it's a working day). */
  const addWork = (day: string, n: number) => {
    let d = nextWorkday(day);
    for (let left = n - 1; left > 0; left--) d = nextWorkday(shiftDay(d, 1));
    return d;
  };

  const open = tasks.filter((t) => !isDoneStatus(t.status));
  const kids = new Map<string, Task[]>();
  for (const t of open) if (t.parentId) (kids.get(t.parentId) ?? kids.set(t.parentId, []).get(t.parentId)!).push(t);
  const leaves = (id: string): Task[] => (kids.get(id) ?? []).flatMap((k) => (kids.get(k.id)?.length ? leaves(k.id) : [k]));

  const missions = open.filter((t) => t.level === "mission");
  const leafIds = [...new Set(missions.flatMap((m) => leaves(m.id).map((l) => l.id)))];
  const planned = new Map<string, { first: string; last: string }>();
  if (leafIds.length) {
    const rows = await sql`SELECT task_id, min(start_at) AS s, max(end_at) AS e FROM mc_slots
      WHERE task_id = ANY(${leafIds}) AND end_at > now() - interval '45 days' GROUP BY task_id`;
    for (const r of rows)
      planned.set(String(r.task_id), { first: dayInZone(Date.parse(String(r.s)), tz), last: dayInZone(Date.parse(String(r.e)) - 1, tz) });
  }

  const spans: Span[] = [];
  for (const m of missions) {
    const ls = leaves(m.id);
    const minutes = ls.length ? ls.reduce((a, l) => a + lengthOf(l.estMin), 0) : lengthOf(m.estMin);
    const days = Math.max(1, Math.ceil(minutes / avgDay));
    const start = m.start ?? ls.map((l) => l.start).filter((x): x is string => !!x).sort()[0];
    if (!start) continue;
    const lastSlot = ls.map((l) => planned.get(l.id)?.last).filter((x): x is string => !!x && x >= start).sort().at(-1);
    const end = [addWork(start, days), lastSlot ?? start].sort().at(-1)!;
    spans.push({ id: m.id, name: m.name, level: "mission", start, end, minutes, parentId: m.parentId, departmentIds: m.departmentIds });
  }

  // Projects: from their first mission to their last.
  const byProject = new Map<string, Span[]>();
  for (const s of spans) if (s.parentId) (byProject.get(s.parentId) ?? byProject.set(s.parentId, []).get(s.parentId)!).push(s);
  for (const p of open.filter((t) => t.level === "project")) {
    const ms = byProject.get(p.id) ?? [];
    const minutes = leaves(p.id).reduce((a, l) => a + lengthOf(l.estMin), 0) || lengthOf(p.estMin);
    const start = [p.start, ...ms.map((s) => s.start)].filter((x): x is string => !!x).sort()[0];
    if (!start) continue;
    const end = ms.length ? ms.map((s) => s.end).sort().at(-1)! : addWork(start, Math.max(1, Math.ceil(minutes / avgDay)));
    spans.push({ id: p.id, name: p.name, level: "project", start, end: end < start ? start : end, minutes, parentId: null, departmentIds: p.departmentIds });
  }
  return spans.filter((s) => s.end >= from && s.start <= to);
}
