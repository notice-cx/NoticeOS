-- Erase history: the one removal of recorded history the application may ask
-- for. noticeos.erase_removed_asset deletes, in the caller's transaction and
-- workspace, every row a removed asset recorded: its reports, alerts, revenue
-- and cost records, readings, changes and notes. Its assets row, its icon and
-- the change record of who did what stay, so the audit trail keeps its link
-- and adding the domain again finds the same row at Restore.
--
-- The guards that keep history (retention, insight snapshots, the ledger)
-- allow deleting rows of the asset being erased, and only while the function
-- runs: it sets noticeos.erasing_asset for its own transaction, and
-- noticeos.erasing_asset() returns it only when the current user is the
-- schema owner, which inside the function it is. The application and maintenance
-- roles setting the same name change nothing, and still hold no DELETE on
-- these tables.

CREATE FUNCTION noticeos.erasing_asset() RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN current_user = (SELECT pg_get_userbyid(n.nspowner) FROM pg_namespace n WHERE n.nspname = 'noticeos')
    THEN nullif(current_setting('noticeos.erasing_asset', true), '') END
$$;

-- A row belongs to the asset being erased when its own asset_id names it, or,
-- for an observation, which has none, when its series does.
CREATE FUNCTION noticeos.erasing_row(workspace uuid, old_row jsonb) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT e.asset IS NOT NULL AND CASE
    WHEN old_row ? 'asset_id' THEN old_row ->> 'asset_id' = e.asset
    WHEN old_row ? 'series_id' THEN EXISTS (
      SELECT 1 FROM noticeos.measurement_series s
       WHERE s.workspace_id = workspace AND s.series_id = (old_row ->> 'series_id')::bigint AND s.asset_id = e.asset)
    ELSE false END
    FROM (SELECT noticeos.erasing_asset() AS asset) e
$$;

CREATE OR REPLACE FUNCTION noticeos.history_leaves_only_when_exported()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  stamp text := to_jsonb(OLD) ->> TG_ARGV[0];
  day   date := CASE WHEN length(stamp) = 10 THEN stamp::date
                     ELSE (stamp::timestamptz AT TIME ZONE 'UTC')::date END;
BEGIN
  IF noticeos.erasing_row(OLD.workspace_id, to_jsonb(OLD)) THEN
    RETURN OLD;
  END IF;
  IF day > (now() AT TIME ZONE 'UTC')::date - TG_ARGV[1]::interval THEN
    RAISE EXCEPTION '%: a row from % is inside the % the store keeps', TG_TABLE_NAME, day, TG_ARGV[1]
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM noticeos.analytical_exports e
     WHERE e.workspace_id = OLD.workspace_id AND e.table_name = TG_TABLE_NAME AND e.exported_through >= day
  ) THEN
    RAISE EXCEPTION '%: record the export that covers % before removing its rows', TG_TABLE_NAME, day
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $function$;

CREATE OR REPLACE FUNCTION noticeos.insight_snapshot_leaves_only_when_moved()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF noticeos.erasing_asset() = OLD.asset_id THEN
    RETURN OLD;
  END IF;
  IF noticeos.insight_snapshot_is_kept(OLD.workspace_id, OLD.asset_id, OLD.snapshot_id) THEN
    RAISE EXCEPTION 'asset_insight_snapshots: a site''s two newest snapshots stay in the store'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM noticeos.asset_insight_snapshot_moves m
     WHERE m.workspace_id = OLD.workspace_id AND m.snapshot_id = OLD.snapshot_id
       AND m.content_sha256 = OLD.content_sha256
  ) THEN
    RAISE EXCEPTION 'asset_insight_snapshots: record the move to the analytical store before removing a snapshot'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END $function$;

-- An entry still never changes; only Erase history deletes one.
CREATE OR REPLACE FUNCTION noticeos.ledger_entries_are_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND noticeos.erasing_asset() = OLD.asset_id THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'ledger: entries are immutable; book a correcting entry instead';
END $function$;

CREATE FUNCTION noticeos.erase_removed_asset(target text) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  workspace uuid := noticeos.current_workspace_id();
  site record;
  settings jsonb;
  deleted jsonb := '{}';
  n bigint;
