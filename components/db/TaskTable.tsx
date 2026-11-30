"use client";

import { useEffect, useMemo, useState, type Dispatch, type DragEvent, type MouseEvent, type SetStateAction } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, GripVertical, Plus } from "lucide-react";
import { CHILD_LEVEL, LEVELS, LEVEL_LABELS, PRIORITIES, isDoneStatus } from "@/lib/config";
import { isClosedSprint, type DbTask, type DbTaskPatch } from "@/lib/db-types";
import { lengthOf } from "@/lib/length";
import { cx, LevelBadge, PriorityPill } from "../ui";
import { DateCell, EditableText, LengthCell, Pill, PickerCell, StatusPill, type Option } from "./cells";
import { useDb } from "./DatabaseView";
import { buildTree, fmtLength, groupDefaults, isBucket, isEmptyGroup, treeHue, type TreeItem, type TreeRow } from "./query";
import { statusOptions, type Group } from "./schema";

type DbField = "name" | "status" | "department" | "sprint" | "priority" | "level" | "start" | "due" | "estMin" | "parent" | "createdAt" | "doneAt";

const COLUMNS: { field: DbField; width: string }[] = [
  { field: "status", width: "w-36" },
  { field: "department", width: "w-52" },
  { field: "sprint", width: "w-32" },
  { field: "priority", width: "w-20" },
  { field: "level", width: "w-28" },
  { field: "start", width: "w-36" },
  { field: "due", width: "w-36" },
  { field: "estMin", width: "w-20" },
  { field: "parent", width: "w-48" },
  { field: "createdAt", width: "w-28" },
  { field: "doneAt", width: "w-28" },
];

const HEAD: Record<DbField, string> = {
  name: "Name", status: "Status", department: "Department", sprint: "Sprint", priority: "Priority", level: "Level",
  start: "Start", due: "Due", estMin: "Length", parent: "Parent", createdAt: "Created", doneAt: "Done at",
};

const OPEN_KEY = "mc.db.tasks.open";
const DEFAULT_ORDER: DbField[] = ["status", "department", "sprint", "priority", "level", "start", "due", "estMin", "parent", "createdAt", "doneAt"];

/**
 * The tasks table. `groups` come from the view's Group by (one group when it isn't grouped).
 * Rows nest project > mission > task; open a row to see its sub-items. `columns` is the ordered
 * list of columns to show (from the view's Columns menu).
 */
