import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, CircleHelp, Loader2, Minus, TriangleAlert } from 'lucide-react';
import type { BingAiExportResult, PanelRebuildState } from '@noticeos/contract/bing-ai-export-files';
import { useTowerApi } from '@/lib/browser-context';
import { StateChip, type StateTone } from '@/components/StateChip';

const POLL_MS = 2_000;

type Shown = PanelRebuildState | 'archived' | 'unknown';

const NEXT_DAILY_RUN = 'The imported files are kept. The next daily run includes them.';
const spinner = <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />;
const STATES: Readonly<Record<Shown, { label: string; tone: StateTone; glyph: ReactNode; detail?: string }>> = {
  waiting: { label: 'Waiting', tone: 'neutral', glyph: spinner },
  running: { label: 'Rebuilding', tone: 'neutral', glyph: spinner },
  finished: { label: 'Rebuilt', tone: 'affirmative', glyph: <Check className="size-3" /> },
  failed: { label: 'Rebuild failed', tone: 'critical', glyph: <TriangleAlert className="size-3" />, detail: NEXT_DAILY_RUN },
  skipped: { label: 'Not rebuilt', tone: 'caution', glyph: <Minus className="size-3" />,
    detail: 'Nothing was rebuilt. The daily run may be paused or not cover this product.' },
  archived: { label: 'Not rebuilt', tone: 'na', glyph: <Minus className="size-3" />, detail: 'This product is archived.' },
  unknown: { label: 'Not confirmed', tone: 'caution', glyph: <CircleHelp className="size-3" />, detail: NEXT_DAILY_RUN },
};

/**
 * What became of the rebuild each imported asset needs, one row per asset. The
 * server asks for the rebuilds; this only reads them, until each has ended.
 */
export function PanelRebuilds({ batch, results }: { batch: string; results: readonly (BingAiExportResult | null)[] }) {
  const api = useTowerApi();
  const assets = [...new Map(results.flatMap(result =>
    result?.outcome === 'imported' ? [[result.asset, result.archived === true] as const] : []))];
  const pending = assets.some(([, archived]) => !archived);
  const read = useQuery({
    // Another imported asset is another question, so the answer is read again for it.
    queryKey: ['bing-ai-export-rebuilds', batch, assets.length],
    queryFn: ({ signal }) => api.fetchBingAiExportRebuilds(batch, signal),
    enabled: pending,
    refetchInterval: ({ state }) => state.data?.rebuilds?.some(({ state }) => state === 'waiting' || state === 'running') ? POLL_MS : false,
  });
  if (assets.length === 0) return null;
  const rebuilds = new Map(read.data?.rebuilds?.map(({ asset, state }) => [asset, state]));
  const shown = (asset: string, archived: boolean): Shown => archived ? 'archived'
    : read.isPending ? 'waiting' : rebuilds.get(asset) ?? 'unknown';
  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-xs text-muted-foreground">Local research summaries</h4>
      <ul className="flex flex-col gap-2" aria-label="Local research summaries" aria-live="polite">
        {assets.map(([asset, archived]) => {
          const state = shown(asset, archived);
          const { label, tone, glyph, detail } = STATES[state];
          return (
            <li key={asset} className="flex min-w-0 flex-col gap-1" data-panel-rebuild={asset} data-rebuild-state={state}>
              <span className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 wrap-anywhere text-sm">{asset}</span>
                <StateChip subject={`asset:${asset}`} tone={tone} label={label} glyph={glyph} />
              </span>
              {detail ? <span className="text-xs text-muted-foreground">{detail}</span> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
