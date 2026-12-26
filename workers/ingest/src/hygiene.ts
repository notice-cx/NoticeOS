// Nightly hygiene guards on the served layer: static HTML depth, AI-crawler
// access, sitemap health, page structure and security headers, checked by fetching each
// property's own domain under this OS's honest User-Agent. Every check accuses
// a property, so each first makes sure the failure is the property's: a 200
// past the byte ceiling records `unsupported`, and a fetch with no status asks
// src/egress.ts whether the OS could reach the network at all.

import { type IntendedChange, intendedChange, mediavineSyncOn, pagePath } from '@noticeos/contract';
import { adSenseAssignments } from '@noticeos/contract/configuration';
import { javascriptInstant, type Transaction } from '@noticeos/postgres';
import { tokenizer, type TokenType, tokTypes } from 'acorn';
import { defaultTreeAdapter, type DefaultTreeAdapterMap, Parser, Token, Tokenizer, type TreeAdapter } from 'parse5';
import { holdOpenAlerts, readOpenAlert } from './alert-store.js';
import { closeCodebaseAlerts } from './codebase.js';
import {
  type ConditionChange,
  type ConditionInputs,
  type OngoingCondition,
  observeCondition,
  parseInputs,
  priorCount,
  readCondition,
} from './ongoing-condition.js';
import { getConfigDocument } from './config-store.js';
import { EgressGate, type EgressRunOutcome } from './egress.js';
import type { LaneRegister } from './lane-mapping.js';
import { readPanelManifest, readPanelObject } from './panel-source.js';
import { arrayField, asRecord, sha256Hex, shiftUtcDay, stringField } from './shared.js';

// --- vocabulary -------------------------------------------------------------

export const HYGIENE_CHECKS = [
  'html-depth',
  'robots-ai-access',
  'sitemap',
  'page-structure',
  'security-headers',
] as const;
export type HygieneCheckId = (typeof HYGIENE_CHECKS)[number];

/** Every check id a `hygiene_checks` row can carry: the nightly sweep's, and
 * the daily page-speed reading `crux.ts` writes through {@link writeReading}. */
export type ReadingCheckId = HygieneCheckId | 'crux-vitals';

/** The four states a reading can record; see the migration for the semantics. */
export type HygieneStatus = 'ok' | 'warn' | 'error' | 'unreachable';

export const HTML_DEPTH_RULE_ID = 'hygiene-html-depth';
export const ROBOTS_AI_RULE_ID = 'hygiene-robots-ai';
export const SITEMAP_RULE_ID = 'hygiene-sitemap';
/**
 * Reachability of the home page: a second rule on the `html-depth` reading,
 * because an unreachable page is not a zero-word page. The two cannot
 * double-report: depth needs a body it counted, this needs the absence of one.
 * Also the site's uptime ({@link runUptimeChecks}). A connection loss that
 * survives the retry needs a separate check before opening an outage.
 */
export const HOME_UNREACHABLE_RULE_ID = 'hygiene-home-unreachable';
/**
 * Crawler directives found on real pages (`<meta name="robots">`,
 * `X-Robots-Tag`). A site-level block is a robots.txt line and a page-level one
 * is a template, so they carry separate rule ids.
 */
export const PAGE_DIRECTIVES_RULE_ID = 'hygiene-page-directives';
/**
 * Structural faults on the sampled pages: missing `<title>`, missing meta
 * description, missing or duplicated `<h1>`, canonical pointing elsewhere.
 * Read from the bytes the directive check already fetched. Title and
 * description length are deliberately not checked: Google truncates by pixel
 * width and rewrites titles, so a length check fires on taste.
 */
export const PAGE_STRUCTURE_RULE_ID = 'hygiene-page-structure';
/**
 * A security header the home page sent on the previous judged reading and no
 * longer sends. Absence alone never fires: plenty of sites never set some of
 * these, and the check observes them without asking anyone to change them.
 */
export const SECURITY_HEADERS_RULE_ID = 'hygiene-security-headers';

/** The response headers the security-headers check records, lower-cased. */
export const SECURITY_HEADERS = [
  'strict-transport-security',
  'content-security-policy',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
] as const;
export type SecurityHeader = (typeof SECURITY_HEADERS)[number];
/** Map of header → its value as served, or null when absent. */
export type SecurityHeaderMap = Record<SecurityHeader, string | null>;

/** A stored header value is evidence, not an archive: a long policy is cut here. */
const SECURITY_HEADER_VALUE_LIMIT = 300;

/**
 * The bots whose access is a business input. A bot absent from this list is
 * not watched: the check claims nothing about the rest of the file.
 */
export const WATCHED_BOTS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'anthropic-ai',
  'PerplexityBot',
  'Google-Extended',
  'Bingbot',
] as const;
export type WatchedBot = (typeof WATCHED_BOTS)[number];

/**
 * Honest identification. Never a crawler's token: impersonating GPTBot to see
 * what GPTBot receives would be lying to the origin about who is asking.
 */
export const HYGIENE_USER_AGENT =
  'NoticeOS-Hygiene/1.0 (+https://www.notice.cx; portfolio self-check)';

/** Per request, so a slow origin costs a bounded slice of the nightly slot. */
const REQUEST_TIMEOUT_MS = 15_000;

/** A document past this is not one to word-count inside a Worker's memory. */
const RESPONSE_BYTE_LIMIT = 8 * 1024 * 1024;

/** How many prior READINGS feed the html-depth median (see `depthBaseline`). */
const DEPTH_BASELINE_WINDOW = 14;
/** Below this many prior readings the depth rule stays unarmed: never flag on
 * sparse history. */
const DEPTH_MIN_READINGS = 7;
/** Today must be at or under this share of the baseline median to flag. */
const DEPTH_COLLAPSE_RATIO = 0.5;

/** Same shape for sitemaps: today at or under half of the previous count … */
const SITEMAP_COLLAPSE_RATIO = 0.5;
/** … but only when the previous count was big enough for -50% to mean anything:
 * 6 → 3 URLs is noise; 4,000 → 40 is an outage. */
const SITEMAP_MIN_PREV_URLS = 50;
/**
 * A <sitemapindex> is followed one level deep and at most this many children,
 * so a sharded property does not turn a three-request check into a crawl. Past
 * the cap the stored count is an explicit floor (`children_capped: true`), and a
 * constant cap keeps the collapse comparison floor-to-floor.
 */
const SITEMAP_INDEX_CHILD_CAP = 10;
/**
 * How many of the files past that cap are read as well, one after another, on a
 * night when a missing or hidden page is in none of the first ones.
 */
const SITEMAP_SEARCH_FILE_CAP = 30;
/**
 * When that search ends, counted from the start of the site's checks. A customer
 * server stops a site after 90 seconds, and a run stopped before it saved the
 * page result raises no alert at all. Counted from the start because the first
 * files of a slow site take most of that time on their own.
 */
const SITEMAP_SEARCH_ENDS_MS = 45_000;

/**
 * Real pages sampled per property per night from the sitemap when neither GA4
 * nor GSC archives exist ({@link stableSample}).
 */
const PAGE_SAMPLE_SIZE = 3;

/** Top pages checked per property per night when GA4 or GSC archives exist. */
export const TOP_PAGE_SAMPLE_SIZE = 10;

/** Pages read per property per night on top of the sample, because an alert on
 * them is open. With more of them than this, successive nights take turns. */
export const RECHECK_PAGE_LIMIT = 20;

const PAGE_READS_AT_ONCE = 4;

const PANEL_READ_BATCH_SIZE = 12;
const TRAFFIC_LOOKBACK_DAYS = 28;
/**
 * Visits in {@link TRAFFIC_LOOKBACK_DAYS} days that prove people use a page no
 * check has read. Old and mistyped addresses keep drawing a handful, so the bar
 * stands far above that.
 */
export const BUSY_PAGE_VISITS = 100;

// --- HTTP -------------------------------------------------------------------

interface FetchOutcome {
  url: string;
  /** HTTP status, or null when the request never completed at all. */
  status: number | null;
  /** True only for a 200 whose body we actually read. */
  ok: boolean;
  body: string;
  bytes: number;
  contentType: string | null;
  /** `X-Robots-Tag`, verbatim: a crawler directive that lives nowhere in the body. */
  xRobotsTag: string | null;
  /** The security headers of the response, or null when no response came back. */
  securityHeaders: SecurityHeaderMap | null;
  /** The origin answered with bytes we will not decode as text (gzip, binary). */
  binary?: boolean;
  error?: string;
}

/** Content types never run through `.text()`: none is a document this lane can read. */
const BINARY_CONTENT_TYPE = /gzip|zip|octet-stream/i;

/** The security headers one response carried, each value truncated. */
export function readSecurityHeaders(headers: Headers): SecurityHeaderMap {
  const map = {} as SecurityHeaderMap;
  for (const name of SECURITY_HEADERS) {
    const value = headers.get(name);
    map[name] = value === null ? null : value.trim().slice(0, SECURITY_HEADER_VALUE_LIMIT);
  }
  return map;
}

/**
 * One hygiene GET. Never throws: "the origin refused" and "we could not reach
 * the origin" are both readings this lane stores.
 */
async function fetchDoc(
  fetchImpl: typeof fetch,
  url: string,
  accept: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<FetchOutcome> {
  const base: FetchOutcome = {
    url,
    status: null,
    ok: false,
    body: '',
    bytes: 0,
    contentType: null,
    xRobotsTag: null,
    securityHeaders: null,
  };
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept, 'user-agent': HYGIENE_USER_AGENT },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = response.headers.get('content-type');
    const xRobotsTag = response.headers.get('x-robots-tag');
    const securityHeaders = readSecurityHeaders(response.headers);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > RESPONSE_BYTE_LIMIT) {
      await response.body?.cancel();
      return {
        ...base,
        status: response.status,
        contentType,
        xRobotsTag,
        securityHeaders,
        error: `response exceeds ${RESPONSE_BYTE_LIMIT} bytes`,
      };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return {
        ...base,
        status: response.status,
        contentType,
        xRobotsTag,
        securityHeaders,
        error: `non-200 response (${response.status})`,
      };
    }
    if (BINARY_CONTENT_TYPE.test(contentType ?? '')) {
      await response.body?.cancel();
      return {
        ...base,
        status: 200,
        contentType,
        xRobotsTag,
        securityHeaders,
        binary: true,
        error: `unreadable content type (${contentType})`,
      };
    }
    const body = await response.text();
    const bytes = new TextEncoder().encode(body).length;
    if (bytes > RESPONSE_BYTE_LIMIT) {
      return {
        ...base,
        status: 200,
        contentType,
        xRobotsTag,
        securityHeaders,
        bytes,
        error: `response exceeds ${RESPONSE_BYTE_LIMIT} bytes`,
      };
    }
    return { url, status: 200, ok: true, body, bytes, contentType, xRobotsTag, securityHeaders };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The home page as this run reached it. A stored domain is the bare host, and
 * some sites answer only at `www.`: when the bare host does not answer, the
 * `www.` address is asked once. A redirect from the bare host is followed by
 * {@link fetchDoc}, so it counts as an answer.
 */
export interface HomeAsked<T extends { status: number | null }> {
  /** The host that answered, the one the hygiene checks read robots.txt and
   * the sitemap from; the stored domain when neither answered. */
  host: string;
  response: T;
  /** The `www.` address's outcome when it did not answer either; `response`
   * is then the bare host's. */
  wwwTry?: T;
}
type HomeFetch = HomeAsked<FetchOutcome>;

/** No response, or a 404: no site at this host, as opposed to a site that errs. */
function noAnswer(outcome: { status: number | null }): boolean {
  return outcome.status === null || outcome.status === 404;
}

/** Ask a domain's home page with `ask(host)`, and its `www.` host once when the
 * bare host does not answer. Every lane that reads a home page asks this way. */
export async function askHome<T extends { status: number | null }>(
  domain: string,
  ask: (host: string) => Promise<T>,
): Promise<HomeAsked<T>> {
  const bare = await ask(domain);
  if (!noAnswer(bare) || domain.startsWith('www.')) return { host: domain, response: bare };
  const wwwHost = `www.${domain}`;
  const www = await ask(wwwHost);
  return noAnswer(www) ? { host: domain, response: bare, wwwTry: www } : { host: wwwHost, response: www };
}

async function fetchHome(fetchImpl: typeof fetch, domain: string): Promise<HomeFetch> {
  return askHome(domain, (host) => fetchDoc(fetchImpl, `https://${host}/`, 'text/html'));
}

/** A failed GET in a flag message: its status, or the transport error. */
function failureText(outcome: FetchOutcome): string {
  return outcome.status === null ? (outcome.error ?? 'no response') : `HTTP ${outcome.status}`;
}

// --- check a: html-depth ----------------------------------------------------

/** Elements whose contents are never visible text a crawler would read. */
const INVISIBLE_ELEMENTS = /<(script|style|noscript|svg|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const ANY_TAG = /<[^>]*>/g;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/** The handful of entities that actually affect a word count. */
const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|[a-zA-Z][a-zA-Z0-9]*);/g, (_match, ref: string) => {
    if (ref.startsWith('#')) {
      const hex = ref[1] === 'x' || ref[1] === 'X';
      const point = Number.parseInt(ref.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return '\ufffd';
      return String.fromCodePoint(point);
    }
    // Dropping an unknown entity cannot invent a word; a space could split one in two.
    return NAMED_ENTITIES[ref.toLowerCase()] ?? '';
  });
}

/**
 * Words of visible text in served HTML. A string transform, not a parser: it
 * strips comments and never-visible elements, drops tags, decodes the entities
 * that matter, and counts tokens with at least one letter or digit. It does not
 * execute JavaScript (neither do AI crawlers) or distinguish nav from body: the
 * check catches collapse, not quality.
 */
export function countVisibleWords(html: string): number {
  const text = decodeEntities(
    html.replace(HTML_COMMENT, ' ').replace(INVISIBLE_ELEMENTS, ' ').replace(ANY_TAG, ' '),
  );
  let words = 0;
  for (const token of text.split(/\s+/)) {
    if (token !== '' && WORD_CHARACTER.test(token)) words += 1;
  }
  return words;
}

/** Median of a non-empty list; the mean of the two middle values when even. */
export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// --- check b: robots-ai-access ----------------------------------------------

/**
 * One `User-agent:` group, reduced to: is the whole site closed to its agents?
 * `allow_root` is tracked because a group carrying both `Disallow: /` and
 * `Allow: /` resolves to allow (equal path length), which is how several CMS
 * defaults express "blocked from nothing".
 */
export interface RobotsGroup {
  /** Lower-cased agent tokens this group applies to. */
  agents: string[];
  disallow_all: boolean;
  allow_root: boolean;
}

/**
 * Site-level robots.txt group parser. Catches a named bot (or `*`) acquiring a
 * blanket `Disallow: /`, a bot's group disappearing into a blocking `*` group,
 * and robots.txt vanishing. Does not evaluate path-level rules, wildcards, `$`
 * patterns, longest-match precedence or `crawl-delay`; per-page directives are
 * {@link parsePageDirectives}'s job. Agent matching is exact (case-insensitive),
 * not the prefix match real crawlers use: it can miss a block, never invent one.
 */
