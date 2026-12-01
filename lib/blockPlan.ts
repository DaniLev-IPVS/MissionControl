import "server-only";
import { z } from "zod";
import { aiMode, generateJSON } from "./ai";
import { defaultBlockPlan, type BlockPlan, type BlockProgress, type BlockTemplate } from "./blockPlan-types";
import { companyForPrompt } from "./company";
import { isBlockedStatus, isDoneStatus } from "./config";
import { getSetting, mcdbOrThrow, setSetting } from "./db";
import { lengthOf } from "./length";
import { BLOCK_KIND_LABELS, BLOCK_KINDS, dayInZone, shiftDay, weekdayOf, zonedInstant, type BlockKind } from "./schedule";
import { loadSchedulerSettings, saveSchedulerSettings } from "./scheduler";
import type { Department, Task } from "./types";

// Blocks you plan ahead: N blocks of H hours a day, each kept for one kind of work (a department
// or project, high priority, discovery, know-how, or anything). The plan turns into real blocks
// on the calendar for the coming days; the planner then fills each block with matching tasks.

const KEY = "blockPlan";
const ID = /^[\w-]{1,64}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function loadBlockPlan(): Promise<BlockPlan> {
  const raw = await getSetting<Partial<BlockPlan> | null>(KEY, null);
  return raw ? cleanPlan({ ...defaultBlockPlan(), ...raw }) : defaultBlockPlan();
}

export function cleanPlan(p: BlockPlan): BlockPlan {
  const int = (v: unknown, lo: number, hi: number, d: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
  const perDay = int(p.perDay, 1, 8, 3);
  const hours = Math.min(8, Math.max(0.5, Math.round(Number(p.hours) * 2) / 2 || 3));
  if (!HHMM.test(String(p.dayStart))) throw new Error("The day start looks like 09:00.");
  const breakMin = int(p.breakMin, 0, 120, 15);
  const [h, m] = p.dayStart.split(":").map(Number);
  if (h * 60 + m + perDay * hours * 60 + (perDay - 1) * breakMin > 24 * 60) throw new Error("Those blocks don't fit in one day: start earlier, or use fewer or shorter blocks.");
  const tpl = (t: BlockTemplate): BlockTemplate => {
    if (!t || !(BLOCK_KINDS as readonly string[]).includes(t.kind)) throw new Error("Bad block kind");
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && ID.test(x)).slice(0, 10) : []);
    return { kind: t.kind, departmentIds: ids(t.departmentIds), projectIds: ids(t.projectIds), ...(t.label ? { label: String(t.label).slice(0, 60) } : {}) };
  };
  if (!Array.isArray(p.days) || p.days.length !== 7) throw new Error("Bad days");
  return {
    enabled: !!p.enabled,
    perDay,
    hours,
    dayStart: p.dayStart,
    breakMin,
    goals: { daily: int(p.goals?.daily, 0, 20, perDay), weekly: int(p.goals?.weekly, 0, 100, perDay * 5), monthly: int(p.goals?.monthly, 0, 400, perDay * 20) },
    days: p.days.map((d) => (Array.isArray(d) ? d.slice(0, 8).map(tpl) : [])),
    autoFill: p.autoFill !== false,
  };
}

export async function saveBlockPlan(p: BlockPlan) {
  const plan = cleanPlan(p);
  await setSetting(KEY, plan);
  // The block plan is your working day: the planner's hours cover the blocks on the days that have them.
  if (plan.enabled) {
    const s = await loadSchedulerSettings();
    const [h, m] = plan.dayStart.split(":").map(Number);
    const endMin = h * 60 + m + plan.perDay * plan.hours * 60 + (plan.perDay - 1) * plan.breakMin;
    const end = endMin >= 24 * 60 ? "24:00" : `${String(Math.floor(endMin / 60)).padStart(2, "0")}:${String(Math.round(endMin % 60)).padStart(2, "0")}`;
    const hours = s.hours.map((cur, i) => (plan.days[i].length ? { start: plan.dayStart, end } : cur));
    await saveSchedulerSettings({ ...s, hours });
  }
  return plan;
}

