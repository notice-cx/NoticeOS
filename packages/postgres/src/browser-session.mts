/** Browser choices are fresh identity facts, never workspace capabilities.
 * This one read owns and closes its connection; there is no active-organization
 * fallback and no public arbitrary workspace-summary lookup. */
import { sql } from 'kysely';
import { identityEngine, identityMembership, openIdentityDatabase, validateIdentityOptions, UUID,
  IdentityRefused, type IdentityOptions } from './identity-engine.mjs';
import type { MembershipRole, SessionFacts, WorkspaceStatus } from './identity.mjs';
import { normalizedDisplayName, type PersonalProfile } from '../../../scripts/identity-protocol.mjs';

export const WORKSPACE_CHOICES_PAGE_SIZE = 100;
export interface BrowserWorkspaceChoice {
  readonly workspaceId: string;
  readonly slug?: string;
  readonly displayName: string;
  readonly status: WorkspaceStatus;
  readonly role: MembershipRole;
}
export interface BrowserSessionSnapshot {
  readonly session: SessionFacts;
  readonly workspaces: readonly BrowserWorkspaceChoice[];
  readonly nextCursor: string | null;
  readonly selectedWorkspace: BrowserWorkspaceChoice | null;
  /** The installation's configuration names this person's verified address.
   * It only shows the operator's page; that page's commands check it again. */
  readonly installationOperator?: true;
}
function refuse(): never { throw new IdentityRefused('Browser session unavailable'); }
function selector(value: string | null): string | null {
  if (value !== null && (typeof value !== 'string' || !UUID.test(value))) refuse();
  return value;
}
function choice(value: unknown): BrowserWorkspaceChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse();
  const row = value as Record<string, unknown>;
  if (typeof row.workspace_id !== 'string' || !UUID.test(row.workspace_id)
    || (row.slug !== null && (typeof row.slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(row.slug)))
    || typeof row.display_name !== 'string'
    || !['active', 'provisioning', 'suspended'].includes(String(row.status))
    || !['owner', 'operator', 'viewer'].includes(String(row.role))) refuse();
  return Object.freeze({ workspaceId: row.workspace_id, ...(row.slug === null ? {} : { slug: row.slug }), displayName: row.display_name,
    status: row.status as WorkspaceStatus, role: row.role as MembershipRole });
}

/** The captured session and its current membership select the verified person. */
export async function personalProfile(options: IdentityOptions, headers: Headers, workspace: string,
  session: string, editable: boolean, name?: string): Promise<PersonalProfile | null> {
  validateIdentityOptions(options);
  if (!UUID.test(workspace) || !UUID.test(session)
    || (name !== undefined && (!editable || normalizedDisplayName(name) !== name))) return null;
  const { database } = await openIdentityDatabase(options);
  try {
    return await database.transaction().execute(async trx => {
      if (name === undefined) await sql`SET TRANSACTION READ ONLY`.execute(trx);
      await sql`SELECT set_config('statement_timeout','5000',true), set_config('lock_timeout','5000',true)`.execute(trx);
      const auth = identityEngine(trx, options, { transaction: false, validateSchema: false });
      const member = await identityMembership(trx, auth, headers, workspace, true, name !== undefined);
      if (member?.sessionId !== session || member.workspaceStatus !== 'active') return null;
      const { rows: [person] } = await sql<{ name: string; email: string }>`
        SELECT name, email FROM noticeos_identity.auth_user
        WHERE id=${member.principalId}::uuid AND email_verified=true
        ${name === undefined ? sql`` : sql`FOR UPDATE`}`.execute(trx);
      if (!person) return null;
      if (name !== undefined && name !== person.name
        && !(await auth.api.updateUser({ headers, body: { name } })).status) throw new Error('Profile update unavailable');
      return { displayName: name ?? person.name, email: person.email, editable };
    });
  } finally { await database.destroy(); }
}

/** A person used Notice in this browser, so their sign-in ends 7 days from now.
 * This is the only place that renews one, and only one that is still open, whose
 * person is still a member of the workspace on their page, or of any workspace
 * when the page shows none. The row is locked, so one that is ended at the same
 * moment stays ended. Answers the cookies to set, none when nothing changed. */
export async function renewSignIn(options: IdentityOptions, headers: Headers, session: string,
  workspace: string | null): Promise<readonly string[]> {
  const origin = validateIdentityOptions(options);
  if (!UUID.test(session)) refuse();
  selector(workspace);
  const { database } = await openIdentityDatabase(options);
  try {
    return await database.transaction().execute(async trx => {
      await sql`SELECT set_config('statement_timeout','5000',true), set_config('lock_timeout','5000',true)`.execute(trx);
      const auth = identityEngine(trx, options, { transaction: false, validateSchema: false });
      const current = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
      if (current?.session.id !== session) return [];
      const { rows } = await sql`SELECT 1 FROM noticeos_identity.auth_session s
        JOIN noticeos_identity.auth_user u ON u.id=s.user_id
        WHERE s.id=${session}::uuid AND s.user_id=${current.user.id}::uuid
          AND s.expires_at>clock_timestamp() AND u.email_verified=true
          AND EXISTS (SELECT FROM noticeos_identity.auth_member m WHERE m.user_id=s.user_id
            AND (${workspace}::uuid IS NULL OR m.organization_id=${workspace}::uuid))
        FOR UPDATE OF s`.execute(trx);
      if (rows.length !== 1) return [];
      const response = await auth.handler(new Request(`${origin}/api/auth/get-session?disableCookieCache=true`, {
        method: 'POST', headers: { origin, cookie: headers.get('cookie') ?? '' } }));
      if (response.status !== 200) refuse();
      return response.headers.getSetCookie();
    });
  } catch { return refuse(); }
  finally { await database.destroy(); }
}

