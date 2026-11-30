"use client";

import { useMemo, useState } from "react";
import { Check, Compass, Info, Play, Zap } from "lucide-react";
import { isDelegated, laneOf, lowestLevel, makeMain, sections, type Lane } from "@/lib/flow";
import type { Task } from "@/lib/types";
import { KnowHowCheck, Segmented, cx, deptHue, useMC } from "./ui";

// The day split by know-how. Tasks you already know how to do need no discovery, so they go fast
// done back to back; the ones you don't know how to do are slower because you figure them out as
// you go, so they want focused time. The yellow check on any task decides which side it is on.

type Scope = "today" | "all";

const LANE_NAME: Record<Lane, string> = {
  main: "Main",
  dashboard: "Next in line",
  today: "Today",
  detour: "Working on noise",
  noise: "Noise",
  backlog: "To-do",
};

export function KnowHowView({ visible }: { visible: (t: Task) => boolean }) {
  const { tasks, today } = useMC();
  const [scope, setScope] = useState<Scope>("today");

  const list = useMemo(() => {
    const s = sections(tasks, today);
    // The day: Main, Next in line, Today and noise you're working on. Delegated work is in
    // someone else's hands, so it isn't yours to batch.
    const day = [s.main, ...s.dashboard, ...s.today, ...s.detour].filter((t): t is Task => !!t && !isDelegated(t));
    if (scope === "today") return day.filter(visible);
    // Everything open: the day first, then noise and the to-do list. Only the lowest level, since
    // a project or mission is done through its tasks.
    const lowest = new Set(lowestLevel(tasks).map((t) => t.id));
    const dayIds = new Set(day.map((t) => t.id));
    const rest = [...s.noise, ...s.backlog].filter((t) => !dayIds.has(t.id) && lowest.has(t.id) && !isDelegated(t));
    return [...day, ...rest].filter(visible);
  }, [tasks, today, scope, visible]);

  const known = list.filter((t) => t.knowHow);
  const unknown = list.filter((t) => !t.knowHow);
  const dayCount = useMemo(() => {
    const s = sections(tasks, today);
    return [s.main, ...s.dashboard, ...s.today, ...s.detour].filter((t) => t && !isDelegated(t)).length;
  }, [tasks, today]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Segmented
          label="Which tasks"
          value={scope}
          onChange={setScope}
          options={[
            { value: "today", label: `Today's tasks · ${dayCount}` },
            { value: "all", label: "All open" },
          ]}
        />
        <p className="text-sm text-ink-3">
          {list.length === 0 ? (
            "Nothing here yet."
          ) : (
            <>
              You know how to do <span className="font-semibold text-known">{known.length}</span> of {list.length}.
            </>
          )}
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Column
          tone="known"
          title="I know how"
          hint="No discovery needed. Do these back to back."
          tasks={known}
          empty={
            list.length
              ? "Tick the yellow check on the tasks you already know how to do."
              : scope === "today"
                ? "Nothing planned for today yet."
                : "No open tasks."
          }
        />
        <Column
          tone="unknown"
          title="Figure it out"
          hint="You'll work these out as you go. Give them focused time."
          tasks={unknown}
          empty={list.length ? "Nothing left to figure out." : ""}
        />
      </div>
    </div>
  );
}

function Column({ tone, title, hint, tasks, empty }: { tone: "known" | "unknown"; title: string; hint: string; tasks: Task[]; empty: string }) {
  const { tasks: all, today, apply } = useMC();
  const known = tone === "known";
  const minutes = tasks.reduce((n, t) => n + (t.estMin ?? 0), 0);
  const first = tasks[0];
  const firstIsMain = first ? laneOf(first, today) === "main" : false;
  return (
    <section aria-label={title} className={cx("overflow-hidden rounded-[24px] glass", known && "border-known/30! bg-known/[0.04]!")}>
      <header className="flex flex-wrap items-start gap-3 px-4 pb-3 pt-4">
        <span className={cx("grid size-8 shrink-0 place-items-center rounded-[10px]", known ? "bg-known/18 text-known" : "bg-white/8 text-ink-2")}>
          {known ? <Check className="size-[17px]" strokeWidth={2.6} /> : <Compass className="size-[17px]" />}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className={cx("flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em]", known ? "text-known" : "text-ink-2")}>
            {title}
            <span className="rounded-full bg-white/8 px-2 py-0.5 font-mono text-[11px] tracking-normal text-ink-2">{tasks.length}</span>
            {minutes > 0 && <span className="font-mono text-[11px] font-normal normal-case tracking-normal text-ink-3">~{fmtMinutes(minutes)}</span>}
          </h2>
          <p className="mt-0.5 text-xs text-ink-3">{hint}</p>
        </div>
        {known && first && !firstIsMain && (
          <button
            onClick={() => apply(makeMain(all, first, today))}
            title={`Start "${first.name}" now: it becomes Main`}
            className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-full bg-known px-3.5 text-xs font-bold text-black max-md:basis-full md:h-9 shadow-[0_8px_24px_-8px_rgb(247_195_60/0.8)] hover:brightness-110"
          >
            <Zap className="size-3.5" /> Start the batch
          </button>
        )}
      </header>
      {tasks.length === 0 ? (
        empty && <p className="border-t border-white/[0.07] px-4 py-5 text-sm text-ink-3">{empty}</p>
      ) : (
        <ul className="divide-y divide-white/[0.07] border-t border-white/[0.07]">
          {tasks.map((t) => (
            <Row key={t.id} task={t} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ task }: { task: Task }) {
  const { tasks, today, apply, openDetails, deptName, taskById, titleOf } = useMC();
  const lane = laneOf(task, today);
  const dept = task.departmentIds[0];
  const parent = task.parentId ? (taskById(task.parentId)?.name ?? titleOf(task.parentId)) : null;
  return (
    <li data-task-id={task.id} className="flex min-h-[54px] items-center pr-1.5">
      <KnowHowCheck task={task} className="ml-0.5" />
      <button onClick={() => openDetails(task.id)} className="min-w-0 flex-1 py-2 pl-1 text-left">
        <p className="truncate text-[14px] font-medium leading-snug text-ink">{task.name}</p>
        <p className="truncate text-[11.5px] text-ink-3">
          <span className={cx("font-semibold", lane === "main" ? "text-primary-hi" : lane === "detour" || lane === "noise" ? "text-noise" : "text-ink-2")}>
            {LANE_NAME[lane]}
          </span>
          {parent && <> · {parent}</>}
          {dept && (
            <>
              {" · "}
              <span className="mr-1 inline-block size-1.5 rounded-full align-[1px]" style={{ background: `hsl(${deptHue(dept)} 85% 65%)` }} aria-hidden />
              {deptName(dept)}
            </>
          )}
          {task.estMin ? <> · ~{task.estMin} min</> : null}
        </p>
      </button>
      {lane !== "main" && (
        <button
          onClick={() => apply(makeMain(tasks, task, today))}
          aria-label={`Start "${task.name}" now`}
          title="Start it now: it becomes Main"
          className="grid size-11 shrink-0 place-items-center text-primary-hi"
        >
          <span className="grid size-8 place-items-center rounded-full hover:bg-primary/20">
            <Play className="size-4" />
          </span>
        </button>
      )}
      <button onClick={() => openDetails(task.id)} aria-label={`Details for "${task.name}"`} className="hidden size-11 shrink-0 place-items-center text-ink-3 hover:text-ink md:grid">
        <Info className="size-4" />
      </button>
    </li>
  );
}

function fmtMinutes(min: number) {
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}