function labelFor(t: BlockTemplate, depts: Map<string, string>, names: Map<string, string>) {
  if (t.label) return t.label;
  if (t.kind === "area") {
    const parts = [...t.projectIds.map((id) => names.get(id)), ...t.departmentIds.map((id) => depts.get(id))].filter(Boolean);
    return parts.length ? parts.join(", ") : "Focus block";
  }
  const base = { priority: "High priority", unknown: "Discovery", known: "Know-how", free: "Free block" }[t.kind as Exclude<BlockKind, "area">];
  const scope = t.departmentIds.map((id) => depts.get(id)).filter(Boolean);
  return scope.length ? `${base} · ${scope.join(", ")}` : base;
}

/**
 * Turn the plan into blocks for the coming days. `replace` swaps the plan's future blocks for
 * fresh ones (after you change the plan); otherwise only days with no plan blocks get them.
 * Blocks you made yourself are never touched. Returns how many blocks were made.
 */
export async function applyBlockPlan(opts: { days?: number; replace?: boolean } = {}): Promise<number> {
  const plan = await loadBlockPlan();
  if (!plan.enabled) return 0;
  const sql = await mcdbOrThrow();
  const { timeZone: tz, horizonDays } = await loadSchedulerSettings();
  const today = dayInZone(Date.now(), tz);
  const span = Math.min(31, opts.days ?? Math.max(14, horizonDays));
  const deptRows = await sql`SELECT id, name FROM mc_departments`;
  const depts = new Map(deptRows.map((r) => [String(r.id), String(r.name)]));
  const projIds = [...new Set(plan.days.flat().flatMap((t) => t.projectIds))];
  const names = new Map(projIds.length ? (await sql`SELECT id, name FROM mc_tasks WHERE id = ANY(${projIds})`).map((r) => [String(r.id), String(r.name)]) : []);
  const now = Date.now();
  let made = 0;
  for (let i = 0; i < span; i++) {
    const day = shiftDay(today, i);
    const prefix = `plan:${day}:`;
    if (opts.replace) {
      await sql.transaction([
        sql`INSERT INTO mc_google_trash (event_id) SELECT google_event_id FROM mc_blocks
          WHERE plan_key LIKE ${prefix + "%"} AND start_at > now() AND google_event_id IS NOT NULL ON CONFLICT DO NOTHING`,
        sql`UPDATE mc_slots SET block_id = NULL WHERE block_id IN (SELECT id FROM mc_blocks WHERE plan_key LIKE ${prefix + "%"} AND start_at > now())`,
        sql`DELETE FROM mc_blocks WHERE plan_key LIKE ${prefix + "%"} AND start_at > now()`,
      ]);
    } else {
      const have = await sql`SELECT 1 FROM mc_blocks WHERE plan_key LIKE ${prefix + "%"} LIMIT 1`;
      if (have.length) continue;
    }
    const tpls = plan.days[weekdayOf(day)];
    const [h, m] = plan.dayStart.split(":").map(Number);
    for (const [n, t] of tpls.entries()) {
      const startMin = h * 60 + m + n * (plan.hours * 60 + plan.breakMin);
      const endMin = startMin + plan.hours * 60;
      const hhmm = (x: number) => `${String(Math.floor(x / 60)).padStart(2, "0")}:${String(Math.round(x % 60)).padStart(2, "0")}`;
      const start = zonedInstant(day, hhmm(startMin), tz);
      const end = endMin >= 24 * 60 ? zonedInstant(shiftDay(day, 1), "00:00", tz) : zonedInstant(day, hhmm(endMin), tz);
      if (end <= now) continue;
      const key = `${prefix}${n}`;
      const exists = await sql`SELECT 1 FROM mc_blocks WHERE plan_key = ${key} LIMIT 1`;
      if (exists.length) continue; // the block already running stays as it is
      const [s0, e0] = [new Date(start).toISOString(), new Date(end).toISOString()];
      await sql`INSERT INTO mc_blocks (id, label, start_at, end_at, department_ids, task_ids, know_how_only, kind, plan_key, plan_start, plan_end, google_dirty)
        VALUES (${crypto.randomUUID()}, ${labelFor(t, depts, names)}, ${s0}, ${e0},
          ${t.departmentIds}, ${t.kind === "area" ? t.projectIds : []}, ${t.kind === "known"}, ${t.kind}, ${key}, ${s0}, ${e0}, true)`;
      made++;
    }
  }
  return made;
}

const MIN_PIECE = 15 * 60_000;

