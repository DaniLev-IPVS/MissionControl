"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Boxes, Loader2, Sparkles, Target } from "lucide-react";
import { getBlockPlan, recommendBlocksAction, saveBlockPlanAction } from "@/app/block-actions";
import { fmtHours, PLAN_PRESETS, resizeDays, type BlockPlan, type BlockProgress, type BlockTemplate } from "@/lib/blockPlan-types";
import { isDoneStatus } from "@/lib/config";
import { BLOCK_KIND_LABELS, BLOCK_KINDS, type BlockKind } from "@/lib/schedule";
import { cx, deptHue, Modal, Switch, useMC } from "./ui";

// Plan your blocks ahead: how many a day and how long, what each one is for (a department or
// project, high priority, discovery, know-how, or free), and the daily / weekly / monthly goals.
// Or let the AI suggest the week. Saved plans turn into blocks on the calendar for two weeks.

const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const KIND_STYLE: Record<BlockKind, string> = {
  area: "",
  priority: "bg-danger/20 ring-danger/50 text-danger-hi",
  unknown: "bg-noise/20 ring-noise/50 text-noise",
  known: "bg-known/20 ring-known/50 text-known",
  free: "bg-white/8 ring-white/20 text-ink-2",
};
const SHORT: Record<BlockKind, string> = { area: "Area", priority: "High priority", unknown: "Discovery", known: "Know-how", free: "Free" };

/** Goals and progress, with a button to open the plan. */
export function BlockPlanCard({ className }: { className?: string }) {
  const [state, setState] = useState<{ plan: BlockPlan; progress: BlockProgress } | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(() => getBlockPlan().then((r) => r.ok && setState(r.value)), []);
  useEffect(() => {
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [load]);
  const g = state?.plan.goals;
  const p = state?.progress;
  const meter = (label: string, held: number, planned: number, goal: number) => (
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-2 text-[11px]">
        <span className="font-semibold uppercase tracking-wide text-ink-3">{label}</span>
        <span className="font-mono text-ink-2">
          {held}/{goal || "–"}
          <span className="text-ink-3"> · {planned} planned</span>
        </span>
      </div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/8">
        <div className="h-full rounded-full bg-primary-hi" style={{ width: `${goal ? Math.min(100, (held / goal) * 100) : 0}%` }} />
      </div>
    </div>
  );
  return (
    <section className={cx("rounded-2xl p-3.5 glass", className)}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="grid size-9 place-items-center rounded-xl bg-primary/20 text-primary-hi"><Boxes className="size-4" /></span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">
            Block plan
            {state && (
              <span className="ml-2 text-xs font-normal text-ink-3">
                {state.plan.enabled ? `${state.plan.perDay} × ${fmtHours(state.plan.hours)} a day from ${state.plan.dayStart}` : "Off: no automatic blocks"}
              </span>
            )}
          </p>
          <p className="text-xs text-ink-3">Decide ahead what each block of the day is for. Blocks are optional: due dates and start dates work without them.</p>
        </div>
        <button type="button" onClick={() => setOpen(true)} className="rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-primary-hi">
          {state?.plan.enabled ? "Edit plan" : "Set up blocks"}
        </button>
      </div>
      {g && p && state?.plan.enabled && (
        <div className="mt-3 flex flex-wrap gap-4">
          {meter("Today", p.today.held, p.today.planned, g.daily)}
          {meter("This week", p.week.held, p.week.planned, g.weekly)}
          {meter("This month", p.month.held, p.month.planned, g.monthly)}
        </div>
      )}
      {open && state && (
        <BlockPlanEditor
          initial={state.plan}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            void load();
          }}
        />
      )}
    </section>
  );
}

