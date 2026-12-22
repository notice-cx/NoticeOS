-- Job history clean-up. A workspace's scheduled jobs keep their full record
-- for 30 days, and a run that did not succeed keeps it for good. After 30
-- days a successful run may leave, and the moment it does Postgres adds it to
-- one line for its job and UTC day in noticeos.hosted_job_days. Only the
-- application removes runs, its own workspace's, in small batches;
-- maintenance holds no DELETE on them. The triggers below refuse any other
-- removal, and a finished run's outcome never changes, so a run that did not
-- succeed cannot be rewritten into one that may leave.
--
-- What a run may not lose by leaving is its guarantee to run once. The runner
-- refuses to repeat a run whose row exists, so a removed run must stay refused
-- without its row: a run may leave only when its name starts with the time it
-- was due (as every customer schedule names it), its day's line records the
-- latest such time it holds, and a new run named for a time no later than
-- that is refused. Runs named otherwise (a requested backup, the demo's days)
-- never leave.
--
-- Additive: the previous application never deletes, and the check on a new
-- run finds no day lines until this one has removed something.

CREATE TABLE noticeos.hosted_job_days (
  workspace_id uuid NOT NULL REFERENCES noticeos.workspaces(workspace_id),
  lane text NOT NULL CHECK (lane ~ '^[a-z][a-z0-9._-]{0,63}$'),
  day date NOT NULL,
  runs integer NOT NULL CHECK (runs >= 1),
  skipped integer NOT NULL CHECK (skipped BETWEEN 0 AND runs),
  first_started_at timestamptz NOT NULL,
  last_finished_at timestamptz NOT NULL,
  last_outcome text NOT NULL CHECK (last_outcome IN ('ran','skipped')),
  -- The time the latest removed run's name gives, kept as that text: names
  -- are compared as written, and an ill-formed time cannot fail a later check.
  due_through text NOT NULL CHECK (due_through ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'),
  summarized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (last_finished_at >= first_started_at),
  PRIMARY KEY (workspace_id, lane, day)
);
ALTER TABLE noticeos.hosted_job_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE noticeos.hosted_job_days FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON noticeos.hosted_job_days
  USING (workspace_id=noticeos.current_workspace_id()) WITH CHECK (workspace_id=noticeos.current_workspace_id());
REVOKE ALL ON noticeos.hosted_job_days FROM PUBLIC;
GRANT SELECT ON noticeos.hosted_job_days TO noticeos_app, noticeos_maint;

-- Finds the oldest successful runs of a job, and its newest, without reading
-- the runs that did not succeed.
CREATE INDEX hosted_job_succeeded_runs ON noticeos.hosted_job_occurrences(workspace_id,lane,created_at)
  WHERE state='succeeded';

-- The time a run's name starts with, as written; NULL for any other name.
CREATE FUNCTION noticeos.hosted_job_due(occurrence text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT substring(occurrence FROM '^(?:manual/)?([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z)/')
$$;

-- A run may leave when it and every attempt at it succeeded, it finished more
-- than 30 days ago, a later run of the same job succeeded, and its name gives
-- the time it was due, also more than 30 days ago. That time becomes its day
-- line's due_through, which refuses every later run due no later than it, so a
-- name dated in the future must never leave.
CREATE FUNCTION noticeos.hosted_job_run_may_leave(workspace uuid, job text, run text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM noticeos.hosted_job_occurrences o
     WHERE o.workspace_id = workspace AND o.lane = job AND o.occurrence = run
       AND o.state = 'succeeded' AND o.updated_at < now() - interval '30 days'
       AND noticeos.hosted_job_due(o.occurrence)
           <= to_char((now() - interval '30 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       AND NOT EXISTS (
         SELECT 1 FROM noticeos.hosted_job_attempts a
          WHERE a.workspace_id = o.workspace_id AND a.lane = o.lane AND a.occurrence = o.occurrence
            AND a.state <> 'succeeded')
       AND EXISTS (
         SELECT 1 FROM noticeos.hosted_job_occurrences n
          WHERE n.workspace_id = o.workspace_id AND n.lane = o.lane AND n.state = 'succeeded'
            AND n.created_at > o.created_at))
$$;

CREATE FUNCTION noticeos.hosted_job_attempt_leaves_with_its_run() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.workspace_id IS DISTINCT FROM noticeos.current_workspace_id()
     OR NOT noticeos.hosted_job_run_may_leave(OLD.workspace_id, OLD.lane, OLD.occurrence) THEN
    RAISE EXCEPTION 'hosted_job_attempts: an attempt stays while its run must stay in full'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER hosted_job_attempt_leaves_with_its_run BEFORE DELETE ON noticeos.hosted_job_attempts
  FOR EACH ROW EXECUTE FUNCTION noticeos.hosted_job_attempt_leaves_with_its_run();

-- Runs with the owner's rights to write the day line, which no role may
-- write directly, and only in the caller's own workspace: row security on
-- hosted_job_days still applies, so the caller must have named the
-- workspace the run belongs to.
CREATE FUNCTION noticeos.hosted_job_run_leaves_a_day_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  all_skipped boolean := EXISTS (SELECT 1 FROM jsonb_each(OLD.steps))
    AND NOT EXISTS (SELECT 1 FROM jsonb_each(OLD.steps) s WHERE s.value ->> 'state' IS DISTINCT FROM 'skipped');
BEGIN
  IF OLD.workspace_id IS DISTINCT FROM noticeos.current_workspace_id()
     OR NOT noticeos.hosted_job_run_may_leave(OLD.workspace_id, OLD.lane, OLD.occurrence) THEN
    RAISE EXCEPTION 'hosted_job_occurrences: a run stays in full for 30 days, and for good unless it succeeded'
      USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO noticeos.hosted_job_days AS d
    (workspace_id, lane, day, runs, skipped, first_started_at, last_finished_at, last_outcome, due_through)
  VALUES (OLD.workspace_id, OLD.lane, (OLD.created_at AT TIME ZONE 'UTC')::date, 1, all_skipped::int,
    OLD.created_at, OLD.updated_at, CASE WHEN all_skipped THEN 'skipped' ELSE 'ran' END,
    noticeos.hosted_job_due(OLD.occurrence))
  ON CONFLICT (workspace_id, lane, day) DO UPDATE SET
    runs = d.runs + 1,
    skipped = d.skipped + EXCLUDED.skipped,
    first_started_at = least(d.first_started_at, EXCLUDED.first_started_at),
    last_finished_at = greatest(d.last_finished_at, EXCLUDED.last_finished_at),
    last_outcome = CASE WHEN EXCLUDED.last_finished_at >= d.last_finished_at THEN EXCLUDED.last_outcome ELSE d.last_outcome END,
    due_through = greatest(d.due_through, EXCLUDED.due_through);
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION noticeos.hosted_job_run_leaves_a_day_line() FROM PUBLIC;
CREATE TRIGGER hosted_job_run_leaves_a_day_line BEFORE DELETE ON noticeos.hosted_job_occurrences
  FOR EACH ROW EXECUTE FUNCTION noticeos.hosted_job_run_leaves_a_day_line();

-- A new run named for a time a day line already covers may have run and left.
-- A run that is still present goes on to the runner's own check.
CREATE FUNCTION noticeos.hosted_job_run_not_summarized() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  due text := noticeos.hosted_job_due(NEW.occurrence);
BEGIN
  IF due IS NOT NULL
     AND EXISTS (SELECT 1 FROM noticeos.hosted_job_days d
                  WHERE d.workspace_id = NEW.workspace_id AND d.lane = NEW.lane AND d.due_through >= due)
     AND NOT EXISTS (SELECT 1 FROM noticeos.hosted_job_occurrences o
                      WHERE o.workspace_id = NEW.workspace_id AND o.lane = NEW.lane AND o.occurrence = NEW.occurrence) THEN
    RAISE EXCEPTION 'hosted_job_occurrences: % % may have run already; it is summarized and does not run again', NEW.lane, NEW.occurrence
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hosted_job_run_not_summarized BEFORE INSERT ON noticeos.hosted_job_occurrences
  FOR EACH ROW EXECUTE FUNCTION noticeos.hosted_job_run_not_summarized();

-- The runner moves a run only out of `running`, `retryable` and `blocked`,
-- and changes only an attempt that has not finished.
CREATE FUNCTION noticeos.hosted_job_outcome_is_fixed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME = 'hosted_job_occurrences' THEN
    IF OLD.state IN ('succeeded','uncertain','exhausted') AND NEW.state IS DISTINCT FROM OLD.state THEN
      RAISE EXCEPTION 'hosted_job_occurrences: a finished run keeps its outcome' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.finished_at IS NOT NULL
     AND (NEW.state IS DISTINCT FROM OLD.state OR NEW.finished_at IS DISTINCT FROM OLD.finished_at) THEN
    RAISE EXCEPTION 'hosted_job_attempts: a finished attempt keeps its outcome' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hosted_job_outcome_is_fixed BEFORE UPDATE ON noticeos.hosted_job_occurrences
  FOR EACH ROW EXECUTE FUNCTION noticeos.hosted_job_outcome_is_fixed();
CREATE TRIGGER hosted_job_outcome_is_fixed BEFORE UPDATE ON noticeos.hosted_job_attempts
  FOR EACH ROW EXECUTE FUNCTION noticeos.hosted_job_outcome_is_fixed();

GRANT DELETE ON noticeos.hosted_job_occurrences, noticeos.hosted_job_attempts TO noticeos_app;
