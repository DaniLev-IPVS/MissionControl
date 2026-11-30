// The four databases as columns: what each row holds, how it filters, sorts and groups, and how a
// value is set when a row is dropped into a group. Rollups (counts, progress, the departments a
// sprint touches) are worked out from the related tasks, so every database shows the others.
import { LEVELS, LEVEL_LABELS, PRIORITIES, STATUS_SECTIONS, isDoneStatus } from "@/lib/config";
import {
  SPRINT_STATUSES,
  isClosedSprint,
  type DbBlock,
  type DbData,
  type DbDepartment,
  type DbKind,
  type DbSprint,
  type DbTask,
  type Filter,
  type Sort,
  type ViewConfig,
} from "@/lib/db-types";
import { COLOR_HEX, statusColor } from "./query";

export type Option = { value: string; label: string; color?: string; hint?: string; disabled?: boolean };
export type ColType = "text" | "select" | "multi" | "date" | "number";

export type Ctx = {
  data: DbData;
  today: string;
  currentSprintId: string | null;
  taskById: Map<string, DbTask>;
  deptById: Map<string, DbDepartment>;
  sprintById: Map<string, DbSprint>;
};

export type Column<R> = {
  key: string;
  label: string;
  type: ColType;
  /** select / multi: the option values a row holds ([] = empty). */
  keys?: (r: R, c: Ctx) => string[];
  options?: (c: Ctx) => Option[];
  text?: (r: R, c: Ctx) => string;
  /** YYYY-MM-DD */
  date?: (r: R, c: Ctx) => string | null;
  num?: (r: R, c: Ctx) => number | null;
  /** How the number reads ("2h 30m", "40%"). */
  fmt?: (n: number) => string;
  /** Can rows be grouped by it (default: select, multi and date). */
  groupable?: boolean;
};

// ---- Derived rows -----------------------------------------------------------------------------

export type DeptRow = DbDepartment & { open: number; done: number; current: number; overdue: number; left: number; progress: number; sprintIds: string[] };
export type SprintRow = DbSprint & { total: number; done: number; left: number; progress: number; departmentIds: string[]; noLength: number };
export type BlockState = "now" | "next" | "later" | "done";
export type BlockRow = DbBlock & { state: BlockState; day: string; minutes: number; planned: number };
export type AnyRow = DbTask | DeptRow | SprintRow | BlockRow;

export function makeCtx(data: DbData, today: string): Ctx {
  return {
    data,
    today,
    currentSprintId: data.sprints.find((s) => s.status === "Current")?.id ?? null,
    taskById: new Map(data.tasks.map((t) => [t.id, t])),
    deptById: new Map(data.departments.map((d) => [d.id, d])),
    sprintById: new Map(data.sprints.map((s) => [s.id, s])),
  };
}

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);

export function deptRows(c: Ctx): DeptRow[] {
  return c.data.departments.map((d) => {
    const ts = c.data.tasks.filter((t) => t.departmentIds.includes(d.id));
    const open = ts.filter((t) => !isDoneStatus(t.status));
    return {
      ...d,
      open: open.length,
      done: ts.length - open.length,
      current: open.filter((t) => t.sprintId && t.sprintId === c.currentSprintId).length,
      overdue: open.filter((t) => t.due && t.due.slice(0, 10) < c.today).length,
      left: open.reduce((a, t) => a + (t.estMin ?? 0), 0),
      progress: pct(ts.length - open.length, ts.length),
      sprintIds: [...new Set(open.map((t) => t.sprintId).filter((x): x is string => !!x))],
    };
  });
}

export function sprintRows(c: Ctx): SprintRow[] {
  return c.data.sprints.map((s) => {
    const ts = c.data.tasks.filter((t) => t.sprintId === s.id);
    const open = ts.filter((t) => !isDoneStatus(t.status));
    return {
      ...s,
      total: ts.length,
      done: ts.length - open.length,
      left: open.reduce((a, t) => a + (t.estMin ?? 0), 0),
      noLength: open.filter((t) => t.estMin === null).length,
      progress: pct(ts.length - open.length, ts.length),
      departmentIds: [...new Set(ts.flatMap((t) => t.departmentIds))],
    };
  });
}

