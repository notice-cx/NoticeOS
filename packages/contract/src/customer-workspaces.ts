/** What the installation operator's page and the server say to each other about
 * customer workspaces. None of it is authority: the server names the operator. */
export const CUSTOMER_WORKSPACES_PATH = '/api/customer-workspaces';

/** What the records show about a workspace's first owner:
 * `joined` an owner is a member; `invited` the mail service accepted an open
 * invitation; `unsent` an invitation is open and no mail was accepted;
 * `expired` and `canceled` the last invitation cannot be used; `none` there is
 * no invitation; `other` it was not created in the Tower and has no owner. */
export const FIRST_OWNER_STATES = ['joined', 'invited', 'unsent', 'expired', 'canceled', 'none', 'other'] as const;
export type FirstOwnerState = (typeof FIRST_OWNER_STATES)[number];

export interface CustomerWorkspace {
  readonly workspaceId: string;
  readonly address: string;
  readonly displayName: string;
  readonly status: 'active' | 'provisioning' | 'suspended';
  readonly owner: FirstOwnerState;
  /** Null for a workspace that was not created in the Tower. */
  readonly createdAt: string | null;
  /** The first owner's invitation. Null once an owner joined, and for a workspace that was not created in the Tower. */
  readonly email: string | null;
  readonly expiresAt: string | null;
  readonly sentAt: string | null;
}
export interface CustomerWorkspaceList {
  readonly workspaces: readonly CustomerWorkspace[];
  /** Older workspaces exist beyond the ones listed. */
  readonly more: boolean;
}
export type CustomerWorkspaceCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'create'; readonly address: string; readonly displayName: string; readonly email: string }
  | { readonly kind: 'send'; readonly workspaceId: string }
  | { readonly kind: 'cancel'; readonly workspaceId: string }
  | { readonly kind: 'invite'; readonly workspaceId: string; readonly email: string };

export const CUSTOMER_WORKSPACE_PROBLEMS = ['address_taken', 'invited_another', 'invitation_open', 'invitation_closed',
  'owner_joined', 'email_refused', 'update_required', 'delivery_failed'] as const;
export type CustomerWorkspaceProblem = (typeof CUSTOMER_WORKSPACE_PROBLEMS)[number];

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const instant = (value: unknown): value is string | null => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** The list the server answered, or null when the answer has another shape. */
export function readCustomerWorkspaces(value: unknown): CustomerWorkspaceList | null {
  const body = value as { workspaces?: unknown; more?: unknown } | null;
  if (typeof body !== 'object' || body === null || !Array.isArray(body.workspaces) || typeof body.more !== 'boolean') return null;
  const workspaces: CustomerWorkspace[] = [];
  for (const item of body.workspaces as Partial<Record<keyof CustomerWorkspace, unknown>>[]) {
    if (typeof item !== 'object' || item === null) return null;
    const { workspaceId, address, displayName, status, owner, createdAt, email, expiresAt, sentAt } = item;
    if (!text(workspaceId) || !UUID.test(workspaceId) || !text(address) || !text(displayName)
      || (status !== 'active' && status !== 'provisioning' && status !== 'suspended')
      || !(FIRST_OWNER_STATES as readonly unknown[]).includes(owner) || (email !== null && !text(email))
      || !instant(createdAt) || !instant(expiresAt) || !instant(sentAt)) return null;
    workspaces.push({ workspaceId, address, displayName, status, owner: owner as FirstOwnerState, createdAt, email, expiresAt, sentAt });
  }
  return { workspaces, more: body.more };
}
