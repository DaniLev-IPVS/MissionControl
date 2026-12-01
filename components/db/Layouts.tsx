"use client";

import { Fragment, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Archive, ArrowUpRight, Check, ChevronDown, ChevronRight, Clock, Lock, PanelRightOpen, Plus, RotateCcw, Trash2 } from "lucide-react";
import { createDbDepartment, createDbSprint, updateDbDepartment, updateDbSprint } from "@/app/db-actions";
import { deleteBlock } from "@/app/schedule-actions";
import { isDoneStatus } from "@/lib/config";
import { useNow } from "@/lib/hooks";
import { DEPARTMENT_COLORS, SPRINT_STATUSES, isClosedSprint, type DbBlock, type DbKind, type DbSprint, type DbTask, type DbTaskPatch } from "@/lib/db-types";
import { BlockPlanCard } from "../BlockPlan";
import { cx, DueBadge, LevelBadge, PriorityPill, useMC } from "../ui";
import { DateCell, EditableText, Pill, PickerCell, Popover } from "./cells";
import { useDb } from "./DatabaseView";
import { COLOR_HEX } from "./query";
import {
  BLOCK_STATE,
  COLUMNS,
  NONE,
  SPRINT_COLOR,
  blockRows,
  columnOf,
  fmtMin,
  groupRows,
  isPastRow,
  nameOf,
  type AnyRow,
  type BlockRow,
  type Column,
  type Ctx,
  type DeptRow,
  type Group,
  type SprintRow,
} from "./schema";
import { PICK_HINT, pickProps, saveOnPick, useRowPicker } from "./selection";
import { TaskTable } from "./TaskTable";

// ---- Cells shared by every record table -------------------------------------------------------

function ValueCell<R>({ col, row, ctx }: { col: Column<R>; row: R; ctx: Ctx }) {
  if (col.type === "number") {
    const n = col.num?.(row, ctx) ?? null;
    if (col.key === "progress" && n !== null)
      return (
        <div className="flex items-center gap-2">
          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-white/8">
            <div className="h-full rounded-full bg-success" style={{ width: `${n}%` }} />
          </div>
          <span className="text-[11.5px] tabular-nums text-ink-3">{n}%</span>
        </div>
      );
    return <span className={cx("tabular-nums", n ? "text-ink" : "text-ink-3")}>{n === null ? "–" : n === 0 && col.fmt ? "–" : (col.fmt?.(n) ?? n)}</span>;
  }
  if (col.type === "date") {
    const d = col.date?.(row, ctx);
    return <span className="text-[12.5px] text-ink-2">{d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "–"}</span>;
  }
  if (col.type === "text") return <span className="truncate text-ink-2">{col.text?.(row, ctx) || "–"}</span>;
  const keys = col.keys?.(row, ctx) ?? [];
  const opts = col.options?.(ctx) ?? [];
  if (!keys.length) return <span className="text-ink-3/60">–</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {keys.slice(0, 4).map((k) => {
        const o = opts.find((x) => x.value === k);
        return <Pill key={k} label={o?.label ?? k} color={o?.color ?? "gray"} />;
      })}
      {keys.length > 4 && <span className="text-[11px] text-ink-3">+{keys.length - 4}</span>}
    </div>
  );
}

/** The tasks a department or sprint holds, or the tasks planned inside a block. */
function relatedTasks(kind: DbKind, row: AnyRow, ctx: Ctx): DbTask[] {
  if (kind === "departments") return ctx.data.tasks.filter((t) => t.departmentIds.includes((row as DeptRow).id));
  if (kind === "sprints") return ctx.data.tasks.filter((t) => t.sprintId === (row as SprintRow).id);
  return [];
}

// ---- Record table (Departments, Sprints, Blocks) ------------------------------------------------