export function parseRobotsGroups(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  // Consecutive `User-agent:` lines address one group; the first rule line ends
  // the header.
  let inHeader = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = (rawLine.split('#')[0] ?? '').trim();
    if (line === '') continue;
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === 'user-agent') {
      if (current === null || !inHeader) {
        current = { agents: [], disallow_all: false, allow_root: false };
        groups.push(current);
        inHeader = true;
      }
      if (value !== '') current.agents.push(value.toLowerCase());
      continue;
    }
    if (current === null) continue; // a rule before any group belongs to nobody
    inHeader = false;
    if (field === 'disallow' && value === '/') current.disallow_all = true;
    if (field === 'allow' && value === '/') current.allow_root = true;
  }
  return groups;
}

export interface BotAccess {
  allowed: boolean;
  /** Which group decided it: the bot's own name, '*', or null (no group at all). */
  via: string | null;
}

/** Resolve one watched bot against the parsed groups: own group, else `*`, else allowed. */
export function resolveBotAccess(groups: RobotsGroup[], bot: string): BotAccess {
  const token = bot.toLowerCase();
  const named = groups.find((group) => group.agents.includes(token));
  const wildcard = groups.find((group) => group.agents.includes('*'));
  const group = named ?? wildcard;
  if (!group) return { allowed: true, via: null };
  return { allowed: !(group.disallow_all && !group.allow_root), via: named ? bot : '*' };
}

/** The resolved allow map for every watched bot — the thing the next night diffs. */
export function resolveWatchedBots(groups: RobotsGroup[]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  for (const bot of WATCHED_BOTS) map[bot] = resolveBotAccess(groups, bot).allowed;
  return map;
}

/** `Sitemap:` declarations, absolute http(s) URLs only, in file order. */
export function sitemapUrlsFromRobots(text: string): string[] {
  const urls: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = (rawLine.split('#')[0] ?? '').trim();
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    if (line.slice(0, separator).trim().toLowerCase() !== 'sitemap') continue;
    const value = line.slice(separator + 1).trim();
    if (/^https?:\/\//i.test(value) && !urls.includes(value)) urls.push(value);
  }
  return urls;
}

// --- check b, page level: meta-robots and X-Robots-Tag ----------------------

/**
 * Directives that take a value rather than naming a user agent; without this
 * set `unavailable_after: <date>` would parse as a user-agent scope.
 */
const VALUED_DIRECTIVES = new Set([
  'unavailable_after',
  'max-snippet',
  'max-image-preview',
  'max-video-preview',
]);

/**
 * The directives that take a page out of the surfaces this portfolio is graded
 * on; `nofollow`, `noarchive` and `max-image-preview` change treatment without
 * removing the page. `max-snippet:0` is `nosnippet` written as a number.
 */
const BLOCKING_DIRECTIVES = new Set([
  'noindex',
  'none',
  'nosnippet',
  'noai',
  'noimageai',
  'max-snippet:0',
]);

/** One page's crawler directives, resolved from its markup and its headers. */
export interface PageDirectives {
  /** Directives addressed to every agent (`<meta name="robots">`, a bare `X-Robots-Tag`). */
  all: string[];
  /** Directives scoped to one agent token, lower-cased (`googlebot: noindex`). */
  byAgent: Record<string, string[]>;
  /** Where each directive came from, so a reading can say `meta-robots` vs `x-robots-tag`. */
  sources: string[];
}

function normalizeDirectives(value: string): string[] {
  const out: string[] = [];
  for (const raw of value.split(',')) {
    const token = raw.trim().toLowerCase().replace(/\s*:\s*/, ':');
    if (token !== '') out.push(token);
  }
  return out;
}

const META_TAG = /<meta\b[^>]*>/gi;
const META_ATTR = /(\w[\w:-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

function metaAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  META_ATTR.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = META_ATTR.exec(tag)) !== null) {
    attrs[match[1]!.toLowerCase()] = decodeEntities(match[3] ?? match[4] ?? match[5] ?? '');
  }
  return attrs;
}

/**
 * Crawler directives for one page: `<meta name="robots">`, per-agent meta, and
 * the `X-Robots-Tag` header. In the header an `agent:` part opens a scope that
 * runs until the next one; several headers arrive joined into one string, so a
 * bare directive after an agent-scoped one is read as that agent's. It can
 * attribute a block too narrowly, never invent one.
 */
export function parsePageDirectives(html: string, xRobotsTag: string | null): PageDirectives {
  const all: string[] = [];
  const byAgent: Record<string, string[]> = {};
  const sources = new Set<string>();

  const add = (agent: string | null, directives: string[], source: string): void => {
    if (directives.length === 0) return;
    sources.add(source);
    if (agent === null) {
      for (const directive of directives) if (!all.includes(directive)) all.push(directive);
      return;
    }
    const bucket = (byAgent[agent] ??= []);
    for (const directive of directives) if (!bucket.includes(directive)) bucket.push(directive);
  };

  META_TAG.lastIndex = 0;
  let tag: RegExpExecArray | null;
  while ((tag = META_TAG.exec(html)) !== null) {
    const attrs = metaAttributes(tag[0]);
    const name = attrs.name?.trim().toLowerCase();
    if (name === undefined || attrs.content === undefined) continue;
    if (name === 'robots') add(null, normalizeDirectives(attrs.content), 'meta-robots');
    else if (name.endsWith('bot') || name === 'anthropic-ai' || name === 'google-extended') {
      add(name, normalizeDirectives(attrs.content), 'meta-robots');
    }
  }

  if (xRobotsTag !== null && xRobotsTag.trim() !== '') {
    let scope: string | null = null;
    for (const part of xRobotsTag.split(',')) {
      const token = part.trim();
      if (token === '') continue;
      const colon = token.indexOf(':');
      const head = colon < 0 ? '' : token.slice(0, colon).trim().toLowerCase();
      if (colon > 0 && !VALUED_DIRECTIVES.has(head) && !/\s/.test(head)) {
        scope = head;
        add(scope, normalizeDirectives(token.slice(colon + 1)), 'x-robots-tag');
        continue;
      }
      add(scope, normalizeDirectives(token), 'x-robots-tag');
    }
  }

  return { all, byAgent, sources: [...sources].sort() };
}

/**
 * The blocking directives on a page, each qualified by the agent it addresses,
 * so a reading names what an operator would have to go and delete.
 */
export function blockingDirectives(parsed: PageDirectives): string[] {
  const found = parsed.all.filter((directive) => BLOCKING_DIRECTIVES.has(directive));
  for (const [agent, directives] of Object.entries(parsed.byAgent)) {
    for (const directive of directives) {
      if (BLOCKING_DIRECTIVES.has(directive)) found.push(`${agent}:${directive}`);
    }
  }
  return [...new Set(found)].sort();
}

/**
 * A stable K-of-N sample: the URLs whose FNV-1a hash sorts first. Sitemaps are
 * commonly ordered by `lastmod` descending, so "the first three" would be three
 * different URLs every night and a first reading never flags.
 */
export function stableSample(urls: string[], size: number): string[] {
  const unique = [...new Set(urls)];
  const hashed = unique.map((url) => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < url.length; i += 1) {
      hash ^= url.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return { url, hash };
  });
  hashed.sort((a, b) => (a.hash === b.hash ? (a.url < b.url ? -1 : 1) : a.hash - b.hash));
  return hashed.slice(0, size).map((entry) => entry.url);
}


// --- check d: page structure ------------------------------------------------

const TITLE_TAG = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i;
const H1_TAG = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/gi;
const LINK_TAG = /<link\b[^>]*>/gi;
// Classic script types include the legacy aliases in https://mimesniff.spec.whatwg.org/#javascript-mime-type
const JAVASCRIPT_TYPE = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;
/** The scripts that show ads, by the address that serves them: Mediavine,
 * Journey by Mediavine and AdSense. Grow, their reader widget, shows none. */
const AD_SCRIPT_URL = new RegExp(
  '^(?:https:)?//(?:' +
    [
      String.raw`scripts\.mediavine\.com/[^\s"']+`,
      String.raw`scripts\.scriptwrapper\.com/tags/[\w-]+\.js(?:[?#][^\s"']*)?`,
      String.raw`pagead2\.googlesyndication\.com/pagead/js/adsbygoogle\.js(?:[?#][^\s"']*)?`,
    ].join('|') +
    ')$',
  'i',
);
/** A copy of AdSense's loader that a site serves itself, by its file name. */
const OWN_AD_SCRIPT = /\/adsbygoogle[^/]*\.js$/i;
/** The objects those scripts share with the page, named in its own code. */
const AD_SCRIPT_GLOBAL = /mediavine|adsbygoogle/i;
/** An inline script without one of these words is not read any further. */
const AD_SCRIPT_HINT = /mediavine|scriptwrapper|adsbygoogle/i;

// The byte ceiling alone permits millions of tiny elements. Stop before the
// parsed tree can exhaust the Worker and leave the ad check unmeasured.
const HTML_PARSE_LIMIT = 100_000;
const HTML_DEPTH_LIMIT = 512;

class AdScriptTokenizer extends Tokenizer {
  private readonly names = new Set<string>();
  private readonly parser: Parser<DefaultTreeAdapterMap>;
  private remaining = HTML_PARSE_LIMIT;
  limited = false;

  constructor(parser: Parser<DefaultTreeAdapterMap>) {
    super({}, parser);
    this.parser = parser;
  }

  protected override prepareToken(token: Token.Token): void {
    if (--this.remaining < 0 || this.parser.openElements.stackTop >= HTML_DEPTH_LIMIT) {
      this.limited = true;
      this.pause();
    }
    super.prepareToken(token);
  }

  // Keep the first value without a linear search per attribute on large tags.
  protected override _leaveAttrName(): void {
    const tag = this.currentToken;
    if (tag?.type !== Token.TokenType.START_TAG) return;
    if (--this.remaining < 0) {
      this.limited = true;
      this.pause();
      return;
    }
    if (tag.attrs.length === 0) this.names.clear();
    if (this.names.has(this.currentAttr.name)) return;
    this.names.add(this.currentAttr.name);
    tag.attrs.push(this.currentAttr);
  }
}

// Only the parser's nesting state and script text matter. Keep parent links for
// table handling, but avoid sibling scans and repeated merges into html and body.
const scriptTreeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
  ...defaultTreeAdapter,
  adoptAttributes() {},
  appendChild(parent, child) { child.parentNode = parent; },
  insertBefore(parent, child) { child.parentNode = parent; },
  detachNode(child) { child.parentNode = null; },
  insertText(parent, text) {
    if (parent.nodeName === 'script') defaultTreeAdapter.insertText(parent, text);
  },
  insertTextBefore() {},
};

function trimAscii(value: string): string {
  let start = 0;
  let end = value.length;
  const space = /[\t\n\f\r ]/;
  while (start < end && space.test(value[start]!)) start++;
  while (end > start && space.test(value[end - 1]!)) end--;
  return value.slice(start, end);
}

// https://html.spec.whatwg.org/multipage/scripting.html#prepare-the-script-element
function isJavaScript(attrs: Token.Attribute[]): boolean {
  const attribute = (key: string) => attrs.find(({ name }) => name === key)?.value;
  const type = attribute('type');
  if (type?.toLowerCase() === 'module') return true;
  if (type === undefined) {
    const language = attribute('language');
    if (language && !JAVASCRIPT_TYPE.test('text/' + language)) return false;
  } else if (type !== '' && !JAVASCRIPT_TYPE.test(trimAscii(type))) return false;
  if (attribute('nomodule') !== undefined) return false;
  const target = attribute('for');
  const event = attribute('event');
  return target === undefined || event === undefined ||
    (trimAscii(target).toLowerCase() === 'window' && /^onload(?:\(\))?$/i.test(trimAscii(event)));
}

/** Whether a page at `pageUrl` that loads `address` shows ads with it. */
function isAdScript(address: string, pageUrl: string): boolean {
  const src = trimAscii(address);
  if (AD_SCRIPT_URL.test(src)) return true;
  if (!/adsbygoogle/i.test(src)) return false;
  try {
    const page = new URL(pageUrl);
    const script = new URL(src, page);
    const bareHost = (url: URL) => url.host.replace(/^www\./, '');
    return bareHost(script) === bareHost(page) && OWN_AD_SCRIPT.test(script.pathname);
  } catch {
    return false;
  }
}

interface ScriptToken {
  type: TokenType;
  /** As written in the source. */
  text: string;
  /** What a name, string or template piece reads as; null for any other token. */
  value: string | null;
}

/** The conditions that switch a block off for good, as their tokens. */
const NEVER_TRUE = [['if', '(', 'false', ')'], ['if', '(', '0', ')'], ['if', '(', '!', '1', ')']];

/** A script's tokens without the blocks that never run, or null when it is too
 * long to read. Throws on what a browser cannot read either. */
function runnableTokens(source: string): ScriptToken[] | null {
  const tokens: ScriptToken[] = [];
  let read = 0;
  // How many braces are open inside a block that never runs.
  let skipping = 0;
  for (const token of tokenizer(source, { ecmaVersion: 'latest' })) {
    if (++read > HTML_PARSE_LIMIT) return null;
    // acorn's types leave the value out.
    const { type, value, start, end } = token as typeof token & { value: unknown };
    if (skipping > 0) {
      if (type === tokTypes.braceL || type === tokTypes.dollarBraceL) skipping += 1;
      else if (type === tokTypes.braceR) skipping -= 1;
      if (skipping > 0) continue;
    } else if (type === tokTypes.braceL &&
      NEVER_TRUE.some((test) => test.every((text, i) => tokens.at(i - test.length)?.text === text))) {
      skipping = 1;
      continue;
    }
    tokens.push({ type, text: source.slice(start, end), value: typeof value === 'string' ? value : null });
  }
  return tokens;
}

