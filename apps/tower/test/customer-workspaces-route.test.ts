// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { manageCustomerWorkspaces, WorkspaceCreationStopped } from '@noticeos/postgres/workspace-creation';
import { WORKSPACE_SESSION_HEADER } from '../../../scripts/browser-request-policy.mjs';
import { PRODUCT_ENV } from '../../../scripts/product-env.mjs';
import { handleCustomerWorkspacesRequest } from '../worker/customer-workspaces-route';

const origin = 'https://fixture.example.test', session = '00000000-0000-4000-8000-000000000004';
const workspaceId = '00000000-0000-4000-8000-000000000001', invitationId = '00000000-0000-4000-8000-000000000002';
const env = (mode = 'hosted', more: object = {}) => ({
  [PRODUCT_ENV.workspaceProfile.name]: mode, [PRODUCT_ENV.workspaceOrigin.name]: origin,
  [PRODUCT_ENV.identityDatabase.name]: 'postgresql://noticeos_identity@127.0.0.1:1/not_contacted',
  [PRODUCT_ENV.identitySecret.name]: 'fixture-session-secret-with-more-than-thirty-two-characters',
  [PRODUCT_ENV.identityEmailFrom.name]: 'notice@example.com',
  NOTICEOS_INSTALLATION_OPERATORS: ['operator@example.com'], ...more });
const ask = (body: unknown = { kind: 'list' }, headers: Record<string, string> = {}, method = 'POST') => new Request(`${origin}/api/customer-workspaces`, {
  method, headers: { origin, 'content-type': 'application/json', [WORKSPACE_SESSION_HEADER]: session, ...headers },
  ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
type Manage = typeof manageCustomerWorkspaces;

it('has no address without a named operator, in another mode or in a backup preview', async () => {
  const manage = vi.fn<Manage>();
  for (const bindings of [env('standalone'), env('demo'), env('hosted', { NOTICEOS_INSTALLATION_OPERATORS: undefined }),
    env('hosted', { NOTICEOS_INSTALLATION_OPERATORS: [] }), env('hosted', { NOTICEOS_CUSTOMER_SHADOW: true })]) {
    expect((await handleCustomerWorkspacesRequest(ask(), bindings, manage)).status).toBe(404);
  }
  expect(manage).not.toHaveBeenCalled();
});

it('refuses a request from another page, another method and an oversized or malformed body before any check of the person', async () => {
  const manage = vi.fn<Manage>();
  for (const request of [ask({ kind: 'list' }, { origin: 'https://elsewhere.example' }), ask({ kind: 'list' }, { 'sec-fetch-site': 'cross-site' }),
    ask(undefined, {}, 'GET'), ask({ kind: 'list' }, { 'content-type': 'text/plain' }), ask({ kind: 'create', displayName: 'a'.repeat(3000) }),
    new Request(`${origin}/api/customer-workspaces?as=operator`, ask())]) {
    expect((await handleCustomerWorkspacesRequest(request, env(), manage)).status).toBe(403);
  }
  expect((await handleCustomerWorkspacesRequest(ask(), env('hosted', { NOTICEOS_INSTALLATION_OPERATORS: 'operator@example.com' }), manage)).status).toBe(403);
  expect(manage).not.toHaveBeenCalled();
});

it('gives the check the operators of the server, never those of the request, and answers a refusal without a reason', async () => {
  const manage = vi.fn<Manage>().mockRejectedValue(new Error('private detail'));
  const response = await handleCustomerWorkspacesRequest(ask({ kind: 'list', operators: ['other@example.com'] }, { 'x-noticeos-installation-operators': 'other@example.com' }), env(), manage);
  expect([response.status, await response.json(), response.headers.get('cache-control')]).toEqual([403, { ok: false }, 'no-store']);
  expect(manage.mock.lastCall![0].operators).toEqual(['operator@example.com']);
});

it('mails the invitation link, and says when no mail left', async () => {
  const send = vi.fn(async () => undefined);
  const manage: Manage = async options => {
    try { await options.deliver({ email: 'owner@example.com', invitationId, workspaceId }); }
    catch { throw new WorkspaceCreationStopped('delivery_failed', workspaceId); }
    return { workspaceId };
  };
  const sent = await handleCustomerWorkspacesRequest(ask(), env('hosted', { NOTICEOS_IDENTITY_EMAIL: { send } }), manage);
  expect([sent.status, await sent.json()]).toEqual([200, { ok: true, workspaceId }]);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ from: 'notice@example.com', to: 'owner@example.com',
    text: `Join your workspace: ${origin}/sign-in#invitation=${invitationId}` }));
  const unsent = await handleCustomerWorkspacesRequest(ask(), env(), manage);
  expect([unsent.status, await unsent.json()]).toEqual([503, { ok: false, code: 'delivery_failed', workspaceId }]);
  const taken = await handleCustomerWorkspacesRequest(ask(), env(), async () => { throw new WorkspaceCreationStopped('address_taken'); });
  expect([taken.status, await taken.json()]).toEqual([409, { ok: false, code: 'address_taken' }]);
});