export function BlockPlanEditor({ initial, onClose, onSaved }: { initial: BlockPlan; onClose: () => void; onSaved: (made: number) => void }) {
  const { board, tasks } = useMC();
  const [plan, setPlan] = useState<BlockPlan>(initial);
  const [pick, setPick] = useState<{ day: number; n: number } | null>(null);
  const [busy, setBusy] = useState<"save" | "ai" | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const projects = useMemo(() => tasks.filter((t) => t.level === "project" && !isDoneStatus(t.status) && t.board !== "influity"), [tasks]);
  const deptName = (id: string) => board.departments.find((d) => d.id === id)?.name ?? "Department";
  const projName = (id: string) => projects.find((p) => p.id === id)?.name ?? "Project";

  const set = (patch: Partial<BlockPlan>) => setPlan((p) => ({ ...p, ...patch }));
  const setPattern = (perDay: number, hours: number) =>
    setPlan((p) => ({ ...p, perDay, hours, days: resizeDays(p.days, perDay), goals: { daily: perDay, weekly: perDay * p.days.filter((d) => d.length).length, monthly: perDay * p.days.filter((d) => d.length).length * 4 } }));
  const toggleDay = (i: number) =>
    setPlan((p) => ({ ...p, days: p.days.map((d, j) => (j !== i ? d : d.length ? [] : Array.from({ length: p.perDay }, () => ({ kind: "free" as const, departmentIds: [], projectIds: [] })))) }));
  const setBlock = (day: number, n: number, patch: Partial<BlockTemplate>) =>
    setPlan((p) => ({ ...p, days: p.days.map((d, j) => (j !== day ? d : d.map((b, k) => (k === n ? { ...b, ...patch, label: patch.label ?? undefined } : b)))) }));

  const chipLabel = (b: BlockTemplate) =>
    b.label ||
    (b.kind === "area"
      ? [...b.projectIds.map(projName), ...b.departmentIds.map(deptName)].join(", ") || "Any area"
      : SHORT[b.kind] + (b.departmentIds.length ? ` · ${b.departmentIds.map(deptName).join(", ")}` : ""));
  const chipStyle = (b: BlockTemplate) => {
    if (b.kind !== "area") return { className: KIND_STYLE[b.kind] };
    const id = b.departmentIds[0] ?? projects.find((p) => p.id === b.projectIds[0])?.departmentIds[0];
    const hue = id ? deptHue(id) : 220;
    return { className: "text-ink", style: { background: `hsl(${hue} 50% 30% / 0.6)`, boxShadow: `inset 0 0 0 1px hsl(${hue} 85% 65% / 0.6)` } };
  };

  const save = async (apply: boolean) => {
    setBusy("save");
    const r = await saveBlockPlanAction(plan, apply);
    setBusy(null);
    if (!r.ok) return setNote({ tone: "error", text: r.error });
    onSaved(r.value.made);
  };
  const recommend = async () => {
    setBusy("ai");
    setNote(null);
    const r = await recommendBlocksAction(plan);
    setBusy(null);
    if (!r.ok) return setNote({ tone: "error", text: r.error });
    setPlan((p) => ({ ...p, days: r.value.days }));
    setNote({ tone: "ok", text: `${r.value.summary} Change anything you like, then save.` });
  };

  const sel = pick ? plan.days[pick.day]?.[pick.n] : null;
  const workdays = plan.days.filter((d) => d.length).length;

  return (
    <Modal title="Block plan" onClose={onClose} wide>
      <div className="space-y-5 text-sm">
        <label className="flex items-center gap-3">
          <Switch checked={plan.enabled} onChange={(on) => set({ enabled: on })} label="Use a block plan" />
          <span>
            <b>Use a block plan</b>
            <span className="block text-xs text-ink-3">Off: no automatic blocks. Due dates, start dates and your own blocks still work.</span>
          </span>
        </label>

        {/* Pattern */}
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">Every working day</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {PLAN_PRESETS.map((pr) => (
              <button
                key={`${pr.perDay}x${pr.hours}`}
                type="button"
                onClick={() => setPattern(pr.perDay, pr.hours)}
                className={cx("rounded-full px-3 py-1 text-xs font-semibold ring-1", plan.perDay === pr.perDay && plan.hours === pr.hours ? "bg-primary text-white ring-primary" : "ring-white/15 hover:bg-white/8")}
              >
                {pr.perDay} × {pr.hours}h
              </button>
            ))}
            <span className="mx-1 text-ink-3">or</span>
            <label className="flex items-center gap-1.5 text-xs">
              <input type="number" min={1} max={8} value={plan.perDay} onChange={(e) => setPattern(Math.max(1, Math.min(8, Number(e.target.value) || 1)), plan.hours)} className="w-12 rounded-md bg-white/8 px-2 py-1" aria-label="Blocks a day" />
              blocks of
              <select value={plan.hours} onChange={(e) => setPattern(plan.perDay, Number(e.target.value))} className="rounded-md bg-white/8 px-2 py-1" aria-label="Hours each">
                {[1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6].map((h) => <option key={h} value={h}>{fmtHours(h)}</option>)}
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-ink-2">
            <label className="flex items-center gap-1.5">
              First block at
              <input type="time" value={plan.dayStart} onChange={(e) => set({ dayStart: e.target.value })} className="rounded-md bg-white/8 px-2 py-1 [color-scheme:dark]" />
            </label>
            <label className="flex items-center gap-1.5">
              Break between blocks
              <select value={plan.breakMin} onChange={(e) => set({ breakMin: Number(e.target.value) })} className="rounded-md bg-white/8 px-2 py-1">
                {[0, 5, 10, 15, 30, 45, 60].map((m) => <option key={m} value={m}>{m ? `${m}m` : "none"}</option>)}
              </select>
            </label>
            <span className="text-ink-3">= a {fmtHours(plan.perDay * plan.hours)} working day</span>
          </div>
        </section>

        {/* Goals */}
        <section className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-3"><Target className="size-3" /> Goals (blocks)</h3>
          <div className="flex flex-wrap gap-3 text-xs">
            {(["daily", "weekly", "monthly"] as const).map((k) => (
              <label key={k} className="flex items-center gap-1.5">
                <span className="capitalize text-ink-2">{k}</span>
                <input
                  type="number"
                  min={0}
                  value={plan.goals[k]}
                  onChange={(e) => set({ goals: { ...plan.goals, [k]: Math.max(0, Number(e.target.value) || 0) } })}
                  className="w-16 rounded-md bg-white/8 px-2 py-1"
                />
              </label>
            ))}
            <span className="text-ink-3">The plan gives {plan.perDay * workdays} a week.</span>
          </div>
        </section>

        {/* The week */}
        <section className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-ink-3">What each block is for</h3>
            <button
              type="button"
              onClick={recommend}
              disabled={!!busy}
              className="ml-auto inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50"
            >
              {busy === "ai" ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5 text-known" />} Recommend with AI
            </button>
          </div>
          <div className="space-y-1.5">
            {DAY_ORDER.map((i) => (
              <div key={i} className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => toggleDay(i)}
                  title={plan.days[i].length ? "Make it a day off" : "Make it a working day"}
                  className={cx("w-12 shrink-0 rounded-md py-1 text-xs font-semibold", plan.days[i].length ? "text-ink" : "text-ink-3 line-through")}
                >
                  {DAY_NAMES[i]}
                </button>
                {plan.days[i].length ? (
                  <div className="grid min-w-0 flex-1 gap-1.5" style={{ gridTemplateColumns: `repeat(${plan.days[i].length}, minmax(0, 1fr))` }}>
                    {plan.days[i].map((b, n) => {
                      const st = chipStyle(b);
                      const on = pick?.day === i && pick.n === n;
                      return (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setPick(on ? null : { day: i, n })}
                          className={cx("truncate rounded-lg px-2 py-1.5 text-left text-xs font-semibold ring-1", st.className, on && "outline outline-2 outline-primary-hi")}
                          style={st.style}
                          title={chipLabel(b)}
                        >
                          {chipLabel(b)}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <span className="text-xs text-ink-3">Day off</span>
                )}
              </div>
            ))}
          </div>

          {sel && pick && (
            <div className="space-y-2.5 rounded-2xl p-3 ring-1 ring-white/10">
              <p className="text-xs font-semibold text-ink-2">{DAY_NAMES[pick.day]}, block {pick.n + 1}</p>
              <div className="flex flex-wrap gap-1.5">
                {BLOCK_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setBlock(pick.day, pick.n, { kind: k, projectIds: k === "area" ? sel.projectIds : [] })}
                    className={cx("rounded-full px-2.5 py-1 text-xs font-semibold ring-1", sel.kind === k ? "bg-primary text-white ring-primary" : "ring-white/15 hover:bg-white/8")}
                    title={BLOCK_KIND_LABELS[k]}
                  >
                    {SHORT[k]}
                  </button>
                ))}
              </div>
              <p className="text-xs text-ink-3">{BLOCK_KIND_LABELS[sel.kind]}{sel.kind === "free" ? "" : sel.kind === "area" ? ": pick departments and/or projects." : ": optionally only in some departments."}</p>
              {sel.kind !== "free" && sel.kind !== "priority" && (
                <div className="flex flex-wrap gap-1.5">
                  {board.departments.map((d) => {
                    const on = sel.departmentIds.includes(d.id);
                    return (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => setBlock(pick.day, pick.n, { departmentIds: on ? sel.departmentIds.filter((x) => x !== d.id) : [...sel.departmentIds, d.id] })}
                        className={cx("rounded-full px-2.5 py-0.5 text-[11.5px] ring-1", on ? "bg-white/15 text-ink ring-white/40" : "text-ink-3 ring-white/10 hover:text-ink")}
                      >
                        {d.name}
                      </button>
                    );
                  })}
                </div>
              )}
              {sel.kind === "area" && (
                <div className="flex flex-wrap gap-1.5">
                  {projects.map((p) => {
                    const on = sel.projectIds.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setBlock(pick.day, pick.n, { projectIds: on ? sel.projectIds.filter((x) => x !== p.id) : [...sel.projectIds, p.id] })}
                        className={cx("rounded-full px-2.5 py-0.5 text-[11.5px] ring-1", on ? "bg-level-project/25 text-ink ring-level-project/60" : "text-ink-3 ring-white/10 hover:text-ink")}
                      >
                        {p.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex flex-wrap gap-2 text-xs">
                <button type="button" onClick={() => setPlan((p) => ({ ...p, days: p.days.map((d) => (d.length ? d.map((b, k) => (k === pick.n ? { ...sel } : b)) : d)) }))} className="rounded-full px-2.5 py-1 text-ink-3 ring-1 ring-white/10 hover:text-ink">
                  Same for block {pick.n + 1} every day
                </button>
                <button type="button" onClick={() => setPlan((p) => ({ ...p, days: p.days.map((d, j) => (d.length && j !== pick.day ? p.days[pick.day].map((b) => ({ ...b })) : d)) }))} className="rounded-full px-2.5 py-1 text-ink-3 ring-1 ring-white/10 hover:text-ink">
                  Copy {DAY_NAMES[pick.day]} to every working day
                </button>
              </div>
            </div>
          )}
        </section>

        <label className="flex items-center gap-3 text-xs">
          <Switch checked={plan.autoFill} onChange={(on) => set({ autoFill: on })} label="Keep the coming days filled" />
          <span className="text-ink-2">Keep the next two weeks filled from this plan automatically</span>
        </label>

        {note && <p className={cx("rounded-xl px-3 py-2 text-xs", note.tone === "error" ? "bg-danger/10 text-danger-hi" : "bg-white/6 text-ink-2")}>{note.text}</p>}

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-full px-4 py-2 text-xs font-semibold text-ink-3 hover:text-ink">Cancel</button>
          <button type="button" onClick={() => save(false)} disabled={!!busy} className="rounded-full px-4 py-2 text-xs font-semibold text-ink-2 glass-chip hover:text-ink disabled:opacity-50">Save</button>
          <button type="button" onClick={() => save(true)} disabled={!!busy || !plan.enabled} className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-semibold text-white hover:bg-primary-hi disabled:opacity-50" title={plan.enabled ? "Replace the plan's coming blocks and re-plan the calendar" : "Turn the plan on first"}>
            {busy === "save" && <Loader2 className="size-3.5 animate-spin" />} Save and put on the calendar
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** A small button (calendar controls) that opens the block plan. */
export function BlockPlanButton({ onSaved, className }: { onSaved?: () => void; className?: string }) {
  const [plan, setPlan] = useState<BlockPlan | null>(null);
  const [loading, setLoading] = useState(false);
  return (
    <>
      <button
        type="button"
        disabled={loading}
        onClick={async () => {
          setLoading(true);
          const r = await getBlockPlan();
          setLoading(false);
          if (r.ok) setPlan(r.value.plan);
        }}
        className={className}
      >
        {loading ? <Loader2 className="size-3.5 animate-spin" /> : <Boxes className="size-3.5" />} Block plan
      </button>
      {plan && (
        <BlockPlanEditor
          initial={plan}
          onClose={() => setPlan(null)}
          onSaved={() => {
            setPlan(null);
            onSaved?.();
          }}
        />
      )}
    </>
  );
}
