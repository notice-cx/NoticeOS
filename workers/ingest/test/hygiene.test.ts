import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { intendedChange } from '@noticeos/contract';
import { acceptChange } from '../../../apps/tower/worker/accept-change';
import { applyFlagAction } from '../../../apps/tower/worker/flag-actions';
import { EGRESS_BEACONS, EGRESS_DOWN_RULE_ID, EGRESS_USER_AGENT } from '../src/egress.js';
import {
  blockingDirectives,
  BUSY_PAGE_VISITS,
  countVisibleWords,
  hasAdScript as pageHasAdScript,
  HOME_CONFIRM_WAIT_MS,
  HOME_UNREACHABLE_RULE_ID,
  HYGIENE_CHECKS,
  HYGIENE_USER_AGENT,
  HTML_DEPTH_RULE_ID,
  locValues,
  median,
  PAGE_DIRECTIVES_RULE_ID,
  PAGE_STRUCTURE_RULE_ID,
  parsePageDirectives,
  parsePageStructure,
  sameCanonicalTarget,
  structureFaults,
  parseRobotsGroups,
  resolveBotAccess,
  RECHECK_PAGE_LIMIT,
  ROBOTS_AI_RULE_ID,
  runHygieneChecks,
  runUptimeChecks,
  sitemapRoot,
  sitemapUrlsFromRobots,
  SITEMAP_RULE_ID,
  stableSample,
  TOP_PAGE_SAMPLE_SIZE,
  type HygieneAsset,
  type HygieneStatus,
  UPTIME_FRESH_MS,
} from '../src/hygiene.js';
import { emptyTables, flagRows, insertFlag, pgCount, pgExecute, reset, storeArchiveRun } from './helpers.js';
import { type LandingPageRow, seedLandingPages } from './landing-pages.js';
import { changeSites } from './sites';

beforeEach(reset);

const DOMAIN = 'meadow.example';
const HOME = `https://${DOMAIN}/`;
const ROBOTS = `https://${DOMAIN}/robots.txt`;
const SITEMAP = `https://${DOMAIN}/sitemap.xml`;
const ASSETS: HygieneAsset[] = [{ asset: 'meadow.example', domain: DOMAIN }];

/** 04:00 UTC — the cron's own slot. */
const NOW = Date.parse('2026-07-20T04:00:00.000Z');
const TODAY = '2026-07-20';
/** The day a `NOW + DAY_MS` sweep writes its readings under. */
const TOMORROW = '2026-07-21';
const DAY_MS = 86_400_000;
/** A failed home page's confirming retry, asked without the 45-second wait.
 * The wait itself is proved with fake timers in the uptime suite. */
const AT_ONCE = 0;

function daysBefore(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - n * DAY_MS).toISOString().slice(0, 10);
}

// --- origin stub ------------------------------------------------------------

interface StubCall {
  url: string;
  userAgent: string | null;
  accept: string | null;
}

/** Route url -> response factory; an unrouted url is a network failure. */
function stubOrigin(routes: Record<string, () => Response>): {
  fetchImpl: typeof fetch;
  calls: StubCall[];
} {
  const calls: StubCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const headers = new Headers(init?.headers ?? {});
    calls.push({ url, userAgent: headers.get('user-agent'), accept: headers.get('accept') });
    const handler = routes[url];
    if (!handler) throw new Error(`connection refused: ${url}`);
    return handler();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const html = (body: string): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
const plain = (body: string): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } });
const xml = (body: string): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
const status = (code: number): Response => new Response('nope', { status: code });

/** An HTML page carrying exactly `count` words of visible text. */
function page(count: number): string {
  const words = Array.from({ length: count }, (_, i) => `word${i}`).join(' ');
  return `<!doctype html><html><head><title>t</title><style>body{color:red}</style></head><body><p>${words}</p><script>var x=1;</script></body></html>`;
}

function urlset(count: number, domain: string = DOMAIN): string {
  const entries = Array.from(
    { length: count },
    (_, i) => `<url><loc>https://${domain}/p/${i}</loc></url>`,
  ).join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</urlset>`;
}

/** Route every page an `urlset(count, domain)` names, each a clean document —
 * the fixture for "this property has nothing structurally wrong with it". */
function pageRoutes(count: number, domain: string = DOMAIN): Record<string, () => Response> {
  const routes: Record<string, () => Response> = {};
  for (let i = 0; i < count; i += 1) {
    const url = `https://${domain}/p/${i}`;
    routes[url] = () => html(cleanPage(url));
  }
  return routes;
}


// --- structural fixtures: one page, one broken rule -------------------------
//
// Every page breaks exactly one rule, so a check that fires on the wrong page
// is caught by the fixture. The pages are the four faults `page-structure`
// claims to catch plus a clean control, and `STRUCTURAL_FIXTURES` is swept as
// a whole so a fault added to the parser without a page to prove it fails here.

/** A structurally perfect page: title, description, one h1, self-canonical. */
function cleanPage(url: string, body = 'Some real words about food groups.'): string {
  return (
    `<!doctype html><html><head>` +
    `<title>Clean page</title>` +
    `<meta name="description" content="A description that exists.">` +
    `<link rel="canonical" href="${url}">` +
    `</head><body><h1>Clean page</h1><p>${body}</p></body></html>`
  );
}

/** Clean page carrying an ad-network or AdSense script tag. */
function adCleanPage(url: string, scriptSrc = 'https://scripts.mediavine.com/tags/meadow.js'): string {
  return cleanPage(url).replace('</head>', `<script src="${scriptSrc}" async></script></head>`);
}

const STRUCTURAL_FIXTURES: {
  fault: string;
  html: (url: string) => string;
}[] = [
  {
    fault: 'no-title',
    html: (url) => cleanPage(url).replace('<title>Clean page</title>', ''),
  },
  {
    // An EMPTY title is the same fact as none: the SERP has nothing to print.
    fault: 'no-title',
    html: (url) => cleanPage(url).replace('<title>Clean page</title>', '<title>  </title>'),
  },
  {
    fault: 'no-meta-description',
    html: (url) =>
      cleanPage(url).replace(
        '<meta name="description" content="A description that exists.">',
        '',
      ),
  },
  {
    fault: 'no-h1',
    html: (url) => cleanPage(url).replace('<h1>Clean page</h1>', '<h2>Clean page</h2>'),
  },
  {
    fault: 'multiple-h1',
    html: (url) =>
      cleanPage(url).replace('<h1>Clean page</h1>', '<h1>One</h1><h1>Two</h1>'),
  },
  {
    fault: 'canonical-elsewhere',
    html: (url) =>
      cleanPage(url).replace(
        `<link rel="canonical" href="${url}">`,
        `<link rel="canonical" href="https://${DOMAIN}/somewhere-else">`,
      ),
  },
];

const PERMISSIVE_ROBOTS = `User-agent: *\nAllow: /\nSitemap: ${SITEMAP}\n`;

const isBeacon = (url: string): boolean => (EGRESS_BEACONS as readonly string[]).includes(url);

/** The reference site the egress gate asks before letting a statusless fetch
 * accuse anybody. Routing it means the OS's own connection is fine, which every
 * test about a property's outage has to establish first; leaving it unrouted
 * is how the tests below simulate a dead uplink. */
const BEACON_UP: Record<string, () => Response> = {
  [EGRESS_BEACONS[0]]: () => plain('h=1'),
};

/** The default healthy origin, with per-route overrides. */
function origin(overrides: Partial<Record<string, () => Response>> = {}): {
  fetchImpl: typeof fetch;
  calls: StubCall[];
} {
  return stubOrigin({
    [HOME]: () => html(page(800)),
    [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
    [SITEMAP]: () => xml(urlset(120)),
    ...overrides,
  } as Record<string, () => Response>);
}

// --- store helpers ----------------------------------------------------------

async function seedReading(
  check: string,
  day: string,
  readingStatus: HygieneStatus,
  value: number | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await env.STORE.write((tx) =>
    tx.execute(
      `INSERT INTO noticeos.hygiene_checks (workspace_id, asset_id, check_id, observed_at, observed_on, status, value_num, detail)
       VALUES ($1, 'meadow.example', $2, $3::timestamptz, $4::date, $5, $6, $7::json)`,
      [tx.workspaceId, check, `${day}T04:00:00.000Z`, day, readingStatus, value, JSON.stringify(detail)],
    ),
  );
}

/** How many stored readings match `where` (a condition on the table's own columns). */
async function readingCount(where: string): Promise<number> {
  const [row] = await env.STORE.read((tx) =>
    tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM noticeos.hygiene_checks WHERE ${where}`),
  );
  return row?.n ?? 0;
}

/** `count` consecutive daily readings ending the day before `endDay`. */
async function seedDepthHistory(
  count: number,
  words: number,
  readingStatus: HygieneStatus = 'ok',
  endDay = TODAY,
): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    await seedReading('html-depth', daysBefore(endDay, i), readingStatus, words);
  }
}

type ReadingRow = {
  status: string;
  value_num: number | null;
  detail_json: string;
};

async function readingFor(check: string, day = TODAY): Promise<ReadingRow | null> {
  const [row] = await env.STORE.read((tx) =>
    tx.query<ReadingRow>(
      `SELECT status, value_num, detail::text AS detail_json FROM noticeos.hygiene_checks
        WHERE asset_id = 'meadow.example' AND check_id = $1 AND observed_on = $2::date`,
      [check, day],
    ),
  );
  return row ?? null;
}

function detailOf(row: ReadingRow | null): Record<string, unknown> {
  return row ? (JSON.parse(row.detail_json) as Record<string, unknown>) : {};
}

interface FlagRow {
  severity: string;
  kind: string;
  metric: string | null;
  rule_inputs: string;
  fired_at: string;
  resolved_at: string | null;
}

async function flagFor(ruleId: string, asset = 'meadow.example'): Promise<FlagRow | null> {
  const [row] = await flagRows(`asset_id = $1 AND rule_id = $2`, [asset, ruleId]);
  return row
    ? {
        severity: row.severity,
        kind: row.kind,
        metric: row.metric,
        rule_inputs: row.rule_inputs!,
        fired_at: row.fired_at,
        resolved_at: row.resolved_at,
      }
    : null;
}

async function flagCount(ruleId: string, open: boolean): Promise<number> {
  return pgCount(
    `SELECT count(*) AS n FROM noticeos.current_flags
      WHERE rule_id = $1 AND (NOT $2::boolean OR resolved_at IS NULL)`,
    [ruleId, open],
  );
}

function inputsOf(flag: FlagRow | null): Record<string, unknown> {
  return flag ? (JSON.parse(flag.rule_inputs) as Record<string, unknown>) : {};
}

// --- pure helpers -----------------------------------------------------------

describe('countVisibleWords', () => {
  it('counts visible prose and ignores script, style, head, and markup', () => {
    expect(
      countVisibleWords(
        '<html><head><title>Recipes</title><style>p{color:red}</style></head>' +
          '<body><h1>Chicken thighs</h1><p>Roast them hot.</p><script>var a="one two three";</script></body></html>',
      ),
    ).toBe(5);
  });

  it('does not count punctuation-only separators as words', () => {
    expect(countVisibleWords('<p>Home | About &middot; Contact</p>')).toBe(3);
  });

  it('decodes the entities that affect a count', () => {
    expect(countVisibleWords('<p>salt&nbsp;and&nbsp;pepper</p>')).toBe(3);
    expect(countVisibleWords('<p>rice&amp;beans</p>')).toBe(1);
  });

  it('reads a JS-only shell as the near-empty page a crawler receives', () => {
    // A real app that renders client-side.
    const shell =
      '<html><head><title>Meadow Board</title></head><body><div id="root"></div>' +
      '<script>const app = { boot() { renderEverything(); } };</script></body></html>';
    expect(countVisibleWords(shell)).toBe(0);
  });
});

describe('hasAdScript', () => {
  const hasAdScript = (markup: string) => pageHasAdScript(markup, HOME);
  const src = '//scripts.scriptwrapper.com/tags/test.js';
  const tag = `<script src="${src}"></script>`;

  it('ignores inactive Journey tags and still finds an active tag after them', () => {
    const inactive = [
      `<!-- ${tag} -->`,
      `<template><template></template>${tag}</template>`,
      `<noscript>${tag}</noscript>`,
      `<textarea>${tag}</textarea>`,
      `<script type="text/plain" src="${src}"></script>`,
    ].join('');
    expect(hasAdScript(inactive)).toBe(false);
    expect(hasAdScript(`<script src="${src}">`)).toBe(false);
    expect(hasAdScript(inactive + '<script>const markup = "<template>";</script>' + tag)).toBe(true);
  });

  it('handles invalid character references without losing valid encoded script sources', () => {
    const malformed = '<script data-value="&#1114112;" src="//scripts.scriptwrapper.com/tags/&#x110000;test.js"></script>';
    expect(hasAdScript(malformed)).toBe(false);
    const encoded = '<script src="&#47;&#x2f;scripts.scriptwrapper.com/tags/test.js"></script>';
    expect(hasAdScript(malformed + encoded)).toBe(true);
    expect(parsePageStructure('<title>&#1114112;&#x110000;&#65;</title>', HOME).title).toBe('\ufffd\ufffdA');
  });

  it('keeps tag-like attribute text separate from real tags', () => {
    const label = '<div data-label="<template>"></div>';
    expect(hasAdScript(`<div data-label='${tag}'></div>`)).toBe(false);
    expect(hasAdScript(label + '<script src="https://scripts.mediavine.com/tags/test.js"></script>')).toBe(true);
  });

  it('treats textarea contents as text until the closing tag or end of the document', () => {
    const unclosed = '<textarea>'.repeat(1024);
    expect(hasAdScript(unclosed + tag)).toBe(false);
    expect(hasAdScript(unclosed + '</textarea>' + tag)).toBe(true);
  });

  it('distinguishes a self-closing SVG title from an HTML title', () => {
    expect(hasAdScript('<svg><title/></svg>' + tag)).toBe(true);
    expect(hasAdScript('<title/>' + tag)).toBe(false);
    expect(hasAdScript(`<svg><foreignObject><title/>${tag}</title></foreignObject></svg>`)).toBe(false);
    expect(hasAdScript(`<svg><foreignObject>${tag}</foreignObject></svg>`)).toBe(true);
  });

  it('distinguishes HTML scripts from MathML children and resumes after foreign content', () => {
    for (const child of ['mglyph', 'malignmark']) {
      expect(hasAdScript(`<math><mtext><${child}>${tag}</${child}></mtext></math>`)).toBe(false);
    }
    expect(hasAdScript(`<math><mtext><span>${tag}</span></mtext></math>`)).toBe(true);
    for (const prefix of ['<svg><foreignObject><math></foreignObject></svg>', '<svg></p>', '<svg></br>']) {
      expect(hasAdScript(prefix + tag)).toBe(true);
    }
  });

  it('keeps the first script source even after many unrelated attributes', () => {
    const attributes = Array.from({ length: 2048 }, (_, i) => `a${i}="1"`).join(' ');
    expect(hasAdScript(`<div ${attributes}></div>${tag}`)).toBe(true);
    expect(hasAdScript(`<script ${attributes} src="other.js" SRC="${src}"></script>`)).toBe(false);
    expect(hasAdScript(`<script ${attributes} src="${src}" SRC="other.js"></script>`)).toBe(true);
  });

  it('recognizes legacy JavaScript types and inline AdSense only in executable scripts', () => {
    for (const type of ['text/javascript1.0', 'text/javascript1.5', 'text/jscript', 'text/livescript']) {
      expect(hasAdScript(`<script type="${type}">window.adsbygoogle = []</script>`)).toBe(true);
    }
    expect(hasAdScript('<script type="text/plain">window.adsbygoogle = []</script>')).toBe(false);
  });

  describe('inline scripts', () => {
    const inline = (code: string, attrs = '') => hasAdScript(`<head><script${attrs}>${code}</script></head>`);
    /** A page that waits for its layout, then adds the script at `address`. */
    const loader = (address: string) =>
      `(function(){if(!/(^|\\.)meadow\\.example$/.test(location.hostname))return;var ready=false;` +
      `function load(){if(ready)return;ready=true;var s=document.createElement("script");s.async=true;` +
      `s.src="${address}";document.head.appendChild(s)}window.addEventListener("load",load)})();`;
    const mediavine = 'https://scripts.mediavine.com/tags/meadow.js';
    const adsense = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-0';
    const grow = 'https://faves.grow.me/main.js';

    it('counts a script that adds an ad script to the page', () => {
      for (const address of [src, `https:${src}`, mediavine, adsense]) {
        expect(inline(loader(address)), address).toBe(true);
      }
      expect(inline(`(function(d,t,u){var s=d.createElement(t);s.src=u;d.body.append(s)})(document,"script","${src}")`)).toBe(true);
      expect(inline('(window["adsbygoogle"]=window["adsbygoogle"]||[]).push({})')).toBe(true);
    });

    it('counts the ad scripts Next.js queues for the page to add', () => {
      expect(inline(`(self.__next_s=self.__next_s||[]).push(["${adsense}",{}])`)).toBe(true);
      const queued = JSON.stringify(`5:["$","$L6",null,{"src":"${adsense}","strategy":"afterInteractive"}]`);
      expect(inline(`self.__next_f.push([1,${queued}])`)).toBe(true);
      expect(inline(`self.__next_f.push([1,${queued.replace(adsense, grow)}])`)).toBe(false);
    });

    it('does not count an ad address named only in a comment', () => {
      for (const comment of [`// Journey by Mediavine: ${src}\n`, `/* ${loader(src)} adsbygoogle */`, `<!-- ${mediavine}\n`]) {
        expect(inline(comment + loader(grow)), comment).toBe(false);
      }
    });

    it('does not count an ad address in text the page never runs as a loader', () => {
      expect(inline(loader(src), ' type="text/plain"')).toBe(false);
      expect(inline(loader(src), ' type="application/json"')).toBe(false);
      expect(inline(loader(src), ' src="/app.js"')).toBe(false);
      expect(inline(`${loader(grow)}console.log("Ads come from ${src} by Mediavine")`)).toBe(false);
      expect(inline(`${loader(grow)}document.querySelector('script[src="${src}"]')`)).toBe(false);
      expect(inline(`var hint=document.createElement("link");hint.href="${src}"`)).toBe(false);
      // The browser refuses the whole script for the string it never closes.
      expect(inline(`${loader(src)}var broken="`)).toBe(false);
    });

    it('does not count a loader in a block that never runs', () => {
      for (const test of ['false', '0', '!1', ' false ']) {
        expect(inline(`if(${test}){${loader(src)}var t=\`${'$'}{{a:1}.a}\`}${loader(grow)}`), test).toBe(false);
        expect(inline(`if(${test}){${loader(grow)}}else{${loader(src)}}`), test).toBe(true);
      }
      expect(inline(`if(window.ads!==false){${loader(src)}}`)).toBe(true);
    });

    it('does not count an ad address the script keeps and never uses', () => {
      for (const name of ['u', 'mediavineUrl']) {
        expect(inline(`var ${name}="${mediavine}";${loader(grow)}`), name).toBe(false);
        expect(inline(`var ${name}="${mediavine}";${loader(grow).replace(`"${grow}"`, name)}`), name).toBe(true);
      }
    });

    it('counts AdSense written into the page while it loads', () => {
      const written = `<script async src="${adsense}"><\\/script>`;
      expect(inline(`document.write('${written}')`)).toBe(true);
      expect(inline(`document.write('<scr'+'ipt src="${adsense}"></scr'+'ipt>')`)).toBe(true);
      expect(inline(`var u="${adsense}";document.writeln('<script src="'+u+'"><\\/script>')`)).toBe(true);
      expect(inline(`document.write('<p>Ads come from ${adsense}</p>')`)).toBe(false);
      expect(inline(`log.write('${written}')`)).toBe(false);
    });

    it('does not count Grow alone or an address on a lookalike host', () => {
      const lookalikes = [
        'https://scripts.scriptwrapper.com.example.com/tags/test.js',
        'https://scripts.mediavine.com.example.com/tags/meadow.js',
        'https://scripts.mediavine.com@example.com/tags/meadow.js',
        'https://pagead2-googlesyndication.com/pagead/js/adsbygoogle.js',
      ];
      for (const address of [grow, ...lookalikes]) {
        expect(inline(loader(address)), address).toBe(false);
        expect(hasAdScript(`<script src="${address}"></script>`), address).toBe(false);
      }
    });

    it('reports a script too long to read as unknown, unless another loads ads', () => {
      const long = `<script>/*mediavine*/${'a;'.repeat(60_000)}</script>`;
      expect(hasAdScript(long)).toBeNull();
      expect(hasAdScript(long + tag)).toBe(true);
    });
  });

  it('counts an AdSense loader the site serves itself, and not one on another host', () => {
    const own = ['/js/adsbygoogle-loader.js', 'adsbygoogle-loader.js?v=2', `https://www.${DOMAIN}/adsbygoogle-loader.js`];
    for (const address of own) {
      expect(hasAdScript(`<script src="${address}"></script>`), address).toBe(true);
      expect(hasAdScript(`<script>var s=document.createElement("script");s.src="${address}"</script>`), address).toBe(true);
    }
    for (const address of ['https://cdn.example.com/adsbygoogle-loader.js', '/js/adsbygoogle/readme.js', '/js/ads.js']) {
      expect(hasAdScript(`<script src="${address}"></script>`), address).toBe(false);
    }
  });

  it('uses the legacy language only when no explicit script type is present', () => {
    const loader = (attrs: string) => hasAdScript(`<script ${attrs} src="${src}"></script>`);
    expect(loader('language="vbscript"')).toBe(false);
    expect(loader('language="JavaScript"')).toBe(true);
    expect(loader('type="" language="vbscript"')).toBe(true);
    expect(loader('type=" text/javascript " language="vbscript"')).toBe(true);
    expect(loader('type="text/plain" language="javascript"')).toBe(false);
    expect(loader('nomodule')).toBe(false);
    expect(loader('nomodule type="module"')).toBe(true);
    expect(loader('for="window" event="onload()"')).toBe(true);
    expect(loader('for="window" event="onclick"')).toBe(false);
  });

  it('finds a loader after repeated document elements and misplaced table content', () => {
    const roots = Array.from({ length: 2048 }, (_, i) => `<html a${i}><body b${i}>`).join('');
    expect(hasAdScript(roots + '<table>text<div></div></table>' + tag)).toBe(true);
    expect(hasAdScript(roots + '<table><script>adsbygoogle</script></table>')).toBe(true);
    expect(hasAdScript(roots + `<template>${tag}</template>`)).toBe(false);
  });
});

