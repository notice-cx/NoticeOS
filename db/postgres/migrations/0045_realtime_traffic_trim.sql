-- 0045_realtime_traffic_trim.sql — lets the application delete old minute
-- readings from realtime_traffic_readings.
--
-- This replaces what 0043's comment says about that table: the standalone
-- installation no longer keeps its minute history for good. The job that adds
-- the readings keeps the last nine days, which cover today and the same day
-- last week, and deletes older ones in small batches.
--
-- Only the application may delete, and only in its own workspace, which row
-- security already ensures. A customer server neither adds nor deletes rows
-- here: readings a moved store brought along stay. Applying this migration
-- deletes nothing, and an application without the clean-up runs unchanged.

GRANT DELETE ON noticeos.realtime_traffic_readings TO noticeos_app;
