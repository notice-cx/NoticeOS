// One PostHog key for the account: which region answers for it, which
// projects it can read, and each project's saved funnels, so the panel asks
// for the key alone. Called only on Connect and when the panel lists the
// account's sites, never on a page load or a schedule; every call is bounded
// by a timeout and a byte cap. Returns a verdict and public identities, never
// the key or PostHog's own error text.

import type { DiscoveredSite } from '@noticeos/contract';
import { POSTHOG_HOSTS, siteHost, type PosthogHost } from '@noticeos/contract';
import { savedFunnels } from './posthog-saved-funnels.js';
import { asRecord, WATCHED_REQUEST_TIMEOUT_MS } from './shared.js';

/** The credential field that holds the account's one personal API key. */
export const POSTHOG_ACCOUNT_KEY_SLOT = 'POSTHOG_API_KEY';

/** The most projects one discovery reads the details and funnels of. */
export const POSTHOG_DISCOVERY_MAX_PROJECTS = 20;
/** A project list or an insight list larger than this is not read. */
const RESPONSE_BYTE_LIMIT = 2 * 1024 * 1024;

const ORIGIN: Readonly<Record<PosthogHost, string>> = {
  us: 'https://us.posthog.com',
  eu: 'https://eu.posthog.com',
};

/** One project the key can read. */
export interface PosthogProjectRow {
  id: number;
  name: string;
}

/** What PostHog said about a key: the region that accepted it and its projects,
 * a refusal from every region, or no usable answer. */
export type PosthogAccountRead =
  | { verdict: 'accepted'; region: PosthogHost; projects: PosthogProjectRow[] }
  | { verdict: 'refused' }
  | { verdict: 'unreachable' };

/**
 * Show one key to BOTH PostHog Cloud regions at once and keep the one that
 * accepts it. A personal API key lives in exactly one region, so the other
 * answers 401; both refusing is a refusal, and anything else without an
 * acceptance (a timeout, a 5xx, a malformed list) is no answer.
 */
export async function readPosthogAccount(
  key: string,
  fetchImpl: typeof fetch,
  timeoutMs = WATCHED_REQUEST_TIMEOUT_MS,
): Promise<PosthogAccountRead> {
  if (key.trim() === '') return { verdict: 'refused' };
  const answers = await Promise.all(POSTHOG_HOSTS.map(async (region) => ({ region, answer: await listProjects(region, key, fetchImpl, timeoutMs) })));
  const accepted = answers.find((entry) => entry.answer.kind === 'projects');
  if (accepted && accepted.answer.kind === 'projects') {
    return { verdict: 'accepted', region: accepted.region, projects: accepted.answer.projects };
  }
  return answers.every((entry) => entry.answer.kind === 'refused') ? { verdict: 'refused' } : { verdict: 'unreachable' };
}

type ProjectsAnswer = { kind: 'projects'; projects: PosthogProjectRow[] } | { kind: 'refused' } | { kind: 'unreachable' };

async function listProjects(region: PosthogHost, key: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<ProjectsAnswer> {
  const read = await getJson(`${ORIGIN[region]}/api/projects/?limit=100`, key, fetchImpl, timeoutMs);
  if (read.kind !== 'json') return read;
  const results = asRecord(read.body)?.results;
  if (!Array.isArray(results)) return { kind: 'unreachable' };
  const projects: PosthogProjectRow[] = [];
  for (const row of results) {
    const record = asRecord(row);
    const id = record?.id;
    const name = record?.name;
    if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
      projects.push({ id, name: typeof name === 'string' && name.trim() !== '' ? name.trim() : `Project ${id}` });
    }
  }
  return { kind: 'projects', projects };
}

/**
 * What the key can see, as the connect panel's site list: every project in
 * the region that accepted it (the first {@link POSTHOG_DISCOVERY_MAX_PROJECTS}),
 * each with the domain it serves and its saved funnels. A project whose
 * details cannot be read is still listed — with no domain it simply matches no
 * site — and one whose funnels cannot be read carries none.
 */
export async function discoverPosthogProjects(
  key: string,
  fetchImpl: typeof fetch,
  timeoutMs = WATCHED_REQUEST_TIMEOUT_MS,
): Promise<{ ok: true; region: PosthogHost; sites: DiscoveredSite[] } | { ok: false; reason: 'refused' | 'unreachable' }> {
  const account = await readPosthogAccount(key, fetchImpl, timeoutMs);
  if (account.verdict !== 'accepted') return { ok: false, reason: account.verdict };
  const origin = ORIGIN[account.region];
  const projects = account.projects.slice(0, POSTHOG_DISCOVERY_MAX_PROJECTS);
  const sites = await Promise.all(projects.map(async (project): Promise<DiscoveredSite> => {
    const [detail, insights] = await Promise.all([
      getJson(`${origin}/api/projects/${project.id}/`, key, fetchImpl, timeoutMs),
      getJson(`${origin}/api/projects/${project.id}/insights/?saved=true&basic=true&limit=100`, key, fetchImpl, timeoutMs),
    ]);
    const { funnels, skipped } = savedFunnels(insights.kind === 'json' ? asRecord(insights.body)?.results : null);
    return {
      lane: 'posthog',
      ref: `${account.region}:${project.id}`,
      label: project.name,
      host: projectHost(detail.kind === 'json' ? asRecord(detail.body) : null, project.name),
      mapping: { host: account.region, projectId: String(project.id) },
      ready: true,
      ...(funnels.length > 0 ? { funnels } : {}),
      ...(skipped.length > 0 ? { skippedFunnels: skipped } : {}),
    };
  }));
  return { ok: true, region: account.region, sites };
}

/**
 * The one domain a project answers for: the first of its authorized app URLs,
 * then its recording domains, then its name when the name IS a domain (a
 * project called "example.com"). Read by `siteHost`, the one host rule the
 * panel matches sites with.
 */
export function projectHost(detail: Record<string, unknown> | null, name: string): string | null {
  for (const list of [detail?.app_urls, detail?.recording_domains]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const host = typeof entry === 'string' ? siteHost(entry) : null;
      if (host !== null) return host;
    }
  }
  const named = siteHost(name);
  return named !== null && named.includes('.') ? named : null;
}

type JsonAnswer = { kind: 'json'; body: unknown } | { kind: 'refused' } | { kind: 'unreachable' };

/** One authorized GET, bounded in time and size. 401/403 is a refusal; every
 * other failure, and a body that is not JSON, is no answer. Never throws. */
async function getJson(url: string, key: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<JsonAnswer> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { kind: 'unreachable' };
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return { kind: 'refused' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: 'unreachable' };
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > RESPONSE_BYTE_LIMIT) {
    await response.body?.cancel();
    return { kind: 'unreachable' };
  }
  try {
    const text = await response.text();
    if (text.length > RESPONSE_BYTE_LIMIT) return { kind: 'unreachable' };
    return { kind: 'json', body: JSON.parse(text) };
  } catch {
    return { kind: 'unreachable' };
  }
}
