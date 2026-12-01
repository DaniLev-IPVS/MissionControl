// The board's rules as Postgres triggers on mc_tasks (what they do: lib/boardRules.ts, which runs
// the same rules in TypeScript). Being in the database, they hold for every write, from any path.
// No imports, so `node --test` can load it into an in-memory Postgres (tests/boardRules.test.ts).
//
// Installed by lib/db.ts on a cold start, once per BOARD_RULES_VERSION: one statement, under a lock,
// so concurrent cold starts don't race. Bump the version whenever this SQL changes.
//
// Triggers, in the order Postgres runs them (AFTER triggers by name):
//   mc_tasks_rules_before     BEFORE  priority only on tasks, task length, mission/project dates,
//                                     a reopened P0/P1 drops a tier when its own is full, done stamps
//   mc_tasks_rules_10_tree    AFTER   status down and up the tree (only for the write you made
//                                     yourself: pg_trigger_depth() = 1, so its own writes don't cascade)
//   mc_tasks_rules_20_promote AFTER   a closed P0/P1 task moves the best unblocked task below up
//   mc_tasks_rules_30_check   AFTER   hierarchy and the P0/P1 caps, on the row as it is now

export const BOARD_RULES_VERSION = 1;

const FUNCTIONS = String.raw`
CREATE OR REPLACE FUNCTION mc_is_open(s text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT coalesce(s, 'To Start') NOT IN ('Done', 'Cancelled')
$f$;

CREATE OR REPLACE FUNCTION mc_is_doing(s text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$
  SELECT coalesce(s, '') IN ('Working on it', 'Under Review', 'Fulfilled')
$f$;

CREATE OR REPLACE FUNCTION mc_priority_cap(p text) RETURNS int LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE p WHEN 'P0' THEN 3 WHEN 'P1' THEN 3 ELSE NULL END
$f$;

CREATE OR REPLACE FUNCTION mc_parent_level(l text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
  SELECT CASE l WHEN 'mission' THEN 'project' WHEN 'task' THEN 'mission' ELSE NULL END
$f$;

-- Open tasks in a tier (skip: one id to leave out).
CREATE OR REPLACE FUNCTION mc_open_in_tier(tier text, skip text DEFAULT NULL) RETURNS int LANGUAGE plpgsql AS $f$
BEGIN
  RETURN (SELECT count(*) FROM mc_tasks
    WHERE level = 'task' AND priority = tier AND deleted_at IS NULL AND mc_is_open(status) AND id IS DISTINCT FROM skip);
END $f$;

-- The best task in a tier that may move up: open, not blocked, in board order.
CREATE OR REPLACE FUNCTION mc_best_in_tier(tier text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  RETURN (SELECT id FROM mc_tasks
    WHERE level = 'task' AND priority = tier AND deleted_at IS NULL AND mc_is_open(status) AND status <> 'Blocked'
    ORDER BY position, created_at, id COLLATE "C" LIMIT 1);
END $f$;

CREATE OR REPLACE FUNCTION mc_lv(l text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
  SELECT coalesce(l, 'item with no level')
$f$;

-- ---- BEFORE: the row itself --------------------------------------------------------------
CREATE OR REPLACE FUNCTION mc_tasks_rules_before() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE
  explicit_priority boolean := TG_OP = 'INSERT' OR NEW.priority IS DISTINCT FROM OLD.priority;
  reopened boolean := TG_OP = 'UPDATE' AND NOT mc_is_open(OLD.status) AND mc_is_open(NEW.status);
  tier text;
  span int;
BEGIN
  IF NEW.deleted_at IS NOT NULL AND TG_OP = 'UPDATE' AND OLD.deleted_at IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.priority IS NOT NULL AND NEW.priority NOT IN ('P0', 'P1', 'P2') THEN
    RAISE EXCEPTION '“%” isn''t a priority: use P0, P1 or P2.', NEW.priority USING ERRCODE = 'check_violation';
  END IF;
  -- Only tasks carry a priority. A task that becomes a mission or project loses its own. (Old
  -- finished items imported with no level keep theirs: that's history.)
  IF NEW.priority IS NOT NULL AND NEW.level IS DISTINCT FROM 'task' THEN
    IF explicit_priority THEN
      RAISE EXCEPTION 'Only tasks have a priority: a % can''t have one.', mc_lv(NEW.level) USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.level IS NOT NULL THEN NEW.priority := NULL; END IF;
  END IF;
  -- 5 minutes to 4 hours a task.
  IF NEW.level = 'task' AND NEW.est_min IS NOT NULL AND (NEW.est_min < 5 OR NEW.est_min > 240)
     AND (TG_OP = 'INSERT' OR NEW.est_min IS DISTINCT FROM OLD.est_min OR NEW.level IS DISTINCT FROM OLD.level) THEN
    RAISE EXCEPTION 'A task takes 5 minutes to 4 hours, so “%” can''t be that long. Split longer work into more tasks.', NEW.name
      USING ERRCODE = 'check_violation';
  END IF;
  -- A mission is 1 to 6 days of work; a project runs a week or more.
  IF NEW.start_date ~ '^\d{4}-\d{2}-\d{2}' AND NEW.due ~ '^\d{4}-\d{2}-\d{2}'
     AND (TG_OP = 'INSERT' OR NEW.start_date IS DISTINCT FROM OLD.start_date OR NEW.due IS DISTINCT FROM OLD.due
          OR NEW.level IS DISTINCT FROM OLD.level) THEN
    span := left(NEW.due, 10)::date - left(NEW.start_date, 10)::date;
    IF span >= 0 AND NEW.level = 'mission' AND span > 5 THEN
      RAISE EXCEPTION 'A mission is 1 to 6 days of work, so “%” can''t start more than 5 days before it''s due. Split it or make it a project.', NEW.name
        USING ERRCODE = 'check_violation';
    END IF;
    IF span >= 0 AND NEW.level = 'project' AND span < 6 THEN
      RAISE EXCEPTION 'A project runs a week or more, so “%” can''t be due within 6 days of its start. Make it a mission.', NEW.name
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- Opened again: keep the tier if it has room, else the next one that does.
  IF reopened AND NOT explicit_priority AND NEW.level = 'task' AND mc_priority_cap(NEW.priority) IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('mc_task_priority'));
    tier := NEW.priority;
    WHILE mc_priority_cap(tier) IS NOT NULL AND mc_open_in_tier(tier, NEW.id) >= mc_priority_cap(tier) LOOP
      tier := CASE tier WHEN 'P0' THEN 'P1' ELSE 'P2' END;
    END LOOP;
    NEW.priority := tier;
  END IF;
  -- Done stamps the time it was finished; opened again clears it.
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'Done' AND NEW.done_at IS NULL THEN
      NEW.done_at := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    ELSIF mc_is_open(NEW.status) THEN
      NEW.done_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $f$;

-- ---- AFTER: a parent at "Working on it" with nothing in progress under it goes back -------
CREATE OR REPLACE FUNCTION mc_settle(start_id text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE cur text := start_id; s text; up text; guard int := 0;
BEGIN
  WHILE cur IS NOT NULL AND guard < 50 LOOP
    guard := guard + 1;
    SELECT status, parent_id INTO s, up FROM mc_tasks WHERE id = cur AND deleted_at IS NULL;
    IF NOT FOUND OR s IS DISTINCT FROM 'Working on it' THEN RETURN; END IF;
    IF EXISTS (SELECT 1 FROM mc_tasks WHERE parent_id = cur AND deleted_at IS NULL AND mc_is_doing(status)) THEN RETURN; END IF;
    UPDATE mc_tasks SET status = 'To Start', updated_at = now() WHERE id = cur;
    cur := up;
  END LOOP;
END $f$;

-- ---- AFTER: status down and up the tree ------------------------------------------------------
CREATE OR REPLACE FUNCTION mc_tasks_rules_tree() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE
  was text;
  moved boolean := TG_OP = 'UPDATE' AND NEW.parent_id IS DISTINCT FROM OLD.parent_id;
BEGIN
  -- Only the write you made: what this trigger writes itself doesn't set off the tree again.
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF NEW.deleted_at IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL THEN PERFORM mc_settle(OLD.parent_id); END IF;
    RETURN NULL;
  END IF;
  was := CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END;

  -- Down: closing and blocking reach everything open under it; unblocking frees what it blocked.
  IF TG_OP = 'UPDATE' AND was IS DISTINCT FROM NEW.status THEN
    IF NOT mc_is_open(NEW.status) THEN
      UPDATE mc_tasks SET status = NEW.status, updated_at = now() WHERE id IN (
        WITH RECURSIVE sub(id) AS (
          SELECT id FROM mc_tasks WHERE parent_id = NEW.id AND deleted_at IS NULL
          UNION SELECT t.id FROM mc_tasks t JOIN sub ON t.parent_id = sub.id WHERE t.deleted_at IS NULL
        ) SELECT id FROM sub) AND mc_is_open(status);
    ELSIF NEW.status = 'Blocked' THEN
      UPDATE mc_tasks SET status = 'Blocked', updated_at = now() WHERE id IN (
        WITH RECURSIVE sub(id) AS (
          SELECT id FROM mc_tasks WHERE parent_id = NEW.id AND deleted_at IS NULL
          UNION SELECT t.id FROM mc_tasks t JOIN sub ON t.parent_id = sub.id WHERE t.deleted_at IS NULL
        ) SELECT id FROM sub) AND mc_is_open(status) AND status <> 'Blocked';
    ELSIF was = 'Blocked' THEN
      UPDATE mc_tasks SET status = 'To Start', updated_at = now() WHERE id IN (
        WITH RECURSIVE sub(id) AS (
          SELECT id FROM mc_tasks WHERE parent_id = NEW.id AND deleted_at IS NULL
          UNION SELECT t.id FROM mc_tasks t JOIN sub ON t.parent_id = sub.id WHERE t.deleted_at IS NULL
        ) SELECT id FROM sub) AND status = 'Blocked';
    END IF;
  END IF;

  -- Up: work in progress puts everything above it in progress; open work reopens a Done parent.
  IF mc_is_doing(NEW.status) AND (TG_OP = 'INSERT' OR NOT mc_is_doing(was) OR moved) THEN
    UPDATE mc_tasks SET status = 'Working on it', updated_at = now() WHERE id IN (
      WITH RECURSIVE up(id, parent_id) AS (
        SELECT id, parent_id FROM mc_tasks WHERE id = NEW.parent_id AND deleted_at IS NULL
        UNION SELECT t.id, t.parent_id FROM mc_tasks t JOIN up ON t.id = up.parent_id WHERE t.deleted_at IS NULL
      ) SELECT id FROM up) AND NOT mc_is_doing(status) AND status <> 'Cancelled';
  ELSIF mc_is_open(NEW.status) AND (TG_OP = 'INSERT' OR moved OR NOT mc_is_open(was)) THEN
    UPDATE mc_tasks SET status = 'To Start', updated_at = now() WHERE id IN (
      WITH RECURSIVE up(id, parent_id) AS (
        SELECT id, parent_id FROM mc_tasks WHERE id = NEW.parent_id AND deleted_at IS NULL
        UNION SELECT t.id, t.parent_id FROM mc_tasks t JOIN up ON t.id = up.parent_id WHERE t.deleted_at IS NULL
      ) SELECT id FROM up) AND status = 'Done';
  END IF;

  -- Leaving progress, closing or moving away: the parent may have nothing in progress left.
  IF TG_OP = 'UPDATE' AND was IS DISTINCT FROM NEW.status AND NOT mc_is_doing(NEW.status)
     AND (mc_is_doing(was) OR NOT mc_is_open(NEW.status)) THEN
    PERFORM mc_settle(NEW.parent_id);
  END IF;
  IF moved THEN PERFORM mc_settle(OLD.parent_id); END IF;
  RETURN NULL;
END $f$;

-- ---- AFTER: a closed P0/P1 task moves the best unblocked task below up -----------------------
CREATE OR REPLACE FUNCTION mc_promote(freed text) RETURNS void LANGUAGE plpgsql AS $f$
DECLARE pick text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('mc_task_priority'));
  IF freed = 'P0' AND mc_open_in_tier('P0') < mc_priority_cap('P0') THEN
    pick := mc_best_in_tier('P1');
    IF pick IS NOT NULL THEN UPDATE mc_tasks SET priority = 'P0', updated_at = now() WHERE id = pick; END IF;
  END IF;
  IF freed IN ('P0', 'P1') AND mc_open_in_tier('P1') < mc_priority_cap('P1') THEN
    pick := mc_best_in_tier('P2');
    IF pick IS NOT NULL THEN UPDATE mc_tasks SET priority = 'P1', updated_at = now() WHERE id = pick; END IF;
  END IF;
END $f$;

CREATE OR REPLACE FUNCTION mc_tasks_rules_promote() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  IF OLD.level = 'task' AND OLD.priority IN ('P0', 'P1') AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL
     AND mc_is_open(OLD.status) AND NOT mc_is_open(NEW.status) THEN
    PERFORM mc_promote(OLD.priority);
  END IF;
  RETURN NULL;
END $f$;

-- ---- AFTER: hierarchy and caps, on the row as it is now ---------------------------------------
CREATE OR REPLACE FUNCTION mc_tasks_rules_check() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE cur mc_tasks; p mc_tasks; bad mc_tasks;
BEGIN
  SELECT * INTO cur FROM mc_tasks WHERE id = NEW.id;
  IF NOT FOUND OR cur.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' OR cur.level IS DISTINCT FROM OLD.level OR cur.parent_id IS DISTINCT FROM OLD.parent_id
     OR OLD.deleted_at IS NOT NULL THEN
    IF cur.level IS NULL THEN
      RAISE EXCEPTION '“%” needs a level: project, mission or task.', cur.name USING ERRCODE = 'check_violation';
    ELSIF cur.level = 'project' THEN
      IF cur.parent_id IS NOT NULL THEN
        RAISE EXCEPTION '“%” is a project, and a project is the top line: it can''t sit under another item.', cur.name
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      IF cur.parent_id IS NULL THEN
        RAISE EXCEPTION 'Every % belongs to a %: put “%” under one.', cur.level, mc_parent_level(cur.level), cur.name
          USING ERRCODE = 'check_violation';
      END IF;
      SELECT * INTO p FROM mc_tasks WHERE id = cur.parent_id AND deleted_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The item “%” is meant to sit under isn''t on the board.', cur.name USING ERRCODE = 'check_violation';
      END IF;
      IF p.level IS DISTINCT FROM mc_parent_level(cur.level) THEN
        RAISE EXCEPTION 'A % goes under a %, and “%” is a %.', cur.level, mc_parent_level(cur.level), p.name, mc_lv(p.level)
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND cur.level IS DISTINCT FROM OLD.level THEN
      SELECT * INTO bad FROM mc_tasks
        WHERE parent_id = cur.id AND deleted_at IS NULL AND level IS NOT NULL AND mc_parent_level(level) IS DISTINCT FROM cur.level
        ORDER BY position LIMIT 1;
      IF FOUND THEN
        RAISE EXCEPTION '“%” has a % under it (“%”), so it can''t become a %. Move that first.', cur.name, bad.level, bad.name, cur.level
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;
  IF cur.level = 'task' AND mc_priority_cap(cur.priority) IS NOT NULL AND mc_is_open(cur.status) THEN
    PERFORM pg_advisory_xact_lock(hashtext('mc_task_priority'));
    IF mc_open_in_tier(cur.priority) > mc_priority_cap(cur.priority) THEN
      RAISE EXCEPTION '% is full: it already holds % open tasks (blocked ones count). Finish one or move one down before making “%” %.',
        cur.priority, mc_priority_cap(cur.priority), cur.name, cur.priority USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END $f$;
`;