describe('median', () => {
  it('takes the middle value when odd and the mean of the middle two when even', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('robots parsing', () => {
  it('applies consecutive User-agent lines to one group', () => {
    const groups = parseRobotsGroups('User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /\n');
    expect(groups).toHaveLength(1);
    expect(groups[0]!.agents).toEqual(['gptbot', 'claudebot']);
    expect(groups[0]!.disallow_all).toBe(true);
  });

  it('falls back to the wildcard group and reports which group decided', () => {
    const groups = parseRobotsGroups('User-agent: *\nDisallow: /\n\nUser-agent: Bingbot\nAllow: /\n');
    expect(resolveBotAccess(groups, 'GPTBot')).toEqual({ allowed: false, via: '*' });
    expect(resolveBotAccess(groups, 'Bingbot')).toEqual({ allowed: true, via: 'Bingbot' });
  });

  it('treats an empty Disallow as allow-all and resolves the Allow:/ tie-break', () => {
    expect(resolveBotAccess(parseRobotsGroups('User-agent: *\nDisallow:\n'), 'ClaudeBot').allowed).toBe(true);
    expect(
      resolveBotAccess(parseRobotsGroups('User-agent: *\nDisallow: /\nAllow: /\n'), 'ClaudeBot').allowed,
    ).toBe(true);
  });

  it('reads a path-scoped Disallow as still allowed (documented limit)', () => {
    // Site-level detection only: the bot IS still allowed the rest of the site.
    expect(resolveBotAccess(parseRobotsGroups('User-agent: *\nDisallow: /admin/\n'), 'GPTBot').allowed).toBe(
      true,
    );
  });

  it('collects absolute Sitemap declarations and ignores comments', () => {
    expect(
      sitemapUrlsFromRobots(`# header\nSitemap: ${SITEMAP} # main\nSitemap: /relative.xml\n`),
    ).toEqual([SITEMAP]);
  });
});

describe('sitemap parsing', () => {
  it('identifies the root element and rejects a non-sitemap body', () => {
    expect(sitemapRoot(urlset(2))).toBe('urlset');
    expect(sitemapRoot('<sitemapindex><sitemap><loc>x</loc></sitemap></sitemapindex>')).toBe('sitemapindex');
    expect(sitemapRoot('<!doctype html><html><body>Not found</body></html>')).toBeNull();
    expect(sitemapRoot('<urlset><url><loc>a</loc></url>')).toBeNull(); // truncated
  });

  it('extracts loc values', () => {
    expect(locValues(urlset(3))).toEqual([
      `https://${DOMAIN}/p/0`,
      `https://${DOMAIN}/p/1`,
      `https://${DOMAIN}/p/2`,
    ]);
  });
});

describe('page directive parsing', () => {
  it('reads meta-robots and treats only the closing directives as blocking', () => {
    const parsed = parsePageDirectives(
      '<html><head><meta name="ROBOTS" content="NoIndex, nofollow"></head><body>x</body></html>',
      null,
    );
    expect(parsed.all).toEqual(['noindex', 'nofollow']);
    expect(parsed.sources).toEqual(['meta-robots']);
    // nofollow changes how a page is treated; it does not remove it.
    expect(blockingDirectives(parsed)).toEqual(['noindex']);
  });

  it('counts nosnippet, noai, and max-snippet:0 as closing the page', () => {
    expect(
      blockingDirectives(parsePageDirectives('<meta name="robots" content="nosnippet, noai">', null)),
    ).toEqual(['noai', 'nosnippet']);
    expect(
      blockingDirectives(parsePageDirectives('<meta name="robots" content="max-snippet: 0">', null)),
    ).toEqual(['max-snippet:0']);
    // A snippet cap that still allows a snippet is not a block.
    expect(
      blockingDirectives(parsePageDirectives('<meta name="robots" content="max-snippet:120">', null)),
    ).toEqual([]);
  });

  it('scopes a per-agent meta tag to that agent', () => {
    const parsed = parsePageDirectives('<meta name="GPTBot" content="noindex">', null);
    expect(parsed.all).toEqual([]);
    expect(parsed.byAgent).toEqual({ gptbot: ['noindex'] });
    expect(blockingDirectives(parsed)).toEqual(['gptbot:noindex']);
  });

  it('reads an X-Robots-Tag header, including its agent scope', () => {
    const bare = parsePageDirectives('<html></html>', 'noindex, nofollow');
    expect(bare.all).toEqual(['noindex', 'nofollow']);
    expect(bare.sources).toEqual(['x-robots-tag']);

    const scoped = parsePageDirectives('<html></html>', 'googlebot: noindex, nosnippet');
    expect(scoped.all).toEqual([]);
    expect(blockingDirectives(scoped)).toEqual(['googlebot:noindex', 'googlebot:nosnippet']);
  });

  it('does not mistake a valued directive for a user agent', () => {
    const parsed = parsePageDirectives('<html></html>', 'unavailable_after: 2027-01-01T00:00:00Z, noindex');
    expect(parsed.byAgent).toEqual({});
    expect(parsed.all).toContain('noindex');
  });

  it('finds nothing on an ordinary page', () => {
    const parsed = parsePageDirectives(page(400), null);
    expect(parsed.all).toEqual([]);
    expect(blockingDirectives(parsed)).toEqual([]);
  });
});

describe('stableSample', () => {
  const roster = Array.from({ length: 40 }, (_, i) => `https://${DOMAIN}/p/${i}`);

  it('is deterministic and independent of the order it was given', () => {
    const forwards = stableSample(roster, 3);
    expect(forwards).toHaveLength(3);
    expect(stableSample([...roster].reverse(), 3)).toEqual(forwards);
  });

  it('survives pages being added, so a comparison can accumulate', () => {
    // A lastmod-sorted sitemap prepends today's page every night. First-N would
    // resample every night and every reading would be a first reading.
    const withNewPost = [`https://${DOMAIN}/fresh`, ...roster];
    const kept = stableSample(withNewPost, 3).filter((url) => stableSample(roster, 3).includes(url));
    expect(kept.length).toBeGreaterThanOrEqual(2);
  });

  it('takes everything when the roster is smaller than the sample', () => {
    expect(stableSample(['https://a/1', 'https://a/1', 'https://a/2'], 3).sort()).toEqual([
      'https://a/1',
      'https://a/2',
    ]);
  });
});

// --- html-depth -------------------------------------------------------------

describe('hygiene: html-depth', () => {
  it('flags when today is at or under half the trailing median', async () => {
    await seedDepthHistory(10, 800);
    const { fetchImpl } = origin({ [HOME]: () => html(page(300)) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);

    const row = await readingFor('html-depth');
    expect(row).toMatchObject({ status: 'warn', value_num: 300 });
    expect(detailOf(row)).toMatchObject({ baseline_median: 800, baseline_readings: 10, armed: true });

    const flag = await flagFor(HTML_DEPTH_RULE_ID);
    expect(flag).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: 'html-depth' });
    expect(inputsOf(flag)).toMatchObject({ rule: HTML_DEPTH_RULE_ID, words: 300, occurrences: 1 });
  });

  it('stays silent on sparse history no matter how empty the page is', async () => {
    await seedDepthHistory(6, 800);
    const { fetchImpl } = origin({ [HOME]: () => html(page(4)) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);

    const row = await readingFor('html-depth');
    expect(row).toMatchObject({ status: 'ok', value_num: 4 });
    expect(detailOf(row)).toMatchObject({ armed: false, baseline_readings: 6, baseline_median: null });
  });

  it('does not flag just above the threshold', async () => {
    await seedDepthHistory(10, 800);
    const { fetchImpl } = origin({ [HOME]: () => html(page(401)) });

    expect((await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW })).fired).toBe(0);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 401 });
  });

  it('builds the baseline from healthy readings only, so a standing collapse cannot become normal', async () => {
    // Eight recent collapsed nights would drag an all-readings median to 450 and
    // silence the rule; the healthy-only baseline stays at 800.
    for (let i = 1; i <= 8; i += 1) await seedReading('html-depth', daysBefore(TODAY, i), 'warn', 100);
    for (let i = 9; i <= 15; i += 1) await seedReading('html-depth', daysBefore(TODAY, i), 'ok', 800);
    const { fetchImpl } = origin({ [HOME]: () => html(page(300)) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({
      baseline_median: 800,
      baseline_readings: 7,
    });
  });

  it('records a failing home page without filing a depth flag', async () => {
    await seedDepthHistory(10, 800);
    const { fetchImpl } = origin({ [HOME]: () => status(503) });

    const result = await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });
    expect(await flagCount(HTML_DEPTH_RULE_ID, false)).toBe(0);

    const row = await readingFor('html-depth');
    // An unreachable page is not a zero-word page: no count is stored at all.
    expect(row).toMatchObject({ status: 'error', value_num: null });
    expect(result.outcomes.find((o) => o.check === 'html-depth')).toMatchObject({ status: 'error' });
  });

  it('resolves the open flag when depth recovers', async () => {
    await seedDepthHistory(10, 800);
    await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin({ [HOME]: () => html(page(300)) }).fetchImpl,
      nowMs: NOW,
    });
    expect(await flagCount(HTML_DEPTH_RULE_ID, true)).toBe(1);

    const result = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin().fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(result.resolved).toBe(1);
    expect(await flagCount(HTML_DEPTH_RULE_ID, true)).toBe(0);
  });
});

// --- home reachability ------------------------------------------------------

