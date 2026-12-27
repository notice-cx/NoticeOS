// Private shared maintained engine. Public modules expose facts or fixed login
// actions; the raw library handler and organization administration stay private.
import { createBrowserRequestPolicy } from '../../../scripts/browser-request-policy.mjs';
import { Pool } from 'pg';
import { betterAuth } from 'better-auth/minimal';
import { organization, emailOTP, jwt } from 'better-auth/plugins';
import { oauthProvider } from '@better-auth/oauth-provider';
import { defaultAc, ownerAc } from 'better-auth/plugins/organization/access';
import { createAuthMiddleware, formCsrfMiddleware } from 'better-auth/api';
import { kyselyAdapter } from '@better-auth/kysely-adapter';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import type { AuthContext, BetterAuthPlugin } from '@better-auth/core';
import { AGENT_ACCESS_PAGE, AGENT_ACCESS_SECONDS, AGENT_REFRESH_SECONDS, AGENT_RESOURCE_NAME, AGENT_DEFAULT_SCOPES, AGENT_SCOPES, OFFLINE_ACCESS,
  agentResourceUri } from '../../../scripts/agent-access.mjs';
export const IDENTITY_ROLE = 'noticeos_identity';
export const IDENTITY_SCHEMA = 'noticeos_identity';
export interface IdentityOptions {
  readonly connectionString: string;
  readonly trustedOrigin: string;
  readonly localTowerOrigin?: string;
  readonly sessionSecret: string;
}
export class IdentityRefused extends Error { override name = 'IdentityRefused'; }
export interface EmailCodeMessage { readonly email: string; readonly code: string; }
export interface InvitationMessage {
  readonly invitationId: string;
  readonly workspaceId: string;
  readonly email: string;
  readonly role: 'owner' | 'operator' | 'viewer';
  readonly expiresAt: string;
}
export type IdentityDatabase = Record<string, Record<string, unknown>>;

