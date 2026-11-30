"use client";

import { useMemo, useState } from "react";
import { Plus } from "lucide-react";
import type { DbTask, ViewConfig } from "@/lib/db-types";
import { cx, LevelBadge, PriorityPill } from "../ui";
import { Pill } from "./cells";
import { useDb } from "./DatabaseView";
import { fmtLength, groupDefaults, groupTasks, isEmptyGroup } from "./query";

// Board layout: one column per value of a field. Drag a card to another column to change it.

export function TaskBoard({ rows, by }: { rows: DbTask[]; by: ViewConfig["boardBy"] }) {
  const db = useDb();
  const { data, lookup } = db;
  const groups = useMemo(() => groupTasks(rows, by, lookup, data.departments, data.sprints, by !== "sprint"), [rows, by, lookup, data.departments, data.sprints]);
  const [over, setOver] = useState<string | null>(null);

  const moveTo = (taskId: string, fromKey: string, toKey: string) => {
    if (fromKey === toKey || db.readOnly) return;
    const t = lookup.tasks.get(taskId);
    if (!t) return;
    const target = isEmptyGroup(toKey) ? null : toKey;
    switch (by) {
      case "status": if (target) db.patchTasks([{ id: taskId, patch: { status: target } }]); break;
      case "priority": db.patchTasks([{ id: taskId, patch: { priority: target } }]); break;
      case "level": db.patchTasks([{ id: taskId, patch: { level: target as DbTask["level"] } }]); break;
      case "sprint": db.patchTasks([{ id: taskId, patch: { sprintId: target } }]); break;
      case "department": {
        // Moving between departments swaps that one department, keeping any others.
        const rest = t.departmentIds.filter((d) => d !== fromKey);
        db.patchTasks([{ id: taskId, patch: { departmentIds: target ? [...new Set([...rest, target])] : rest } }]);
        break;
      }
    }
  };

  return (
    <div className="flex gap-3 overflow-x-auto pb-2 scroll-thin">
      {groups.map((g) => (
        <section
          key={g.key}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(g.key);
          }}
          onDragLeave={() => setOver((o) => (o === g.key ? null : o))}
          onDrop={(e) => {
            e.preventDefault();
            setOver(null);
            const [id, from] = e.dataTransfer.getData("text/plain").split("|");
            if (id) moveTo(id, from, g.key);
          }}
          className={cx("flex w-72 shrink-0 flex-col gap-2 rounded-2xl p-2 glass transition-colors", over === g.key && "ring-2 ring-primary/50")}
        >
          <header className="flex items-center gap-2 px-1 pt-1">
            {isEmptyGroup(g.key) ? <span className="text-[13px] font-semibold text-ink-3">{g.label}</span> : <Pill label={g.label} color={g.color ?? "gray"} />}
            <span className="text-xs text-ink-3">{g.tasks.length}</span>
          </header>
          {g.tasks.map((t) => (
            <article
              key={t.id}
              data-task-id={t.id}
              draggable={!db.readOnly}
              onDragStart={(e) => e.dataTransfer.setData("text/plain", `${t.id}|${g.key}`)}
              className="cursor-grab space-y-1.5 rounded-xl bg-white/[0.05] p-2.5 ring-1 ring-white/8 hover:bg-white/[0.08] active:cursor-grabbing"
            >
              <p className="text-[13px] font-medium leading-snug">{t.name}</p>
              <div className="flex flex-wrap items-center gap-1">
                <LevelBadge level={t.level} />
                <PriorityPill p={t.priority} />
                {t.due && <span className="text-[11px] text-ink-3">Due {t.due.slice(5, 10)}</span>}
                {t.estMin !== null && <span className="text-[11px] text-ink-3">{fmtLength(t.estMin)}</span>}
              </div>
              {by !== "department" && t.departmentIds.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {t.departmentIds.map((id) => {
                    const d = lookup.departments.get(id);
                    return d ? <Pill key={id} label={d.name} color={d.color} /> : null;
                  })}
                </div>
              )}
            </article>
          ))}
          <QuickAdd groupKey={g.key} by={by} />
        </section>
      ))}
    </div>
  );
}

function QuickAdd({ groupKey, by }: { groupKey: string; by: ViewConfig["boardBy"] }) {
  const db = useDb();
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  if (db.readOnly) return null;
  const d = groupDefaults(by, groupKey);
  const submit = async () => {
    const n = name.trim();
    setName("");
    if (!n) return setOpen(false);
    await db.createTasks([
      { tempId: `tmp-${Date.now()}`, name: n, status: d.status, priority: d.priority, level: d.level ?? "task", departmentIds: d.departmentIds, sprintId: d.sprintId === undefined ? db.currentSprintId : d.sprintId },
    ]);
  };
  return open ? (
    <input
      autoFocus
      value={name}
      onChange={(e) => setName(e.target.value)}
      onBlur={submit}
      onKeyDown={(e) => e.key === "Enter" && submit()}
      placeholder="Task name"
      className="rounded-lg bg-white/8 px-2 py-1.5 text-[13px] outline-none ring-1 ring-primary/50"
    />
  ) : (
    <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] text-ink-3 hover:bg-white/6 hover:text-ink">
      <Plus className="size-3.5" /> New
    </button>
  );
}
