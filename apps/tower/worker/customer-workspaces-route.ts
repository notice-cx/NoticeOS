/** The installation operator's page: list customer workspaces, create one and
 * invite its first owner. It opens no workspace's records. The person is the
 * operator only when this server's own configuration names their verified
 * address; without that configuration the address does not exist. */
import type { CustomerWorkspaceProblem } from '@noticeos/contract/customer-workspaces';
import { installationOperators, manageCustomerWorkspaces, WorkspaceCreationStopped } from '@noticeos/postgres/workspace-creation';
import { readBoundedJsonText } from '../../../scripts/bounded-json-body.mjs';
import { createBrowserRequestPolicy } from '../../../scripts/browser-request-policy.mjs';
import { PRODUCT_ENV } from '../../../scripts/product-env.mjs';
import { localTowerOrigin, workspaceEntryOrigin, workspaceProfile, type WorkspaceEntryBindings } from '../../../scripts/workspace-entry.mjs';
import { captureIdentityMail, invitationMail, type IdentityMailBindings } from './identity-mail';

export interface InstallationOperatorBindings {
  /** Set only by the customer runtime, from the host's settings file. */
  NOTICEOS_INSTALLATION_OPERATORS?: readonly string[];
}
type Bindings = WorkspaceEntryBindings & IdentityMailBindings & InstallationOperatorBindings & { NOTICEOS_CUSTOMER_SHADOW?: boolean };
const HEADERS = { 'cache-control': 'no-store', vary: 'Cookie' };
const STATUS: Partial<Record<CustomerWorkspaceProblem, number>> = { update_required: 503, delivery_failed: 503 };
function refuse(): never { throw new Error('Customer workspaces entry rejected'); }

export async function handleCustomerWorkspacesRequest(request: Request, env: Bindings, manage = manageCustomerWorkspaces): Promise<Response> {
  try {
    if (workspaceProfile(env) !== 'hosted' || env.NOTICEOS_CUSTOMER_SHADOW === true
      || installationOperators(env.NOTICEOS_INSTALLATION_OPERATORS).length === 0) {
      return Response.json({ error: 'not_found' }, { status: 404, headers: HEADERS });
    }
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.search || url.hash || url.username || url.password) refuse();
    const origin = workspaceEntryOrigin(env), local = localTowerOrigin(env);
    createBrowserRequestPolicy(origin, local).assertEffect(request);
    const proof = new Request(request.url, { method: request.method, headers: new Headers(request.headers) });
    const command: unknown = JSON.parse(await readBoundedJsonText(request, 2048));
    const connectionString = env[PRODUCT_ENV.identityDatabase.name], sessionSecret = env[PRODUCT_ENV.identitySecret.name];
    if (typeof connectionString !== 'string' || typeof sessionSecret !== 'string') refuse();
    const result = await manage({ connectionString, sessionSecret, trustedOrigin: origin, localTowerOrigin: local,
      operators: installationOperators(env.NOTICEOS_INSTALLATION_OPERATORS),
      // Read when mail is due, so a server without mail still lists and still says what was not sent.
      deliver: message => captureIdentityMail(env)(invitationMail(origin, message)) }, proof, command);
    return Response.json({ ok: true, ...result }, { headers: HEADERS });
  } catch (error) {
    if (error instanceof WorkspaceCreationStopped) {
      return Response.json({ ok: false, code: error.problem, ...(error.workspaceId ? { workspaceId: error.workspaceId } : {}) },
        { status: STATUS[error.problem] ?? 409, headers: HEADERS });
    }
    return Response.json({ ok: false }, { status: 403, headers: HEADERS });
  }
}