/** The scripts in the markup a script writes, by their addresses. */
const WRITTEN_SCRIPT_SRC = /<script\b[^<>]*?\ssrc\s*=\s*["']?([^"'\s<>]+)/gi;

/**
 * Whether an inline script loads ads, or null when it is too long to tell. Its
 * tokens are read and nothing runs: a comment is no token, and an ad address
 * counts only in a script that also adds a script to the page. An address kept
 * under a name the script never uses again counts for nothing, nor does that
 * name.
 */
function loadsAds(source: string, pageUrl: string): boolean | null {
  if (!AD_SCRIPT_HINT.test(source)) return false;
  let tokens: ScriptToken[] | null;
  try {
    tokens = runnableTokens(source);
  } catch {
    // A browser runs no part of a script it cannot read.
    return false;
  }
  if (tokens === null) return null;

  const names = new Map<string, number>();
  for (const { type, value } of tokens) {
    if (type === tokTypes.name && value !== null) names.set(value, (names.get(value) ?? 0) + 1);
  }
  const texts: string[] = [];
  const unused = new Set<string>();
  // The markup given to document.write, whose calls join it from pieces.
  let written = '';
  let parens = 0;
  tokens.forEach(({ type, value }, i) => {
    const before = (n: number) => tokens[i - n];
    if (type === tokTypes.parenL) {
      if (parens > 0 || (/^write(ln)?$/.test(before(1)?.text ?? '') && before(3)?.text === 'document')) parens += 1;
    } else if (type === tokTypes.parenR && parens > 0 && --parens === 0) written += '\n';
    if (value === null || (type !== tokTypes.string && type !== tokTypes.template)) return;
    const holder = before(1)?.text === '=' && before(2)?.type === tokTypes.name && before(3)?.text !== '.'
      ? before(2)!.value
      : null;
    if (holder !== null && names.get(holder) === 1 && isAdScript(value, pageUrl)) {
      unused.add(holder);
      return;
    }
    texts.push(value);
    if (parens > 0) written += value;
  });

  if ([...names.keys()].some((name) => AD_SCRIPT_GLOBAL.test(name) && !unused.has(name)) || texts.includes('adsbygoogle')) return true;
  if ([...written.matchAll(WRITTEN_SCRIPT_SRC)].some(([, src]) => isAdScript(src!, pageUrl))) return true;
  // Next.js lists the scripts it will add in one of these two queues.
  const addsScript = names.has('__next_s') || /<script[\s/>]/i.test(written) ||
    (names.has('createElement') && texts.some((text) => text.toLowerCase() === 'script'));
  if (addsScript && texts.some((text) => isAdScript(text, pageUrl))) return true;
  return names.has('__next_f') && texts.some((text) =>
    [...text.matchAll(/"src":"([^"]*)"/g)].some(([, src]) => isAdScript(src!, pageUrl)));
}

/**
 * Whether the page at `pageUrl` loads a script that shows ads, or null when it
 * is too long to tell. Only complete HTML scripts outside inert templates can
 * provide a loader.
 */
export function hasAdScript(html: string, pageUrl: string): boolean | null {
  if (!/<script[\s/>]/i.test(html)) return false;
  let found = false;
  let unread = false;
  // The parser handles text modes and HTML, SVG and MathML namespace changes.
  // The script callback runs on the closing tag and never executes the script.
  const parser = new Parser<DefaultTreeAdapterMap>({ treeAdapter: scriptTreeAdapter }, undefined, null, (script) => {
    if (parser.tmplInsertionModeStack.length > 0 || !isJavaScript(script.attrs)) return;
    // A script with a source runs that source and never its own text.
    const src = script.attrs.find(({ name }) => name === 'src')?.value;
    const loads = src !== undefined
      ? isAdScript(src, pageUrl)
      : loadsAds(script.childNodes.map((node) => defaultTreeAdapter.isTextNode(node) ? node.value : '').join(''), pageUrl);
    if (loads === null) unread = true;
    found = loads === true;
    if (found) parser.tokenizer.pause();
  });
  const tokenizer = new AdScriptTokenizer(parser);
  parser.tokenizer = tokenizer;
  tokenizer.write(html, true);
  return found ? true : tokenizer.limited || unread ? null : false;
}

/** What one page says about itself, structurally. */
export interface PageStructure {
  /** The trimmed `<title>` text, or null when the tag is absent or empty. */
  title: string | null;
  /** The trimmed `<meta name="description">`, or null. */
  description: string | null;
  /** How many `<h1>` elements the document carries. */
  h1Count: number;
  /** `<link rel="canonical">`, resolved against the page URL, or null. */
  canonical: string | null;
  /** True when the canonical names a DIFFERENT page — this one is disclaimed. */
  canonicalElsewhere: boolean;
}

/**
 * Compare two URLs the way a search engine's canonical check does: scheme and
 * host case-insensitively, path exactly except a trailing slash, query
 * order-insensitively, fragment dropped. Stricter would fire on almost every
 * page on the internet.
 */
export function sameCanonicalTarget(pageUrl: string, canonical: string): boolean {
  let left: URL;
  let right: URL;
  try {
    left = new URL(pageUrl);
    right = new URL(canonical, pageUrl);
  } catch {
    // Unparseable means "could not tell", not "disclaimed": treated as
    // self-referential so the rule stays silent.
    return true;
  }
  if (left.protocol !== right.protocol) return false;
  if (left.hostname.toLowerCase() !== right.hostname.toLowerCase()) return false;
  if (left.port !== right.port) return false;
  const path = (url: URL): string =>
    url.pathname.length > 1 && url.pathname.endsWith('/')
      ? url.pathname.slice(0, -1)
      : url.pathname;
  if (path(left) !== path(right)) return false;
  const params = (url: URL): string =>
    [...url.searchParams.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value}`)
      .join('&');
  return params(left) === params(right);
}

/**
 * Regex rather than a DOM: this runs on up to `RESPONSE_BYTE_LIMIT` of HTML and
 * the questions are shallow. Where a regex cannot be sure it returns null,
 * which reads as "not measured", never as "absent".
 */
export function parsePageStructure(html: string, pageUrl: string): PageStructure {
  const titleMatch = TITLE_TAG.exec(html);
  const rawTitle = titleMatch ? decodeEntities(titleMatch[1] ?? '').trim() : '';
  // An empty <title></title> is the same fact as no title: the SERP has nothing
  // to print either way.
  const title = rawTitle.length > 0 ? rawTitle : null;

  let description: string | null = null;
  META_TAG.lastIndex = 0;
  let tag: RegExpExecArray | null;
  while ((tag = META_TAG.exec(html)) !== null) {
    const attrs = metaAttributes(tag[0]);
    if (attrs.name?.trim().toLowerCase() === 'description') {
      const value = (attrs.content ?? '').trim();
      description = value.length > 0 ? value : null;
      break;
    }
  }

  H1_TAG.lastIndex = 0;
  let h1Count = 0;
  while (H1_TAG.exec(html) !== null) h1Count += 1;

  let canonical: string | null = null;
  LINK_TAG.lastIndex = 0;
  let link: RegExpExecArray | null;
  while ((link = LINK_TAG.exec(html)) !== null) {
    const attrs = metaAttributes(link[0]);
    if (attrs.rel?.trim().toLowerCase() !== 'canonical') continue;
    const href = (attrs.href ?? '').trim();
    if (href.length === 0) continue;
    canonical = href;
    break;
  }

  return {
    title,
    description,
    h1Count,
    canonical,
    canonicalElsewhere:
      canonical !== null && !sameCanonicalTarget(pageUrl, canonical),
  };
}

/** The structural faults on one page. Empty is the only thing that means clean. */
export function structureFaults(structure: PageStructure): string[] {
  const faults: string[] = [];
  if (structure.title === null) faults.push('no-title');
  if (structure.description === null) faults.push('no-meta-description');
  if (structure.h1Count === 0) faults.push('no-h1');
  if (structure.h1Count > 1) faults.push('multiple-h1');
  if (structure.canonicalElsewhere) faults.push('canonical-elsewhere');
  return faults;
}

// --- check c: sitemap -------------------------------------------------------

const SITEMAP_ROOT = /<\s*(urlset|sitemapindex)\b/i;
const LOC_ENTRY = /<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/gi;

/**
 * The root element, or null when this is not a sitemap (commonly an origin
 * answering /sitemap.xml with its 200 HTML error page). Requires the closing
 * tag, so a truncated response is unparseable rather than silently short.
 */
export function sitemapRoot(xml: string): 'urlset' | 'sitemapindex' | null {
  const opened = SITEMAP_ROOT.exec(xml.replace(HTML_COMMENT, ' '));
  if (!opened) return null;
  const root = opened[1]!.toLowerCase() as 'urlset' | 'sitemapindex';
  return new RegExp(`</\\s*${root}\\s*>`, 'i').test(xml) ? root : null;
}

/** `<loc>` values in document order — page URLs in a urlset, child sitemaps in an index. */
export function locValues(xml: string): string[] {
  const values: string[] = [];
  LOC_ENTRY.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOC_ENTRY.exec(xml)) !== null) {
    const value = decodeEntities(match[1]!.trim());
    if (value !== '') values.push(value);
  }
  return values;
}

/**
 * Gzipped sitemaps are legal and unreadable here: either the content type said
 * so, or a `.gz` URL came back 200. A non-200 on a `.gz` URL is an ordinary
 * outage and is flagged as one.
 */
function isUnreadableSitemap(outcome: FetchOutcome): boolean {
  return outcome.binary === true || (outcome.ok && /\.gz(\?|$)/i.test(outcome.url));
}

// --- stored history ---------------------------------------------------------

type HygieneReading = {
  observed_on: string;
  observed_at: string;
  status: HygieneStatus;
  value_num: number | null;
  detail_json: string;
};

/**
 * Prior readings for one check, newest first, strictly before today. The window
 * is the last N readings, not N days: a night the cron did not run should make
 * the baseline older, not thinner. `healthyOnly` is load-bearing for the count
 * rules: a regression that persists must not become its own baseline and
 * resolve the flag describing it.
 */
async function priorReadings(
  env: IngestEnv,
  asset: string,
  check: ReadingCheckId,
  today: string,
  limit: number,
  healthyOnly = false,
): Promise<HygieneReading[]> {
  const rows = await env.STORE.read((tx) =>
    tx.query<HygieneReading>(
      `SELECT observed_on, observed_at, status, value_num, detail::text AS detail_json
         FROM noticeos.hygiene_checks
        WHERE asset_id = $1 AND check_id = $2 AND observed_on < $3::date
          AND (NOT $5::boolean OR (status = 'ok' AND value_num IS NOT NULL))
        ORDER BY observed_on DESC
        LIMIT $4`,
      [asset, check, today, limit, healthyOnly],
    ),
  );
  return rows.map((row) => ({ ...row, observed_at: javascriptInstant(row.observed_at) }));
}

/** A change an operator accepted by pressing "This was intended" on its alert. */
interface AcceptedChange extends IntendedChange {
  metric: string | null;
  /** The alert's inputs as last displayed: what was accepted. */
  inputs: Record<string, unknown>;
  acceptedAt: string;
  /** When the accepted state was last read. */
  observedAt: string;
}

/**
 * The changes an operator accepted under one rule, newest first, or only those
 * accepted after `since`. Only "This was intended" marks its audit record as
 * accepted: a Resolve and an alert that closed by itself accept nothing. A
 * caller lets newer readings supersede an acceptance. One made while the check
 * runs counts too, or the check would raise what was just accepted.
 */
async function readAcceptedChanges(
  tx: Transaction,
  asset: string,
  ruleId: string,
  since = '-infinity',
): Promise<AcceptedChange[]> {
  const rows = await tx.query<{ metric: string | null; inputs: string | null; accepted_at: string; observed_at: string }>(
    `SELECT f.metric, f.rule_inputs::text AS inputs, f.resolved_at AS accepted_at,
            coalesce((SELECT max(e.observed_at) FROM noticeos.flag_evidence e
                       WHERE e.workspace_id = f.workspace_id AND e.flag_id = f.flag_id),
                     f.fired_at) AS observed_at
       FROM noticeos.current_flags f
      WHERE f.asset_id = $1 AND f.rule_id = $2 AND f.resolved_at > $3::timestamptz
        AND EXISTS (SELECT 1 FROM noticeos.workspace_mutation_audit a
                     WHERE a.workspace_id = f.workspace_id AND a.asset_id = f.asset_id
                       AND a.event = 'flag.resolve' AND a.subject ->> 'accepted' = 'true'
                       AND a.subject ->> 'flagNumber' = f.flag_number::text)
      ORDER BY f.resolved_at DESC, f.flag_number DESC`,
    [asset, ruleId, since],
  );
  return rows.flatMap((row) => {
    const inputs = parseInputs(row.inputs) ?? {};
    const change = intendedChange(ruleId, inputs);
    return change === null ? [] : [{
      ...change,
      metric: row.metric,
      inputs,
      acceptedAt: javascriptInstant(row.accepted_at),
      observedAt: javascriptInstant(row.observed_at),
    }];
  });
}

function acceptedChanges(env: IngestEnv, asset: string, ruleId: string): Promise<AcceptedChange[]> {
  return env.STORE.read((tx) => readAcceptedChanges(tx, asset, ruleId));
}

/** The count a sitemap is compared with: the last healthy one, or the reduced
 * one an operator accepted since. */
async function sitemapBaseline(
  env: IngestEnv,
  asset: string,
  today: string,
): Promise<{ urls: number; observedOn: string } | null> {
  const [healthy] = await priorReadings(env, asset, 'sitemap', today, 1, true);
  const [accepted] = await acceptedChanges(env, asset, SITEMAP_RULE_ID);
  if (accepted && (!healthy || accepted.acceptedAt > healthy.observed_at)) {
    return { urls: accepted.inputs.urls as number, observedOn: accepted.observedAt.slice(0, 10) };
  }
  return typeof healthy?.value_num === 'number'
    ? { urls: healthy.value_num, observedOn: healthy.observed_on }
    : null;
}

/**
 * The word count a home page is compared with: the median of its healthy
 * readings. After an operator accepts a count only the readings since then
 * describe the page, and the accepted count stands in for those still to come,
 * so a page that has grown since is compared with its new length once most of
 * the readings agree. Null while there is too little to judge by.
 */
async function depthBaseline(
  env: IngestEnv,
  asset: string,
  today: string,
): Promise<{ words: number | null; readings: number; acceptedOn: string | null }> {
  const [history, [accepted]] = await Promise.all([
    priorReadings(env, asset, 'html-depth', today, DEPTH_BASELINE_WINDOW, true),
    acceptedChanges(env, asset, HTML_DEPTH_RULE_ID),
  ]);
  const values = history
    .filter((reading) => !accepted || reading.observed_at > accepted.acceptedAt)
    .map((reading) => reading.value_num)
    .filter((value): value is number => typeof value === 'number');
  if (values.length >= DEPTH_MIN_READINGS) {
    return { words: median(values), readings: values.length, acceptedOn: null };
  }
  if (!accepted) return { words: null, readings: values.length, acceptedOn: null };
  const acceptedWords = accepted.inputs.words as number;
  const stillToCome = Array<number>(DEPTH_MIN_READINGS - values.length).fill(acceptedWords);
  const words = median([...values, ...stillToCome]);
  return { words, readings: values.length, acceptedOn: words === acceptedWords ? accepted.acceptedAt.slice(0, 10) : null };
}

/** Upsert today's reading; a same-day re-run replaces it. */
export async function writeReading(
  env: IngestEnv,
  asset: string,
  check: ReadingCheckId,
  observedAt: string,
  status: HygieneStatus,
  valueNum: number | null,
  detail: unknown,
): Promise<void> {
  await env.STORE.write((tx) => writeReadingIn(tx, asset, check, observedAt, status, valueNum, detail));
}

/** `writeReading` inside a transaction the caller holds. */
export async function writeReadingIn(
  tx: Transaction,
  asset: string,
  check: ReadingCheckId,
  observedAt: string,
  status: HygieneStatus,
  valueNum: number | null,
  detail: unknown,
): Promise<void> {
  await tx.execute(
    `INSERT INTO noticeos.hygiene_checks
       (workspace_id, asset_id, check_id, observed_at, observed_on, status, value_num, detail)
     VALUES ($1, $2, $3, $4::timestamptz, $5::date, $6, $7, $8::json)
     ON CONFLICT (workspace_id, asset_id, check_id, observed_on) DO UPDATE SET
       observed_at = excluded.observed_at,
       status      = excluded.status,
       value_num   = excluded.value_num,
       detail      = excluded.detail`,
    [tx.workspaceId, asset, check, observedAt, observedAt.slice(0, 10), status, valueNum, JSON.stringify(detail ?? {})],
  );
}

// --- flags ------------------------------------------------------------------

/** The bookkeeping every hygiene flag carries on top of its check-specific inputs. */
interface HygieneFlagBookkeeping {
  rule: string;
  check: HygieneCheckId;
  /** Nights this condition has been observed since the flag opened — 1 on the first. */
  occurrences: number;
  /** Most recent observation; the row's `fired_at` stays the FIRST one. */
  lastObservedAt: string;
  evaluatedAt: string;
}

const hygieneCondition = (asset: string, ruleId: string, metric?: string | null): OngoingCondition => ({
  asset,
  ruleId,
  metric,
  runInstant: 'lastObservedAt' satisfies keyof HygieneFlagBookkeeping,
});

/**
 * File a hygiene flag as an ongoing condition observed once a night: the first
 * night inserts, every night after becomes the open alert's newest reading
 * (message, inputs and severity), because the cause can change between nights.
 * `fired_at` still dates the onset; `occurrences`/`lastObservedAt` carry how
 * long it has run. Served-layer guards file at `warn`; a home page that does not
 * answer files at `error`, and an open flag takes the severity of the check
 * that refreshes it.
 *
 * Nothing is raised for a change accepted since the run began: the operator
 * answered it while the check was reading the page.
 */
async function fireHygieneFlag(
  env: IngestEnv,
  asset: string,
  ruleId: string,
  check: HygieneCheckId,
  message: string,
  inputs: Record<string, unknown>,
  at: string,
  severity: 'warn' | 'error' = 'warn',
  flagMetric?: string | null,
): Promise<ConditionChange> {
  const change = intendedChange(ruleId, inputs);
  const stillUnanswered = async (tx: Transaction): Promise<boolean> => {
    // A press already on its way is waited for before asking.
    await holdOpenAlerts(tx, asset, ruleId, flagMetric);
    const accepted = await readAcceptedChanges(tx, asset, ruleId, at);
    return !accepted.some(({ shown, metric }) => shown === change!.shown && (flagMetric === undefined || metric === flagMetric));
  };
  return observeCondition(env, hygieneCondition(asset, ruleId, flagMetric), at, (prior) => {
    const bookkeeping: HygieneFlagBookkeeping = {
      rule: ruleId,
      check,
      occurrences: priorCount(prior, 'occurrences') + 1,
      lastObservedAt: at,
      evaluatedAt: at,
    };
    return { state: 'firing', severity, message, inputs: { ...bookkeeping, ...inputs }, metric: check };
  }, change === null ? undefined : stillUnanswered);
}

/**
 * A clean reading closes the open flag: the condition is a live property of the
 * served bytes, so once they are healthy the alert has no subject.
 */
async function resolveHygieneFlag(
  env: IngestEnv,
  asset: string,
  ruleId: string,
  at: string,
  flagMetric?: string | null,
): Promise<number> {
  return (await observeCondition(env, hygieneCondition(asset, ruleId, flagMetric), at, () => ({ state: 'clear' }))).resolved;
}

// --- the sweep --------------------------------------------------------------

export interface HygieneAsset {
  asset: string;
  domain: string;
}

export interface HygieneCheckOutcome {
  asset: string;
  check: HygieneCheckId;
  status: HygieneStatus;
  /** The stored `value_num` — word count, URL count, pages read, or null. */
  value: number | null;
  fired: number;
  refreshed: number;
  resolved: number;
  /** Set when the check itself threw; the reading is then not stored. */
  error?: string;
}

export interface HygieneRunResult {
  assets: number;
  checks: number;
  fired: number;
  refreshed: number;
  resolved: number;
  outcomes: HygieneCheckOutcome[];
  failed: { asset: string; check: HygieneCheckId; error: string }[];
  /** What the run's egress gate concluded, outside the `fired`/`resolved`
   * totals: those count alerts about properties, this one is about the OS. */
  egress: EgressRunOutcome;
}

export interface HygieneOptions {
  /** Override the eligible-asset query (tests inject their own properties). */
  assets?: HygieneAsset[];
  /** Override the outbound fetcher (tests stub the origin's responses). */
  fetchImpl?: typeof fetch;
  nowMs?: number;
  /** Override the run's egress gate (tests control the verdict TTL). */
  egress?: EgressGate;
  /** How long a failed home page waits for its confirming retry; default
   * {@link HOME_CONFIRM_WAIT_MS}. */
  confirmWaitMs?: number;
  /** Integrations register resolved store-first by dispatch; falls back to store or compiled default. */
  laneRegister?: LaneRegister;
}

/**
 * How long a home page whose GET failed waits before the one retry that
 * confirms it: a transient 5xx or a deploy is over within it, a site that is
 * really down still is. The run waits once, for every such site, after every
 * other site is read.
 */
export const HOME_CONFIRM_WAIT_MS = 45_000;

/** A home page whose first GET this run failed, owed its confirming retry. */
interface UnconfirmedHome {
  entry: HygieneAsset;
  firstTry: HomeFetch;
}

/** A first attempt can schedule a retry. A retry carries the first result. */
type HomeAttempt = { retryOwed: UnconfirmedHome[] } | { firstTry: HomeFetch };

/** An HTTP response on either host is evidence beyond a lost connection. */
function noHomeResponse(home: HomeFetch): boolean {
  return home.response.status === null && (!home.wwwTry || home.wwwTry.status === null);
}

/** Allow one missed hourly check, but never confirm a new loss from an old incident. */
const HOME_CONNECTION_WINDOW_MS = 2 * 60 * 60_000;

/**
 * Two attempts in the same run can share a network failure. Only the newest
 * reading can confirm it, including across midnight. Overlapping checks keep
 * the first timestamp so they neither confirm nor postpone the outage.
 */
async function pendingConnectionSince(
  env: IngestEnv,
  asset: string,
  url: string,
  at: string,
): Promise<string | null> {
  return env.STORE.read(async (tx) => {
    // An existing outage stays down until we actually read the page.
    if (await readOpenAlert(tx, asset, HOME_UNREACHABLE_RULE_ID)) return null;
    const [last] = await tx.query<{ url: string | null; since: string | null }>(
      `SELECT detail ->> 'url' AS url, detail ->> 'connection_pending_since' AS since
         FROM noticeos.hygiene_checks
        WHERE asset_id = $1 AND check_id = 'html-depth'
        ORDER BY observed_on DESC LIMIT 1`,
      [asset],
    );
    if (!last?.since || last.url !== url) return at;
    const elapsed = Date.parse(at) - Date.parse(last.since);
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > HOME_CONNECTION_WINDOW_MS) return at;
    return elapsed < UPTIME_FRESH_MS ? last.since : null;
  });
}

/** A timer, so the tests drive it with fake timers. */
function waitMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * After one wait, ask each home page whose first GET failed once more. Its
 * answer is the reading; a retry with no answer asks the egress gate as the
 * first GET would have.
 */
async function confirmHomeFailures(
  env: IngestEnv,
  unconfirmed: UnconfirmedHome[],
  fetchImpl: typeof fetch,
  gate: EgressGate,
  at: string,
  today: string,
  waitForMs: number,
): Promise<{ outcomes: HygieneCheckOutcome[]; failed: { asset: string; error: string }[] }> {
  const outcomes: HygieneCheckOutcome[] = [];
  const failed: { asset: string; error: string }[] = [];
  if (unconfirmed.length === 0) return { outcomes, failed };
  await waitMs(waitForMs);
  for (const { entry, firstTry } of unconfirmed) {
    try {
      const home = await fetchHome(fetchImpl, entry.domain);
      const outcome = await checkHtmlDepth(env, entry, home, gate, at, today, { firstTry });
      if (outcome) outcomes.push(outcome);
    } catch (error) {
      failed.push({ asset: entry.asset, error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
    }
  }
  return { outcomes, failed };
}

/**
 * Every property whose served layer this OS can check: it has a domain, it is
 * not retired, and it is not asset #0 (the cockpit has no crawl surface, and
 * including it would mean a permanent "no sitemap" warn). Pre-launch
 * properties are included: that is where a robots block sits unnoticed.
 */
export async function eligibleAssets(env: IngestEnv): Promise<HygieneAsset[]> {
  // The assets table's CHECK already refuses an empty domain.
  return env.STORE.read((tx) =>
    tx.query<{ asset: string; domain: string }>(
      `SELECT asset_id AS asset, domain
         FROM noticeos.assets
        WHERE domain IS NOT NULL
          AND status <> 'retired'
          AND NOT is_os
        ORDER BY asset_id COLLATE "C"`,
    ),
  );
}

/**
 * html-depth: fetch the home page, count words of visible text, and flag when
 * today's count has collapsed against the property's own trailing median. The
 * rule stays unarmed below {@link DEPTH_MIN_READINGS} prior readings.
 *
 * A failed home page records a NULL count and no depth flag. After the retry,
 * HTTP errors trigger {@link HOME_UNREACHABLE_RULE_ID} immediately. If neither
 * attempt received a response, wait for an independent check.
 */
async function checkHtmlDepth(
  env: IngestEnv,
  entry: HygieneAsset,
  home: HomeFetch,
  gate: EgressGate,
  at: string,
  today: string,
  attempt: HomeAttempt,
): Promise<HygieneCheckOutcome | null> {
  const { response, wwwTry } = home;
  const url = response.url;
  const firstTry = 'firstTry' in attempt ? attempt.firstTry : null;

  if (!response.ok) {
    const status: HygieneStatus = response.status === null ? 'unreachable' : 'error';
    // A 200 we declined to read (byte ceiling, undecodable content type) is
    // our limit, not the property's failure: record the reading, accuse nobody.
    const oursNotTheirs = response.status === 200;
    // A fetch with no status at all might be the OS's own uplink. Any status
    // skips the question: it proves the request got out.
    const egressDown = response.status === null && (await gate.isDown());
    if (!oursNotTheirs && !egressDown && 'retryOwed' in attempt) {
      attempt.retryOwed.push({ entry, firstTry: home });
      return null;
    }
    const pendingSince = !egressDown && firstTry && noHomeResponse(firstTry) && noHomeResponse(home)
      ? await pendingConnectionSince(env, entry.asset, url, at)
      : null;
    const detail = {
      url,
      http_status: response.status,
      error: response.error,
      ...(wwwTry ? { www_url: wwwTry.url, www_http_status: wwwTry.status, www_error: wwwTry.error } : {}),
      ...(oursNotTheirs ? { unsupported: true } : {}),
      ...(egressDown ? { egress_down: true } : {}),
      ...(pendingSince ? { connection_pending_since: pendingSince } : {}),
      ...(oursNotTheirs || egressDown ? {} : { failed_tries: 2 }),
    };
    await writeReading(env, entry.asset, 'html-depth', at, status, null, detail);
    if (oursNotTheirs || egressDown || pendingSince) {
      // No flag, and no retraction either: "we did not measure it" is never
      // grounds for withdrawing an alert we already made.
      if (egressDown) gate.recordUnmeasured(entry.asset);
      return { asset: entry.asset, check: 'html-depth', status, value: null, fired: 0, refreshed: 0, resolved: 0 };
    }

    const { fired, refreshed } = await fireHygieneFlag(
      env,
      entry.asset,
      HOME_UNREACHABLE_RULE_ID,
      'html-depth',
      wwwTry
        ? `home page unreachable at ${url} (${failureText(response)}) and at ${wwwTry.url} (${failureText(wwwTry)})`
        : status === 'unreachable'
          ? `home page unreachable at ${url} (${response.error ?? 'no response'})`
          : `home page did not serve: ${url} answered HTTP ${response.status}`,
      { ...detail, reading_status: status },
      at,
      'error',
    );
    return { asset: entry.asset, check: 'html-depth', status, value: null, fired, refreshed, resolved: 0 };
  }

  const words = countVisibleWords(response.body);
  const { words: baseline, readings, acceptedOn } = await depthBaseline(env, entry.asset, today);
  const armed = baseline !== null;
  const collapsed = baseline !== null && baseline > 0 && words <= baseline * DEPTH_COLLAPSE_RATIO;

  const detail = {
    url,
    served_host: home.host,
    http_status: response.status,
    bytes: response.bytes,
    words,
    baseline_median: baseline,
    baseline_readings: readings,
    ...(acceptedOn ? { baseline_accepted_on: acceptedOn } : {}),
    baseline_min_readings: DEPTH_MIN_READINGS,
    armed,
    // It answered the retry: up, with the one failed try on the record.
    ...(firstTry ? { failed_tries: 1, first_try_http_status: firstTry.response.status } : {}),
  };
  await writeReading(env, entry.asset, 'html-depth', at, collapsed ? 'warn' : 'ok', words, detail);

  // A body we counted proves reachability whatever the depth rule concludes and
  // whether or not it is armed, so this retraction is unconditional.
  const reachable = await resolveHygieneFlag(env, entry.asset, HOME_UNREACHABLE_RULE_ID, at);

  if (!collapsed) {
    // Only an armed, healthy reading retracts an open flag: while unarmed we
    // have not judged the page.
    const resolved = armed ? await resolveHygieneFlag(env, entry.asset, HTML_DEPTH_RULE_ID, at) : 0;
    return {
      asset: entry.asset,
      check: 'html-depth',
      status: 'ok',
      value: words,
      fired: 0,
      refreshed: 0,
      resolved: resolved + reachable,
    };
  }

  const { fired, refreshed } = await fireHygieneFlag(
    env,
    entry.asset,
    HTML_DEPTH_RULE_ID,
    'html-depth',
    // Values only: the Tower draws the headline and evidence rows from the inputs.
    `home page HTML fell to ${words} words (median ${baseline!})`,
    { ...detail, threshold_ratio: DEPTH_COLLAPSE_RATIO },
    at,
  );
  return {
    asset: entry.asset,
    check: 'html-depth',
    status: 'warn',
    value: words,
    fired,
    refreshed,
    resolved: reachable,
  };
}

/** How far back the security-headers check looks for the last reading it judged. */
const SECURITY_HEADERS_LOOKBACK = 14;

/** The header map a stored reading carries, or null when that night judged nothing. */
function storedHeaderMap(detailJson: string): Partial<Record<SecurityHeader, string | null>> | null {
  try {
    const detail = JSON.parse(detailJson) as { headers?: unknown };
    const headers = detail.headers;
    return headers !== null && typeof headers === 'object' && !Array.isArray(headers)
      ? (headers as Partial<Record<SecurityHeader, string | null>>)
      : null;
  } catch {
    return null;
  }
}

/**
 * security-headers: which of {@link SECURITY_HEADERS} the home page sends, read
 * from the response the depth check already fetched, so it costs no request.
 * Only a 200 is judged: an error page's headers are a CDN's or a framework's,
 * not the site's.
 *
 * {@link SECURITY_HEADERS_RULE_ID} fires on a regression only: a header the
 * last judged reading had and tonight's lacks. As in the robots check, the
 * transition is measured against the last judged reading and continuation
 * against the open flag, so a header still missing on night three keeps the
 * flag open, and the flag resolves once every header it names is back.
 */
async function checkSecurityHeaders(
  env: IngestEnv,
  entry: HygieneAsset,
  home: HomeFetch,
  gate: EgressGate,
  at: string,
  today: string,
): Promise<HygieneCheckOutcome> {
  const { response } = home;
  const quiet = (status: HygieneStatus): HygieneCheckOutcome => ({
    asset: entry.asset, check: 'security-headers', status, value: null, fired: 0, refreshed: 0, resolved: 0,
  });

  if (response.status !== 200 || response.securityHeaders === null) {
    // No judged reading: no flag, and no retraction either.
    const egressDown = response.status === null && (await gate.isDown());
    if (egressDown) gate.recordUnmeasured(entry.asset);
    const status: HygieneStatus = response.status === null ? 'unreachable' : 'error';
    await writeReading(env, entry.asset, 'security-headers', at, status, null, {
      url: response.url,
      http_status: response.status,
      ...(response.error !== undefined ? { error: response.error } : {}),
      ...(egressDown ? { egress_down: true } : {}),
    });
    return quiet(status);
  }

  const headers = response.securityHeaders;
  const present = SECURITY_HEADERS.filter((name) => headers[name] !== null);
  const history = await priorReadings(env, entry.asset, 'security-headers', today, SECURITY_HEADERS_LOOKBACK);
  const previous = history
    .map((reading) => ({
      observedOn: reading.observed_on,
      observedAt: reading.observed_at,
      headers: storedHeaderMap(reading.detail_json),
    }))
    .find((reading): reading is {
      observedOn: string;
      observedAt: string;
      headers: Partial<Record<SecurityHeader, string | null>>;
    } =>
      reading.headers !== null) ?? null;

  const openInputs = await readCondition(env, { asset: entry.asset, ruleId: SECURITY_HEADERS_RULE_ID });
  const alreadyMissing = Array.isArray(openInputs?.missing_headers)
    ? (openInputs.missing_headers as unknown[]).filter(
        (name): name is SecurityHeader => typeof name === 'string' && (SECURITY_HEADERS as readonly string[]).includes(name),
      )
    : [];
  // Usually the reading before this one already lacks an accepted header. It
  // does not when the check runs again on the day the change was accepted.
  const [accepted] = await acceptedChanges(env, entry.asset, SECURITY_HEADERS_RULE_ID);
  const acceptedMissing = accepted && previous && accepted.acceptedAt > previous.observedAt
    ? (accepted.inputs.missing_headers as unknown[])
    : [];
  const newlyMissing = previous === null
    ? []
    : SECURITY_HEADERS.filter((name) =>
        typeof previous.headers[name] === 'string' && headers[name] === null && !acceptedMissing.includes(name));
  const stillMissing = alreadyMissing.filter((name) => headers[name] === null && !acceptedMissing.includes(name));
  const missing = SECURITY_HEADERS.filter((name) => newlyMissing.includes(name) || stillMissing.includes(name));
  const regression = missing.length > 0;

  const detail = {
    url: response.url,
    served_host: home.host,
    http_status: response.status,
    headers,
    present: present.length,
    of: SECURITY_HEADERS.length,
    ...(regression ? { missing_headers: missing } : {}),
  };
  const status: HygieneStatus = regression ? 'warn' : 'ok';
  await writeReading(env, entry.asset, 'security-headers', at, status, present.length, detail);

  if (!regression) {
    const resolved = await resolveHygieneFlag(env, entry.asset, SECURITY_HEADERS_RULE_ID, at);
    return { asset: entry.asset, check: 'security-headers', status, value: present.length, fired: 0, refreshed: 0, resolved };
  }
  const { fired, refreshed } = await fireHygieneFlag(
    env,
    entry.asset,
    SECURITY_HEADERS_RULE_ID,
    'security-headers',
    `home page stopped sending ${missing.join(', ')}`,
    {
      ...detail,
      previous_headers: previous?.headers ?? null,
      previous_observed_on: previous?.observedOn ?? null,
    },
    at,
  );
  return { asset: entry.asset, check: 'security-headers', status, value: present.length, fired, refreshed, resolved: 0 };
}

/** One sampled page's directive reading, as the check stores and re-reads it. */
interface PageReading {
  url: string;
  http_status: number | null;
  /** Every directive found, agent-qualified — the evidence, not just the verdict. */
  directives: string[];
  /** The subset that closes the page. Empty is the only thing that means "clean". */
  blocking: string[];
  /** `meta-robots`, `x-robots-tag`, or both. */
  sources: string[];
  /** False when there was nothing to read: UNKNOWN, which is never clean. */
  read: boolean;
  /** True when the server answered 200 but NoticeOS stopped reading (binary or over byte ceiling). */
  oursNotTheirs?: boolean;
  /** True when `<meta name="robots">` or `X-Robots-Tag` carries `noindex` or `none`. */
  noindex?: boolean;
  /** Null when parsing stopped before the presence of a loader could be determined. */
  adScriptPresent?: boolean | null;
  error?: string;
  /** The structural facts from the same bytes. Present only when the page was
   * read: a page we could not fetch has no structure, as opposed to none. */
  structure?: PageStructure;
  /** The structural faults, if any. Empty means clean; absent means unread. */
  faults?: string[];
}

function hasNoindexDirective(parsed: PageDirectives): boolean {
  const blocks = (directives: string[]) => directives.includes('noindex') || directives.includes('none');
  return blocks(parsed.all) || Object.values(parsed.byAgent).some(blocks);
}

/** Fetch one page and resolve its directives. Never throws. */
async function readPage(fetchImpl: typeof fetch, url: string): Promise<PageReading> {
  const response = await fetchDoc(fetchImpl, url, 'text/html');
  if (!response.ok) {
    const oursNotTheirs = response.status === 200;
    return {
      url,
      http_status: response.status,
      directives: [],
      blocking: [],
      sources: [],
      read: false,
      ...(oursNotTheirs ? { oursNotTheirs: true } : {}),
      ...(response.error !== undefined ? { error: response.error } : {}),
    };
  }
  const parsed = parsePageDirectives(response.body, response.xRobotsTag);
  const agentScoped = Object.entries(parsed.byAgent).flatMap(([agent, directives]) =>
    directives.map((directive) => `${agent}:${directive}`),
  );
  // The structural parse and ad-script check ride the fetch the directive check already paid for.
  const structure = parsePageStructure(response.body, url);
  return {
    url,
    http_status: response.status,
    directives: [...parsed.all, ...agentScoped].sort(),
    blocking: blockingDirectives(parsed),
    sources: parsed.sources,
    read: true,
    noindex: hasNoindexDirective(parsed),
    adScriptPresent: hasAdScript(response.body, url),
    structure,
    faults: structureFaults(structure),
  };
}

/** Read the night's pages, a few at a time: a customer-mode run has 90 seconds
 * for all of a site's checks. */
async function readPages(fetchImpl: typeof fetch, urls: string[]): Promise<PageReading[]> {
  const readings: PageReading[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: PAGE_READS_AT_ONCE }, async () => {
    for (let i = next++; i < urls.length; i = next++) readings[i] = await readPage(fetchImpl, urls[i]!);
  }));
  return readings;
}

/**
 * robots-ai-access: the site-level `robots.txt`, and `<meta name="robots">` /
 * `X-Robots-Tag` on a stable sample of real pages. Two rule ids, one reading.
 *
 * Only transitions flag, and only in the bad direction: the first reading of a
 * URL or a robots.txt establishes the map and can never fire. The transition is
 * measured against last night's reading while continuation is measured against
 * the open flag, or night three of a block would look like night one of health
 * and the guard would resolve its own alert. The page half is a sample and says
 * so: it never claims the property is clean.
 */
async function checkRobotsAiAccess(
  env: IngestEnv,
  entry: HygieneAsset,
  robots: FetchOutcome,
  roster: PageRoster,
  selection: PageSelection,
  sample: PageSample,
  fetchImpl: typeof fetch,
  gate: EgressGate,
  at: string,
  today: string,
): Promise<HygieneCheckOutcome> {
  const [previous] = await priorReadings(env, entry.asset, 'robots-ai-access', today, 1);
  let previousDetail: {
    present?: boolean;
    bots?: Record<string, boolean>;
    hash?: string;
    pages?: PageReading[];
  } = {};
  if (previous) {
    try {
      previousDetail = JSON.parse(previous.detail_json) as typeof previousDetail;
    } catch {
      previousDetail = {};
    }
  }

  const present = robots.ok;
  // "robots.txt is no longer served" is this lane's loudest claim: an absence
  // proves nothing when the request never left the house.
  const egressDown = !present && robots.status === null && (await gate.isDown());
  const bots = present ? resolveWatchedBots(parseRobotsGroups(robots.body)) : {};
  const hash = present ? await sha256Hex(robots.body) : null;

  const pages = await readPages(fetchImpl, selection.urls);
  // Hand the fetched documents on: `page-structure` asks a second question of
  // these exact bytes.
  sample.pages = pages;
  sample.source = selection.source;
  sample.egressDown = egressDown;
  const pagesAvailable =
    selection.source === 'ga4' || selection.source === 'gsc' ? selection.availableCount : roster.urls.length;
  const detail = {
    url: robots.url,
    http_status: robots.status,
    present,
    hash,
    bots,
    pages,
    pages_sampled: pages.length,
    pages_available: pagesAvailable,
    pages_source: selection.source,
    ...(robots.error !== undefined ? { error: robots.error } : {}),
    ...(egressDown ? { egress_down: true } : {}),
  };

  // --- site level ---
  const openInputs = await readCondition(env, { asset: entry.asset, ruleId: ROBOTS_AI_RULE_ID });
  const alreadyFlaggedLost = Array.isArray(openInputs?.lost_bots)
    ? (openInputs.lost_bots as unknown[]).filter((bot): bot is string => typeof bot === 'string')
    : [];

  // Newly lost tonight …
  const newlyLost = present
    ? WATCHED_BOTS.filter((bot) => previousDetail.bots?.[bot] === true && bots[bot] === false)
    : [];
  // … plus anything the open flag already named that is STILL blocked.
  const stillLost = present ? alreadyFlaggedLost.filter((bot) => bots[bot] === false) : [];
  const lost = [...new Set([...newlyLost, ...stillLost])];
  const vanished = !present && (previousDetail.present === true || openInputs?.robots_vanished === true);
  // Under an OS egress outage neither half measured anything: no regression may
  // be declared, and none withdrawn. Forcing both verdicts false is enough, since
  // the retract branches need a served file or a page we read.
  const regression = !egressDown && (vanished || lost.length > 0);

  // --- page level ---
  const previousPages = new Map((previousDetail.pages ?? []).map((page) => [page.url, page]));
  const tonightPages = new Map(pages.map((page) => [page.url, page]));
  const openPageInputs = await readCondition(env, { asset: entry.asset, ruleId: PAGE_DIRECTIVES_RULE_ID });
  const alreadyBlocked = Array.isArray(openPageInputs?.blocked_urls)
    ? (openPageInputs.blocked_urls as unknown[]).filter((url): url is string => typeof url === 'string')
    : [];

  const newlyBlocked = pages
    .filter((page) => {
      if (!page.read || page.blocking.length === 0) return false;
      const before = previousPages.get(page.url);
      return before?.read === true && before.blocking.length === 0;
    })
    .map((page) => page.url);
  // A URL the open flag named is retracted only by proof that it is clean now;
  // not re-reading it is "we did not measure it".
  const unretracted = alreadyBlocked.filter((url) => {
    const tonight = tonightPages.get(url);
    return !(tonight?.read === true && tonight.blocking.length === 0);
  });
  const named = [...new Set([...newlyBlocked, ...unretracted])];
  const accepted = await acceptedAsClosed(env, entry.asset, egressDown ? [] : named, at);
  const blockedUrls = named.filter((url) => !accepted.has(url));
  const pageRegression = !egressDown && blockedUrls.length > 0;

  if (egressDown) gate.recordUnmeasured(entry.asset);

  const status: HygieneStatus =
    regression || pageRegression
      ? 'warn'
      : present
        ? 'ok'
        : robots.status === null
          ? 'unreachable'
          : 'error';
  await writeReading(env, entry.asset, 'robots-ai-access', at, status, null, {
    ...detail,
    ...(regression ? { lost_bots: lost, robots_vanished: vanished } : {}),
    ...(pageRegression ? { blocked_urls: blockedUrls } : {}),
  });

  let fired = 0;
  let refreshed = 0;
  let resolved = 0;

  if (regression) {
    // A headline with its values; the bots and the previous file's date ride in
    // the inputs.
    const message = vanished
      ? `robots.txt no longer served (${robots.error ?? `HTTP ${robots.status}`}) · allowed ` +
        `${Object.values(previousDetail.bots ?? {}).filter(Boolean).length} of ${WATCHED_BOTS.length} AI crawlers`
      : `AI crawler access lost: ${lost.join(', ')} newly disallowed by robots.txt`;

    const write = await fireHygieneFlag(
      env,
      entry.asset,
      ROBOTS_AI_RULE_ID,
      'robots-ai-access',
      message,
      {
        ...detail,
        lost_bots: lost,
        robots_vanished: vanished,
        previous_bots: previousDetail.bots ?? null,
        previous_hash: previousDetail.hash ?? null,
        previous_observed_on: previous?.observed_on ?? null,
      },
      at,
    );
    fired += write.fired;
    refreshed += write.refreshed;
  } else if (present) {
    // A first-ever reading of an already-blocking robots.txt fires nothing and
    // resolves nothing; an absent robots.txt never retracts anything.
    resolved += await resolveHygieneFlag(env, entry.asset, ROBOTS_AI_RULE_ID, at);
  }

  if (pageRegression) {
    // The count as the headline; each URL and its directives are in the inputs.
    const write = await fireHygieneFlag(
      env,
      entry.asset,
      PAGE_DIRECTIVES_RULE_ID,
      'robots-ai-access',
      `crawler directives closed ${blockedUrls.length} of ${pages.length} sampled pages`,
      { ...detail, blocked_urls: blockedUrls, previous_observed_on: previous?.observed_on ?? null },
      at,
    );
    fired += write.fired;
    refreshed += write.refreshed;
  } else if (pages.some((page) => page.read)) {
    resolved += await resolveHygieneFlag(env, entry.asset, PAGE_DIRECTIVES_RULE_ID, at);
  }

  return { asset: entry.asset, check: 'robots-ai-access', status, value: null, fired, refreshed, resolved };
}

interface SitemapCount {
  /** URLs counted, or null when the count would be an undercount of unknown size. */
  urls: number | null;
  root: 'urlset' | 'sitemapindex';
  children_found: number;
  children_fetched: number;
  children_capped: boolean;
  children_failed: string[];
  /** Every page URL this traversal saw — the roster the directive check samples. */
  pageUrls: string[];
  /** The files past the cap, which it left unread. */
  unread: string[];
}

/** Count a fetched sitemap, following one level of <sitemapindex> under the cap. */
async function countSitemapUrls(
  fetchImpl: typeof fetch,
  body: string,
  root: 'urlset' | 'sitemapindex',
): Promise<SitemapCount> {
  const entries = locValues(body);
  if (root === 'urlset') {
    return {
      urls: entries.length,
      root,
      children_found: 0,
      children_fetched: 0,
      children_capped: false,
      children_failed: [],
      pageUrls: entries,
      unread: [],
    };
  }

  const children = entries.slice(0, SITEMAP_INDEX_CHILD_CAP);
  const failed: string[] = [];
  const pageUrls: string[] = [];
  let total = 0;
  for (const child of children) {
    const response = await fetchDoc(fetchImpl, child, 'application/xml');
    if (!response.ok || sitemapRoot(response.body) === null) {
      failed.push(child);
      continue;
    }
    const locs = locValues(response.body);
    total += locs.length;
    pageUrls.push(...locs);
  }
  return {
    pageUrls,
    unread: entries.slice(SITEMAP_INDEX_CHILD_CAP),
    // A child we could not read makes the total an undercount, which is exactly
    // the shape of a collapse: report no number rather than accuse the property.
    urls: failed.length > 0 ? null : total,
    root,
    children_found: entries.length,
    children_fetched: children.length - failed.length,
    children_capped: entries.length > SITEMAP_INDEX_CHILD_CAP,
    children_failed: failed,
  };
}

/**
 * sitemap: resolve it (robots.txt `Sitemap:` lines first, else /sitemap.xml),
 * fetch it, prove it parses, count its URLs, and flag an outage, an unparseable
 * body, or a count at or under half the previous healthy reading when that
 * reading held at least {@link SITEMAP_MIN_PREV_URLS} URLs.
 *
 * Also the roster supplier: it fills `roster` on its way past and runs first for
 * that reason. A failed sitemap leaves the roster empty, which the directive
 * check records as "sampled nothing", never "nothing is wrong".
 */
async function checkSitemap(
  env: IngestEnv,
  entry: HygieneAsset,
  host: string,
  robots: FetchOutcome,
  roster: PageRoster,
  fetchImpl: typeof fetch,
  gate: EgressGate,
  at: string,
  today: string,
): Promise<HygieneCheckOutcome> {
  const declared = robots.ok ? sitemapUrlsFromRobots(robots.body) : [];
  const url = declared[0] ?? `https://${host}/sitemap.xml`;
  const source = declared.length > 0 ? 'robots.txt' : 'convention';
  const response = await fetchDoc(fetchImpl, url, 'application/xml');

  const base = {
    url,
    source,
    declared_in_robots: declared,
    http_status: response.status,
  };

  const fail = async (
    status: HygieneStatus,
    reason: string,
    message: string,
    detail: Record<string, unknown>,
  ): Promise<HygieneCheckOutcome> => {
    await writeReading(env, entry.asset, 'sitemap', at, status, null, { ...base, ...detail, reason });
    const { fired, refreshed } = await fireHygieneFlag(
      env,
      entry.asset,
      SITEMAP_RULE_ID,
      'sitemap',
      message,
      { ...base, ...detail, reason },
      at,
    );
    return { asset: entry.asset, check: 'sitemap', status, value: null, fired, refreshed, resolved: 0 };
  };

  // A gzipped sitemap is legal and unreadable here: record the gap, do not
  // flag. Checked before the transport failure below because it is ours.
  if (isUnreadableSitemap(response)) {
    await writeReading(env, entry.asset, 'sitemap', at, 'error', null, {
      ...base,
      reason: 'unsupported-encoding',
      unsupported: true,
      content_type: response.contentType,
    });
    return { asset: entry.asset, check: 'sitemap', status: 'error', value: null, fired: 0, refreshed: 0, resolved: 0 };
  }

  if (!response.ok) {
    const status: HygieneStatus = response.status === null ? 'unreachable' : 'error';
    // Only a statusless fetch is ambiguous: a 404 sitemap is still a 404 sitemap.
    if (response.status === null && (await gate.isDown())) {
      await writeReading(env, entry.asset, 'sitemap', at, status, null, {
        ...base,
        reason: 'unreachable',
        error: response.error ?? null,
        egress_down: true,
      });
      gate.recordUnmeasured(entry.asset);
      return { asset: entry.asset, check: 'sitemap', status, value: null, fired: 0, refreshed: 0, resolved: 0 };
    }
    return fail(
      status,
      'unreachable',
      `sitemap unreachable at ${url} (${response.error ?? `HTTP ${response.status}`})`,
      { error: response.error ?? null },
    );
  }

  const root = sitemapRoot(response.body);
  if (root === null) {
    return fail('error', 'unparseable', `sitemap at ${url} is not parseable XML (no <urlset>/<sitemapindex> root)`, {
      bytes: response.bytes,
      content_type: response.contentType,
    });
  }

  // `pageUrls` and `unread` are the roster and never the reading: detail_json
  // must not carry a copy of a 4,000-page sitemap.
  const { pageUrls, unread, ...counted } = await countSitemapUrls(fetchImpl, response.body, root);
  roster.urls = pageUrls;
  roster.unread = unread;
  roster.source = 'sitemap';
  roster.failed = counted.urls === null;

  if (counted.urls === null) {
    // Not egress-gated: the parent fetch succeeded moments ago, which is proof
    // the OS could reach this origin.
    return fail(
      'error',
      'child-unreachable',
      `${counted.children_failed.length} child sitemaps unreadable (first: ${counted.children_failed[0]})`,
      { ...counted },
    );
  }

  // A standing collapse cannot normalize itself. Only recovery or an explicit
  // operator resolution changes the count subsequent checks compare against.
  const previous = await sitemapBaseline(env, entry.asset, today);
  const previousCount = previous?.urls ?? null;
  const comparable = previousCount !== null && previousCount >= SITEMAP_MIN_PREV_URLS;
  const collapsed = comparable && counted.urls <= previousCount * SITEMAP_COLLAPSE_RATIO;

  const detail = {
    ...base,
    ...counted,
    previous_urls: previousCount,
    previous_observed_on: previous?.observedOn ?? null,
    min_previous_urls: SITEMAP_MIN_PREV_URLS,
  };
  await writeReading(env, entry.asset, 'sitemap', at, collapsed ? 'warn' : 'ok', counted.urls, detail);

  if (!collapsed) {
    const resolved = await resolveHygieneFlag(env, entry.asset, SITEMAP_RULE_ID, at);
    return { asset: entry.asset, check: 'sitemap', status: 'ok', value: counted.urls, fired: 0, refreshed: 0, resolved };
  }

  const { fired, refreshed } = await fireHygieneFlag(
    env,
    entry.asset,
    SITEMAP_RULE_ID,
    'sitemap',
    `sitemap URL count collapsed: ${counted.urls} URLs vs ${previousCount} on ${previous?.observedOn}`,
    { ...detail, threshold_ratio: SITEMAP_COLLAPSE_RATIO, reason: 'count-collapse' },
    at,
  );
  return { asset: entry.asset, check: 'sitemap', status: 'warn', value: counted.urls, fired, refreshed, resolved: 0 };
}

/**
 * The property's real pages, as one check hands them to another: `checkSitemap`
 * fills it, `checkRobotsAiAccess` samples from it. `source` is `'none'` when the
 * sitemap never produced one, which differs from an empty property.
 */
interface PageRoster {
  urls: string[];
  source: 'sitemap' | 'none';
  /** Sitemap files that were not asked for, because there are so many. */
  unread: string[];
  /** A sitemap file could not be read, so a page missing from `urls` may be in it. */
  failed: boolean;
  /** When the search of the `unread` files ends, as a clock time. */
  searchEndsAt: number;
}

/** Which of these paths the sitemap lists, and whether that is all of them:
 * false when a file that could list the rest was not read. */
async function listedInSitemap(
  fetchImpl: typeof fetch,
  roster: PageRoster,
  paths: ReadonlySet<string>,
): Promise<{ listed: Set<string>; complete: boolean }> {
  const listed = new Set<string>();
  const look = (urls: string[]) => {
    for (const url of urls) {
      const path = listedPath(url);
      if (paths.has(path)) listed.add(path);
    }
  };
  look(roster.urls);
  for (const [i, file] of roster.unread.entries()) {
    if (listed.size === paths.size) break;
    const left = roster.searchEndsAt - Date.now();
    if (i >= SITEMAP_SEARCH_FILE_CAP || left <= 0) return { listed, complete: false };
    const response = await fetchDoc(fetchImpl, file, 'application/xml', Math.min(REQUEST_TIMEOUT_MS, left));
    // One failure ends the search: a host that stopped answering would cost the
    // full wait for every file left.
    if (!response.ok || sitemapRoot(response.body) === null) return { listed, complete: false };
    look(locValues(response.body));
  }
  return { listed, complete: roster.source === 'sitemap' && !roster.failed };
}

type PageSelectionSource = 'ga4' | 'gsc' | 'sitemap' | 'none';

interface PageSelection {
  urls: string[];
  source: PageSelectionSource;
  availableCount: number;
  pageSessions28d: Map<string, number>;
  assetTotalSessions28d: number;
  /** Visits from Google search by page, when the sample was chosen by them. */
  searchClicks28d?: ReadonlyMap<string, number>;
  /** How many of `urls` were added only because an alert names them. */
  recheckCount?: number;
}

/** The inputs of each open page-check alert, by the page's path. */
type OpenPageAlerts = ReadonlyMap<string, ConditionInputs>;

/**
 * The page sample, handed from the check that fetched it to the check that asks
 * a second question of it, so a served page is fetched once per night and two
 * answers cannot disagree about a page that changed between them.
 */
interface PageSample {
  pages: PageReading[];
  /** Carried so the second check records where the tested pages came from. */
  source: PageSelectionSource;
  /** The OS itself could not get out: nothing may be declared or withdrawn. */
  egressDown: boolean;
}

function normalizeAssetPageUrl(raw: string, domain: string, host: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '(not set)' || trimmed === '(entrance)' || trimmed === '(other)') {
    return null;
  }
  const bareDomain = domain.toLowerCase();
  const activeHost = host.toLowerCase();
  let parsed: URL;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      parsed = new URL(trimmed);
    } else if (trimmed.startsWith('/')) {
      if (trimmed.startsWith('//')) return null;
      parsed = new URL(trimmed, `https://${host}`);
    } else if (
      trimmed.toLowerCase() === bareDomain ||
      trimmed.toLowerCase().startsWith(`${bareDomain}/`) ||
      trimmed.toLowerCase() === `www.${bareDomain}` ||
      trimmed.toLowerCase().startsWith(`www.${bareDomain}/`) ||
      trimmed.toLowerCase() === activeHost ||
      trimmed.toLowerCase().startsWith(`${activeHost}/`)
    ) {
      parsed = new URL(`https://${trimmed}`);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== activeHost && hostname !== bareDomain && hostname !== `www.${bareDomain}`) {
    return null;
  }
  return `https://${host}${parsed.pathname}${parsed.search}`;
}