describe('hygiene: home-unreachable', () => {
  it('flags a 5xx home page under its own rule, never as a depth collapse', async () => {
    await seedDepthHistory(10, 800);
    const { fetchImpl } = origin({ [HOME]: () => status(503) });

    await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });

    // The two rules trigger on disjoint outcomes, so they cannot double-report.
    expect(await flagCount(HTML_DEPTH_RULE_ID, false)).toBe(0);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);

    const flag = await flagFor(HOME_UNREACHABLE_RULE_ID);
    // A site that is down is the revenue-off-switch band.
    expect(flag).toMatchObject({ severity: 'error', kind: 'anomaly', metric: 'html-depth' });
    expect(inputsOf(flag)).toMatchObject({
      rule: HOME_UNREACHABLE_RULE_ID,
      http_status: 503,
      reading_status: 'error',
      occurrences: 1,
    });
  });

  it('holds a connection failure through overlapping sweeps until a separate uptime check confirms it', async () => {
    const { fetchImpl } = stubOrigin({
      ...BEACON_UP,
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(120)),
    });

    const opts = { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl };
    const first = await runHygieneChecks(env, { ...opts, nowMs: NOW });
    expect(first.fired).toBe(0);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'unreachable', value_num: null });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({
      failed_tries: 2, connection_pending_since: new Date(NOW).toISOString(),
    });
    const overlap = await runHygieneChecks(env, { ...opts, nowMs: NOW + UPTIME_FRESH_MS - 1 });
    expect(overlap.fired).toBe(0);
    expect(detailOf(await readingFor('html-depth'))?.connection_pending_since).toBe(new Date(NOW).toISOString());
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);

    const confirmed = await runUptimeChecks(env, { ...opts, nowMs: NOW + 3_600_000 });
    expect(confirmed).toMatchObject({ fired: 1, retried: 1 });
    const flag = await flagFor(HOME_UNREACHABLE_RULE_ID);
    expect(inputsOf(flag)).toMatchObject({ http_status: null, reading_status: 'unreachable' });
    expect(detailOf(await readingFor('html-depth'))).not.toHaveProperty('connection_pending_since');
  });

  it('fires once and refreshes while the outage stands, then resolves when the page returns', async () => {
    const down = origin({ [HOME]: () => status(500) }).fetchImpl;
    await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: down, nowMs: NOW });
    const second = await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: down, nowMs: NOW + DAY_MS });

    // One outage is one problem, not two: the second night rewrites the row.
    expect(second.fired).toBe(0);
    expect(second.refreshed).toBe(1);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);
    const standing = await flagFor(HOME_UNREACHABLE_RULE_ID);
    expect(standing!.fired_at).toBe(new Date(NOW).toISOString()); // onset, not tonight
    expect(inputsOf(standing)).toMatchObject({ occurrences: 2 });

    const recovered = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin().fetchImpl,
      nowMs: NOW + 2 * DAY_MS,
    });
    expect(recovered.resolved).toBe(1);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(0);
  });

  it('retracts the outage flag even while the depth rule is unarmed', async () => {
    // No history at all, so html-depth cannot judge the page — but "the page
    // answered" needs no baseline, so the reachability flag still resolves.
    await runHygieneChecks(env, {
      assets: ASSETS, confirmWaitMs: AT_ONCE,
      fetchImpl: origin({ [HOME]: () => status(502) }).fetchImpl,
      nowMs: NOW,
    });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);

    await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin({ [HOME]: () => html(page(4)) }).fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(detailOf(await readingFor('html-depth', TOMORROW))).toMatchObject({ armed: false });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(0);
  });

  it('files nothing when the home page fails once and answers the retry', async () => {
    await seedDepthHistory(10, 800);
    let tries = 0;
    const { fetchImpl } = origin({
      [HOME]: () => {
        tries += 1;
        return tries === 1 ? status(503) : html(page(800));
      },
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });

    expect(tries).toBe(2);
    expect(result.fired).toBe(0);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
    expect(result.outcomes.filter((o) => o.check === 'html-depth')).toEqual([
      expect.objectContaining({ status: 'ok', value: 800 }),
    ]);
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ failed_tries: 1, first_try_http_status: 503 });
  });

  it('does not accuse the property when the 200 is one WE declined to read', async () => {
    const { fetchImpl } = origin({
      [HOME]: () =>
        new Response('binary', { status: 200, headers: { 'content-type': 'application/gzip' } }),
    });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(await readingFor('html-depth')).toMatchObject({ status: 'error', value_num: null });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ unsupported: true });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
  });
});

// --- a site served only at www. ---------------------------------------------

describe('hygiene: an asset whose bare host does not answer is read at www.', () => {
  // The stored domain is always the bare host; this site answers only at www.
  const APEX_ONLY_DEAD: HygieneAsset[] = [{ asset: 'meadow.example', domain: 'example.com' }];
  const APEX_HOME = 'https://example.com/';
  const WWW_HOME = 'https://www.example.com/';
  const WWW_ROBOTS = 'https://www.example.com/robots.txt';
  const WWW_SITEMAP = 'https://www.example.com/sitemap.xml';
  const HOUR_MS = 3_600_000;

  it('reads the home page, robots.txt and the sitemap from www. and files no outage', async () => {
    // Nothing at the bare host is routed, so every request to it is refused.
    const { fetchImpl, calls } = stubOrigin({
      [WWW_HOME]: () => html(page(800)),
      // No Sitemap: line, so the sitemap's address is built from the host.
      [WWW_ROBOTS]: () => plain('User-agent: *\nAllow: /\n'),
      [WWW_SITEMAP]: () => xml(urlset(5, 'www.example.com')),
      ...pageRoutes(5, 'www.example.com'),
    });

    await runHygieneChecks(env, { assets: APEX_ONLY_DEAD, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });

    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 800 });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ url: WWW_HOME, served_host: 'www.example.com' });
    expect(detailOf(await readingFor('robots-ai-access'))).toMatchObject({ url: WWW_ROBOTS, present: true });
    expect(await readingFor('sitemap')).toMatchObject({ status: 'ok', value_num: 5 });
    expect(detailOf(await readingFor('sitemap'))).toMatchObject({ url: WWW_SITEMAP, source: 'convention' });
    // The bare host is asked once, for the home page, and for nothing else.
    expect(calls.map((call) => call.url).filter((url) => url.startsWith(APEX_HOME))).toEqual([APEX_HOME]);
  });

  it('files one outage naming both addresses after consecutive failed checks across midnight', async () => {
    const { fetchImpl } = stubOrigin({ ...BEACON_UP });

    const opts = { assets: APEX_ONLY_DEAD, confirmWaitMs: AT_ONCE, fetchImpl };
    const first = await runUptimeChecks(env, { ...opts, nowMs: NOW - 5 * HOUR_MS });
    expect(first.fired).toBe(0);
    const second = await runUptimeChecks(env, { ...opts, nowMs: NOW - 4 * HOUR_MS });
    expect(second.fired).toBe(1);

    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);
    const flag = await flagFor(HOME_UNREACHABLE_RULE_ID);
    expect(flag).toMatchObject({ severity: 'error', kind: 'anomaly', metric: 'html-depth' });
    expect(inputsOf(flag)).toMatchObject({
      url: APEX_HOME,
      http_status: null,
      www_url: WWW_HOME,
      www_http_status: null,
      reading_status: 'unreachable',
      failed_tries: 2,
      occurrences: 1,
    });
    expect(await readingFor('html-depth')).toMatchObject({ status: 'unreachable', value_num: null });
    const third = await runUptimeChecks(env, { ...opts, nowMs: NOW - 3 * HOUR_MS });
    expect(third).toMatchObject({ fired: 0, refreshed: 1 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.notification_events WHERE notification_type = 'open-error'`)).toBe(1);
    const back = await runUptimeChecks(env, {
      ...opts, fetchImpl: stubOrigin({ [WWW_HOME]: () => html(page(800)) }).fetchImpl, nowMs: NOW,
    });
    expect(back.resolved).toBe(1);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(0);
  });

  it('asks www. after a 404 at the bare host, and never after a 5xx', async () => {
    const missing = stubOrigin({ [APEX_HOME]: () => status(404), [WWW_HOME]: () => html(page(800)) });
    await runUptimeChecks(env, { assets: APEX_ONLY_DEAD, confirmWaitMs: AT_ONCE, fetchImpl: missing.fetchImpl, nowMs: NOW });
    expect(missing.calls.map((call) => call.url)).toEqual([APEX_HOME, WWW_HOME]);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 800 });

    // A 503 is a site that errs, not a host with no site: it is the reading.
    const erring = stubOrigin({ [APEX_HOME]: () => status(503), [WWW_HOME]: () => html(page(800)) });
    await runUptimeChecks(env, { assets: APEX_ONLY_DEAD, confirmWaitMs: AT_ONCE, fetchImpl: erring.fetchImpl, nowMs: NOW + HOUR_MS });
    expect(erring.calls.map((call) => call.url)).toEqual([APEX_HOME, APEX_HOME]);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);
  });
});

// --- uptime: the home-page check, hourly -------------------------------------

describe('uptime: the hourly home-page check', () => {
  const HOUR_MS = 3_600_000;

  /** The home page answers `failures` in turn, then answers normally. */
  function flaky(...failures: (() => Response)[]): ReturnType<typeof origin> {
    let tries = 0;
    return origin({ [HOME]: () => (failures[tries++] ?? (() => html(page(800))))() });
  }

  it('asks only the home page, and files an error when a second try 45 seconds later fails too', async () => {
    // Captured before the fake clock replaces it: the store's own I/O still
    // needs a real turn of the event loop while the run reaches its wait.
    const realTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The store's connection pool keeps timers of its own, so the run is
    // waited for until it schedules the 45-second wait itself.
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const { fetchImpl, calls } = origin({ [HOME]: () => status(503) });

    const run = runUptimeChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + 6 * HOUR_MS });
    for (let turn = 0; !timers.mock.calls.some(([, ms]) => ms === HOME_CONFIRM_WAIT_MS) && turn < 2_000; turn += 1) {
      await new Promise((resolve) => realTimeout(resolve, 1));
    }

    // One failed GET: nothing written, nothing filed, the retry waiting.
    expect(calls.map((call) => call.url)).toEqual([HOME]);
    expect(await readingFor('html-depth')).toBeNull();
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
    await vi.advanceTimersByTimeAsync(HOME_CONFIRM_WAIT_MS - 1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await run;

    // One request a site, and one more only when it failed: robots, the
    // sitemap and the page sample stay nightly.
    expect(calls.map((call) => call.url)).toEqual([HOME, HOME]);
    expect(calls[1]!.userAgent).toBe(HYGIENE_USER_AGENT);
    expect(result).toMatchObject({ assets: 1, checked: 1, skipped: 0, retried: 1, fired: 1 });
    expect(await readingFor('html-depth')).toMatchObject({ status: 'error', value_num: null });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ http_status: 503, failed_tries: 2 });
    const flag = await flagFor(HOME_UNREACHABLE_RULE_ID);
    expect(flag).toMatchObject({ severity: 'error', kind: 'anomaly', metric: 'html-depth' });
  });

  afterEach(() => {
    // The spy on the faked setTimeout first, then the clock. The other way
    // round, restoring the spy puts the dead clock's setTimeout back on the
    // global, and every timer a later file in this runtime sets never fires.
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('files nothing on one transient failure: the retry answers, and the reading keeps the failed try', async () => {
    const { fetchImpl, calls } = flaky(() => status(502));

    const result = await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW + HOUR_MS });

    expect(calls.map((call) => call.url)).toEqual([HOME, HOME]);
    expect(result).toMatchObject({ checked: 1, retried: 1, fired: 0, refreshed: 0 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 800 });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ failed_tries: 1, first_try_http_status: 502 });
  });

  it('files nothing when a page that never answered answers the retry', async () => {
    // No status at all, with the OS's own egress proven: the site's silence,
    // held for the retry like any other failure.
    let tries = 0;
    const { fetchImpl } = stubOrigin({
      ...BEACON_UP,
      [HOME]: () => {
        tries += 1;
        if (tries === 1) throw new Error('connection reset');
        return html(page(800));
      },
    });

    const result = await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW + HOUR_MS });

    expect(result).toMatchObject({ retried: 1, fired: 0 });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ failed_tries: 1, first_try_http_status: null });
  });

  it('queues no notification for isolated connection losses, even when both hosts fail both tries', async () => {
    const lost = (): never => { throw new Error('Network connection lost.'); };
    const www = `https://www.${DOMAIN}/`;
    const { fetchImpl, calls } = stubOrigin({ ...BEACON_UP, [HOME]: lost, [www]: lost });
    const opts = { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl };
    const first = await runUptimeChecks(env, { ...opts, nowMs: NOW });
    expect(first).toMatchObject({ retried: 1, fired: 0, refreshed: 0, failed: [], egress: { up: true } });
    expect(calls.filter(call => !isBeacon(call.url)).map(call => call.url)).toEqual([HOME, www, HOME, www]);
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({
      error: 'Network connection lost.', www_error: 'Network connection lost.', failed_tries: 2,
    });
    const back = await runUptimeChecks(env, { ...opts, fetchImpl: origin().fetchImpl, nowMs: NOW + HOUR_MS });
    expect(back).toMatchObject({ fired: 0, resolved: 0 });
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 800 });
    const again = await runUptimeChecks(env, { ...opts, nowMs: NOW + 2 * HOUR_MS });
    expect(again.fired).toBe(0);
    const stale = await runUptimeChecks(env, { ...opts, nowMs: NOW + DAY_MS });
    expect(stale.fired).toBe(0);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
    expect(await pgCount(`SELECT count(*) AS n FROM noticeos.notification_events WHERE notification_type = 'open-error'`)).toBe(0);
  });

  it('keeps an HTTP failure on the fallback host actionable even when the bare host loses its connection', async () => {
    const { fetchImpl } = stubOrigin({ ...BEACON_UP, [`https://www.${DOMAIN}/`]: () => status(404) });
    const result = await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });
    expect(result).toMatchObject({ retried: 1, fired: 1 });
    expect(inputsOf(await flagFor(HOME_UNREACHABLE_RULE_ID))).toMatchObject({ http_status: null, www_http_status: 404 });
  });

  it('closes the open alert when the retry answers', async () => {
    const down = origin({ [HOME]: () => status(500) }).fetchImpl;
    await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: down, nowMs: NOW + HOUR_MS });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);

    const back = await runUptimeChecks(env, {
      assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: flaky(() => status(500)).fetchImpl, nowMs: NOW + 2 * HOUR_MS,
    });

    expect(back).toMatchObject({ retried: 1, fired: 0, resolved: 1 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(0);
  });

  it('accuses no asset when the OS went offline before the retry', async () => {
    // The first GET got a 503 back, so the OS was online; the retry gets
    // nothing, and neither do the beacons.
    let tries = 0;
    const { fetchImpl } = stubOrigin({
      [HOME]: () => {
        tries += 1;
        if (tries === 1) return status(503);
        throw new Error('internal error; reference = 7c1a03f5');
      },
    });

    const result = await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW + HOUR_MS });

    expect(result).toMatchObject({ retried: 1, fired: 0 });
    expect(result.egress).toMatchObject({ up: false, unmeasuredAssets: [ASSETS[0]!.asset] });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ egress_down: true });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
  });

  it('waits once for every asset whose first GET failed, not once an asset', async () => {
    const other: HygieneAsset = { asset: 'northwind.example', domain: 'northwind.example' };
    const { fetchImpl, calls } = stubOrigin({
      [HOME]: () => status(503),
      'https://northwind.example/': () => status(503),
    });
    const realTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    // The store's connection pool keeps timers of its own (each site's last
    // reading is read on Postgres), so the wait is told apart by its length.
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const confirmWaits = () => timers.mock.calls.filter(([, ms]) => ms === HOME_CONFIRM_WAIT_MS).length;

    const run = runUptimeChecks(env, { assets: [ASSETS[0]!, other], fetchImpl, nowMs: NOW + HOUR_MS });
    for (let turn = 0; confirmWaits() === 0 && turn < 2_000; turn += 1) {
      await new Promise((resolve) => realTimeout(resolve, 1));
    }
    expect(calls).toHaveLength(2);
    expect(confirmWaits()).toBe(1);
    await vi.advanceTimersByTimeAsync(HOME_CONFIRM_WAIT_MS);
    const result = await run;

    expect(calls).toHaveLength(4);
    expect(confirmWaits()).toBe(1);
    expect(result).toMatchObject({ checked: 2, retried: 2, fired: 2 });
  });

  it('refreshes the one open alert each hour it stays down, and retracts it the hour it answers', async () => {
    const down = origin({ [HOME]: () => status(500) }).fetchImpl;
    await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: down, nowMs: NOW + HOUR_MS });
    const second = await runUptimeChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl: down, nowMs: NOW + 2 * HOUR_MS });
    expect(second).toMatchObject({ fired: 0, refreshed: 1 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);

    const back = await runUptimeChecks(env, { assets: ASSETS, fetchImpl: origin().fetchImpl, nowMs: NOW + 3 * HOUR_MS });
    expect(back.resolved).toBeGreaterThanOrEqual(1);
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(0);
    // The day's reading is the hour's: up, with the words it counted.
    expect(await readingFor('html-depth')).toMatchObject({ status: 'ok', value_num: 800 });
  });

  it('files an asset-down alert at error, not warn', async () => {
    await insertFlag({
      asset: 'meadow.example',
      firedAt: new Date(NOW - DAY_MS).toISOString(),
      severity: 'warn',
      kind: 'anomaly',
      metric: 'html-depth',
      message: 'home page did not serve',
      ruleId: HOME_UNREACHABLE_RULE_ID,
      ruleInputs: '{}',
    });

    await runUptimeChecks(env, {
      assets: ASSETS, confirmWaitMs: AT_ONCE,
      fetchImpl: origin({ [HOME]: () => status(502) }).fetchImpl,
      nowMs: NOW + HOUR_MS,
    });

    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(1);
    expect(await flagFor(HOME_UNREACHABLE_RULE_ID)).toMatchObject({ severity: 'error' });
  });

  it('asks an asset nothing when its home page was read within the half hour', async () => {
    // The nightly sweep read it at 04:00; the 04:00 hourly tick is the same check.
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl: origin().fetchImpl, nowMs: NOW });
    const { fetchImpl, calls } = origin({ [HOME]: () => status(503) });

    const result = await runUptimeChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + UPTIME_FRESH_MS - 1 });

    expect(calls).toHaveLength(0);
    expect(result).toMatchObject({ checked: 0, skipped: 1, fired: 0 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
  });

  it('accuses no asset when the OS itself cannot reach the network', async () => {
    const result = await runUptimeChecks(env, { assets: ASSETS, fetchImpl: stubOrigin({}).fetchImpl, nowMs: NOW + HOUR_MS });

    expect(result).toMatchObject({ checked: 1, fired: 0 });
    expect(result.egress).toMatchObject({ up: false, unmeasuredAssets: [ASSETS[0]!.asset] });
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ egress_down: true });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, false)).toBe(0);
  });
});