export function TaskTable({
  rows,
  groups: given,
  groupBy = null,
  nest = true,
  columns,
  hidden = [],
  selected,
  setSelected,
  remember = false,
  allOpen = false,
  manual = true,
}: {
  rows: DbTask[];
  groups?: Group<DbTask>[];
  groupBy?: string | null;
  nest?: boolean;
  columns?: string[];
  hidden?: string[];
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  /** Keep which rows are open between visits (the main table). */
  remember?: boolean;
  /** Start with every row open (small tables inside another database). */
  allOpen?: boolean;
  /** No sort is set: rows keep the order you drag them into. */
  manual?: boolean;
}) {
  const db = useDb();
  const { ctx } = db;
  const [drag, setDrag] = useState<{ id: string; group: string } | null>(null);
  const [hint, setHint] = useState<{ id: string; where: "before" | "after" | "inside" } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // One box per row: it picks the row (change several at once). Finishing is the Status column
  // (and the tick in the To-do list view).
  const [openRows, setOpenRows] = useState<Set<string> | "all">(allOpen ? "all" : new Set());
  useEffect(() => {
    if (!remember) return;
    const t = setTimeout(() => {
      try {
        const raw = localStorage.getItem(OPEN_KEY);
        if (raw) setOpenRows(raw === "all" ? "all" : new Set(JSON.parse(raw) as string[]));
      } catch {}
    }, 0);
    return () => clearTimeout(t);
  }, [remember]);
  const saveOpen = (next: Set<string> | "all") => {
    setOpenRows(next);
    if (remember) localStorage.setItem(OPEN_KEY, next === "all" ? "all" : JSON.stringify([...next]));
  };
  const isOpen = (id: string) => openRows === "all" || openRows.has(id);
  const toggleRow = (id: string) => {
    const base = openRows === "all" ? new Set(rows.map((r) => r.id)) : new Set(openRows);
    if (base.has(id)) base.delete(id);
    else base.add(id);
    saveOpen(base);
  };

  const groups = useMemo(() => given ?? [{ key: "all", label: "All", rows }], [given, rows]);
  const grouped = !!groupBy;
  const order = (columns ?? DEFAULT_ORDER.filter((k) => !hidden.includes(k))).filter((k): k is DbField => (DEFAULT_ORDER as string[]).includes(k));
  const cols = order.filter((k) => groupBy !== k).map((field) => COLUMNS.find((c) => c.field === field)!);
  const toggleGroup = (k: string) => setCollapsed((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const allIds = rows.map((r) => r.id);
  const allOn = allIds.length > 0 && allIds.every((id) => selected.has(id));
  const hasTree = nest && rows.some((r) => r.parentId && allIds.includes(r.parentId));

  // Each group's rows as drawn, and every drawn row in order (for Shift-click ranges).
  const layout = useMemo(() => {
    const flat: string[] = [];
    const out = groups.map((g) => {
      const ordered = manual ? [...g.rows].sort((a, b) => a.position - b.position) : g.rows;
      const list: TreeItem[] = nest ? buildTree(ordered, isOpen, g.key, ctx.taskById) : ordered.map((task) => ({ task, depth: 0, childCount: 0, hue: treeHue(task.parentId ?? task.id) }));
      // Where each row sits in `flat` (-1 for the warning rows and closed groups).
      const at = list.map((n) => (collapsed.has(g.key) || isBucket(n) ? -1 : flat.push(n.task.id) - 1));
      return { g, list, at };
    });
    return { groups: out, flat };
    // isOpen reads openRows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups, manual, nest, openRows, collapsed, ctx.taskById]);

  // Everything under a row that this view shows, at any depth, open or closed (Cmd-click takes it).
  const under = useMemo(() => {
    const kids = new Map<string, string[]>();
    for (const t of db.data.tasks) if (t.parentId) kids.set(t.parentId, [...(kids.get(t.parentId) ?? []), t.id]);
    const shown = new Set(allIds);
    return (id: string) => {
      const out: string[] = [];
      const seen = new Set([id]);
      const walk = (p: string) => {
        for (const k of kids.get(p) ?? []) {
          if (seen.has(k)) continue;
          seen.add(k);
          if (shown.has(k)) out.push(k);
          walk(k);
        }
      };
      walk(id);
      return out;
    };
  }, [db.data.tasks, allIds]);

  // Click: that row only. Shift: every row from the last one clicked. Cmd/Ctrl: the row with
  // everything under it. Cmd+Shift: the range, with everything under each row in it.
  const [anchor, setAnchor] = useState<string | null>(null);
  const pick = (id: string, idx: number, shift: boolean, deep: boolean) => {
    const { flat } = layout;
    let ids = [id];
    let on = !selected.has(id);
    const from = selected.size ? anchor : null; // after Clear, a Shift-click starts a new range here
    if (shift && from) {
      let a = -1;
      flat.forEach((x, i) => { if (x === from && (a < 0 || Math.abs(i - idx) < Math.abs(a - idx))) a = i; });
      if (a >= 0) {
        ids = flat.slice(Math.min(a, idx), Math.max(a, idx) + 1);
        // A range follows the row it starts from (ticked: tick them all; unticked: untick them all).
        on = selected.has(from) || !selected.has(id);
      }
    }
    if (deep) ids = [...ids, ...ids.flatMap(under)];
    setAnchor(id);
    setSelected((s) => {
      const x = new Set(s);
      for (const i of ids) if (on) x.add(i); else x.delete(i);
      return x;
    });
  };
  const group = selected.size > 1 ? [...selected] : null;

  // Drop a row next to another of the same level to put it there (it moves under that row's
  // parent too), or onto the item one level up to file it inside. Dropping into another group
  // takes that group's value, like the board.
  const dropWhere = (dragged: DbTask, target: DbTask, upper: boolean): "before" | "after" | "inside" | null => {
    if (dragged.id === target.id) return null;
    if (target.level && dragged.level && target.level === dragged.level) return upper ? "before" : "after";
    const want = dragged.level === "mission" ? "project" : dragged.level === "task" ? "mission" : null;
    if (want && target.level === want) return "inside";
    return null;
  };
  const move = (id: string, fromGroup: string, target: DbTask, where: "before" | "after" | "inside", toGroup: string) => {
    const dragged = ctx.taskById.get(id);
    if (!dragged) return;
    const patch: Parameters<typeof db.patchTasks>[0][number]["patch"] = {};
    const parentId = where === "inside" ? target.id : target.parentId;
    if (parentId !== dragged.parentId) {
      if (parentId === dragged.id) return;
      patch.parentId = parentId;
    }
    if (grouped && toGroup !== fromGroup) Object.assign(patch, groupDefaults(groupBy, toGroup));
    const changes: { id: string; patch: typeof patch }[] = [];
    if (manual) {
      // Siblings in their current order, with the dragged row taken out and put back in place.
      const sibs = db.data.tasks
        .filter((t) => t.id !== id && (parentId ? t.parentId === parentId : !t.parentId && t.level === dragged.level))
        .sort((a, b) => a.position - b.position);
      let at = where === "inside" ? sibs.length : sibs.findIndex((t) => t.id === target.id) + (where === "after" ? 1 : 0);
      if (at < 0) at = sibs.length;
      const prev = sibs[at - 1]?.position;
      const next = sibs[at]?.position;
      const pos = prev === undefined ? (next === undefined ? 0 : next - 1) : next === undefined ? prev + 1 : (prev + next) / 2;
      if ((prev !== undefined && pos <= prev) || (next !== undefined && pos >= next)) {
        // No room between the two (equal positions): number the family again, one apart.
        const order = [...sibs.slice(0, at), dragged, ...sibs.slice(at)];
        const base = Math.min(...order.map((t) => t.position));
        order.forEach((t, i) => {
          if (t.id === id) patch.position = base + i;
          else if (t.position !== base + i) changes.push({ id: t.id, patch: { position: base + i } });
        });
      } else patch.position = pos;
    } else if (!Object.keys(patch).length) {
      db.flash("This view is sorted. Clear the sort to put rows in your own order.");
      return;
    }
    if (Object.keys(patch).length) changes.unshift({ id, patch });
    if (changes.length) db.patchTasks(changes);
  };
  const dnd = (task: DbTask, group: string) => ({
    dragging: drag?.id === task.id,
    hint: hint?.id === task.id ? hint.where : null,
    onGrab: (e: DragEvent) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", task.id);
      const row = (e.currentTarget as HTMLElement).closest("tr");
      if (row) e.dataTransfer.setDragImage(row, 24, 14);
      setDrag({ id: task.id, group });
    },
    onEnd: () => {
      setDrag(null);
      setHint(null);
    },
    onOver: (e: DragEvent<HTMLTableRowElement>) => {
      const dragged = drag && ctx.taskById.get(drag.id);
      if (!dragged) return;
      const r = e.currentTarget.getBoundingClientRect();
      const where = dropWhere(dragged, task, e.clientY < r.top + r.height / 2);
      if (!where) {
        if (hint?.id === task.id) setHint(null);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (hint?.id !== task.id || hint.where !== where) setHint({ id: task.id, where });
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      if (drag && hint?.id === task.id) move(drag.id, drag.group, task, hint.where, group);
      setDrag(null);
      setHint(null);
    },
  });

  return (
    <div className="overflow-x-auto rounded-2xl glass scroll-thin">
      <table className="w-full min-w-[900px] border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-white/8 text-left text-[11.5px] font-semibold uppercase tracking-wide text-ink-3">
            <th className="w-12 px-1 py-2">
              <div className="flex items-center gap-0.5">
                <span className="w-3.5 shrink-0" />
                <Box checked={allOn} tone="select" label={allOn ? "Select none" : "Select all"} onClick={() => setSelected(allOn ? new Set() : new Set(allIds))} />
              </div>
            </th>
            <th className="min-w-80 px-2 py-2">
              <span className="inline-flex items-center gap-3">
                Name
                {hasTree && (
                  <span className="inline-flex gap-1 normal-case tracking-normal">
                    <button type="button" onClick={() => saveOpen("all")} className="rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-3 hover:bg-white/8 hover:text-ink">Open all</button>
                    <button type="button" onClick={() => saveOpen(new Set())} className="rounded px-1.5 py-0.5 text-[11px] font-medium text-ink-3 hover:bg-white/8 hover:text-ink">Close all</button>
                  </span>
                )}
              </span>
            </th>
            {cols.map((c) => (
              <th key={c.field} className={cx("px-2 py-2", c.width)}>{HEAD[c.field]}</th>
            ))}
          </tr>
        </thead>
        {layout.groups.map(({ g, list, at }) => {
          const open = !collapsed.has(g.key);
          const est = g.rows.reduce((a, t) => a + (isDoneStatus(t.status) ? 0 : (t.estMin ?? 0)), 0);
          return (
            <tbody key={g.key}>
              {grouped && (
                <tr className="border-b border-white/6">
                  <td colSpan={cols.length + 2} className="px-2 pb-1.5 pt-4">
                    <button type="button" onClick={() => toggleGroup(g.key)} className="inline-flex items-center gap-2 text-[13px] font-semibold">
                      {open ? <ChevronDown className="size-3.5 text-ink-3" /> : <ChevronRight className="size-3.5 text-ink-3" />}
                      {isEmptyGroup(g.key) ? <span className="text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
                      <span className="text-xs font-normal text-ink-3">{g.rows.length}{est ? ` · ${fmtLength(est)} left` : ""}</span>
                    </button>
                  </td>
                </tr>
              )}
              {open && list.map((n, i) => isBucket(n) ? (
                <tr key={n.key} className="border-b border-white/5 bg-warning/[0.04]">
                  <td />
                  <td colSpan={cols.length + 1} className="px-1 py-1">
                    <button type="button" onClick={() => toggleRow(n.key)} aria-expanded={isOpen(n.key)} className="inline-flex items-center gap-2 rounded-md px-1 py-0.5 text-[12.5px] font-semibold text-warning hover:bg-white/6">
                      {isOpen(n.key) ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      <AlertTriangle className="size-3.5" />
                      {n.label}
                      <span className="font-normal text-ink-3">
                        {n.count} · {n.bucket === "no-project" ? "a mission always sits under a project: pick one in its Parent" : "a task belongs under a mission: pick one in its Parent"}
                      </span>
                    </button>
                  </td>
                </tr>
              ) : (
                <Row
                  key={`${g.key}-${n.task.id}`}
                  node={n}
                  group={group && selected.has(n.task.id) ? group : null}
                  onPick={(shift, deep) => pick(n.task.id, at[i], shift, deep)}
                  open={isOpen(n.task.id)}
                  onToggle={() => toggleRow(n.task.id)}
                  onOpen={() => !isOpen(n.task.id) && toggleRow(n.task.id)}
                  cols={cols}
                  selected={selected.has(n.task.id)}
                  dnd={db.readOnly ? null : dnd(n.task, g.key)}
                />
              ))}
              {open && <NewRow colSpan={cols.length + 2} defaults={{ ...groupDefaults(groupBy, g.key), ...(nest && !groupDefaults(groupBy, g.key).parentId ? { level: "project" as const } : {}) }} />}
            </tbody>
          );
        })}
      </table>
      {!rows.length && <p className="p-6 text-center text-sm text-ink-3">No tasks match this view.</p>}
    </div>
  );
}

const ring = (hue: number, a = 1) => `hsl(${hue} 85% 65% / ${a})`;

/** The row's one box: a thin outline until it's ticked (green for done, blue for selected). */
function Box({ checked, tone, label, title, onClick, disabled }: { checked: boolean; tone: "done" | "select"; label: string; title?: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cx(
        "grid size-4 shrink-0 place-items-center rounded-[5px] ring-1 transition-colors disabled:opacity-40",
        checked
          ? tone === "done" ? "bg-success text-[#04210f] ring-success" : "bg-primary text-white ring-primary"
          : tone === "done" ? "ring-white/25 hover:ring-success/70" : "ring-primary/50 hover:ring-primary",
      )}
    >
      {checked && <Check className="size-3" strokeWidth={3} />}
    </button>
  );
}

/**
 * One edit, spread over several tasks. Departments move by difference (what was added or removed
 * on the edited row, so each task keeps its others); a new parent skips the tasks that can't go
 * under it (the parent itself and everything above it); a length skips projects and missions with
 * work under them (theirs is the sum of that work).
 */
export function spreadPatch(ids: string[], patch: DbTaskPatch, source: DbTask | null, tasks: DbTask[]) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const skip = new Set<string>();
  for (let cur = patch.parentId ?? null; cur && !skip.has(cur); cur = byId.get(cur)?.parentId ?? null) skip.add(cur);
  if ("estMin" in patch) for (const t of tasks) if (t.parentId) skip.add(t.parentId);
  const next = patch.departmentIds;
  const added = source && next ? next.filter((d) => !source.departmentIds.includes(d)) : null;
  const removed = source && next ? source.departmentIds.filter((d) => !next.includes(d)) : null;
  return ids
    .filter((id) => !skip.has(id))
    .map((id) => {
      if (!added || !removed) return { id, patch };
      const had = byId.get(id)?.departmentIds ?? [];
      return { id, patch: { ...patch, departmentIds: [...new Set([...had.filter((d) => !removed.includes(d)), ...added])] } };
    });
}

/** A Shift or Cmd/Ctrl click anywhere on a row selects instead of editing (not while typing in a field). */
function isPickClick(e: MouseEvent<HTMLElement>) {
  if (!(e.shiftKey || e.metaKey || e.ctrlKey)) return false;
  const t = e.target as HTMLElement;
  if (!e.currentTarget.contains(t)) return false; // a menu opened from this row (it lives in a portal)
  const typing = t === document.activeElement && (t.tagName === "TEXTAREA" || (t instanceof HTMLInputElement && t.type === "text"));
  return !typing;
}

type Dnd = {
  dragging: boolean;
  hint: "before" | "after" | "inside" | null;
  onGrab: (e: DragEvent) => void;
  onEnd: () => void;
  onOver: (e: DragEvent<HTMLTableRowElement>) => void;
  onDrop: (e: DragEvent) => void;
};

function Row({
  node, open, onToggle, onOpen, cols, selected, group, onPick, dnd,
}: {
  node: TreeRow;
  open: boolean;
  onToggle: () => void;
  onOpen: () => void;
  cols: { field: DbField; width: string }[];
  selected: boolean;
  /** Every selected task, when this row is one of several selected: an edit here changes them all. */
  group: string[] | null;
  onPick: (shift: boolean, deep: boolean) => void;
  dnd: Dnd | null;
}) {
  const { task, depth, childCount: shownKids, hue, context } = node;
  const db = useDb();
  const { data, lookup, readOnly } = db;
  const saveOne = (patch: DbTaskPatch) => !readOnly && db.patchTasks([{ id: task.id, patch }]);
  const save = (patch: DbTaskPatch) => {
    if (readOnly) return;
    if (!group) return saveOne(patch);
    const changes = spreadPatch(group, patch, task, data.tasks);
    if (!changes.length) return;
    db.patchTasks(changes);
    db.flash(`Changed ${changes.length} of ${group.length} selected${changes.length < group.length ? " (the rest can't take it)" : ""}.`);
  };
  const [adding, setAdding] = useState(false);
  const done = isDoneStatus(task.status);
  const today = new Date().toISOString().slice(0, 10);
  const childCount = useMemo(() => data.tasks.filter((t) => t.parentId === task.id).length, [data.tasks, task.id]);

  const deptOptions: Option[] = data.departments.filter((d) => !d.archived || task.departmentIds.includes(d.id)).map((d) => ({ value: d.id, label: d.name, color: d.color }));
  // Sprints run on a timeline: a sprint that has ended takes nothing new.
  const sprintOptions: Option[] = [...data.sprints]
    .sort((a, b) => (b.startDate ?? "").localeCompare(a.startDate ?? ""))
    .map((s) => ({ value: s.id, label: s.name, hint: isClosedSprint(s) ? `${s.status} · ended` : s.status, disabled: isClosedSprint(s) && s.id !== task.sprintId }));
  // A mission goes under a project, a task under a mission; a project has no parent.
  const parentLevel = task.level === "mission" ? "project" : task.level === "task" ? "mission" : null;
  const parentOptions: Option[] = parentLevel
    ? data.tasks
        .filter((t) => t.id !== task.id && t.level === parentLevel && !isDoneStatus(t.status))
        .map((t) => ({ value: t.id, label: t.name, hint: LEVEL_LABELS[parentLevel] }))
    : [];

  const cell = (field: DbField) => {
    switch (field) {
      case "status":
        return (
          <PickerCell label="Status" allowEmpty={false} display={<StatusPill status={task.status} />} selected={[task.status]}
            options={statusOptions()}
            onChange={(v) => v[0] && save({ status: v[0] })} />
        );
      case "department":
        return (
          <PickerCell label="Departments" multi width="w-72"
            display={task.departmentIds.length ? task.departmentIds.map((id) => { const d = lookup.departments.get(id); return d ? <Pill key={id} label={d.name} color={d.color} /> : null; }) : <span className="text-ink-3/60">Empty</span>}
            selected={task.departmentIds} options={deptOptions}
            onChange={(v) => save({ departmentIds: v })}
            onCreate={async (name) => { const id = await db.createDepartment(name); if (id) save({ departmentIds: [...task.departmentIds, id] }); }} />
        );
      case "sprint": {
        const s = task.sprintId ? lookup.sprints.get(task.sprintId) : null;
        return (
          <PickerCell label="Sprint" display={s ? <Pill label={s.name} color={s.status === "Current" ? "blue" : s.status === "Next" ? "purple" : "gray"} /> : <span className="text-ink-3/60">Empty</span>}
            selected={task.sprintId ? [task.sprintId] : []} options={sprintOptions} onChange={(v) => save({ sprintId: v[0] ?? null })} />
        );
      }
      case "priority":
        return (
          <PickerCell label="Priority" display={task.priority ? <PriorityPill p={task.priority} /> : <span className="text-ink-3/60">–</span>}
            selected={task.priority ? [task.priority] : []} options={PRIORITIES.map((p) => ({ value: p, label: p }))} onChange={(v) => save({ priority: v[0] ?? null })} />
        );
      case "level":
        return (
          <PickerCell label="Level" display={task.level ? <LevelBadge level={task.level} /> : <span className="text-ink-3/60">–</span>}
            selected={task.level ? [task.level] : []} options={LEVELS.map((l) => ({ value: l, label: LEVEL_LABELS[l] }))} onChange={(v) => save({ level: (v[0] as DbTask["level"]) ?? null })} />
        );
      case "start":
        return <DateCell label="Start date" value={task.start} onChange={(v) => save({ start: v })} />;
      case "due":
        return <DateCell label="Due date" value={task.due} overdue={!done && !!task.due && task.due.slice(0, 10) < today} onChange={(v) => save({ due: v })} />;
      case "estMin":
        if (childCount > 0)
          return (
            <span className="block px-1.5 font-mono text-[12px] text-ink-3" title="All the open work under it (unknown lengths count as 1h)">
              {fmtLength(rollupMinutes(data.tasks, task.id))}
            </span>
          );
        return (
          <LengthCell value={task.estMin} byAi={task.estByAi} disabled={readOnly} onChange={(m) => save({ estMin: m })}
            onTooLong={() => db.flash("Over 4 hours: set to 4h. Split it into smaller tasks.")} />
        );
      case "parent": {
        const p = task.parentId ? lookup.tasks.get(task.parentId) : null;
        return (
          <PickerCell label="Parent" width="w-80" display={p ? <span className="truncate text-[12.5px] text-ink-2">{p.name}</span> : task.parentId ? <span className="text-ink-3">(finished or hidden)</span> : <span className="text-ink-3/60">Empty</span>}
            selected={task.parentId ? [task.parentId] : []} options={parentOptions} onChange={(v) => save({ parentId: v[0] ?? null })} />
        );
      }
      case "createdAt":
        return <span className="px-1.5 text-[12px] text-ink-3" title="Set when the item was made">{task.createdAt.slice(0, 10)}</span>;
      case "doneAt":
        return <DateCell label="Done at" value={task.doneAt} onChange={(v) => save(v && !done ? { doneAt: v, status: "Done" } : { doneAt: v })} />;
      default:
        return null;
    }
  };

  return (
    <>
      <tr
        data-task-id={task.id}
        title={context ? (done ? `${task.status}: shown because it still has open work under it` : "Shown so its sub-items keep their place") : undefined}
        onDragOver={dnd?.onOver}
        onDrop={dnd?.onDrop}
        onMouseDownCapture={(e) => isPickClick(e) && e.preventDefault()}
        onClickCapture={(e) => {
          if (!isPickClick(e)) return;
          e.preventDefault();
          e.stopPropagation();
          onPick(e.shiftKey, e.metaKey || e.ctrlKey);
        }}
        className={cx(
          "group border-b border-white/5 hover:bg-white/[0.03]",
          selected && "bg-primary/10 shadow-[inset_2px_0_0_rgb(96_140_255)]",
          done && "opacity-60",
          context && "opacity-45",
          dnd?.dragging && "opacity-30",
          dnd?.hint === "before" && "shadow-[inset_0_2px_0_rgb(96_140_255)]",
          dnd?.hint === "after" && "shadow-[inset_0_-2px_0_rgb(96_140_255)]",
          dnd?.hint === "inside" && "bg-primary/12 outline outline-1 -outline-offset-1 outline-primary/60",
        )}
      >
        <td className="px-1 py-0.5">
          <div className="flex items-center gap-0.5">
          {dnd && !context ? (
            <span
              draggable
              onDragStart={dnd.onGrab}
              onDragEnd={dnd.onEnd}
              role="button"
              aria-label={`Drag ${task.name} to move it`}
              title="Drag to move: next to an item of the same level, or onto the item it belongs in"
              className="grid h-5 w-3.5 shrink-0 cursor-grab place-items-center rounded text-ink-3 opacity-0 hover:bg-white/10 hover:text-ink active:cursor-grabbing group-hover:opacity-100"
            >
              <GripVertical className="size-3.5" />
            </span>
          ) : (
            <span className="w-3.5 shrink-0" />
          )}
          <Box checked={selected} tone="select" label={selected ? `Unselect ${task.name}` : `Select ${task.name}`} title="Shift-click for a range, ⌘-click to take everything under it too" onClick={() => onPick(false, false)} />
          </div>
        </td>
        <td className="px-1 py-0.5">
          <div className="relative flex items-center gap-1.5" style={{ paddingLeft: depth * 22 }}>
            {/* A colored guide for each level above: siblings share the color of their parent. */}
            {depth > 0 && <span aria-hidden className="absolute bottom-[-3px] top-[-3px] w-[2px] rounded-full" style={{ left: depth * 22 - 13, background: ring(hue, 0.55) }} />}
            {shownKids > 0 ? (
              <button
                type="button"
                onClick={onToggle}
                aria-expanded={open}
                aria-label={open ? `Close ${task.name}` : `Open ${task.name} (${shownKids} sub-item${shownKids === 1 ? "" : "s"})`}
                className="grid size-[18px] shrink-0 place-items-center rounded-full transition-colors hover:bg-white/10"
                style={{ boxShadow: `inset 0 0 0 2px ${ring(hue)}` }}
              >
                {open ? <ChevronDown className="size-3" style={{ color: ring(hue) }} /> : <ChevronRight className="size-3" style={{ color: ring(hue) }} />}
              </button>
            ) : (
              <span aria-hidden className="grid size-[18px] shrink-0 place-items-center">
                <span className="size-2 rounded-full" style={{ boxShadow: `inset 0 0 0 2px ${ring(hue, 0.85)}` }} />
              </span>
            )}
            <LevelBadge level={task.level} />
            <div className={cx("min-w-0 flex-1", done && "line-through decoration-ink-3")}>
              <EditableText label="Name" value={task.name} onSave={(v) => v && saveOne({ name: v })} className="font-medium" />
            </div>
            {childCount > 0 && <span className="shrink-0 rounded bg-white/6 px-1 text-[10.5px] text-ink-3" title="Sub-items">{childCount}</span>}
            {!readOnly && (
              <button type="button" aria-label="Add sub-item" title="Add sub-item" onClick={() => { onOpen(); setAdding(true); }} className="shrink-0 rounded p-1 text-ink-3 opacity-0 hover:bg-white/10 hover:text-ink group-hover:opacity-100">
                <Plus className="size-3.5" />
              </button>
            )}
          </div>
        </td>
        {cols.map((c) => (
          <td key={c.field} className={cx("px-1 py-0.5 align-middle", c.width)}>{cell(c.field)}</td>
        ))}
      </tr>
      {adding && (
        <NewRow
          colSpan={cols.length + 2}
          autoOpen
          indent={(depth + 1) * 22}
          onDone={() => setAdding(false)}
          defaults={{ parentId: task.id, sprintId: task.sprintId, departmentIds: task.departmentIds, level: task.level ? CHILD_LEVEL[task.level] : "task" }}
        />
      )}
    </>
  );
}

/** "+ New" at the bottom of a group: the new row takes the group's value. */
function NewRow({ colSpan, defaults, autoOpen = false, indent = 0, onDone }: { colSpan: number; defaults: Partial<DbTask>; autoOpen?: boolean; indent?: number; onDone?: () => void }) {
  const db = useDb();
  const [open, setOpen] = useState(autoOpen);
  const [name, setName] = useState("");
  if (db.readOnly) return null;
  const submit = async () => {
    const n = name.trim();
    if (!n) {
      setOpen(false);
      onDone?.();
      return;
    }
    setName("");
    await db.createTasks([
      {
        tempId: `tmp-${Date.now()}`,
        name: n,
        status: defaults.status,
        priority: defaults.priority,
        level: defaults.level ?? "task",
        parentId: defaults.parentId,
        sprintId: defaults.sprintId === undefined ? db.currentSprintId : defaults.sprintId,
        departmentIds: defaults.departmentIds,
      },
    ]);
  };
  return (
    <tr>
      <td colSpan={colSpan} className="px-2 py-1">
        {open ? (
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={submit}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
              if (e.key === "Escape") {
                setName("");
                setOpen(false);
                onDone?.();
              }
            }}
            placeholder={`New ${LEVEL_LABELS[defaults.level ?? "task"].toLowerCase()}, Enter to add`}
            style={{ marginLeft: 36 + indent }}
            className="w-[calc(100%-2.25rem)] max-w-xl rounded-md bg-white/8 px-2 py-1 text-[13px] outline-none ring-1 ring-primary/50"
          />
        ) : (
          <button type="button" onClick={() => setOpen(true)} className="ml-8 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] text-ink-3 hover:bg-white/6 hover:text-ink">
            <Plus className="size-3.5" /> New{defaults.level === "project" ? " project" : ""}
          </button>
        )}
      </td>
    </tr>
  );
}

// A project's or mission's length: its open leaf tasks added up (unknown lengths count as 1h).
const rollupCache = new WeakMap<DbTask[], Map<string, DbTask[]>>();
function rollupMinutes(tasks: DbTask[], id: string): number {
  let kids = rollupCache.get(tasks);
  if (!kids) {
    kids = new Map();
    for (const t of tasks) if (t.parentId && !isDoneStatus(t.status)) (kids.get(t.parentId) ?? kids.set(t.parentId, []).get(t.parentId)!).push(t);
    rollupCache.set(tasks, kids);
  }
  const walk = (x: string, depth: number): number =>
    (kids!.get(x) ?? []).reduce((a, k) => a + (depth < 6 && kids!.get(k.id)?.length ? walk(k.id, depth + 1) : lengthOf(k.estMin)), 0);
  return walk(id, 0);
}
