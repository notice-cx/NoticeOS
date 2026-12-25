import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, cleanup } from './render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScheduleEditor, ScheduleRows } from '@/routes/workflows/ScheduleEditor';
import { BrowserRuntimeProvider, useBrowserContext } from '@/lib/browser-context';
import type { ReactNode } from 'react';
import { ObservationTime } from '@/hooks/useNow';
import { formatClock } from '@shared/scheduled-jobs';
import { CUSTOMER_SCHEDULED_JOBS, SCHEDULED_JOBS, scheduleFor, type ScheduledJobsPayload, type ScheduleOverrides, type ScheduleStatus } from '@shared/scheduled-jobs';
import { handleScheduledJobsRequest } from '../vite/scheduled-jobs-lane';

const mock = vi.hoisted(() => ({ save: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/api', async (original) => ({ ...await original<typeof import('@/lib/api')>(), saveConfig: mock.save }));
vi.mock('sonner', () => ({ toast: { success: mock.success, error: mock.error } }));
vi.mock('@/hooks/useConfigWritable', () => ({ useConfigWritable: () => ({ writable: true, reason: null, sources: {} }) }));
const backup = SCHEDULED_JOBS.find((job) => job.id === 'backup')!;
const overrides = { backup: { enabled: true, cron: '0 4 * * *' }, 'panel-refresh': { enabled: false, cron: '0 3 * * *' } };
let client: QueryClient;
let data: ScheduledJobsPayload;

function mount(element = <ScheduleEditor job={backup} overrides={null} writable onClose={() => {}} />) {
  return render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mock.save.mockResolvedValue({ applied: 1 });
  data = { overrides: null, runtimeFresh: true, runtime: { updatedAt: new Date().toISOString(), error: null,
    jobs: SCHEDULED_JOBS.map((job) => ({ id: job.id, enabled: true, cron: job.cron, nextRun: '2026-09-10T04:00:00.000Z' })) } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(data), { status: 200 })));
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); });