async function readArchivedDays(
  env: IngestEnv,
  asset: string,
  from: string,
  to: string,
  integration: 'ga4' | 'gsc',
  report: string,
): Promise<unknown[]> {
  let hasSignalsBucket = false;
  try {
    hasSignalsBucket = Boolean(env.RAW_SIGNALS);
  } catch {
    // Restricted capabilities (e.g., synthetic demo store proxy) expose STORE only.
    hasSignalsBucket = false;
  }
  if (!hasSignalsBucket) return [];
  const manifest = await readPanelManifest(env, asset, { from, to, integration, report });
  const days = manifest.slice(-TRAFFIC_LOOKBACK_DAYS);
  if (days.length === 0) return [];
  const documents: unknown[] = [];
  let unreadable = 0;
  for (let i = 0; i < days.length; i += PANEL_READ_BATCH_SIZE) {
    const batch = days.slice(i, i + PANEL_READ_BATCH_SIZE);
    // A damaged file fails while it is unpacked or parsed. The other days still
    // say which pages people use, so one bad file does not stop the check.
    const loaded = await Promise.allSettled(batch.map(async (day) => {
      const raw = await readPanelObject(env, day.objectKey);
      return raw === null ? null : (JSON.parse(raw) as unknown);
    }));
    for (const day of loaded) {
      if (day.status === 'rejected') unreadable += 1;
      else if (day.value !== null) documents.push(day.value);
    }
  }
  if (unreadable > 0) {
    console.warn(JSON.stringify({ event: 'hygiene_archive_unreadable', asset, integration, report, files: unreadable }));
  }
  return documents;
}

