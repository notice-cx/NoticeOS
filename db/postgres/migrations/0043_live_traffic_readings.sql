-- 0043_live_traffic_readings.sql — a customer server's own short record of
-- live visitor minutes, so today's line on the Wall's Today chart has no hole
-- between Google's processed minutes and the live half hour.
--
-- The customer server reads each site's live 30 minutes from Google and keeps
-- each reading here for two days; the application deletes older ones as it
-- writes. Only this table allows that. realtime_traffic_readings, the minute
-- history the standalone installation keeps for good (and a store moved from
-- one may still hold), stays append-only: this migration does not touch it.
--
-- Erase history covers the new table: erase_removed_asset is 0042's with one
-- more delete. An application without this table's code runs unchanged.

CREATE TABLE noticeos.live_traffic_readings (
  workspace_id uuid NOT NULL REFERENCES noticeos.workspaces,
  asset_id text NOT NULL,
  property_ref text NOT NULL CHECK (property_ref <> ''),
  observed_at timestamptz NOT NULL,
  -- The 30 minutes the reading covers, oldest first; the minute it was taken
  -- in was still running, so the last is always null.
  minutes jsonb NOT NULL CHECK (jsonb_typeof(minutes) = 'array' AND jsonb_array_length(minutes) = 30),
  PRIMARY KEY (workspace_id, asset_id, property_ref, observed_at),
  FOREIGN KEY (workspace_id, asset_id) REFERENCES noticeos.assets
);

ALTER TABLE noticeos.live_traffic_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE noticeos.live_traffic_readings FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON noticeos.live_traffic_readings
  USING (workspace_id = noticeos.current_workspace_id())
  WITH CHECK (workspace_id = noticeos.current_workspace_id());
REVOKE ALL ON noticeos.live_traffic_readings FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON noticeos.live_traffic_readings TO noticeos_app;
GRANT SELECT, DELETE ON noticeos.live_traffic_readings TO noticeos_maint;

CREATE OR REPLACE FUNCTION noticeos.erase_removed_asset(target text) RETURNS jsonb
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
  DELETE FROM noticeos.live_traffic_readings WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('live_traffic_readings', n);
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
