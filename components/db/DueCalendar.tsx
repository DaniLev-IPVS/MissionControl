"use client";

import { useMemo, useState, type DragEvent } from "react";
import { ChevronLeft, ChevronRight, PanelRightOpen } from "lucide-react";
import { isDoneStatus } from "@/lib/config";
import type { DbTask } from "@/lib/db-types";
import { cx, LevelBadge } from "../ui";
import { useDb } from "./DatabaseView";
import { treeHue } from "./query";

// Tasks on a month by their due date. Drag a task to another day to move its due date, onto
// "No date" to clear it, or from "No date" onto a day to give it one. The day-by-day planner
// (meetings, focus blocks) is the calendar in the side panel.

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function DueCalendar({ rows, onOpenPlanner }: { rows: DbTask[]; onOpenPlanner?: () => void }) {
  const db = useDb();
  const today = db.ctx.today;
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const [over, setOver] = useState<string | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);

  const { weeks, byDay, undated } = useMemo(() => {
    const [y, m] = month.split("-").map(Number);
    const first = new Date(y, m - 1, 1);
    const start = new Date(first);
    start.setDate(1 - ((first.getDay() + 6) % 7)); // back to Monday
    const weeks: string[][] = [];
    const cur = new Date(start);
    do {
      const w: string[] = [];
      for (let i = 0; i < 7; i++) {
        w.push(dayKey(cur));
        cur.setDate(cur.getDate() + 1);
      }
      weeks.push(w);
    } while (cur.getMonth() === m - 1);
    const byDay = new Map<string, DbTask[]>();
    const undated: DbTask[] = [];
    for (const t of rows) {
      const d = t.due?.slice(0, 10);
      if (!d) {
        if (!isDoneStatus(t.status)) undated.push(t);
        continue;
      }
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d)!.push(t);
    }
    for (const list of byDay.values()) list.sort((a, b) => Number(isDoneStatus(a.status)) - Number(isDoneStatus(b.status)) || a.position - b.position);
    return { weeks, byDay, undated };
  }, [month, rows]);

  const shift = (n: number) => {
    const [y, m] = month.split("-").map(Number);
    const d = new Date(y, m - 1 + n, 1);
    setMonth(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`);
  };
  const label = new Date(`${month}-01T12:00:00`).toLocaleDateString("en-GB", { month: "long", year: "numeric" });

  const drop = (target: string | null) => (e: DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain") || dragId;
    setOver(null);
    setDragId(null);
    const t = id ? db.ctx.taskById.get(id) : null;
    if (!t || (t.due?.slice(0, 10) ?? null) === target) return;
    db.patchTasks([{ id: t.id, patch: { due: target } }]);
  };
  const zone = (key: string) => ({
    onDragOver: (e: DragEvent) => {
      if (db.readOnly) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (over !== key) setOver(key);
    },
    onDragLeave: () => setOver((o) => (o === key ? null : o)),
  });

  const chip = (t: DbTask) => {
    const done = isDoneStatus(t.status);
    const overdue = !done && !!t.due && t.due.slice(0, 10) < today;
    return (
      <div
        key={t.id}
        data-task-id={t.id}
        draggable={!db.readOnly}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", t.id);
          setDragId(t.id);
        }}
        onDragEnd={() => {
          setDragId(null);
          setOver(null);
        }}
        title={`${t.name}${t.status ? ` · ${t.status}` : ""}${db.readOnly ? "" : " · drag to another day"}`}
        className={cx(
          "flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] leading-tight ring-1 ring-white/8 bg-white/[0.05]",
          !db.readOnly && "cursor-grab active:cursor-grabbing hover:bg-white/10",
          done && "opacity-50 line-through",
          overdue && "ring-danger/50",
          dragId === t.id && "opacity-30",
        )}
      >
        <span className="size-1.5 shrink-0 rounded-full" style={{ background: `hsl(${treeHue(t.parentId ?? t.id)} 85% 65%)` }} />
        <span className="min-w-0 flex-1 truncate">{t.name}</span>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3 lg:flex-row">
      <section className="min-w-0 flex-1 overflow-hidden rounded-2xl glass">
        <header className="flex items-center gap-2 border-b border-white/8 px-3 py-2">
          <button type="button" aria-label="Previous month" onClick={() => shift(-1)} className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-ink"><ChevronLeft className="size-4" /></button>
          <h3 className="min-w-36 text-center text-sm font-semibold">{label}</h3>
          <button type="button" aria-label="Next month" onClick={() => shift(1)} className="rounded-full p-1.5 text-ink-3 hover:bg-white/8 hover:text-ink"><ChevronRight className="size-4" /></button>
          <button type="button" onClick={() => setMonth(today.slice(0, 7))} className="rounded-full px-2.5 py-1 text-xs font-semibold text-ink-3 hover:bg-white/8 hover:text-ink">Today</button>
          <span className="ml-auto hidden text-xs text-ink-3 sm:inline">{db.readOnly ? "Due dates" : "Drag a task to another day to move its due date"}</span>
          {onOpenPlanner && (
            <button type="button" onClick={onOpenPlanner} className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold text-ink-3 hover:bg-white/8 hover:text-ink" title="The day planner with meetings and focus blocks">
              <PanelRightOpen className="size-3.5" /> Planner
            </button>
          )}
        </header>
        <div className="grid grid-cols-7 border-b border-white/6 text-[11px] font-semibold uppercase tracking-wide text-ink-3">
          {WEEKDAYS.map((d) => <div key={d} className="px-2 py-1.5">{d}</div>)}
        </div>
        {weeks.map((w) => (
          <div key={w[0]} className="grid grid-cols-7 border-b border-white/5 last:border-0">
            {w.map((d) => {
              const inMonth = d.startsWith(month);
              const list = byDay.get(d) ?? [];
              return (
                <div
                  key={d}
                  {...zone(d)}
                  onDrop={drop(d)}
                  className={cx(
                    "min-h-28 min-w-0 space-y-1 border-r border-white/5 p-1.5 last:border-r-0",
                    !inMonth && "bg-black/20",
                    over === d && "bg-primary/12 outline outline-1 -outline-offset-1 outline-primary/60",
                  )}
                >
                  <div className={cx("text-right text-[11px]", d === today ? "font-bold text-primary-hi" : inMonth ? "text-ink-2" : "text-ink-3/60")}>
                    {d === today ? <span className="rounded-full bg-primary px-1.5 py-0.5 text-white">{Number(d.slice(8))}</span> : Number(d.slice(8))}
                  </div>
                  {list.slice(0, 6).map(chip)}
                  {list.length > 6 && <p className="px-1 text-[10.5px] text-ink-3">+{list.length - 6} more</p>}
                </div>
              );
            })}
          </div>
        ))}
      </section>

      <aside
        {...zone("none")}
        onDrop={drop(null)}
        className={cx("w-full shrink-0 space-y-1 self-start rounded-2xl p-2 glass lg:w-60", over === "none" && "outline outline-1 outline-primary/60")}
      >
        <p className="px-1 pb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3">No date · {undated.length}</p>
        <div className="scroll-thin max-h-[60vh] space-y-1 overflow-y-auto">
          {undated.slice(0, 200).map((t) => (
            <div key={t.id} className="flex items-center gap-1">
              <LevelBadge level={t.level} />
              <div className="min-w-0 flex-1">{chip(t)}</div>
            </div>
          ))}
          {!undated.length && <p className="px-1 py-2 text-xs text-ink-3">Every open task here has a date. Drag one here to clear its date.</p>}
        </div>
      </aside>
    </div>
  );
}
