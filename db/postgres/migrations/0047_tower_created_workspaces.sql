-- Lets the installation's operator create a customer workspace from the Tower.
--
-- The Tower's web process holds three logins: the application's, the identity
-- login and the service-grant lookup. None of them can add a workspace, and
-- none should gain the platform login's tables. This migration gives the
-- identity login a function that adds one new, empty, active workspace with the
-- released default settings and the grant its schedule runs under. It
-- cannot change, adopt, reopen or delete a workspace, and it makes nobody a
-- member: the first owner joins through an ordinary invitation, which the
-- identity login could already write.
--
-- Who the operator is stays outside the database, in the installation's own
-- configuration. The function still asks for the open sign-in of a person with
-- a verified address, and records that person beside the workspace.
--
-- Additive: no row, table or existing privilege changes. An application that
-- does not know this table runs as before.

-- One row per workspace created in the Tower. The rest of what the operator's
-- page shows is read from the invitation and the members.
CREATE TABLE noticeos_identity.created_workspaces (
  workspace_id uuid PRIMARY KEY REFERENCES noticeos.workspaces(workspace_id) ON DELETE RESTRICT,
  created_by uuid REFERENCES noticeos_identity.auth_user(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  -- The last invitation the mail service accepted. No foreign key: a deleted
  -- person's invitations are deleted with them.
  sent_invitation_id uuid,
  sent_at timestamptz,
  CONSTRAINT created_workspaces_sent_pair CHECK ((sent_invitation_id IS NULL)=(sent_at IS NULL))
);
REVOKE ALL ON noticeos_identity.created_workspaces FROM PUBLIC;
GRANT SELECT, UPDATE (sent_invitation_id, sent_at) ON noticeos_identity.created_workspaces TO noticeos_identity;

-- Asked again with the same address and name, it answers with the workspace it
-- made the first time, so a repeated or interrupted request adds nothing. Any
-- other workspace's address is refused: SQLSTATE 23505, from the permanent
-- address claims.
CREATE FUNCTION noticeos_identity.create_workspace(
  acting_session uuid, requested_workspace uuid, requested_service uuid,
  requested_slug text, requested_display text, released_documents jsonb
) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $$
DECLARE prior_workspace text; person uuid; existing uuid; enrollment uuid;
  at timestamptz := pg_catalog.clock_timestamp();
BEGIN
  prior_workspace := pg_catalog.current_setting('noticeos.workspace_id',true);
  IF acting_session IS NULL OR requested_workspace IS NULL OR requested_service IS NULL
    OR requested_slug IS NULL OR requested_display IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Workspace creation refused';
  END IF;
  -- Two requests for one address take turns. This lock is the first one here.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('noticeos:create-workspace:'||requested_slug,0));
  SELECT u.id INTO person FROM noticeos_identity.auth_session s
    JOIN noticeos_identity.auth_user u ON u.id=s.user_id
    WHERE s.id=acting_session AND s.expires_at>at AND u.email_verified FOR SHARE OF s,u;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Workspace creation refused'; END IF;

  SELECT c.workspace_id INTO existing FROM noticeos_identity.created_workspaces c
    JOIN noticeos.workspaces w ON w.workspace_id=c.workspace_id
    WHERE w.slug=requested_slug AND w.display_name=requested_display;
  IF FOUND THEN RETURN existing; END IF;

  -- The one existing way to add a workspace with its default settings. It also
  -- writes a platform enrollment, which this path does not use: the first owner
  -- gets an invitation instead, so the row goes before anyone could see it.
  enrollment := noticeos_platform.prepare_workspace(requested_workspace,requested_slug,requested_display,
    'unused@example.invalid',at+interval '1 day',released_documents);
  DELETE FROM noticeos_identity.platform_enrollment e WHERE e.id=enrollment;
  PERFORM pg_catalog.set_config('noticeos.workspace_id',requested_workspace::text,true);
  UPDATE noticeos.workspaces w SET status='active' WHERE w.workspace_id=requested_workspace;
  UPDATE noticeos_identity.auth_organization o SET name=requested_display WHERE o.id=requested_workspace;
  INSERT INTO noticeos_platform.workspace_service_grants(service_id,workspace_id,actions,expires_at)
    VALUES(requested_service,requested_workspace,ARRAY['workflows.run'],at+interval '1 year');
  INSERT INTO noticeos_identity.created_workspaces(workspace_id,created_by) VALUES(requested_workspace,person);
  PERFORM pg_catalog.set_config('noticeos.workspace_id',coalesce(prior_workspace,''),true);
  RETURN requested_workspace;
EXCEPTION WHEN OTHERS THEN
  PERFORM pg_catalog.set_config('noticeos.workspace_id',coalesce(prior_workspace,''),true);
  RAISE;
END
$$;
REVOKE ALL ON FUNCTION noticeos_identity.create_workspace(uuid,uuid,uuid,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION noticeos_identity.create_workspace(uuid,uuid,uuid,text,text,jsonb) TO noticeos_identity;

-- A server that starts checks that it opened the database of the workspace its
-- settings name. Before this table that meant no other workspace. True when the
-- named one exists and every other one was created in the Tower.
CREATE FUNCTION noticeos_identity.holds_only_created_beside(requested_workspace uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,pg_temp
AS $$
  SELECT EXISTS(SELECT 1 FROM noticeos.workspaces w WHERE w.workspace_id=requested_workspace)
    AND NOT EXISTS(SELECT 1 FROM noticeos.workspaces w WHERE w.workspace_id<>requested_workspace
      AND NOT EXISTS(SELECT 1 FROM noticeos_identity.created_workspaces c WHERE c.workspace_id=w.workspace_id))
$$;
REVOKE ALL ON FUNCTION noticeos_identity.holds_only_created_beside(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION noticeos_identity.holds_only_created_beside(uuid) TO noticeos_identity;