// --- the OS's own egress ----------------------------------------------------

describe('hygiene: OS egress outage', () => {
  it('records readings, accuses no property, and files ONE flag on the OS row', async () => {
    await seedDepthHistory(10, 800);
    // Nothing is routed: the house uplink is down and every one of these
    // fetches comes back without a status.
    const { fetchImpl, calls } = stubOrigin({});

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    // The readings still land. A night the OS could not measure must not read as
    // a night it found nothing wrong.
    expect(result.checks).toBe(HYGIENE_CHECKS.length);
    for (const check of ['sitemap', 'html-depth', 'robots-ai-access']) {
      const row = await readingFor(check);
      expect(row).toMatchObject({ status: 'unreachable', value_num: null });
      expect(detailOf(row)).toMatchObject({ egress_down: true });
    }

    // Not one accusation, under any of the five property rules.
    expect(result.fired).toBe(0);
    expect(result.refreshed).toBe(0);
    for (const rule of [
      HOME_UNREACHABLE_RULE_ID,
      HTML_DEPTH_RULE_ID,
      ROBOTS_AI_RULE_ID,
      PAGE_DIRECTIVES_RULE_ID,
      SITEMAP_RULE_ID,
    ]) {
      expect(await flagCount(rule, false)).toBe(0);
    }

    // Exactly one flag in the whole store, and it is the OS's own.
    expect(result.egress).toMatchObject({
      up: false,
      fired: 1,
      probes: 1,
      unmeasuredAssets: [ASSETS[0]!.asset],
    });
    const flag = await flagFor(EGRESS_DOWN_RULE_ID, 'root-os');
    expect(flag).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: null });

    // One question for the whole sweep, asked as ourselves and never as the
    // hygiene lane.
    const probes = calls.filter((call) => isBeacon(call.url));
    expect(probes).toHaveLength(EGRESS_BEACONS.length);
    for (const probe of probes) expect(probe.userAgent).toBe(EGRESS_USER_AGENT);
  });

  it('never asks the beacons about a property that answered — a 403 is proof enough', async () => {
    // The beacons are unrouted, so a gate consulted here would say DOWN and
    // swallow the flag. An HTTP status must skip the question entirely.
    const { fetchImpl, calls } = stubOrigin({
      [HOME]: () => status(403),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(120)),
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, confirmWaitMs: AT_ONCE, fetchImpl, nowMs: NOW });

    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);
    expect(inputsOf(await flagFor(HOME_UNREACHABLE_RULE_ID))).toMatchObject({ http_status: 403 });
    expect(result.egress).toMatchObject({ checked: false, up: null, probes: 0 });
    expect(calls.some((call) => isBeacon(call.url))).toBe(false);
  });

  it('leaves the property flags that predate the outage exactly where they were', async () => {
    // A 503 home page on a night the OS could see the world.
    await runHygieneChecks(env, {
      assets: ASSETS, confirmWaitMs: AT_ONCE,
      fetchImpl: origin({ [HOME]: () => status(503) }).fetchImpl,
      nowMs: NOW - DAY_MS,
    });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);

    const dark = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: stubOrigin({}).fetchImpl,
      nowMs: NOW,
    });

    expect(dark.egress).toMatchObject({ up: false, fired: 1 });
    // Not refreshed and not resolved: the outage night neither confirmed nor
    // withdrew anything, because it measured nothing.
    expect(dark).toMatchObject({ fired: 0, refreshed: 0, resolved: 0 });
    expect(await flagCount(HOME_UNREACHABLE_RULE_ID, true)).toBe(1);
    expect(inputsOf(await flagFor(HOME_UNREACHABLE_RULE_ID))).toMatchObject({ http_status: 503 });
  });

  it('retracts the OS flag on the next run that can reach the world', async () => {
    const dark = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: stubOrigin({}).fetchImpl,
      nowMs: NOW,
    });
    expect(dark.egress.fired).toBe(1);
    expect(await flagCount(EGRESS_DOWN_RULE_ID, true)).toBe(1);

    // Recovery night: every property answers, so nothing ever consults the gate.
    // The retraction still has to happen — the OS owes it.
    const back = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin(BEACON_UP).fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(back.egress).toMatchObject({ up: true, probes: 1, resolved: 1 });
    expect(await flagCount(EGRESS_DOWN_RULE_ID, true)).toBe(0);
    expect((await flagFor(EGRESS_DOWN_RULE_ID, 'root-os'))!.resolved_at).toBe(
      new Date(NOW + DAY_MS).toISOString(),
    );
  });

  it('judges the properties measured before the uplink died and gates only the rest', async () => {
    const nom: HygieneAsset = { asset: 'northwind.example', domain: 'northwind.example' };
    /** Serves `routes` for the first `until` requests, then nothing ever again —
     * an outage that starts partway through the sweep, beacons included. */
    function dying(until: number, routes: Record<string, () => Response>): typeof fetch {
      let served = 0;
      return (async (input: RequestInfo | URL): Promise<Response> => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
        served += 1;
        const handler = served <= until ? routes[url] : undefined;
        if (!handler) throw new Error('internal error; reference = 7c1a03f5');
        return handler();
      }) as typeof fetch;
    }

    // northwind.example spends exactly three requests (robots, sitemap, home) — its empty
    // sitemap leaves no pages to sample — and the uplink dies right after.
    const fetchImpl = dying(3, {
      'https://northwind.example/robots.txt': () => plain('User-agent: *\nAllow: /\n'),
      'https://northwind.example/sitemap.xml': () => xml(urlset(0)),
      'https://northwind.example/': () => html(page(600)),
    });

    const result = await runHygieneChecks(env, { assets: [nom, ASSETS[0]!], fetchImpl, nowMs: NOW });

    // The property read before the outage keeps its verdicts …
    const nomRows = await env.STORE.read((tx) =>
      tx.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM noticeos.hygiene_checks
          WHERE asset_id = 'northwind.example' GROUP BY status ORDER BY status COLLATE "C"`,
      ),
    );
    // … three of them 'ok', and page-structure 'unreachable' rather than 'ok':
    // an empty sitemap leaves no roster, so that check sampled nothing. A
    // check that measured nothing has not found nothing wrong, and this is the
    // one place the distinction is visible in a count.
    expect(nomRows).toEqual([
      { status: 'ok', n: HYGIENE_CHECKS.length - 1 },
      { status: 'unreachable', n: 1 },
    ]);
    // … and the one read after it is unmeasured, not accused.
    expect(result.egress).toMatchObject({ up: false, unmeasuredAssets: ['meadow.example'] });
    expect(result.fired).toBe(0);
    expect(detailOf(await readingFor('html-depth'))).toMatchObject({ egress_down: true });
  });
});

// --- robots-ai-access -------------------------------------------------------

describe('hygiene: robots-ai-access', () => {
  const BLOCK_GPT = `User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\nSitemap: ${SITEMAP}\n`;

  async function seedRobots(day: string, bots: Record<string, boolean>, present = true): Promise<void> {
    await seedReading('robots-ai-access', day, present ? 'ok' : 'error', null, {
      present,
      hash: 'seedhash',
      bots,
    });
  }

  const ALL_ALLOWED = {
    GPTBot: true,
    'OAI-SearchBot': true,
    'ChatGPT-User': true,
    ClaudeBot: true,
    'anthropic-ai': true,
    PerplexityBot: true,
    'Google-Extended': true,
    Bingbot: true,
  };

  it('never flags the first-ever reading, even when a bot is already blocked', async () => {
    const { fetchImpl } = origin({ [ROBOTS]: () => plain(BLOCK_GPT) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);

    const row = await readingFor('robots-ai-access');
    expect(row).toMatchObject({ status: 'ok', value_num: null });
    const detail = detailOf(row);
    expect(detail.present).toBe(true);
    expect((detail.bots as Record<string, boolean>).GPTBot).toBe(false);
    expect((detail.bots as Record<string, boolean>).ClaudeBot).toBe(true);
    expect(String(detail.hash)).toHaveLength(64);
  });

  it('flags when a previously-allowed bot becomes disallowed', async () => {
    await seedRobots(daysBefore(TODAY, 1), ALL_ALLOWED);
    const { fetchImpl } = origin({ [ROBOTS]: () => plain(BLOCK_GPT) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);

    const flag = await flagFor(ROBOTS_AI_RULE_ID);
    expect(flag).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: 'robots-ai-access' });
    expect(inputsOf(flag)).toMatchObject({ lost_bots: ['GPTBot'], robots_vanished: false });
    expect(await readingFor('robots-ai-access')).toMatchObject({ status: 'warn' });
  });

  it('ignores an unrelated robots.txt change', async () => {
    await seedRobots(daysBefore(TODAY, 1), ALL_ALLOWED);
    const changed = `User-agent: *\nAllow: /\nDisallow: /admin/\nCrawl-delay: 5\nSitemap: ${SITEMAP}\n`;
    const { fetchImpl } = origin({ [ROBOTS]: () => plain(changed) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);

    const detail = detailOf(await readingFor('robots-ai-access'));
    // The content hash still moves — the file did change, it just did not
    // change anything this guard is about.
    expect(detail.hash).not.toBe('seedhash');
    expect(detail.bots).toMatchObject(ALL_ALLOWED);
  });

  it('flags robots.txt going from present to absent', async () => {
    await seedRobots(daysBefore(TODAY, 1), ALL_ALLOWED);
    const { fetchImpl } = origin({ [ROBOTS]: () => status(404) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);
    expect(inputsOf(await flagFor(ROBOTS_AI_RULE_ID))).toMatchObject({ robots_vanished: true });
    expect(await readingFor('robots-ai-access')).toMatchObject({ status: 'warn', value_num: null });
  });

  it('refreshes rather than re-fires while the block stands, then resolves on recovery', async () => {
    await seedRobots(daysBefore(TODAY, 1), ALL_ALLOWED);
    const blocked = origin({ [ROBOTS]: () => plain(BLOCK_GPT) });

    const night1 = await runHygieneChecks(env, { assets: ASSETS, fetchImpl: blocked.fetchImpl, nowMs: NOW });
    expect(night1).toMatchObject({ fired: 1, refreshed: 0 });

    // Night two sees no CHANGE against night one — the flag must survive on the
    // strength of the still-blocked state, not re-fire and not resolve.
    const night2 = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin({ [ROBOTS]: () => plain(BLOCK_GPT) }).fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(night2).toMatchObject({ fired: 0, refreshed: 1, resolved: 0 });
    expect(await flagCount(ROBOTS_AI_RULE_ID, false)).toBe(1);

    const flag = await flagFor(ROBOTS_AI_RULE_ID);
    expect(flag!.fired_at).toBe(new Date(NOW).toISOString()); // onset preserved
    expect(inputsOf(flag)).toMatchObject({ occurrences: 2 });

    const night3 = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin().fetchImpl,
      nowMs: NOW + 2 * DAY_MS,
    });
    expect(night3.resolved).toBe(1);
    expect(await flagCount(ROBOTS_AI_RULE_ID, true)).toBe(0);
  });
});

// --- page-level directives --------------------------------------------------

describe('hygiene: page directives', () => {
  const PAGE_A = `https://${DOMAIN}/recipes`;
  const PAGE_B = `https://${DOMAIN}/calculator`;
  const PAGE_C = `https://${DOMAIN}/about`;
  const SAMPLE = [PAGE_A, PAGE_B, PAGE_C];

  function urlsetOf(urls: string[]): string {
    const entries = urls.map((url) => `<url><loc>${url}</loc></url>`).join('');
    return `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</urlset>`;
  }

  /** A healthy property whose sitemap holds exactly the three sampled pages. */
  function pageOrigin(overrides: Partial<Record<string, () => Response>> = {}): {
    fetchImpl: typeof fetch;
    calls: StubCall[];
  } {
    return stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlsetOf(SAMPLE)),
      [PAGE_A]: () => html(adCleanPage(PAGE_A)),
      [PAGE_B]: () => html(adCleanPage(PAGE_B)),
      [PAGE_C]: () => html(adCleanPage(PAGE_C)),
      ...overrides,
    } as Record<string, () => Response>);
  }

  const noindexPage = (url = PAGE_A): Response =>
    html(
      adCleanPage(url).replace('</head>', '<meta name="robots" content="noindex, follow"></head>'),
    );

  /** Yesterday's reading, with the sampled pages recorded clean. */
  async function seedCleanPages(day: string, urls = SAMPLE): Promise<void> {
    await seedReading('robots-ai-access', day, 'ok', null, {
      present: true,
      hash: 'seedhash',
      // Empty map: no bot was allowed in the previous reading, so the SITE rule
      // cannot fire here and these tests only exercise the page rule.
      bots: {},
      pages: urls.map((url) => ({
        url,
        http_status: 200,
        directives: [],
        blocking: [],
        sources: [],
        read: true,
      })),
    });
  }

  it('samples real pages from the sitemap and records what each one carries', async () => {
    const { fetchImpl, calls } = pageOrigin({ [PAGE_B]: () => noindexPage() });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    const detail = detailOf(await readingFor('robots-ai-access'));
    expect(detail).toMatchObject({ pages_sampled: 3, pages_available: 3, pages_source: 'sitemap' });
    const pages = detail.pages as { url: string; blocking: string[]; sources: string[] }[];
    expect(pages.map((p) => p.url).sort()).toEqual([...SAMPLE].sort());
    // The reading NAMES the directive, not merely that something was wrong.
    expect(pages.find((p) => p.url === PAGE_B)).toMatchObject({
      blocking: ['noindex'],
      sources: ['meta-robots'],
    });

    // The sampled pages are fetched as ourselves, like everything else.
    for (const call of calls) expect(call.userAgent).toBe(HYGIENE_USER_AGENT);
  });

  it('never flags a page whose first-ever reading is already noindex', async () => {
    const { fetchImpl } = pageOrigin({ [PAGE_A]: () => noindexPage(PAGE_A) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(result.outcomes.find((o) => o.check === 'robots-ai-access')?.fired).toBe(0);
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, false)).toBe(0);
    expect(await readingFor('robots-ai-access')).toMatchObject({ status: 'ok' });
  });

  it('flags a page that was clean yesterday and carries meta-robots noindex today', async () => {
    await seedCleanPages(daysBefore(TODAY, 1));
    const { fetchImpl } = pageOrigin({ [PAGE_A]: () => noindexPage(PAGE_A) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.outcomes.find((o) => o.check === 'robots-ai-access')?.fired).toBe(1);

    expect(await readingFor('robots-ai-access')).toMatchObject({ status: 'warn' });
    const flag = await flagFor(PAGE_DIRECTIVES_RULE_ID);
    expect(flag).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: 'robots-ai-access' });
    expect(inputsOf(flag)).toMatchObject({ rule: PAGE_DIRECTIVES_RULE_ID, blocked_urls: [PAGE_A] });
    const flaggedPages = inputsOf(flag).pages as { url: string; blocking: string[] }[];
    expect(flaggedPages.find((p) => p.url === PAGE_A)?.blocking).toContain('noindex');
    // robots.txt is untouched and its own rule stays silent — two levels, two rules.
    expect(await flagCount(ROBOTS_AI_RULE_ID, false)).toBe(0);
  });

  it('flags a page blocked only by an X-Robots-Tag header, which the markup cannot show', async () => {
    await seedCleanPages(daysBefore(TODAY, 1));
    const { fetchImpl } = pageOrigin({
      [PAGE_C]: () =>
        new Response(adCleanPage(PAGE_C), {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-robots-tag': 'nosnippet' },
        }),
    });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    const flag = await flagFor(PAGE_DIRECTIVES_RULE_ID);
    const flaggedPages = inputsOf(flag).pages as { url: string; blocking: string[] }[];
    expect(flaggedPages.find((p) => p.url === PAGE_C)?.blocking).toContain('nosnippet');
    const pages = detailOf(await readingFor('robots-ai-access')).pages as { url: string; sources: string[] }[];
    expect(pages.find((p) => p.url === PAGE_C)).toMatchObject({ sources: ['x-robots-tag'] });
  });

  it('holds the flag while the block stands and retracts it only on proof the page is clean', async () => {
    await seedCleanPages(daysBefore(TODAY, 1));
    const blocked = pageOrigin({ [PAGE_A]: () => noindexPage(PAGE_A) }).fetchImpl;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl: blocked, nowMs: NOW });
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(1);

    // Night two: the page is unreadable. UNKNOWN is not clean — the flag stands.
    const second = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: pageOrigin({ [PAGE_A]: () => status(500) }).fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(second.outcomes.find((o) => o.check === 'robots-ai-access')?.refreshed).toBe(1);
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(1);
    // Still named, and tonight's reading of it is unread: the Tower draws that
    // page's row as not re-checked.
    const held = inputsOf(await flagFor(PAGE_DIRECTIVES_RULE_ID));
    expect(held.blocked_urls).toEqual([PAGE_A]);
    expect((held.pages as { url: string; read: boolean }[]).find((p) => p.url === PAGE_A)?.read).not.toBe(true);

    // Night three: the directive is gone and the page reads clean.
    const third = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: pageOrigin().fetchImpl,
      nowMs: NOW + 2 * DAY_MS,
    });
    expect(third.outcomes.find((o) => o.check === 'robots-ai-access')?.resolved).toBe(1);
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(0);
  });

  it('never retracts on a night it sampled nothing', async () => {
    await seedCleanPages(daysBefore(TODAY, 1));
    await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: pageOrigin({ [PAGE_A]: () => noindexPage(PAGE_A) }).fetchImpl,
      nowMs: NOW,
    });
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(1);

    // No sitemap tonight, so no roster, and the blocked page does not answer
    // its recheck: "we did not measure it" is never grounds for withdrawing an
    // alert we already made.
    const blind = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: pageOrigin({ [SITEMAP]: () => status(404), [PAGE_A]: () => status(503) }).fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(detailOf(await readingFor('robots-ai-access', TOMORROW))).toMatchObject({
      pages: [{ url: PAGE_A, read: false }],
      pages_source: 'none',
    });
    expect(blind.resolved).toBe(0);
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(1);
  });

  it('rereads a blocked page that left the sample, and closes the alert once it is clean', async () => {
    await seedCleanPages(daysBefore(TODAY, 1));
    const night = (n: number, page: () => Response) => runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: pageOrigin({
        [PAGE_A]: page,
        ...(n > 0 ? { [SITEMAP]: () => xml(urlsetOf([PAGE_B, PAGE_C])) } : {}),
      }).fetchImpl,
      nowMs: NOW + n * DAY_MS,
    });
    await night(0, () => noindexPage(PAGE_A));
    await night(1, () => noindexPage(PAGE_A));
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(1);
    await night(2, () => html(adCleanPage(PAGE_A)));
    expect(await flagCount(PAGE_DIRECTIVES_RULE_ID, true)).toBe(0);
  });

  it('spends a bounded number of requests no matter how big the sitemap is', async () => {
    const { fetchImpl, calls } = origin(); // 120-URL sitemap, none of them routed
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(calls.filter((call) => call.url.includes('/p/'))).toHaveLength(3);
    // robots.txt + home + sitemap + three sampled pages, and nothing else.
    expect(calls).toHaveLength(6);
    expect(detailOf(await readingFor('robots-ai-access'))).toMatchObject({
      pages_sampled: 3,
      pages_available: 120,
    });
  });

  it('reads pages the same way through a sitemap index', async () => {
    const child = `https://${DOMAIN}/sitemap-1.xml`;
    const { fetchImpl } = pageOrigin({
      [SITEMAP]: () =>
        xml(`<?xml version="1.0"?><sitemapindex><sitemap><loc>${child}</loc></sitemap></sitemapindex>`),
      [child]: () => xml(urlsetOf(SAMPLE)),
      [PAGE_B]: () => noindexPage(),
    });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    const detail = detailOf(await readingFor('robots-ai-access'));
    expect(detail).toMatchObject({ pages_sampled: 3, pages_available: 3 });
    const pages = detail.pages as { url: string; blocking: string[] }[];
    expect(pages.find((p) => p.url === PAGE_B)!.blocking).toEqual(['noindex']);
  });
});