export function RecordTable({ kind, groups, grouped, columns }: { kind: DbKind; groups: Group<AnyRow>[]; grouped: boolean; columns: string[] }) {
  const db = useDb();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const cols = columns.map((k) => COLUMNS[kind].find((c) => c.key === k)).filter((c): c is Column<AnyRow> => !!c);
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const span = cols.length + 2;

  return (
    <div className="overflow-x-auto rounded-2xl glass scroll-thin">
      <table className="w-full min-w-[900px] border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-white/8 text-left text-[11.5px] font-semibold uppercase tracking-wide text-ink-3">
            <th className="min-w-64 px-3 py-2">{COLUMNS[kind][0].label}</th>
            {cols.map((c) => <th key={c.key} className="px-2 py-2">{c.label}</th>)}
            <th className="w-32 px-2 py-2" />
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.key}>
            {grouped && (
              <tr className="border-b border-white/6">
                <td colSpan={span} className="px-3 pb-1.5 pt-4">
                  <span className="inline-flex items-center gap-2 text-[13px] font-semibold">
                    {g.empty ? <span className="text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
                    <span className="text-xs font-normal text-ink-3">{g.rows.length}</span>
                  </span>
                </td>
              </tr>
            )}
            {g.rows.map((r) => {
              const id = (r as { id: string }).id;
              const past = isPastRow(kind, r);
              const expanded = open.has(id);
              return (
                <Fragment key={`${g.key}-${id}`}>
                  <tr className={cx("group border-b border-white/5 hover:bg-white/[0.03]", past && "opacity-60")}>
                    <td className="px-2 py-1">
                      <div className="flex items-center gap-1">
                        <button type="button" aria-label={expanded ? "Hide tasks" : "Show tasks"} onClick={() => toggle(id)} className="rounded p-1 text-ink-3 hover:bg-white/8">
                          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                        </button>
                        <RecordName kind={kind} row={r} />
                      </div>
                    </td>
                    {cols.map((c) => (
                      <td key={c.key} className="px-2 py-1 align-middle">
                        <RecordCell kind={kind} col={c} row={r} />
                      </td>
                    ))}
                    <td className="px-2 py-1">
                      <RecordActions kind={kind} row={r} />
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="border-b border-white/5 bg-black/20">
                      <td colSpan={span} className="px-3 py-3">
                        <Related kind={kind} row={r} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        ))}
      </table>
      {!groups.some((g) => g.rows.length) && <p className="p-6 text-center text-sm text-ink-3">Nothing matches this view.</p>}
      {!db.readOnly && <NewRecord kind={kind} />}
    </div>
  );
}

function RecordName({ kind, row }: { kind: DbKind; row: AnyRow }) {
  const { act, readOnly } = useDb();
  const name = nameOf(kind, row);
  if (kind === "blocks") {
    const b = row as BlockRow;
    return (
      <span className="min-w-0 truncate px-1.5 font-medium">
        {name}
        <span className="ml-2 text-xs font-normal text-ink-3">{fmtRange(b.start, b.end)}</span>
      </span>
    );
  }
  const locked = readOnly || (kind === "sprints" && isClosedSprint(row as SprintRow));
  if (locked)
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5 truncate px-1.5 font-medium">
        {kind === "sprints" && isClosedSprint(row as SprintRow) && <Lock className="size-3 shrink-0 text-ink-3" aria-label="Ended" />}
        {name}
      </span>
    );
  const id = (row as { id: string }).id;
  return (
    <div className="min-w-0 flex-1">
      <EditableText label="Name" value={name} className="font-medium" onSave={(v) => v && act(kind === "departments" ? updateDbDepartment(id, { name: v }) : updateDbSprint(id, { name: v }))} />
    </div>
  );
}

/** Editable where it makes sense: a department's color and status, a coming sprint's status and dates. */
function RecordCell({ kind, col, row }: { kind: DbKind; col: Column<AnyRow>; row: AnyRow }) {
  const { act, readOnly, ctx } = useDb();
  if (!readOnly && kind === "departments" && col.key === "color") {
    const d = row as DeptRow;
    return <ColorPicker color={d.color} onChange={(c) => act(updateDbDepartment(d.id, { color: c }))} />;
  }
  if (!readOnly && kind === "departments" && col.key === "status") {
    const d = row as DeptRow;
    const st = d.archived ? "Archived" : "Active";
    return (
      <div className="w-28">
        <PickerCell label="Department status" allowEmpty={false} display={<Pill label={st} color={d.archived ? "gray" : "green"} />} selected={[st]}
          options={[{ value: "Active", label: "Active", color: "green" }, { value: "Archived", label: "Archived", color: "gray" }]}
          onChange={(v) => v[0] && act(updateDbDepartment(d.id, { archived: v[0] === "Archived" }))} />
      </div>
    );
  }
  if (!readOnly && kind === "sprints") {
    const s = row as SprintRow;
    const closed = isClosedSprint(s);
    if (col.key === "status")
      return (
        <div className="w-28">
          <PickerCell label="Sprint status" allowEmpty={false} display={<Pill label={s.status} color={SPRINT_COLOR[s.status]} />} selected={[s.status]}
            options={SPRINT_STATUSES.map((st) => ({ value: st, label: st, color: SPRINT_COLOR[st] }))} onChange={(v) => v[0] && act(updateDbSprint(s.id, { status: v[0] }))} />
        </div>
      );
    if ((col.key === "start" || col.key === "end") && !closed)
      return (
        <input
          type="date"
          aria-label={col.label}
          value={(col.key === "start" ? s.startDate : s.endDate) ?? ""}
          onChange={(e) => act(updateDbSprint(s.id, col.key === "start" ? { startDate: e.target.value || null } : { endDate: e.target.value || null }))}
          className="rounded bg-transparent px-1 text-[12.5px] text-ink-2 [color-scheme:dark] hover:bg-white/6"
        />
      );
    if (col.key === "goal")
      return (
        <div className="min-w-48">
          <EditableText label="Sprint goal" value={s.goal} placeholder="Add a goal" className="text-[12.5px]" onSave={(v) => act(updateDbSprint(s.id, { goal: v }))} />
        </div>
      );
  }
  return <ValueCell col={col} row={row} ctx={ctx} />;
}

