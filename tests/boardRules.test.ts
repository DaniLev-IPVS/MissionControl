// The board's rules, tested twice over: in a real Postgres (PGlite, in memory) with the triggers
// from lib/boardRulesSql.ts, and in the TypeScript simulator from lib/boardRules.ts. Every scenario
// runs on both, and the two have to end on the same board.
//
//   npm test
import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, beforeEach, describe, test } from "node:test";
import { simulate, type RuleEdit, type RulePatch, type RuleTask } from "../lib/boardRules.ts";
import { BOARD_RULES_SQL } from "../lib/boardRulesSql.ts";

// The real table definitions, read out of lib/db.ts so the test can't drift from them.
const dbTs = readFileSync(new URL("../lib/db.ts", import.meta.url), "utf8");
const SCHEMA = [
  ...[...dbTs.matchAll(/`(CREATE TABLE IF NOT EXISTS mc_(?:tasks|settings|task_blockers) \([\s\S]*?\n {2}\))`/g)].map((m) => m[1]),
  ...[...dbTs.matchAll(/`(ALTER TABLE mc_tasks ADD COLUMN[^`]*)`/g)].map((m) => m[1]),
];

type Seed = { id: string; level: string | null; parent?: string | null; status?: string; priority?: string | null; position?: number; est?: number | null };

// One Postgres for the whole file (booting one takes seconds); each scenario starts from an empty schema.
const db = new PGlite();
let board: RuleTask[];

async function setup(seeds: Seed[], { rulesFirst = true } = {}) {
  await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
  for (const s of SCHEMA) await db.exec(s);
  if (rulesFirst) await db.exec(BOARD_RULES_SQL);
  // Seed in tree order with the triggers on (so seeding itself obeys the rules).
  for (const [i, s] of seeds.entries()) {
    await db.query(
      `INSERT INTO mc_tasks (id, name, level, parent_id, status, priority, position, est_min, created_at)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, '2026-01-01'::timestamptz + ($8 || ' seconds')::interval)`,
      [s.id, s.level, s.parent ?? null, s.status ?? "To Start", s.priority ?? null, s.position ?? i, s.est ?? null, String(i)],
    );
  }
  if (!rulesFirst) await db.exec(BOARD_RULES_SQL);
  board = await read();
}

async function read(): Promise<RuleTask[]> {
  const r = await db.query<Record<string, unknown>>(
    `SELECT id, name, parent_id, level, status, priority, position, created_at, est_min, start_date, due FROM mc_tasks WHERE deleted_at IS NULL ORDER BY id`,
  );
  return r.rows.map((x) => ({
    id: String(x.id), name: String(x.name), parentId: (x.parent_id as string) ?? null, level: (x.level as string) ?? null,
    status: String(x.status), priority: (x.priority as string) ?? null, position: Number(x.position),
    createdAt: new Date(x.created_at as string).toISOString(), estMin: (x.est_min as number) ?? null,
    start: (x.start_date as string) ?? null, due: (x.due as string) ?? null,
  }));
}

const COL: Record<string, string> = { status: "status", priority: "priority", level: "level", parentId: "parent_id", estMin: "est_min", start: "start_date", due: "due", name: "name" };

/** Apply edits to both the database and the simulator; return both outcomes. */
async function both(edits: RuleEdit[]) {
  const sim = simulate(board, edits);
  let sqlError: string | null = null;
  for (const e of edits) {
    try {
      if ("create" in e) {
        const t = e.create;
        await db.query(
          `INSERT INTO mc_tasks (id, name, level, parent_id, status, priority, position, est_min, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [t.id, t.name, t.level, t.parentId, t.status, t.priority, t.position, t.estMin ?? null, t.createdAt],
        );
      } else {
        const keys = Object.keys(e.patch) as (keyof RulePatch)[];
        const sets = keys.map((k, i) => `${COL[k]} = $${i + 1}`).join(", ");
        await db.query(`UPDATE mc_tasks SET ${sets} WHERE id = $${keys.length + 1}`, [...keys.map((k) => e.patch[k] ?? null), e.id]);
      }
    } catch (err) {
      sqlError = (err as Error).message;
      break;
    }
  }
  const after = await read();
  return { sim, sqlError, after };
}