const TRIGGERS = `
DROP TRIGGER IF EXISTS mc_tasks_rules_before ON mc_tasks;
CREATE TRIGGER mc_tasks_rules_before BEFORE INSERT OR UPDATE ON mc_tasks
  FOR EACH ROW EXECUTE FUNCTION mc_tasks_rules_before();
DROP TRIGGER IF EXISTS mc_tasks_rules_10_tree ON mc_tasks;
CREATE TRIGGER mc_tasks_rules_10_tree AFTER INSERT OR UPDATE OF status, parent_id, deleted_at ON mc_tasks
  FOR EACH ROW EXECUTE FUNCTION mc_tasks_rules_tree();
DROP TRIGGER IF EXISTS mc_tasks_rules_20_promote ON mc_tasks;
CREATE TRIGGER mc_tasks_rules_20_promote AFTER UPDATE OF status ON mc_tasks
  FOR EACH ROW EXECUTE FUNCTION mc_tasks_rules_promote();
DROP TRIGGER IF EXISTS mc_tasks_rules_30_check ON mc_tasks;
CREATE CONSTRAINT TRIGGER mc_tasks_rules_30_check AFTER INSERT OR UPDATE ON mc_tasks
  DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION mc_tasks_rules_check();
`;

// Existing data, made to fit (finished items keep their history: status, done time and priority).
const DATA = `
-- Projects and missions lose their priority (finished ones too: only tasks have one).
UPDATE mc_tasks SET priority = NULL WHERE priority IS NOT NULL AND level IN ('project', 'mission');
UPDATE mc_tasks SET priority = NULL WHERE priority IS NOT NULL AND priority NOT IN ('P0', 'P1', 'P2');
-- Over the caps: the lowest open tasks in board order move down a tier (P0 first, then P1).
UPDATE mc_tasks SET priority = 'P1', updated_at = now() WHERE id IN (
  SELECT id FROM mc_tasks WHERE level = 'task' AND priority = 'P0' AND deleted_at IS NULL AND mc_is_open(status)
  ORDER BY position, created_at, id COLLATE "C" OFFSET 3);
UPDATE mc_tasks SET priority = 'P2', updated_at = now() WHERE id IN (
  SELECT id FROM mc_tasks WHERE level = 'task' AND priority = 'P1' AND deleted_at IS NULL AND mc_is_open(status)
  ORDER BY position, created_at, id COLLATE "C" OFFSET 3);
`;