// --- sitemap ----------------------------------------------------------------

describe('hygiene: sitemap', () => {
  async function actOnSitemap(action: 'accept' | 'resolve' | 'acknowledge' | 'snooze', at: number): Promise<void> {
    const [flag] = await flagRows('rule_id = $1 AND resolved_at IS NULL', [SITEMAP_RULE_ID]);
    expect(flag).toBeDefined();
    if (action === 'accept') {
      const { shown } = intendedChange(SITEMAP_RULE_ID, JSON.parse(flag!.rule_inputs!))!;
      expect(await acceptChange(env.STORE, flag!.id, shown, new Date(at).toISOString())).toMatchObject({ action });
      return;
    }
    expect(await applyFlagAction(
      env.STORE, flag!.id, action, new Date(at).toISOString(),
      action === 'snooze' ? new Date(at + DAY_MS).toISOString() : null,
    )).toMatchObject({ action });
  }

  it('resolves the sitemap from robots.txt and counts its URLs', async () => {
    const declared = `https://${DOMAIN}/sitemap-index.xml`;
    const { fetchImpl } = origin({
      [ROBOTS]: () => plain(`User-agent: *\nAllow: /\nSitemap: ${declared}\n`),
      [declared]: () => xml(urlset(42)),
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);
    expect(await readingFor('sitemap')).toMatchObject({ status: 'ok', value_num: 42 });
    expect(detailOf(await readingFor('sitemap'))).toMatchObject({ url: declared, source: 'robots.txt' });
  });

  it('falls back to /sitemap.xml when robots declares none', async () => {
    const { fetchImpl } = origin({ [ROBOTS]: () => plain('User-agent: *\nAllow: /\n') });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(detailOf(await readingFor('sitemap'))).toMatchObject({ url: SITEMAP, source: 'convention' });
  });

  it('flags a URL-count collapse against the last healthy reading', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 4000);
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(40)) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);

    const flag = await flagFor(SITEMAP_RULE_ID);
    expect(flag).toMatchObject({ severity: 'warn', kind: 'anomaly', metric: 'sitemap' });
    expect(inputsOf(flag)).toMatchObject({ previous_urls: 4000, reason: 'count-collapse' });
    expect(await readingFor('sitemap')).toMatchObject({ status: 'warn', value_num: 40 });
  });

  it('accepts the latest displayed size on Resolve, including same-day retries, and still detects a further collapse', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    let urls = 900;
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(urls)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    urls = 800;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + DAY_MS });
    expect(inputsOf(await flagFor(SITEMAP_RULE_ID))).toMatchObject({ urls: 800, previous_urls: 3000 });
    await actOnSitemap('accept', NOW + DAY_MS + 1000);

    for (const nowMs of [NOW + DAY_MS + 2000, NOW + 2 * DAY_MS, NOW + 3 * DAY_MS]) {
      await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs });
      const day = new Date(nowMs).toISOString().slice(0, 10);
      expect(await readingFor('sitemap', day)).toMatchObject({ status: 'ok', value_num: 800 });
      expect(detailOf(await readingFor('sitemap', day))).toMatchObject({ previous_urls: 800 });
      expect(await flagCount(SITEMAP_RULE_ID, true)).toBe(0);
    }

    urls = 400;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + 4 * DAY_MS });
    expect(await flagCount(SITEMAP_RULE_ID, true)).toBe(1);
    const flags = await flagRows('rule_id = $1', [SITEMAP_RULE_ID]);
    expect(JSON.parse(flags[1]!.rule_inputs!)).toMatchObject({ urls: 400, previous_urls: 800 });
    expect(JSON.parse(flags[0]!.rule_inputs!)).toMatchObject({ urls: 800, previous_urls: 3000 });
  });

  it.each(['none', 'acknowledge', 'snooze', 'resolve'] as const)('does not accept a persistent reduction after %s', async (action) => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(900)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    if (action !== 'none') await actOnSitemap(action, NOW + 1000);

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + DAY_MS });
    expect(await readingFor('sitemap', TOMORROW)).toMatchObject({ status: 'warn', value_num: 900 });
    expect(detailOf(await readingFor('sitemap', TOMORROW))).toMatchObject({ previous_urls: 3000 });
  });

  it('uses a newer healthy size after recovery instead of an older accepted reduction', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    let urls = 900;
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(urls)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    await actOnSitemap('accept', NOW + 1000);
    urls = 3000;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + DAY_MS });
    urls = 900;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + 2 * DAY_MS });

    expect(await flagCount(SITEMAP_RULE_ID, true)).toBe(1);
    expect(detailOf(await readingFor('sitemap', '2026-07-22'))).toMatchObject({ previous_urls: 3000 });
  });

  it('does not treat automatic recovery as acceptance of the reduced count', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    let urls = 900;
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(urls)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    urls = 3000;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + 1000 });
    expect(await flagCount(SITEMAP_RULE_ID, true)).toBe(0);
    urls = 900;
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + 2000 });
    expect(await flagCount(SITEMAP_RULE_ID, true)).toBe(1);
  });

  it.each(['unreachable', 'unparseable'] as const)('still flags an %s sitemap after accepting its size', async (failure) => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(900)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    await actOnSitemap('accept', NOW + 1000);

    const broken = origin({ [SITEMAP]: () => failure === 'unreachable' ? status(404) : html('<html></html>') });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl: broken.fetchImpl, nowMs: NOW + DAY_MS });
    const [flag] = await flagRows('rule_id = $1 AND resolved_at IS NULL', [SITEMAP_RULE_ID]);
    expect(JSON.parse(flag!.rule_inputs!)).toMatchObject({ reason: failure });
  });

  it('does not accept a reduction accepted for another asset', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    const id = await insertFlag({
      asset: 'northwind.example', firedAt: new Date(NOW).toISOString(), severity: 'warn', kind: 'anomaly',
      ruleId: SITEMAP_RULE_ID, metric: 'sitemap', ruleInputs: JSON.stringify({ reason: 'count-collapse', urls: 900 }),
    });
    expect(await acceptChange(env.STORE, id, 'sitemap-size 900', new Date(NOW + 1000).toISOString())).toMatchObject({ id });

    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(900)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + DAY_MS });
    expect(await readingFor('sitemap', TOMORROW)).toMatchObject({ status: 'warn', value_num: 900 });
    expect(detailOf(await readingFor('sitemap', TOMORROW))).toMatchObject({ previous_urls: 3000 });
  });

  it.each([null, -1, '900'])('refuses to accept an invalid URL count of %s', async (urls) => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 3000);
    const id = await insertFlag({
      asset: DOMAIN, firedAt: new Date(NOW).toISOString(), severity: 'warn', kind: 'anomaly',
      ruleId: SITEMAP_RULE_ID, metric: 'sitemap', ruleInputs: JSON.stringify({ reason: 'count-collapse', urls }),
    });
    expect(await acceptChange(env.STORE, id, `sitemap-size ${urls}`, new Date(NOW + 1000).toISOString())).toBe('changed');

    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(900)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + DAY_MS });
    expect(await readingFor('sitemap', TOMORROW)).toMatchObject({ status: 'warn', value_num: 900 });
  });

  it('leaves small sitemaps out of the collapse rule entirely', async () => {
    await seedReading('sitemap', daysBefore(TODAY, 1), 'ok', 20);
    const { fetchImpl } = origin({ [SITEMAP]: () => xml(urlset(5)) });

    expect((await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW })).fired).toBe(0);
    expect(await readingFor('sitemap')).toMatchObject({ status: 'ok', value_num: 5 });
  });

  it('flags an unreachable sitemap', async () => {
    const { fetchImpl } = origin({ [SITEMAP]: () => status(404) });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);
    expect(inputsOf(await flagFor(SITEMAP_RULE_ID))).toMatchObject({ reason: 'unreachable' });
    expect(await readingFor('sitemap')).toMatchObject({ status: 'error', value_num: null });
  });

  it('flags an origin that answers /sitemap.xml with an HTML page', async () => {
    const { fetchImpl } = origin({ [SITEMAP]: () => html('<html><body>Page not found</body></html>') });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);
    expect(inputsOf(await flagFor(SITEMAP_RULE_ID))).toMatchObject({ reason: 'unparseable' });
  });

  it('follows one level of sitemapindex and sums its children', async () => {
    const childA = `https://${DOMAIN}/sitemap-1.xml`;
    const childB = `https://${DOMAIN}/sitemap-2.xml`;
    const index = `<?xml version="1.0"?><sitemapindex><sitemap><loc>${childA}</loc></sitemap><sitemap><loc>${childB}</loc></sitemap></sitemapindex>`;
    const { fetchImpl } = origin({
      [SITEMAP]: () => xml(index),
      [childA]: () => xml(urlset(30)),
      [childB]: () => xml(urlset(12)),
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);
    expect(await readingFor('sitemap')).toMatchObject({ status: 'ok', value_num: 42 });
    expect(detailOf(await readingFor('sitemap'))).toMatchObject({
      root: 'sitemapindex',
      children_found: 2,
      children_fetched: 2,
      children_capped: false,
    });
  });

  it('stores no count when a child sitemap cannot be read, and flags that instead', async () => {
    const childA = `https://${DOMAIN}/sitemap-1.xml`;
    const childB = `https://${DOMAIN}/sitemap-2.xml`;
    const index = `<?xml version="1.0"?><sitemapindex><sitemap><loc>${childA}</loc></sitemap><sitemap><loc>${childB}</loc></sitemap></sitemapindex>`;
    const { fetchImpl } = origin({
      [SITEMAP]: () => xml(index),
      [childA]: () => xml(urlset(30)),
      [childB]: () => status(500),
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(1);
    // 30 would be an undercount, and an undercount is the exact shape of the
    // collapse this check flags on — so no number is stored.
    expect(await readingFor('sitemap')).toMatchObject({ status: 'error', value_num: null });
    expect(inputsOf(await flagFor(SITEMAP_RULE_ID))).toMatchObject({
      reason: 'child-unreachable',
      children_failed: [childB],
    });
  });

  it('records a gzipped sitemap as an unsupported reading without accusing the property', async () => {
    const gz = `https://${DOMAIN}/sitemap.xml.gz`;
    const { fetchImpl } = origin({
      [ROBOTS]: () => plain(`User-agent: *\nAllow: /\nSitemap: ${gz}\n`),
      [gz]: () => new Response(' binary', { status: 200, headers: { 'content-type': 'application/gzip' } }),
    });

    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(result.fired).toBe(0);
    expect(await readingFor('sitemap')).toMatchObject({ status: 'error', value_num: null });
    expect(detailOf(await readingFor('sitemap'))).toMatchObject({ reason: 'unsupported-encoding' });
  });
});

// --- the sweep --------------------------------------------------------------

describe('hygiene sweep', () => {
  it('identifies itself honestly and impersonates no crawler', async () => {
    const { fetchImpl, calls } = origin();
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.userAgent).toBe(HYGIENE_USER_AGENT);
      expect(call.userAgent).not.toMatch(/GPTBot|ClaudeBot|Googlebot|bingbot|PerplexityBot/i);
    }
  });

  it('fetches robots.txt once and shares it between the two checks that need it', async () => {
    const { fetchImpl, calls } = origin();
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(calls.filter((call) => call.url === ROBOTS)).toHaveLength(1);
  });

  it('keeps one property total failure from stopping the sweep', async () => {
    const good: HygieneAsset = { asset: 'northwind.example', domain: 'northwind.example' };
    const { fetchImpl } = stubOrigin({
      // meadow.example is routed nowhere at all: every request throws.
      'https://northwind.example/': () => html(page(600)),
      'https://northwind.example/robots.txt': () => plain('User-agent: *\nAllow: /\n'),
      'https://northwind.example/sitemap.xml': () => xml(urlset(80, 'northwind.example')),
      // The sampled pages are routed too, so this property is genuinely healthy
      // on all four checks. Left unrouted, page-structure would read nothing and
      // report 'unreachable' — correct, but it would make this test about the
      // fixture's gap rather than about the sweep surviving a dead origin.
      ...pageRoutes(80, 'northwind.example'),
    });

    const result = await runHygieneChecks(env, {
      assets: [ASSETS[0]!, good],
      fetchImpl,
      nowMs: NOW,
    });

    // All six checks ran, and a dead origin produced readings, not exceptions.
    // Two properties swept; the second is not lost to the first's failure.
    expect(result.checks).toBe(2 * HYGIENE_CHECKS.length);
    expect(result.failed).toEqual([]);
    expect(await readingFor('html-depth')).toMatchObject({ status: 'unreachable' });

    expect(await readingCount(`asset_id = 'northwind.example' AND status = 'ok'`)).toBe(HYGIENE_CHECKS.length);
  });

  it('keeps one reading per check per day when the sweep re-runs', async () => {
    const first = await runHygieneChecks(env, { assets: ASSETS, fetchImpl: origin().fetchImpl, nowMs: NOW });
    expect(first.checks).toBe(HYGIENE_CHECKS.length);
    await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: origin({ [SITEMAP]: () => xml(urlset(121)) }).fetchImpl,
      nowMs: NOW + 3_600_000,
    });

    expect(await readingCount(`asset_id = 'meadow.example'`)).toBe(HYGIENE_CHECKS.length);
    // The re-run replaces the day's reading rather than adding a second one.
    expect(await readingFor('sitemap')).toMatchObject({ value_num: 121 });
  });

  it('sweeps every domain-bearing property except asset #0 and retired ones', async () => {
    await changeSites(['acorn.example'], { status: 'retired' });
    try {
      const { fetchImpl, calls } = stubOrigin({});
      const result = await runHygieneChecks(env, { fetchImpl, nowMs: NOW });

      const swept = [...new Set(result.outcomes.map((outcome) => outcome.asset))].sort();
      // puffin.example is swept alongside pebble.example: the old domain stays
      // live to watch the redirect handoff, so both are domain-bearing.
      expect(swept).toEqual([
        'ferns.example',
        'meadow.example',
        'northwind.example',
        'pebble.example',
        'puffin.example',
      ]);
      expect(calls.some((call) => call.url.includes('os.example'))).toBe(false);
    } finally {
      await changeSites(['acorn.example'], { status: 'onboarding' });
    }
  });
});

