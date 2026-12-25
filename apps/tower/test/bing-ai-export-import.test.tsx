import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BING_AI_EXPORT_BODY_MAX, type BingAiExportResult, type PanelRebuildState } from '@noticeos/contract/bing-ai-export-files';
import { act, fireEvent, render, screen, waitFor } from './render';
import * as api from '@/lib/api';
import { BingAiExportImport } from '@/routes/integrations/BingAiExportImport';

beforeEach(() => {
  vi.restoreAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(api, 'fetchBingAiExportsHeld').mockResolvedValue({ reports: [] });
});
afterEach(() => { vi.useRealTimers(); });

const csv = (name: string) => new File(['"Page","Citations"\n'], name, { type: 'text/csv' });
const answer = (file: string, outcome: 'imported' | 'unchanged', extra: object = {}): BingAiExportResult =>
  ({ file, outcome, asset: file.split('_')[0]!, report: 'ai-pages', exportDate: '2026-08-04', rows: 1, ...extra });

function drop(files: File[]) {
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <BingAiExportImport canImport />
  </QueryClientProvider>);
  fireEvent.change(screen.getByLabelText('Bing AI Performance CSVs'), { target: { files } });
  const attributes = (name: string, value: string) => Object.fromEntries([...view.container.querySelectorAll(`[${name}]`)]
    .map(row => [row.getAttribute(name), row.getAttribute(value)]));
  return { files: () => attributes('data-import-file', 'data-import-outcome'), rebuilds: () => attributes('data-panel-rebuild', 'data-rebuild-state') };
}

it('sends one drop as one batch and shows each asset’s rebuild until it ends, keeping the import when one fails', async () => {
  const send = vi.spyOn(api, 'importBingAiExport').mockImplementation(async file => answer(file, 'imported', file.startsWith('old') ? { archived: true } : {}));
  const batch = (one: PanelRebuildState, two: PanelRebuildState) => ({ rebuilds: [{ asset: 'one.example', state: one }, { asset: 'two.example', state: two }] });
  const read = vi.spyOn(api, 'fetchBingAiExportRebuilds').mockResolvedValue(batch('running', 'waiting'));
  const oversized = csv('two.example_AIPageStatsReport_9_4_2026.csv');
  Object.defineProperty(oversized, 'size', { value: BING_AI_EXPORT_BODY_MAX + 1 });
  const names = ['one.example_AIPageStatsReport_8_4_2026.csv', 'one.example_AISearchQueriesReport_8_4_2026.csv',
    'old.example_AIPageStatsReport_8_4_2026.csv', 'two.example_AIPageStatsReport_8_4_2026.csv'];
  const view = drop([...names.map(csv), oversized]);
  await waitFor(() => expect(view.rebuilds()).toEqual({ 'one.example': 'running', 'two.example': 'waiting', 'old.example': 'archived' }));
  read.mockResolvedValue(batch('finished', 'failed'));
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await waitFor(() => expect(view.rebuilds()).toEqual({ 'one.example': 'finished', 'two.example': 'failed', 'old.example': 'archived' }));
  expect(view.files()).toEqual({ ...Object.fromEntries(names.map(name => [name, 'imported'])), [oversized.name]: 'refused' });
  // The file over the limit is never sent, so the one before it is the batch's last.
  const batches = send.mock.calls.map(([, , sent]) => sent);
  expect(batches.map(sent => sent.more)).toEqual([true, true, true, false]);
  expect(new Set(batches.map(sent => sent.id)).size).toBe(1);
  expect(new Set(read.mock.calls.map(([id]) => id))).toEqual(new Set([batches[0]!.id]));
  const reads = read.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(read.mock.calls.length, 'an ended rebuild is not read again').toBe(reads);
});

it('shows no rebuild when every file was already imported, and never calls an unread one finished', async () => {
  const read = vi.spyOn(api, 'fetchBingAiExportRebuilds').mockResolvedValue({ rebuilds: null });
  const name = 'one.example_AIPageStatsReport_8_4_2026.csv';
  vi.spyOn(api, 'importBingAiExport').mockResolvedValueOnce(answer(name, 'unchanged')).mockResolvedValueOnce(answer(name, 'imported'));
  const view = drop([csv(name)]);
  await waitFor(() => expect(view.files()).toEqual({ [name]: 'unchanged' }));
  expect(view.rebuilds()).toEqual({});
  expect(read).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByLabelText('Bing AI Performance CSVs')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('Bing AI Performance CSVs'), { target: { files: [csv(name)] } });
  await waitFor(() => expect(view.rebuilds()).toEqual({ 'one.example': 'unknown' }));
});
