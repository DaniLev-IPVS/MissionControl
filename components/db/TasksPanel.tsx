"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowDownUp, Filter as FilterIcon, LayoutGrid, Plus, Rows3, Save, Search, Trash2, X } from "lucide-react";
import { deleteDbView, saveDbView } from "@/app/db-actions";
import { ALL_STATUSES, LEVELS, LEVEL_LABELS, PRIORITIES } from "@/lib/config";
import {
  DEFAULT_VIEW,
  FIELD_LABELS,
  type DbField,
  type Filter,
  type FilterOp,
  type GroupField,
  type SavedView,
  type ViewConfig,
} from "@/lib/db-types";
import { cx, Switch } from "../ui";
import { OptionPicker, Popover, type Option } from "./cells";
import { useDb } from "./DatabaseView";
import { applyView, statusColor } from "./query";
import { TaskBoard } from "./TaskBoard";
import { TaskTable } from "./TaskTable";

const LOCAL_KEY = "mc.db.view";

const GROUP_OPTIONS: { value: GroupField; label: string }[] = [
  { value: "none", label: "No grouping" },
  { value: "department", label: "Department" },
  { value: "sprint", label: "Sprint" },
  { value: "status", label: "Status" },
  { value: "priority", label: "Priority" },
  { value: "level", label: "Level" },
  { value: "parent", label: "Parent" },
];

const FILTER_FIELDS: DbField[] = ["name", "status", "priority", "level", "department", "sprint", "parent", "due", "estMin", "createdAt", "doneAt"];
const SORT_FIELDS: DbField[] = ["name", "status", "priority", "level", "department", "sprint", "due", "estMin", "createdAt", "doneAt"];

const isText = (f: DbField) => f === "name";
const isRange = (f: DbField) => f === "due" || f === "createdAt" || f === "doneAt" || f === "estMin";
const opsFor = (f: DbField): { value: FilterOp; label: string }[] =>
  isText(f)
    ? [{ value: "contains", label: "contains" }, { value: "is_not", label: "doesn't contain" }]
    : isRange(f)
      ? [
          { value: "before", label: f === "estMin" ? "under" : "before" },
          { value: "after", label: f === "estMin" ? "over" : "after" },
          { value: "is", label: "is" },
          { value: "empty", label: "is empty" },
          { value: "not_empty", label: "is not empty" },
        ]
      : [
          { value: "is", label: "is any of" },
          { value: "is_not", label: "is none of" },
          { value: "empty", label: "is empty" },
          { value: "not_empty", label: "is not empty" },
        ];

