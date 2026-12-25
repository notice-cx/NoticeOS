import { useId, useState, type DragEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, FileUp, Loader2, Minus, TriangleAlert } from 'lucide-react';
import { BING_AI_EXPORT_BODY_MAX, bingAiExportTooLarge, type BingAiExportBatch, type BingAiExportResult } from '@noticeos/contract/bing-ai-export-files';
import { useTowerApi } from '@/lib/browser-context';
import { formatCalendarDate } from '@/lib/format';
import { StateChip } from '@/components/StateChip';
import { cn } from '@/lib/utils';
import { randomId } from '@/lib/uuid';
import { PanelRebuilds } from './PanelRebuilds';

/** The operator's names for the AI Performance reports; an id without one
 * shows as itself. */
const REPORT_LABELS: Readonly<Record<string, string>> = {
  'ai-overview': 'Citations by day',
  'ai-queries': 'Grounding queries',
  'ai-pages': 'Cited pages',
  'ai-topics': 'Topics',
  'ai-opportunity-queries': 'Opportunity queries',
};

const HELD_KEY = ['bing-ai-exports'] as const;

type Row = { key: string; file: string; result: BingAiExportResult | null };

/** A body over the Tower's limit is never sent; reading it would only spend the
 * browser's memory on a refusal. */
const sendable = (file: File) => file.size <= BING_AI_EXPORT_BODY_MAX;

/**
 * Bing's AI Performance exports, dropped as files: each file is imported on
 * its own, so one refusal never stops the rest, and each row shows what the
 * import did with it. The site and export date come off Bing's filename. The
 * files of one drop go up as one batch, so an asset is rebuilt once for them.
 */
export function BingAiExportImport({ canImport }: { canImport: boolean }) {
  const api = useTowerApi();
  const queryClient = useQueryClient();
  const inputId = useId();
  const [dragging, setDragging] = useState(false);
  const [{ id: batchId, rows }, setBatch] = useState<{ id: string; rows: Row[] }>({ id: '', rows: [] });
  const [busy, setBusy] = useState(false);
  const held = useQuery({ queryKey: HELD_KEY, queryFn: ({ signal }) => api.fetchBingAiExportsHeld(signal) });

  async function take(files: readonly File[]) {
    if (!canImport || busy || files.length === 0) return;
    const id = randomId();
    setBatch({ id, rows: files.map((file, index) => ({ key: `${id}-${index}`, file: file.name, result: null })) });
    setBusy(true);
    try {
      for (const [index, file] of files.entries()) {
        // A file over the limit is never sent, so it is not one to wait for.
        const result = await importOne(file, { id, more: files.slice(index + 1).some(sendable) });
        setBatch(current => ({ ...current, rows: current.rows.map(row => row.key === `${id}-${index}` ? { ...row, result } : row) }));
      }
    } finally {
      setBusy(false);
      await queryClient.invalidateQueries({ queryKey: HELD_KEY });
    }
  }

  async function importOne(file: File, batch: BingAiExportBatch): Promise<BingAiExportResult> {
    if (!sendable(file)) {
      return { file: file.name, outcome: 'refused', error: 'too_large', detail: bingAiExportTooLarge(file.name, file.size) };
    }
    try {
      return await api.importBingAiExport(file.name, new Uint8Array(await file.arrayBuffer()), batch);
    } catch (error) {
      return { file: file.name, outcome: 'refused', error: 'unavailable', detail: error instanceof Error ? error.message : 'Not imported · try again' };
    }
  }

  function drop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setDragging(false);
    void take([...event.dataTransfer.files]);
  }

  const disabled = !canImport || busy;
  return (
    <section className="flex flex-col gap-3" aria-labelledby={`${inputId}-heading`}>
      <h3 id={`${inputId}-heading`} className="text-sm font-medium">AI Performance exports</h3>
      <label
        htmlFor={inputId}
        onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={drop}
        className={cn(
          'flex min-h-14 cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-3 text-sm',
          dragging ? 'border-primary bg-primary/10' : 'border-border',
          disabled ? 'cursor-not-allowed opacity-60' : null,
        )}
      >
        {busy ? (
          <><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden /> Importing</>
        ) : (
          <><FileUp className="size-4 text-muted-foreground" aria-hidden /> Drop Bing AI Performance CSVs</>
        )}
        <input
          id={inputId}
          type="file"
          accept=".csv,text/csv"
          multiple
          className="sr-only"
          disabled={disabled}
          aria-label="Bing AI Performance CSVs"
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            // Cleared so choosing the same files again imports them again.
            event.currentTarget.value = '';
            void take(files);
          }}
        />
      </label>
      {rows.length > 0 ? (
        <ul className="flex flex-col gap-2" aria-label="Imported files" aria-live="polite">
          {rows.map(row => <ResultRow key={row.key} row={row} />)}
        </ul>
      ) : null}
      <PanelRebuilds batch={batchId} results={rows.map(row => row.result)} />
      {held.data ? (
        <table className="w-full text-sm" data-bing-ai-held>
          <caption className="mb-1 text-start text-xs text-muted-foreground">Newest export held</caption>
          <tbody>
            {held.data.reports.map(({ report, newest }) => (
              <tr key={report} className="border-t border-border first:border-t-0" data-report={report} data-newest={newest ?? ''}>
                <th scope="row" className="py-1 text-start font-normal">{REPORT_LABELS[report] ?? report}</th>
                <td className="py-1 text-end tabular-nums text-muted-foreground">{newest ? formatCalendarDate(newest) : 'None'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : held.isError ? (
        <span className="text-xs text-muted-foreground">Newest exports unavailable</span>
      ) : null}
    </section>
  );
}

function ResultRow({ row }: { row: Row }) {
  const { result } = row;
  const subject = `file:${row.file}` as const;
  return (
    <li className="flex min-w-0 flex-col gap-1" data-import-file={row.file} data-import-outcome={result?.outcome ?? 'importing'}>
      <span className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 wrap-anywhere font-mono text-xs">{row.file}</span>
        {result === null ? (
          <StateChip subject={subject} tone="neutral" label="Importing" glyph={<Loader2 className="size-3 animate-spin motion-reduce:animate-none" />} />
        ) : result.outcome === 'imported' ? (
          <StateChip subject={subject} tone="affirmative" label={`Imported · ${result.rows} rows`} glyph={<Check className="size-3" />} />
        ) : result.outcome === 'unchanged' ? (
          <StateChip subject={subject} tone="neutral" label="Already imported" glyph={<Minus className="size-3" />} />
        ) : (
          <StateChip subject={subject} tone="critical" label="Refused" glyph={<TriangleAlert className="size-3" />} />
        )}
      </span>
      {result?.outcome === 'refused' ? <span className="text-xs text-error">{result.detail}</span> : null}
    </li>
  );
}