describe('scheduled job editing', () => {
  it('uses the observation date for the local time and next run across time zones', () => {
    const schedule = { backup: { enabled: true, cron: '0 4 * * *', timezone: 'America/Los_Angeles' } };
    const { container } = mount(<ObservationTime.Provider value={Date.parse('2026-10-16T12:00:00Z')}>
      <ScheduleEditor job={backup} overrides={schedule} writable onClose={() => {}} />
    </ObservationTime.Provider>);
    const next = '2026-10-17T11:00:00.000Z';
    expect(screen.getByLabelText(/^Local time/)).toHaveValue(formatClock(next));
    expect(container.querySelector('time')).toHaveAttribute('datetime', next);
    expect(mock.save).not.toHaveBeenCalled();
  });

  it('saves the first weekly schedule through the guarded document insert and offers exact Undo', async () => {
    const close = vi.fn();
    mount(<ScheduleEditor job={backup} overrides={null} writable onClose={close} />);
    fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'weekly' } });
    fireEvent.change(screen.getByLabelText('Day'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText(/^Local time/), { target: { value: '09:15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    const value = { backup: { enabled: true, cron: '15 9 * * 3', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } };
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith([{ kind: 'file-json-insert', file: 'config/constants.json', pointer: '/schedules', value }], 'schedule-backup'));
    expect(close).toHaveBeenCalledOnce();
    const toast = mock.success.mock.calls[0]?.[1] as { action: { onClick: () => void } };
    toast.action.onClick();
    await waitFor(() => expect(mock.save).toHaveBeenLastCalledWith([{ kind: 'file-json-delete', file: 'config/constants.json', pointer: '/schedules', expect: value }], 'schedule-backup'));
  });

  it('pauses one job while guarding and preserving other jobs', async () => {
    mount(<ScheduleEditor job={backup} overrides={overrides} writable onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paused' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith([expect.objectContaining({
      kind: 'file-json-set', expect: overrides,
      value: { ...overrides, backup: { enabled: false, cron: backup.cron } },
    })], 'schedule-backup'));
  });

  it('preserves a different saved timezone when only pausing', async () => {
    const saved = { backup: { enabled: true, cron: '0 9 * * *', timezone: 'Asia/Tokyo' } };
    mount(<ScheduleEditor job={backup} overrides={saved} writable onClose={() => {}} />);
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paused' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith([expect.objectContaining({ value: { backup: { ...saved.backup, enabled: false } } })], 'schedule-backup'));
  });

  it('restores one default without removing another job’s pause', async () => {
    mount(<ScheduleEditor job={backup} overrides={overrides} writable onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restore default' }));
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith([expect.objectContaining({ value: { 'panel-refresh': overrides['panel-refresh'] }, expect: overrides })], 'schedule-backup'));
  });

  it('keeps failed edits visible and never reports an unconfirmed save as success', async () => {
    mock.save.mockRejectedValue(new Error('Store unavailable'));
    const close = vi.fn();
    mount(<ScheduleEditor job={backup} overrides={null} writable onClose={close} />);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paused' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    // What happened, and the one fix as a control rather than an instruction.
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved');
    expect(screen.getByLabelText('Status')).toHaveValue('paused');
    expect(close).not.toHaveBeenCalled();
    expect(mock.success).not.toHaveBeenCalled();
  });

  it('offers the fix for a refused save as a button that reloads and keeps the edit', async () => {
    mock.save.mockRejectedValueOnce(new Error('Changed elsewhere'));
    const reload = vi.fn(async () => {});
    mount(<ScheduleEditor job={backup} overrides={null} writable onClose={() => {}} onReload={reload} />);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paused' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reload saved schedule' }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByLabelText('Status')).toHaveValue('paused');
  });

  it('validates hourly minutes and cancels without a write', async () => {
    const close = vi.fn();
    mount(<ScheduleEditor job={backup} overrides={null} writable onClose={close} />);
    fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'hourly' } });
    fireEvent.change(screen.getByLabelText('Minute past the hour'), { target: { value: '60' } });
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mock.save).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('a collection schedule as a row of Settings', () => {
  const clarity = SCHEDULED_JOBS.find((job) => job.id === 'clarity')!;
  const revenue = SCHEDULED_JOBS.find((job) => job.id === 'mediavine')!;

  it('resumes a paused collection on its saved timing, through the one guarded write', async () => {
    const saved = { clarity: { enabled: false, cron: '30 4 * * *' } };
    mount(<ScheduleEditor variant="row" job={clarity} overrides={saved} writable />);
    expect(screen.getByLabelText('Clarity recordings summary · how often')).toHaveValue('paused');
    // Paused shows no timing controls at all: there is nothing to time.
    expect(screen.queryByLabelText('Clarity recordings summary · time')).toBeNull();

    fireEvent.change(screen.getByLabelText('Clarity recordings summary · how often'), { target: { value: 'daily' } });
    await waitFor(() => expect(mock.save).toHaveBeenCalledWith([{
      kind: 'file-json-set', file: 'config/constants.json', pointer: '/schedules',
      expect: saved, value: { clarity: { enabled: true, cron: '30 4 * * *' } },
    }], 'schedule-clarity'));
    // Confirmed beside the row, never in a toast.
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(mock.success).not.toHaveBeenCalled();
  });

  it('shows a timing the picks cannot express as itself, and writes nothing until changed', () => {
    mount(<ScheduleEditor variant="row" job={revenue} overrides={null} writable />);
    const how = screen.getByLabelText('Ad revenue · how often') as HTMLSelectElement;
    expect(how).toHaveValue('current');
    expect(how.selectedOptions[0]?.textContent).toMatch(/^Hourly at :\d\d, :\d\d, :\d\d$/);
    expect(mock.save).not.toHaveBeenCalled();
  });

  it('disables every pick while saves are paused', () => {
    mount(<ScheduleEditor variant="row" job={clarity} overrides={null} writable={false} />);
    for (const select of screen.getAllByRole('combobox')) expect(select).toBeDisabled();
  });
});

