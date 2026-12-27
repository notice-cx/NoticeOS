// The workflow each scheduled job runs, as the stages its trace records.
//
// Authored TypeScript: `pnpm generate` writes the
// `.mjs` the Tower and local runner import and the `.d.mts` beside it.

import type { WorkflowStepDefinition, WorkflowStepKind } from '../packages/contract/src/workflows.js';
import { ALL_SCHEDULED_JOBS, type ScheduledJob } from './scheduled-jobs.mjs';

export interface WorkflowDefinition extends ScheduledJob { version: number; triggerKind: 'schedule' | 'event' | 'manual'; stages: WorkflowStepDefinition[] }

const action = (id: string, label: string, description: string, kind: WorkflowStepKind = 'task', after: string[] = ['config']): WorkflowStepDefinition => ({ id, label, description, kind, after });
const workerSteps: Readonly<Record<string, WorkflowStepDefinition[]>> = {
  'portfolio-brief': [action('portfolio-brief', 'Refresh portfolio briefing', 'Compares saved portfolio and task evidence and generates cited guidance with the connected model.')],
  mercury: [action('banking', 'Collect bank balances and activity', 'Records deposit balances and recent bank transactions separately from revenue and cost.', 'collection')],
  mediavine: [action('revenue', 'Collect ad revenue', 'Checks the collection window and records revenue when due.', 'collection')],
  'tempo-mpp': [action('tempo-sales', 'Reconcile Tempo payments', 'Records settled payments matched to a product’s sale records.', 'collection')],
  adsense: [action('adsense-revenue', 'Collect AdSense revenue', 'Records daily estimated earnings for each mapped site.', 'collection')],
  stripe: [action('subscriptions', 'Collect subscription revenue', 'Records each completed day’s Stripe sales less refunds for the product that names the account.', 'collection')],
  // `connection-counts`, `source-history` and `product-briefs` are the Tower's steps of this tick
  // (apps/tower/worker/tower-cron.ts), run once the ingest's checks are done.
  freshness: [action('freshness', 'Check report freshness', 'Compares received reports with their reporting obligations.', 'check'), action('uptime', 'Check products are up', 'Fetches each product’s home page and records whether it answered.', 'check'),
    action('search-traffic', 'Check for search traffic drops', 'Compares complete Bing and Google Search Console counts with past weeks.', 'check'),
    action('connection-counts', 'Record connection counts', 'Records today’s System health connection counts.', 'storage', ['freshness', 'uptime']),
    action('source-history', 'Record source history', 'Records today’s state and freshness of each data source.', 'storage', ['freshness', 'uptime']),
    action('product-briefs', 'Revisit product briefs', 'Saves a new version of a saved product brief when a release or a source changed what it concludes.', 'storage', ['freshness', 'uptime'])],
  notifications: [action('notify', 'Deliver notifications', 'Delivers new error alerts and data-source failures, with retries for failed deliveries.')],
  pull: [action('pull', 'Collect product reports', 'Retrieves the reports from products configured for pull collection.', 'collection'), action('bing', 'Refresh Bing signals', 'Retrieves Bing search signals for connected products.', 'collection')],
  'asset-zero': [action('report', 'Record the OS report', 'Summarizes the OS’s own operating evidence.', 'storage')],
  'watch-windows': [action('outcomes', 'Evaluate outcome windows', 'Reads completed windows using the existing outcome rules.', 'check')],
  hygiene: [action('hygiene', 'Check search accessibility', 'Checks robots access, sitemaps, indexing directives, served page structure and security headers.', 'check'),
    action('icons', 'Read product icons', 'Reads the light and dark icons each product’s home page declares.', 'collection'),
    action('search-reviews', 'Check search review tasks', 'Compares each collected search report with its review task.', 'check')],
  clarity: [action('clarity', 'Collect behavior summaries', 'Retrieves available Clarity exports within provider limits.', 'collection')],
  crux: [action('crux', 'Read page speed', 'Reads each product’s Chrome UX Report page speed for phones and desktops.', 'collection')],
  'signal-dumps': [action('archives', 'Archive traffic and search', 'Stores the available Google and Bing reporting archives.', 'collection'), action('search-recovery', 'Recover missed search intelligence', 'Collects the reports an internet outage skipped and finishes the ones that were stopped halfway.', 'collection')],
  posthog: [action('product', 'Archive product analytics', 'Stores each connected product’s PostHog report families.', 'collection')],
  dataforseo: [action('search', 'Collect search intelligence', 'Retrieves paid ranking and backlink data within the existing budget.', 'collection')],
  'dataforseo-recovery': [action('search', 'Recover missed search reports', 'Collects approved reports that an internet outage skipped and finishes the ones that were stopped halfway, within the saved budget.', 'collection')],
  'ga4-realtime': [action('traffic', 'Retain realtime traffic', 'Records per-minute activity and live user counts for connected properties.', 'collection')],
  counters: [action('counters', 'Refresh product counters', 'Retrieves configured public product counters.', 'collection'), action('google', 'Refresh Google signals', 'Retrieves current Google traffic and search snapshots.', 'collection')],
  'site-counters': [action('counters', 'Refresh product counters', 'Reads the configured counter feed.', 'collection')],
};

// What a local job's one stage does, where a hosted service runs it too and
// "this machine" would not be true.
const localSteps: Readonly<Record<string, string>> = {
  backup: 'Copies the stored data into a new backup set.',
  'beads-snapshot': 'Reads each project’s task board and keeps its summary.',
  'watch-readbacks': 'Posts each closed outcome’s verdict on the task that owns its reading.',
};

export const WORKFLOW_DEFINITIONS: WorkflowDefinition[] = ALL_SCHEDULED_JOBS.map((job): WorkflowDefinition => {
  const stages = job.local
    ? [action('execute', job.label, localSteps[job.id] ?? 'Runs in the local service on this machine.', job.group === 'Monitoring' ? 'check' : 'task', [])]
    : [action('config', 'Load collection settings', 'Reads the saved configuration for this execution.', 'task', []), ...workerSteps[job.id]!];
  return { ...job, version: job.id === 'notifications' ? 2 : 1, triggerKind: job.manualOnly ? 'manual' : job.id === 'notifications' ? 'event' : 'schedule', stages: [...stages,
    action('record', 'Record execution', 'Persists this run’s result for operational history.', 'storage', job.local ? ['execute'] : workerSteps[job.id]!.map((s) => s.id))] };
});
