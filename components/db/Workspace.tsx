"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Eye,
  EyeOff,
  GripVertical,
  Lock,
  CalendarClock,
  ChartGantt,
  Columns3,
  DownloadCloud,
  Filter as FilterIcon,
  LayoutList,
  ListChecks,
  PanelRightOpen,
  Plus,
  Radio,
  Rows3,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { deleteDbView, importNotionNow, saveDbView } from "@/app/db-actions";
import { DB_TYPE, LAYOUTS_FOR, LAYOUT_LABELS, type DbKind, type DbTask, type FilterOp, type Layout, type SavedView, type ViewConfig, type Filter } from "@/lib/db-types";
import { CalendarView } from "../CalendarView";
import { DueCalendar } from "./DueCalendar";
import { TimelineView } from "../TimelineView";
import { cx, Switch } from "../ui";
import { OptionPicker, Popover } from "./cells";
import { SwitchPanel, useDb, type Jump } from "./DatabaseView";
import { BlockNow, BoardLayout, PeriodTimeline, RecordList, RecordTable, TaskList } from "./Layouts";
import { applyView, builtInViews, canGroup, columnOf, COLUMNS, groupRows, rowsFor, visibleColumns, type AnyRow, type BuiltIn, type Column } from "./schema";
import { SprintNow } from "./SprintsPanel";
import { TaskTable } from "./TaskTable";
import { LENGTH_STEPS } from "@/lib/length";

// One database: a row of view tabs (built-in ones first, then the views you save), a toolbar to
// filter, sort and group by any column, and the view itself. Collections (Tasks, Departments)
// and timelines (Sprints, Blocks) get different tabs. The Calendar tab can also sit in the side
// panel; while it does, it can't be picked here too.

const LAYOUT_ICON: Record<Layout, ReactNode> = {
  table: <Rows3 className="size-3.5" />,
  list: <ListChecks className="size-3.5" />,
  board: <Columns3 className="size-3.5" />,
  calendar: <CalendarClock className="size-3.5" />,
  timeline: <ChartGantt className="size-3.5" />,
  now: <Radio className="size-3.5" />,
};

const DONE_LABEL: Record<DbKind, string> = { tasks: "Done", departments: "Archived", sprints: "Past", blocks: "Past" };

type Tab = { id: string; name: string; config: ViewConfig; saved: boolean };

const storeKey = (k: DbKind) => `mc.db.${k}.view`;