// --- page structure ---------------------------------------------------------

describe('page structure parsing', () => {
  const URL = `https://${DOMAIN}/p/0`;

  it('reads a clean page as clean', () => {
    const parsed = parsePageStructure(cleanPage(URL), URL);
    expect(parsed).toMatchObject({
      title: 'Clean page',
      description: 'A description that exists.',
      h1Count: 1,
      canonicalElsewhere: false,
    });
    expect(structureFaults(parsed)).toEqual([]);
  });

  /** Every fault the parser can name has a page that breaks exactly that rule
   * and nothing else; a fault added without a fixture fails here. */
  it('fires exactly the one fault each fixture page breaks', () => {
    for (const fixture of STRUCTURAL_FIXTURES) {
      const faults = structureFaults(parsePageStructure(fixture.html(URL), URL));
      expect(faults).toEqual([fixture.fault]);
    }
  });

  it('does not read an absent canonical as a canonical elsewhere', () => {
    // No canonical at all is not a fault this check names: plenty of perfectly
    // good pages ship without one, and Google self-canonicalises. Only a
    // canonical that actively DISCLAIMS the page is evidence.
    const html = cleanPage(URL).replace(`<link rel="canonical" href="${URL}">`, '');
    const parsed = parsePageStructure(html, URL);
    expect(parsed.canonical).toBeNull();
    expect(structureFaults(parsed)).toEqual([]);
  });
});

describe('sameCanonicalTarget', () => {
  const URL = `https://${DOMAIN}/recipes/`;

  it('accepts the spellings that mean the same document', () => {
    for (const canonical of [
      `https://${DOMAIN}/recipes/`,
      `https://${DOMAIN}/recipes`,
      `https://${DOMAIN.toUpperCase()}/recipes/`,
      '/recipes/',
      `https://${DOMAIN}/recipes/#ingredients`,
    ]) {
      expect(sameCanonicalTarget(URL, canonical)).toBe(true);
    }
  });

  it('rejects a canonical that names another document', () => {
    for (const canonical of [
      `https://${DOMAIN}/other`,
      `https://other.example/recipes/`,
      `http://${DOMAIN}/recipes/`,
      `https://${DOMAIN}/recipes/?page=2`,
    ]) {
      expect(sameCanonicalTarget(URL, canonical)).toBe(false);
    }
  });

  it('treats query order as noise but query CONTENT as meaning', () => {
    expect(
      sameCanonicalTarget(`https://${DOMAIN}/x?b=2&a=1`, `https://${DOMAIN}/x?a=1&b=2`),
    ).toBe(true);
    expect(
      sameCanonicalTarget(`https://${DOMAIN}/x?a=1`, `https://${DOMAIN}/x?a=2`),
    ).toBe(false);
  });

  it('stays silent on a canonical it cannot parse at all', () => {
    // A canonical the URL parser THROWS on is not evidence the page is
    // disclaimed; it is evidence we could not tell, and accusing on a string we
    // did not understand is the one outcome that must not happen.
    expect(sameCanonicalTarget(URL, 'http://[')).toBe(true);
  });

  it('still calls a nonsense RELATIVE canonical a disclaimer', () => {
    // Different from the case above, and deliberately so: `:::not a url:::`
    // parses fine as a relative path, so the page really is pointing at another
    // (nonexistent) document. That is a fault worth naming, not an ambiguity.
    expect(sameCanonicalTarget(URL, ':::not a url:::')).toBe(false);
  });
});

