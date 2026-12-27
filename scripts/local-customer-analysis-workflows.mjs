import { ANALYSIS_JOB_PREFIX as PREFIX } from './customer-schedule-tick.mjs';
import { loadCustomerWorkflowModule } from './local-customer-workflow-module.mjs';

export function localCustomerAnalysisWorkflows({ sourceRoot, root }) {
  let helpers;
  const load = () => helpers ??= loadCustomerWorkflowModule(sourceRoot, root, `
    export { AnalysisWorkflowRefused, startAnalysisWorkflowRun, startWaitingAnalyses, waitingAnalysesThatFit } from '../../../apps/tower/worker/analysis-workflow-store.ts';
  `).catch(error => { helpers = undefined; throw error; });
  /** The workflows with a run that waited for agent work and now has room. The
   * weekly schedules do not depend on it: a failure leaves them planned. */
  async function readyToResume(store) {
    try {
      const [waiting] = await store.read(tx => tx.query(`SELECT 1 FROM noticeos.config_documents
        WHERE workspace_id=$1::uuid AND document_key='agent-capacity' AND json_array_length(body->'waiting') > 0`, [tx.workspaceId]));
      return waiting ? await (await load()).waitingAnalysesThatFit(store) : [];
    } catch { console.warn('Waiting analyses could not be read. The next look is within the hour.'); return []; }
  }
  return Object.freeze({
    async targets(store) {
      const rows = await store.read(tx => tx.query(`SELECT workflow_id, enabled, trigger_config, updated_at
        FROM noticeos.analysis_workflows WHERE workspace_id=$1::uuid
        ORDER BY workflow_id LIMIT 64`, [tx.workspaceId]));
      const ready = await readyToResume(store);
      return rows.flatMap(row => {
        const trigger = JSON.parse(row.trigger_config), weekly = trigger.kind === 'weekly', job = PREFIX + row.workflow_id;
        // Not a time of the workflow's own schedule, so `run` starts only what waits.
        const open = ready.includes(row.workflow_id) ? { open: { scheduledAt: new Date().toISOString() } } : {};
        if (weekly) return [{ job, assets: [null], availableFrom: Date.parse(row.updated_at), ...open,
          schedule: { enabled: row.enabled, cron: `${trigger.minute} ${trigger.hour} * * ${trigger.weekday}`, timezone: trigger.timeZone } }];
        return open.open ? [{ job, assets: [null], manualOnly: true, ...open, schedule: { enabled: row.enabled, cron: '0 0 * * *', timezone: 'UTC' } }] : [];
      }).sort((a, b) => order(ready, a) - order(ready, b));
    },
    async run({ store, principalId, workflowId, scheduledAt }) {
      const { startAnalysisWorkflowRun, startWaitingAnalyses, AnalysisWorkflowRefused } = await load();
      try {
        await startAnalysisWorkflowRun(store, workflowId, { source: 'weekly', scheduledAt }, { principalId });
      } catch (error) {
        if (!(error instanceof AnalysisWorkflowRefused) || ![404, 409].includes(error.status)) throw error;
      }
      await startWaitingAnalyses(store, workflowId);
    },
  });
}

/** Waiting runs are queued in the order they get room; the rest keep theirs. */
function order(ready, { job }) {
  const place = ready.indexOf(job.slice(PREFIX.length));
  return place < 0 ? ready.length : place;
}