describe('a collection schedule on a customer server', () => {
  const jobs = ['ga4-realtime', 'counters'].map(id => SCHEDULED_JOBS.find(job => job.id === id)!);
  function CustomerServer({ children }: { children: ReactNode }) {
    const value = useBrowserContext(), id = '11111111-1111-4111-8111-111111111111';
    return <BrowserRuntimeProvider value={{ ...value, runtime: { ...value.runtime,
      owner: { mode: 'hosted', principalId: id, sessionId: id, workspaceId: id, clientGeneration: 1 } } }}>{children}</BrowserRuntimeProvider>;
  }
  const rows = (saved: ScheduleOverrides | null) => mount(<CustomerServer><ScheduleRows jobs={jobs} overrides={saved} writable /></CustomerServer>);
  const write = () => mock.save.mock.lastCall![0][0] as { value: ScheduleOverrides };

  it('shows the times that server runs, where this app on its own shows its own', () => {
    const { unmount } = rows(null);
    expect(screen.getByLabelText('Realtime traffic · every')).toHaveValue('20');
    expect(screen.getByLabelText('Live traffic and counters · how often')).toHaveValue('hourly');
    expect(screen.getByLabelText('Live traffic and counters · minute past the hour')).toHaveValue('0');
    unmount();
    mount(<ScheduleRows jobs={jobs} overrides={null} writable />);
    expect(screen.getByLabelText('Realtime traffic · every')).toHaveValue('1');
    expect(screen.getByLabelText('Live traffic and counters · every')).toHaveValue('15');
  });

  it.each([['ga4-realtime', 'Realtime traffic', 'minutes', '*/20 * * * *'], ['counters', 'Live traffic and counters', 'hourly', '0 * * * *']])(
    'keeps that server\'s default for %s through a pause', async (id, label, frequency, cron) => {
      const { unmount } = rows(null);
      fireEvent.change(screen.getByLabelText(`${label} · how often`), { target: { value: 'paused' } });
      await waitFor(() => expect(mock.save).toHaveBeenCalledOnce());
      const paused = write().value;
      expect(paused).toEqual({ [id]: { enabled: false, cron } });
      unmount();
      rows(paused);
      fireEvent.change(screen.getByLabelText(`${label} · how often`), { target: { value: frequency } });
      await waitFor(() => expect(mock.save).toHaveBeenCalledTimes(2));
      const resumed = write().value;
      expect(scheduleFor(jobs.find(job => job.id === id)!, resumed, true)).toEqual({ enabled: true, cron });
      // Product counters follow a schedule saved for live traffic, so none is left behind.
      expect(scheduleFor(CUSTOMER_SCHEDULED_JOBS[0]!, resumed, true)).toEqual({ enabled: true, cron: '*/15 * * * *' });
    });

  // Timing is written in the browser's zone, so only one on UTC can write the default's own.
  describe.each([['UTC', 1], ['Asia/Tokyo', 2]])('product counters beside a schedule saved for live traffic, in a browser on %s', (timeZone, hours) => {
    const productCounters = CUSTOMER_SCHEDULED_JOBS.find(job => job.id === 'site-counters')!;
    const pausedBoth = { counters: { enabled: false, cron: '0 * * * *' }, 'site-counters': { enabled: false, cron: '*/15 * * * *' } };
    const dailyTraffic = { counters: { enabled: true, cron: '0 6 * * *' } };
    const form = (saved: ScheduleOverrides) => mount(<CustomerServer><ScheduleEditor job={productCounters} overrides={saved} writable onClose={() => {}} /></CustomerServer>);
    const saves = async (saved: ScheduleOverrides) => {
      await waitFor(() => expect(mock.save).toHaveBeenCalledOnce());
      const { value } = write();
      expect(value.counters).toEqual(saved.counters);
      return scheduleFor(productCounters, value, true);
    };
    beforeEach(() => {
      const options = new Intl.DateTimeFormat('en-US').resolvedOptions();
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ ...options, timeZone });
      // The zone is re-read at most once a minute: step past the read an earlier case left behind.
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + hours * 3_600_000);
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it('resumes them while live traffic stays paused', async () => {
      form(pausedBoth);
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'enabled' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
      expect(await saves(pausedBoth)).toEqual({ enabled: true, cron: '*/15 * * * *' });
    });

    it('keeps the timing picked while live traffic runs once a day', async () => {
      form(dailyTraffic);
      fireEvent.change(screen.getByLabelText('Frequency'), { target: { value: 'minutes' } });
      fireEvent.change(screen.getByLabelText('Minutes'), { target: { value: '15' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }));
      expect(await saves(dailyTraffic)).toEqual({ enabled: true, cron: '*/15 * * * *', timezone: timeZone });
    });

    it('restores their own default, not the schedule of live traffic', async () => {
      form(pausedBoth);
      fireEvent.click(screen.getByRole('button', { name: 'Restore default' }));
      expect(await saves(pausedBoth)).toEqual({ enabled: true, cron: '*/15 * * * *' });
    });

    it('resumes them from a row of picks too', async () => {
      mount(<CustomerServer><ScheduleRows jobs={[productCounters]} overrides={pausedBoth} writable /></CustomerServer>);
      fireEvent.change(screen.getByLabelText('Product counters · how often'), { target: { value: 'minutes' } });
      expect(await saves(pausedBoth)).toEqual({ enabled: true, cron: '*/15 * * * *' });
    });
  });
});

