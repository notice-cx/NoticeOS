/** Creates customer workspaces and invites their first owners, for the person
 * the installation names as its operator. The list of operators is the server's
 * own configuration. Owning a workspace, an address in a request or a header
 * never makes anyone the operator. */
import { sql, type Transaction } from 'kysely';
import type { CustomerWorkspace, CustomerWorkspaceCommand, CustomerWorkspaceList, CustomerWorkspaceProblem, FirstOwnerState } from '@noticeos/contract/customer-workspaces';
import { createBrowserRequestPolicy, WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { customerAddress } from '../../../scripts/identity-protocol.mjs';
import { releasedDefaultDocuments } from '../../../scripts/released-defaults.mjs';
import { hasConflictingLegacyMailbox, identityEngine, lockActiveWorkspace, openIdentityDatabase, validateIdentityOptions, UUID,
  IdentityRefused, type IdentityDatabase, type IdentityOptions } from './identity-engine.mjs';

/** The same days a new link from the reissue command lasts. */
export const FIRST_OWNER_INVITATION_DAYS = 6;
export const CREATED_WORKSPACES_LIMIT = 200;
const OPERATORS_LIMIT = 16;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export interface FirstOwnerInvitation {
  readonly invitationId: string;
  readonly workspaceId: string;
  readonly email: string;
}
export interface WorkspaceCreationOptions extends IdentityOptions {
  /** Lowercase addresses from the installation's configuration. */
  readonly operators: readonly string[];
  /** Runs only after the workspace and its invitation are committed. */
  readonly deliver: (message: FirstOwnerInvitation) => Promise<void>;
}
export type WorkspaceCreationResult = CustomerWorkspaceList | { readonly workspaceId: string };
/** An answer the operator can act on. It is raised only after the operator is known. */
export class WorkspaceCreationStopped extends IdentityRefused {
  readonly problem: CustomerWorkspaceProblem;
  readonly workspaceId: string | undefined;
  constructor(problem: CustomerWorkspaceProblem, workspaceId?: string) {
    super('Workspace creation stopped');
    this.problem = problem;
    this.workspaceId = workspaceId;
  }
}
function refuse(): never { throw new IdentityRefused('Workspace creation refused'); }
function email(value: unknown): string {
  if (typeof value !== 'string' || value.length > 320 || !EMAIL.test(value)) refuse();
  return value.toLowerCase();
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) refuse();
  return value;
}

/** The server's list of operators, or a refusal. An empty list names nobody. */
export function installationOperators(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > OPERATORS_LIMIT
    || value.some(item => typeof item !== 'string' || item.length > 320 || !EMAIL.test(item) || item !== item.toLowerCase())
    || new Set(value).size !== value.length) throw new IdentityRefused('Installation operators are invalid');
  return Object.freeze([...value as string[]]);
}

function command(input: unknown): CustomerWorkspaceCommand {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse();
  const row = input as Record<string, unknown>;
  const fields: Record<string, readonly string[]> = { list: [], create: ['address', 'displayName', 'email'],
    send: ['workspaceId'], cancel: ['workspaceId'], invite: ['workspaceId', 'email'] };
  const kind = row.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(fields, kind)) refuse();
  const expected = ['kind', ...fields[kind]!];
  if (Object.keys(row).length !== expected.length || expected.some(key => !Object.hasOwn(row, key))) refuse();
  if (kind === 'list') return { kind };
  if (kind === 'create') {
    const { address, displayName } = row;
    if (!customerAddress(address) || typeof displayName !== 'string' || displayName.length < 1 || displayName.length > 80
      || displayName.trim() !== displayName || /\p{Cc}/u.test(displayName)) refuse();
    return { kind, address, displayName, email: email(row.email) };
  }
  const workspaceId = uuid(row.workspaceId);
  if (kind === 'invite') return { kind, workspaceId, email: email(row.email) };
  return kind === 'send' ? { kind, workspaceId } : { kind: 'cancel', workspaceId };
}

interface Invitation { id: string; email: string; status: string; open: boolean }
/** Every invitation of one workspace, newest first, locked. The caller holds its organization. */
async function invitations(trx: Transaction<IdentityDatabase>, workspaceId: string): Promise<readonly Invitation[]> {
  return (await sql<Invitation>`SELECT id, lower(email) AS email, status, status='pending' AND expires_at>clock_timestamp() AS open
    FROM noticeos_identity.auth_invitation WHERE organization_id=${workspaceId}::uuid
    ORDER BY created_at DESC, id FOR UPDATE`.execute(trx)).rows;
}
/** A workspace somebody joined belongs to its members: the operator invites nobody into it. */
async function neverJoined(trx: Transaction<IdentityDatabase>, workspaceId: string, known: readonly Invitation[]): Promise<void> {
  const members = await sql`SELECT 1 FROM noticeos_identity.auth_member WHERE organization_id=${workspaceId}::uuid LIMIT 1`.execute(trx);
  if (members.rows.length || known.some(item => item.status === 'accepted')) throw new WorkspaceCreationStopped('owner_joined');
}
/** Follows the reissue command: an open invitation is never replaced, and a
 * closed one stays as a record beside the new one. */