function accumulateGa4LandingSessions(
  documents: unknown[],
  domain: string,
  host: string,
): { sessionsByUrl: Map<string, number>; totalSessions: number } {
  const sessionsByUrl = new Map<string, number>();
  let totalSessions = 0;
  for (const doc of documents) {
    const envelope = asRecord(doc);
    if (!envelope) continue;
    for (const pageItem of arrayField(envelope, 'pages')) {
      const response = asRecord(asRecord(pageItem)?.response);
      if (!response) continue;
      const dimHeaders = arrayField(response, 'dimensionHeaders');
      const metricHeaders = arrayField(response, 'metricHeaders');
      const dimIdx = Math.max(
        0,
        dimHeaders.findIndex((h) => stringField(asRecord(h) ?? {}, 'name') === 'landingPage'),
      );
      const sessIdx = Math.max(
        0,
        metricHeaders.findIndex((h) => stringField(asRecord(h) ?? {}, 'name') === 'sessions'),
      );
      for (const rowItem of arrayField(response, 'rows')) {
        const row = asRecord(rowItem);
        if (!row) continue;
        const dimValues = arrayField(row, 'dimensionValues');
        const metricValues = arrayField(row, 'metricValues');
        const rawPage = stringField(asRecord(dimValues[dimIdx]) ?? {}, 'value');
        const sessions = Number(stringField(asRecord(metricValues[sessIdx]) ?? {}, 'value'));
        if (!rawPage || !Number.isFinite(sessions) || sessions <= 0) continue;
        totalSessions += sessions;
        const url = normalizeAssetPageUrl(rawPage, domain, host);
        if (url) {
          sessionsByUrl.set(url, (sessionsByUrl.get(url) ?? 0) + sessions);
        }
      }
    }
  }
  return { sessionsByUrl, totalSessions };
}