export function TasksPanel({ jump }: { jump: { field: "department" | "sprint"; id: string; at: number } | null }) {
  const db = useDb();
  const { data, lookup, currentSprintId } = db;
  const [view, setView] = useState<ViewConfig>(DEFAULT_VIEW);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loaded, setLoaded] = useState(false);

  // The last view you used comes back next time (per browser).
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const raw = localStorage.getItem(LOCAL_KEY);
        if (raw) setView({ ...DEFAULT_VIEW, ...JSON.parse(raw) });
      } catch {}
      setLoaded(true);
    }, 0);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (loaded) localStorage.setItem(LOCAL_KEY, JSON.stringify(view));
  }, [view, loaded]);

  // Clicking a department or sprint elsewhere opens Tasks filtered to it.
  useEffect(() => {
    if (!jump) return;
    const t = setTimeout(() => {
      setActiveId(null);
      setView((v) => ({
        ...v,
        layout: "table",
        groupBy: jump.field === "sprint" ? "status" : "sprint",
        filters: [{ id: `j${jump.at}`, field: jump.field, op: "is", values: [jump.id] }],
        showDone: true,
      }));
    }, 0);
    return () => clearTimeout(t);
  }, [jump]);

  const rows = useMemo(() => applyView(data.tasks, view, lookup, currentSprintId, search), [data.tasks, view, lookup, currentSprintId, search]);
  const set = (patch: Partial<ViewConfig>) => setView((v) => ({ ...v, ...patch }));
  const active = data.views.find((v) => v.id === activeId) ?? null;
  const dirty = active ? JSON.stringify(active.config) !== JSON.stringify(view) : false;

  const options = useFieldOptions();

  return (
    <div className="space-y-3">
      {/* Saved views, like Notion's view tabs */}
      <div className="flex flex-wrap items-center gap-1.5">
        <ViewTab label="All tasks" active={!activeId} onClick={() => { setActiveId(null); setView(DEFAULT_VIEW); }} />
        {data.views.map((v) => (
          <ViewTab key={v.id} label={v.name} active={activeId === v.id} onClick={() => { setActiveId(v.id); setView(v.config); }} />
        ))}
        {!db.readOnly && <SaveViewButton view={view} active={active} dirty={dirty} onSaved={setActiveId} />}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl p-2 glass">
        <div className="inline-flex rounded-full p-0.5 glass-chip" role="radiogroup" aria-label="Layout">
          {(["table", "board"] as const).map((l) => (
            <button
              key={l}
              role="radio"
              aria-checked={view.layout === l}
              onClick={() => set({ layout: l })}
              className={cx("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold", view.layout === l ? "bg-white/14 text-ink" : "text-ink-3 hover:text-ink")}
            >
              {l === "table" ? <Rows3 className="size-3.5" /> : <LayoutGrid className="size-3.5" />}
              {l === "table" ? "Table" : "Board"}
            </button>
          ))}
        </div>

        <Menu label={view.layout === "board" ? `Columns: ${FIELD_LABELS[view.boardBy]}` : `Group: ${GROUP_OPTIONS.find((g) => g.value === view.groupBy)?.label}`}>
          {(close) =>
            (view.layout === "board" ? GROUP_OPTIONS.filter((g) => g.value !== "none" && g.value !== "parent") : GROUP_OPTIONS).map((g) => (
              <MenuItem
                key={g.value}
                active={(view.layout === "board" ? view.boardBy : view.groupBy) === g.value}
                onClick={() => {
                  if (view.layout === "board") set({ boardBy: g.value as ViewConfig["boardBy"] });
                  else set({ groupBy: g.value });
                  close();
                }}
              >
                {g.label}
              </MenuItem>
            ))
          }
        </Menu>

        <FilterMenu view={view} set={set} options={options} />
        <SortMenu view={view} set={set} />

        <label className="flex items-center gap-2 px-1 text-xs text-ink-2">
          <Switch checked={view.showDone} onChange={(on) => set({ showDone: on })} label="Show done" />
          Done
        </label>
        {view.layout === "table" && view.groupBy === "none" && (
          <label className="flex items-center gap-2 px-1 text-xs text-ink-2">
            <Switch checked={view.nest} onChange={(on) => set({ nest: on })} label="Nest sub-items" />
            Nest
          </label>
        )}

        <label className="ml-auto flex min-w-40 items-center gap-2 rounded-full bg-white/6 px-3 py-1.5">
          <Search className="size-3.5 text-ink-3" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search tasks" className="w-full bg-transparent text-[13px] outline-none placeholder:text-ink-3" />
        </label>
      </div>

      {/* Active filters as chips */}
      {view.filters.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {view.filters.map((f) => (
            <FilterChip key={f.id} filter={f} options={options} onChange={(nf) => set({ filters: view.filters.map((x) => (x.id === f.id ? nf : x)) })} onRemove={() => set({ filters: view.filters.filter((x) => x.id !== f.id) })} />
          ))}
          <button type="button" onClick={() => set({ filters: [] })} className="text-xs text-ink-3 hover:text-ink">Clear filters</button>
        </div>
      )}

      {selected.size > 0 && !db.readOnly && <BulkBar selected={selected} clear={() => setSelected(new Set())} />}

      {view.layout === "table" ? (
        <TaskTable rows={rows} view={view} selected={selected} setSelected={setSelected} />
      ) : (
        <TaskBoard rows={rows} by={view.boardBy} />
      )}
      <p className="text-xs text-ink-3">{rows.length} of {data.tasks.length} tasks shown</p>
    </div>
  );
}

function ViewTab({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cx("rounded-full px-3 py-1.5 text-xs font-semibold", active ? "bg-white/14 text-ink" : "text-ink-3 hover:bg-white/6 hover:text-ink")}>
      {label}
    </button>
  );
}

function SaveViewButton({ view, active, dirty, onSaved }: { view: ViewConfig; active: SavedView | null; dirty: boolean; onSaved: (id: string) => void }) {
  const { act } = useDb();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      anchor={
        <button type="button" onClick={() => { setName(active?.name ?? ""); setOpen((o) => !o); }} className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs text-ink-3 hover:bg-white/6 hover:text-ink">
          {active && dirty ? <Save className="size-3.5" /> : <Plus className="size-3.5" />}
          {active && dirty ? "Save view" : "New view"}
        </button>
      }
    >
      <form
        className="space-y-2 p-1"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return;
          const id = await act(saveDbView(active && dirty ? active.id : null, name, view));
          if (id) onSaved(id);
          setOpen(false);
        }}
      >
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="View name" className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none" />
        <div className="flex gap-2">
          <button type="submit" className="flex-1 rounded-lg bg-primary px-2 py-1.5 text-xs font-semibold text-white">{active && dirty ? "Update" : "Save as new view"}</button>
          {active && (
            <button
              type="button"
              aria-label="Delete view"
              onClick={async () => {
                await act(deleteDbView(active.id));
                setOpen(false);
              }}
              className="rounded-lg px-2 text-danger-hi hover:bg-white/8"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      </form>
    </Popover>
  );
}