async function invite(trx: Transaction<IdentityDatabase>, workspaceId: string, recipient: string, inviter: string): Promise<FirstOwnerInvitation> {
  if (await hasConflictingLegacyMailbox(trx, recipient)) throw new WorkspaceCreationStopped('email_refused');
  await sql`UPDATE noticeos_identity.auth_invitation SET status='canceled'
    WHERE organization_id=${workspaceId}::uuid AND status='pending'`.execute(trx);
  const { rows: [row] } = await sql<{ id: string }>`INSERT INTO noticeos_identity.auth_invitation
      (organization_id,email,role,status,created_at,expires_at,inviter_id)
    VALUES(${workspaceId}::uuid,${recipient},'owner','pending',clock_timestamp(),
      clock_timestamp()+make_interval(days => ${FIRST_OWNER_INVITATION_DAYS}),${inviter}::uuid) RETURNING id`.execute(trx);
  return Object.freeze({ invitationId: uuid(row?.id), workspaceId, email: recipient });
}

/** The operator's list. A workspace with an owner shows no address: its owners invite each other from then on. */
async function overview(trx: Transaction<IdentityDatabase>): Promise<WorkspaceCreationResult> {
  const { rows } = await sql<{ workspace_id: string; address: string; display_name: string; status: string; owner: FirstOwnerState;
    created_at: Date | null; email: string | null; expires_at: Date | null; sent_at: Date | null }>`
    SELECT o.id AS workspace_id, noticeos_identity.workspace_address(o.id) AS address, w.display_name, w.status, c.created_at,
      CASE WHEN c.workspace_id IS NOT NULL AND NOT joined.yes THEN i.email END AS email,
      CASE WHEN c.workspace_id IS NOT NULL AND NOT joined.yes THEN i.expires_at END AS expires_at,
      CASE WHEN c.sent_invitation_id=i.id AND NOT joined.yes THEN c.sent_at END AS sent_at,
      CASE WHEN joined.yes THEN 'joined'
        WHEN c.workspace_id IS NULL OR i.status='accepted' THEN 'other'
        WHEN i.id IS NULL THEN 'none'
        WHEN i.status<>'pending' THEN 'canceled'
        WHEN i.expires_at<=clock_timestamp() THEN 'expired'
        WHEN c.sent_invitation_id=i.id THEN 'invited' ELSE 'unsent' END AS owner
    FROM noticeos_identity.auth_organization o
    JOIN LATERAL noticeos_identity.workspace_summary(o.id) w ON true
    LEFT JOIN noticeos_identity.created_workspaces c ON c.workspace_id=o.id
    CROSS JOIN LATERAL (SELECT EXISTS (SELECT FROM noticeos_identity.auth_member m WHERE m.organization_id=o.id AND m.role='owner') AS yes) joined
    LEFT JOIN LATERAL (SELECT n.* FROM noticeos_identity.auth_invitation n
      WHERE n.organization_id=o.id AND n.role='owner' ORDER BY (n.status='accepted') DESC, n.created_at DESC, n.id LIMIT 1) i ON true
    ORDER BY c.created_at DESC NULLS LAST, w.display_name, o.id LIMIT ${CREATED_WORKSPACES_LIMIT + 1}`.execute(trx);
  const instant = (value: Date | null) => value?.toISOString() ?? null;
  return { more: rows.length > CREATED_WORKSPACES_LIMIT, workspaces: rows.slice(0, CREATED_WORKSPACES_LIMIT).map(row => ({
    workspaceId: row.workspace_id, address: row.address, displayName: row.display_name,
    status: row.status as CustomerWorkspace['status'], owner: row.owner, createdAt: instant(row.created_at),
    email: row.email, expiresAt: instant(row.expires_at), sentAt: instant(row.sent_at) })) };
}