function accumulateGscPageClicks(
  documents: unknown[],
  domain: string,
  host: string,
): Map<string, number> {
  const clicksByUrl = new Map<string, number>();
  for (const doc of documents) {
    const envelope = asRecord(doc);
    if (!envelope) continue;
    for (const pageItem of arrayField(envelope, 'pages')) {
      const response = asRecord(asRecord(pageItem)?.response);
      if (!response) continue;
      for (const rowItem of arrayField(response, 'rows')) {
        const row = asRecord(rowItem);
        if (!row) continue;
        const keys = arrayField(row, 'keys');
        const rawUrl = typeof keys[0] === 'string' ? keys[0] : '';
        const clicks = Number(row.clicks);
        if (!rawUrl || !Number.isFinite(clicks) || clicks <= 0) continue;
        const url = normalizeAssetPageUrl(rawUrl, domain, host);
        if (url) {
          clicksByUrl.set(url, (clicksByUrl.get(url) ?? 0) + clicks);
        }
      }
    }
  }
  return clicksByUrl;
}

function topUrlsByScore(scores: Map<string, number>, limit: number): string[] {
  return [...scores.entries()]
    .sort((a, b) => (b[1] === a[1] ? (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : b[1] - a[1]))
    .slice(0, limit)
    .map(([url]) => url);
}

/** Each page's visits from Google search over the lookback, from the archive. */
async function readSearchClicks(
  env: IngestEnv,
  entry: HygieneAsset,
  host: string,
  today: string,
): Promise<Map<string, number>> {
  const from = shiftUtcDay(today, -TRAFFIC_LOOKBACK_DAYS);
  return accumulateGscPageClicks(await readArchivedDays(env, entry.asset, from, today, 'gsc', 'page'), entry.domain, host);
}

async function selectPagesToCheck(
  env: IngestEnv,
  entry: HygieneAsset,
  host: string,
  roster: PageRoster,
  today: string,
): Promise<PageSelection> {
  const from = shiftUtcDay(today, -TRAFFIC_LOOKBACK_DAYS);
  const ga4Docs = await readArchivedDays(env, entry.asset, from, today, 'ga4', 'landing-pages');
  if (ga4Docs.length > 0) {
    const { sessionsByUrl, totalSessions } = accumulateGa4LandingSessions(ga4Docs, entry.domain, host);
    const urls = topUrlsByScore(sessionsByUrl, TOP_PAGE_SAMPLE_SIZE);
    if (urls.length > 0) {
      return {
        urls,
        source: 'ga4',
        availableCount: sessionsByUrl.size,
        pageSessions28d: sessionsByUrl,
        assetTotalSessions28d: totalSessions,
      };
    }
  }

  const clicksByUrl = await readSearchClicks(env, entry, host, today);
  if (clicksByUrl.size > 0) {
    return {
      urls: topUrlsByScore(clicksByUrl, TOP_PAGE_SAMPLE_SIZE),
      source: 'gsc',
      availableCount: clicksByUrl.size,
      pageSessions28d: new Map(),
      assetTotalSessions28d: 0,
      searchClicks28d: clicksByUrl,
    };
  }

  return {
    urls: stableSample(roster.urls, PAGE_SAMPLE_SIZE),
    source: roster.source,
    availableCount: roster.urls.length,
    pageSessions28d: new Map(),
    assetTotalSessions28d: 0,
  };
}

async function openPageAlerts(env: IngestEnv, asset: string): Promise<OpenPageAlerts> {
  const rows = await env.STORE.read((tx) =>
    tx.query<{ path: string; inputs: string | null }>(
      `SELECT metric AS path, rule_inputs::text AS inputs FROM noticeos.current_flags
        WHERE asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL AND metric LIKE '/%'
        ORDER BY fired_at, flag_id`,
      [asset, PAGE_STRUCTURE_RULE_ID],
    ),
  );
  return new Map(rows.map(({ path, inputs }) => [path, parseInputs(inputs)]));
}

/**
 * The pages to read tonight only because an alert names them: an alert closes
 * on proof that its page is right again, and a page nobody reads gives none.
 */
async function pagesToRecheck(
  env: IngestEnv,
  entry: HygieneAsset,
  host: string,
  sampled: string[],
  open: OpenPageAlerts,
  today: string,
): Promise<string[]> {
  const directives = await readCondition(env, { asset: entry.asset, ruleId: PAGE_DIRECTIVES_RULE_ID });
  const blocked = arrayField(directives ?? {}, 'blocked_urls').filter((url): url is string =>
    typeof url === 'string' && normalizeAssetPageUrl(url, entry.domain, host) !== null);
  const seen = new Set(sampled.map(pagePath));
  const due = [...blocked, ...[...open.keys()].map((path) => `https://${host}${path}`)].filter((url) => {
    const path = pagePath(url);
    return !seen.has(path) && seen.add(path);
  });
  if (due.length <= RECHECK_PAGE_LIMIT) return due;
  const day = Math.floor(Date.parse(`${today}T00:00:00.000Z`) / 86_400_000);
  const start = (day * RECHECK_PAGE_LIMIT) % due.length;
  return [...due.slice(start), ...due.slice(0, start)].slice(0, RECHECK_PAGE_LIMIT);
}

async function resolveLaneRegister(env: IngestEnv, provided?: LaneRegister): Promise<LaneRegister> {
  if (provided) return provided;
  const loaded = await getConfigDocument(env, 'config/integrations.json').catch(() => null);
  const doc = asRecord(loaded?.body);
  if (doc && asRecord(doc.assets)) {
    return doc as unknown as LaneRegister;
  }
  return { assets: {} };
}

async function hasAdRevenueSource(
  env: IngestEnv,
  asset: string,
  register: LaneRegister,
): Promise<boolean> {
  const cells = register.assets?.[asset];
  const adNetwork = cells?.['ad-network'];
  if (mediavineSyncOn(adNetwork) || adNetwork?.status === 'live') {
    return true;
  }
  const adsense = cells?.adsense ?? cells?.['google-adsense'];
  if (
    adSenseAssignments(register).some((entry) => entry.asset === asset && !entry.paused) ||
    adsense?.status === 'live'
  ) {
    return true;
  }
  const rows = await env.STORE.read((tx) =>
    tx.query<{ n: number }>(
      `SELECT 1 AS n
       FROM noticeos.revenue_observations ro
       JOIN noticeos_ref.revenue_sources rs ON rs.source = ro.source
       WHERE ro.asset_id = $1 AND rs.family = 'ads'
       LIMIT 1`,
      [asset],
    ),
  );
  return rows.length > 0;
}

async function readMeanDailyRevenueUsd(
  env: IngestEnv,
  asset: string,
  from: string,
  to: string,
): Promise<number | null> {
  const rows = await env.STORE.read((tx) =>
    tx.query<{ day: string; total_minor: string | number }>(
      `SELECT revenue_date::text AS day, SUM(amount_minor)::bigint AS total_minor
       FROM noticeos.current_revenue
       WHERE asset_id = $1
         AND revenue_date BETWEEN $2::date AND $3::date
         AND currency = 'USD'
       GROUP BY revenue_date`,
      [asset, from, to],
    ),
  );
  if (rows.length === 0) return null;
  const totalMinor = rows.reduce((sum, row) => sum + Number(row.total_minor), 0);
  if (!Number.isFinite(totalMinor) || totalMinor <= 0) return null;
  return totalMinor / 100 / rows.length;
}

/**
 * Why a page ought to be there and open to search: the site's own sitemap lists
 * it, an earlier check found it so, or enough people use it. A site also hides
 * pages and drops addresses on purpose, and visitors mistype them, so a hidden
 * or missing page is a fault only on this evidence. Visits show that a missing
 * page is missed. Only visits from search show that a hidden one was in search:
 * a sign-in page is busy and hidden on purpose.
 */
type PageEvidence = 'sitemap' | 'earlier-check' | 'visits' | 'search-visits';

interface ExpectedPage {
  by: PageEvidence;
  /** The visits behind `visits` and `search-visits`, as first counted. */
  visits?: number;
}

/** `unknown` when tonight cannot tell: nothing is raised and nothing is closed. */
type PageExpectation = ExpectedPage | 'unknown' | null;

function isMissing(page: PageReading): boolean {
  return page.http_status === 404 || page.http_status === 410;
}

/** Paths compared as a sitemap lists them: a trailing slash names the same page. */
function listedPath(url: string): string {
  return pagePath(url).replace(/(.)\/(?=\?|$)/, '$1');
}

/** When a page was last read, last read as one search may show, and last read
 * with nothing closing it to crawlers. */
interface PageHistory {
  foundAt: string;
  indexableAt: string;
  openAt: string;
}

/** What the stored readings say of each page, by path; '' for never. */
async function pageHistory(env: IngestEnv, asset: string, at: string): Promise<Map<string, PageHistory>> {
  const rows = await env.STORE.read((tx) =>
    tx.query<{ url: string; found_at: string; indexable_at: string | null; open_at: string | null }>(
      `SELECT page ->> 'url' AS url, max(c.observed_at) AS found_at,
              max(c.observed_at) FILTER (WHERE (page ->> 'directives') !~ '"([^":]+:)?(noindex|none)"') AS indexable_at,
              max(c.observed_at) FILTER (WHERE page ->> 'blocking' = '[]') AS open_at
         FROM noticeos.hygiene_checks c
        CROSS JOIN LATERAL json_array_elements(
          CASE json_typeof(c.detail -> 'pages') WHEN 'array' THEN c.detail -> 'pages' ELSE '[]'::json END) AS page
        WHERE c.asset_id = $1 AND c.check_id = 'page-structure' AND c.observed_at < $2::timestamptz
          AND page ->> 'read' = 'true'
        GROUP BY 1`,
      [asset, at],
    ),
  );
  const instant = (value: string | null) => (value === null ? '' : javascriptInstant(value));
  const later = (a: string, b: string) => (a > b ? a : b);
  const history = new Map<string, PageHistory>();
  for (const row of rows) {
    const path = pagePath(row.url);
    const seen = history.get(path) ?? { foundAt: '', indexableAt: '', openAt: '' };
    history.set(path, {
      foundAt: later(seen.foundAt, instant(row.found_at)),
      indexableAt: later(seen.indexableAt, instant(row.indexable_at)),
      openAt: later(seen.openAt, instant(row.open_at)),
    });
  }
  return history;
}

/** When an operator last accepted each page as removed, hidden from search or
 * closed to crawlers, by path. */
async function acceptedPages(
  env: IngestEnv,
  asset: string,
): Promise<{ removed: Map<string, string>; hidden: Map<string, string>; closed: Map<string, string> }> {
  const [pages, directives] = await Promise.all([
    acceptedChanges(env, asset, PAGE_STRUCTURE_RULE_ID),
    acceptedChanges(env, asset, PAGE_DIRECTIVES_RULE_ID),
  ]);
  const accepted = { removed: new Map<string, string>(), hidden: new Map<string, string>(), closed: new Map<string, string>() };
  // Newest first, so the first acceptance of a path is the one that stands.
  const keep = (map: Map<string, string>, path: string, acceptedAt: string) => {
    if (!map.has(path)) map.set(path, acceptedAt);
  };
  for (const { kind, metric, acceptedAt } of pages) {
    if (metric !== null) keep(kind === 'page-missing' ? accepted.removed : accepted.hidden, metric, acceptedAt);
  }
  for (const { inputs, acceptedAt } of directives) {
    for (const url of arrayField(inputs, 'blocked_urls')) {
      if (typeof url === 'string') keep(accepted.closed, pagePath(url), acceptedAt);
    }
  }
  return accepted;
}

/** Which of these pages an operator accepted as closed to crawlers, hidden or
 * removed, with no reading since that found them open. */
async function acceptedAsClosed(env: IngestEnv, asset: string, urls: string[], at: string): Promise<Set<string>> {
  if (urls.length === 0) return new Set();
  const { removed, hidden, closed } = await acceptedPages(env, asset);
  const acceptedAt = (url: string) =>
    [removed, hidden, closed].map((map) => map.get(pagePath(url)) ?? '').sort().at(-1)!;
  const candidates = urls.filter((url) => acceptedAt(url) !== '');
  if (candidates.length === 0) return new Set();
  const history = await pageHistory(env, asset, at);
  return new Set(candidates.filter((url) => acceptedAt(url) > (history.get(pagePath(url))?.openAt ?? '')));
}

/** The proof an open alert holds for a page that still has its fault. A later
 * run on the same day replaces the reading that proved it, and visits fall once
 * a page is gone, so the alert keeps what it was raised on. */
function keptEvidence(alert: ConditionInputs | undefined, missing: boolean): ExpectedPage | null {
  const by = alert?.expected_by;
  if (by === 'earlier-check') return { by };
  if (by !== 'search-visits' && !(by === 'visits' && missing)) return null;
  return { by, visits: priorCount(alert!, 'expected_visits_28d') };
}

/** The same address with a final slash added or taken off; null for a home page. */
function slashTwin(url: string): string | null {
  const twin = new URL(url);
  if (twin.pathname === '/') return null;
  twin.pathname = twin.pathname.endsWith('/') ? twin.pathname.slice(0, -1) : `${twin.pathname}/`;
  return twin.href;
}

/**
 * The visits that count for a page, by the address the check read. Google
 * Analytics and Google search can file one page under two addresses, with and
 * without a final slash. They can also be two pages, one working and one not,
 * so the visits of the other address count only when it has the same fault.
 */
async function visitsWithTwin(
  fetchImpl: typeof fetch,
  page: PageReading,
  counts: ReadonlyMap<string, number>,
): Promise<number> {
  const own = counts.get(page.url) ?? 0;
  if (own >= BUSY_PAGE_VISITS) return own;
  const twin = slashTwin(page.url);
  const both = own + (twin === null ? 0 : counts.get(twin) ?? 0);
  if (twin === null || both < BUSY_PAGE_VISITS) return own;
  const other = await readPage(fetchImpl, twin);
  return (isMissing(page) ? isMissing(other) : other.noindex === true) ? both : own;
}

/** Each missing or hidden page of the sample, with the evidence that it should
 * be neither. Nothing from before an operator accepted the change is evidence. */
async function expectedPages(
  env: IngestEnv,
  fetchImpl: typeof fetch,
  entry: HygieneAsset,
  host: string,
  pages: PageReading[],
  selection: PageSelection,
  roster: PageRoster,
  open: OpenPageAlerts,
  at: string,
  today: string,
): Promise<Map<string, PageExpectation>> {
  const doubted = pages.filter((page) => isMissing(page) || page.noindex === true);
  if (doubted.length === 0) return new Map();
  const { listed, complete } = await listedInSitemap(
    fetchImpl, roster, new Set(doubted.map((page) => listedPath(page.url))));
  const [history, { removed, hidden }] = await Promise.all([
    pageHistory(env, entry.asset, at),
    acceptedPages(env, entry.asset),
  ]);
  const expected = new Map<string, PageExpectation>();
  const unproven: { page: PageReading; path: string }[] = [];
  for (const page of doubted) {
    const path = pagePath(page.url);
    const missing = isMissing(page);
    const removedAt = removed.get(path) ?? '';
    const hiddenAt = hidden.get(path) ?? '';
    const { foundAt, indexableAt } = history.get(path) ?? { foundAt: '', indexableAt: '' };
    // An alert accepted since the run began is no longer open.
    const kept = removedAt > at || hiddenAt > at ? null : keptEvidence(open.get(path), missing);
    if (listed.has(listedPath(page.url))) expected.set(path, { by: 'sitemap' });
    else if (missing ? foundAt > removedAt : indexableAt > removedAt && indexableAt > hiddenAt) {
      expected.set(path, { by: 'earlier-check' });
    } else if (kept) expected.set(path, kept);
    else unproven.push({ page, path });
  }
  // An accepted page keeps its visitors, so their visits say nothing new of it.
  const countable = unproven.filter(({ page, path }) => !removed.has(path) && (isMissing(page) || !hidden.has(path)));
  const clicks = countable.length === 0
    ? new Map<string, number>()
    : selection.searchClicks28d ?? await readSearchClicks(env, entry, host, today);
  for (const { page, path } of countable) {
    const visits = isMissing(page) ? await visitsWithTwin(fetchImpl, page, selection.pageSessions28d) : 0;
    if (visits >= BUSY_PAGE_VISITS) {
      expected.set(path, { by: 'visits', visits });
      continue;
    }
    const fromSearch = await visitsWithTwin(fetchImpl, page, clicks);
    if (fromSearch >= BUSY_PAGE_VISITS) expected.set(path, { by: 'search-visits', visits: fromSearch });
  }
  for (const { path } of unproven) {
    if (expected.has(path)) continue;
    const alert = open.get(path);
    // An alert that does not say what it was raised on may rest on a sitemap
    // file nobody read tonight, when it is about a missing or hidden page.
    const restsOnSitemap = alert?.expected_by === 'sitemap' || (alert?.expected_by === undefined &&
      arrayField(alert ?? {}, 'failures').some((failure) => failure === 'http-404' || failure === 'http-410' || failure === 'noindex'));
    const cannotTell = alert !== undefined && (roster.source === 'none' || (restsOnSitemap && !complete));
    expected.set(path, cannotTell ? 'unknown' : null);
  }
  return expected;
}

interface PageCheckVerdict {
  failures: string[];
  labels: string[];
  severity: 'warn' | 'error';
}

function evaluatePageFailures(
  page: PageReading,
  adConnected: boolean,
  expected: PageExpectation,
): PageCheckVerdict | null {
  if (page.oursNotTheirs || page.http_status === null) return null;
  if ((isMissing(page) || page.noindex) && expected === 'unknown') return null;
  if (isMissing(page) && expected === null) return { failures: [], labels: [], severity: 'warn' };
  if (page.http_status !== 200) {
    return {
      failures: [`http-${page.http_status}`],
      labels: [`HTTP ${page.http_status}`],
      severity: 'error',
    };
  }
  if (!page.read) return null;

  const failures: string[] = [];
  const labels: string[] = [];
  const hiddenOnPurpose = page.noindex === true && expected === null;
  if (page.noindex && !hiddenOnPurpose) {
    failures.push('noindex');
    labels.push('noindex');
  }
  if (page.structure?.title === null) {
    failures.push('no-title');
    labels.push('missing <title>');
  }
  // A canonical address only helps a page that search may show.
  if (page.structure?.canonical === null && !hiddenOnPurpose) {
    failures.push('no-canonical');
    labels.push('missing canonical');
  }
  if (adConnected && page.adScriptPresent === null && failures.length === 0) return null;
  if (adConnected && page.adScriptPresent === false) {
    failures.push('no-ad-script');
    labels.push('missing ad script');
  }

  const severity =
    failures.includes('noindex') || failures.includes('no-ad-script') ? 'error' : 'warn';
  return { failures, labels, severity };
}

function estimateDailyUsdAtRisk(
  pageSessions: number | null,
  assetTotalSessions: number,
  meanDailyRevenueUsd: number | null,
): number | null {
  if (
    pageSessions === null ||
    pageSessions <= 0 ||
    assetTotalSessions <= 0 ||
    meanDailyRevenueUsd === null ||
    meanDailyRevenueUsd <= 0
  ) {
    return null;
  }
  return Math.round(((pageSessions / assetTotalSessions) * meanDailyRevenueUsd) * 100) / 100;
}

/**
 * page-structure: checks each selected top page (or sitemap fallback), and each
 * page an open alert names, for HTTP 200, no `noindex`, `<title>` and canonical
 * presence, and ad-script presence when an ad revenue source is connected. A
 * missing or hidden page fails only when {@link expectedPages} finds evidence
 * that it should not be. Raises one alert per failing page with estimated daily
 * dollars at risk and auto-resolves per page when clean.
 */
async function checkPageStructure(
  env: IngestEnv,
  fetchImpl: typeof fetch,
  entry: HygieneAsset,
  host: string,
  sample: PageSample,
  selection: PageSelection,
  roster: PageRoster,
  openAlerts: OpenPageAlerts,
  homeReachable: boolean,
  register: LaneRegister,
  at: string,
  today: string,
): Promise<HygieneCheckOutcome> {
  const from = shiftUtcDay(today, -TRAFFIC_LOOKBACK_DAYS);
  const [adConnected, meanDailyRevenueUsd] = await Promise.all([
    hasAdRevenueSource(env, entry.asset, register),
    readMeanDailyRevenueUsd(env, entry.asset, from, today),
  ]);

  const pages = sample.pages;
  const readable = pages.filter((page) => page.read);
  const measurable = !sample.egressDown && homeReachable;

  let fired = 0;
  let refreshed = 0;
  let resolved = 0;
  let measurableCleanCount = 0;
  let worstSeverity: 'warn' | 'error' | null = null;
  const failingPages: {
    page: PageReading;
    path: string;
    verdict: PageCheckVerdict;
    expected: PageExpectation;
    sessions28d: number | null;
    estimatedDailyUsdAtRisk: number | null;
  }[] = [];
  const expectations = measurable
    ? await expectedPages(env, fetchImpl, entry, host, pages, selection, roster, openAlerts, at, today)
    : new Map<string, PageExpectation>();

  if (measurable) {
    for (const page of pages) {
      const path = pagePath(page.url);
      const expected = expectations.get(path) ?? null;
      const verdict = evaluatePageFailures(page, adConnected, expected);
      if (verdict === null) continue;
      if (verdict.failures.length === 0) {
        if (page.read) measurableCleanCount += 1;
        resolved += await resolveHygieneFlag(env, entry.asset, PAGE_STRUCTURE_RULE_ID, at, path);
        continue;
      }
      if (verdict.severity === 'error' || worstSeverity === null) {
        worstSeverity = verdict.severity === 'error' ? 'error' : (worstSeverity ?? 'warn');
      }
      const sessions28d = selection.pageSessions28d.get(page.url) ?? null;
      const estimatedDailyUsdAtRisk = estimateDailyUsdAtRisk(
        sessions28d,
        selection.assetTotalSessions28d,
        meanDailyRevenueUsd,
      );
      failingPages.push({ page, path, verdict, expected, sessions28d, estimatedDailyUsdAtRisk });
    }
  }

  for (const item of failingPages) {
    const dollarNote =
      item.estimatedDailyUsdAtRisk !== null
        ? ` · est. $${item.estimatedDailyUsdAtRisk.toFixed(2)}/day at risk`
        : '';
    const message = `page check failed on ${item.path}: ${item.verdict.labels.join(', ')}${dollarNote}`;
    const write = await fireHygieneFlag(
      env,
      entry.asset,
      PAGE_STRUCTURE_RULE_ID,
      'page-structure',
      message,
      {
        url: item.page.url,
        path: item.path,
        http_status: item.page.http_status,
        failures: item.verdict.failures,
        failure_labels: item.verdict.labels,
        ...(item.expected !== null && item.expected !== 'unknown' ? { expected_by: item.expected.by } : {}),
        ...(item.expected !== null && item.expected !== 'unknown' && item.expected.visits !== undefined
          ? { expected_visits_28d: item.expected.visits }
          : {}),
        pages_source: sample.source,
        pages_sampled: pages.length,
        ad_source_connected: adConnected,
        sessions_28d: item.sessions28d,
        asset_sessions_28d:
          selection.assetTotalSessions28d > 0 ? selection.assetTotalSessions28d : null,
        mean_daily_revenue_usd:
          meanDailyRevenueUsd !== null ? Math.round(meanDailyRevenueUsd * 100) / 100 : null,
        estimated_daily_usd_at_risk: item.estimatedDailyUsdAtRisk,
        estimated: item.estimatedDailyUsdAtRisk !== null,
      },
      at,
      item.verdict.severity,
      item.path,
    );
    fired += write.fired;
    refreshed += write.refreshed;
  }

  if (measurable && failingPages.length === 0 && measurableCleanCount > 0) {
    resolved += await resolveHygieneFlag(env, entry.asset, PAGE_STRUCTURE_RULE_ID, at, 'page-structure');
  }

  const failingUrls = failingPages.map((item) => item.page.url);
  const status: HygieneStatus =
    measurable && failingPages.length > 0
      ? (worstSeverity ?? 'warn')
      : readable.some((page) => !adConnected || page.adScriptPresent !== null)
        ? 'ok'
        : // No complete reading is unknown, including an exhausted ad check.
          'unreachable';

  await writeReading(env, entry.asset, 'page-structure', at, status, readable.length, {
    pages: pages.map((page) => ({
      ...page,
      // Missing or hidden, and nothing says it should not be.
      ...(expectations.get(pagePath(page.url)) === null ? { passed_over: isMissing(page) ? 'missing' : 'hidden' } : {}),
      ...(selection.pageSessions28d.has(page.url)
        ? { sessions_28d: selection.pageSessions28d.get(page.url) }
        : {}),
    })),
    pages_sampled: pages.length,
    pages_read: readable.length,
    pages_rechecked: selection.recheckCount ?? 0,
    pages_source: sample.source,
    ad_source_connected: adConnected,
    ...(meanDailyRevenueUsd !== null
      ? { mean_daily_revenue_usd: Math.round(meanDailyRevenueUsd * 100) / 100 }
      : {}),
    ...(failingUrls.length > 0 ? { failing_urls: failingUrls } : {}),
    ...(sample.egressDown ? { egress_down: true } : {}),
  });

  return {
    asset: entry.asset,
    check: 'page-structure',
    status,
    // How many pages were read: the denominator behind every claim. Zero is a
    // real reading, which is why the status beside it is 'unreachable'.
    value: readable.length,
    fired,
    refreshed,
    resolved,
  };
}

export async function runHygieneChecks(
  env: IngestEnv,
  opts: HygieneOptions = {},
): Promise<HygieneRunResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const today = at.slice(0, 10);
  const entries = opts.assets ?? (await eligibleAssets(env));
  const laneRegister = await resolveLaneRegister(env, opts.laneRegister);
  // One gate for the whole sweep: six dead properties are one outage, and the
  // set of properties it cost is what the flag at the end counts.
  const gate = opts.egress ?? new EgressGate(env, { lane: 'hygiene', fetchImpl, at });

  const result: HygieneRunResult = {
    assets: entries.length,
    checks: 0,
    fired: 0,
    refreshed: 0,
    resolved: 0,
    outcomes: [],
    failed: [],
    egress: { checked: false, up: null, probes: 0, fired: 0, refreshed: 0, resolved: 0, unmeasuredAssets: [] },
  };
  const count = (outcome: HygieneCheckOutcome) => {
    result.outcomes.push(outcome);
    result.checks += 1;
    result.fired += outcome.fired;
    result.refreshed += outcome.refreshed;
    result.resolved += outcome.resolved;
  };
  // Home pages whose first GET failed are asked again once, after every site.
  const retryOwed: UnconfirmedHome[] = [];

  result.resolved += await closeCodebaseAlerts(env, at);

  for (const entry of entries) {
    // The real clock, not `nowMs`: this limits how long the site is waited for.
    const searchEndsAt = Date.now() + SITEMAP_SEARCH_ENDS_MS;
    // The home page first: robots.txt and the sitemap are read from the host
    // that answered it.
    const home = await fetchHome(fetchImpl, entry.domain);
    const robots = await fetchDoc(fetchImpl, `https://${home.host}/robots.txt`, 'text/plain');

    const roster: PageRoster = { urls: [], source: 'none', unread: [], failed: false, searchEndsAt };
    // Filled by the directive check and read by the structure check, so the
    // order below is load-bearing.
    const sample: PageSample = { pages: [], source: 'none', egressDown: false };
    let selection: PageSelection = {
      urls: [],
      source: 'none',
      availableCount: 0,
      pageSessions28d: new Map(),
      assetTotalSessions28d: 0,
    };
    let openAlerts: OpenPageAlerts = new Map();
    const homeReachable = home.response.status !== null;

    const checks: [HygieneCheckId, () => Promise<HygieneCheckOutcome | null>][] = [
      ['sitemap', () => checkSitemap(env, entry, home.host, robots, roster, fetchImpl, gate, at, today)],
      ['html-depth', () => checkHtmlDepth(env, entry, home, gate, at, today, { retryOwed })],
      ['security-headers', () => checkSecurityHeaders(env, entry, home, gate, at, today)],
      [
        'robots-ai-access',
        async () => {
          selection = await selectPagesToCheck(env, entry, home.host, roster, today);
          // With the home page out of reach no page is judged, so none is reread.
          if (homeReachable) {
            openAlerts = await openPageAlerts(env, entry.asset);
            const rechecks = await pagesToRecheck(env, entry, home.host, selection.urls, openAlerts, today);
            selection.urls.push(...rechecks);
            selection.recheckCount = rechecks.length;
          }
          return checkRobotsAiAccess(env, entry, robots, roster, selection, sample, fetchImpl, gate, at, today);
        },
      ],
      [
        'page-structure',
        () =>
          checkPageStructure(
            env,
            fetchImpl,
            entry,
            home.host,
            sample,
            selection,
            roster,
            openAlerts,
            homeReachable,
            laneRegister,
            at,
            today,
          ),
      ],
    ];

    for (const [check, run] of checks) {
      try {
        const outcome = await run();
        if (outcome) count(outcome);
      } catch (error) {
        result.failed.push({
          asset: entry.asset,
          check,
          error: error instanceof Error ? error.message.slice(0, 500) : String(error),
        });
      }
    }
  }

  const confirmed = await confirmHomeFailures(
    env, retryOwed, fetchImpl, gate, at, today, opts.confirmWaitMs ?? HOME_CONFIRM_WAIT_MS,
  );
  for (const outcome of confirmed.outcomes) count(outcome);
  for (const failure of confirmed.failed) result.failed.push({ ...failure, check: 'html-depth' });

  result.egress = await gate.finalize(opts.assets ? { covers: asset => opts.assets!.some(site => site.asset === asset) } : {});
  return result;
}

