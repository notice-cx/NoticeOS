// An operator accepts a lasting change by resolving its alert, and every later
// check compares with what was accepted. Each rule is walked through the same
// story: the change stands open until it is accepted, a further loss alerts,
// and a recovery is the new normal. The sitemap's own cases are in
// `hygiene.test.ts`.

import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyFlagAction } from '../../../apps/tower/worker/flag-actions';
import { intendedChange } from '@noticeos/contract';
import { runCustomerSiteCheck } from '../src/customer-site-health.js';
import {
  HTML_DEPTH_RULE_ID,
  PAGE_STRUCTURE_RULE_ID,
  runHygieneChecks,
  SECURITY_HEADERS_RULE_ID,
  SITEMAP_RULE_ID,
} from '../src/hygiene.js';
import { flagRows, reset } from './helpers.js';
import { seedLandingPages } from './landing-pages.js';

const ASSET = 'meadow.example';
const ORIGIN = `https://${ASSET}`;
const NOW = Date.parse('2026-07-20T04:00:00.000Z');
const DAY_MS = 86_400_000;
const CSP = { 'content-security-policy': "default-src 'self'" };
const HSTS = { 'strict-transport-security': 'max-age=63072000' };

/** What the site serves; a test changes one part between nights. */
interface Site {
  words: number;
  headers: Record<string, string>;
  listed: number;
  /** A page visitors land on, beside the ones the sitemap lists. */
  guide: 'open' | 'hidden' | 'gone';
  guideListed: boolean;
}
const healthy = (): Site => ({ words: 1000, headers: { ...CSP, ...HSTS }, listed: 400, guide: 'open', guideListed: true });

beforeEach(async () => {
  await reset();
  await seedLandingPages(ASSET, '2026-07-19', [{ landingPage: '/guide', sessions: 100 }]);
});
afterEach(() => vi.useRealTimers());

function serving(site: Site): typeof fetch {
  // The seeded asset earns from ads, so a page without them is a fault of its own.
  const ads = '<script async src="https://scripts.mediavine.com/tags/example.js"></script>';
  const document = (url: string, words: number, head = '') =>
    `<!doctype html><html><head><title>Page</title><link rel="canonical" href="${url}">${ads}${head}</head><body><p>${'word '.repeat(words)}</p></body></html>`;
  return (async (input: RequestInfo | URL): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const page = (body: string, headers: Record<string, string> = {}) =>
      new Response(body, { headers: { 'content-type': 'text/html', ...headers } });
    if (url === `${ORIGIN}/`) return page(document(url, site.words), site.headers);
    if (url === `${ORIGIN}/robots.txt`) {
      return new Response('User-agent: *\nAllow: /\n', { headers: { 'content-type': 'text/plain' } });
    }
    if (url === `${ORIGIN}/sitemap.xml`) {
      const urls = Array.from({ length: site.listed }, (_, i) => `${ORIGIN}/p/${i}`);
      if (site.guideListed) urls.push(`${ORIGIN}/guide`);
      return new Response(`<urlset>${urls.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`, {
        headers: { 'content-type': 'application/xml' },
      });
    }
    if (url === `${ORIGIN}/guide`) {
      if (site.guide === 'gone') return new Response('gone', { status: 404 });
      return page(document(url, 50, site.guide === 'hidden' ? '<meta name="robots" content="noindex">' : ''));
    }
    return url.startsWith(`${ORIGIN}/p/`) ? page(document(url, 50)) : new Response('ok');
  }) as typeof fetch;
}

type Mode = 'self-hosted' | 'customer';

async function check(mode: Mode, site: Site, night: number, hour = 0): Promise<void> {
  const nowMs = NOW + night * DAY_MS + hour * 3_600_000;
  if (mode === 'self-hosted') {
    await runHygieneChecks(env, { assets: [{ asset: ASSET, domain: ASSET }], fetchImpl: serving(site), nowMs, confirmWaitMs: 0 });
    return;
  }
  vi.useFakeTimers({ toFake: ['Date'], now: nowMs });
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const result = await runCustomerSiteCheck(
    env, { siteChecks: [{ workspaceId, asset: ASSET, origins: [ORIGIN] }] } as never, workspaceId, ASSET, 'hygiene', serving(site));
  expect(result).toMatchObject({ failed: 0 });
}

const open = (ruleId: string) => flagRows('asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL', [ASSET, ruleId]);

/** The one open alert of a rule, by what it showed. */
async function shown(ruleId: string): Promise<Record<string, unknown>> {
  const flags = await open(ruleId);
  expect(flags).toHaveLength(1);
  return JSON.parse(flags[0]!.rule_inputs!) as Record<string, unknown>;
}

async function accept(ruleId: string, night: number): Promise<void> {
  const [flag] = await open(ruleId);
  expect(intendedChange(ruleId, JSON.parse(flag!.rule_inputs!))).not.toBeNull();
  expect(await applyFlagAction(env.STORE, flag!.id, 'resolve', new Date(NOW + night * DAY_MS + 3_600_000).toISOString()))
    .toMatchObject({ action: 'resolve' });
}