describe('schedule status read endpoint', () => {
  const request = { method: 'GET', headers: {}, body: '' };
  const runtime: ScheduleStatus = { updatedAt: '2026-09-09T12:00:00Z', error: null, jobs: [] };
  it('marks old and future status timestamps unconfirmed', async () => {
    for (const date of ['2026-09-09T12:01:00Z', '2026-09-09T11:59:00Z']) {
      const result = await handleScheduledJobsRequest(request, { read: async () => null, status: async () => runtime, now: () => Date.parse(date) });
      expect(result.body.runtimeFresh).toBe(false);
    }
  });
  it('returns saved configuration with absent runtime honestly and refuses writes', async () => {
    const dependencies = { read: async () => overrides, status: async () => null };
    const result = await handleScheduledJobsRequest(request, dependencies);
    expect(result.body).toEqual({ overrides, runtime: null, runtimeFresh: false });
    expect((await handleScheduledJobsRequest({ ...request, method: 'PUT' }, dependencies)).status).toBe(405);
  });
  it('does not leak a failed store response or claim a fallback schedule', async () => {
    const result = await handleScheduledJobsRequest(request, { read: async () => { throw new Error('raw provider response'); }, status: async () => runtime });
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).not.toContain('raw provider response');
  });
});

describe('named scheduled job submission on the existing workflows boundary', () => {
  const request = { method: 'POST', url: '/api/workflows', headers: { host: 'localhost:4187', origin: 'http://localhost:4187', 'content-type': 'application/json' }, body: JSON.stringify({ id: 'panel-refresh' }) };
  it.each(['panel-refresh', 'portfolio-brief', 'counters', 'backup', 'notifications', 'dataforseo'])('forwards the exact named operation %s to its existing runner', async id => {
    const runJob = vi.fn(async () => ({ status: 200, body: { job: id, outcome: 'ran' } }));
    expect(await handleScheduledJobsRequest({ ...request, body: JSON.stringify({ id }) }, { runJob }))
      .toEqual({ status: 200, body: { job: id, outcome: 'ran' } });
    expect(runJob).toHaveBeenCalledExactlyOnceWith(id);
  });
  it('forwards archive start mode and the runner’s tracking ID', async () => {
    const reply = { status: 202, body: { job: 'signal-dumps', outcome: 'running', runId: 'signal-dumps@manual/2026-09-09T16:15:00.000Z' } };
    const runJob = vi.fn(async () => reply);
    expect(await handleScheduledJobsRequest({ ...request, body: JSON.stringify({ id: 'signal-dumps', background: true }) }, { runJob })).toEqual(reply);
    expect(runJob).toHaveBeenCalledExactlyOnceWith('signal-dumps', true);
  });
  it('rejects cross-origin, non-JSON and malformed or unapproved jobs before contacting the runner', async () => {
    const runJob = vi.fn();
    const attempts = [
      { ...request, headers: { ...request.headers, origin: 'https://foreign.example' } },
      { ...request, headers: { ...request.headers, 'sec-fetch-site': 'cross-site' } },
      { ...request, headers: { ...request.headers, 'content-type': 'text/plain' } },
      ...['missing', '../panel-refresh', 'panel-refresh;id', 'migrate', 'restore', 'deploy'].map(id => ({ ...request, body: JSON.stringify({ id }) })),
      ...['{', '[]', '{}', JSON.stringify({ id: 'panel-refresh', command: 'id' })].map(body => ({ ...request, body })),
      { ...request, url: '/api/scheduled-jobs' },
    ];
    for (const attempt of attempts) expect((await handleScheduledJobsRequest(attempt, { runJob })).status).toBeGreaterThanOrEqual(400);
    expect(runJob).not.toHaveBeenCalled();
  });
  it.each([
    { status: 409, body: { error: 'job_paused' } },
    { status: 409, body: { error: 'job_busy' } },
    { status: 503, body: { error: 'runner_unavailable' } },
    { status: 500, body: { job: 'portfolio-brief', outcome: 'failed' } },
    { status: 200, body: { job: 'portfolio-brief', outcome: 'skipped' } },
  ])('preserves the runner outcome without claiming a successful run: %j', async reply => {
    expect(await handleScheduledJobsRequest({ ...request, body: JSON.stringify({ id: 'portfolio-brief' }) }, { runJob: async () => reply }))
      .toEqual(reply);
  });
  it('rejects a synthetic demo before contacting the runner', async () => {
    const runJob = vi.fn();
    const demoViewer = { version: 1 as const, synthetic: true as const, release: 'a'.repeat(40), scenarioHash: 'b'.repeat(64),
      workspaceId: '11111111-1111-4111-8111-111111111111', cutoff: '2026-09-09T12:00:00.000Z', generatedAt: null };
    expect((await handleScheduledJobsRequest(request, { runJob, demoViewer })).status).toBe(403);
    expect(runJob).not.toHaveBeenCalled();
  });
});
