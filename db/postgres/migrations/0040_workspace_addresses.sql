-- The address of a workspace is permanent. Its display name can change.
-- Keep the old summary signature for consumers predating named Cloud links.
CREATE FUNCTION noticeos_identity.workspace_address(requested_workspace uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT w.slug FROM noticeos.workspaces w WHERE w.workspace_id = requested_workspace
$$;
REVOKE ALL ON FUNCTION noticeos_identity.workspace_address(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION noticeos_identity.workspace_address(uuid) TO noticeos_identity;

-- A global uniqueness constraint survives deletion of the workspace. No FK
-- and no application grants. An older release may have linked to an identity
-- alias, so protect that address too, without using it for new links.
CREATE TABLE noticeos_identity.workspace_address_claims (
  workspace_id uuid NOT NULL,
  slug text NOT NULL UNIQUE,
  PRIMARY KEY (workspace_id, slug)
);
REVOKE ALL ON noticeos_identity.workspace_address_claims FROM PUBLIC, noticeos_identity;

CREATE FUNCTION noticeos_identity.reserve_workspace_address()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE target uuid;
BEGIN
  IF TG_TABLE_NAME = 'workspaces' THEN
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id <> OLD.workspace_id OR NEW.slug <> OLD.slug) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Workspace address is permanent';
    END IF;
    target := NEW.workspace_id;
    IF TG_OP = 'INSERT' AND EXISTS (
      SELECT FROM noticeos_identity.workspace_address_claims WHERE workspace_id = target
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Workspace ID was already assigned';
    END IF;
  ELSE
    target := NEW.id;
  END IF;
  -- Same customer's canonical address and identity alias can coincide.
  -- The independent UNIQUE(slug) rejects every cross-customer collision.
  INSERT INTO noticeos_identity.workspace_address_claims(workspace_id, slug)
    VALUES(target, NEW.slug) ON CONFLICT (workspace_id, slug) DO NOTHING;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION noticeos_identity.reserve_workspace_address() FROM PUBLIC;

CREATE TRIGGER reserve_workspace_address AFTER INSERT OR UPDATE OF workspace_id, slug
  ON noticeos.workspaces FOR EACH ROW EXECUTE FUNCTION noticeos_identity.reserve_workspace_address();
CREATE TRIGGER reserve_organization_alias AFTER INSERT OR UPDATE OF id, slug
  ON noticeos_identity.auth_organization FOR EACH ROW EXECUTE FUNCTION noticeos_identity.reserve_workspace_address();

-- Both triggers hold their table locks until this transaction commits.
-- If two existing customers would have different rights to the same link,
-- refuse the migration instead of picking a winner.
INSERT INTO noticeos_identity.workspace_address_claims (workspace_id, slug)
  SELECT workspace_id, slug FROM noticeos.workspaces
  UNION
  SELECT id, slug FROM noticeos_identity.auth_organization;
