// What a customer server's host lets a person's own press reach: the providers
// it may check or collect from, and the webhooks it may test. The server's
// network rules refuse everything else, but a blocked request looks like a
// provider that said no and would mark a working key as rejected. Asking here
// first gives the true answer and records nothing.
//
// A standalone operator's own computer needs no approval, and a server that
// names none leaves the answer to its network rules.

import { TOWER_CONFIG_FILES } from '@noticeos/contract/configuration';
import { approvedWebhook, customerCollectionPolicy, type CustomerConnections } from '../../../scripts/customer-collection-policy.mjs';
import { workspaceProfile } from '../../../scripts/product-env.mjs';
import { getConfigDocument } from './config-store.js';
import { isRecord } from './shared.js';

declare global {
  interface IngestEnv {
    /** The host's `CustomerConnections`, as JSON. */
    NOTICEOS_CUSTOMER_CONNECTIONS?: string;
    /** The host's `CustomerCollectionPolicy`, as JSON, on the Workers that run its schedule. */
    NOTICEOS_CUSTOMER_COLLECTION?: string;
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

/** Whether this save would have a site's nightly report fetched from an address
 * the host has not approved for that site. The nightly reader leaves such a
 * site out, so the save says so instead of keeping a report that never arrives. */
export async function savesUnapprovedReport(env: IngestEnv, ops: readonly unknown[]): Promise<boolean> {
  const host = named(env);
  const writes = ops.filter(isRecord).filter(op => op.file === TOWER_CONFIG_FILES.pull && op.kind !== 'file-json-delete');
  if (!host || writes.length === 0) return false;
  const current = (await getConfigDocument(env, TOWER_CONFIG_FILES.pull, { fresh: true })).body;
  const saved: { asset: unknown; url: unknown }[] = [];
  for (const op of writes) {
    const [row, field] = String(op.pointer).split('/').slice(1);
    if (isRecord(op.value) && op.value.url !== undefined) saved.push({ asset: op.value.asset, url: op.value.url });
    else if (field === 'url') {
      const entry = Array.isArray(current) ? current[Number(row)] : undefined;
      saved.push({ asset: isRecord(entry) ? entry.asset : undefined, url: op.value });
    }
  }
  const workspaceId = await env.STORE.workspaceId();
  return !saved.every(({ asset, url }) => host.reports.some(report => report.workspaceId === workspaceId
    && report.asset === asset && typeof url === 'string' && report.urls.includes(url)));
}
