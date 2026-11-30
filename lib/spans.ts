import "server-only";
import { isDoneStatus } from "./config";
import { lengthOf } from "./length";
import { dayInZone, shiftDay, weekdayOf, type SchedulerSettings } from "./schedule";
import type { Task } from "./types";

// Missions and projects on the calendar. Tasks sit inside a day at a time; a mission lasts as
// long as its open tasks add up to (at least one day, never hours); a project runs from its
// first mission to its last. Unknown lengths count as an hour.
//
// Where a mission starts: the first day one of its tasks is planned on the calendar, or today
// if one of its tasks is in today's plan. With neither, a mission with a due date ends on it.
// Missions with none of these aren't on the calendar yet.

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

export async function computeSpans(sql: Sql, tasks: Task[], settings: SchedulerSettings, from: string, to: string, today: string): Promise<Span[]> {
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
  const backWork = (day: string, n: number) => {
    let d = day;
    for (let left = n - 1; left > 0; ) {
      d = shiftDay(d, -1);
      if (dayMin(d)) left--;
    }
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
    const slotDays = ls.map((l) => planned.get(l.id)).filter((x): x is { first: string; last: string } => !!x);
    let start = slotDays.length ? slotDays.map((x) => x.first).sort()[0] : null;
    let end = slotDays.length ? slotDays.map((x) => x.last).sort().at(-1)! : null;
    if ([m, ...ls].some((t) => t.focus)) start = start && start < today ? start : today;
    if (start) end = [end ?? start, addWork(start < today ? today : start, days)].sort().at(-1)!;
    else if (m.due) {
      end = m.due.slice(0, 10);
      start = backWork(end, days);
      if (start < today) start = end < today ? end : today;
    } else continue;
    spans.push({ id: m.id, name: m.name, level: "mission", start, end: end!, minutes, parentId: m.parentId, departmentIds: m.departmentIds });
  }

  // Projects: from their first mission to their last.
  const byProject = new Map<string, Span[]>();
  for (const s of spans) if (s.parentId) (byProject.get(s.parentId) ?? byProject.set(s.parentId, []).get(s.parentId)!).push(s);
  const byId = new Map(open.map((t) => [t.id, t]));
  for (const [pid, ms] of byProject) {
    const p = byId.get(pid);
    if (!p || p.level !== "project") continue;
    spans.push({
      id: p.id,
      name: p.name,
      level: "project",
      start: ms.map((s) => s.start).sort()[0],
      end: ms.map((s) => s.end).sort().at(-1)!,
      minutes: leaves(p.id).reduce((a, l) => a + lengthOf(l.estMin), 0),
      parentId: null,
      departmentIds: p.departmentIds,
    });
  }
  return spans.filter((s) => s.end >= from && s.start <= to);
}
