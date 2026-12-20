// What a customer server's host lets a person's own press reach: the providers
// it may check or collect from, and the webhooks it may test. The server's
// network rules refuse everything else, but a blocked request looks like a
// provider that said no and would mark a working key as rejected. Asking here
// first gives the true answer and records nothing.
//
// A standalone operator's own computer needs no approval, and a server that
// names none leaves the answer to its network rules.

import { approvedWebhook, customerCollectionPolicy, type CustomerConnections } from '../../../scripts/customer-collection-policy.mjs';
import { workspaceProfile } from '../../../scripts/workspace-entry.mjs';

declare global {
  interface IngestEnv {
    /** The host's `CustomerConnections`, as JSON. */
    NOTICEOS_CUSTOMER_CONNECTIONS?: string;
  }
}

/** Connections that call no provider, or whose address has its own rule. */
const OWN_RULE = new Set(['google-oauth-app', 'adsense-oauth-app', 'calendar', 'discord', 'ntasks', 'local-model']);

function named(env: IngestEnv): CustomerConnections | undefined {
  return workspaceProfile(env) === 'standalone' || !env.NOTICEOS_CUSTOMER_CONNECTIONS ? undefined
    : JSON.parse(env.NOTICEOS_CUSTOMER_CONNECTIONS) as CustomerConnections;
}

/** May this server ask `provider` about a connection, or collect from it now? */
export function hostAllows(env: IngestEnv, use: 'connect' | 'collect', provider: string): boolean {
  return OWN_RULE.has(provider) || (named(env)?.[use].includes(provider) ?? true);
}

/** Which webhook addresses may be sent a message, or undefined for any. */
export async function webhookAddresses(env: IngestEnv): Promise<((address: string) => boolean) | undefined> {
  const host = named(env);
  if (!host) return undefined;
  return approvedWebhook(customerCollectionPolicy({ revenueNotices: host.webhooks }), await env.STORE.workspaceId()) ?? (() => false);
}
