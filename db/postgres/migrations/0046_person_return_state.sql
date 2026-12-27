-- 0046_person_return_state.sql — lets a hosted person's own preferences hold
-- a second value, 'return': when they last read Home and which decisions they
-- asked to see again later (the `ReturnState` of
-- apps/tower/shared/return-state.ts). Rows keep the rules of 0019: one per
-- save, the newest for a workspace, person and name is current, none is changed
-- or removed.
--
-- The change only allows the extra name. An app release from before it keeps
-- reading and saving 'view' and never meets the new rows. A release after it on
-- a database without this migration reads no saved visit, so Home shows no
-- recap, and saving a reminder is refused.

ALTER TABLE noticeos.person_preferences
  DROP CONSTRAINT person_preferences_name_check,
  ADD CONSTRAINT person_preferences_name_check CHECK (name IN ('view', 'return'));