/** Static mappings shared by the maintained engine and schema qualification. */
export const IDENTITY_NAMES = {
  user: { modelName: 'auth_user', fields: { emailVerified: 'email_verified', createdAt: 'created_at', updatedAt: 'updated_at' } },
  session: { modelName: 'auth_session', fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at', ipAddress: 'ip_address', userAgent: 'user_agent', userId: 'user_id' } },
  account: { modelName: 'auth_account', fields: { accountId: 'account_id', providerId: 'provider_id', userId: 'user_id', accessToken: 'access_token', refreshToken: 'refresh_token', idToken: 'id_token', accessTokenExpiresAt: 'access_token_expires_at', refreshTokenExpiresAt: 'refresh_token_expires_at', createdAt: 'created_at', updatedAt: 'updated_at' } },
  verification: { modelName: 'auth_verification', fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' } },
  organization: {
    organization: { modelName: 'auth_organization', fields: { createdAt: 'created_at' } },
    member: { modelName: 'auth_member', fields: { organizationId: 'organization_id', userId: 'user_id', createdAt: 'created_at' } },
    invitation: { modelName: 'auth_invitation', fields: { organizationId: 'organization_id', expiresAt: 'expires_at', createdAt: 'created_at', inviterId: 'inviter_id' } },
    session: { fields: { activeOrganizationId: 'active_organization_id' } },
  },
} as const;

/** The library's camelCase field, as the store's snake_case column. */
function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1_$2').replace(/([A-Z])([A-Z][a-z])/gu, '$1_$2').toLowerCase();
}
function model<const F extends readonly string[]>(modelName: string, fields: F) {
  return { modelName, fields: Object.fromEntries(fields.map(field => [field, snake(field)])) as Record<F[number], string> };
}
/** Agent sign-in's maintained tables: signing
 * keys, OAuth clients, the protected resources, tokens and consents. */
export const AGENT_NAMES = {
  jwks: model('auth_jwks', ['publicKey', 'privateKey', 'createdAt', 'expiresAt', 'alg', 'crv']),
  oauth: {
    oauthClient: model('auth_oauth_client', ['clientId', 'clientSecret', 'clientDiscoveryId', 'disabled', 'skipConsent',
      'enableEndSession', 'subjectType', 'scopes', 'clientCredentialsScopes', 'userId', 'createdAt', 'updatedAt', 'name',
      'uri', 'icon', 'contacts', 'tos', 'policy', 'softwareId', 'softwareVersion', 'softwareStatement', 'redirectUris',
      'postLogoutRedirectUris', 'backchannelLogoutUri', 'backchannelLogoutSessionRequired', 'tokenEndpointAuthMethod',
      'applicationType', 'jwks', 'jwksUri', 'grantTypes', 'responseTypes', 'requirePKCE', 'dpopBoundAccessTokens',
      'referenceId', 'metadata']),
    oauthResource: model('auth_oauth_resource', ['identifier', 'name', 'accessTokenTtl', 'refreshTokenTtl',
      'signingAlgorithm', 'signingKeyId', 'allowedScopes', 'customClaims', 'dpopBoundAccessTokensRequired', 'disabled',
      'createdAt', 'updatedAt', 'policyVersion', 'metadata']),
    oauthClientResource: model('auth_oauth_client_resource', ['clientId', 'resourceId', 'metadata', 'createdAt']),
    oauthRefreshToken: model('auth_oauth_refresh_token', ['token', 'clientId', 'sessionId', 'userId', 'referenceId',
      'authorizationCodeId', 'resources', 'requestedUserInfoClaims', 'expiresAt', 'createdAt', 'revoked', 'rotatedAt',
      'rotationReplayResponse', 'rotationReplayExpiresAt', 'authTime', 'confirmation', 'scopes']),
    oauthAccessToken: model('auth_oauth_access_token', ['token', 'clientId', 'sessionId', 'userId', 'referenceId',
      'authorizationCodeId', 'resources', 'requestedUserInfoClaims', 'refreshId', 'expiresAt', 'createdAt', 'revoked',
      'confirmation', 'scopes']),
    oauthConsent: model('auth_oauth_consent', ['clientId', 'userId', 'referenceId', 'resources', 'requestedUserInfoClaims',
      'scopes', 'createdAt', 'updatedAt']),
    oauthClientAssertion: model('auth_oauth_client_assertion', ['expiresAt']),
  },
} as const;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ROLE_SQL = `SELECT session_user::text AS session_role, current_user::text AS acting_role,
  r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication AS elevated,
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles other WHERE other.rolname<>current_user
    AND pg_has_role(current_user, other.oid, 'MEMBER')) AS another_role,
  has_schema_privilege(current_user, 'noticeos', 'USAGE') OR
  has_schema_privilege(current_user, 'noticeos_identity', 'CREATE') AS broad_schema
  FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`;


export function validateIdentityOptions(input: IdentityOptions): string {
  let baseURL: string;
  try { baseURL = createBrowserRequestPolicy(input.trustedOrigin, input.localTowerOrigin).origin; }
  catch { throw new IdentityRefused('Identity requires an explicit trusted origin'); }
  if (typeof input.connectionString !== 'string' || input.connectionString.length === 0 || typeof input.sessionSecret !== 'string' || input.sessionSecret.length < 32) {
    throw new IdentityRefused('Identity requires an explicit connection and session secret');
  }
  let connection: URL;
  try { connection = new URL(input.connectionString); } catch { throw new IdentityRefused('Identity requires a PostgreSQL connection URL'); }
  if ((connection.protocol !== 'postgresql:' && connection.protocol !== 'postgres:') || !connection.hostname || !connection.username || connection.pathname.length < 2 || connection.hash) {
    throw new IdentityRefused('Identity requires a PostgreSQL connection URL');
  }
  return baseURL;
}

export async function hasConflictingLegacyMailbox(db: Kysely<IdentityDatabase>, email: string): Promise<boolean> {
  const existing = await sql`SELECT id FROM noticeos_identity.auth_user
    WHERE lower(email COLLATE pg_catalog.pg_unicode_fast)=${email}
      AND email COLLATE pg_catalog.pg_unicode_fast<>${email} LIMIT 1`.execute(db);
  return existing.rows.length > 0;
}

/** Holds a workspace's organization and then its own row, the order every
 * membership and login change takes. Answers whether it is there and active. */
export async function lockActiveWorkspace(trx: Transaction<IdentityDatabase>, workspaceId: string): Promise<boolean> {
  const held = await sql`SELECT id FROM noticeos_identity.auth_organization WHERE id=${workspaceId}::uuid FOR UPDATE`.execute(trx);
  if (held.rows.length !== 1) return false;
  const { rows: [workspace] } = await sql<{ status: string }>`SELECT status FROM noticeos_identity.lock_login_workspace(${workspaceId}::uuid)`.execute(trx);
  return workspace?.status === 'active';
}

/** The workspaces whose people may get sign-in mail: those the installation's
 * configuration lists, and those its operator created in the Tower since. A
 * store without that record has only the first kind. */
export async function mailWorkspaces(trx: Transaction<IdentityDatabase>, listed: readonly string[]): Promise<readonly string[]> {
  const { rows: [store] } = await sql<{ ready: boolean }>`SELECT
    to_regclass('noticeos_identity.created_workspaces') IS NOT NULL AS ready`.execute(trx);
  if (!store?.ready) return listed;
  const created = await sql<{ id: string }>`SELECT workspace_id AS id FROM noticeos_identity.created_workspaces`.execute(trx);
  return [...listed, ...created.rows.map(row => row.id)];
}

/** Which limit refused a connection, as a code: the driver's own words may name the address or the role. */
function connectionProblem(error: unknown): string {
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && /^[A-Z0-9_]{5,24}$/u.test(code)) return code;
  return /timeout/u.test(String(message)) ? 'timed out' : 'no code';
}