/**
 * Cut plan blocks around meetings. Each plan block keeps only the free part of its window, so a
 * 1-hour meeting takes an hour off the block it lands in (a meeting in the middle leaves a piece
 * before and a piece after; pieces under 15 minutes are dropped). When the meeting goes away the
 * block grows back. Blocks you moved yourself, and blocks already running, stay as they are.
 * Returns how many blocks changed.
 */
export async function fitPlanBlocks(busy: { start: string; end: string }[], until: string): Promise<number> {
  const sql = await mcdbOrThrow();
  const rows = await sql`SELECT id, plan_key, plan_start, plan_end, start_at, end_at, google_event_id, label, kind,
      department_ids, task_ids, know_how_only FROM mc_blocks
    WHERE plan_start IS NOT NULL AND plan_key IS NOT NULL AND plan_start > now() AND plan_start < ${until} ORDER BY start_at`;
  if (!rows.length) return 0;
  const iv = busy
    .map((b) => [Date.parse(b.start), Date.parse(b.end)] as const)
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  const freeParts = (s: number, e: number) => {
    const out: [number, number][] = [];
    let cur = s;
    for (const [bs, be] of iv) {
      if (be <= cur) continue;
      if (bs >= e) break;
      if (bs > cur) out.push([cur, Math.min(bs, e)]);
      cur = Math.max(cur, be);
      if (cur >= e) break;
    }
    if (cur < e) out.push([cur, e]);
    return out.filter(([a, b]) => b - a >= MIN_PIECE);
  };
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const base = String(r.plan_key).split("~")[0];
    (groups.get(base) ?? groups.set(base, []).get(base)!).push(r);
  }
  const iso = (x: number) => new Date(x).toISOString();
  let changed = 0;
  for (const [base, have] of groups) {
    const ws = Date.parse(String(have[0].plan_start));
    const we = Date.parse(String(have[0].plan_end));
    const want = freeParts(ws, we);
    const same =
      want.length === have.length &&
      want.every(([a, b], i) => Math.abs(Date.parse(String(have[i].start_at)) - a) < 60_000 && Math.abs(Date.parse(String(have[i].end_at)) - b) < 60_000);
    if (same) continue;
    changed++;
    const first = have[0];
    for (const [i, [a, b]] of want.entries()) {
      const key = i ? `${base}~${i}` : base;
      const row = have[i];
      if (row)
        await sql`UPDATE mc_blocks SET start_at = ${iso(a)}, end_at = ${iso(b)}, plan_key = ${key}, google_dirty = true, updated_at = now()
          WHERE id = ${String(row.id)}`;
      else
        await sql`INSERT INTO mc_blocks (id, label, start_at, end_at, department_ids, task_ids, know_how_only, kind, plan_key, plan_start, plan_end, google_dirty)
          VALUES (${crypto.randomUUID()}, ${String(first.label)}, ${iso(a)}, ${iso(b)}, ${first.department_ids as string[]}, ${first.task_ids as string[]},
            ${!!first.know_how_only}, ${String(first.kind)}, ${key}, ${iso(ws)}, ${iso(we)}, true)`;
    }
    for (const row of have.slice(want.length)) {
      await sql.transaction([
        sql`INSERT INTO mc_google_trash (event_id) SELECT google_event_id FROM mc_blocks WHERE id = ${String(row.id)} AND google_event_id IS NOT NULL ON CONFLICT DO NOTHING`,
        sql`UPDATE mc_slots SET block_id = NULL WHERE block_id = ${String(row.id)}`,
        sql`DELETE FROM mc_blocks WHERE id = ${String(row.id)}`,
      ]);
    }
  }
  return changed;
}