export function Workspace({ kind, calendarDocked, onDockCalendar, jump }: { kind: DbKind; calendarDocked: boolean; onDockCalendar: () => void; jump: Jump | null }) {
  const db = useDb();
  const { data, ctx } = db;
  const builtIns = useMemo(() => builtInViews(kind), [kind]);
  const saved = useMemo(() => data.views.filter((v) => (v.config.db ?? "tasks") === kind), [data.views, kind]);
  const tabs: Tab[] = useMemo(
    () => [...builtIns.map((b: BuiltIn) => ({ ...b, saved: false })), ...saved.map((v: SavedView) => ({ id: v.id, name: v.name, config: v.config, saved: true }))],
    [builtIns, saved],
  );

  const [activeId, setActiveId] = useState(builtIns[0].id);
  const [view, setView] = useState<ViewConfig>(builtIns[0].config);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Which database's saved view has been read: nothing is written back before that.
  const [loadedFor, setLoadedFor] = useState<DbKind | null>(null);

  // Each database remembers its last tab and tweaks (per browser).
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        const raw = localStorage.getItem(storeKey(kind));
        const s = raw ? (JSON.parse(raw) as { id: string; config: ViewConfig }) : null;
        if (s?.config?.db === kind && LAYOUTS_FOR[DB_TYPE[kind]].includes(s.config.layout)) {
          setActiveId(s.id);
          setView(s.config);
          setLoadedFor(kind);
          return;
        }
      } catch {}
      setActiveId(builtIns[0].id);
      setView(builtIns[0].config);
      setLoadedFor(kind);
    }, 0);
    return () => clearTimeout(t);
  }, [kind, builtIns]);
  useEffect(() => {
    if (loadedFor === kind && view.db === kind) localStorage.setItem(storeKey(kind), JSON.stringify({ id: activeId, config: view }));
  }, [view, activeId, kind, loadedFor]);

  // Opened from another database with a filter (a department's tasks, a sprint's tasks).
  useEffect(() => {
    if (!jump) return;
    const t = setTimeout(() => {
      const first = builtIns.find((b) => b.config.layout === "table") ?? builtIns[0];
      setActiveId(first.id);
      setView({ ...first.config, showDone: true, filters: jump.filter ? [{ ...jump.filter, id: `j${jump.at}` }] : [] });
    }, 0);
    return () => clearTimeout(t);
  }, [jump, builtIns]);

  // The calendar went into the side panel: leave the Calendar tab.
  useEffect(() => {
    if (!calendarDocked || view.layout !== "calendar") return;
    const t = setTimeout(() => {
      const first = builtIns.find((b) => b.config.layout !== "calendar")!;
      setActiveId(first.id);
      setView(first.config);
    }, 0);
    return () => clearTimeout(t);
  }, [calendarDocked, view.layout, builtIns]);

  const set = (patch: Partial<ViewConfig>) => setView((v) => ({ ...v, ...patch }));
  const pick = (t: Tab) => {
    setActiveId(t.id);
    setView(t.config);
    setSelected(new Set());
  };
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const dirty = JSON.stringify(active.config) !== JSON.stringify(view);

  const allRows = useMemo(() => rowsFor(kind, ctx), [kind, ctx]);
  const rows = useMemo(() => applyView(kind, allRows, view, ctx, search), [kind, allRows, view, ctx, search]);
  // Only what this view shows counts as selected, so a filter or search never leaves hidden tasks in a mass change.
  const shown = useMemo(() => {
    const ids = new Set(rows.map((r) => r.id));
    return new Set([...selected].filter((id) => ids.has(id)));
  }, [selected, rows]);
  const groupCol = columnOf(kind, view.groupBy);
  const groups = useMemo(() => groupRows<AnyRow>(rows, groupCol, ctx), [rows, groupCol, ctx]);

  const layout = view.layout;
  // The tasks calendar is a month of due dates (filters apply); the other calendars are the planner.
  const dueCalendar = kind === "tasks" && layout === "calendar";
  const needsImport = !data.enabled && data.tasks.length === 0 && kind !== "blocks" && (layout !== "calendar" || dueCalendar) && !(kind === "tasks" && layout === "timeline");
  const toolbar = (layout !== "calendar" || dueCalendar) && layout !== "now" && !(kind === "tasks" && layout === "timeline") && !needsImport;

  return (
    <div className="space-y-3">
      {db.readOnly && data.tasks.length > 0 && <PreviewBar />}
      {/* ---- View tabs */}
      <div role="tablist" aria-label="Views" className="scroll-thin flex items-center gap-1 overflow-x-auto border-b border-white/8 pb-px">
        {tabs.map((t) => {
          const off = t.config.layout === "calendar" && calendarDocked;
          const on = t.id === activeId;
          return (
            <button
              key={t.id}
              role="tab"
              aria-selected={on}
              disabled={off}
              onClick={() => pick(t)}
              title={off ? "The calendar is open in the side panel" : LAYOUT_LABELS[t.config.layout]}
              className={cx(
                "relative inline-flex shrink-0 items-center gap-1.5 px-3 pb-2.5 pt-1.5 text-[13px] font-medium transition-colors",
                on ? "text-ink" : "text-ink-3 hover:text-ink",
                off && "cursor-not-allowed opacity-40 hover:text-ink-3",
              )}
            >
              {LAYOUT_ICON[t.config.layout]}
              {t.name}
              {off && <PanelRightOpen className="size-3" />}
              {on && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-primary-hi" />}
            </button>
          );
        })}
        {!db.readOnly && <NewViewButton kind={kind} view={view} activeSaved={active.saved ? active : null} dirty={dirty} onSaved={setActiveId} calendarDocked={calendarDocked} onPick={(cfg) => { setActiveId("draft"); setView(cfg); }} />}
        {layout !== "calendar" && !calendarDocked && (
          <button type="button" onClick={onDockCalendar} className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold text-ink-3 hover:bg-white/8 hover:text-ink" title="Open the calendar beside this view">
            <PanelRightOpen className="size-3.5" /> Calendar beside
          </button>
        )}
      </div>

      {/* ---- Toolbar */}
      {toolbar && (
        <div className="flex flex-wrap items-center gap-1.5">
          {(layout === "table" || layout === "list") && <GroupMenu kind={kind} value={view.groupBy} onChange={(g) => set({ groupBy: g })} />}
          {layout === "board" && <GroupMenu kind={kind} value={view.boardBy} onChange={(g) => set({ boardBy: g })} board />}
          <FilterMenu kind={kind} view={view} set={set} />
          <SortMenu kind={kind} view={view} set={set} />
          <label className="flex items-center gap-2 px-2 text-xs text-ink-2">
            <Switch checked={view.showDone} onChange={(on) => set({ showDone: on })} label={`Show ${DONE_LABEL[kind].toLowerCase()}`} />
            {DONE_LABEL[kind]}
          </label>
          {layout === "table" && <ColumnsMenu kind={kind} view={view} set={set} />}
          {kind === "tasks" && layout === "table" && (
            <label className="flex items-center gap-2 px-2 text-xs text-ink-2" title="Show sub-items under their project and mission">
              <Switch checked={view.nest} onChange={(on) => set({ nest: on })} label="Show as a tree" /> Tree
            </label>
          )}
          {dirty && active.saved && <span className="text-[11px] text-ink-3">Changed · save from “Save view”</span>}
          <label className="ml-auto flex min-w-44 items-center gap-2 rounded-full bg-white/6 px-3 py-1.5">
            <Search className="size-3.5 text-ink-3" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search" className="w-full bg-transparent text-[13px] outline-none placeholder:text-ink-3" />
          </label>
        </div>
      )}

      {toolbar && view.filters.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {view.filters.map((f) => (
            <FilterChip key={f.id} kind={kind} filter={f} onChange={(nf) => set({ filters: view.filters.map((x) => (x.id === f.id ? nf : x)) })} onRemove={() => set({ filters: view.filters.filter((x) => x.id !== f.id) })} />
          ))}
          <button type="button" onClick={() => set({ filters: [] })} className="text-xs text-ink-3 hover:text-ink">Clear filters</button>
        </div>
      )}

      {kind === "tasks" && shown.size > 0 && !db.readOnly && (layout === "table" || layout === "list") && <BulkBar selected={shown} clear={() => setSelected(new Set())} />}

      {/* ---- The view */}
      {needsImport ? (
        <SwitchPanel />
      ) : dueCalendar ? (
        <DueCalendar rows={rows as DbTask[]} />
      ) : layout === "calendar" ? (
        <CalendarView />
      ) : kind === "tasks" ? (
        layout === "table" ? (
          <TaskTable rows={rows as DbTask[]} groups={view.groupBy ? (groups as never) : undefined} groupBy={view.groupBy} nest={view.nest} columns={visibleColumns(kind, view)} selected={shown} setSelected={setSelected} remember manual={!view.sorts.length} />
        ) : layout === "list" ? (
          <TaskList groups={groups as never} grouped={!!view.groupBy} selected={shown} setSelected={setSelected} />
        ) : layout === "board" ? (
          <BoardLayout kind={kind} rows={rows} by={view.boardBy} />
        ) : (
          <TimelineView hideDone={!view.showDone} query={search} />
        )
      ) : layout === "now" ? (
        kind === "sprints" ? <SprintNow /> : <BlockNow onOpenCalendar={onDockCalendar} />
      ) : layout === "table" ? (
        <RecordTable kind={kind} groups={groups} grouped={!!view.groupBy} columns={visibleColumns(kind, view)} />
      ) : layout === "list" ? (
        <RecordList kind={kind} groups={groups} grouped={!!view.groupBy} />
      ) : layout === "board" ? (
        <BoardLayout kind={kind} rows={rows} by={view.boardBy} />
      ) : (
        <PeriodTimeline kind={kind} rows={rows} />
      )}
      {toolbar && <p className="text-xs text-ink-3">{rows.length} of {allRows.length} shown</p>}
    </div>
  );
}