export async function openIdentityDatabase(input: IdentityOptions) {
  validateIdentityOptions(input);
  // Request-owned pool. Workers timers cannot unref(), so no allowExitOnIdle.
  const pool = new Pool({ connectionString: input.connectionString, max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 1000 });
  pool.on('error', () => undefined);
  try {
    const { rows } = await pool.query(ROLE_SQL);
    const role = rows[0];
    if (role?.session_role !== IDENTITY_ROLE || role.acting_role !== IDENTITY_ROLE || role.elevated !== false || role.another_role !== false || role.broad_schema !== false) {
      throw new IdentityRefused('Identity must use its separate non-owner runtime role');
    }
    const database = new Kysely<IdentityDatabase>({ dialect: new PostgresDialect({ pool }) });
    return { pool, database };
  } catch (error) {
    await pool.end();
    if (error instanceof IdentityRefused) throw error;
    throw new IdentityRefused(`Identity connection refused (${connectionProblem(error)})`);
  }
}

/** A sign-in ends this long after the person last used Notice. */
const SIGN_IN_SECONDS = 7 * 86_400;
/** Use is saved at most this often. */
const RENEWAL_SECONDS = 3600;

interface EngineOptions {
  readonly transaction: boolean;
  readonly emailCode?: true;
  readonly validateSchema?: boolean;
  readonly peer?: string;
  readonly eligible?: boolean;
  /** The one thing a code is for: ordinary sign-in, or one enrollment. A code
   * is stored, counted, replaced and spent only under its own use. */
  readonly codeUse?: string;
  readonly deliver?: (message: EmailCodeMessage) => void;
  /** Capture only. The membership module delivers after its outer commit. */
  readonly invitation?: (message: InvitationMessage) => void;
  /** The OAuth authorization server for agents (agent-sign-in.mts). */
  readonly agents?: true;
}
/** Exported for schema qualification (the 0014 parity proof). */
export function agentPlugins(baseURL: string): BetterAuthPlugin[] {
  const scopes = [...Object.keys(AGENT_SCOPES), OFFLINE_ACCESS];
  const resource = agentResourceUri(baseURL);
  return [jwt({ schema: { jwks: AGENT_NAMES.jwks } }), oauthProvider({
    schema: AGENT_NAMES.oauth,
    // One page signs the person in and records the decision; the library
    // redirects there for each. A consent covers the person's workspaces;
    // every call names one, and admission checks membership and role there.
    loginPage: AGENT_ACCESS_PAGE, consentPage: AGENT_ACCESS_PAGE,
    scopes,
    resources: [{ identifier: resource, name: AGENT_RESOURCE_NAME, allowedScopes: scopes }],
    grantTypes: ['authorization_code', 'refresh_token'],
    allowDynamicClientRegistration: true, allowUnauthenticatedClientRegistration: true,
    clientRegistrationDefaultScopes: [...AGENT_DEFAULT_SCOPES, OFFLINE_ACCESS], clientRegistrationAllowedScopes: scopes,
    clientRegistrationDefaultResources: [resource], clientRegistrationAllowedResources: [resource],
    clientRegistrationRequirePKCE: true,
    accessTokenExpiresIn: AGENT_ACCESS_SECONDS, refreshTokenExpiresIn: AGENT_REFRESH_SECONDS,
    storeTokens: 'hashed', storeClientSecret: 'hashed',
  })];
}
interface IdentityEngine {
  readonly $context: Promise<Pick<AuthContext, 'internalAdapter' | 'options' | 'checkSchema'>>;
  handler(request: Request): Promise<Response>;
  readonly api: {
    /** Supported server-only API; the public raw organization handler stays private. */
    addMember(input: { body: { organizationId: string; userId: string; role: 'owner' } }): Promise<{
      id: string; organizationId: string; userId: string; role: string;
    }>;
    getSession(input: { headers: Headers; query: { disableCookieCache: true; disableRefresh: true } }): Promise<{
      session: { id: string; createdAt: Date; expiresAt: Date };
      user: { id: string };
    } | null>;
    updateUser(input: { headers: Headers; body: { name: string } }): Promise<{ status: boolean }>;
  };
}