export function blockRows(c: Ctx, nowMs = Date.now()): BlockRow[] {
  const sorted = [...c.data.blocks].sort((a, b) => a.start.localeCompare(b.start));
  let nextGiven = false;
  return sorted.map((b) => {
    const s = Date.parse(b.start);
    const e = Date.parse(b.end);
    let state: BlockState;
    if (e <= nowMs) state = "done";
    else if (s <= nowMs) state = "now";
    else if (!nextGiven) {
      state = "next";
      nextGiven = true;
    } else state = "later";
    return {
      ...b,
      state,
      day: new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(s)),
      minutes: Math.round((e - s) / 60000),
      planned: new Set(b.slots.map((x) => x.taskId)).size,
    };
  });
}

export function rowsFor(kind: DbKind, c: Ctx): AnyRow[] {
  if (kind === "tasks") return c.data.tasks;
  if (kind === "departments") return deptRows(c);
  if (kind === "sprints") return sprintRows(c);
  return blockRows(c);
}

/** Is this row finished / archived / in the past (hidden unless "show done"). */
export function isPastRow(kind: DbKind, r: AnyRow): boolean {
  if (kind === "tasks") return isDoneStatus((r as DbTask).status);
  if (kind === "departments") return (r as DeptRow).archived;
  if (kind === "sprints") return isClosedSprint(r as SprintRow);
  return (r as BlockRow).state === "done";
}

export const nameOf = (kind: DbKind, r: AnyRow) => (kind === "blocks" ? (r as BlockRow).label || "Focus block" : (r as { name: string }).name);

// ---- Formatting -------------------------------------------------------------------------------