const by = (tasks: RuleTask[]) => Object.fromEntries(tasks.map((t) => [t.id, { status: t.status, priority: t.priority }]));

/** Run edits on both sides, assert they agree, and return the database's board. */
async function run(...edits: RuleEdit[]) {
  const { sim, sqlError, after } = await both(edits);
  assert.equal(sim.ok ? null : sim.error, sqlError, "the simulator and the database disagree on the error");
  if (sim.ok) assert.deepEqual(by(sim.tasks), by(after), "the simulator and the database end on different boards");
  board = after;
  return { board: Object.fromEntries(after.map((t) => [t.id, t])), effects: sim.effects, error: sqlError };
}
async function refused(...edits: RuleEdit[]) {
  const r = await run(...edits);
  assert.ok(r.error, "expected the edit to be refused");
  return r.error!;
}
const set = (id: string, patch: RulePatch): RuleEdit => ({ id, patch });
const add = (id: string, level: string, parentId: string | null, extra: Partial<RuleTask> = {}): RuleEdit => ({
  create: { id, name: id, level, parentId, status: "To Start", priority: null, position: 1000 + Number(id.replace(/\D/g, "") || 0), createdAt: "2026-02-01T00:00:00.000Z", ...extra },
});

// A project with one mission and tasks t1..tN at the given priorities (board order = t1 first).
function tree(prios: (string | null)[], extra: Partial<Record<string, Partial<Seed>>> = {}): Seed[] {
  return [
    { id: "P", level: "project" },
    { id: "M", level: "mission", parent: "P" },
    ...prios.map((p, i) => ({ id: `t${i + 1}`, level: "task", parent: "M", priority: p, ...extra[`t${i + 1}`] })),
  ];
}
const prio = (b: Record<string, RuleTask>, ...ids: string[]) => ids.map((id) => b[id].priority);
const stat = (b: Record<string, RuleTask>, ...ids: string[]) => ids.map((id) => b[id].status);

after(() => db.close());