function Menu({ label, icon, children }: { label: string; icon?: React.ReactNode; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-72"
      anchor={
        <button type="button" onClick={() => setOpen((o) => !o)} className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold text-ink-2 hover:bg-white/8 hover:text-ink">
          {icon}
          {label}
        </button>
      }
    >
      {children(() => setOpen(false))}
    </Popover>
  );
}

function MenuItem({ active, onClick, children }: { active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={cx("block w-full rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-white/8", active && "text-primary-hi")}>
      {children}
    </button>
  );
}

/** Options for every relation and select field, used by filters and the bulk bar. */
export function useFieldOptions(): Partial<Record<DbField, Option[]>> {
  const { data, currentSprintId } = useDb();
  return useMemo(
    () => ({
      status: ALL_STATUSES.map((s) => ({ value: s, label: s, color: statusColor(s) })),
      priority: PRIORITIES.map((p) => ({ value: p, label: p })),
      level: LEVELS.map((l) => ({ value: l, label: LEVEL_LABELS[l] })),
      department: data.departments.filter((d) => !d.archived).map((d) => ({ value: d.id, label: d.name, color: d.color })),
      sprint: [
        ...(currentSprintId ? [{ value: "current", label: "Current sprint (always)" }] : []),
        ...data.sprints.map((s) => ({ value: s.id, label: s.name, hint: s.status })),
      ],
      parent: data.tasks.filter((t) => t.level === "project" || t.level === "mission").map((t) => ({ value: t.id, label: t.name, hint: t.level ?? "" })),
    }),
    [data, currentSprintId],
  );
}

function FilterMenu({ view, set, options }: { view: ViewConfig; set: (p: Partial<ViewConfig>) => void; options: Partial<Record<DbField, Option[]>> }) {
  return (
    <Menu label={view.filters.length ? `Filter · ${view.filters.length}` : "Filter"} icon={<FilterIcon className="size-3.5" />}>
      {(close) =>
        FILTER_FIELDS.map((f) => (
          <MenuItem
            key={f}
            onClick={() => {
              const op = opsFor(f)[0].value;
              set({ filters: [...view.filters, { id: `f${Date.now()}`, field: f, op, values: f === "sprint" && options.sprint?.[0]?.value === "current" ? ["current"] : [] }] });
              close();
            }}
          >
            {FIELD_LABELS[f]}
          </MenuItem>
        ))
      }
    </Menu>
  );
}

function FilterChip({ filter, options, onChange, onRemove }: { filter: Filter; options: Partial<Record<DbField, Option[]>>; onChange: (f: Filter) => void; onRemove: () => void }) {
  const [open, setOpen] = useState(filter.values.length === 0 && !isText(filter.field) && !isRange(filter.field));
  const opts = options[filter.field] ?? [];
  const opLabel = opsFor(filter.field).find((o) => o.value === filter.op)?.label ?? filter.op;
  const valueLabel =
    filter.op === "empty" || filter.op === "not_empty"
      ? ""
      : isText(filter.field) || isRange(filter.field)
        ? filter.values[0] ?? "…"
        : filter.values.map((v) => opts.find((o) => o.value === v)?.label ?? "?").join(", ") || "…";
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-72"
      anchor={
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 py-1 pl-3 pr-1.5 text-xs text-primary-hi ring-1 ring-primary/30">
          <button type="button" onClick={() => setOpen((o) => !o)} className="max-w-72 truncate">
            <b className="font-semibold">{FIELD_LABELS[filter.field]}</b> {opLabel} {valueLabel}
          </button>
          <button type="button" aria-label="Remove filter" onClick={onRemove} className="rounded-full p-0.5 hover:bg-white/10">
            <X className="size-3" />
          </button>
        </span>
      }
    >
      <div className="space-y-2 p-1">
        <select
          aria-label="Condition"
          value={filter.op}
          onChange={(e) => onChange({ ...filter, op: e.target.value as FilterOp })}
          className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]"
        >
          {opsFor(filter.field).map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        {filter.op !== "empty" && filter.op !== "not_empty" &&
          (isText(filter.field) || isRange(filter.field) ? (
            <input
              autoFocus
              type={filter.field === "estMin" ? "number" : isRange(filter.field) ? "date" : "text"}
              placeholder={filter.field === "estMin" ? "Minutes" : "Text"}
              value={filter.values[0] ?? ""}
              onChange={(e) => onChange({ ...filter, values: [e.target.value] })}
              className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]"
            />
          ) : (
            <OptionPicker options={opts} selected={filter.values} multi allowEmpty onChange={(values) => onChange({ ...filter, values })} />
          ))}
      </div>
    </Popover>
  );
}