const CONSTRAINTS = `
ALTER TABLE mc_tasks DROP CONSTRAINT IF EXISTS mc_tasks_priority_valid;
ALTER TABLE mc_tasks ADD CONSTRAINT mc_tasks_priority_valid CHECK (priority IS NULL OR priority IN ('P0', 'P1', 'P2'));
ALTER TABLE mc_tasks DROP CONSTRAINT IF EXISTS mc_tasks_priority_task_only;
ALTER TABLE mc_tasks ADD CONSTRAINT mc_tasks_priority_task_only CHECK (priority IS NULL OR level IS NULL OR level = 'task');
ALTER TABLE mc_tasks DROP CONSTRAINT IF EXISTS mc_tasks_task_length;
ALTER TABLE mc_tasks ADD CONSTRAINT mc_tasks_task_length CHECK (level IS DISTINCT FROM 'task' OR est_min IS NULL OR est_min BETWEEN 5 AND 240) NOT VALID;
`;

// Parents left at "Working on it" with nothing in progress under them go back to To Start (open
// items only, deepest first so a project sees its missions settled).
const SETTLE_ALL = `
UPDATE mc_tasks p SET status = 'To Start', updated_at = now()
WHERE p.deleted_at IS NULL AND p.status = 'Working on it' AND p.level = 'mission'
  AND EXISTS (SELECT 1 FROM mc_tasks c WHERE c.parent_id = p.id AND c.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM mc_tasks c WHERE c.parent_id = p.id AND c.deleted_at IS NULL AND mc_is_doing(c.status));
UPDATE mc_tasks p SET status = 'To Start', updated_at = now()
WHERE p.deleted_at IS NULL AND p.status = 'Working on it' AND p.level = 'project'
  AND EXISTS (SELECT 1 FROM mc_tasks c WHERE c.parent_id = p.id AND c.deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM mc_tasks c WHERE c.parent_id = p.id AND c.deleted_at IS NULL AND mc_is_doing(c.status));
`;

/** The whole install as one statement (a DO block), skipped once this version is in place. */
export const BOARD_RULES_SQL = `DO $install$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('mc_board_rules_install'));
  IF EXISTS (SELECT 1 FROM mc_settings WHERE key = 'boardRulesVersion' AND value = to_jsonb(${BOARD_RULES_VERSION})) THEN
    RETURN;
  END IF;
${FUNCTIONS}
${DATA}
${CONSTRAINTS}
${TRIGGERS}
${SETTLE_ALL}
  INSERT INTO mc_settings (key, value) VALUES ('boardRulesVersion', to_jsonb(${BOARD_RULES_VERSION}))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
END
$install$`;