export interface IdentityMembershipFacts {
  readonly principalId: string;
  readonly sessionId: string;
  readonly expiresAt: string;
  readonly workspaceId: string;
  readonly role: 'owner' | 'operator' | 'viewer';
  readonly workspaceStatus?: 'active' | 'provisioning' | 'suspended';
}
/** Private fresh fact reader shared by ordinary identity and transaction-bound
 * integration custody. It validates facts, never decides action permission.
 * Locking callers first hold organization then canonical workspace. */
export async function identityMembership(database: Kysely<IdentityDatabase> | Transaction<IdentityDatabase>,
  auth: Pick<IdentityEngine, 'api'>, headers: Headers, workspaceId: string,
  admission: boolean, lock = false): Promise<IdentityMembershipFacts | null> {
  if (!UUID.test(workspaceId)) throw new IdentityRefused('Membership requires an explicit workspace UUID');
  const result = await auth.api.getSession({ headers, query: { disableCookieCache: true, disableRefresh: true } });
  if (!result) return null;
  const response = await sql<{ workspace_id: string; role: string; expires_at: Date;
    status?: 'active' | 'provisioning' | 'suspended' }>`
    SELECT m.organization_id AS workspace_id, m.role, s.expires_at${admission ? sql`, w.status` : sql``}
    FROM noticeos_identity.auth_session s
    JOIN noticeos_identity.auth_member m ON m.user_id=s.user_id
    ${admission ? sql`JOIN LATERAL noticeos_identity.workspace_summary(m.organization_id) w ON w.workspace_id=m.organization_id` : sql``}
    WHERE s.id=${result.session.id}::uuid AND s.user_id=${result.user.id}::uuid
      AND s.expires_at>clock_timestamp() AND m.organization_id=${workspaceId}::uuid
    ${lock ? sql`FOR SHARE OF s, m` : sql``}`.execute(database);
  const member = response.rows[0];
  if (!member || (member.role !== 'owner' && member.role !== 'operator' && member.role !== 'viewer')) return null;
  if (admission && (!member.status || !['active', 'provisioning', 'suspended'].includes(member.status))) {
    throw new IdentityRefused('Workspace lifecycle is unavailable');
  }
  return Object.freeze({ principalId: result.user.id, sessionId: result.session.id,
    expiresAt: member.expires_at.toISOString(), workspaceId: member.workspace_id, role: member.role,
    ...(admission ? { workspaceStatus: member.status! } : {}) });
}
/** One configuration for native/Worker facts and transaction-bound login.
 * Schema validation uses the same feature schema, even with limiter execution
 * disabled. No exported product handler exposes the library's other routes. */
