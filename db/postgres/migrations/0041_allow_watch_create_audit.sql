-- Opening an outcome check records the person who opened it, as the other site
-- and alert changes do. The earlier events stay allowed, so an app release
-- from before this one keeps writing its own records.
ALTER TABLE noticeos.workspace_mutation_audit
  DROP CONSTRAINT workspace_mutation_audit_event_check,
  ADD CONSTRAINT workspace_mutation_audit_event_check CHECK (event IN (
    'asset.create','asset.column','asset.move',
    'decision.set','decision.clear','annotation.create','watch.create',
    'flag.acknowledge','flag.resolve','flag.snooze','flag.unsnooze','flag.tune'
  ));