/** One operator command. Opens and closes its own connection. */
export async function manageCustomerWorkspaces(input: WorkspaceCreationOptions, request: Request, value: unknown): Promise<WorkspaceCreationResult> {
  const options = Object.freeze({ connectionString: input.connectionString, trustedOrigin: input.trustedOrigin,
    localTowerOrigin: input.localTowerOrigin, sessionSecret: input.sessionSecret });
  const origin = validateIdentityOptions(options), operators = installationOperators(input.operators), { deliver } = input;
  if (operators.length === 0 || typeof deliver !== 'function' || request.method !== 'POST' || request.headers.has('authorization')) refuse();
  createBrowserRequestPolicy(origin, options.localTowerOrigin).assertEffect(request);
  const session = uuid(request.headers.get(WORKSPACE_SESSION_HEADER)), headers = new Headers(request.headers), action = command(value);
  const { database } = await openIdentityDatabase(options);
  try {
    const transaction = <Value>(work: (trx: Transaction<IdentityDatabase>) => Promise<Value>) => database.transaction().execute(async trx => {
      await sql`SELECT set_config('statement_timeout','5000',true), set_config('lock_timeout','5000',true)`.execute(trx);
      return work(trx);
    });
    const outcome = await transaction(async trx => {
      const auth = identityEngine(trx, options, { transaction: false, validateSchema: false });
      /** The person whose open sign-in sent this request, when the installation names their verified address. */
      const operator = async (held: boolean): Promise<string> => {
        const current = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
        if (!current || current.session.id !== session) refuse();
        const { rows: [person] } = await sql<{ id: string }>`SELECT u.id FROM noticeos_identity.auth_session s
          JOIN noticeos_identity.auth_user u ON u.id=s.user_id
          WHERE s.id=${session}::uuid AND s.user_id=${current.user.id}::uuid AND s.expires_at>clock_timestamp()
            AND u.email_verified=true AND lower(u.email)=ANY(${[...operators]}::text[])
          ${held ? sql`FOR SHARE OF s,u` : sql``}`.execute(trx);
        return person?.id ?? refuse();
      };
      const person = await operator(false);
      const { rows: [store] } = await sql<{ ready: boolean }>`SELECT
        to_regclass('noticeos_identity.created_workspaces') IS NOT NULL AS ready`.execute(trx);
      if (!store?.ready) throw new WorkspaceCreationStopped('update_required');
      if (action.kind === 'list') return { listed: await overview(trx) };
      let workspaceId: string;
      if (action.kind === 'create') {
        try {
          const { rows: [made] } = await sql<{ id: string }>`SELECT noticeos_identity.create_workspace(${session}::uuid,
            ${crypto.randomUUID()}::uuid,${crypto.randomUUID()}::uuid,${action.address},${action.displayName},
            ${JSON.stringify(releasedDefaultDocuments())}::jsonb) AS id`.execute(trx);
          workspaceId = uuid(made?.id);
        } catch (error) {
          if ((error as { code?: unknown }).code === '23505') throw new WorkspaceCreationStopped('address_taken');
          throw error;
        }
      } else workspaceId = action.workspaceId;
      // The order every membership change takes: organization, workspace, sign-in, invitation.
      if (!await lockActiveWorkspace(trx, workspaceId)) refuse();
      if (await operator(true) !== person) refuse();
      const { rows: [created] } = await sql<{ sent: string | null }>`SELECT sent_invitation_id AS sent
        FROM noticeos_identity.created_workspaces WHERE workspace_id=${workspaceId}::uuid`.execute(trx);
      if (!created) refuse();
      const known = await invitations(trx, workspaceId), open = known.find(item => item.open);
      await neverJoined(trx, workspaceId, known);
      if (action.kind === 'cancel') {
        if (!open) throw new WorkspaceCreationStopped('invitation_closed');
        await sql`UPDATE noticeos_identity.auth_invitation SET status='canceled' WHERE id=${open.id}::uuid`.execute(trx);
        return { workspaceId };
      }
      if (action.kind === 'send') {
        if (!open) throw new WorkspaceCreationStopped('invitation_closed');
        return { workspaceId, message: { invitationId: open.id, workspaceId, email: open.email } };
      }
      if (open) {
        // Asking again for the same workspace and owner continues the first request.
        if (action.kind === 'invite') throw new WorkspaceCreationStopped('invitation_open');
        if (open.email !== action.email) throw new WorkspaceCreationStopped('invited_another');
        return { workspaceId, ...(created.sent === open.id ? {} : { message: { invitationId: open.id, workspaceId, email: open.email } }) };
      }
      return { workspaceId, message: await invite(trx, workspaceId, action.email, person) };
    });
    if ('listed' in outcome) return outcome.listed!;
    const { workspaceId, message } = outcome;
    if (message) {
      try { await deliver(message); } catch { throw new WorkspaceCreationStopped('delivery_failed', workspaceId); }
      // A failure here leaves the invitation shown as not sent, and sending it
      // again uses the same link.
      await transaction(trx => sql`UPDATE noticeos_identity.created_workspaces SET sent_invitation_id=${message.invitationId}::uuid,
        sent_at=clock_timestamp() WHERE workspace_id=${workspaceId}::uuid`.execute(trx)).catch(() => undefined);
    }
    return { workspaceId };
  } catch (error) {
    if (error instanceof WorkspaceCreationStopped) throw error;
    return refuse();
  } finally { await database.destroy(); }
}
