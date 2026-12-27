import { connectionCollections, type ScheduledJob } from '@shared/scheduled-jobs';
import { useConfigWritable } from '@/hooks/useConfigWritable';
import { useSettings } from '@/hooks/useSettings';
import { useWorkflows } from '@/hooks/useWorkflows';
import { useCustomerServer } from '@/lib/browser-context';
import { ScheduleRows } from '@/routes/workflows/ScheduleEditor';

export function ConnectionSchedule({ provider }: { provider: string }) {
  const jobs = connectionCollections(provider);
  const { data } = useSettings();
  const { writable } = useConfigWritable();
  const customerServer = useCustomerServer();
  if (!data) return null;
  return (
    <>
      <ScheduleRows jobs={jobs} overrides={data.collection.schedules} writable={writable} />
      {customerServer ? <NotRunningHere jobs={jobs} /> : null}
    </>
  );
}

/** A customer server runs a job only while its administrator approves the
 * source and the workspace has something for it to collect. Without this line
 * a saved schedule would read as one that runs. */
function NotRunningHere({ jobs }: { jobs: readonly ScheduledJob[] }) {
  const { data } = useWorkflows();
  const running = data?.runtimeFresh ? data.runtime?.registeredJobs : undefined;
  if (!running) return null;
  const missing = jobs.filter(({ id }) => !running.includes(id));
  if (missing.length === 0) return null;
  return (
    <p className="mt-2 text-sm text-muted-foreground" data-schedule-not-running={missing.map(({ id }) => id).join(' ')}>
      Not running on this server: {missing.map(({ label }) => label).join(', ')}. It starts once the server’s administrator has turned it on and this connection has something to collect.
    </p>
  );
}