/** Blocks held (finished) and planned today, this week (from Monday) and this month. */
export async function blockProgress(): Promise<BlockProgress> {
  const sql = await mcdbOrThrow();
  const { timeZone: tz } = await loadSchedulerSettings();
  const today = dayInZone(Date.now(), tz);
  const monday = shiftDay(today, -((weekdayOf(today) + 6) % 7));
  const first = `${today.slice(0, 8)}01`;
  const at = (d: string) => new Date(zonedInstant(d, "00:00", tz)).toISOString();
  const nextMonth = (() => {
    const [y, mo] = today.split("-").map(Number);
    return `${mo === 12 ? y + 1 : y}-${String(mo === 12 ? 1 : mo + 1).padStart(2, "0")}-01`;
  })();
  const count = async (from: string, to: string) => {
    const [r] = await sql`SELECT count(*)::int AS planned, count(*) FILTER (WHERE end_at <= now())::int AS held
      FROM mc_blocks WHERE start_at >= ${at(from)} AND start_at < ${at(to)}`;
    return { held: Number(r.held), planned: Number(r.planned) };
  };
  const [d, w, mth] = await Promise.all([count(today, shiftDay(today, 1)), count(monday, shiftDay(monday, 7)), count(first, nextMonth)]);
  return { today: d, week: w, month: mth };
}

// ---- AI: recommend the blocks -----------------------------------------------------------------

const Answer = z.object({
  summary: z.string(),
  days: z.array(
    z.object({
      weekday: z.number().describe("0 = Sunday … 6 = Saturday"),
      blocks: z.array(
        z.object({
          kind: z.enum(BLOCK_KINDS),
          departments: z.array(z.string()).describe("Department names (area blocks, or to narrow discovery / know-how)"),
          projects: z.array(z.string()).describe("Project names, for area blocks"),
          label: z.string().describe("Short label, 1 to 4 words"),
        }),
      ),
    }),
  ),
});

/** Ask the AI for a week of block categories that fits the plan's pattern and the work there is. */
export async function recommendBlocks(plan: BlockPlan, tasks: Task[], departments: Department[]): Promise<{ days: BlockTemplate[][]; summary: string }> {
  if (!aiMode()) throw new Error("AI isn't set up here (no ANTHROPIC_API_KEY or AI Gateway).");
  const open = tasks.filter((t) => !isDoneStatus(t.status) && !isBlockedStatus(t.status));
  const byId = new Map(open.map((t) => [t.id, t]));
  const kids = new Set(open.map((t) => t.parentId).filter(Boolean));
  const projectOf = (t: Task) => {
    let p: Task | undefined = t;
    for (let i = 0; p && p.level !== "project" && i < 6; i++) p = p.parentId ? byId.get(p.parentId) : undefined;
    return p?.level === "project" ? p : undefined;
  };
  const deptName = new Map(departments.map((d) => [d.id, d.name]));
  const byDept = new Map<string, number>();
  const byProj = new Map<string, { name: string; min: number; p0: number; due: string | null; dept: string }>();
  let unknownMin = 0;
  let urgentMin = 0;
  for (const t of open) {
    if (kids.has(t.id)) continue;
    const min = lengthOf(t.estMin);
    for (const d of t.departmentIds.length ? t.departmentIds : ["none"]) byDept.set(d, (byDept.get(d) ?? 0) + min);
    const p = projectOf(t);
    if (p) {
      const e = byProj.get(p.id) ?? { name: p.name, min: 0, p0: 0, due: null, dept: p.departmentIds.map((d) => deptName.get(d)).filter(Boolean).join(", ") };
      e.min += min;
      if (t.priority === "P0" || t.priority === "P1") e.p0 += min;
      if (t.due && (!e.due || t.due < e.due)) e.due = t.due.slice(0, 10);
      byProj.set(p.id, e);
    }
    if (!t.knowHow) unknownMin += min;
    if (t.priority === "P0" || t.priority === "P1") urgentMin += min;
  }
  const h = (m: number) => `${Math.round(m / 6) / 10}h`;
  const workdays = plan.days.map((d, i) => (d.length ? i : -1)).filter((i) => i >= 0);
  const company = await companyForPrompt();
  const answer = await generateJSON({
    schema: Answer,
    effort: "low",
    system: `You plan Dani's week as time blocks in Mission Control. Each working day has ${plan.perDay} blocks of ${plan.hours} hours, starting ${plan.dayStart}.
Block kinds: ${BLOCK_KINDS.map((k) => `${k} = ${BLOCK_KIND_LABELS[k]}`).join("; ")}.
Working days (0 = Sunday): ${workdays.join(", ")}. Goals: ${plan.goals.daily} blocks a day, ${plan.goals.weekly} a week, ${plan.goals.monthly} a month.
Give every working day exactly ${plan.perDay} blocks. Spend most blocks on project #1 in the priority order (its department or the project itself), keep one high-priority block on most days for urgent work, add a discovery block when there's a lot of work nobody knows how to do yet, and use a free block for the rest. Batch the same area on the same days rather than scattering. Use only department and project names from the lists.
Open work by department: ${[...byDept].map(([d, m]) => `${deptName.get(d) ?? "No department"} ${h(m)}`).join("; ")}.
Open work by project (name | department | hours | P0/P1 hours | soonest due): ${[...byProj.values()].sort((a, b) => b.min - a.min).slice(0, 25).map((p) => `${p.name} | ${p.dept} | ${h(p.min)} | ${h(p.p0)} | ${p.due ?? "-"}`).join("; ")}.
Work not known how to do yet: ${h(unknownMin)}. P0/P1 work: ${h(urgentMin)}.${company}`,
    messages: [{ role: "user", content: "Recommend my blocks for the week, and say why in two sentences." }],
  });
  const deptByName = new Map(departments.map((d) => [d.name.toLowerCase(), d.id]));
  const projByName = new Map([...byProj].map(([id, p]) => [p.name.toLowerCase(), id]));
  const days: BlockTemplate[][] = plan.days.map(() => []);
  for (const d of answer.days) {
    if (!Number.isInteger(d.weekday) || d.weekday < 0 || d.weekday > 6 || !plan.days[d.weekday].length) continue;
    days[d.weekday] = d.blocks.slice(0, plan.perDay).map((b) => ({
      kind: b.kind,
      departmentIds: b.departments.map((n) => deptByName.get(n.toLowerCase())).filter((x): x is string => !!x),
      projectIds: b.kind === "area" ? b.projects.map((n) => projByName.get(n.toLowerCase())).filter((x): x is string => !!x) : [],
      label: b.label.slice(0, 40),
    }));
  }
  // Every working day gets its full count (free blocks fill any gap).
  const full = days.map((d, i) => (plan.days[i].length ? Array.from({ length: plan.perDay }, (_, n) => d[n] ?? { kind: "free" as const, departmentIds: [], projectIds: [] }) : []));
  return { days: full, summary: answer.summary };
}

