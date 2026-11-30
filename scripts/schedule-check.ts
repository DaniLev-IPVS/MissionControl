// Self-check for the pure planner (lib/schedule.ts) on fake data. No database, no network.
// Run: npx tsx scripts/schedule-check.ts
import assert from "node:assert/strict";
import {
  DEFAULT_SCHEDULER_SETTINGS,
  parseSchedulerSettings,
  planSchedule,
  zonedInstant,
  type PlanInput,
  type PlanTask,
  type PlannedSlot,
} from "../lib/schedule";

const TZ = "America/Toronto";
// Monday 30 Nov 2026, 10:00 in Toronto (EST, UTC-5).
const NOW = "2026-11-30T15:00:00.000Z";
const at = (day: string, hhmm: string) => new Date(zonedInstant(day, hhmm, TZ)).toISOString();
const MON = "2026-11-30";
const TUE = "2026-12-01";
const WED = "2026-12-02";


const task = (id: string, extra: Partial<PlanTask> = {}): PlanTask => ({
  id,
  estMin: 60,
  due: null,
  priority: "P1",
  departmentIds: ["ops"],
  knowHow: false,
  status: "To Start",
  focus: null,
  createdAt: `2026-11-0${(id.length % 9) + 1}T00:00:00.000Z`,
  ...extra,
});
const input = (extra: Partial<PlanInput>): PlanInput => ({
  tasks: [],
  busy: [],
  blocks: [],
  kept: [],
  settings: { ...DEFAULT_SCHEDULER_SETTINGS, horizonDays: 7 },
  now: NOW,
  ...extra,
});
const of = (slots: PlannedSlot[], id: string) => slots.filter((s) => s.taskId === id);
const mins = (slots: PlannedSlot[]) => slots.reduce((a, s) => a + (Date.parse(s.end) - Date.parse(s.start)) / 60000, 0);
const overlaps = (a: { start: string; end: string }, b: { start: string; end: string }, gapMin = 0) =>
  Date.parse(a.start) < Date.parse(b.end) + gapMin * 60000 && Date.parse(b.start) < Date.parse(a.end) + gapMin * 60000;