function RecordActions({ kind, row }: { kind: DbKind; row: AnyRow }) {
  const { act, readOnly, navigate } = useDb();
  const id = (row as { id: string }).id;
  return (
    <div className="flex items-center justify-end gap-1">
      {kind !== "blocks" && (
        <button type="button" onClick={() => navigate("tasks", { field: kind === "departments" ? "department" : "sprint", op: "is", values: [id] })} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs text-primary-hi hover:bg-white/8">
          Tasks <ArrowUpRight className="size-3" />
        </button>
      )}
      {!readOnly && kind === "departments" && (
        <button type="button" aria-label={(row as DeptRow).archived ? "Restore" : "Archive"} title={(row as DeptRow).archived ? "Restore" : "Archive"} onClick={() => act(updateDbDepartment(id, { archived: !(row as DeptRow).archived }))} className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-ink">
          {(row as DeptRow).archived ? <RotateCcw className="size-3.5" /> : <Archive className="size-3.5" />}
        </button>
      )}
      {kind === "blocks" &&
        ((row as BlockRow).state === "done" ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-ink-3"><Lock className="size-3" /> Closed</span>
        ) : (
          <button type="button" aria-label="Delete block" onClick={() => confirm("Delete this block? Its tasks go back to free time.") && act(deleteBlock(id))} className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-danger-hi">
            <Trash2 className="size-3.5" />
          </button>
        ))}
    </div>
  );
}

function Related({ kind, row }: { kind: DbKind; row: AnyRow }) {
  const { ctx } = useDb();
  const mc = useMC();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  if (kind === "blocks") {
    const b = row as BlockRow;
    if (!b.slots.length) return <p className="text-[13px] text-ink-3">Nothing planned inside this block yet. Plan the calendar to fill it.</p>;
    return (
      <ul className="space-y-1">
        {b.slots.map((s, i) => {
          const name = ctx.taskById.get(s.taskId)?.name ?? mc.taskById(s.taskId)?.name ?? "(a finished or hidden task)";
          return (
            <li key={`${s.taskId}-${i}`} className="flex items-center gap-3 text-[13px]">
              <span className="w-28 shrink-0 font-mono text-[11.5px] text-ink-3">{fmtRange(s.start, s.end)}</span>
              <span className="truncate">{name}</span>
            </li>
          );
        })}
      </ul>
    );
  }
  const tasks = relatedTasks(kind, row, ctx);
  if (!tasks.length) return <p className="text-[13px] text-ink-3">No tasks yet.</p>;
  const groups = groupRows(tasks, columnOf("tasks", "status"), ctx);
  return (
    <TaskTable rows={tasks} groups={groups} groupBy="status" hidden={[kind === "departments" ? "department" : "sprint", "parent", "level", "createdAt", "doneAt"]} selected={selected} setSelected={setSelected} allOpen />
  );
}

function NewRecord({ kind }: { kind: DbKind }) {
  const { act, data } = useDb();
  const [name, setName] = useState("");
  if (kind === "departments")
    return (
      <form
        className="flex items-center gap-2 border-t border-white/6 px-3 py-2"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return;
          await act(createDbDepartment(name.trim(), "gray"));
          setName("");
        }}
      >
        <Plus className="size-3.5 text-ink-3" />
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New department or company, Enter to add" className="w-full bg-transparent text-[13px] outline-none placeholder:text-ink-3" />
      </form>
    );
  if (kind === "sprints") {
    const last = [...data.sprints].sort((a, b) => (b.endDate ?? "").localeCompare(a.endDate ?? ""))[0];
    const start = last?.endDate ? addDays(last.endDate, 1) : new Date().toISOString().slice(0, 10);
    const n = Math.max(0, ...data.sprints.map((s) => s.number ?? 0)) + 1;
    return (
      <button
        type="button"
        onClick={() => act(createDbSprint({ name: `Sprint ${n}`, startDate: start, endDate: addDays(start, data.sprintSettings.lengthDays - 1), status: "Future" }))}
        className="flex w-full items-center gap-2 border-t border-white/6 px-3 py-2 text-left text-[13px] text-ink-3 hover:text-ink"
      >
        <Plus className="size-3.5" /> Add the next sprint ({start} onward)
      </button>
    );
  }
  return null;
}

