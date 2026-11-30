"use client";

import { useMemo, useState } from "react";
import { Archive, ArrowUpRight, Plus, RotateCcw } from "lucide-react";
import { createDbDepartment, updateDbDepartment } from "@/app/db-actions";
import { isDoneStatus } from "@/lib/config";
import { DEPARTMENT_COLORS } from "@/lib/db-types";
import { cx, Switch } from "../ui";
import { EditableText, Pill, Popover } from "./cells";
import { useDb } from "./DatabaseView";
import { COLOR_HEX, fmtLength } from "./query";

// The Departments database: your companies and areas. Each row rolls up the tasks related to it.

export function DepartmentsPanel() {
  const { data, act, readOnly, openTasks } = useDb();
  const [showArchived, setShowArchived] = useState(false);
  const [name, setName] = useState("");

  const stats = useMemo(() => {
    const m = new Map<string, { open: number; done: number; left: number; overdue: number; current: number }>();
    const today = new Date().toISOString().slice(0, 10);
    const current = data.sprints.find((s) => s.status === "Current")?.id;
    for (const t of data.tasks) {
      for (const d of t.departmentIds) {
        const s = m.get(d) ?? { open: 0, done: 0, left: 0, overdue: 0, current: 0 };
        if (isDoneStatus(t.status)) s.done++;
        else {
          s.open++;
          s.left += t.estMin ?? 0;
          if (t.due && t.due.slice(0, 10) < today) s.overdue++;
          if (current && t.sprintId === current) s.current++;
        }
        m.set(d, s);
      }
    }
    return m;
  }, [data.tasks, data.sprints]);

  const list = data.departments.filter((d) => showArchived || !d.archived);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {!readOnly && (
          <form
            className="flex items-center gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!name.trim()) return;
              await act(createDbDepartment(name.trim(), "gray"));
              setName("");
            }}
          >
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="New department or company" className="w-64 rounded-full bg-white/8 px-3 py-1.5 text-[13px] outline-none placeholder:text-ink-3" />
            <button type="submit" className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-white"><Plus className="size-3.5" /> Add</button>
          </form>
        )}
        <label className="ml-auto flex items-center gap-2 text-xs text-ink-2">
          <Switch checked={showArchived} onChange={setShowArchived} label="Show archived" /> Archived
        </label>
      </div>

      <div className="overflow-x-auto rounded-2xl glass scroll-thin">
        <table className="w-full min-w-[760px] border-collapse text-[13px]">
          <thead>
            <tr className="border-b border-white/8 text-left text-[11.5px] font-semibold uppercase tracking-wide text-ink-3">
              <th className="px-3 py-2">Department</th>
              <th className="w-24 px-2 py-2">Color</th>
              <th className="w-20 px-2 py-2">Open</th>
              <th className="w-24 px-2 py-2">This sprint</th>
              <th className="w-20 px-2 py-2">Overdue</th>
              <th className="w-24 px-2 py-2">Length left</th>
              <th className="w-44 px-2 py-2">Progress</th>
              <th className="w-28 px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {list.map((d) => {
              const s = stats.get(d.id) ?? { open: 0, done: 0, left: 0, overdue: 0, current: 0 };
              const pct = s.open + s.done ? Math.round((s.done / (s.open + s.done)) * 100) : 0;
              return (
                <tr key={d.id} className={cx("border-b border-white/5 hover:bg-white/[0.03]", d.archived && "opacity-50")}>
                  <td className="px-2 py-1">
                    {readOnly ? <span className="px-1.5 font-medium">{d.name}</span> : (
                      <EditableText label="Department name" value={d.name} className="font-medium" onSave={(v) => v && act(updateDbDepartment(d.id, { name: v }))} />
                    )}
                  </td>
                  <td className="px-2 py-1"><ColorPicker color={d.color} disabled={readOnly} onChange={(c) => act(updateDbDepartment(d.id, { color: c }))} /></td>
                  <td className="px-3 py-1 tabular-nums">{s.open}</td>
                  <td className="px-3 py-1 tabular-nums">{s.current}</td>
                  <td className={cx("px-3 py-1 tabular-nums", s.overdue > 0 && "text-danger-hi")}>{s.overdue}</td>
                  <td className="px-3 py-1 tabular-nums text-ink-2">{s.left ? fmtLength(s.left) : "–"}</td>
                  <td className="px-3 py-1">
                    <div className="flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/8">
                        <div className="h-full rounded-full" style={{ width: `${pct}%`, background: COLOR_HEX[d.color] ?? COLOR_HEX.gray }} />
                      </div>
                      <span className="w-9 text-right text-[11.5px] tabular-nums text-ink-3">{pct}%</span>
                    </div>
                  </td>
                  <td className="px-2 py-1">
                    <div className="flex items-center justify-end gap-1">
                      <button type="button" onClick={() => openTasks({ field: "department", id: d.id })} className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs text-primary-hi hover:bg-white/8">
                        Tasks <ArrowUpRight className="size-3" />
                      </button>
                      {!readOnly && (
                        <button type="button" aria-label={d.archived ? "Restore" : "Archive"} title={d.archived ? "Restore" : "Archive"} onClick={() => act(updateDbDepartment(d.id, { archived: !d.archived }))} className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-ink">
                          {d.archived ? <RotateCcw className="size-3.5" /> : <Archive className="size-3.5" />}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ColorPicker({ color, onChange, disabled }: { color: string; onChange: (c: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      open={open}
      onClose={() => setOpen(false)}
      width="w-44"
      anchor={
        <button type="button" disabled={disabled} onClick={() => setOpen((o) => !o)} className="rounded-md px-1 py-1 hover:bg-white/6">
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