export const fmtMin = (m: number) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`);
const fmtPct = (n: number) => `${n}%`;
const fmtCount = (n: number) => String(n);

/** Statuses in three sections: not started, in progress, completed. */
export const statusOptions = (): Option[] =>
  STATUS_SECTIONS.flatMap((sec) => sec.statuses.map((s) => ({ value: s, label: s, color: statusColor(s), section: sec.label })));
const deptOptions = (c: Ctx): Option[] => c.data.departments.filter((d) => !d.archived).map((d) => ({ value: d.id, label: d.name, color: d.color }));
export const SPRINT_COLOR: Record<DbSprint["status"], string> = { Current: "blue", Next: "purple", Future: "gray", Last: "yellow", Past: "brown" };
const sprintOptions = (c: Ctx): Option[] =>
  [...c.data.sprints]
    .sort((a, b) => (b.startDate ?? "").localeCompare(a.startDate ?? ""))
    .map((s) => ({ value: s.id, label: s.name, hint: s.status, color: SPRINT_COLOR[s.status] }));

// ---- Columns ----------------------------------------------------------------------------------

const TASK_COLUMNS: Column<DbTask>[] = [
  { key: "name", label: "Name", type: "text", text: (t) => t.name },
  { key: "status", label: "Status", type: "select", keys: (t) => [t.status], options: statusOptions },
  { key: "priority", label: "Priority", type: "select", keys: (t) => (t.priority ? [t.priority] : []), options: () => PRIORITIES.map((p) => ({ value: p, label: p })) },
  { key: "level", label: "Level", type: "select", keys: (t) => (t.level ? [t.level] : []), options: () => LEVELS.map((l) => ({ value: l, label: LEVEL_LABELS[l] })) },
  { key: "department", label: "Department", type: "multi", keys: (t) => t.departmentIds, options: deptOptions },
  { key: "sprint", label: "Sprint", type: "select", keys: (t) => (t.sprintId ? [t.sprintId] : []), options: sprintOptions },
  {
    key: "parent", label: "Parent", type: "select", keys: (t) => (t.parentId ? [t.parentId] : []),
    options: (c) => c.data.tasks.filter((t) => t.level !== "task").map((t) => ({ value: t.id, label: t.name, hint: t.level ? LEVEL_LABELS[t.level] : "" })),
  },
  { key: "start", label: "Start", type: "date", date: (t) => t.start },
  { key: "due", label: "Due", type: "date", date: (t) => t.due?.slice(0, 10) ?? null },
  { key: "estMin", label: "Length", type: "number", num: (t) => t.estMin, fmt: fmtMin },
  { key: "createdAt", label: "Created", type: "date", date: (t) => t.createdAt.slice(0, 10) },
  { key: "doneAt", label: "Done at", type: "date", date: (t) => t.doneAt?.slice(0, 10) ?? null },
];

const DEPT_COLUMNS: Column<DeptRow>[] = [
  { key: "name", label: "Department", type: "text", text: (d) => d.name },
  { key: "status", label: "Status", type: "select", keys: (d) => [d.archived ? "Archived" : "Active"], options: () => [{ value: "Active", label: "Active", color: "green" }, { value: "Archived", label: "Archived", color: "gray" }] },
  { key: "color", label: "Color", type: "select", keys: (d) => [d.color], options: () => Object.keys(COLOR_HEX).map((k) => ({ value: k, label: k, color: k })) },
  { key: "open", label: "Open tasks", type: "number", num: (d) => d.open, fmt: fmtCount },
  { key: "current", label: "This sprint", type: "number", num: (d) => d.current, fmt: fmtCount },
  { key: "overdue", label: "Overdue", type: "number", num: (d) => d.overdue, fmt: fmtCount },
  { key: "left", label: "Work left", type: "number", num: (d) => d.left, fmt: fmtMin },
  { key: "progress", label: "Progress", type: "number", num: (d) => d.progress, fmt: fmtPct },
  { key: "sprints", label: "Sprints", type: "multi", keys: (d) => d.sprintIds, options: sprintOptions },
];

const SPRINT_COLUMNS: Column<SprintRow>[] = [
  { key: "name", label: "Sprint", type: "text", text: (s) => s.name },
  { key: "status", label: "Status", type: "select", keys: (s) => [s.status], options: () => SPRINT_STATUSES.map((st) => ({ value: st, label: st, color: SPRINT_COLOR[st] })) },
  { key: "start", label: "Starts", type: "date", date: (s) => s.startDate },
  { key: "end", label: "Ends", type: "date", date: (s) => s.endDate },
  { key: "total", label: "Tasks", type: "number", num: (s) => s.total, fmt: fmtCount },
  { key: "done", label: "Done", type: "number", num: (s) => s.done, fmt: fmtCount },
  { key: "progress", label: "Progress", type: "number", num: (s) => s.progress, fmt: fmtPct },
  { key: "left", label: "Work left", type: "number", num: (s) => s.left, fmt: fmtMin },
  { key: "department", label: "Departments", type: "multi", keys: (s) => s.departmentIds, options: deptOptions },
  { key: "goal", label: "Goal", type: "text", text: (s) => s.goal },
];

const BLOCK_STATE: Record<BlockState, { label: string; color: string }> = {
  now: { label: "Now", color: "blue" }, next: { label: "Next", color: "purple" }, later: { label: "Later", color: "gray" }, done: { label: "Done", color: "brown" },
};
const BLOCK_COLUMNS: Column<BlockRow>[] = [
  { key: "name", label: "Block", type: "text", text: (b) => b.label || "Focus block" },
  { key: "state", label: "When", type: "select", keys: (b) => [b.state], options: () => (Object.keys(BLOCK_STATE) as BlockState[]).map((k) => ({ value: k, label: BLOCK_STATE[k].label, color: BLOCK_STATE[k].color })) },
  { key: "day", label: "Day", type: "date", date: (b) => b.day },
  { key: "minutes", label: "Length", type: "number", num: (b) => b.minutes, fmt: fmtMin },
  { key: "department", label: "Departments", type: "multi", keys: (b) => b.departmentIds, options: deptOptions },
  { key: "planned", label: "Tasks inside", type: "number", num: (b) => b.planned, fmt: fmtCount },
];
export { BLOCK_STATE };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const COLUMNS: Record<DbKind, Column<any>[]> = { tasks: TASK_COLUMNS, departments: DEPT_COLUMNS, sprints: SPRINT_COLUMNS, blocks: BLOCK_COLUMNS };
export const columnOf = (kind: DbKind, key: string | null) => (key ? COLUMNS[kind].find((c) => c.key === key) ?? null : null);
export const canGroup = (c: Column<unknown>) => c.groupable ?? (c.type === "select" || c.type === "multi" || c.type === "date");

// ---- Filter, sort, group ----------------------------------------------------------------------

function matches<R>(r: R, f: Filter, col: Column<R>, c: Ctx): boolean {
  if (col.type === "text") {
    const v = (col.text?.(r, c) ?? "").toLowerCase();
    const q = (f.values[0] ?? "").toLowerCase();
    if (f.op === "empty") return !v.trim();
    if (f.op === "not_empty") return !!v.trim();
    return f.op === "is_not" ? !v.includes(q) : v.includes(q);
  }
  if (col.type === "date" || col.type === "number") {
    const raw = col.type === "date" ? (col.date?.(r, c) ?? null) : (col.num?.(r, c) ?? null);
    if (f.op === "empty") return raw === null;
    if (f.op === "not_empty") return raw !== null;
    if (raw === null) return false;
    const want = f.values[0] ?? "";
    if (want === "") return true;
    const a = raw;
    const b = col.type === "number" ? Number(want) : want;
    if (f.op === "before") return a < b;
    if (f.op === "after") return a > b;
    return a === b;
  }
  const have = col.keys?.(r, c) ?? [];
  if (f.op === "empty") return have.length === 0;
  if (f.op === "not_empty") return have.length > 0;
  const wanted = f.values.map((v) => (v === "current" ? (c.currentSprintId ?? "") : v));
  if (!wanted.length) return true;
  const any = have.some((h) => wanted.includes(h));
  return f.op === "is_not" ? !any : any;
}

function sortValue<R>(r: R, col: Column<R>, c: Ctx): string | number | null {
  switch (col.type) {
    case "text": return (col.text?.(r, c) ?? "").toLowerCase() || null;
    case "date": return col.date?.(r, c) ?? null;
    case "number": return col.num?.(r, c) ?? null;
    default: {
      const keys = col.keys?.(r, c) ?? [];
      if (!keys.length) return null;
      const opts = col.options?.(c) ?? [];
      const i = opts.findIndex((o) => o.value === keys[0]);
      return i >= 0 ? i : keys[0];
    }
  }
}

export function applyView<R extends AnyRow>(kind: DbKind, rows: R[], view: ViewConfig, c: Ctx, search: string): R[] {
  const cols = COLUMNS[kind] as Column<R>[];
  const q = search.trim().toLowerCase();
  const list = rows.filter(
    (r) =>
      (view.showDone || !isPastRow(kind, r)) &&
      (!q || nameOf(kind, r).toLowerCase().includes(q)) &&
      view.filters.every((f) => {
        const col = cols.find((x) => x.key === f.field);
        return !col || matches(r, f, col, c);
      }),
  );
  return sortRows(list, view.sorts, cols, c);
}

export function sortRows<R>(list: R[], sorts: Sort[], cols: Column<R>[], c: Ctx): R[] {
  if (!sorts.length) return list;
  return [...list].sort((a, b) => {
    for (const s of sorts) {
      const col = cols.find((x) => x.key === s.field);
      if (!col) continue;
      const x = sortValue(a, col, c);
      const y = sortValue(b, col, c);
      if (x === y) continue;
      if (x === null) return 1; // empty values sink, like Notion
      if (y === null) return -1;
      const d = x < y ? -1 : 1;
      return s.dir === "asc" ? d : -d;
    }
    return 0;
  });
}

export type Group<R> = { key: string; label: string; color?: string; rows: R[]; empty?: boolean };
export const NONE = "__none";

const monthLabel = (ym: string) => new Date(`${ym}-15T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });

/** Group rows by a column. A row with two values (two departments) shows in both groups. */
export function groupRows<R>(rows: R[], col: Column<R> | null, c: Ctx, showEmpty = false): Group<R>[] {
  if (!col) return [{ key: "all", label: "All", rows }];
  const buckets = new Map<string, R[]>();
  const add = (k: string, r: R) => {
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k)!.push(r);
  };
  for (const r of rows) {
    if (col.type === "date") {
      const d = col.date?.(r, c);
      add(d ? d.slice(0, 7) : NONE, r);
    } else {
      const keys = col.keys?.(r, c) ?? [];
      if (!keys.length) add(NONE, r);
      for (const k of keys) add(k, r);
    }
  }
  let order: Option[];
  if (col.type === "date") order = [...buckets.keys()].filter((k) => k !== NONE).sort().map((k) => ({ value: k, label: monthLabel(k) }));
  else {
    const opts = col.options?.(c) ?? [];
    const known = new Set(opts.map((o) => o.value));
    order = [...opts, ...[...buckets.keys()].filter((k) => k !== NONE && !known.has(k)).map((k) => ({ value: k, label: "(hidden)" }))];
  }
  const groups: Group<R>[] = order
    .filter((o) => showEmpty || buckets.has(o.value))
    .map((o) => ({ key: o.value, label: o.label, color: o.color, rows: buckets.get(o.value) ?? [] }));
  if (buckets.has(NONE) || showEmpty) groups.push({ key: NONE, label: `No ${col.label.toLowerCase()}`, rows: buckets.get(NONE) ?? [], empty: true });
  return groups;
}