/** Keyset pages keep responses bounded by membership count. A page cursor is
 * only an ordering marker, not authority. Selection is read in the same SQL
 * snapshot even when it is on another page; it must be active to be selected.
 * A verified person without memberships has an empty list and no selection. */
export async function readBrowserSession(input: IdentityOptions, headers: Headers,
  requestedWorkspaceId: string | null = null, afterWorkspaceId: string | null = null,
  installationOperators: readonly string[] = []): Promise<BrowserSessionSnapshot | null> {
  const options = Object.freeze({ connectionString: input.connectionString,
    trustedOrigin: input.trustedOrigin, localTowerOrigin: input.localTowerOrigin, sessionSecret: input.sessionSecret });
  validateIdentityOptions(options);
  const selected = selector(requestedWorkspaceId), after = selector(afterWorkspaceId);
  const proof = new Headers(headers), operators = [...installationOperators];
  const { database } = await openIdentityDatabase(options);
  try {
    const auth = identityEngine(database, options, { transaction: true, validateSchema: true });
    const context = await auth.$context;
    await context.checkSchema?.();
    const verified = await auth.api.getSession({ headers: proof,
      query: { disableCookieCache: true, disableRefresh: true } });
    if (!verified) return null;
    const result = await database.transaction().execute(async trx => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      // Older stores still support explicit UUID selection. Never infer a
      // public address from the identity service's generated organization slug.
      const { rows: [schema] } = await sql<{ addresses: boolean }>`
        SELECT set_config('statement_timeout','5000',true), set_config('lock_timeout','5000',true),
          to_regprocedure('noticeos_identity.workspace_address(uuid)') IS NOT NULL AS addresses`.execute(trx);
      const address = schema?.addresses ? sql`noticeos_identity.workspace_address(m.organization_id)` : sql`NULL::text`;
      return sql<{ user_id: string; session_id: string; expires_at: Date;
        operates: boolean; choices: unknown; selected: unknown }>`
        WITH current_person AS (
          SELECT s.user_id, s.id AS session_id, s.expires_at, lower(u.email)=ANY(${operators}::text[]) AS operates
          FROM noticeos_identity.auth_session s
          JOIN noticeos_identity.auth_user u ON u.id=s.user_id
          WHERE s.id=${verified.session.id}::uuid AND s.user_id=${verified.user.id}::uuid
            AND s.expires_at>clock_timestamp() AND u.email_verified=true
        ), choices AS (
          SELECT w.workspace_id, ${address} AS slug, w.display_name, w.status, m.role
          FROM current_person p
          JOIN noticeos_identity.auth_member m ON m.user_id=p.user_id
          JOIN LATERAL noticeos_identity.workspace_summary(m.organization_id) w ON true
          WHERE (${after}::uuid IS NULL OR m.organization_id>${after}::uuid)
          ORDER BY m.organization_id LIMIT ${WORKSPACE_CHOICES_PAGE_SIZE + 1}
        )
        SELECT p.user_id, p.session_id, p.expires_at, p.operates,
          COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.workspace_id) FROM choices c),'[]'::jsonb) AS choices,
          (SELECT jsonb_build_object('workspace_id',w.workspace_id,'slug',${address},'display_name',w.display_name,
              'status',w.status,'role',m.role)
            FROM noticeos_identity.auth_member m
            JOIN LATERAL noticeos_identity.workspace_summary(m.organization_id) w ON true
            WHERE m.user_id=p.user_id AND m.organization_id=${selected}::uuid
              AND w.status='active') AS selected
        FROM current_person p`.execute(trx);
    });
    if (result.rows.length === 0) return null;
    if (result.rows.length !== 1) refuse();
    const row = result.rows[0]!;
    if (!Array.isArray(row.choices) || row.choices.length > WORKSPACE_CHOICES_PAGE_SIZE + 1) refuse();
    const workspaces = row.choices.slice(0, WORKSPACE_CHOICES_PAGE_SIZE).map(choice);
    const selectedWorkspace = row.selected === null ? null : choice(row.selected);
    if (selected !== null && selectedWorkspace?.workspaceId !== selected) refuse();
    return Object.freeze({
      session: Object.freeze({ principalId: row.user_id, sessionId: row.session_id, expiresAt: row.expires_at.toISOString() }),
      workspaces: Object.freeze(workspaces),
      nextCursor: row.choices.length > WORKSPACE_CHOICES_PAGE_SIZE ? workspaces.at(-1)!.workspaceId : null,
      selectedWorkspace,
      ...(row.operates === true ? { installationOperator: true as const } : {}),
    });
  } catch { return refuse(); }
  finally { await database.destroy(); }
}