function ColorPicker({ color, onChange }: { color: string; onChange: (c: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-44"
      anchor={
        <button type="button" onClick={() => setOpen((o) => !o)} className="rounded-md px-1 py-1 hover:bg-white/6">
          <Pill label={color} color={color} />
        </button>
      }
    >
      <div className="grid grid-cols-3 gap-1">
        {DEPARTMENT_COLORS.map((c) => (
          <button key={c} type="button" aria-label={c} onClick={() => { onChange(c); setOpen(false); }} className="rounded-lg p-1.5 hover:bg-white/8">
            <span className="block h-4 rounded" style={{ background: COLOR_HEX[c] }} />
          </button>
        ))}
      </div>
    </Popover>
  );
}

// ---- Lists ------------------------------------------------------------------------------------

/** Tasks as a straight to-do list: tick it off, see when it's due and where it belongs. */
export function TaskList({ groups, grouped, selected, setSelected }: { groups: Group<DbTask>[]; grouped: boolean; selected: Set<string>; setSelected: Dispatch<SetStateAction<Set<string>>> }) {
  const db = useDb();
  const { ctx } = db;
  // Pick rows like the table: click, Shift for a range, Cmd with everything under it (./selection).
  const flat = useMemo(() => groups.flatMap((g) => g.rows.map((t) => t.id)), [groups]);
  const pickRow = useRowPicker({ tasks: db.data.tasks, flat, shownIds: flat, selected, setSelected });
  const starts = groups.reduce<number[]>((a, g, i) => [...a, i ? a[i - 1] + groups[i - 1].rows.length : 0], []);
  const group = selected.size > 1 ? [...selected] : null;
  const [name, setName] = useState("");
  const add = async (defaults: Partial<DbTask>) => {
    const n = name.trim();
    if (!n) return;
    setName("");
    await db.createTasks([{ tempId: `tmp-${Date.now()}`, name: n, level: "task", status: defaults.status, priority: defaults.priority, departmentIds: defaults.departmentIds, sprintId: defaults.sprintId === undefined ? db.currentSprintId : defaults.sprintId }]);
  };
  return (
    <div className="space-y-3">
      {!db.readOnly && (
        <form className="flex items-center gap-2 rounded-2xl px-3 py-2 glass" onSubmit={(e) => { e.preventDefault(); add({}); }}>
          <Plus className="size-4 text-ink-3" />
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Add a task, Enter to save" className="w-full bg-transparent text-sm outline-none placeholder:text-ink-3" />
        </form>
      )}
      {groups.map((g, gi) => (
        <section key={g.key} className="overflow-hidden rounded-2xl glass">
          {grouped && (
            <header className="flex items-center gap-2 border-b border-white/6 px-3 py-2">
              {g.empty ? <span className="text-[13px] font-semibold text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
              <span className="text-xs text-ink-3">{g.rows.length}</span>
            </header>
          )}
          <ul>
            {g.rows.map((t, i) => {
              const done = isDoneStatus(t.status);
              const on = selected.has(t.id);
              const onPick = (shift: boolean, deep: boolean) => pickRow(t.id, starts[gi] + i, shift, deep);
              const save = (patch: DbTaskPatch) => saveOnPick(db, t, group && on ? group : null, patch);
              return (
                <li
                  key={`${g.key}-${t.id}`}
                  data-task-id={t.id}
                  {...pickProps(onPick)}
                  className={cx("group flex items-center gap-3 border-b border-white/5 px-3 py-2 last:border-0", on && "bg-primary/10 shadow-[inset_2px_0_0_rgb(96_140_255)]")}
                >
                  {!db.readOnly && (
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={on}
                      aria-label={on ? `Unselect ${t.name}` : `Select ${t.name}`}
                      title={PICK_HINT}
                      onClick={() => onPick(false, false)}
                      className={cx(
                        "-mr-1 grid size-4 shrink-0 place-items-center rounded-[5px] ring-1 transition",
                        on ? "bg-primary text-white ring-primary" : "ring-primary/50 hover:ring-primary",
                        !on && selected.size === 0 && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
                      )}
                    >
                      {on && <Check className="size-3" strokeWidth={3} />}
                    </button>
                  )}
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={done}
                    aria-label={done ? `Mark ${t.name} not done` : `Mark ${t.name} done`}
                    disabled={db.readOnly}
                    onClick={() => save({ status: done ? "To Start" : "Done" })}
                    className={cx("grid size-5 shrink-0 place-items-center rounded-full ring-1", done ? "bg-success text-[#04210f] ring-success" : "ring-white/25 hover:ring-success/70")}
                  >
                    {done && <Check className="size-3" strokeWidth={3} />}
                  </button>
                  <div className={cx("flex min-w-0 flex-1 items-center gap-2 text-sm", done && "text-ink-3 line-through")}>
                    <div className="min-w-0 flex-1">
                      {db.readOnly ? <span className="truncate">{t.name}</span> : <EditableText label="Name" value={t.name} onSave={(v) => v && db.patchTasks([{ id: t.id, patch: { name: v } }])} />}
                    </div>
                    {t.parentId && ctx.taskById.get(t.parentId) && <span className="hidden shrink-0 truncate text-xs text-ink-3 md:inline">↳ {ctx.taskById.get(t.parentId)!.name}</span>}
                  </div>
                  <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
                    {t.departmentIds.slice(0, 2).map((d) => { const dep = ctx.deptById.get(d); return dep ? <Pill key={d} label={dep.name} color={dep.color} /> : null; })}
                    <PriorityPill p={t.priority} />
                    {t.estMin !== null && <span className="text-[11px] text-ink-3">{fmtMin(t.estMin)}</span>}
                    {db.readOnly ? <DueBadge due={t.due?.slice(0, 10) ?? null} today={ctx.today} /> : (
                      <div className="w-32"><DateCell label="Due date" value={t.due} overdue={!done && !!t.due && t.due.slice(0, 10) < ctx.today} onChange={(v) => save({ due: v })} /></div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {!g.rows.length && <p className="px-3 py-4 text-sm text-ink-3">Nothing here.</p>}
        </section>
      ))}
    </div>
  );
}

/** Departments, sprints or blocks as a compact list. */
export function RecordList({ kind, groups, grouped }: { kind: DbKind; groups: Group<AnyRow>[]; grouped: boolean }) {
  const { navigate } = useDb();
  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <section key={g.key} className="overflow-hidden rounded-2xl glass">
          {grouped && (
            <header className="flex items-center gap-2 border-b border-white/6 px-3 py-2">
              {g.empty ? <span className="text-[13px] font-semibold text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
              <span className="text-xs text-ink-3">{g.rows.length}</span>
            </header>
          )}
          <ul>
            {g.rows.map((r) => {
              const id = (r as { id: string }).id;
              return (
                <li key={`${g.key}-${id}`} className={cx("flex items-center gap-3 border-b border-white/5 px-3 py-2.5 last:border-0", isPastRow(kind, r) && "opacity-60")}>
                  {kind === "departments" && <span className="size-2.5 shrink-0 rounded-full" style={{ background: COLOR_HEX[(r as DeptRow).color] ?? COLOR_HEX.gray }} />}
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{nameOf(kind, r)}</span>
                  <span className="shrink-0 text-xs text-ink-3">{summary(kind, r)}</span>
                  {kind !== "blocks" && (
                    <button type="button" onClick={() => navigate("tasks", { field: kind === "departments" ? "department" : "sprint", op: "is", values: [id] })} className="shrink-0 rounded-full p-1 text-primary-hi hover:bg-white/8" aria-label="Open its tasks">
                      <ArrowUpRight className="size-3.5" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function summary(kind: DbKind, r: AnyRow) {
  if (kind === "departments") {
    const d = r as DeptRow;
    return `${d.open} open${d.overdue ? ` · ${d.overdue} overdue` : ""}${d.left ? ` · ${fmtMin(d.left)} left` : ""}`;
  }
  if (kind === "sprints") {
    const s = r as SprintRow;
    return `${s.startDate ?? "?"} → ${s.endDate ?? "?"} · ${s.done}/${s.total} done`;
  }
  const b = r as BlockRow;
  return `${fmtRange(b.start, b.end)} · ${b.planned} task${b.planned === 1 ? "" : "s"}`;
}

// ---- Board ------------------------------------------------------------------------------------

/** One column per value of a field. Drag a card to another column to change that value. */
export function BoardLayout({ kind, rows, by }: { kind: DbKind; rows: AnyRow[]; by: string | null }) {
  const db = useDb();
  const { ctx } = db;
  const col = columnOf(kind, by) ?? columnOf(kind, "status");
  const groups = useMemo(() => groupRows(rows, col, ctx, col?.type === "select"), [rows, col, ctx]);
  const [over, setOver] = useState<string | null>(null);

  const move = (id: string, from: string, to: string) => {
    if (from === to || db.readOnly || !col) return;
    const target = to === NONE ? null : to;
    if (kind === "tasks") {
      const t = ctx.taskById.get(id);
      if (!t) return;
      if (col.key === "priority" && t.level !== "task") return db.flash("Only tasks have a priority.");
      if (col.key === "sprint" && target && isClosedSprint(ctx.sprintById.get(target) ?? ({ status: "Future" } as DbSprint))) return db.flash("That sprint has ended; tasks can't be added to it.");
      const patch =
        col.key === "status" ? (target ? { status: target } : null)
        : col.key === "priority" ? { priority: target }
        : col.key === "level" ? { level: target as DbTask["level"] }
        : col.key === "sprint" ? { sprintId: target }
        : col.key === "parent" ? { parentId: target }
        : col.key === "department" ? { departmentIds: [...new Set([...t.departmentIds.filter((d) => d !== from), ...(target ? [target] : [])])] }
        : null;
      if (patch) db.patchTasks([{ id, patch }]);
      return;
    }
    if (kind === "departments" && col.key === "status") return db.act(updateDbDepartment(id, { archived: target === "Archived" }));
    if (kind === "departments" && col.key === "color" && target) return db.act(updateDbDepartment(id, { color: target }));
    if (kind === "sprints" && col.key === "status" && target) return db.act(updateDbSprint(id, { status: target }));
    db.flash(`${col.label} is worked out from the tasks, so it can't be changed by dragging.`);
  };

  return (
    <div className="flex gap-3 overflow-x-auto pb-2 scroll-thin">
      {groups.map((g) => (
        <section
          key={g.key}
          onDragOver={(e) => { e.preventDefault(); setOver(g.key); }}
          onDragLeave={() => setOver((o) => (o === g.key ? null : o))}
          onDrop={(e) => {
            e.preventDefault();
            setOver(null);
            const [id, from] = e.dataTransfer.getData("text/plain").split("|");
            if (id) move(id, from, g.key);
          }}
          className={cx("flex w-72 shrink-0 flex-col gap-2 rounded-2xl p-2 glass transition-colors", over === g.key && "ring-2 ring-primary/50")}
        >
          <header className="flex items-center gap-2 px-1 pt-1">
            {g.empty ? <span className="text-[13px] font-semibold text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
            <span className="text-xs text-ink-3">{g.rows.length}</span>
          </header>
          {g.rows.map((r) => {
            const id = (r as { id: string }).id;
            return (
              <article
                key={`${g.key}-${id}`}
                data-task-id={kind === "tasks" ? id : undefined}
                draggable={!db.readOnly}
                onDragStart={(e) => e.dataTransfer.setData("text/plain", `${id}|${g.key}`)}
                className={cx("cursor-grab space-y-1.5 rounded-xl bg-white/[0.05] p-2.5 ring-1 ring-white/8 hover:bg-white/[0.08] active:cursor-grabbing", isPastRow(kind, r) && "opacity-60")}
              >
                <p className="text-[13px] font-medium leading-snug">{nameOf(kind, r)}</p>
                {kind === "tasks" ? (
                  <div className="flex flex-wrap items-center gap-1">
                    <LevelBadge level={(r as DbTask).level} />
                    <PriorityPill p={(r as DbTask).priority} />
                    {(r as DbTask).estMin !== null && <span className="text-[11px] text-ink-3">{fmtMin((r as DbTask).estMin!)}</span>}
                    <DueBadge due={(r as DbTask).due?.slice(0, 10) ?? null} today={ctx.today} />
                  </div>
                ) : (
                  <p className="text-[11.5px] text-ink-3">{summary(kind, r)}</p>
                )}
              </article>
            );
          })}
        </section>
      ))}
    </div>
  );
}

// ---- Timeline -----------------------------------------------------------------------------------

const DAY = 86400000;
const dayMs = (d: string) => Date.parse(`${d}T12:00:00`);
function addDays(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
function fmtRange(a: string, b: string) {
  const sameDay = new Date(a).toDateString() === new Date(b).toDateString();
  const day = new Date(a).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return sameDay ? `${day} · ${fmtTime(a)}–${fmtTime(b)}` : `${day} ${fmtTime(a)} → ${new Date(b).toLocaleString()}`;
}

/** Bars on a time axis with a line for today. Sprints back to back; departments span their open work; blocks by day. */
export function PeriodTimeline({ kind, rows }: { kind: DbKind; rows: AnyRow[] }) {
  const { ctx } = useDb();
  if (kind === "blocks") return <BlockDays rows={rows as BlockRow[]} />;

  const spans = rows
    .map((r) => {
      if (kind === "sprints") {
        const s = r as SprintRow;
        return s.startDate && s.endDate ? { r, start: s.startDate, end: s.endDate, color: SPRINT_COLOR[s.status], fill: s.progress, label: `${s.done}/${s.total} done` } : null;
      }
      const d = r as DeptRow;
      const open = ctx.data.tasks.filter((t) => t.departmentIds.includes(d.id) && !isDoneStatus(t.status));
      if (!open.length) return null;
      const starts = open.map((t) => t.createdAt.slice(0, 10));
      const ends = open.map((t) => t.due?.slice(0, 10) ?? addDays(ctx.today, 7));
      return { r, start: starts.sort()[0], end: ends.sort().reverse()[0], color: d.color, fill: d.progress, label: `${d.open} open` };
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => a.start.localeCompare(b.start));

  if (!spans.length) return <p className="rounded-2xl p-6 text-center text-sm text-ink-3 glass">Nothing with dates to show yet.</p>;
  const from = addDays([...spans.map((s) => s.start), ctx.today].sort()[0], -3);
  const to = addDays([...spans.map((s) => s.end), ctx.today].sort().reverse()[0], 3);
  const days = Math.max(14, Math.round((dayMs(to) - dayMs(from)) / DAY) + 1);
  const PX = kind === "sprints" ? 14 : 10;
  const width = days * PX;
  const x = (d: string) => Math.round(((dayMs(d) - dayMs(from)) / DAY) * PX);
  const months: { label: string; left: number }[] = [];
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    // A month starts here (or the axis does); skip a label that would sit on top of the last one.
    if ((d.endsWith("-01") || i === 0) && (!months.length || i * PX - months[months.length - 1].left > 56))
      months.push({ label: new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", year: "2-digit" }), left: i * PX });
  }

  return (
    <div className="overflow-x-auto rounded-2xl glass scroll-thin">
      <div className="relative min-w-full" style={{ width: width + 240 }}>
        <div className="sticky top-0 flex border-b border-white/8 text-[11px] text-ink-3">
          <div className="sticky left-0 z-10 w-60 shrink-0 bg-[#0c0e16]/90 px-3 py-2 font-semibold uppercase tracking-wide">{COLUMNS[kind][0].label}</div>
          <div className="relative h-8" style={{ width }}>
            {months.map((m) => <span key={m.left} className="absolute top-2 border-l border-white/10 pl-1" style={{ left: m.left }}>{m.label}</span>)}
          </div>
        </div>
        <div className="relative">
          <div className="pointer-events-none absolute bottom-0 top-0 z-[1] w-px bg-danger-hi/70" style={{ left: 240 + x(ctx.today) }} title="Today" />
          {spans.map((s) => {
            const past = isPastRow(kind, s.r);
            const left = x(s.start);
            const w = Math.max(PX, x(addDays(s.end, 1)) - left);
            return (
              <div key={(s.r as { id: string }).id} className="flex items-center border-b border-white/5 hover:bg-white/[0.03]">
                <div className="sticky left-0 z-10 flex w-60 shrink-0 items-center gap-1.5 truncate bg-[#0c0e16]/90 px-3 py-2 text-[13px]">
                  {past && kind === "sprints" && <Lock className="size-3 shrink-0 text-ink-3" />}
                  <span className={cx("truncate", past && "text-ink-3")}>{nameOf(kind, s.r)}</span>
                </div>
                <div className="relative h-9" style={{ width }}>
                  <div
                    className={cx("absolute top-1.5 flex h-6 items-center overflow-hidden rounded-md px-2 text-[11px] font-medium text-ink", past && "opacity-50")}
                    style={{ left, width: w, background: `${COLOR_HEX[s.color] ?? COLOR_HEX.gray}33`, boxShadow: `inset 0 0 0 1px ${COLOR_HEX[s.color] ?? COLOR_HEX.gray}66` }}
                    title={`${s.start} → ${s.end}`}
                  >
                    <span className="absolute inset-y-0 left-0" style={{ width: `${s.fill}%`, background: `${COLOR_HEX[s.color] ?? COLOR_HEX.gray}40` }} />
                    <span className="relative truncate">{s.label}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Blocks laid out by day across the working hours, newest day first. */
function BlockDays({ rows }: { rows: BlockRow[] }) {
  const byDay = new Map<string, BlockRow[]>();
  for (const b of rows) byDay.set(b.day, [...(byDay.get(b.day) ?? []), b]);
  const days = [...byDay.keys()].sort().reverse();
  if (!days.length) return <p className="rounded-2xl p-6 text-center text-sm text-ink-3 glass">No blocks yet. Open the calendar beside this view and add one.</p>;
  const H0 = 6, H1 = 22;
  const pos = (iso: string) => {
    const d = new Date(iso);
    const h = d.getHours() + d.getMinutes() / 60;
    return Math.min(100, Math.max(0, ((h - H0) / (H1 - H0)) * 100));
  };
  return (
    <div className="space-y-1 rounded-2xl p-3 glass">
      <div className="ml-28 flex justify-between pb-1 text-[10.5px] text-ink-3">
        {[6, 9, 12, 15, 18, 21].map((h) => <span key={h}>{h <= 12 ? `${h} AM`.replace("12 AM", "12 PM") : `${h - 12} PM`}</span>)}
      </div>
      {days.map((d) => (
        <div key={d} className="flex items-center gap-3">
          <span className="w-25 shrink-0 text-[12px] text-ink-2">{new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</span>
          <div className="relative h-8 flex-1 rounded-lg bg-white/[0.03]">
            {byDay.get(d)!.map((b) => (
              <div
                key={b.id}
                title={`${b.label || "Focus block"} · ${fmtRange(b.start, b.end)} · ${b.planned} task${b.planned === 1 ? "" : "s"}`}
                className={cx("absolute top-1 flex h-6 items-center gap-1 overflow-hidden rounded-md px-2 text-[11px] font-medium", b.state === "done" ? "bg-white/8 text-ink-3" : b.state === "now" ? "bg-primary/35 text-ink ring-1 ring-primary-hi" : "bg-level-project/25 text-ink")}
                style={{ left: `${pos(b.start)}%`, width: `${Math.max(3, pos(b.end) - pos(b.start))}%` }}
              >
                {b.state === "done" && <Lock className="size-2.5 shrink-0" />}
                <span className="truncate">{b.label || "Focus block"}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---- Blocks: Now --------------------------------------------------------------------------------

/** The block you're in (or the next one), with what's planned inside it. */
const KIND_PILL: Record<DbBlock["kind"], { label: string; color: string }> = {
  area: { label: "Area", color: "blue" },
  priority: { label: "High priority", color: "red" },
  unknown: { label: "Discovery", color: "orange" },
  known: { label: "Know-how", color: "yellow" },
  free: { label: "Free: anything goes", color: "gray" },
};

export function BlockNow({ onOpenCalendar }: { onOpenCalendar: () => void }) {
  const { ctx } = useDb();
  const mc = useMC();
  const nowMs = useNow();
  const rows = blockRows(ctx, nowMs);
  const now = rows.find((b) => b.state === "now");
  const next = rows.find((b) => b.state === "next");
  const later = rows.filter((b) => b.state === "later").slice(0, 6);
  const name = (id: string) => ctx.taskById.get(id)?.name ?? mc.taskById(id)?.name ?? "(a finished or hidden task)";

  const card = (b: BlockRow, big: boolean) => {
    const left = Math.max(0, Math.round((Date.parse(b.end) - nowMs) / 60000));
    const dept = b.departmentIds.map((d) => ctx.deptById.get(d)).filter(Boolean);
    return (
      <article className={cx("rounded-2xl glass", big ? "p-5" : "p-4")}>
        <div className="flex flex-wrap items-center gap-2">
          <Pill label={BLOCK_STATE[b.state].label} color={BLOCK_STATE[b.state].color} />
          <h3 className={cx("font-semibold", big ? "text-lg" : "text-sm")}>{b.label || "Focus block"}</h3>
          <span className="text-xs text-ink-3">{fmtRange(b.start, b.end)}</span>
          {b.state === "now" && <span className="inline-flex items-center gap-1 text-xs text-primary-hi"><Clock className="size-3" />{fmtMin(left)} left</span>}
        </div>
        {(dept.length > 0 || b.kind !== "area" || b.taskIds.length > 0) && (
          <div className="mt-2 flex flex-wrap gap-1">
            {b.kind !== "area" && <Pill label={KIND_PILL[b.kind].label} color={KIND_PILL[b.kind].color} />}
            {b.taskIds.map((id) => <Pill key={id} label={name(id)} color="purple" />)}
            {dept.map((d) => <Pill key={d!.id} label={d!.name} color={d!.color} />)}
          </div>
        )}
        <ul className="mt-3 space-y-1">
          {b.slots.length ? (
            b.slots.map((s, i) => (
              <li key={`${s.taskId}-${i}`} className="flex items-center gap-3 text-[13px]">
                <span className="w-40 shrink-0 whitespace-nowrap font-mono text-[11.5px] text-ink-3">{fmtTime(s.start)}–{fmtTime(s.end)}</span>
                <span className="truncate">{name(s.taskId)}</span>
              </li>
            ))
          ) : (
            <li className="text-[13px] text-ink-3">Nothing planned inside yet. Plan the calendar to fill it.</li>
          )}
        </ul>
      </article>
    );
  };

  return (
    <div className="space-y-4">
      <BlockPlanCard />
      {now ? card(now, true) : (
        <div className="rounded-2xl p-5 glass">
          <p className="text-sm font-semibold">You&apos;re not in a block right now.</p>
          <p className="mt-1 text-[13px] text-ink-3">Free time: the planner fills it with the most urgent work. Blocks keep time for one kind of work, like four hours of marketing.</p>
        </div>
      )}
      {next && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Next</h3>
          {card(next, false)}
        </section>
      )}
      {later.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Coming up</h3>
          <div className="grid gap-3 lg:grid-cols-2">{later.map((b) => <Fragment key={b.id}>{card(b, false)}</Fragment>)}</div>
        </section>
      )}
      <button type="button" onClick={onOpenCalendar} className="inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary-hi">
        <PanelRightOpen className="size-4" /> Add a block in the calendar
      </button>
      <p className="text-xs text-ink-3">Blocks that have ended are closed: their time is over, so a new block is made instead.</p>
    </div>
  );
}
