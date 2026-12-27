import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { ReadFailed } from '@/components/ReadFailed';
import { pillControlClass } from '@/components/ui/pill';
import { useNoticeRun } from '@/hooks/useNoticeValue';
import { runCostReason, runCostText } from '@/lib/notice-value-text';
import { cn } from '@/lib/utils';

/** What one run cost, read only when somebody opens it. */
export function RunCost({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false);
  return <section aria-label="Run cost" className="border-t border-border pt-3">
    <button type="button" aria-expanded={open} onClick={() => setOpen(current => !current)}
      className={cn('-mx-2 inline-flex cursor-pointer items-center gap-2 rounded-control px-2 text-sm font-medium hover:bg-muted', pillControlClass)}>
      <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform', open && 'rotate-90')} />What this run cost
    </button>
    {open ? <Cost runId={runId} /> : null}
  </section>;
}

function Cost({ runId }: { runId: string }) {
  const read = useNoticeRun(runId);
  if (read.isError && !read.data) return <ReadFailed title="Couldn’t load this run’s cost" subject="read:run-cost" error={read.error} retrying={read.isFetching} onRetry={() => void read.refetch()} />;
  if (!read.data) return <p role="status" data-status-for="read:run-cost" className="text-sm text-muted-foreground">Loading cost…</p>;
  return <div className="pt-2 text-sm">
    <p className="font-semibold tabular-nums">{runCostText(read.data.run)}</p>
    <p className="max-w-prose text-muted-foreground">{runCostReason(read.data)}</p>
  </div>;
}
