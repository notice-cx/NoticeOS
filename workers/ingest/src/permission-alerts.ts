import type { Transaction } from '@noticeos/postgres';
import { appendReadingToOpen, holdCondition, raiseAlertUnlessOpen, readOpenAlert, resolveOpen } from './alert-store.js';
import { osAssetIn } from './os-asset.js';

const RULE = 'collection-permission-ending';
const DAY_MS = 86_400_000;
const WARN_DAYS = 30;
// An error is also sent as a message, so the last week does not depend on someone opening Alerts.
const URGENT_DAYS = 7;

/** Warn before the yearly permission a workspace's scheduled jobs run under
 * ends: no job runs after that date, so nothing else could say so. A renewal
 * keeps the service and moves the date, which clears the alert. The alert is
 * the workspace's own and names no other. */
export async function checkCollectionPermission(tx: Transaction, permission: { serviceId: string; expiresAt: string }, nowMs: number): Promise<void> {
  const asset = await osAssetIn(tx);
  if (!asset) return;
  await holdCondition(tx, asset, RULE);
  const now = new Date(nowMs).toISOString();
  const { serviceId, expiresAt } = permission;
  const left = (Date.parse(expiresAt) - nowMs) / DAY_MS;
  if (left > WARN_DAYS) { await resolveOpen(tx, asset, RULE, now); return; }
  const severity = left > URGENT_DAYS ? 'warn' : 'error';
  const open = await readOpenAlert(tx, asset, RULE);
  if (open) {
    // The hourly check adds a reading only when it says something new.
    const said = JSON.parse(open.ruleInputs ?? '{}') as { expiresAt?: string; urgent?: boolean };
    if (said.expiresAt === expiresAt && said.urgent === (severity === 'error')) return;
  }
  const [workspace] = await tx.query<{ name: string }>('SELECT display_name AS name FROM noticeos.workspaces WHERE workspace_id = $1::uuid', [tx.workspaceId]);
  const name = workspace?.name ?? 'this workspace';
  // Only a workspace that began as its own installation has the System row this
  // alert stands on, and that one is renewed with the command that adopted it.
  const command = `pnpm db:adopt-owner -- renew <owner-plan.json> ${serviceId}`;
  const message = `Scheduled collection for ${name} stops on ${expiresAt.slice(0, 10)}. Renew it on the server: ${command}`;
  const reading = { severity, message, ruleInputs: JSON.stringify({ workspace: name, expiresAt, command, urgent: severity === 'error' }) };
  if (!await appendReadingToOpen(tx, asset, RULE, { ...reading, observedAt: now })) {
    await raiseAlertUnlessOpen(tx, { ...reading, asset, ruleId: RULE, metric: 'Collection permission', kind: 'anomaly', firedAt: now });
  }
}
