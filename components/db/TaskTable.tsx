"use client";

import { useMemo, useState, type Dispatch, type SetStateAction } from "react";
import { Check, ChevronDown, ChevronRight, CornerDownRight, Plus, Sparkles } from "lucide-react";
import { ALL_STATUSES, CHILD_LEVEL, LEVELS, LEVEL_LABELS, PRIORITIES, isDoneStatus } from "@/lib/config";
import type { DbField, DbTask, ViewConfig } from "@/lib/db-types";
import { cx, LevelBadge, PriorityPill } from "../ui";
import { DateCell, EditableText, Pill, PickerCell, StatusPill, type Option } from "./cells";
import { useDb } from "./DatabaseView";
import { fmtLength, groupDefaults, groupTasks, isEmptyGroup, nestTasks, parseLength, statusColor } from "./query";

const COLUMNS: { field: DbField; width: string }[] = [
  { field: "status", width: "w-36" },
  { field: "department", width: "w-52" },
  { field: "sprint", width: "w-32" },
  { field: "priority", width: "w-20" },
  { field: "level", width: "w-28" },
  { field: "due", width: "w-36" },
  { field: "estMin", width: "w-20" },
  { field: "parent", width: "w-48" },
  { field: "createdAt", width: "w-28" },
  { field: "doneAt", width: "w-28" },
];

const HEAD: Record<DbField, string> = {
  name: "Name", status: "Status", department: "Department", sprint: "Sprint", priority: "Priority", level: "Level",
  due: "Due", estMin: "Length", parent: "Parent", createdAt: "Created", doneAt: "Done at",
};