BEGIN
  IF workspace IS NULL THEN
    RAISE EXCEPTION 'erase: name a workspace first' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.status, a.is_os INTO site FROM noticeos.assets a
   WHERE a.workspace_id = workspace AND a.asset_id = target FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'unknown_asset'); END IF;
  IF site.is_os THEN RETURN jsonb_build_object('outcome', 'system'); END IF;
  -- Removed is what the Tower reads: archived, and the saved asset list in
  -- force without an entry for it. A restore saves that entry, so the row
  -- lock above and this one keep the two from crossing.
  SELECT d.body::jsonb INTO settings FROM noticeos.config_documents d
   WHERE d.workspace_id = workspace AND d.document_key = 'integrations' FOR SHARE;
  IF NOT (site.status = 'retired' AND coalesce(
      jsonb_typeof(settings -> 'assets') = 'object' AND jsonb_typeof(settings -> 'catalog') = 'array'
      AND NOT (settings -> 'assets') ? target, false)) THEN
    RETURN jsonb_build_object('outcome', 'not_removed');
  END IF;

  PERFORM set_config('noticeos.erasing_asset', target, true);

  -- Children before the rows they name.
  DELETE FROM noticeos.notification_events q
   WHERE q.workspace_id = workspace AND (
     (q.source_kind = 'asset' AND q.source_ref = target)
     OR (q.source_kind = 'alert' AND q.source_ref IN (
       SELECT f.flag_number::text FROM noticeos.flags f WHERE f.workspace_id = workspace AND f.asset_id = target)));
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('notification_events', n);
  DELETE FROM noticeos.flag_evidence e USING noticeos.flags f
   WHERE e.workspace_id = workspace AND f.workspace_id = workspace AND e.flag_id = f.flag_id AND f.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('flag_evidence', n);
  DELETE FROM noticeos.flag_tunes t USING noticeos.flags f
   WHERE t.workspace_id = workspace AND f.workspace_id = workspace AND t.flag_id = f.flag_id AND f.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('flag_tunes', n);
  DELETE FROM noticeos.signal_observations o USING noticeos.measurement_series s
   WHERE o.workspace_id = workspace AND s.workspace_id = workspace AND o.series_id = s.series_id AND s.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('signal_observations', n);
  DELETE FROM noticeos.watch_window_readings r USING noticeos.watch_windows w
   WHERE r.workspace_id = workspace AND w.workspace_id = workspace AND r.window_id = w.window_id AND w.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('watch_window_readings', n);
  DELETE FROM noticeos.integration_capability_state c USING noticeos.capability_targets t
   WHERE c.workspace_id = workspace AND t.workspace_id = workspace AND c.target_seq = t.target_seq AND t.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('integration_capability_state', n);
  DELETE FROM noticeos.integration_health_events h USING noticeos.capability_targets t
   WHERE h.workspace_id = workspace AND t.workspace_id = workspace AND h.target_seq = t.target_seq AND t.asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('integration_health_events', n);
  DELETE FROM noticeos.mediavine_daily WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('mediavine_daily', n);

  -- Then every table that names the asset itself, parents last.
  DELETE FROM noticeos.flags WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('flags', n);
  DELETE FROM noticeos.pulses WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('pulses', n);
  DELETE FROM noticeos.signal_runs WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('signal_runs', n);
  DELETE FROM noticeos.measurement_series WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('measurement_series', n);
  DELETE FROM noticeos.watch_windows WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('watch_windows', n);
  DELETE FROM noticeos.capability_targets WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('capability_targets', n);
  DELETE FROM noticeos.mediavine_runs WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('mediavine_runs', n);
  DELETE FROM noticeos.mediavine_sites WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('mediavine_sites', n);
  DELETE FROM noticeos.mediavine_state WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('mediavine_state', n);
  -- Corrections name an entry of the same asset, so one statement takes a
  -- whole chain.
  DELETE FROM noticeos.ledger_entries WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('ledger_entries', n);
  DELETE FROM noticeos.revenue_observations WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('revenue_observations', n);
  DELETE FROM noticeos.stripe_subscription_snapshots WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('stripe_subscription_snapshots', n);
  DELETE FROM noticeos.tempo_mpp_payments WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('tempo_mpp_payments', n);
  DELETE FROM noticeos.tempo_mpp_sale_records WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('tempo_mpp_sale_records', n);
  DELETE FROM noticeos.dataforseo_request_charges WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('dataforseo_request_charges', n);
  -- An archive run goes; the archived object it points at may serve other
  -- runs and leaves under its own retention.
  DELETE FROM noticeos.archive_runs WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('archive_runs', n);
  DELETE FROM noticeos.asset_insight_snapshots WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('asset_insight_snapshots', n);
  DELETE FROM noticeos.asset_insight_snapshot_moves WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('asset_insight_snapshot_moves', n);
  DELETE FROM noticeos.annotations WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('annotations', n);
  DELETE FROM noticeos.item_dispositions WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('item_dispositions', n);
  DELETE FROM noticeos.counter_readings WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('counter_readings', n);
  DELETE FROM noticeos.realtime_traffic_readings WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('realtime_traffic_readings', n);
  DELETE FROM noticeos.traffic_comparison_reports WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('traffic_comparison_reports', n);
  DELETE FROM noticeos.hygiene_checks WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('hygiene_checks', n);
  DELETE FROM noticeos.reclamation_targets WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('reclamation_targets', n);
  DELETE FROM noticeos.research_log WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('research_log', n);
  DELETE FROM noticeos.codebase_reports WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('codebase_reports', n);
  DELETE FROM noticeos.alert_daily_counts WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('alert_daily_counts', n);

  PERFORM set_config('noticeos.erasing_asset', '', true);
  RETURN jsonb_build_object('outcome', 'erased', 'deleted', deleted);
END
$$;
REVOKE ALL ON FUNCTION noticeos.erase_removed_asset(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION noticeos.erase_removed_asset(text) TO noticeos_app;

-- The change record names who erased an asset, as it does every other asset
-- change; the earlier events stay allowed.
ALTER TABLE noticeos.workspace_mutation_audit
  DROP CONSTRAINT workspace_mutation_audit_event_check,
  ADD CONSTRAINT workspace_mutation_audit_event_check CHECK (event IN (
    'asset.create','asset.column','asset.move','asset.erase',
    'decision.set','decision.clear','annotation.create','watch.create',
    'flag.acknowledge','flag.resolve','flag.snooze','flag.unsnooze','flag.tune'
  ));