/** Before the switch the database is a copy of Notion: say so, and let it be refreshed. */
function PreviewBar() {
  const { data, act, flash } = useDb();
  const [busy, setBusy] = useState(false);
  const at = data.lastImport?.at;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-2xl px-4 py-2.5 text-[13px] glass ring-1 ring-warning/30">
      <span className="text-ink-2">
        <b className="font-semibold text-warning">Copy of your Notion board</b>
        {at && <> · copied {new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</>}
        {" · "}read-only until the board switches to Neon. Changes made in Notion show after an import.
      </span>
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const r = await act(importNotionNow());
          setBusy(false);
          if (r) flash(`Copied again: ${r.tasks} tasks, ${r.departments} departments, ${r.sprints} sprints.`);
        }}
        className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3 text-xs font-semibold text-white hover:bg-primary-hi disabled:opacity-50"
      >
        <DownloadCloud className="size-3.5" />
        {busy ? "Importing…" : "Import again"}
      </button>
    </div>
  );
}

// ---- New / saved views ---------------------------------------------------------------------

function NewViewButton({
  kind, view, activeSaved, dirty, onSaved, onPick, calendarDocked,
}: {
  kind: DbKind; view: ViewConfig; activeSaved: Tab | null; dirty: boolean; onSaved: (id: string) => void; onPick: (cfg: ViewConfig) => void; calendarDocked: boolean;
}) {
  const { act } = useDb();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [layout, setLayout] = useState<Layout>(view.layout);
  const layouts = LAYOUTS_FOR[DB_TYPE[kind]].filter((l) => !(l === "calendar" && calendarDocked));
  const updating = !!activeSaved && dirty;
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-72"
      anchor={
        <button
          type="button"
          onClick={() => {
            setName(updating ? activeSaved!.name : "");
            setLayout(view.layout);
            setOpen((o) => !o);
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs text-ink-3 hover:bg-white/6 hover:text-ink"
        >
          {updating || dirty ? <Save className="size-3.5" /> : <Plus className="size-3.5" />}
          {updating ? "Save view" : dirty ? "Save as view" : "New view"}
        </button>
      }
    >
      <form
        className="space-y-2 p-1"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return;
          const cfg = { ...view, db: kind, layout };
          const id = await act(saveDbView(updating ? activeSaved!.id : null, name, cfg));
          if (id) {
            onPick(cfg);
            onSaved(id);
          }
          setOpen(false);
        }}
      >
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="View name, e.g. This week's marketing" className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none" />
        <div className="grid grid-cols-3 gap-1">
          {layouts.map((l) => (
            <button key={l} type="button" onClick={() => setLayout(l)} className={cx("flex flex-col items-center gap-1 rounded-lg px-1 py-2 text-[11px]", layout === l ? "bg-primary/25 text-primary-hi ring-1 ring-primary/50" : "bg-white/5 text-ink-2 hover:bg-white/10")}>
              {LAYOUT_ICON[l]}
              {LAYOUT_LABELS[l]}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-ink-3">Keeps the current filters, sorts and grouping.</p>
        <div className="flex gap-2">
          <button type="submit" className="flex-1 rounded-lg bg-primary px-2 py-1.5 text-xs font-semibold text-white">{updating ? "Update view" : "Create view"}</button>
          {activeSaved && (
            <button
              type="button"
              aria-label="Delete this view"
              onClick={async () => {
                await act(deleteDbView(activeSaved.id));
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

// ---- Columns: show, hide and order -------------------------------------------------------------

function ColumnsMenu({ kind, view, set }: { kind: DbKind; view: ViewConfig; set: (p: Partial<ViewConfig>) => void }) {
  const shown = visibleColumns(kind, view);
  const all = COLUMNS[kind].filter((c) => c.key !== "name");
  const hiddenCols = all.filter((c) => !shown.includes(c.key));
  const [drag, setDrag] = useState<string | null>(null);
  const put = (next: string[]) => set({ columns: next });
  const move = (key: string, to: number) => {
    const rest = shown.filter((k) => k !== key);
    rest.splice(Math.max(0, Math.min(rest.length, to)), 0, key);
    put(rest);
  };
  const label = (k: string) => all.find((c) => c.key === k)?.label ?? k;
  return (
    <Menu label={`Columns · ${shown.length}`} icon={<Columns3 className="size-3.5" />}>
      {() => (
        <div className="space-y-2 p-1">
          <p className="px-1 text-[11px] uppercase tracking-wide text-ink-3">Shown, in order · drag or use the arrows</p>
          <ul className="space-y-0.5">
            <li className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] text-ink-3">
              <Lock className="size-3.5" /> {COLUMNS[kind][0].label} <span className="ml-auto text-[11px]">always first</span>
            </li>
            {shown.map((k, i) => (
              <li
                key={k}
                draggable
                onDragStart={() => setDrag(k)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => { if (drag && drag !== k) move(drag, i); setDrag(null); }}
                className={cx("flex cursor-grab items-center gap-2 rounded-lg px-2 py-1 text-[13px] hover:bg-white/8", drag === k && "opacity-50")}
              >
                <GripVertical className="size-3.5 shrink-0 text-ink-3" />
                <span className="min-w-0 flex-1 truncate">{label(k)}</span>
                <button type="button" aria-label={`Move ${label(k)} up`} disabled={i === 0} onClick={() => move(k, i - 1)} className="rounded p-0.5 text-ink-3 hover:bg-white/10 hover:text-ink disabled:opacity-30"><ArrowUp className="size-3.5" /></button>
                <button type="button" aria-label={`Move ${label(k)} down`} disabled={i === shown.length - 1} onClick={() => move(k, i + 1)} className="rounded p-0.5 text-ink-3 hover:bg-white/10 hover:text-ink disabled:opacity-30"><ArrowDown className="size-3.5" /></button>
                <button type="button" aria-label={`Hide ${label(k)}`} onClick={() => put(shown.filter((x) => x !== k))} className="rounded p-0.5 text-ink-3 hover:bg-white/10 hover:text-ink"><EyeOff className="size-3.5" /></button>
              </li>
            ))}
          </ul>
          {hiddenCols.length > 0 && (
            <>
              <p className="px-1 pt-1 text-[11px] uppercase tracking-wide text-ink-3">Hidden</p>
              <ul className="space-y-0.5">
                {hiddenCols.map((c) => (
                  <li key={c.key}>
                    <button type="button" onClick={() => put([...shown, c.key])} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-ink-2 hover:bg-white/8">
                      <Eye className="size-3.5 text-ink-3" /> {c.label}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {view.columns && (
            <button type="button" onClick={() => set({ columns: null })} className="w-full rounded-lg px-2 py-1.5 text-left text-[12px] text-ink-3 hover:bg-white/8 hover:text-ink">
              Reset to the view&apos;s columns
            </button>
          )}
        </div>
      )}
    </Menu>
  );
}

// ---- Menus ----------------------------------------------------------------------------------

function Menu({ label, icon, active, children }: { label: string; icon?: ReactNode; active?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-72"
      anchor={
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className={cx("inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-semibold hover:bg-white/8", active ? "bg-primary/15 text-primary-hi" : "text-ink-2 hover:text-ink")}
        >
          {icon}
          {label}
        </button>
      }
    >
      {children(() => setOpen(false))}
    </Popover>
  );
}

function MenuItem({ active, onClick, children, disabled }: { active?: boolean; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cx("block w-full rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-white/8 disabled:opacity-40", active && "text-primary-hi")}>
      {children}
    </button>
  );
}

function GroupMenu({ kind, value, onChange, board }: { kind: DbKind; value: string | null; onChange: (v: string | null) => void; board?: boolean }) {
  const cols = COLUMNS[kind].filter((c) => canGroup(c) && !(board && c.type === "date"));
  const current = columnOf(kind, value);
  return (
    <Menu label={board ? `Columns: ${current?.label ?? "pick"}` : current ? `Group: ${current.label}` : "Group"} icon={board ? <Columns3 className="size-3.5" /> : <LayoutList className="size-3.5" />} active={!!current && !board}>
      {(close) => (
        <>
          {!board && <MenuItem active={!value} onClick={() => { onChange(null); close(); }}>No grouping</MenuItem>}
          {cols.map((c) => (
            <MenuItem key={c.key} active={value === c.key} onClick={() => { onChange(c.key); close(); }}>
              {c.label}
              {c.type === "date" && <span className="ml-1 text-ink-3">by month</span>}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}

const opsFor = (c: Column<unknown>): { value: FilterOp; label: string }[] =>
  c.type === "text"
    ? [{ value: "contains", label: "contains" }, { value: "is_not", label: "doesn't contain" }, { value: "empty", label: "is empty" }, { value: "not_empty", label: "is not empty" }]
    : c.type === "date" || c.type === "number"
      ? [
          { value: "before", label: c.type === "number" ? "under" : "before" },
          { value: "after", label: c.type === "number" ? "over" : "after" },
          { value: "is", label: "is" },
          { value: "empty", label: "is empty" },
          { value: "not_empty", label: "is not empty" },
        ]
      : [{ value: "is", label: "is any of" }, { value: "is_not", label: "is none of" }, { value: "empty", label: "is empty" }, { value: "not_empty", label: "is not empty" }];

function FilterMenu({ kind, view, set }: { kind: DbKind; view: ViewConfig; set: (p: Partial<ViewConfig>) => void }) {
  return (
    <Menu label={view.filters.length ? `Filter · ${view.filters.length}` : "Filter"} icon={<FilterIcon className="size-3.5" />} active={view.filters.length > 0}>
      {(close) =>
        COLUMNS[kind].map((c) => (
          <MenuItem key={c.key} onClick={() => { set({ filters: [...view.filters, { id: `f${Date.now()}`, field: c.key, op: opsFor(c)[0].value, values: [] }] }); close(); }}>
            {c.label}
          </MenuItem>
        ))
      }
    </Menu>
  );
}

function FilterChip({ kind, filter, onChange, onRemove }: { kind: DbKind; filter: Filter; onChange: (f: Filter) => void; onRemove: () => void }) {
  const { ctx, currentSprintId } = useDb();
  const col = columnOf(kind, filter.field);
  const [open, setOpen] = useState(filter.values.length === 0 && filter.op !== "empty" && filter.op !== "not_empty");
  if (!col) return null;
  const opts = [...(col.key === "sprint" && currentSprintId ? [{ value: "current", label: "Current sprint (always)" }] : []), ...(col.options?.(ctx) ?? [])];
  const opLabel = opsFor(col).find((o) => o.value === filter.op)?.label ?? filter.op;
  const scalar = col.type === "text" || col.type === "date" || col.type === "number";
  const valueLabel =
    filter.op === "empty" || filter.op === "not_empty" ? "" : scalar ? (filter.values[0] ?? "…") : filter.values.map((v) => opts.find((o) => o.value === v)?.label ?? "?").join(", ") || "…";
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-72"
      anchor={
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 py-1 pl-3 pr-1.5 text-xs text-primary-hi ring-1 ring-primary/30">
          <button type="button" onClick={() => setOpen((o) => !o)} className="max-w-72 truncate">
            <b className="font-semibold">{col.label}</b> {opLabel} {valueLabel}
          </button>
          <button type="button" aria-label="Remove filter" onClick={onRemove} className="rounded-full p-0.5 hover:bg-white/10">
            <X className="size-3" />
          </button>
        </span>
      }
    >
      <div className="space-y-2 p-1">
        <select aria-label="Condition" value={filter.op} onChange={(e) => onChange({ ...filter, op: e.target.value as FilterOp })} className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]">
          {opsFor(col).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        {filter.op !== "empty" && filter.op !== "not_empty" &&
          (scalar ? (
            <input
              autoFocus
              type={col.type === "number" ? "number" : col.type === "date" ? "date" : "text"}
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

function SortMenu({ kind, view, set }: { kind: DbKind; view: ViewConfig; set: (p: Partial<ViewConfig>) => void }) {
  const cols = COLUMNS[kind];
  return (
    <Menu label={view.sorts.length ? `Sort · ${view.sorts.map((s) => columnOf(kind, s.field)?.label ?? s.field).join(", ")}` : "Sort"} icon={<ArrowDownUp className="size-3.5" />} active={view.sorts.length > 0}>
      {() => (
        <div className="space-y-1.5 p-1">
          {view.sorts.map((s, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <select aria-label="Sort by" value={s.field} onChange={(e) => set({ sorts: view.sorts.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)) })} className="min-w-0 flex-1 rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]">
                {cols.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
              <button type="button" onClick={() => set({ sorts: view.sorts.map((x, j) => (j === i ? { ...x, dir: x.dir === "asc" ? "desc" : "asc" } : x)) })} className="rounded-lg bg-white/8 px-2 py-1.5 text-[12px]">
                {s.dir === "asc" ? "Ascending" : "Descending"}
              </button>
              <button type="button" aria-label="Remove sort" onClick={() => set({ sorts: view.sorts.filter((_, j) => j !== i) })} className="rounded p-1 text-ink-3 hover:bg-white/8">
                <X className="size-3.5" />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => set({ sorts: [...view.sorts, { field: cols[1]?.key ?? cols[0].key, dir: "asc" }] })} className="w-full rounded-lg px-2 py-1.5 text-left text-[13px] text-primary-hi hover:bg-white/8">
            + Add a sort
          </button>
        </div>
      )}
    </Menu>
  );
}

/** Act on several selected tasks at once. Editing any selected row's cell does the same. */
function BulkBar({ selected, clear }: { selected: Set<string>; clear: () => void }) {
  const db = useDb();
  const { ctx } = db;
  const ids = [...selected];
  const apply = (patch: Parameters<typeof db.patchTasks>[0][number]["patch"]) => {
    db.patchTasks(ids.map((id) => ({ id, patch })));
    if (ids.length > 1) db.flash(`Changed ${ids.length} tasks.`);
  };
  // Only tasks have a priority: the projects and missions in a mixed selection are left as they are.
  const applyToTasks = (patch: Parameters<typeof db.patchTasks>[0][number]["patch"]) => {
    const only = ids.filter((id) => ctx.taskById.get(id)?.level === "task");
    if (!only.length) return db.flash("Only tasks have a priority: none of these is a task.");
    db.patchTasks(only.map((id) => ({ id, patch })));
    if (only.length < ids.length) db.flash(`Changed ${only.length} task${only.length === 1 ? "" : "s"}; projects and missions have no priority.`);
    else if (only.length > 1) db.flash(`Changed ${only.length} tasks.`);
  };
  // Lengths go on tasks: a project's or mission's length is the sum of the work under it.
  const leaves = ids.filter((id) => !db.data.tasks.some((t) => t.parentId === id));
  const statusCol = columnOf("tasks", "status")!;
  const prioCol = columnOf("tasks", "priority")!;
  const deptCol = columnOf("tasks", "department")!;
  return (
    // Floats at the bottom, so the rows don't jump down when the first one is ticked (Shift-click aims at them).
    <div className="animate-pop fixed bottom-5 left-1/2 z-40 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-wrap items-center gap-1 rounded-2xl px-3 py-1.5 text-xs shadow-2xl ring-1 ring-white/12 glass-strong">
      <b className="pr-1">{ids.length} selected</b>
      <Menu label="Status">{(close) => statusCol.options!(ctx).map((o) => <MenuItem key={o.value} onClick={() => { apply({ status: o.value }); close(); }}>{o.label}</MenuItem>)}</Menu>
      <Menu label="Sprint">
        {(close) => [
          <MenuItem key="none" onClick={() => { apply({ sprintId: null }); close(); }}>No sprint</MenuItem>,
          ...db.data.sprints
            .filter((s) => s.status === "Current" || s.status === "Next" || s.status === "Future")
            .map((s) => <MenuItem key={s.id} onClick={() => { apply({ sprintId: s.id }); close(); }}>{s.name} <span className="text-ink-3">· {s.status}</span></MenuItem>),
        ]}
      </Menu>
      <Menu label="Department">
        {(close) => deptCol.options!(ctx).map((o) => (
          <MenuItem key={o.value} onClick={() => {
            db.patchTasks(ids.map((id) => ({ id, patch: { departmentIds: [...new Set([...(ctx.taskById.get(id)?.departmentIds ?? []), o.value])] } })));
            close();
          }}>Add to {o.label}</MenuItem>
        ))}
      </Menu>
      <Menu label="Priority">{(close) => prioCol.options!(ctx).map((o) => <MenuItem key={o.value} onClick={() => { applyToTasks({ priority: o.value }); close(); }}>{o.label}</MenuItem>)}</Menu>
      <Menu label="Due">{(close) => <DueForm onApply={(due) => { apply({ due }); close(); }} />}</Menu>
      <Menu label="Length">
        {(close) => leaves.length ? [
          ...LENGTH_STEPS.map((m) => (
            <MenuItem key={m} onClick={() => {
              db.patchTasks(leaves.map((id) => ({ id, patch: { estMin: m } })));
              db.flash(`Length ${fmtMin(m)} on ${leaves.length} task${leaves.length === 1 ? "" : "s"}.`);
              close();
            }}>{fmtMin(m)}</MenuItem>
          )),
          leaves.length < ids.length && <p key="note" className="px-2 py-1 text-[11.5px] text-ink-3">Projects and missions add up the work under them, so they keep theirs.</p>,
        ] : <p className="px-2 py-1 text-[12.5px] text-ink-3">Only projects and missions are selected: their length is the work under them.</p>}
      </Menu>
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
      <span className="hidden pl-2 text-ink-3 2xl:inline">Edit any selected row to change all · Shift-click a range · ⌘-click takes what&apos;s under it</span>
      <button type="button" onClick={clear} className="pl-2 text-ink-3 hover:text-ink">Clear</button>
    </div>
  );
}

const fmtMin = (m: number) => (m < 60 ? `${m}m` : m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`);

function DueForm({ onApply }: { onApply: (due: string | null) => void }) {
  const [day, setDay] = useState("");
  return (
    <form className="space-y-2 p-1" onSubmit={(e) => { e.preventDefault(); if (day) onApply(day); }}>
      <input autoFocus type="date" aria-label="Due date for all selected" value={day} onChange={(e) => setDay(e.target.value)} className="w-full rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none [color-scheme:dark]" />
      <div className="flex gap-2">
        <button type="submit" disabled={!day} className="flex-1 rounded-lg bg-primary px-2 py-1.5 text-xs font-semibold text-white disabled:opacity-50">Set due date</button>
        <button type="button" onClick={() => onApply(null)} className="rounded-lg px-2 py-1.5 text-xs text-ink-3 hover:bg-white/8">Clear</button>
      </div>
    </form>
  );
}