export function identityEngine(database: Kysely<IdentityDatabase> | Transaction<IdentityDatabase>, input: IdentityOptions, options: EngineOptions): IdentityEngine {
  const baseURL = validateIdentityOptions(input);
  return betterAuth({
    database: kyselyAdapter(database.withSchema(IDENTITY_SCHEMA), { type: 'postgres', transaction: options.transaction }),
    baseURL, trustedOrigins: [baseURL], secret: input.sessionSecret,
    appName: 'NoticeOS', telemetry: { enabled: false }, logger: { disabled: true },
    // A sign-in request with no client or return address to trust ends on the
    // agent page. The library's own error page is not a route here.
    ...(options.agents ? { onAPIError: { errorURL: baseURL + AGENT_ACCESS_PAGE } } : {}),
    advanced: {
      database: { generateId: 'uuid', validateSchema: options.validateSchema },
      ...(options.peer ? { ipAddress: { ipAddressHeaders: ['x-noticeos-trusted-peer'] } } : {}),
    },
    ...(options.emailCode || options.agents ? { rateLimit: { enabled: Boolean(options.peer) && !options.validateSchema, storage: 'database' as const, modelName: 'auth_rate_limit', fields: { key: 'key', count: 'count', lastRequest: 'last_request' } } } : {}),
    user: IDENTITY_NAMES.user, account: IDENTITY_NAMES.account,
    // The library names a code by mailbox alone and lets this option choose the
    // stored name. When that name is absent it also tries the mailbox-only one,
    // so every use is named, ordinary sign-in included, and nothing is stored
    // there. A code sent by a release before this naming is: it works for any
    // use until it expires.
    verification: { ...IDENTITY_NAMES.verification,
      ...(options.codeUse ? { storeIdentifier: { hash: async (identifier: string) => `${options.codeUse}:${identifier}` } } : {}) },
    // Reading a sign-in never renews it, whoever asks: a page that refreshes
    // itself and an agent that connects read it too. Only renewSignIn does.
    session: { ...IDENTITY_NAMES.session, cookieCache: { enabled: false },
      expiresIn: SIGN_IN_SECONDS, updateAge: RENEWAL_SECONDS, deferSessionRefresh: true },
    plugins: [organization({ allowUserToCreateOrganization: false, requireEmailVerificationOnInvitation: true,
      schema: IDENTITY_NAMES.organization,
      // These configure maintained organization behavior, not NoticeOS action
      // permission. The server's central memberships.manage decision still
      // authorizes every administration transaction before the library runs.
      roles: { owner: ownerAc, operator: defaultAc.newRole({}), viewer: defaultAc.newRole({}) },
      ...(options.invitation ? { sendInvitationEmail: async (message) => {
        if (message.role !== 'owner' && message.role !== 'operator' && message.role !== 'viewer') {
          throw new IdentityRefused('Invitation role refused');
        }
        options.invitation!(Object.freeze({ invitationId: message.id,
          workspaceId: message.organization.id, email: message.email,
          role: message.role, expiresAt: message.invitation.expiresAt.toISOString() }));
      } } : {}),
    }),
      ...(options.agents ? agentPlugins(baseURL) : []),
      ...(options.emailCode ? [emailOTP({ storeOTP: 'hashed', allowedAttempts: 3, expiresIn: 300,
        sendVerificationOTP: async (message) => {
          if (message.type !== 'sign-in' || !options.deliver) throw new IdentityRefused('Identity action unavailable');
          options.deliver({ email: message.email, code: message.otp });
        },
      })] : [])],
    hooks: { before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/sign-in/email-otp' || ctx.path === '/email-otp/send-verification-otp') {
        await formCsrfMiddleware(ctx);
        // Maintained onRequest rate accounting runs before this documented hook.
        if (options.eligible === false) return ctx.json({ code: 'ENROLLMENT_UNAVAILABLE' }, { status: ctx.path === '/email-otp/send-verification-otp' ? 202 : 400 });
      }
    }) },
  });
}