/** Each change with a further loss after it, and what the second alert shows. */
const CHANGES: { name: string; ruleId: string; change: Partial<Site>; further: Partial<Site>; alert: Record<string, unknown> }[] = [
  {
    name: 'a smaller sitemap', ruleId: SITEMAP_RULE_ID, change: { listed: 160 }, further: { listed: 60 },
    alert: { urls: 61, previous_urls: 161 },
  },
  {
    name: 'a shorter home page', ruleId: HTML_DEPTH_RULE_ID, change: { words: 400 }, further: { words: 150 },
    alert: { words: 150, baseline_median: 400, baseline_accepted_on: '2026-07-28' },
  },
  {
    name: 'a dropped security header', ruleId: SECURITY_HEADERS_RULE_ID, change: { headers: HSTS }, further: { headers: {} },
    alert: { missing_headers: ['strict-transport-security'] },
  },
  {
    name: 'a page hidden from search', ruleId: PAGE_STRUCTURE_RULE_ID,
    change: { guide: 'hidden', guideListed: false }, further: { guide: 'gone', guideListed: false },
    alert: { failures: ['http-404'], expected_by: 'earlier-check' },
  },
];

describe.each(['self-hosted', 'customer'] as const)('accepted changes, %s', (mode) => {
  it.each(CHANGES)('keeps $name open until it is accepted, then alerts only on a further loss', async ({ ruleId, change, further, alert }) => {
    for (let night = 0; night < 7; night += 1) await check(mode, healthy(), night);
    const changed = { ...healthy(), ...change };
    for (const night of [7, 8]) await check(mode, changed, night);
    await shown(ruleId);

    await accept(ruleId, 8);
    // The same day again, then the nights after it.
    await check(mode, changed, 8, 2);
    expect(await open(ruleId)).toEqual([]);
    for (const night of [9, 10]) await check(mode, changed, night);
    expect(await open(ruleId)).toEqual([]);

    for (const night of [11, 12]) await check(mode, { ...changed, ...further }, night);
    expect(await shown(ruleId)).toMatchObject(alert);
  });
});

describe('accepted changes', () => {
  it.each(CHANGES)('does not treat the passing of time as acceptance of $name', async ({ ruleId, change }) => {
    for (let night = 0; night < 7; night += 1) await check('self-hosted', healthy(), night);
    for (let night = 7; night < 30; night += 1) await check('self-hosted', { ...healthy(), ...change }, night);
    await shown(ruleId);
  });

  it('goes back to a median once enough readings follow the accepted word count', async () => {
    for (let night = 0; night < 7; night += 1) await check('self-hosted', healthy(), night);
    await check('self-hosted', { ...healthy(), words: 400 }, 7);
    await accept(HTML_DEPTH_RULE_ID, 7);
    for (let night = 8; night < 15; night += 1) await check('self-hosted', { ...healthy(), words: 2000 }, night);

    await check('self-hosted', { ...healthy(), words: 400 }, 15);
    expect(await shown(HTML_DEPTH_RULE_ID)).toMatchObject({ words: 400, baseline_median: 2000, baseline_readings: 7 });
  });

  it('alerts when an accepted header comes back and is lost again', async () => {
    await check('self-hosted', healthy(), 0);
    await check('self-hosted', { ...healthy(), headers: HSTS }, 1);
    await accept(SECURITY_HEADERS_RULE_ID, 1);
    await check('self-hosted', healthy(), 2);
    await check('self-hosted', { ...healthy(), headers: HSTS }, 3);
    expect(await shown(SECURITY_HEADERS_RULE_ID)).toMatchObject({ missing_headers: ['content-security-policy'] });
  });

  it('lets a removed page stay removed, and alerts if it returns and is lost again', async () => {
    const gone: Site = { ...healthy(), guide: 'gone', guideListed: false };
    await check('self-hosted', healthy(), 0);
    await check('self-hosted', gone, 1);
    await accept(PAGE_STRUCTURE_RULE_ID, 1);
    await check('self-hosted', gone, 2);
    expect(await open(PAGE_STRUCTURE_RULE_ID)).toEqual([]);

    await check('self-hosted', { ...healthy(), guideListed: false }, 3);
    await check('self-hosted', gone, 4);
    expect(await shown(PAGE_STRUCTURE_RULE_ID)).toMatchObject({ failures: ['http-404'], expected_by: 'earlier-check' });
  });

  it('offers no acceptance for a missing page that the sitemap lists, and alerts again after a Resolve', async () => {
    const broken: Site = { ...healthy(), guide: 'gone' };
    await check('self-hosted', broken, 0);
    const [flag] = await open(PAGE_STRUCTURE_RULE_ID);
    expect(intendedChange(PAGE_STRUCTURE_RULE_ID, JSON.parse(flag!.rule_inputs!))).toBeNull();
    await applyFlagAction(env.STORE, flag!.id, 'resolve', new Date(NOW + 1000).toISOString());
    await check('self-hosted', broken, 1);
    await shown(PAGE_STRUCTURE_RULE_ID);
  });
});