function SortMenu({ view, set }: { view: ViewConfig; set: (p: Partial<ViewConfig>) => void }) {
  return (
    <Menu label={view.sorts.length ? `Sort · ${view.sorts.map((s) => FIELD_LABELS[s.field]).join(", ")}` : "Sort"} icon={<ArrowDownUp className="size-3.5" />}>
      {() => (
        <div className="space-y-1.5 p-1">
          {view.sorts.map((s, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <select
                aria-label="Sort by"
                value={s.field}
                onChange={(e) => set({ sorts: view.sorts.map((x, j) => (j === i ? { ...x, field: e.target.value as DbField } : x)) })}
                className="min-w-0 flex-1 rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]"
              >
                {SORT_FIELDS.map((f) => (
                  <option key={f} value={f}>{FIELD_LABELS[f]}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => set({ sorts: view.sorts.map((x, j) => (j === i ? { ...x, dir: x.dir === "asc" ? "desc" : "asc" } : x)) })}
                className="rounded-lg bg-white/8 px-2 py-1.5 text-[12px]"
              >
                {s.dir === "asc" ? "Ascending" : "Descending"}
              </button>
              <button type="button" aria-label="Remove sort" onClick={() => set({ sorts: view.sorts.filter((_, j) => j !== i) })} className="rounded p-1 text-ink-3 hover:bg-white/8">
                <X className="size-3.5" />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => set({ sorts: [...view.sorts, { field: "priority", dir: "asc" }] })} className="w-full rounded-lg px-2 py-1.5 text-left text-[13px] text-primary-hi hover:bg-white/8">
            + Add a sort
          </button>
        </div>
      )}
    </Menu>
  );
}

/** Act on several selected rows at once. */
function BulkBar({ selected, clear }: { selected: Set<string>; clear: () => void }) {
  const db = useDb();
  const options = useFieldOptions();
  const ids = [...selected];
  const apply = async (patch: Parameters<typeof db.patchTasks>[0][number]["patch"]) => {
    await db.patchTasks(ids.map((id) => ({ id, patch })));
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2 text-xs glass-strong">
      <b>{ids.length} selected</b>
      <Menu label="Status">{(close) => options.status!.map((o) => <MenuItem key={o.value} onClick={() => { apply({ status: o.value }); close(); }}>{o.label}</MenuItem>)}</Menu>
      <Menu label="Sprint">
        {(close) => [
          <MenuItem key="none" onClick={() => { apply({ sprintId: null }); close(); }}>No sprint</MenuItem>,
          ...db.data.sprints.map((s) => <MenuItem key={s.id} onClick={() => { apply({ sprintId: s.id }); close(); }}>{s.name} <span className="text-ink-3">· {s.status}</span></MenuItem>),
        ]}
      </Menu>
      <Menu label="Department">
        {(close) => options.department!.map((o) => (
          <MenuItem
            key={o.value}
            onClick={() => {
              db.patchTasks(ids.map((id) => {
                const t = db.lookup.tasks.get(id);
                return { id, patch: { departmentIds: [...new Set([...(t?.departmentIds ?? []), o.value])] } };
              }));
              close();
            }}
          >
            Add to {o.label}
          </MenuItem>
        ))}
      </Menu>
      <Menu label="Priority">{(close) => options.priority!.map((o) => <MenuItem key={o.value} onClick={() => { apply({ priority: o.value }); close(); }}>{o.label}</MenuItem>)}</Menu>
      <button
        type="button"
        onClick={async () => {
          if (!confirm(`Delete ${ids.length} task${ids.length === 1 ? "" : "s"} and everything under ${ids.length === 1 ? "it" : "them"}?`)) return;
          await db.deleteTasks(ids);
          clear();
        }}
        className="inline-flex items-center gap-1 rounded-full px-3 py-1.5 font-semibold text-danger-hi hover:bg-white/8"
      >
        <Trash2 className="size-3.5" /> Delete
      </button>
      <button type="button" onClick={clear} className="ml-auto text-ink-3 hover:text-ink">Clear selection</button>
    </div>
  );
}