describe('hygiene: page-structure', () => {
  /** Serve the supplied HTML and list those same URLs in the sitemap. */
  function structuralOrigin(pages: Record<string, string>): ReturnType<typeof stubOrigin> {
    const routes: Record<string, () => Response> = {
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () =>
        xml(
          `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
            Object.keys(pages)
              .map((url) => `<url><loc>${url}</loc></url>`)
              .join('') +
            `</urlset>`,
        ),
      ...BEACON_UP,
    };
    for (const [url, body] of Object.entries(pages)) routes[url] = () => html(body);
    return stubOrigin(routes);
  }

  const P = (n: number) => `https://${DOMAIN}/p/${n}`;

  it('reads the pages the directive check already fetched, and fetches nothing more', async () => {
    const pages = Object.fromEntries(
      [0, 1, 2].map((n) => [P(n), adCleanPage(P(n))]),
    );
    const { fetchImpl, calls } = stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () =>
        xml(
          `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
            [0, 1, 2].map((n) => `<url><loc>${P(n)}</loc></url>`).join('') +
            `</urlset>`,
        ),
      ...Object.fromEntries(
        Object.entries(pages).map(([url, body]) => [url, () => html(body)]),
      ),
      ...BEACON_UP,
    });

    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    // Each sampled page is fetched EXACTLY ONCE across both checks.
    for (const url of Object.keys(pages)) {
      expect(calls.filter((call) => call.url === url)).toHaveLength(1);
    }
  });

  it('records a clean sample as ok, with the pages it actually read', async () => {
    const pages = Object.fromEntries([0, 1, 2].map((n) => [P(n), adCleanPage(P(n))]));
    const { fetchImpl } = structuralOrigin(pages);
    const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    const reading = await readingFor('page-structure');
    expect(reading).toMatchObject({ status: 'ok', value_num: 3 });
    expect(result.fired).toBe(0);
  });

  it('clears missing ad alerts only for pages that add a Journey loader, without fetching scripts', async () => {
    const path = '/tags/00000000-0000-4000-8000-000000000000.js';
    const src = `//scripts.scriptwrapper.com${path}`;
    const first = structuralOrigin({
      [P(0)]: cleanPage(P(0)),
      [P(1)]: adCleanPage(P(1), 'https://faves.grow.me/main.js'),
      [P(2)]: adCleanPage(P(2), `https://scripts.scriptwrapper.com.example.com${path}`),
    });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl: first.fetchImpl, nowMs: NOW });

    const openAlerts = () =>
      flagRows('asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL', [DOMAIN, PAGE_STRUCTURE_RULE_ID]);
    const alerts = await openAlerts();
    expect(alerts.map((row) => row.metric).sort()).toEqual(['/p/0', '/p/1', '/p/2']);
    for (const row of alerts) {
      expect(JSON.parse(row.rule_inputs!)).toMatchObject({ failures: ['no-ad-script'] });
    }

    const second = structuralOrigin({
      [P(0)]: cleanPage(P(0)).replace(
        '</head>',
        `<script type="text/javascript" async="async" data-noptimize="1" data-cfasync="false" src="${src}"></script></head>`,
      ),
      [P(1)]: adCleanPage(P(1), `https:${src}`),
      [P(2)]: cleanPage(P(2), `<script data-src="${src}" src="//scripts.scriptwrapper.com/other.js"></script>`),
    });
    const result = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: second.fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(result.resolved).toBe(2);
    expect((await openAlerts()).map((row) => row.metric)).toEqual(['/p/2']);
    for (const { url } of [...first.calls, ...second.calls]) {
      expect([HOME, ROBOTS, SITEMAP, P(0), P(1), P(2), ...EGRESS_BEACONS]).toContain(url);
    }
  });

  it('neither raises nor clears missing ad alerts when the parser reaches a limit', async () => {
    const first = structuralOrigin({ [P(0)]: cleanPage(P(0)), [P(1)]: adCleanPage(P(1)) });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl: first.fetchImpl, nowMs: NOW });
    const second = structuralOrigin({
      [P(0)]: cleanPage(P(0), '<div>'.repeat(600) + '<script>adsbygoogle</script>'),
      [P(1)]: cleanPage(P(1), `<div ${'a '.repeat(100_001)}></div><script>other()</script>`),
    });
    const result = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: second.fetchImpl,
      nowMs: NOW + DAY_MS,
    });
    expect(result).toMatchObject({ fired: 0, resolved: 0 });
    const reading = await readingFor('page-structure', TOMORROW);
    expect(reading?.status).toBe('unreachable');
    expect(detailOf(reading).pages).toMatchObject([{ adScriptPresent: null }, { adScriptPresent: null }]);
    const open = await flagRows('asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL', [DOMAIN, PAGE_STRUCTURE_RULE_ID]);
    expect(open.map((row) => row.metric)).toEqual(['/p/0']);
  });

  it('raises per-page alerts for missing title, missing canonical, noindex, HTTP 500, and missing ad script, and auto-resolves each passing page', async () => {
    const pages = {
      [P(0)]: adCleanPage(P(0)).replace('<title>Clean page</title>', ''),
      [P(1)]: adCleanPage(P(1)).replace(`<link rel="canonical" href="${P(1)}">`, ''),
      [P(2)]: cleanPage(P(2)), // missing ad script because fixture meadow.example has mediavine-journey
    };
    const { fetchImpl } = structuralOrigin(pages);
    const first = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(first.fired).toBe(3);
    const open = await flagRows(
      `asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL`,
      [DOMAIN, PAGE_STRUCTURE_RULE_ID],
    );
    expect(open).toHaveLength(3);
    const byMetric = new Map(open.map((r) => [r.metric, JSON.parse(r.rule_inputs!) as { failures: string[] }]));
    expect(byMetric.get('/p/0')?.failures).toEqual(['no-title']);
    expect(byMetric.get('/p/1')?.failures).toEqual(['no-canonical']);
    expect(byMetric.get('/p/2')?.failures).toEqual(['no-ad-script']);

    // Night two: /p/0 passes, /p/1 returns HTTP 500, /p/2 stays missing ad script.
    const nightTwo = stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () =>
        xml(
          `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
            [0, 1, 2].map((n) => `<url><loc>${P(n)}</loc></url>`).join('') +
            `</urlset>`,
        ),
      [P(0)]: () => html(adCleanPage(P(0))),
      [P(1)]: () => status(500),
      [P(2)]: () => html(cleanPage(P(2))),
      ...BEACON_UP,
    });
    const second = await runHygieneChecks(env, { assets: ASSETS, fetchImpl: nightTwo.fetchImpl, nowMs: NOW + DAY_MS });
    expect(second.resolved).toBe(1);
    const remainingOpen = await flagRows(
      `asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL`,
      [DOMAIN, PAGE_STRUCTURE_RULE_ID],
    );
    expect(remainingOpen.map((r) => r.metric).sort()).toEqual(['/p/1', '/p/2']);
    expect((JSON.parse(remainingOpen.find((r) => r.metric === '/p/1')!.rule_inputs!) as { failures: string[] }).failures).toEqual(['http-500']);

    // Night three: /p/1 has X-Robots-Tag noindex, /p/2 adds AdSense adsbygoogle script and passes.
    const nightThree = stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () =>
        xml(
          `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">` +
            [0, 1, 2].map((n) => `<url><loc>${P(n)}</loc></url>`).join('') +
            `</urlset>`,
        ),
      [P(0)]: () => html(adCleanPage(P(0))),
      [P(1)]: () =>
        new Response(adCleanPage(P(1)), {
          status: 200,
          headers: { 'content-type': 'text/html', 'x-robots-tag': 'noindex' },
        }),
      [P(2)]: () => html(adCleanPage(P(2), 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js')),
      ...BEACON_UP,
    });
    const third = await runHygieneChecks(env, { assets: ASSETS, fetchImpl: nightThree.fetchImpl, nowMs: NOW + 2 * DAY_MS });
    expect(third.resolved).toBe(1);
    const finalOpen = await flagRows(
      `asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL`,
      [DOMAIN, PAGE_STRUCTURE_RULE_ID],
    );
    expect(finalOpen.map((r) => r.metric)).toEqual(['/p/1']);
    expect((JSON.parse(finalOpen[0]!.rule_inputs!) as { failures: string[] }).failures).toEqual(['noindex']);
  });

  const seedGa4LandingPages = (date: string, rows: LandingPageRow[]): Promise<void> => seedLandingPages(DOMAIN, date, rows);

  async function seedGscPages(date: string, rows: { page: string; clicks: number }[]): Promise<void> {
    const envelope = {
      schemaVersion: 1,
      provider: 'google',
      integration: 'gsc',
      report: 'page',
      asset: DOMAIN,
      credentialRef: 'test-account',
      propertyRef: `sc-domain:${DOMAIN}`,
      reportDate: date,
      collectedAt: `${date}T12:15:00.000Z`,
      dataState: 'provider-final',
      providerRows: rows.length,
      providerTruncated: false,
      pages: [
        {
          request: { startDate: date, endDate: date, dimensions: ['page'] },
          response: {
            rows: rows.map((row) => ({ keys: [row.page], clicks: row.clicks })),
          },
        },
      ],
    };
    const bytes = new TextEncoder().encode(JSON.stringify(envelope));
    const compressed = await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer();
    const objectKey = `raw/google/gsc/${DOMAIN}/page/${date}/test.json.gz`;
    await env.RAW_SIGNALS.put(objectKey, compressed, {
      httpMetadata: { contentType: 'application/json', contentEncoding: 'gzip' },
    });
    await storeArchiveRun({
      id: crypto.randomUUID(),
      asset: DOMAIN,
      integration: 'gsc',
      report: 'page',
      credential_ref: 'test-account',
      property_ref: `sc-domain:${DOMAIN}`,
      report_date: date,
      finished_at: `${date}T12:15:00.000Z`,
      data_state: 'provider-final',
      provider_rows: rows.length,
      request_count: 1,
      object_key: objectKey,
      content_sha256: await crypto.subtle.digest('SHA-256', compressed).then((buf) =>
        [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''),
      ),
      object_bytes: compressed.byteLength,
    });
  }

  async function seedDailyRevenue(days: { date: string; cents: number }[], source = 'mediavine-journey'): Promise<void> {
    await emptyTables(['revenue_observations']);
    for (const day of days) {
      await pgExecute(
        `INSERT INTO noticeos.revenue_observations (workspace_id, asset_id, source, account_ref, revenue_date, amount_minor, currency, run_ref, recorded_at)
         SELECT workspace_id, $1, $2, 'mv-1', $3::date, $4, 'USD', 'test-run', $5::timestamptz
           FROM noticeos.workspaces LIMIT 1`,
        [DOMAIN, source, day.date, day.cents, `${day.date}T12:00:00Z`],
      );
    }
  }

  it('checks the top 10 pages from stored GA4 landing-pages and calculates estimated daily dollars at risk', async () => {
    const yesterday = daysBefore(TODAY, 1);
    const twoDaysAgo = daysBefore(TODAY, 2);
    // 12 GA4 pages + (not set): top 10 by 28d sessions should be fetched; (not set) stays in denominator.
    const gaRows = Array.from({ length: 12 }, (_, idx) => ({
      landingPage: `/p/${idx}`,
      sessions: (12 - idx) * 100, // /p/0 = 1200 ... /p/9 = 300; /p/10 = 200, /p/11 = 100
    }));
    await seedGa4LandingPages(yesterday, [...gaRows, { landingPage: '(not set)', sessions: 200 }]);
    // Total sessions across all rows = (1200+1100+...+100) + 200 = 7800 + 200 = 8000.
    // Mean daily revenue = ($200 + $120) / 2 = $160/day.
    // /p/0 share = 1200 / 8000 = 0.15 => $24.00/day; /p/1 share = 1100 / 8000 = 0.1375 => $22.00/day.
    await seedDailyRevenue([
      { date: yesterday, cents: 20_000 },
      { date: twoDaysAgo, cents: 12_000 },
    ]);

    const routes: Record<string, () => Response> = {
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(3)),
      ...BEACON_UP,
    };
    for (let i = 0; i < 12; i += 1) {
      if (i === 0) routes[P(i)] = () => status(500);
      else if (i === 1) routes[P(i)] = () => html(adCleanPage(P(i)).replace('<title>Clean page</title>', ''));
      else routes[P(i)] = () => html(adCleanPage(P(i)));
    }
    const { fetchImpl, calls } = stubOrigin(routes);

    const res = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(res.outcomes.find((o) => o.check === 'page-structure')).toMatchObject({ fired: 2, status: 'error' });

    const pageCalls = calls.filter((c) => c.url.includes('/p/')).map((c) => c.url);
    expect(pageCalls).toHaveLength(TOP_PAGE_SAMPLE_SIZE);
    expect(pageCalls).not.toContain(P(10));
    expect(pageCalls).not.toContain(P(11));

    const open = await flagRows(`asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL`, [
      DOMAIN,
      PAGE_STRUCTURE_RULE_ID,
    ]);
    expect(open).toHaveLength(2);
    const p0Inputs = JSON.parse(open.find((r) => r.metric === '/p/0')!.rule_inputs!) as Record<string, unknown>;
    expect(p0Inputs).toMatchObject({
      pages_source: 'ga4',
      sessions_28d: 1200,
      asset_sessions_28d: 8000,
      mean_daily_revenue_usd: 160,
      estimated_daily_usd_at_risk: 24,
      estimated: true,
    });
    const p1Inputs = JSON.parse(open.find((r) => r.metric === '/p/1')!.rule_inputs!) as Record<string, unknown>;
    expect(p1Inputs).toMatchObject({
      estimated_daily_usd_at_risk: 22,
      estimated: true,
    });
  });

  it('falls back to top 10 GSC page clicks when GA4 has none and omits dollar estimate', async () => {
    const yesterday = daysBefore(TODAY, 1);
    const gscRows = Array.from({ length: 12 }, (_, idx) => ({
      page: P(idx),
      clicks: (12 - idx) * 50,
    }));
    await seedGscPages(yesterday, gscRows);
    await seedDailyRevenue([{ date: yesterday, cents: 15_000 }]);

    const routes: Record<string, () => Response> = {
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(0)),
      ...BEACON_UP,
    };
    for (let i = 0; i < 12; i += 1) {
      routes[P(i)] = i === 0 ? () => html(cleanPage(P(i))) : () => html(adCleanPage(P(i)));
    }
    const { fetchImpl, calls } = stubOrigin(routes);
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });

    expect(calls.filter((c) => c.url.includes('/p/'))).toHaveLength(TOP_PAGE_SAMPLE_SIZE);
    const [flag] = await flagRows(`asset_id = $1 AND rule_id = $2`, [DOMAIN, PAGE_STRUCTURE_RULE_ID]);
    const inputs = JSON.parse(flag!.rule_inputs!) as Record<string, unknown>;
    expect(inputs).toMatchObject({
      pages_source: 'gsc',
      failures: ['no-ad-script'],
      estimated_daily_usd_at_risk: null,
      estimated: false,
    });
  });

  it('checks ad script via configured lane register and omits ad-script failure and dollar estimate when no revenue source exists', async () => {
    await emptyTables(['revenue_observations']);
    const yesterday = daysBefore(TODAY, 1);
    await seedGa4LandingPages(yesterday, [{ landingPage: '/p/0', sessions: 500 }]);

    // Without revenue source or ad-network config: cleanPage (no ad script) passes cleanly!
    const cleanRoutes = stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(0)),
      [P(0)]: () => html(cleanPage(P(0))),
      ...BEACON_UP,
    });
    const noAds = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: cleanRoutes.fetchImpl,
      nowMs: NOW,
      laneRegister: { assets: {} },
    });
    expect(noAds.fired).toBe(0);

    // When configured with adsense in laneRegister (even with 0 revenue_observations), missing ad script alerts & omits dollars!
    const withAdsenseConfig = await runHygieneChecks(env, {
      assets: ASSETS,
      fetchImpl: cleanRoutes.fetchImpl,
      nowMs: NOW + DAY_MS,
      laneRegister: {
        assets: {
          [DOMAIN]: { adsense: { site: DOMAIN, status: 'live' } },
        },
      },
    });
    expect(withAdsenseConfig.outcomes.find((o) => o.check === 'page-structure')?.fired).toBe(1);
    const [flag] = await flagRows(`asset_id = $1 AND rule_id = $2`, [DOMAIN, PAGE_STRUCTURE_RULE_ID]);
    expect(JSON.parse(flag!.rule_inputs!)).toMatchObject({
      failures: ['no-ad-script'],
      estimated_daily_usd_at_risk: null,
      estimated: false,
    });
  });

  describe('missing and hidden pages', () => {
    const LISTED = P(50);
    const day = (n: number) => daysBefore(TODAY, -n);
    const hidden = (url: string) => () =>
      html(adCleanPage(url).replace('</head>', '<meta name="robots" content="noindex"></head>'));
    const working = (url: string) => () => html(adCleanPage(url));
    const openPaths = async () =>
      (await flagRows('asset_id = $1 AND rule_id = $2 AND resolved_at IS NULL', [DOMAIN, PAGE_STRUCTURE_RULE_ID]))
        .map((row) => row.metric).sort();
    const openInputs = async (path: string) =>
      JSON.parse((await flagRows('asset_id = $1 AND rule_id = $2 AND metric = $3 AND resolved_at IS NULL', [
        DOMAIN, PAGE_STRUCTURE_RULE_ID, path,
      ]))[0]!.rule_inputs!) as Record<string, unknown>;

    /** Night `n`: the busiest pages with their visits, those that came from
     * search, what each address answers and what the sitemap lists. */
    async function night(
      n: number,
      routes: Record<string, () => Response>,
      { busiest, visits = {}, searched = {}, listed = [LISTED], sitemap, hour = 0 }: {
        busiest?: string[];
        visits?: Record<string, number>;
        searched?: Record<string, number>;
        listed?: string[];
        sitemap?: () => Response;
        hour?: number;
      } = {},
    ) {
      await emptyTables(['archive_runs', 'archive_objects']);
      const sampled = busiest ?? Object.keys(routes).filter((url) => !url.endsWith('.xml'));
      await seedGa4LandingPages(day(n - 1), sampled.map((url, i) => ({
        landingPage: url.slice(`https://${DOMAIN}`.length),
        sessions: visits[url] ?? 40 - i,
      })));
      const fromSearch = Object.entries(searched).map(([page, clicks]) => ({ page, clicks }));
      if (fromSearch.length > 0) await seedGscPages(day(n - 1), fromSearch);
      const { fetchImpl, calls } = stubOrigin({
        [HOME]: () => html(page(800)),
        [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
        [SITEMAP]: sitemap ?? (() => xml(`<urlset>${listed.map((url) => `<url><loc>${url}</loc></url>`).join('')}</urlset>`)),
        [LISTED]: working(LISTED),
        ...routes,
        ...BEACON_UP,
      });
      const result = await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW + n * DAY_MS + hour * 3_600_000 });
      return { result, read: calls.map((call) => call.url) };
    }

    it('raises nothing for a page hidden from search that no sitemap lists and no check saw open', async () => {
      const bare = html(adCleanPage(P(1)).replace(/<link rel="canonical"[^>]*>/, '<meta name="robots" content="none">'));
      await night(0, { [P(0)]: hidden(P(0)), [P(1)]: () => bare.clone() });
      expect(await openPaths()).toEqual([]);
      expect(detailOf(await readingFor('page-structure')).pages).toMatchObject([
        { url: P(0), noindex: true, passed_over: 'hidden' },
        { url: P(1), noindex: true, passed_over: 'hidden' },
      ]);
    });

    it('still reports a hidden page that lost its title or its ads', async () => {
      await night(0, {
        [P(0)]: () => html(cleanPage(P(0)).replace('<title>Clean page</title>', '<meta name="robots" content="noindex">')),
      });
      expect((await openInputs('/p/0')).failures).toEqual(['no-title', 'no-ad-script']);
    });

    it('alerts when a page that was open to search becomes hidden', async () => {
      await night(0, { [P(0)]: working(P(0)) });
      await night(1, { [P(0)]: hidden(P(0)) });
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['noindex'], expected_by: 'earlier-check' });
    });

    it('does not take an earlier hidden reading as proof that the page was open to search', async () => {
      await night(0, { [P(0)]: hidden(P(0)) });
      await night(1, { [P(0)]: hidden(P(0)) });
      expect(await openPaths()).toEqual([]);
    });

    it('alerts on a hidden or missing page that the sitemap still lists', async () => {
      const slash = `${P(1)}/`;
      await night(0, { [P(0)]: hidden(P(0)), [P(1)]: () => status(404) }, { listed: [P(0), slash] });
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['noindex'], expected_by: 'sitemap' });
      expect(await openInputs('/p/1')).toMatchObject({ failures: ['http-404'], expected_by: 'sitemap' });
    });

    it('raises nothing for an address that no check saw working and no sitemap lists', async () => {
      await night(0, { [`https://${DOMAIN}/=@`]: () => status(404), [P(1)]: () => status(410), [P(2)]: working(P(2)) });
      expect(await openPaths()).toEqual([]);
      expect(await readingFor('page-structure')).toMatchObject({ status: 'ok', value_num: 1 });
    });

    it('alerts when a page that worked is gone, and holds the alert until the page is back', async () => {
      await night(0, { [P(0)]: working(P(0)), [P(1)]: working(P(1)) });
      const gone = { [P(0)]: () => status(404), [P(1)]: () => status(410) };
      await night(1, gone);
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['http-404'], expected_by: 'earlier-check' });
      expect(await openPaths()).toEqual(['/p/0', '/p/1']);
      // Running again the same day rewrites the day's reading, not the alert's proof.
      await night(1, gone);
      await night(2, { ...gone, [P(1)]: working(P(1)) });
      expect(await openPaths()).toEqual(['/p/0']);
    });

    it('keeps the proof an alert was raised on when a later run replaces the reading that gave it', async () => {
      const gone = { [P(0)]: () => status(404) };
      await night(0, { [P(0)]: working(P(0)) });
      await night(0, gone, { hour: 1 });
      expect(await openInputs('/p/0')).toMatchObject({ expected_by: 'earlier-check' });
      for (const n of [1, 2]) await night(n, gone);
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['http-404'], expected_by: 'earlier-check' });
    });

    it.each([404, 410])('alerts when a page people use answers %i although no check ever read it', async (code) => {
      const gone = { [P(0)]: () => status(code), [P(1)]: () => status(code) };
      await night(0, gone, { visits: { [P(0)]: BUSY_PAGE_VISITS, [P(1)]: BUSY_PAGE_VISITS - 1 } });
      expect(await openPaths()).toEqual(['/p/0']);
      expect(await openInputs('/p/0')).toMatchObject({
        failures: [`http-${code}`], expected_by: 'visits', expected_visits_28d: BUSY_PAGE_VISITS,
      });
      // Its visits run out once it is gone, and it leaves the busiest pages.
      await night(1, gone, { visits: { [P(0)]: 3 } });
      await night(2, gone, { busiest: [P(1)] });
      expect(await openInputs('/p/0')).toMatchObject({ expected_by: 'visits', expected_visits_28d: BUSY_PAGE_VISITS });
      await night(3, { [P(0)]: working(P(0)) });
      expect(await openPaths()).toEqual([]);
    });

    it('alerts when a page people find in search is hidden, and not when a busy page never was in search', async () => {
      const account = `https://${DOMAIN}/account`;
      const routes = { [P(0)]: hidden(P(0)), [account]: hidden(account) };
      await night(0, routes, {
        visits: { [P(0)]: 5000, [account]: 9000 },
        searched: { [P(0)]: BUSY_PAGE_VISITS, [account]: BUSY_PAGE_VISITS - 1 },
      });
      expect(await openPaths()).toEqual(['/p/0']);
      expect(await openInputs('/p/0')).toMatchObject({
        failures: ['noindex'], expected_by: 'search-visits', expected_visits_28d: BUSY_PAGE_VISITS,
      });
      await night(1, routes);
      expect(await openInputs('/p/0')).toMatchObject({ expected_by: 'search-visits', expected_visits_28d: BUSY_PAGE_VISITS });
    });

    it('counts visits from search for a missing page on a site without GA4', async () => {
      await night(0, { [P(0)]: () => status(404) }, { busiest: [], searched: { [P(0)]: 5000 } });
      expect(await openInputs('/p/0')).toMatchObject({ pages_source: 'gsc', expected_by: 'search-visits', expected_visits_28d: 5000 });
    });

    it('leaves an alert as it was while the page does not answer in time', async () => {
      await night(0, { [P(0)]: working(P(0)) });
      await night(1, { [P(0)]: () => status(404) });
      const timedOut = () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
      const { result } = await night(2, { [P(0)]: timedOut });
      expect(detailOf(await readingFor('page-structure', day(2))).pages).toMatchObject([{ url: P(0), http_status: null }]);
      expect(result.failed).toEqual([]);
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['http-404'], http_status: 404 });
    });

    it('alerts on a server error whatever is known about the page', async () => {
      await night(0, { [P(0)]: () => status(500) });
      expect((await openInputs('/p/0')).failures).toEqual(['http-500']);
    });

    it('alerts on every page when a release hides them all and empties the sitemap', async () => {
      const pages = Array.from({ length: TOP_PAGE_SAMPLE_SIZE }, (_, n) => P(n));
      await night(0, Object.fromEntries(pages.map((url) => [url, working(url)])), { listed: pages });
      await night(1, Object.fromEntries(pages.map((url) => [url, hidden(url)])), { listed: [] });
      expect(await openPaths()).toEqual(pages.map((_, n) => `/p/${n}`).sort());
    });

    it('neither closes nor raises an alert while the sitemap that listed the page cannot be read', async () => {
      const gone = { [P(0)]: () => status(404), [P(1)]: () => status(404) };
      await night(0, { [P(0)]: gone[P(0)]! }, { listed: [P(0)] });
      await night(1, gone, { sitemap: () => status(503) });
      expect(await openPaths()).toEqual(['/p/0']);
      await night(2, gone, { listed: [LISTED] });
      expect(await openPaths()).toEqual([]);
    });

    /** A sitemap index and the files it names, each listing these pages. */
    const files = (...lists: string[][]) => ({
      sitemap: () => xml(`<sitemapindex>${lists.map((_, i) => `<sitemap><loc>https://${DOMAIN}/map-${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`),
      routes: Object.fromEntries(lists.map((urls, i) => [
        `https://${DOMAIN}/map-${i}.xml`,
        () => xml(`<urlset>${urls.map((url) => `<url><loc>${url}</loc></url>`).join('')}</urlset>`),
      ])),
    });

    it('keeps the alert while the sitemap file that listed the page cannot be read', async () => {
      const gone = { [P(0)]: () => status(404) };
      const { sitemap, routes } = files([LISTED], [P(0)]);
      await night(0, { ...gone, ...routes }, { sitemap });
      expect(await openInputs('/p/0')).toMatchObject({ expected_by: 'sitemap' });
      await night(1, { ...gone, ...routes, [`https://${DOMAIN}/map-1.xml`]: () => status(503) }, { sitemap });
      expect(await openPaths()).toEqual(['/p/0']);
    });

    it('keeps the alert while the sitemap has more files than the check reads', async () => {
      const gone = { [P(0)]: () => status(404) };
      await night(0, gone, { listed: [P(0)] });
      const { sitemap, routes } = files(...Array.from({ length: 11 }, (_, i) => [i === 10 ? P(0) : P(200 + i)]));
      await night(1, { ...gone, ...routes }, { sitemap });
      expect(detailOf(await readingFor('sitemap', day(1)))).toMatchObject({ children_capped: true });
      expect(await openPaths()).toEqual(['/p/0']);
    });

    it('alerts on a missing page that only a later sitemap file lists, and keeps an older alert while a file fails', async () => {
      const gone = { [P(0)]: () => status(404) };
      const { sitemap, routes } = files(...Array.from({ length: 12 }, (_, i) => [i === 10 ? P(0) : P(200 + i)]));
      const first = await night(0, { ...gone, ...routes }, { sitemap });
      expect(await openInputs('/p/0')).toMatchObject({ failures: ['http-404'], expected_by: 'sitemap' });
      // It stops at the file that lists the page.
      expect(first.read).toContain(`https://${DOMAIN}/map-10.xml`);
      expect(first.read).not.toContain(`https://${DOMAIN}/map-11.xml`);
      // The count stays the one the first files gave.
      expect(detailOf(await readingFor('sitemap'))).toMatchObject({ urls: 10, children_capped: true });

      await night(1, { ...gone, ...routes, [`https://${DOMAIN}/map-10.xml`]: () => status(503) }, { sitemap });
      expect(await openPaths()).toEqual(['/p/0']);
      const without = files(...Array.from({ length: 12 }, (_, i) => [P(200 + i)]));
      await night(2, { ...gone, ...without.routes }, { sitemap: without.sitemap });
      expect(await openPaths()).toEqual([]);
    });

    it('ends the sitemap search of a slow site in time to save the page result, and counts the files left as unread', async () => {
      const gone = { [P(0)]: () => status(404), [P(1)]: () => status(404) };
      const { sitemap, routes } = files(...Array.from({ length: 40 }, (_, i) => [i === 12 ? P(0) : i === 39 ? P(1) : P(200 + i)]));
      await night(0, { ...gone, ...routes }, { sitemap });
      expect(await openPaths()).toEqual(['/p/0', '/p/1']);

      // Four seconds a file: the first ten take 40 of the site's 90 seconds.
      const now = Date.now;
      let waited = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => now() + waited);
      const limits = vi.spyOn(AbortSignal, 'timeout');
      const slow = Object.fromEntries(Object.entries(routes).map(([url, answer]) => [url, () => {
        waited += 4_000;
        return answer();
      }]));
      const { read, result } = await night(1, { ...gone, ...slow }, { sitemap });
      const shortest = Math.min(...limits.mock.calls.map(([ms]) => ms));
      vi.restoreAllMocks();

      expect(read).toContain(`https://${DOMAIN}/map-11.xml`);
      expect(read).not.toContain(`https://${DOMAIN}/map-12.xml`);
      // The last file is waited for no longer than the search has left.
      expect(shortest).toBeLessThanOrEqual(1_000);
      expect(result.failed).toEqual([]);
      expect(detailOf(await readingFor('page-structure', day(1))).pages).toHaveLength(2);
      expect(await openPaths()).toEqual(['/p/0', '/p/1']);
    });

    it('reads no further sitemap file on a night when every page works', async () => {
      const { sitemap, routes } = files(...Array.from({ length: 11 }, (_, i) => [P(200 + i)]));
      const { read } = await night(0, { [P(0)]: working(P(0)), ...routes }, { sitemap });
      expect(read).not.toContain(`https://${DOMAIN}/map-10.xml`);
    });

    it('keeps an alert that names no evidence while a sitemap file cannot be read', async () => {
      const older = async (path: string, failure: string) => insertFlag({
        asset: DOMAIN, kind: 'anomaly', severity: 'error', metric: path, message: 'page check failed',
        firedAt: `${day(-7)}T04:00:00.000Z`, ruleId: PAGE_STRUCTURE_RULE_ID, ruleInputs: JSON.stringify({ failures: [failure] }),
      });
      await older('/p/0', 'http-404');
      await older('/p/1', 'no-title');
      const gone = { [P(0)]: () => status(404), [P(1)]: () => status(404) };
      const { sitemap, routes } = files([LISTED], [P(0)]);
      await night(0, { ...gone, ...routes, [`https://${DOMAIN}/map-1.xml`]: () => status(503) }, { sitemap });
      expect(await openPaths()).toEqual(['/p/0']);
      const [flag] = await flagRows('asset_id = $1 AND metric = $2', [DOMAIN, '/p/0']);
      expect(flag).toMatchObject({ fired_at: `${day(-7)}T04:00:00.000Z`, resolved_at: null });
    });

    it('counts the visits a page has under the same address with a final slash', async () => {
      const guide = `https://${DOMAIN}/guide`;
      const searched = { [`${guide}/`]: 3000 };
      await night(0, { [guide]: hidden(guide), [`${guide}/`]: hidden(guide) }, { busiest: [guide], searched });
      expect(await openInputs('/guide')).toMatchObject({
        failures: ['noindex'], expected_by: 'search-visits', expected_visits_28d: 3000,
      });
    });

    it('does not count the visits of the address with a final slash when that page works', async () => {
      const guide = `https://${DOMAIN}/guide`;
      const working404 = { [guide]: () => status(404), [`${guide}/`]: working(`${guide}/`) };
      await night(0, working404, { busiest: [guide], searched: { [`${guide}/`]: 3000 } });
      await night(1, { ...working404, [guide]: hidden(guide) }, { busiest: [guide], searched: { [`${guide}/`]: 3000 } });
      expect(await openPaths()).toEqual([]);
    });

    it.each(['gsc/meadow.example/page', 'ga4/meadow.example/landing-pages'])('checks the pages when a stored %s file is damaged', async (report) => {
      const get = env.RAW_SIGNALS.get.bind(env.RAW_SIGNALS);
      const damaged = vi.spyOn(env.RAW_SIGNALS, 'get').mockImplementation((async (key: string) => {
        const object = await get(key);
        return key.startsWith(`raw/google/${report}/`) && object
          ? { ...object, body: new Response('not a gzip file').body }
          : object;
      }) as never);
      try {
        const { result } = await night(0, { [P(0)]: () => status(404), [LISTED]: () => status(500) }, {
          busiest: [P(0), LISTED], searched: { [P(0)]: 3000 },
        });
        expect(damaged).toHaveBeenCalledWith(expect.stringContaining(`raw/google/${report}/`));
        expect(result.failed).toEqual([]);
        expect(result.outcomes.map((outcome) => outcome.check)).toContain('page-structure');
        expect(await openPaths()).toContain(report.startsWith('gsc') ? '/p/50' : '/p/0');
      } finally {
        damaged.mockRestore();
      }
    });

    it('closes alerts raised before the check asked for evidence, whether or not the page is still busy', async () => {
      const missing = ['/=@', '/guides', '/guides/one', '/guides/two', '/guides/three'];
      const noindexed = ['/code/000000000', '/item/first', '/item/second', '/item/third-s'];
      const url = (path: string) => `https://${DOMAIN}${path}`;
      for (const path of [...missing, ...noindexed]) {
        const gone = missing.includes(path);
        await insertFlag({
          asset: DOMAIN,
          kind: 'anomaly',
          severity: 'error',
          metric: path,
          message: `page check failed on ${path}`,
          firedAt: `${day(-7)}T04:00:00.000Z`,
          ruleId: PAGE_STRUCTURE_RULE_ID,
          ruleInputs: JSON.stringify({
            url: url(path),
            path,
            http_status: gone ? 404 : 200,
            failures: [gone ? 'http-404' : 'noindex'],
            failure_labels: [gone ? 'HTTP 404' : 'noindex'],
            pages_source: 'ga4',
            pages_sampled: 10,
            ad_source_connected: true,
            sessions_28d: 3,
          }),
        });
      }
      const routes = Object.fromEntries([
        ...missing.map((path) => [url(path), () => status(404)] as const),
        ...noindexed.map((path) => [url(path), hidden(url(path))] as const),
      ]);
      // The missing addresses draw 1 to 6 visits. How busy the hidden pages are
      // is no evidence: hardly anyone reaches them from search.
      const { result } = await night(0, routes, {
        visits: Object.fromEntries([
          ...missing.map((path, i) => [url(path), [6, 4, 3, 2, 1][i]!] as const),
          ...noindexed.map((path) => [url(path), 5000] as const),
        ]),
        searched: Object.fromEntries([...missing, ...noindexed].map((path) => [url(path), 6])),
      });
      expect(result.resolved).toBe(missing.length + noindexed.length);
      expect(await openPaths()).toEqual([]);
    });

    it('rereads a page with an open alert after it leaves the busiest pages, until it passes', async () => {
      const broken = () => html(cleanPage(P(0)));
      await night(0, { [P(0)]: broken });
      const still = await night(1, { [P(0)]: broken, [P(1)]: working(P(1)) }, { busiest: [P(1)] });
      expect(still.read.filter((url) => url === P(0))).toHaveLength(1);
      expect(await openPaths()).toEqual(['/p/0']);
      expect(detailOf(await readingFor('page-structure', day(1)))).toMatchObject({ pages_sampled: 2, pages_rechecked: 1 });

      await night(2, { [P(0)]: working(P(0)), [P(1)]: working(P(1)) }, { busiest: [P(1)] });
      expect(await openPaths()).toEqual([]);
      const after = await night(3, { [P(0)]: working(P(0)), [P(1)]: working(P(1)) }, { busiest: [P(1)] });
      expect(after.read).not.toContain(P(0));
    });

    it('reads several pages at once, in the order they were chosen', async () => {
      const pages = Array.from({ length: TOP_PAGE_SAMPLE_SIZE }, (_, n) => P(n));
      await seedGa4LandingPages(day(-1), pages.map((url, n) => ({ landingPage: url.slice(`https://${DOMAIN}`.length), sessions: 100 - n })));
      const { fetchImpl } = stubOrigin({
        [HOME]: () => html(page(800)),
        [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
        [SITEMAP]: () => xml(urlset(0)),
        ...Object.fromEntries(pages.map((url) => [url, working(url)])),
        ...BEACON_UP,
      });
      let reading = 0;
      let most = 0;
      const slow: typeof fetch = async (input, init) => {
        if (!pages.includes(String(input))) return fetchImpl(input, init);
        most = Math.max(most, ++reading);
        // The first page answers last of its group.
        await new Promise((resolve) => setTimeout(resolve, String(input) === P(0) ? 30 : 5));
        reading -= 1;
        return fetchImpl(input, init);
      };
      await runHygieneChecks(env, { assets: ASSETS, fetchImpl: slow, nowMs: NOW });
      expect(most).toBe(4);
      expect((detailOf(await readingFor('page-structure')).pages as { url: string }[]).map((read) => read.url)).toEqual(pages);
    });

    it('rereads a limited number of pages a night and reaches every one in turn', async () => {
      const total = RECHECK_PAGE_LIMIT * 2 + 3;
      const pages = Array.from({ length: total }, (_, n) => P(100 + n));
      for (const url of pages) {
        await insertFlag({
          asset: DOMAIN,
          kind: 'anomaly',
          severity: 'error',
          metric: url.slice(`https://${DOMAIN}`.length),
          message: 'page check failed',
          firedAt: `${day(-1)}T04:00:00.000Z`,
          ruleId: PAGE_STRUCTURE_RULE_ID,
          ruleInputs: JSON.stringify({ failures: ['http-500'] }),
        });
      }
      const routes = Object.fromEntries(pages.map((url) => [url, () => status(500)]));
      const reread = new Set<string>();
      for (const n of [0, 1, 2]) {
        const { read } = await night(n, routes, { busiest: [LISTED] });
        const extra = read.filter((url) => pages.includes(url));
        expect(extra).toHaveLength(RECHECK_PAGE_LIMIT);
        extra.forEach((url) => reread.add(url));
      }
      expect(reread.size).toBe(total);
      expect(await openPaths()).toHaveLength(total);
    });
  });

  it('reports a sample it could not read as unreachable, never as ok', async () => {
    // An empty sitemap and no GA4/GSC archive leaves no pages to check.
    const { fetchImpl } = stubOrigin({
      [HOME]: () => html(page(800)),
      [ROBOTS]: () => plain(PERMISSIVE_ROBOTS),
      [SITEMAP]: () => xml(urlset(0)),
      ...BEACON_UP,
    });
    await runHygieneChecks(env, { assets: ASSETS, fetchImpl, nowMs: NOW });
    expect(await readingFor('page-structure')).toMatchObject({
      status: 'unreachable',
      value_num: 0,
    });
  });
});
