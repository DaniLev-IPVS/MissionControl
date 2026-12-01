"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { getRecommendations, publishDraft, useLiveScreen, type Rec } from "@/lib/liveScreen";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Mic,
  MicOff,
  Search,
  Send,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { signIn } from "@/app/actions";
import { DASHBOARD_SLOTS, LEVEL_LABELS, STATUS_GROUPS, TODAY_TARGET, isDoneStatus } from "@/lib/config";
import { commitPlan, currentOrder, draftTask, isBlocked, markBlocked, slotFor, unblock } from "@/lib/flow";
import { checkPlan } from "@/lib/days";
import { useDictation } from "@/lib/hooks";
import type { NewTask, Task } from "@/lib/types";
import { lengthOf } from "@/lib/length";
import { LengthCell } from "./db/cells";
import { Haiku } from "./Haiku";
import { Thinking } from "./Thinking";
import { BoardBadge, DeptChip, DueBadge, LevelBadge, PriorityPill, cx, deptHue, markDone, useMC } from "./ui";

const MAX_PLAN = 1 + DASHBOARD_SLOTS + TODAY_TARGET.max;
const PRIORITY_RANK: Record<string, number> = { P0: 0, P1: 1, P2: 2 };
const SLOT_LABEL = { main: "Main", dashboard: "Task switch", today: "Today" } as const;
const SLOT_STYLE = {
  main: "bg-primary text-white",
  dashboard: "bg-primary/25 text-primary-hi",
  today: "bg-white/10 text-ink-2",
} as const;

type ChatMsg = { role: "user" | "assistant"; content: string };

type Visible = (t: Pick<Task, "status" | "departmentIds" | "level">) => boolean;

