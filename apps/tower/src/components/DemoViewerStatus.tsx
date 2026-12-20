import { useContext, useState } from 'react';
import { Button } from '@/components/ui/button';
import { demoViewer, type DemoViewerDescriptor } from '@shared/demo-viewer';
import { ageMs, formatAge } from '@shared/freshness';
import { useNow } from '@/hooks/useNow';
import { formatCalendarDate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { SampleTour, useBackupPreview, useTowerApi, useVerifiedDemoMode, useSampleReset } from '@/lib/browser-context';
import { useQuery } from '@tanstack/react-query';

const STATUS_CLASS = 'flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-2 text-xs text-muted-foreground';

export function WorkspaceDataStatus({ className }: { className?: string }) {
  const backupPreview = useBackupPreview();
  return backupPreview ? <div role="status" data-status-for="mode:backup-preview" className={cn(STATUS_CLASS, className)}>
    <span className="font-medium text-foreground">Read-only backup</span>
  </div> : <DemoViewerStatus className={className} />;
}

/** One demo identity and real generation age, on the desk and the Wall. */
export function DemoViewerStatus({ className, viewer = demoViewer(), nowMs }: {
  className?: string;
  /** Presentation-only gallery input; never changes the application policy. */
  viewer?: DemoViewerDescriptor | null;
  nowMs?: number;
}) {
  const hostedDemo = useVerifiedDemoMode();
  const reset = useSampleReset();
  if (hostedDemo && reset) return <SampleStatus className={className} reset={reset} />;
  if (hostedDemo) return <HostedDemoStatus className={className} nowMs={nowMs} />;
  if (viewer === null) return null;
  return <ViewerStatusFacts viewer={viewer} className={className} nowMs={nowMs} />;
}
function SampleStatus({ className, reset }: { className?: string; reset: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const Tour = useContext(SampleTour);
  // A demo-only preview has no sign-in to lead to.
  const signIn = !document.querySelector('meta[name="notice-preview"]');
  return <div role="region" aria-label="Demo workspace" className={cn(STATUS_CLASS, 'gap-x-2 py-1.5 bg-accent-soft/40 max-sm:justify-between', className)}>
    <span className="mr-auto text-pretty max-sm:basis-full" aria-live="polite">
      {confirm ? 'Clear your choices in this tab?' : <><strong className="mr-2 inline-flex rounded-full bg-accent-soft px-2 py-0.5 font-semibold text-accent-text">Demo</strong>Sample data and simulated agents</>}
    </span>
    {Tour && <Tour paused={confirm} />}
    {confirm ? <>
      <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>Cancel</Button>
      <Button size="sm" onClick={reset}>Reset now</Button>
    </> : <>
      <Button size="sm" variant="ghost" className="text-xs" onClick={() => setConfirm(true)}>Reset demo</Button>
      {signIn && <Button asChild size="sm" variant="ghost" className="text-xs"><a href="/">Sign in</a></Button>}
    </>}
  </div>;
}
function HostedDemoStatus({ className, nowMs }: { className?: string; nowMs?: number }) {
  const { fetchDemoPresentation } = useTowerApi();
  const facts = useQuery({ queryKey: ['demo-presentation'], queryFn: ({ signal }) => fetchDemoPresentation(signal),
    refetchInterval: 60_000, refetchIntervalInBackground: false, staleTime: 30_000 });
  const clock = useNow();
  const generatedAt = facts.data?.generatedAt ?? null;
  const age = ageMs(nowMs ?? clock, generatedAt);
  return <div role="status" data-status-for="mode:demo" data-demo-viewer
    className={cn(STATUS_CLASS, className)}>
    <span className="font-medium text-foreground">Synthetic demo · Read only</span>
    {facts.data?.through ? <span>Scenario through {formatCalendarDate(facts.data.through)}</span> : null}
    <span title={generatedAt ?? undefined}>{age === null ? 'Generation time unknown' : `Generated ${formatAge(age)} ago`}</span>
  </div>;
}
function ViewerStatusFacts({ viewer, className, nowMs }: { viewer: DemoViewerDescriptor; className?: string; nowMs?: number }) {
  const clock = useNow();
  const now = nowMs ?? clock;
  const age = ageMs(now, viewer.generatedAt);
  return (
    <div role="status" data-status-for="mode:demo" data-demo-viewer className={cn(STATUS_CLASS, className)}>
      <span className="font-medium text-foreground">Synthetic demo · Read only</span>
      <span>Scenario through {formatCalendarDate(viewer.cutoff.slice(0, 10))}</span>
      <span title={viewer.generatedAt ?? undefined}>
        {age === null ? 'Generation time unknown' : `Generated ${formatAge(age)} ago`}
      </span>
      </div>
  );
}