/** No two items overlap and every pair keeps the buffer; nothing starts before now. */
function assertSane(inp: PlanInput, slots: PlannedSlot[]) {
  const buf = inp.settings.bufferMin;
  const items = [...slots, ...inp.busy, ...inp.kept];
  for (const s of slots) assert.ok(Date.parse(s.start) >= Date.parse(inp.now), `slot before now: ${s.start}`);
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i];
      const b = items[j];
      const sameTaskChunks = "taskId" in a && "taskId" in b && a.taskId === b.taskId && (a.end === b.start || b.end === a.start);
      if (sameTaskChunks) continue;
      if (inp.busy.includes(a as never) && inp.busy.includes(b as never)) continue; // busy may overlap busy
      assert.ok(!overlaps(a, b, buf), `overbooked: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    }
}

const checks: [string, () => void][] = [];
const check = (name: string, fn: () => void) => checks.push([name, fn]);

check("time zone maths, DST included", () => {
  assert.equal(at(MON, "09:00"), "2026-11-30T14:00:00.000Z");
  assert.equal(at("2026-03-07", "09:00"), "2026-03-07T14:00:00.000Z"); // EST
  assert.equal(at("2026-03-09", "09:00"), "2026-03-09T13:00:00.000Z"); // EDT
  assert.equal(at("2026-07-01", "24:00"), "2026-07-02T04:00:00.000Z");
});

check("free mode: most urgent first, earliest first, buffer between", () => {
  const inp = input({ tasks: [task("p2", { priority: "P2" }), task("p0", { priority: "P0" })] });
  const r = planSchedule(inp);
  assert.deepEqual(of(r.slots, "p0").map((s) => [s.start, s.end]), [[at(MON, "10:00"), at(MON, "11:00")]]);
  assert.deepEqual(of(r.slots, "p2").map((s) => [s.start, s.end]), [[at(MON, "11:10"), at(MON, "12:10")]]);
  assertSane(inp, r.slots);
});

check("urgency: overdue beats P0, Main beats a plain task", () => {
  const inp = input({
    tasks: [
      task("p0", { priority: "P0" }),
      task("late", { priority: "P2", due: "2026-11-20" }),
      task("main", { priority: "P0", focus: "main" }),
    ],
  });
  const r = planSchedule(inp);
  const order = [...r.slots].sort((a, b) => a.start.localeCompare(b.start)).map((s) => s.taskId);
  assert.deepEqual(order, ["late", "main", "p0"]);
  assert.ok(r.atRisk.some((a) => a.taskId === "late"), "overdue is at risk");
});

check("busy events are avoided, with the buffer", () => {
  const inp = input({ tasks: [task("a")], busy: [{ start: at(MON, "10:00"), end: at(MON, "11:00") }] });
  const r = planSchedule(inp);
  assert.equal(of(r.slots, "a")[0].start, at(MON, "11:10"));
  assertSane(inp, r.slots);
});

check("block mode: block time only for matching tasks; others never use it", () => {
  const block = { id: "b1", start: at(MON, "10:00"), end: at(MON, "12:00"), departmentIds: ["mkt"], taskIds: [], knowHowOnly: false };
  const inp = input({ tasks: [task("ops", { priority: "P0" }), task("mkt", { departmentIds: ["mkt"], priority: "P2", estMin: 90 })], blocks: [block] });
  const r = planSchedule(inp);
  assert.ok(of(r.slots, "mkt").every((s) => s.blockId === "b1" && !overlaps(s, { start: block.end, end: block.end })));
  assert.equal(mins(of(r.slots, "mkt")), 90);
  for (const s of of(r.slots, "ops")) assert.ok(!overlaps(s, block), "non-matching task in block");
  assert.equal(of(r.slots, "ops")[0].start, at(MON, "12:00")); // free time right after the block
  assert.equal(r.overflowByBlock.b1.usedMin, 90);
  assert.equal(r.overflowByBlock.b1.freeMin, 10); // 11:40-11:50: buffers after the task and before the 12:00 slot
  assertSane(inp, r.slots);
});

check("block overflow: leftover reported, overflowing task goes to free time", () => {
  const block = { id: "b1", start: at(MON, "13:00"), end: at(MON, "14:00"), departmentIds: ["mkt"], taskIds: [], knowHowOnly: false };
  const inp = input({
    tasks: [task("m1", { departmentIds: ["mkt"], priority: "P0" }), task("m2", { departmentIds: ["mkt"], priority: "P1" })],
    blocks: [block],
  });
  const r = planSchedule(inp);
  assert.deepEqual(of(r.slots, "m1").map((s) => s.blockId), ["b1"]);
  assert.deepEqual(r.overflowByBlock.b1.overflowTaskIds, ["m2"]);
  assert.equal(r.overflowByBlock.b1.freeMin, 0);
  assert.equal(of(r.slots, "m2")[0].blockId, null);
  assert.equal(of(r.slots, "m2")[0].start, at(MON, "10:00"));
  assertSane(inp, r.slots);
});

check("a matching task uses free time when its only block is after the due date", () => {
  const block = { id: "wed", start: at(WED, "09:00"), end: at(WED, "12:00"), departmentIds: ["mkt"], taskIds: [], knowHowOnly: false };
  const inp = input({ tasks: [task("m", { departmentIds: ["mkt"], due: MON })], blocks: [block] });
  const r = planSchedule(inp);
  assert.equal(of(r.slots, "m")[0].blockId, null);
  assert.ok(of(r.slots, "m")[0].start.startsWith("2026-11-30"));
  assert.equal(r.atRisk.length, 0);
});

check("know-how-only block takes only know-how tasks", () => {
  const block = { id: "kh", start: at(MON, "10:00"), end: at(MON, "12:00"), departmentIds: [], taskIds: [], knowHowOnly: true };
  const inp = input({ tasks: [task("known", { knowHow: true, priority: "P2" }), task("new", { priority: "P0" })], blocks: [block] });
  const r = planSchedule(inp);
  assert.equal(of(r.slots, "known")[0].blockId, "kh");
  assert.ok(!overlaps(of(r.slots, "new")[0], block));
});

check("block listing a task by id takes it whatever its department", () => {
  const block = { id: "b", start: at(MON, "10:00"), end: at(MON, "11:00"), departmentIds: ["mkt"], taskIds: ["x"], knowHowOnly: false };
  const r = planSchedule(input({ tasks: [task("x")], blocks: [block] }));
  assert.equal(of(r.slots, "x")[0].blockId, "b");
});

check("long tasks split into chunks of at least the minimum", () => {
  const inp = input({
    tasks: [task("long", { estMin: 300 })],
    busy: [
      { start: at(MON, "11:00"), end: at(MON, "11:50") }, // leaves 10:00-10:50 free (40 min after buffer)
      { start: at(MON, "12:40"), end: at(MON, "13:00") }, // leaves 12:00-12:30: 30 min
    ],
  });
  const r = planSchedule(inp);
  const chunks = of(r.slots, "long");
  assert.equal(mins(chunks), 300);
  for (const c of chunks) assert.ok((Date.parse(c.end) - Date.parse(c.start)) / 60000 >= 30, `chunk too short: ${c.start}`);
  assert.ok(chunks.length > 1);
  assertSane(inp, r.slots);
});

check("a remainder shorter than the minimum chunk is never left behind", () => {
  // 50 free minutes, then the rest of the day: a 70-minute task takes 40 + 30, not 50 + 20.
  const inp = input({
    tasks: [task("t", { estMin: 70 })],
    settings: { ...DEFAULT_SCHEDULER_SETTINGS, bufferMin: 0, horizonDays: 3 },
    busy: [{ start: at(MON, "10:50"), end: at(MON, "11:00") }],
  });
  const r = planSchedule(inp);
  const lens = of(r.slots, "t").map((s) => (Date.parse(s.end) - Date.parse(s.start)) / 60000);
  assert.deepEqual(lens, [40, 30]);
});

check("pinned and in-progress slots stay; only the rest is planned", () => {
  const kept = [
    { taskId: "c", blockId: null, start: at(MON, "11:00"), end: at(MON, "11:30") }, // pinned, 30 of 60
    { taskId: "d", blockId: null, start: at(MON, "09:30"), end: at(MON, "10:20") }, // in progress: 20 min left
  ];
  const inp = input({ tasks: [task("c"), task("d")], kept });
  const r = planSchedule(inp);
  assert.equal(mins(of(r.slots, "c")), 30);
  assert.equal(mins(of(r.slots, "d")), 40);
  assertSane(inp, r.slots);
});

check("can't make the due date: still planned, flagged at risk, never overbooked", () => {
  const inp = input({ tasks: [task("big", { estMin: 600, due: MON })] });
  const r = planSchedule(inp);
  const risk = r.atRisk.find((a) => a.taskId === "big");
  assert.ok(risk, "at risk");
  assert.equal(risk!.beforeDueMin, 480); // 10:00-18:00 today
  assert.equal(risk!.lateMin, 120); // the rest goes on Tuesday
  assert.ok(of(r.slots, "big").some((s) => s.start.startsWith(TUE)));
  assertSane(inp, r.slots);
});

check("blocked, delegated, parents skipped; no length = unscheduled", () => {
  const r = planSchedule(
    input({
      tasks: [
        task("blocked", { status: "Blocked" }),
        task("deleg", { delegated: true }),
        task("parent"),
        task("child", { parentId: "parent" }),
        task("nolen", { estMin: null }),
      ],
    }),
  );
  assert.deepEqual(r.slots.map((s) => s.taskId), ["child"]);
  assert.deepEqual(
    r.skipped.map((s) => `${s.taskId}:${s.reason}`).sort(),
    ["blocked:blocked", "deleg:delegated", "parent:has-subtasks"],
  );
  assert.deepEqual(r.unscheduled, [{ taskId: "nolen", reason: "no-length" }]);
});

check("no working hours left in the horizon: no-room, nothing invented", () => {
  const off = { ...DEFAULT_SCHEDULER_SETTINGS, hours: Array(7).fill(null), horizonDays: 3 };
  const r = planSchedule(input({ tasks: [task("a")], settings: off }));
  assert.equal(r.slots.length, 0);
  assert.deepEqual(r.unscheduled, [{ taskId: "a", reason: "no-room", unplacedMin: 60 }]);
});

check("weekends are off by default", () => {
  const r = planSchedule(input({ tasks: [task("a", { estMin: 60 * 9 * 5 })] })); // a full work week
  for (const s of r.slots) {
    const wd = new Date(Date.parse(s.start) - 5 * 3600000).getUTCDay();
    assert.ok(wd >= 1 && wd <= 5, `weekend slot ${s.start}`);
  }
});

check("deterministic", () => {
  const block = { id: "b1", start: at(TUE, "09:00"), end: at(TUE, "13:00"), departmentIds: ["mkt"], taskIds: [], knowHowOnly: false };
  const mk = () =>
    input({
      tasks: Array.from({ length: 25 }, (_, i) =>
        task(`t${i}`, { estMin: 20 + ((i * 37) % 200), priority: ["P0", "P1", "P2", null][i % 4], departmentIds: [i % 3 ? "ops" : "mkt"], due: i % 5 ? null : TUE }),
      ),
      blocks: [block],
      busy: [{ start: at(MON, "14:00"), end: at(MON, "15:30") }],
    });
  const a = planSchedule(mk());
  const b = planSchedule(mk());
  assert.deepEqual(a, b);
  assertSane(mk(), a.slots);
});

check("settings: strict parse rejects bad input, loose parse falls back", () => {
  assert.throws(() => parseSchedulerSettings({ bufferMin: -1 }, true));
  assert.throws(() => parseSchedulerSettings({ hours: [null] }, true));
  assert.throws(() => parseSchedulerSettings({ timeZone: "Mars/Base" }, true));
  assert.equal(parseSchedulerSettings({ bufferMin: "x" }).bufferMin, 10);
  assert.deepEqual(parseSchedulerSettings(null), DEFAULT_SCHEDULER_SETTINGS);
});

let failed = 0;
for (const [name, fn] of checks) {
  try {
    fn();
    console.log(`ok    ${name}`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
