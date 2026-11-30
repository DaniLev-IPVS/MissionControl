"use client";

import { useMemo, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, History, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { createDbSprint, deleteDbSprint, rolloverNow, saveDbSprintSettings, updateDbSprint } from "@/app/db-actions";
import { isDoneStatus } from "@/lib/config";
import { DEFAULT_VIEW, SPRINT_STATUSES, type DbSprint, type DbTask, type ViewConfig } from "@/lib/db-types";
import { cx, Switch } from "../ui";
import { EditableText, Pill, PickerCell, Popover } from "./cells";
import { useDb } from "./DatabaseView";
import { fmtLength, sprintRank } from "./query";
import { TaskTable } from "./TaskTable";

// The Sprints database as a board: Current up top, then what's ahead, then what's behind.
// Each sprint shows its dates, goal, progress and the tasks related to it.

const STATUS_COLOR: Record<DbSprint["status"], string> = { Current: "blue", Next: "purple", Future: "gray", Last: "yellow", Past: "brown" };

function workdaysLeft(end: string | null, today: string) {
  if (!end || end < today) return 0;
  let n = 0;
  const d = new Date(`${today}T12:00:00Z`);
  const stop = new Date(`${end}T12:00:00Z`);
  while (d <= stop) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return n;
}

export function SprintsPanel() {
  const { data, act, readOnly, flash } = useDb();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const today = new Date().toISOString().slice(0, 10);

  const bySprint = useMemo(() => {
    const m = new Map<string, DbTask[]>();
    for (const t of data.tasks) if (t.sprintId) m.set(t.sprintId, [...(m.get(t.sprintId) ?? []), t]);
    return m;
  }, [data.tasks]);

  const sorted = [...data.sprints].sort((a, b) => sprintRank(a) - sprintRank(b) || (a.status === "Past" ? (b.startDate ?? "").localeCompare(a.startDate ?? "") : (a.startDate ?? "").localeCompare(b.startDate ?? "")));
  const current = sorted.filter((s) => s.status === "Current");
  const ahead = sorted.filter((s) => s.status === "Next" || s.status === "Future");
  const behind = sorted.filter((s) => s.status === "Last" || s.status === "Past");
  const s = data.sprintSettings;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly && (
          <>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                const r = await act(rolloverNow());
                setBusy(false);
                if (r) flash(r.length ? r.join(" ") : "Sprints are up to date.");
              }}
              className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-xs font-semibold hover:bg-white/15 disabled:opacity-50"
            >
              <RefreshCw className={cx("size-3.5", busy && "animate-spin")} /> Check sprints now
            </button>
            <button
              type="button"
              onClick={() => {
                const last = [...data.sprints].sort((a, b) => (b.endDate ?? "").localeCompare(a.endDate ?? ""))[0];
                const start = last?.endDate ? addDays(last.endDate, 1) : today;
                act(createDbSprint({ name: `Sprint ${(Math.max(0, ...data.sprints.map((x) => x.number ?? 0)) || 0) + 1}`, startDate: start, endDate: addDays(start, s.lengthDays - 1), status: "Future" }));
              }}
              className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold text-ink-2 hover:bg-white/8"
            >
              <Plus className="size-3.5" /> New sprint
            </button>
            <Popover
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              width="w-80"
              anchor={
                <button type="button" onClick={() => setSettingsOpen((o) => !o)} className="inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold text-ink-2 hover:bg-white/8">
                  <Settings2 className="size-3.5" /> Automation
                </button>
              }
            >
              <div className="space-y-3 p-2 text-[13px]">
                <label className="flex items-center justify-between gap-3">
                  Sprint length (days)
                  <input
                    type="number"
                    min={1}
                    max={60}
                    defaultValue={s.lengthDays}
                    onBlur={(e) => Number(e.target.value) !== s.lengthDays && act(saveDbSprintSettings({ lengthDays: Number(e.target.value) }))}
                    className="w-16 rounded-lg bg-white/8 px-2 py-1 text-right outline-none"
                  />
                </label>
                <label className="flex items-start justify-between gap-3">
                  <span>Carry unfinished tasks into the next sprint when a sprint ends</span>
                  <Switch checked={s.carryOver} onChange={(on) => act(saveDbSprintSettings({ carryOver: on }))} label="Carry over" />
                </label>
                <label className="flex items-start justify-between gap-3">
                  <span>File open tasks with no sprint into the sprint their due date falls in</span>
                  <Switch checked={s.assignByDue} onChange={(on) => act(saveDbSprintSettings({ assignByDue: on }))} label="Assign by due date" />
                </label>
                <p className="text-xs text-ink-3">
                  Sprints roll over by themselves: when the current one ends, the next starts, and there&apos;s always one Next and one Future sprint ready.
                </p>
              </div>
            </Popover>
          </>
        )}
      </div>

      {current.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Current</h3>
          {current.map((sp) => <SprintCard key={sp.id} sprint={sp} tasks={bySprint.get(sp.id) ?? []} today={today} big />)}
        </section>
      )}
      {ahead.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Ahead</h3>
          <div className="grid gap-3 lg:grid-cols-2">{ahead.map((sp) => <SprintCard key={sp.id} sprint={sp} tasks={bySprint.get(sp.id) ?? []} today={today} />)}</div>
        </section>
      )}
      {behind.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-ink-3">Behind</h3>
          <div className="grid gap-3 lg:grid-cols-2">{behind.map((sp) => <SprintCard key={sp.id} sprint={sp} tasks={bySprint.get(sp.id) ?? []} today={today} />)}</div>
        </section>
      )}

      {data.sprintLog.length > 0 && (
        <section className="rounded-2xl p-4 glass">
          <h3 className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-ink-3"><History className="size-3.5" /> What the automation did</h3>
          <ul className="space-y-1 text-[13px] text-ink-2">
            {data.sprintLog.slice(0, 10).map((l) => (
              <li key={l.id}><span className="mr-2 text-xs text-ink-3">{new Date(l.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>{l.summary}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function addDays(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function SprintCard({ sprint, tasks, today, big = false }: { sprint: DbSprint; tasks: DbTask[]; today: string; big?: boolean }) {
  const { act, readOnly, openTasks } = useDb();
  const [open, setOpen] = useState(big);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const done = tasks.filter((t) => isDoneStatus(t.status)).length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const left = tasks.reduce((a, t) => a + (isDoneStatus(t.status) ? 0 : (t.estMin ?? 0)), 0);
  const noLength = tasks.filter((t) => !isDoneStatus(t.status) && t.estMin === null).length;
  const days = sprint.status === "Current" ? workdaysLeft(sprint.endDate, today) : 0;
  const view: ViewConfig = { ...DEFAULT_VIEW, groupBy: "status", showDone: true, hidden: ["sprint", "createdAt", "doneAt", "parent"] };
  const save = (patch: Parameters<typeof updateDbSprint>[1]) => act(updateDbSprint(sprint.id, patch));

  return (
    <article className={cx("rounded-2xl glass", big ? "p-4" : "p-3")}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <button type="button" aria-label={open ? "Hide tasks" : "Show tasks"} onClick={() => setOpen((o) => !o)} className="rounded p-0.5 text-ink-3 hover:bg-white/8">
              {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            </button>
            <div className={cx("min-w-0 flex-1", big ? "text-lg font-semibold" : "font-semibold")}>
              {readOnly ? sprint.name : <EditableText label="Sprint name" value={sprint.name} onSave={(v) => v && save({ name: v })} />}
            </div>
            {readOnly ? <Pill label={sprint.status} color={STATUS_COLOR[sprint.status]} /> : (
              <div className="w-28">
                <PickerCell label="Sprint status" allowEmpty={false} display={<Pill label={sprint.status} color={STATUS_COLOR[sprint.status]} />} selected={[sprint.status]}
                  options={SPRINT_STATUSES.map((st) => ({ value: st, label: st, color: STATUS_COLOR[st] }))} onChange={(v) => v[0] && save({ status: v[0] })} />
              </div>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2 pl-7 text-xs text-ink-3">
            <input type="date" aria-label="Start date" disabled={readOnly} value={sprint.startDate ?? ""} onChange={(e) => save({ startDate: e.target.value || null })} className="rounded bg-transparent px-1 [color-scheme:dark] hover:bg-white/6" />
            →
            <input type="date" aria-label="End date" disabled={readOnly} value={sprint.endDate ?? ""} onChange={(e) => save({ endDate: e.target.value || null })} className="rounded bg-transparent px-1 [color-scheme:dark] hover:bg-white/6" />
            {sprint.status === "Current" && <span className="text-ink-2">{days} working day{days === 1 ? "" : "s"} left</span>}
          </div>
          {(big || sprint.goal) && (
            <div className="mt-1 pl-7 text-[13px] text-ink-2">
              {readOnly ? sprint.goal : <EditableText label="Sprint goal" value={sprint.goal} placeholder="Add a sprint goal" onSave={(v) => save({ goal: v })} />}
            </div>
          )}
        </div>
        <div className="flex items-center gap-4 text-xs">
          <Stat label="Tasks" value={`${done}/${tasks.length}`} />
          <Stat label="Work left" value={fmtLength(left) || "–"} hint={noLength ? `${noLength} without a length` : undefined} />
          {sprint.status === "Current" && days > 0 && left > 0 && (
            <Stat label="Per day" value={fmtLength(Math.round(left / days))} warn={left / days > 6 * 60} />
          )}
          <button type="button" onClick={() => openTasks({ field: "sprint", id: sprint.id })} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-primary-hi hover:bg-white/8">
            Open <ArrowUpRight className="size-3" />
          </button>
          {!readOnly && sprint.status !== "Current" && (
            <button
              type="button"
              aria-label="Delete sprint"
              onClick={() => confirm(`Delete ${sprint.name}? Its ${tasks.length} task${tasks.length === 1 ? "" : "s"} keep existing, without a sprint.`) && act(deleteDbSprint(sprint.id))}
              className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-danger-hi"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      </div>
      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/8">
        <div className="h-full rounded-full bg-success" style={{ width: `${pct}%` }} />
      </div>
      {open && (
        <div className="mt-3">
          {tasks.length ? (
            <TaskTable rows={tasks} view={view} selected={selected} setSelected={setSelected} />
          ) : (
            <p className="text-[13px] text-ink-3">No tasks in this sprint yet. Pick a sprint in a task&apos;s Sprint column, or select tasks in the Tasks tab and use Sprint.</p>
          )}
        </div>
      )}
    </article>
  );
}

function Stat({ label, value, hint, warn }: { label: string; value: string; hint?: string; warn?: boolean }) {
  return (
    <div title={hint}>
      <div className="text-[10.5px] uppercase tracking-wide text-ink-3">{label}</div>
      <div className={cx("font-semibold tabular-nums", warn ? "text-warning" : "text-ink")}>{value}</div>
      {hint && <div className="text-[10.5px] text-warning">{hint}</div>}
    </div>
  );
}
