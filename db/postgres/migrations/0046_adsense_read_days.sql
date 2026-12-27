-- 0046_adsense_read_days.sql — which days each AdSense read covered.
--
-- AdSense leaves out a day with no earnings, so its saved figures alone do not
-- tell a quiet day from one never read. Each read that works now adds a row
-- with the account it read and the first and last day it asked for. A day that
-- no read asked for leaves the month's revenue unknown instead of too small.
--
-- A product can also stop using an account: it moves to another, or takes a
-- break. The next collection saves the day it found that, whether or not the
-- account can still be read, so the days from then on are not taken for days
-- that nobody read.
--
-- Nothing is filled in for earlier reads: a day before a product's first row
-- here is judged as it was before this table, so saved figures stay as they
-- are. An application without this table's code runs unchanged.
--
-- Erase history covers the new table: erase_removed_asset is 0043's with one
-- more delete.

CREATE TABLE noticeos.revenue_reads (
  workspace_id uuid NOT NULL REFERENCES noticeos.workspaces,
  asset_id text NOT NULL,
  source text NOT NULL REFERENCES noticeos_ref.revenue_sources,
  -- The account, as revenue_observations names it.
  account_ref text NOT NULL CHECK (account_ref <> ''),
  read_at timestamptz NOT NULL,
  -- On the source's own clock, both days included. Null in a row that only
  -- says the product had stopped using the account.
  first_day date,
  last_day date,
  -- The day the product was found to have stopped using the account: it owes
  -- no day from this one on until the account is read again.
  left_on date,
  PRIMARY KEY (workspace_id, asset_id, source, read_at, account_ref),
  FOREIGN KEY (workspace_id, asset_id) REFERENCES noticeos.assets,
  CHECK (first_day <= last_day),
  CHECK (last_day < left_on),
  CHECK ((first_day IS NULL) = (last_day IS NULL)),
  CHECK (last_day IS NOT NULL OR left_on IS NOT NULL)
);

ALTER TABLE noticeos.revenue_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE noticeos.revenue_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_isolation ON noticeos.revenue_reads
  USING (workspace_id = noticeos.current_workspace_id())
  WITH CHECK (workspace_id = noticeos.current_workspace_id());
REVOKE ALL ON noticeos.revenue_reads FROM PUBLIC;
GRANT SELECT, INSERT ON noticeos.revenue_reads TO noticeos_app;
GRANT SELECT ON noticeos.revenue_reads TO noticeos_maint;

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
  DELETE FROM noticeos.revenue_reads WHERE workspace_id = workspace AND asset_id = target;
  GET DIAGNOSTICS n = ROW_COUNT; deleted := deleted || jsonb_build_object('revenue_reads', n);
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