// --- uptime: the home-page check, hourly ------------------------------------

/**
 * A home-page reading younger than this is the check this hour would make, so
 * the nightly sweep and the hourly tick firing together ask the site once.
 */
export const UPTIME_FRESH_MS = 30 * 60_000;

export interface UptimeRunResult {
  assets: number;
  /** Sites whose home page this run fetched. */
  checked: number;
  /** Sites skipped because a reading younger than {@link UPTIME_FRESH_MS} stands. */
  skipped: number;
  /** Sites whose first GET failed and were asked once more. */
  retried: number;
  fired: number;
  refreshed: number;
  resolved: number;
  failed: { asset: string; error: string }[];
  egress: EgressRunOutcome;
}

/** The newest home-page reading's instant for one site, or null. */
async function latestHomeReadingAt(env: IngestEnv, asset: string): Promise<string | null> {
  const [row] = await env.STORE.read((tx) =>
    tx.query<{ observedAt: string }>(
      `SELECT observed_at AS "observedAt" FROM noticeos.hygiene_checks
        WHERE asset_id = $1 AND check_id = 'html-depth'
        ORDER BY observed_on DESC LIMIT 1`,
      [asset],
    ),
  );
  return row ? javascriptInstant(row.observedAt) : null;
}

/**
 * Is each site up: the nightly sweep's own home-page check
 * ({@link checkHtmlDepth}) run on the hourly tick, with the same reading (the
 * hour's check replaces the day's row), the same {@link HOME_UNREACHABLE_RULE_ID}
 * flag and the same egress gate, so there is no second monitor to disagree with
 * it. The other checks stay nightly: they guard slow declines and cost several
 * requests a site.
 */
