import { CUSTOMER_WORKSPACE_PROBLEMS, CUSTOMER_WORKSPACES_PATH, readCustomerWorkspaces,
  type CustomerWorkspaceCommand, type CustomerWorkspaceList, type CustomerWorkspaceProblem } from '@noticeos/contract/customer-workspaces';
import { ApiError, type ApiTransport } from './api';
import { responseJson } from './response-value';

const MESSAGE: Record<CustomerWorkspaceProblem, string> = {
  address_taken: 'Another workspace uses this address, or used it with another name. Choose a different address.',
  invited_another: 'This workspace exists, with an open invitation to a different email. Cancel that invitation before inviting someone else.',
  invitation_open: 'This workspace already has an open invitation. Send it again, or cancel it first.',
  invitation_closed: 'This invitation is no longer open. Send a new one.',
  owner_joined: 'Someone has already joined this workspace. Its owner invites other people.',
  email_refused: 'This email can’t be invited, because an older account has a different spelling of it.',
  update_required: 'The database needs its next update before workspaces can be created here. Nothing was created.',
  delivery_failed: 'The workspace is saved, but the invitation email was not sent. Send it again.',
};
/** The server knew the operator and said why it stopped. */
export class CustomerWorkspaceStopped extends Error {
  constructor(readonly problem: CustomerWorkspaceProblem) { super(MESSAGE[problem]); }
}
const problem = (value: unknown): CustomerWorkspaceProblem | undefined => {
  const code = value && typeof value === 'object' && 'code' in value ? value.code : undefined;
  return CUSTOMER_WORKSPACE_PROBLEMS.find(item => item === code);
};
async function request(fetch: ApiTransport, command: CustomerWorkspaceCommand, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(CUSTOMER_WORKSPACES_PATH, { method: 'POST', signal,
    headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(command) });
  const value = await responseJson(response, 'Customer workspaces');
  if (response.ok) return value;
  const stopped = problem(value);
  if (stopped) throw new CustomerWorkspaceStopped(stopped);
  throw new ApiError('The server did not confirm that you are this installation’s operator.', response.status);
}
export async function fetchCustomerWorkspacesRequest(fetch: ApiTransport, signal?: AbortSignal): Promise<CustomerWorkspaceList> {
  const list = readCustomerWorkspaces(await request(fetch, { kind: 'list' }, signal));
  if (!list) throw new Error('Customer workspaces returned an invalid response.');
  return list;
}
export async function manageCustomerWorkspaceRequest(fetch: ApiTransport, command: Exclude<CustomerWorkspaceCommand, { kind: 'list' }>): Promise<void> {
  await request(fetch, command);
}