/** The columns a table shows, in order (the name column always comes first and isn't listed). */
export function visibleColumns(kind: DbKind, view: Pick<ViewConfig, "columns" | "hidden">): string[] {
  const all = COLUMNS[kind].map((c) => c.key).filter((k) => k !== "name");
  if (view.columns?.length) return view.columns.filter((k) => all.includes(k));
  return all.filter((k) => !view.hidden.includes(k));
}

// ---- Built-in views ---------------------------------------------------------------------------

const base = (db: DbKind): Omit<ViewConfig, "layout"> => ({
  db, groupBy: null, boardBy: null, filters: [], sorts: [], showDone: false, nest: true, hidden: [],
});

export type BuiltIn = { id: string; name: string; config: ViewConfig };

/** The tabs every database starts with. Saved views come after them. */
export function builtInViews(db: DbKind): BuiltIn[] {
  switch (db) {
    case "tasks":
      return [
        { id: "b-table", name: "All tasks", config: { ...base(db), layout: "table", groupBy: "department", sorts: [{ field: "due", dir: "asc" }], hidden: ["parent", "level", "createdAt", "doneAt"] } },
        { id: "b-list", name: "To-do list", config: { ...base(db), layout: "list", sorts: [{ field: "due", dir: "asc" }, { field: "priority", dir: "asc" }] } },
        { id: "b-board", name: "Board", config: { ...base(db), layout: "board", boardBy: "status" } },
        { id: "b-calendar", name: "Calendar", config: { ...base(db), layout: "calendar" } },
        { id: "b-timeline", name: "Timeline", config: { ...base(db), layout: "timeline" } },
      ];
    case "departments":
      return [
        { id: "b-table", name: "All departments", config: { ...base(db), layout: "table", sorts: [{ field: "open", dir: "desc" }] } },
        { id: "b-list", name: "List", config: { ...base(db), layout: "list" } },
        { id: "b-board", name: "Board", config: { ...base(db), layout: "board", boardBy: "status", showDone: true } },
        { id: "b-calendar", name: "Calendar", config: { ...base(db), layout: "calendar" } },
        { id: "b-timeline", name: "Timeline", config: { ...base(db), layout: "timeline" } },
      ];
    case "sprints":
      return [
        { id: "b-now", name: "Now", config: { ...base(db), layout: "now" } },
        { id: "b-timeline", name: "Timeline", config: { ...base(db), layout: "timeline", showDone: true } },
        { id: "b-table", name: "All sprints", config: { ...base(db), layout: "table", showDone: true, sorts: [{ field: "start", dir: "desc" }] } },
        { id: "b-calendar", name: "Calendar", config: { ...base(db), layout: "calendar" } },
      ];
    case "blocks":
      return [
        { id: "b-now", name: "Now", config: { ...base(db), layout: "now" } },
        { id: "b-timeline", name: "Timeline", config: { ...base(db), layout: "timeline", showDone: true } },
        { id: "b-table", name: "All blocks", config: { ...base(db), layout: "table", showDone: true, sorts: [{ field: "day", dir: "desc" }] } },
        { id: "b-calendar", name: "Calendar", config: { ...base(db), layout: "calendar" } },
      ];
  }
}