export function TaskTable({
  rows,
  view,
  selected,
  setSelected,
}: {
  rows: DbTask[];
  view: ViewConfig;
  selected: Set<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
}) {
  const { data, lookup } = useDb();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const groups = useMemo(() => groupTasks(rows, view.groupBy, lookup, data.departments, data.sprints), [rows, view.groupBy, lookup, data.departments, data.sprints]);
  const cols = COLUMNS.filter((c) => !view.hidden.includes(c.field) && !(view.groupBy === c.field));
  const toggleGroup = (k: string) => setCollapsed((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const allIds = rows.map((r) => r.id);
  const allOn = allIds.length > 0 && allIds.every((id) => selected.has(id));

  return (
    <div className="overflow-x-auto rounded-2xl glass scroll-thin">
      <table className="w-full min-w-[1100px] border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-white/8 text-left text-[11.5px] font-semibold uppercase tracking-wide text-ink-3">
            <th className="w-9 px-2 py-2">
              <input
                type="checkbox"
                aria-label="Select all"
                checked={allOn}
                onChange={() => setSelected(allOn ? new Set() : new Set(allIds))}
                className="accent-primary"
              />
            </th>
            <th className="min-w-72 px-2 py-2">Name</th>
            {cols.map((c) => (
              <th key={c.field} className={cx("px-2 py-2", c.width)}>{HEAD[c.field]}</th>
            ))}
          </tr>
        </thead>
        {groups.map((g) => {
          const open = !collapsed.has(g.key);
          const list = view.groupBy === "none" && view.nest ? nestTasks(g.tasks) : g.tasks.map((task) => ({ task, depth: 0 }));
          const est = g.tasks.reduce((a, t) => a + (isDoneStatus(t.status) ? 0 : (t.estMin ?? 0)), 0);
          return (
            <tbody key={g.key}>
              {view.groupBy !== "none" && (
                <tr className="border-b border-white/6">
                  <td colSpan={cols.length + 2} className="px-2 pb-1.5 pt-4">
                    <button type="button" onClick={() => toggleGroup(g.key)} className="inline-flex items-center gap-2 text-[13px] font-semibold">
                      {open ? <ChevronDown className="size-3.5 text-ink-3" /> : <ChevronRight className="size-3.5 text-ink-3" />}
                      {isEmptyGroup(g.key) ? <span className="text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
                      <span className="text-xs font-normal text-ink-3">{g.tasks.length}{est ? ` · ${fmtLength(est)} left` : ""}</span>
                    </button>
                  </td>
                </tr>
              )}
              {open && list.map(({ task, depth }) => (
                <Row key={`${g.key}-${task.id}`} task={task} depth={depth} cols={cols} selected={selected.has(task.id)} onSelect={(on) => setSelected((s) => { const n = new Set(s); if (on) n.add(task.id); else n.delete(task.id); return n; })} />
              ))}
              {open && <NewRow colSpan={cols.length + 2} defaults={groupDefaults(view.groupBy, g.key)} />}
            </tbody>
          );
        })}
      </table>
      {!rows.length && <p className="p-6 text-center text-sm text-ink-3">No tasks match this view.</p>}
    </div>
  );
}

function Row({ task, depth, cols, selected, onSelect }: { task: DbTask; depth: number; cols: { field: DbField; width: string }[]; selected: boolean; onSelect: (on: boolean) => void }) {
  const db = useDb();
  const { data, lookup, readOnly } = db;
  const save = (patch: Parameters<typeof db.patchTasks>[0][number]["patch"]) => !readOnly && db.patchTasks([{ id: task.id, patch }]);
  const [adding, setAdding] = useState(false);
  const done = isDoneStatus(task.status);
  const today = new Date().toISOString().slice(0, 10);
  const childCount = useMemo(() => data.tasks.filter((t) => t.parentId === task.id).length, [data.tasks, task.id]);

  const deptOptions: Option[] = data.departments.filter((d) => !d.archived || task.departmentIds.includes(d.id)).map((d) => ({ value: d.id, label: d.name, color: d.color }));
  const sprintOptions: Option[] = data.sprints.map((s) => ({ value: s.id, label: s.name, hint: s.status }));
  const parentOptions: Option[] = data.tasks
    .filter((t) => t.id !== task.id && t.level !== "task" && !isDoneStatus(t.status))
    .map((t) => ({ value: t.id, label: t.name, hint: t.level ? LEVEL_LABELS[t.level] : "" }));

  const cell = (field: DbField) => {
    switch (field) {
      case "status":
        return (
          <PickerCell label="Status" allowEmpty={false} display={<StatusPill status={task.status} />} selected={[task.status]}
            options={ALL_STATUSES.map((s) => ({ value: s, label: s, color: statusColor(s) }))}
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
      case "due":
        return <DateCell label="Due date" value={task.due} overdue={!done && !!task.due && task.due.slice(0, 10) < today} onChange={(v) => save({ due: v })} />;
      case "estMin":
        return (
          <div className="flex items-center">
            <EditableText label="Length" inputMode="text" placeholder="–" value={fmtLength(task.estMin)} className="text-[12.5px]"
              onSave={(v) => { const m = parseLength(v); if (m === null || !Number.isNaN(m)) save({ estMin: m }); else db.flash("Length looks like 45m, 1h 30m or 90."); }} />
            {task.estByAi && task.estMin !== null && <span title="Estimated by AI"><Sparkles className="size-3 shrink-0 text-known" /></span>}
          </div>
        );
      case "parent": {
        const p = task.parentId ? lookup.tasks.get(task.parentId) : null;
        return (
          <PickerCell label="Parent" width="w-80" display={p ? <span className="truncate text-[12.5px] text-ink-2">{p.name}</span> : task.parentId ? <span className="text-ink-3">(finished or hidden)</span> : <span className="text-ink-3/60">Empty</span>}
            selected={task.parentId ? [task.parentId] : []} options={parentOptions} onChange={(v) => save({ parentId: v[0] ?? null })} />
        );
      }
      case "createdAt":
        return <span className="px-1.5 text-[12px] text-ink-3">{task.createdAt.slice(0, 10)}</span>;
      case "doneAt":
        return <span className="px-1.5 text-[12px] text-ink-3">{task.doneAt?.slice(0, 10) ?? ""}</span>;
      default:
        return null;
    }
  };

  return (
    <>
      <tr data-task-id={task.id} className={cx("group border-b border-white/5 hover:bg-white/[0.03]", selected && "bg-primary/8", done && "opacity-60")}>
        <td className="px-2 py-0.5">
          <input type="checkbox" aria-label={`Select ${task.name}`} checked={selected} onChange={(e) => onSelect(e.target.checked)} className="accent-primary opacity-40 group-hover:opacity-100 checked:opacity-100" />
        </td>
        <td className="px-1 py-0.5">
          <div className="flex items-center gap-1" style={{ paddingLeft: depth * 18 }}>
            {depth > 0 && <CornerDownRight className="size-3 shrink-0 text-ink-3/60" />}
            <button
              type="button"
              role="checkbox"
              aria-checked={done}
              aria-label={done ? "Mark not done" : "Mark done"}
              disabled={readOnly}
              onClick={() => save({ status: done ? "To Start" : "Done" })}
              className={cx(
                "grid size-4 shrink-0 place-items-center rounded-full ring-1 transition-colors",
                done ? "bg-success text-[#04210f] ring-success" : "ring-white/25 hover:ring-success/70",
              )}
            >
              {done && <Check className="size-3" strokeWidth={3} />}
            </button>
            <div className={cx("min-w-0 flex-1", done && "line-through decoration-ink-3")}>
              <EditableText label="Name" value={task.name} onSave={(v) => v && save({ name: v })} className="font-medium" />
            </div>
            {childCount > 0 && <span className="shrink-0 rounded bg-white/6 px-1 text-[10.5px] text-ink-3" title="Sub-items">{childCount}</span>}
            {!readOnly && (
              <button type="button" aria-label="Add sub-item" title="Add sub-item" onClick={() => setAdding(true)} className="shrink-0 rounded p-1 text-ink-3 opacity-0 hover:bg-white/10 hover:text-ink group-hover:opacity-100">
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
          indent={(depth + 1) * 18}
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
            placeholder={defaults.parentId ? "Sub-item name, Enter to add" : "Task name, Enter to add"}
            style={{ marginLeft: 36 + indent }}
            className="w-[calc(100%-2.25rem)] max-w-xl rounded-md bg-white/8 px-2 py-1 text-[13px] outline-none ring-1 ring-primary/50"
          />
        ) : (
          <button type="button" onClick={() => setOpen(true)} className="ml-8 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[12.5px] text-ink-3 hover:bg-white/6 hover:text-ink">
            <Plus className="size-3.5" /> New
          </button>
        )}
      </td>
    </tr>
  );
}