/** Today's blocks, described for the task recommender. */
export async function todaysBlocksForPrompt(): Promise<string> {
  try {
    const sql = await mcdbOrThrow();
    const { timeZone: tz } = await loadSchedulerSettings();
    const today = dayInZone(Date.now(), tz);
    const from = new Date(zonedInstant(today, "00:00", tz)).toISOString();
    const to = new Date(zonedInstant(shiftDay(today, 1), "00:00", tz)).toISOString();
    const rows = await sql`SELECT label, kind, start_at, end_at, department_ids, task_ids FROM mc_blocks
      WHERE start_at >= ${from} AND start_at < ${to} AND end_at > now() ORDER BY start_at`;
    if (!rows.length) return "";
    const ids = [...new Set(rows.flatMap((r) => [...(r.department_ids as string[]), ...(r.task_ids as string[])]))];
    const names = new Map(
      ids.length
        ? [...(await sql`SELECT id, name FROM mc_departments WHERE id = ANY(${ids})`), ...(await sql`SELECT id, name FROM mc_tasks WHERE id = ANY(${ids})`)].map((r) => [String(r.id), String(r.name)])
        : [],
    );
    const fmt = (iso: unknown) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(String(iso)));
    const lines = rows.map((r) => {
      const scope = [...(r.task_ids as string[]), ...(r.department_ids as string[])].map((id) => names.get(id)).filter(Boolean).join(", ");
      const hours = Math.round((Date.parse(String(r.end_at)) - Date.parse(String(r.start_at))) / 360000) / 10;
      return `- ${fmt(r.start_at)}–${fmt(r.end_at)} (${hours}h) ${r.label}: ${BLOCK_KIND_LABELS[(r.kind as BlockKind) ?? "area"] ?? r.kind}${scope ? ` · ${scope}` : ""}`;
    });
    return `

Today's blocks (time Dani set aside; each is for one kind of work):
${lines.join("\n")}
Fill each block with matching work, about as many hours as the block holds (lengths are given; unknown ones count as 1h): an area block takes its departments or projects, high priority takes the most urgent items, discovery takes items not marked know-how, know-how takes batchable items, free takes anything. Name the block in each reason, e.g. "Sales block".`;
  } catch {
    return "";
  }
}