describe("hierarchy", () => {
  beforeEach(() => setup(tree(["P2"])));

  test("a task needs a mission", async () => {
    assert.match(await refused(add("x1", "task", null)), /Every task belongs to a mission/);
    assert.match(await refused(add("x2", "task", "P")), /A task goes under a mission, and “P” is a project/);
    await run(add("x3", "task", "M"));
  });
  test("a mission needs a project", async () => {
    assert.match(await refused(add("x1", "mission", null)), /Every mission belongs to a project/);
    assert.match(await refused(add("x2", "mission", "M")), /A mission goes under a project/);
    await run(add("x3", "mission", "P"));
  });
  test("a project is the top line", async () => {
    assert.match(await refused(add("x1", "project", "P")), /a project is the top line/);
    await run(add("x2", "project", null));
  });
  test("every item needs a level", async () => {
    assert.match(await refused(add("x1", null as unknown as string, "M")), /needs a level/);
  });
  test("moving a task out of its mission, or under a project, is refused", async () => {
    assert.match(await refused(set("t1", { parentId: null })), /Every task belongs to a mission/);
    assert.match(await refused(set("t1", { parentId: "P" })), /A task goes under a mission/);
  });
  test("a level change has to fit the parent and the children", async () => {
    assert.match(await refused(set("M", { level: "task" })), /A task goes under a mission, and “P” is a project/);
    assert.match(await refused(set("M", { level: "project", parentId: null })), /“M” has a task under it \(“t1”\), so it can't become a project/);
    assert.match(await refused(set("t1", { level: "mission" })), /A mission goes under a project, and “M” is a mission/);
  });
  test("a task takes 5 to 240 minutes", async () => {
    assert.match(await refused(set("t1", { estMin: 241 })), /5 minutes to 4 hours/);
    assert.match(await refused(set("t1", { estMin: 4 })), /5 minutes to 4 hours/);
    await run(set("t1", { estMin: 240 }));
    await run(set("t1", { estMin: 5 }));
  });
  test("a mission is 1 to 6 days, a project a week or more", async () => {
    assert.match(await refused(set("M", { start: "2026-12-01", due: "2026-12-07" })), /A mission is 1 to 6 days/);
    await run(set("M", { start: "2026-12-01", due: "2026-12-06" }));
    assert.match(await refused(set("P", { start: "2026-12-01", due: "2026-12-06" })), /A project runs a week or more/);
    await run(set("P", { start: "2026-12-01", due: "2026-12-07" }));
  });
});

describe("priorities", () => {
  test("only tasks have a priority", async () => {
    await setup(tree(["P2"]));
    assert.match(await refused(set("M", { priority: "P1" })), /Only tasks have a priority: a mission/);
    assert.match(await refused(set("P", { priority: "P0" })), /Only tasks have a priority: a project/);
    assert.match(await refused(add("x1", "mission", "P", { priority: "P2" })), /Only tasks have a priority/);
  });
  test("a task that becomes a mission loses its priority", async () => {
    await setup([{ id: "P", level: "project" }, { id: "M", level: "mission", parent: "P" }, { id: "t1", level: "task", parent: "M", priority: "P1" }]);
    // t1 can't become a mission under a mission, so move it under the project in the same edit.
    const r = await run(set("t1", { level: "mission", parentId: "P" }));
    assert.equal(r.board.t1.priority, null);
    assert.deepEqual(r.effects.map((e) => [e.id, e.why]), [["t1", "level"]]);
  });
  test("P0 and P1 hold 3 open tasks each, blocked ones count, P2 has no limit", async () => {
    await setup(tree(["P0", "P0", "P0", "P1", "P1", "P1", "P2", "P2", "P2", "P2", "P2"], { t3: { status: "Blocked" } }));
    assert.match(await refused(set("t7", { priority: "P0" })), /P0 is full: it already holds 3 open tasks/);
    assert.match(await refused(set("t8", { priority: "P1" })), /P1 is full/);
    assert.match(await refused(add("x1", "task", "M", { priority: "P0" })), /P0 is full/);
    await run(add("x2", "task", "M", { priority: "P2" }));
  });
  test("finished and cancelled tasks don't count", async () => {
    await setup(tree(["P0", "P0", "P0", "P2"], { t1: { status: "Done" } }));
    // t1 was already Done when seeded, so there are 2 open P0s: room for one more.
    await run(set("t4", { priority: "P0" }));
    assert.match(await refused(add("x1", "task", "M", { priority: "P0" })), /P0 is full/);
  });
});

describe("promotion", () => {
  test("a finished P0 moves the best P1 up to P0 and the best P2 up to P1", async () => {
    await setup(tree(["P0", "P0", "P0", "P1", "P1", "P1", "P2", "P2"]));
    const r = await run(set("t1", { status: "Done" }));
    assert.deepEqual(prio(r.board, "t1", "t4", "t5", "t7", "t8"), ["P0", "P0", "P1", "P1", "P2"]);
    assert.deepEqual(r.effects.filter((e) => e.why === "promotion").map((e) => [e.id, e.to]), [["t4", "P0"], ["t7", "P1"]]);
  });
  test("a finished P1 moves the best P2 up to P1", async () => {
    await setup(tree(["P0", "P1", "P1", "P1", "P2", "P2"]));
    const r = await run(set("t2", { status: "Done" }));
    assert.deepEqual(prio(r.board, "t1", "t5", "t6"), ["P0", "P1", "P2"]);
  });
  test("cancelling counts as closing", async () => {
    await setup(tree(["P0", "P1", "P2"]));
    const r = await run(set("t1", { status: "Cancelled" }));
    assert.deepEqual(prio(r.board, "t2", "t3"), ["P0", "P1"]);
  });
  test("blocked tasks are passed over; the order is the board's own", async () => {
    await setup(tree(["P0", "P1", "P1", "P2", "P2"], { t2: { status: "Blocked" }, t3: { position: 50 }, t4: { status: "Blocked" } }));
    const r = await run(set("t1", { status: "Done" }));
    // t2 is blocked, so t3 goes up; t4 is blocked, so t5 goes up.
    assert.deepEqual(prio(r.board, "t2", "t3", "t4", "t5"), ["P1", "P0", "P2", "P1"]);
  });
  test("position decides, then creation time", async () => {
    await setup(tree(["P0", "P1", "P1", "P1"], { t2: { position: 9 }, t3: { position: 5 }, t4: { position: 5 } }));
    const r = await run(set("t1", { status: "Done" }));
    assert.deepEqual(prio(r.board, "t2", "t3", "t4"), ["P1", "P0", "P1"]); // t3 and t4 tie on position; t3 was created first
  });
  test("never over a cap: a full P1 of blocked tasks takes no P2", async () => {
    await setup(tree(["P0", "P1", "P1", "P1", "P2"], { t2: { status: "Blocked" }, t3: { status: "Blocked" }, t4: { status: "Blocked" } }));
    const r = await run(set("t1", { status: "Done" }));
    assert.deepEqual(prio(r.board, "t2", "t3", "t4", "t5"), ["P1", "P1", "P1", "P2"]);
  });
  test("no promotion when the tier had room anyway and nothing closed in it", async () => {
    await setup(tree(["P0", "P2", "P2"]));
    const r = await run(set("t2", { status: "Done" }));
    assert.deepEqual(prio(r.board, "t1", "t3"), ["P0", "P2"]);
  });
  test("finishing a mission closes its tasks and promotes for each P0/P1 it closed", async () => {
    await setup([
      { id: "P", level: "project" },
      { id: "M", level: "mission", parent: "P" },
      { id: "N", level: "mission", parent: "P" },
      { id: "a", level: "task", parent: "M", priority: "P0" },
      { id: "b", level: "task", parent: "M", priority: "P1" },
      { id: "c", level: "task", parent: "N", priority: "P1" },
      { id: "d", level: "task", parent: "N", priority: "P2" },
      { id: "e", level: "task", parent: "N", priority: "P2" },
    ]);
    const r = await run(set("M", { status: "Done" }));
    assert.deepEqual(stat(r.board, "a", "b"), ["Done", "Done"]);
    assert.deepEqual(prio(r.board, "c", "d", "e"), ["P0", "P1", "P1"]);
  });
  test("a P0 opened again into a full P0 comes back as P1 (or P2)", async () => {
    await setup(tree(["P0", "P0", "P0", "P1", "P1", "P1", "P2"]));
    let r = await run(set("t1", { status: "Done" })); // t4 -> P0, t7 -> P1
    assert.deepEqual(prio(r.board, "t4", "t7"), ["P0", "P1"]);
    r = await run(set("t1", { status: "To Start" })); // P0 and P1 are both full again
    assert.equal(r.board.t1.priority, "P2");
    assert.deepEqual(r.effects.map((e) => [e.id, e.why, e.to]), [["t1", "reopen", "P2"]]);
  });
  test("finished tasks keep their priority as history", async () => {
    await setup(tree(["P0", "P1"]));
    const r = await run(set("t1", { status: "Done" }));
    assert.equal(r.board.t1.priority, "P0");
    assert.ok((await db.query(`SELECT done_at FROM mc_tasks WHERE id = 't1'`)).rows[0]);
  });
});

describe("status through the tree", () => {
  const seeds: Seed[] = [
    { id: "P", level: "project" },
    { id: "M", level: "mission", parent: "P" },
    { id: "a", level: "task", parent: "M" },
    { id: "b", level: "task", parent: "M" },
    { id: "c", level: "task", parent: "M", status: "Done" },
  ];
  beforeEach(() => setup(seeds));

  test("working on a task puts the mission and project in progress", async () => {
    const r = await run(set("a", { status: "Working on it" }));
    assert.deepEqual(stat(r.board, "M", "P"), ["Working on it", "Working on it"]);
  });
  test("when nothing is in progress any more, the mission and project go back to To Start", async () => {
    await run(set("a", { status: "Working on it" }));
    await run(set("b", { status: "Working on it" }));
    let r = await run(set("a", { status: "Done" }));
    assert.deepEqual(stat(r.board, "M", "P"), ["Working on it", "Working on it"]); // b is still in progress
    r = await run(set("b", { status: "To Start" }));
    assert.deepEqual(stat(r.board, "M", "P"), ["To Start", "To Start"]);
  });
  test("even when everything under it is finished, the mission goes back to To Start", async () => {
    await run(set("a", { status: "Done" }));
    await run(set("b", { status: "Working on it" }));
    const r = await run(set("b", { status: "Done" }));
    assert.deepEqual(stat(r.board, "M", "P"), ["To Start", "To Start"]);
  });
  test("a finished mission or project closes everything under it", async () => {
    await run(set("a", { status: "Working on it" }));
    let r = await run(set("M", { status: "Done" }));
    assert.deepEqual(stat(r.board, "a", "b", "c"), ["Done", "Done", "Done"]);
    assert.equal(r.board.P.status, "To Start"); // nothing in progress under the project any more
    await setup(seeds);
    r = await run(set("P", { status: "Done" }));
    assert.deepEqual(stat(r.board, "M", "a", "b", "c"), ["Done", "Done", "Done", "Done"]);
  });
  test("cancelling closes what's open, finished items stay Done", async () => {
    const r = await run(set("M", { status: "Cancelled" }));
    assert.deepEqual(stat(r.board, "a", "b", "c"), ["Cancelled", "Cancelled", "Done"]);
  });
  test("blocking reaches down, unblocking frees what it blocked", async () => {
    let r = await run(set("M", { status: "Blocked" }));
    assert.deepEqual(stat(r.board, "a", "b", "c"), ["Blocked", "Blocked", "Done"]);
    r = await run(set("M", { status: "To Start" }));
    assert.deepEqual(stat(r.board, "a", "b"), ["To Start", "To Start"]);
  });
  test("open work under a finished mission opens it again", async () => {
    await run(set("M", { status: "Done" }));
    let r = await run(set("a", { status: "To Start" }));
    assert.equal(r.board.M.status, "To Start");
    await run(set("M", { status: "Done" }));
    r = await run(add("x1", "task", "M"));
    assert.equal(r.board.M.status, "To Start");
  });
  test("moving the only task in progress away settles the old mission and lifts the new one", async () => {
    await run(add("N", "mission", "P"));
    await run(set("a", { status: "Working on it" }));
    const r = await run(set("a", { parentId: "N" }));
    assert.deepEqual(stat(r.board, "M", "N", "P"), ["To Start", "Working on it", "Working on it"]);
  });
  test("deleting the only task in progress settles its mission", async () => {
    await run(set("a", { status: "Working on it" }));
    await db.query(`UPDATE mc_tasks SET deleted_at = now() WHERE id = 'a'`);
    const r = (await read()).filter((t) => ["M", "P"].includes(t.id)).map((t) => t.status);
    assert.deepEqual(r, ["To Start", "To Start"]);
  });
  test("a done time is stamped and cleared", async () => {
    await run(set("a", { status: "Done" }));
    assert.ok((await db.query<{ done_at: string }>(`SELECT done_at FROM mc_tasks WHERE id = 'a'`)).rows[0].done_at);
    await run(set("a", { status: "To Start" }));
    assert.equal((await db.query<{ done_at: string | null }>(`SELECT done_at FROM mc_tasks WHERE id = 'a'`)).rows[0].done_at, null);
  });
});

describe("installing on existing data", () => {
  test("projects and missions lose their priority, finished tasks keep theirs, over-cap tiers move down, idle parents settle", async () => {
    await setup(
      [
        { id: "P", level: "project", priority: "P0", status: "Working on it" },
        { id: "M", level: "mission", parent: "P", priority: "P1", status: "Working on it" },
        { id: "old", level: null, priority: "P1", status: "Done" },
        ...["a", "b", "c", "d", "e"].map((id) => ({ id, level: "task", parent: "M", priority: "P0" })),
        { id: "f", level: "task", parent: "M", priority: "P1" },
        { id: "g", level: "task", parent: "M", priority: "P0", status: "Done" },
      ],
      { rulesFirst: false },
    );
    const b = Object.fromEntries(board.map((t) => [t.id, t]));
    assert.deepEqual(prio(b, "P", "M", "old", "g"), [null, null, "P1", "P0"]);
    // a, b, c stay P0; d, e drop to P1; with f that's 3 P1s.
    assert.deepEqual(prio(b, "a", "b", "c", "d", "e", "f"), ["P0", "P0", "P0", "P1", "P1", "P1"]);
    assert.deepEqual(stat(b, "M", "P"), ["To Start", "To Start"]);
    // Installing again changes nothing.
    await db.exec(BOARD_RULES_SQL);
    assert.deepEqual(by(await read()), by(board));
  });
});