export function PlanView({
  planning,
  onDone,
  visible = () => true,
}: {
  planning: boolean;
  onDone: () => void;
  visible?: Visible;
  showDone?: boolean;
}) {
  const { tasks, today, board, apply, deptName, titleOf, openDetails } = useMC();
  const [draft, setDraft] = useState<string[]>(() => currentOrder(tasks, today));
  const [drafts, setDrafts] = useState<NewTask[]>([]); // new tasks proposed by the AI
  const [undo, setUndo] = useState<string[] | null>(null);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);

  const byId = useMemo(() => {
    const m = new Map<string, Task>(tasks.map((t) => [t.id, t]));
    drafts.forEach((d) => m.set(d.tempId, draftTask(d)));
    return m;
  }, [tasks, drafts]);
  const inPlan = useMemo(() => new Map(draft.map((id, i) => [id, i])), [draft]);
  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);

  // GPT Live sees the draft as it is on screen, and can put one there (not saved until asked).
  useEffect(() => publishDraft(draft), [draft]);
  useEffect(() => () => publishDraft(null), []);
  const staged = useLiveScreen((st) => st.staged);
  // A draft staged a moment ago (the view was opening for it) is taken; an old one isn't.
  const takenSeq = useRef(-1); // -1 until the first look
  useEffect(() => {
    const first = takenSeq.current === -1;
    if (!staged || staged.seq === takenSeq.current) return;
    takenSeq.current = staged.seq;
    if (first && Date.now() - staged.at > 3000) return;
    const order = staged.order.filter((id) => byId.has(id)).slice(0, MAX_PLAN);
    setDraft((d) => {
      setUndo(d);
      return order;
    });
  }, [staged, byId]);

  // ---- Open tasks: To do / Working on it / Blocked / Blocking ----------------------------
  // Only tasks from your own board (no Influity tasks from Notion, nothing finished). Projects and
  // missions aren't rows here: they only say where a task sits.
  const [bucket, setBucket] = useState<BucketKey>("todo");
  const mine = useMemo(
    () => tasks.filter((t) => t.board !== "influity" && (t.level ?? "task") === "task" && !isDoneStatus(t.status) && !t.id.startsWith("tmp-")),
    [tasks],
  );
  // When the screen points at a task in another box, switch to that box so it can be lit up.
  const spot = useLiveScreen((st) => st.spot);
  const [spotSeen, setSpotSeen] = useState(spot?.seq ?? 0);
  if (spot && spot.seq !== spotSeen) {
    setSpotSeen(spot.seq);
    const t = spot.ids.map((id) => mine.find((m) => m.id === id)).find(Boolean);
    if (t) setBucket(bucketOf(t.status));
  }
  const shown = (t: Task) => visible(t) && (!query || t.name.toLowerCase().includes(query.toLowerCase()));
  const counts = useMemo(() => {
    const c = Object.fromEntries(BUCKETS.map((b) => [b.key, { n: 0, min: 0 }])) as Record<BucketKey, { n: number; min: number }>;
    for (const t of mine) if (shown(t)) {
      const k = bucketOf(t.status);
      c[k].n++;
      c[k].min += lengthOf(t.estMin);
    }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, query, visible]);
  const groups = useMemo(() => {
    const chain = (t: Task) => {
      const up: { id: string; name: string; level: string | null; departmentIds: string[] }[] = [];
      let id = t.parentId;
      for (let i = 0; id && i < 4; i++) {
        const p = tasksById.get(id);
        up.unshift(p ? p : { id, name: titleOf(id), level: null, departmentIds: [] });
        id = p?.parentId ?? null;
      }
      return up;
    };
    const depts = new Map<string, Map<string, { path: string; parentId: string | null; items: Task[] }>>();
    for (const t of mine) {
      if (bucketOf(t.status) !== bucket || !shown(t)) continue;
      const up = chain(t);
      const dept = t.departmentIds[0] ?? [...up].reverse().find((p) => p.departmentIds[0])?.departmentIds[0] ?? "";
      const path = up.map((p) => p.name).join(" › ");
      const d = depts.get(dept) ?? depts.set(dept, new Map()).get(dept)!;
      const g = d.get(path) ?? d.set(path, { path, parentId: t.parentId, items: [] }).get(path)!;
      g.items.push(t);
    }
    const byTask = (a: Task, b: Task) =>
      (PRIORITY_RANK[a.priority ?? ""] ?? 9) - (PRIORITY_RANK[b.priority ?? ""] ?? 9) ||
      (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
      a.name.localeCompare(b.name);
    return [...depts.entries()]
      .map(([id, paths]) => ({
        id,
        name: id ? deptName(id) : "No department",
        paths: [...paths.values()]
          .map((g) => ({ ...g, items: g.items.sort(byTask) }))
          .sort((a, b) => (a.path ? 0 : 1) - (b.path ? 0 : 1) || a.path.localeCompare(b.path)),
      }))
      .sort((a, b) => (a.id ? 0 : 1) - (b.id ? 0 : 1) || a.name.localeCompare(b.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, bucket, query, visible, deptName, titleOf]);

  // ---- Draft editing ------------------------------------------------------------------
  const toggle = (id: string) =>
    setDraft((d) => (d.includes(id) ? d.filter((x) => x !== id) : d.length >= MAX_PLAN ? d : [...d, id]));
  const move = (id: string, delta: number) =>
    setDraft((d) => {
      const i = d.indexOf(id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= d.length) return d;
      const next = [...d];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  const insertAt = (id: string, beforeId: string | null) =>
    setDraft((d) => {
      const rest = d.filter((x) => x !== id);
      if (!d.includes(id) && rest.length >= MAX_PLAN) return d;
      const at = beforeId ? rest.indexOf(beforeId) : -1;
      rest.splice(at < 0 ? rest.length : at, 0, id);
      return rest;
    });

  async function commit() {
    setSaving(true);
    const plan = commitPlan(tasks, draft, drafts.map((d) => ({ ...d })));
    const ok = planning
      ? await apply(plan, (changes, creates) => signIn(changes, creates, draft))
      : await apply(plan);
    setSaving(false);
    if (ok) {
      // Remember what was actually planned, so tomorrow's recommendations know what was taken.
      void fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: draft.filter((id) => !id.startsWith("tmp-")) }),
      }).catch(() => {});
      onDone();
    }
  }

  const check = useMemo(() => checkPlan(draft.map((id) => byId.get(id)).filter(Boolean) as Task[]), [draft, byId]);
  const nDash = Math.min(DASHBOARD_SLOTS, Math.max(0, draft.length - 1));
  const nToday = Math.max(0, draft.length - 1 - DASHBOARD_SLOTS);

  return (
    <div className="grid gap-5 xl:grid-cols-12">
      <Recommendations
        byId={byId}
        inPlan={inPlan}
        toggle={toggle}
        addAll={(ids) =>
          setDraft((d) => {
            setUndo(d);
            return [...d, ...ids.filter((id) => !d.includes(id))].slice(0, MAX_PLAN);
          })
        }
        full={draft.length >= MAX_PLAN}
        autoRun={planning}
      />

      {/* ---- Open tasks ---- */}
      <section className="rounded-[26px] p-4 glass sm:p-5 xl:col-span-7" aria-label="Open tasks">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="mr-auto text-sm font-bold uppercase tracking-[0.12em] text-ink-2">Open tasks</h2>
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search"
              aria-label="Search tasks"
              className="h-9 w-48 rounded-full bg-white/5 pl-9 pr-3 text-sm text-ink placeholder:text-ink-3 ring-1 ring-white/10"
            />
          </div>
        </div>

        <div role="tablist" aria-label="Task status" className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {BUCKETS.map((b) => {
            const on = bucket === b.key;
            return (
              <button
                key={b.key}
                role="tab"
                aria-selected={on}
                onClick={() => setBucket(b.key)}
                className={cx(
                  "rounded-2xl px-3 py-2.5 text-left ring-1 transition-colors",
                  on ? b.on : "bg-white/[0.03] ring-white/10 hover:bg-white/[0.06]",
                )}
              >
                <span className={cx("block text-[11px] font-bold uppercase tracking-[0.1em]", on ? b.text : "text-ink-3")}>{b.label}</span>
                <span className="mt-0.5 flex items-baseline gap-1.5">
                  <span className="text-2xl font-semibold tabular-nums text-ink">{counts[b.key].n}</span>
                  {counts[b.key].n > 0 && <span className="font-mono text-[11px] text-ink-3">{fmtSum(counts[b.key].min)}</span>}
                </span>
              </button>
            );
          })}
        </div>
        <p className="mb-3 text-xs text-ink-3">
          {BUCKETS.find((b) => b.key === bucket)!.hint} Tick a task or drag it into today&apos;s plan.
        </p>

        <div className="scroll-thin max-h-[64vh] space-y-5 overflow-y-auto pr-1" role="tabpanel">
          {groups.length === 0 && (
            <div className="rounded-2xl border border-dashed border-white/15 px-4 py-10 text-center text-sm text-ink-3">
              {query ? "No task matches the search." : `Nothing ${BUCKETS.find((b) => b.key === bucket)!.empty}.`}
            </div>
          )}
          {groups.map((d) => (
            <div key={d.id || "none"} role="group" aria-label={d.name}>
              <div className="sticky top-0 z-10 mb-1 flex items-center gap-2 rounded-xl bg-[#0d1020]/80 px-2 py-1.5 backdrop-blur">
                <span className="size-2 rounded-full" style={{ background: d.id ? `hsl(${deptHue(d.id)} 85% 65%)` : "#8a92a6" }} />
                <span className="text-sm font-semibold text-ink">{d.name}</span>
                <span className="font-mono text-[11px] text-ink-3">{d.paths.reduce((n, g) => n + g.items.length, 0)}</span>
              </div>
              {d.paths.map((g) => (
                <div key={g.path || "loose"} className="mb-2">
                  <p className="truncate px-2 pb-0.5 pt-1 text-[11px] text-ink-3" title={g.path || undefined}>
                    {g.path || "Not under a project or mission"}
                  </p>
                  {g.items.map((t) => (
                    <TaskRow key={t.id} task={t} idx={inPlan.get(t.id)} toggle={toggle} openDetails={openDetails} />
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>

      {/* ---- Plan + AI ---- */}
      <div className="order-first space-y-5 xl:order-none xl:col-span-5">
        <section
          aria-label="Today's plan"
          className="rounded-[26px] p-4 glass-strong sm:p-5"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const id = e.dataTransfer.getData("text/plain");
            const before = (e.target as HTMLElement).closest<HTMLElement>("[data-plan-id]")?.dataset.planId ?? null;
            if (id && byId.has(id)) insertAt(id, before === id ? null : before);
          }}
        >
          <div className="mb-1 flex items-center justify-between">
            <h2 className="text-sm font-bold uppercase tracking-[0.12em] text-primary-hi">
              {planning ? "Plan your day" : "Today's plan"}
            </h2>
            <span className="font-mono text-xs text-ink-3">
              {draft.length}/{MAX_PLAN}
            </span>
          </div>
          <p className="mb-4 text-xs text-ink-3">
            #1 is Main, the next {DASHBOARD_SLOTS} are the Task switch, the rest is Today ({TODAY_TARGET.min}–{TODAY_TARGET.max}).
          </p>

          {draft.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/15 px-4 py-10 text-center text-sm text-ink-3">
              Drag tasks here, tick them in the tree, or tell the planner what today is about.
            </div>
          ) : (
            <ol className="space-y-1.5">
              {draft.map((id, i) => {
                const t = byId.get(id);
                if (!t) return null;
                const slot = slotFor(i);
                const firstOfSlot = i === 0 || slotFor(i - 1) !== slot;
                return (
                  <li key={id} data-plan-id={id} data-task-id={id}>
                    {firstOfSlot && i > 0 && <div className="mb-1.5 mt-3 h-px bg-white/10" aria-hidden />}
                    <div
                      draggable
                      onDragStart={(e) => e.dataTransfer.setData("text/plain", id)}
                      className="group flex items-center gap-2.5 rounded-xl px-2.5 py-2 glass-chip hover:bg-white/10"
                    >
                      <span className={cx("shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-bold", SLOT_STYLE[slot])}>
                        {slot === "main" ? "MAIN" : i}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm text-ink">
                          {t.name}
                          {id.startsWith("tmp-") && <span className="ml-1.5 text-[11px] font-semibold text-success">new</span>}
                        </p>
                        <p className="truncate text-[11px] text-ink-3">
                          {firstOfSlot ? `${SLOT_LABEL[slot]} · ` : ""}
                          {t.level ? LEVEL_LABELS[t.level] : "Task"}
                          {t.departmentIds[0] ? ` · ${deptName(t.departmentIds[0])}` : ""}
                          {isBlocked(t) ? " · blocked" : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 opacity-60 group-hover:opacity-100">
                        <IconBtn label="Move up" onClick={() => move(id, -1)} disabled={i === 0}>
                          <ArrowUp className="size-3.5" />
                        </IconBtn>
                        <IconBtn label="Move down" onClick={() => move(id, 1)} disabled={i === draft.length - 1}>
                          <ArrowDown className="size-3.5" />
                        </IconBtn>
                        <IconBtn label="Remove from plan" onClick={() => setDraft((d) => d.filter((x) => x !== id))}>
                          <X className="size-3.5" />
                        </IconBtn>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
            <span>Main {draft.length ? 1 : 0}</span>·<span>Task switch {nDash}/{DASHBOARD_SLOTS}</span>·
            <span className={cx(draft.length > 0 && (nToday < TODAY_TARGET.min || nToday > TODAY_TARGET.max) && "text-warning")}>
              Today {nToday}
            </span>
          </div>

          {check && (
            <div
              role="status"
              className={cx(
                "mt-4 rounded-2xl px-3.5 py-3 ring-1",
                {
                  danger: "bg-danger/12 ring-danger/35",
                  warning: "bg-warning/10 ring-warning/30",
                  success: "bg-success/10 ring-success/30",
                  signal: "bg-primary/12 ring-primary/30",
                }[check.tone],
              )}
            >
              <p
                className={cx(
                  "text-sm font-semibold",
                  { danger: "text-danger-hi", warning: "text-warning", success: "text-success", signal: "text-primary-hi" }[check.tone],
                )}
              >
                {check.title}
              </p>
              <p className="mt-0.5 text-xs text-ink-2">{check.detail}</p>
            </div>
          )}
          {draft.length > 0 && (
            <Haiku
              key={draft.join(",")}
              kind="plan"
              items={draft.map((id) => byId.get(id)?.name ?? "").filter(Boolean)}
              note={check ? `${check.title}: ${check.detail}` : undefined}
              className="mt-3"
            />
          )}

          <div className="mt-4 flex gap-2">
            <button
              onClick={() => setDraft(currentOrder(tasks, today))}
              className="h-11 rounded-full px-4 text-sm font-semibold text-ink-2 glass-chip hover:text-ink"
            >
              Reset
            </button>
            <button
              onClick={commit}
              disabled={saving || (planning && draft.length === 0)}
              className="h-11 flex-1 rounded-full bg-primary text-sm font-semibold text-white shadow-[0_8px_30px_-8px_rgb(24_86_255/0.9)] hover:bg-primary-hi disabled:opacity-40"
            >
              {saving ? "Saving…" : planning ? "Start my day" : "Save plan"}
            </button>
          </div>
        </section>

        <PlannerChat
          draft={draft}
          onPlan={(order, creates) => {
            setUndo(draft);
            setDrafts((prev) => [...prev.filter((p) => order.includes(p.tempId)), ...creates]);
            setDraft(order.slice(0, MAX_PLAN));
          }}
          undo={
            undo
              ? () => {
                  setDraft(undo);
                  setUndo(null);
                }
              : null
          }
          signedInLabel={board.day?.signedIn ? null : "Signing in starts today's log."}
        />
      </div>
    </div>
  );
}

type BucketKey = "todo" | "doing" | "blocked" | "blocking";
const BUCKETS: { key: BucketKey; label: string; hint: string; empty: string; on: string; text: string }[] = [
  { key: "todo", label: "To do", hint: "To Start and Backlog.", empty: "to do", on: "bg-white/[0.08] ring-white/30", text: "text-ink" },
  { key: "doing", label: "Working on it", hint: "In progress.", empty: "in progress", on: "bg-primary/15 ring-primary/50", text: "text-primary-hi" },
  { key: "blocked", label: "Blocked", hint: "Waiting on something else.", empty: "blocked", on: "bg-danger/12 ring-danger/45", text: "text-danger-hi" },
  { key: "blocking", label: "Blocking", hint: "Other work is waiting on these.", empty: "blocking anything", on: "bg-warning/10 ring-warning/40", text: "text-warning" },
];
function bucketOf(status: string | null): BucketKey {
  if (status === "BLOCKING") return "blocking";
  if (status === "Blocked") return "blocked";
  if ((STATUS_GROUPS.doing as readonly string[]).includes(status ?? "")) return "doing";
  return "todo";
}

function TaskRow({ task, idx, toggle, openDetails }: { task: Task; idx: number | undefined; toggle: (id: string) => void; openDetails: (id: string) => void }) {
  const { today, apply } = useMC();
  const planned = idx !== undefined;
  return (
    <div
      data-task-id={task.id}
      draggable
      onDragStart={(e) => e.dataTransfer.setData("text/plain", task.id)}
      className={cx(
        "group flex min-h-9 items-center gap-2 rounded-lg pl-2 pr-2 transition-colors hover:bg-white/6",
        planned && "bg-primary/12 hover:bg-primary/18",
      )}
    >
      <input
        type="checkbox"
        checked={planned}
        onChange={() => toggle(task.id)}
        aria-label={`Plan "${task.name}" for today`}
        className="size-4 shrink-0 accent-[#1856ff]"
      />
      <button onClick={() => openDetails(task.id)} className="min-w-0 flex-1 truncate text-left text-[13px] text-ink-2 hover:text-ink">
        {task.name}
      </button>
      <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
        {task.status && !["To Start", "Working on it", "Blocked", "BLOCKING"].includes(task.status) && (
          <span className="text-[11px] text-ink-3">{task.status}</span>
        )}
        {task.focus === "detour" ? (
          <span className="text-[11px] text-noise">working on noise</span>
        ) : (
          task.focus && <span className="text-[11px] text-primary-hi">in focus</span>
        )}
        <PriorityPill p={task.priority} />
        <DueBadge due={task.due} today={today} />
        {planned && (
          <span className={cx("rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold", SLOT_STYLE[slotFor(idx!)])}>
            {idx === 0 ? "MAIN" : `#${idx}`}
          </span>
        )}
      </div>
      <span className="w-[4.5rem]">
        <LengthCell value={task.estMin} onChange={(m) => apply({ changes: [{ id: task.id, patch: { estMin: m } }], creates: [] })} />
      </span>
    </div>
  );
}

function IconBtn({ children, label, onClick, disabled }: { children: React.ReactNode; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="grid size-7 place-items-center rounded-full text-ink-3 hover:bg-white/10 hover:text-ink disabled:opacity-30"
    >
      {children}
    </button>
  );
}

// ---- "Recommend me today's tasks" -------------------------------------------------------------
function Recommendations({
  byId,
  inPlan,
  toggle,
  addAll,
  full,
  autoRun = false,
}: {
  byId: Map<string, Task>;
  inPlan: Map<string, number>;
  toggle: (id: string) => void;
  addAll: (ids: string[]) => void;
  full: boolean;
  autoRun?: boolean; // Start your day: fetch recommendations straight away
}) {
  const { deptName, titleOf, tasks, today, apply, openDetails } = useMC();
  // One list shared with GPT Live: what it reads out is exactly what is shown here.
  const rec = useLiveScreen((st) => st.rec);
  const picks: Rec[] | null = rec?.status === "done" ? rec.picks : null;
  const reply = rec?.status === "done" ? rec.reply : "";
  const busy = rec?.status === "busy";
  const error = rec?.status === "error" ? rec.error : null;
  const run = () => void getRecommendations(true);

  const started = useRef(false);
  useEffect(() => {
    if (!autoRun || started.current) return;
    started.current = true;
    void getRecommendations(); // reuses a recent list instead of asking again
  }, [autoRun]);

  // Group by the top of each pick's chain: Project › Mission › Task.
  const groups = useMemo(() => {
    const live = (picks ?? []).filter((p) => byId.has(p.id) && byId.get(p.id)!.board !== "influity"); // a list saved before Notion tasks were left out
    const chainOf = (t: Task) => {
      const up: Task[] = [];
      let cur = t.parentId ? byId.get(t.parentId) : undefined;
      for (let i = 0; cur && i < 4; i++) {
        up.unshift(cur);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return up;
    };
    const map = new Map<string, { root: Task | null; rootTitle: string; items: { task: Task; why: string; path: Task[] }[] }>();
    for (const p of live) {
      const task = byId.get(p.id)!;
      const chain = chainOf(task);
      const root = chain[0] ?? (task.level === "project" ? task : null);
      const key = root?.id ?? (task.parentId ? `p:${task.parentId}` : `t:${task.id}`);
      const g = map.get(key) ?? {
        root,
        rootTitle: root?.name ?? (task.parentId ? titleOf(task.parentId) : ""),
        items: [],
      };
      g.items.push({ task, why: p.why, path: chain.slice(root ? 1 : 0) });
      map.set(key, g);
    }
    return [...map.values()];
  }, [picks, byId, titleOf]);

  const ids = groups.flatMap((g) => g.items.map((i) => i.task.id));
  const notAdded = ids.filter((id) => !inPlan.has(id));

  return (
    <section aria-label="Recommended for today" className="rounded-[26px] p-4 glass sm:p-5 xl:col-span-12">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto">
          <h2 className="flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em] text-level-project">
            <Sparkles className="size-4" /> Recommended for today
          </h2>
          <p className="mt-1 text-xs text-ink-3">
            {picks ? reply : "Projects, missions and tasks worth putting in today, with why. Add the ones you agree with."}
          </p>
        </div>
        {picks && notAdded.length > 0 && (
          <button
            onClick={() => addAll(notAdded)}
            disabled={full}
            className="inline-flex h-10 items-center gap-1.5 rounded-full px-4 text-sm font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-40"
          >
            Add all {notAdded.length} to today
          </button>
        )}
        <button
          onClick={run}
          disabled={busy}
          className="inline-flex h-10 items-center gap-2 rounded-full bg-primary px-5 text-sm font-semibold text-white shadow-[0_8px_30px_-8px_rgb(24_86_255/0.9)] hover:bg-primary-hi disabled:opacity-60"
        >
          <Sparkles className={cx("size-4", busy && "animate-pulse")} />
          {busy ? "Thinking…" : picks ? "Recommend again" : "Recommend me today's tasks"}
        </button>
      </div>

      {busy && <Thinking className="mt-5 rounded-2xl px-4 py-4 glass-chip" />}
      {error && <p className="mt-3 text-sm text-danger-hi">{error}</p>}
      {!busy && picks && !groups.length && !error && (
        <p className="mt-3 text-sm text-ink-3">Nothing left to recommend: everything here is done, blocked or planned.</p>
      )}

      {!busy && groups.length > 0 && (
        <div className="mt-4 grid items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
          {groups.map((g, gi) => (
            <div key={g.root?.id ?? gi} className="rounded-2xl p-3.5 glass-chip">
              {(g.root || g.rootTitle) && (
                <div className="mb-2 flex min-w-0 items-center gap-1.5">
                  {g.root && <LevelBadge level={g.root.level} />}
                  <span className="truncate text-sm font-semibold text-ink">{g.rootTitle}</span>
                  {g.root?.departmentIds[0] && <DeptChip id={g.root.departmentIds[0]} name={deptName(g.root.departmentIds[0])} />}
                </div>
              )}
              <ul className="space-y-1.5">
                {g.items.map(({ task, why, path }) => {
                  const added = inPlan.has(task.id);
                  return (
                    <li key={task.id} data-task-id={task.id} className={cx("rounded-xl px-2.5 py-2", added ? "bg-primary/15 ring-1 ring-primary/30" : "bg-white/[0.03]")}>
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          {path.length > 0 && (
                            <p className="truncate text-[11px] text-ink-3">{path.map((p) => p.name).join(" › ")}</p>
                          )}
                          <p className="text-[13.5px] font-medium leading-snug text-ink">
                            {g.root?.id === task.id ? "The whole project" : task.name}
                          </p>
                          <p className="mt-0.5 text-xs text-ink-3">{why}</p>
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {g.root?.id !== task.id && <LevelBadge level={task.level} />}
                            <BoardBadge board={task.board} />
                            <PriorityPill p={task.priority} />
                          </div>
                        </div>
                        <button
                          onClick={() => toggle(task.id)}
                          disabled={!added && full}
                          aria-pressed={added}
                          className={cx(
                            "h-8 shrink-0 rounded-full px-3 text-xs font-semibold disabled:opacity-40",
                            added ? "bg-primary text-white" : "text-ink-2 glass-chip hover:text-ink",
                          )}
                        >
                          {added ? "Added" : "Add"}
                        </button>
                      </div>
                      {/* Already done, stuck, or needs another status? Fix it right here. */}
                      <div className="mt-2 flex flex-wrap gap-1">
                        <RecAction tone="success" onClick={() => markDone({ tasks, today, apply }, task)} label={`Mark "${task.name}" done`}>
                          Done
                        </RecAction>
                        {isBlocked(task) ? (
                          <RecAction onClick={() => apply(unblock(tasks, task, today))} label={`Unblock "${task.name}"`}>
                            Unblock
                          </RecAction>
                        ) : (
                          <RecAction tone="danger" onClick={() => apply(markBlocked(tasks, task, today))} label={`Mark "${task.name}" blocked`}>
                            Blocked
                          </RecAction>
                        )}
                        <RecAction onClick={() => openDetails(task.id)} label={`Change status or details of "${task.name}"`}>
                          Status…
                        </RecAction>
                        {task.status && <span className="ml-auto self-center text-[11px] text-ink-3">{task.status}</span>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function RecAction({
  children,
  onClick,
  label,
  tone,
}: {
  children: React.ReactNode;
  onClick: () => void;
  label: string;
  tone?: "success" | "danger";
}) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cx(
        "h-7 rounded-full px-2.5 text-[11px] font-semibold transition-colors",
        tone === "success"
          ? "text-success hover:bg-success/15"
          : tone === "danger"
            ? "text-danger-hi hover:bg-danger/15"
            : "text-ink-3 hover:bg-white/10 hover:text-ink",
      )}
    >
      {children}
    </button>
  );
}

// ---- AI planner chat ---------------------------------------------------------------------
function PlannerChat({
  draft,
  onPlan,
  undo,
  signedInLabel,
}: {
  draft: string[];
  onPlan: (order: string[], creates: NewTask[]) => void;
  undo: (() => void) | null;
  signedInLabel: string | null;
}) {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const voice = useDictation(setInput);
  const spoke = useRef(false); // this message was dictated
  const endRef = useRef<HTMLDivElement>(null);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    voice.stop();
    const source = spoke.current ? "voice" : "planner";
    spoke.current = false;
    const next = [...messages, { role: "user" as const, content: text }];
    setMessages(next);
    setInput("");
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next, draft: draft.filter((id) => !id.startsWith("tmp-")), source }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      setMessages([...next, { role: "assistant", content: data.reply }]);
      onPlan(data.order, data.creates ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The planner didn't answer.");
    } finally {
      setBusy(false);
      setTimeout(() => endRef.current?.scrollIntoView({ block: "nearest" }), 50);
    }
  }

  return (
    <section aria-label="AI planner" className="rounded-[26px] p-4 glass sm:p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-bold uppercase tracking-[0.12em] text-level-project">
          <Bot className="size-4" /> Planner
        </h2>
        {undo && (
          <button onClick={undo} className="inline-flex items-center gap-1 text-xs font-semibold text-ink-3 hover:text-ink">
            <Undo2 className="size-3.5" /> Undo last change
          </button>
        )}
      </div>
      {messages.length === 0 && (
        <p className="mb-3 text-sm text-ink-2">
          Say or type what today is about, e.g. <span className="text-ink">&ldquo;Close the bank account and finish the pilot proposal, captions after lunch.&rdquo;</span>
          {signedInLabel && <span className="mt-1 block text-xs text-ink-3">{signedInLabel}</span>}
        </p>
      )}
      <div className="scroll-thin max-h-64 space-y-2 overflow-y-auto" aria-live="polite">
        {messages.map((m, i) => (
          <div
            key={i}
            className={cx(
              "max-w-[90%] rounded-2xl px-3.5 py-2 text-sm",
              m.role === "user" ? "ml-auto bg-primary/25 text-ink" : "bg-white/6 text-ink-2",
            )}
          >
            {m.role === "assistant" && <Sparkles className="mr-1 inline size-3.5 text-level-project" />}
            {m.content}
          </div>
        ))}
        {busy && <Thinking kind="plan" className="w-fit rounded-2xl bg-white/6 px-3.5 py-2.5" />}
        <div ref={endRef} />
      </div>
      {error && <p className="mt-2 text-xs text-danger-hi">{error}</p>}
      <form
        className="mt-3 flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          rows={2}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={voice.listening ? "Listening…" : "What's today about?"}
          aria-label="Message the planner"
          className="min-h-11 flex-1 resize-none rounded-2xl bg-white/5 px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-3 ring-1 ring-white/10"
        />
        {voice.supported && (
          <button
            type="button"
            onClick={() => {
              if (voice.listening) voice.stop();
              else {
                spoke.current = true;
                voice.start(input);
              }
            }}
            aria-label={voice.listening ? "Stop dictation" : "Speak to the planner"}
            aria-pressed={voice.listening}
            className={cx("grid size-11 shrink-0 place-items-center rounded-full", voice.listening ? "animate-pulse bg-danger text-white" : "text-ink-2 glass-chip hover:text-ink")}
          >
            {voice.listening ? <MicOff className="size-5" /> : <Mic className="size-5" />}
          </button>
        )}
        <button
          disabled={!input.trim() || busy}
          aria-label="Send"
          className="grid size-11 shrink-0 place-items-center rounded-full bg-primary text-white disabled:opacity-40"
        >
          <Send className="size-4" />
        </button>
      </form>
    </section>
  );
}

const fmtSum = (m: number) => (m < 60 ? `${m}m` : m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`);
