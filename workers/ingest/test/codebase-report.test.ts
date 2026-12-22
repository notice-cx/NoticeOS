import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { runHygieneChecks } from '../src/hygiene.js';
import { ASSET_TOKENS } from './fixtures.js';
import { call, insertFlag, pgCount, pgRows, reset } from './helpers.js';

const MEADOW = 'meadow.example';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

beforeEach(reset);

function codebaseRequest(body: unknown, token?: string): Request {
  return new Request('https://ingest.local/api/codebase-report', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function report(day: string, measures: Record<string, number>, hour = '03') {
  return {
    asset: MEADOW,
    generatedAt: `${day}T${hour}:00:00Z`,
    repository: { remote: 'github.com/example/site', ref: 'main', commit: COMMIT, committedAt: `${day}T01:00:00Z` },
    tools: { scc: '3.5.0', jscpd: '5.3.2', lizard: '1.17.31' },
    measures,
  };
}

async function send(body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await call(codebaseRequest(body, ASSET_TOKENS[MEADOW]));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('POST /api/codebase-report: status codes', () => {
  it('401 with no token, a wrong token, another asset\'s token, or no asset id', async () => {
    expect((await call(codebaseRequest(report('2026-10-01', {})))).status).toBe(401);
    expect((await call(codebaseRequest(report('2026-10-01', {}), 'not-the-token'))).status).toBe(401);
    expect((await call(codebaseRequest({ ...report('2026-10-01', {}), asset: 'ghost.example' }, ASSET_TOKENS[MEADOW]))).status).toBe(401);
    const { asset: _asset, ...anonymous } = report('2026-10-01', {});
    expect((await call(codebaseRequest(anonymous, ASSET_TOKENS[MEADOW]))).status).toBe(401);
  });

  it('400 for a body that is not JSON', async () => {
    expect((await call(codebaseRequest('{not json', ASSET_TOKENS[MEADOW]))).status).toBe(400);
  });

  it('413 for a body over the size limit, before it is read as JSON', async () => {
    expect((await call(codebaseRequest(' '.repeat(256 * 1024 + 1), ASSET_TOKENS[MEADOW]))).status).toBe(413);
  });

  it('422 with issues for an authenticated but invalid envelope', async () => {
    const { status, body } = await send({ ...report('2026-10-01', { duplication_percent: 140 }), extra: true });
    expect(status).toBe(422);
    expect(body.error).toBe('unprocessable_entity');
    const paths = (body.issues as { path: string }[]).map((i) => i.path);
    expect(paths).toContain('measures.duplication_percent');
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.codebase_reports`)).toBe(0);
  });

  it('201 with the report number, its day and its revision', async () => {
    const { status, body } = await send(report('2026-10-01', { code_lines: 1200 }));
    expect(status).toBe(201);
    expect(body).toEqual({ ok: true, reportNumber: expect.any(Number), reportDate: '2026-10-01', revision: 1 });
    const [row] = await pgRows<{ commit: string; ref: string; report_date: string }>(
      `SELECT commit, ref, report_date::text FROM noticeos.codebase_reports WHERE asset_id = $1`,
      [MEADOW],
    );
    expect(row).toEqual({ commit: COMMIT, ref: 'main', report_date: '2026-10-01' });
  });
});

describe('POST /api/codebase-report: revisions', () => {
  it('appends a same-day resend as the next revision; the day keeps its number', async () => {
    const first = await send(report('2026-10-01', { code_lines: 1200 }, '03'));
    const second = await send(report('2026-10-01', { code_lines: 1300 }, '09'));
    expect(second.body).toMatchObject({ reportNumber: first.body.reportNumber, reportDate: '2026-10-01', revision: 2 });
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.codebase_reports WHERE asset_id = $1`, [MEADOW])).toBe(2);
    const current = await pgRows<{ revision: number; lines: string }>(
      `SELECT revision, envelope::json -> 'measures' ->> 'code_lines' AS lines
         FROM noticeos.current_codebase_reports WHERE asset_id = $1`,
      [MEADOW],
    );
    expect(current).toEqual([{ revision: 2, lines: '1300' }]);
  });
});

describe('codebase alerts', () => {
  it('a report raises none, whatever it measures', async () => {
    await send(report('2026-09-01', { code_lines: 1000, complex_functions: 1 }));
    const { status } = await send(report('2026-10-01', {
      code_lines: 90000,
      duplication_percent: 61.4,
      unused_files: 98,
      complex_functions: 60,
      vulnerable_dependencies: 4,
    }));
    expect(status).toBe(201);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.flags`)).toBe(0);
  });

  it('the next nightly check closes the ones left open, read or snoozed ones too, and no other alert', async () => {
    const firedAt = '2026-11-02T03:00:00.000Z';
    const alert = { asset: MEADOW, firedAt, severity: 'warn', kind: 'opportunity' };
    await insertFlag({ ...alert, ruleId: 'codebase-duplication' });
    await insertFlag({ ...alert, ruleId: 'codebase-unused', disposition: 'ack', dispositionAt: firedAt });
    await insertFlag({
      ...alert, ruleId: 'codebase-growth', disposition: 'snooze', dispositionAt: firedAt, snoozeUntil: '2027-01-01T00:00:00.000Z',
    });
    await insertFlag({ ...alert, ruleId: 'asset-declared' });

    // No site to read: the check closes them whatever the sites answer.
    const nowMs = Date.parse('2026-12-23T04:00:00.000Z');
    const fetchImpl = (async () => new Response('', { status: 404 })) as typeof fetch;
    expect(await runHygieneChecks(env, { assets: [], fetchImpl, nowMs })).toMatchObject({ fired: 0, resolved: 3 });
    expect((await pgRows<{ rule_id: string }>(
      `SELECT rule_id FROM noticeos.current_flags WHERE resolved_at IS NULL`,
    )).map((row) => row.rule_id)).toEqual(['asset-declared']);
    expect((await runHygieneChecks(env, { assets: [], fetchImpl, nowMs })).resolved).toBe(0);
  });
});
