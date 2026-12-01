"use client";

import { useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import { LEVEL_LABELS, PRIORITIES, STATUS_GROUPS } from "@/lib/config";
import { delegate, laneOf, undelegate } from "@/lib/flow";
import type { Task, TaskPatch } from "@/lib/types";
import { FrameSection } from "./FrameFields";
import { LANE_LABELS } from "./TaskCard";
import { DeptChip, ExpectByField, IdleTimer, LevelBadge, Switch, cx, markDone, useLatest, useMC } from "./ui";

export function DetailsDrawer({ task, onClose }: { task: Task; onClose: () => void }) {
  const { apply, tasks, taskById, titleOf, deptName, today } = useMC();
  const ref = useRef<HTMLDivElement>(null);
  const [name, setName] = useState(task.name);
  const [editedFor, setEditedFor] = useState(task.id);
  if (editedFor !== task.id) {
    setEditedFor(task.id);
    setName(task.name);
  }

  const close = useLatest(onClose);
  // Focus once on open; the board refreshes every 2s and must not pull focus out of a field.
  useEffect(() => {
    ref.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [close]);

  const save = (patch: TaskPatch) => apply({ changes: [{ id: task.id, patch }], creates: [] });

  // Breadcrumb: Project > Mission > Task
  const chain: { id: string; name: string; level: string }[] = [];
  let cur = task.parentId;
  for (let i = 0; cur && i < 4; i++) {
    const p = taskById(cur);
    chain.unshift({ id: cur, name: p?.name ?? titleOf(cur), level: p?.level ? LEVEL_LABELS[p.level] : "" });
    cur = p?.parentId ?? null;
  }

  const lane = laneOf(task, today);
  const idleLines = task.idleLog ? task.idleLog.split("\n").filter(Boolean).reverse() : [];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-md" onMouseDown={onClose}>
      <aside
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-label="Task details"
        onMouseDown={(e) => e.stopPropagation()}
        className="animate-pop scroll-thin flex h-full w-full max-w-md flex-col gap-5 overflow-y-auto rounded-l-[28px] p-6 glass-sheet outline-none"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <LevelBadge level={task.level} />
            <span className="rounded-full px-2 py-0.5 text-[11px] font-semibold text-ink-2 glass-chip">{LANE_LABELS[lane]}</span>
          </div>
          <button onClick={onClose} aria-label="Close details" className="rounded-full p-1.5 text-ink-3 hover:bg-white/10 hover:text-ink">
            <X className="size-4" />
          </button>
        </div>

        <textarea
          aria-label="Task name"
          value={name}
          rows={2}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name.trim() !== task.name && save({ name: name.trim() })}
          className="-mx-2 resize-none rounded-xl bg-transparent px-2 py-1 text-xl font-semibold leading-snug text-ink hover:bg-white/5 focus:bg-white/5"
        />

        {chain.length > 0 && (
          <nav aria-label="Parents" className="flex flex-wrap items-center gap-1 text-xs text-ink-3">
            {chain.map((c, i) => (
              <span key={c.id} className="inline-flex items-center gap-1">
                {i > 0 && <span>›</span>}
                <span className="text-ink-3">{c.level}</span>
                <span className="text-ink-2">{c.name}</span>
              </span>
            ))}
          </nav>
        )}

        <FrameSection key={task.id} task={task} />

        <dl className="grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-3 text-sm">
          <dt className="self-start pt-1.5 text-ink-3">Status</dt>
          <dd>
            <StatusPicker
              task={task}
              // Done goes through the same action as the Done buttons, so it counts as Signal or Noise.
              onPick={(v) => v !== task.status && (v === "Done" ? markDone({ tasks, today, apply }, task) : save({ status: v }))}
            />
          </dd>
          {task.level === "task" || !task.level ? (
            <>
              <dt className="text-ink-3">Priority</dt>
              <dd>
                <Select
                  value={task.priority ?? ""}
                  onChange={(v) => save({ priority: v || null })}
                  options={["", ...PRIORITIES]}
                  label="Priority"
                />
              </dd>
            </>
          ) : null}
          <dt className="text-ink-3">Due</dt>
          <dd>
            <input
              type="date"
              value={task.due ?? ""}
              onChange={(e) => save({ due: e.target.value || null })}
              aria-label="Due date"
              className="h-9 rounded-xl bg-white/5 px-3 text-sm ring-1 ring-white/10"
            />
          </dd>
          <dt className="text-ink-3">Department</dt>
          <dd className="flex flex-wrap gap-1.5">
            {task.departmentIds.length ? (
              task.departmentIds.map((id) => <DeptChip key={id} id={id} name={deptName(id)} />)
            ) : (
              <span className="text-ink-3">None</span>
            )}
          </dd>
          <dt className="text-ink-3">Pop-up (noise)</dt>
          <dd>
            <label className="inline-flex cursor-pointer items-center gap-2">
              <input type="checkbox" checked={task.noise} onChange={(e) => save({ noise: e.target.checked })} className="size-4 accent-[#e89558]" />
              <span className="text-ink-2">{task.noise ? "Unplanned / pop-up" : "Planned"}</span>
            </label>
          </dd>
          <dt className="text-ink-3">Delegated</dt>
          <dd className="flex items-center gap-2">
            <Switch
              checked={!!task.delegatedAt}
              onChange={(on) => apply(on ? delegate(tasks, task, today) : undelegate(task))}
              label="Delegated to someone"
            />
            <span className="text-ink-2">
              {task.delegatedAt
                ? `Someone else is on it, since ${new Date(task.delegatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`
                : "No, it's on me"}
            </span>
          </dd>
          {task.delegatedAt && (
            <>
              <dt className="text-ink-3">Answer by</dt>
              <dd>
                <ExpectByField task={task} />
              </dd>
            </>
          )}
          <dt className="text-ink-3">Sprint</dt>
          <dd className="text-ink-2">{task.sprintId ? titleOf(task.sprintId) : "None"}</dd>
          <dt className="text-ink-3">Estimate</dt>
          <dd className="text-ink-2">{task.estMin ? `${task.estMin} min` : "None"}</dd>
          <dt className="text-ink-3">Order</dt>
          <dd className="font-mono text-ink-2">{task.focusOrder ?? "None"}</dd>
        </dl>

        <section className="rounded-2xl p-4 glass-chip">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-bold uppercase tracking-wider text-ink-3">Idle time</h3>
            <span className="font-mono text-sm font-semibold text-ink">{fmtMinutes(task.idleMinutes)}</span>
          </div>
          {task.idleSince && (
            <div className="mt-2">
              <IdleTimer task={task} />
            </div>
          )}
          {idleLines.length > 0 ? (
            <ul className="scroll-thin mt-3 max-h-40 space-y-1 overflow-y-auto font-mono text-xs text-ink-2">
              {idleLines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-xs text-ink-3">No idle periods yet.</p>
          )}
        </section>

        {task.url && (
          <a
            href={task.url}
            target="_blank"
            rel="noreferrer"
            className="mt-auto inline-flex h-10 items-center justify-center gap-2 rounded-full text-sm font-semibold text-ink-2 glass-chip hover:text-ink"
          >
            Open in Notion <ExternalLink className="size-3.5" />
          </a>
        )}
      </aside>
    </div>
  );
}

// Shared boards (Influity) have no "Under Review" / "Fulfilled": they'd come back as In Progress.
const SHARED_ONLY_MISSING = new Set(["Under Review", "Fulfilled"]);
const GROUP_LABEL: Record<keyof typeof STATUS_GROUPS, string> = {
  todo: "To do",
  blocked: "Blocked",
  doing: "Doing",
  done: "Done",
};
const GROUP_TONE: Record<keyof typeof STATUS_GROUPS, string> = {
  todo: "bg-white/15 text-ink ring-white/30",
  blocked: "bg-danger/20 text-danger-hi ring-danger/50",
  doing: "bg-primary/25 text-primary-hi ring-primary/50",
  done: "bg-success/20 text-success ring-success/50",
};

/** Every status as a chip, grouped by stage: one click, nothing to open or close. */
function StatusPicker({ task, onPick }: { task: Task; onPick: (status: string) => void }) {
  const shared = task.board && task.board !== "personal";
  return (
    <div role="radiogroup" aria-label="Status" className="space-y-1.5">
      {(Object.keys(STATUS_GROUPS) as (keyof typeof STATUS_GROUPS)[]).map((g) => (
        <div key={g} className="flex items-start gap-1.5">
          <span className="w-14 shrink-0 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-ink-3">{GROUP_LABEL[g]}</span>
          <div className="flex flex-1 flex-wrap gap-1">
          {STATUS_GROUPS[g]
            .filter((st) => !(shared && SHARED_ONLY_MISSING.has(st)))
            .map((st) => {
              const on = task.status === st;
              return (
                <button
                  key={st}
                  role="radio"
                  aria-checked={on}
                  onClick={() => onPick(st)}
                  className={cx(
                    "h-7 rounded-full px-2.5 text-xs font-semibold transition-colors",
                    on ? cx("ring-1", GROUP_TONE[g]) : "text-ink-2 glass-chip hover:bg-white/12 hover:text-ink",
                  )}
                >
                  {st}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function Select({
  value,
  onChange,
  options,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  options: readonly string[];
  label: string;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="h-9 rounded-xl bg-white/5 px-3 text-sm ring-1 ring-white/10"
    >
      {options.map((o) => (
        <option key={o} value={o}>
          {o || "None"}
        </option>
      ))}
    </select>
  );
}

export function fmtMinutes(m: number) {
  if (!m) return "0 min";
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m} min`;
}