export async function runUptimeChecks(
  env: IngestEnv,
  opts: HygieneOptions = {},
): Promise<UptimeRunResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const at = new Date(nowMs).toISOString();
  const today = at.slice(0, 10);
  const entries = opts.assets ?? (await eligibleAssets(env));
  const gate = opts.egress ?? new EgressGate(env, { lane: 'uptime', fetchImpl, at });
  const result: UptimeRunResult = {
    assets: entries.length,
    checked: 0,
    skipped: 0,
    retried: 0,
    fired: 0,
    refreshed: 0,
    resolved: 0,
    failed: [],
    egress: { checked: false, up: null, probes: 0, fired: 0, refreshed: 0, resolved: 0, unmeasuredAssets: [] },
  };
  const count = (outcome: HygieneCheckOutcome) => {
    result.fired += outcome.fired;
    result.refreshed += outcome.refreshed;
    result.resolved += outcome.resolved;
  };
  const retryOwed: UnconfirmedHome[] = [];
  for (const entry of entries) {
    try {
      const last = await latestHomeReadingAt(env, entry.asset);
      if (last !== null && nowMs - Date.parse(last) < UPTIME_FRESH_MS) {
        result.skipped += 1;
        continue;
      }
      const home = await fetchHome(fetchImpl, entry.domain);
      const outcome = await checkHtmlDepth(env, entry, home, gate, at, today, { retryOwed });
      result.checked += 1;
      if (outcome) count(outcome);
    } catch (error) {
      result.failed.push({
        asset: entry.asset,
        error: error instanceof Error ? error.message.slice(0, 500) : String(error),
      });
    }
  }
  result.retried = retryOwed.length;
  const confirmed = await confirmHomeFailures(
    env, retryOwed, fetchImpl, gate, at, today, opts.confirmWaitMs ?? HOME_CONFIRM_WAIT_MS,
  );
  for (const outcome of confirmed.outcomes) count(outcome);
  result.failed.push(...confirmed.failed);
  result.egress = await gate.finalize(opts.assets ? { covers: asset => opts.assets!.some(site => site.asset === asset) } : {});
  return result;
}
