import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitepress';
import llmstxt, { copyOrDownloadAsMarkdownButtons } from 'vitepress-plugin-llms';

// The documentation site: the guides, screens and operations pages for the
// person who runs Notice, and the numbered design library beside them. It is served
// at the root of its own domain; `DOCS_BASE` and `DOCS_SITE` serve a copy elsewhere.

const repo = 'https://github.com/notice-cx/Notice';
// The sitemap needs the full URL. The llms plugin adds VitePress's base to the origin itself.
const site = new URL(process.env.DOCS_SITE ?? 'https://docs.notice.cx/');
const base = (process.env.DOCS_BASE ?? site.pathname).replace(/\/?$/u, '/');
const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The design library's sidebar is its index table in README.md, so the two cannot disagree.
const designItems = [...readFileSync(path.join(docsDir, 'README.md'), 'utf8').matchAll(/^\| \[([^\]]+)\]\(([0-9]{2}-[a-z0-9-]+)\.md\)/gmu)]
  .map(([, text, file]) => ({ text, link: `/${file}` }));

/** Pages that moved: the earlier address and the present one. Links to the earlier one stay on other sites, and GitHub Pages cannot redirect. */
const MOVED = { 'start/what-is-noticeos': 'start/what-is-notice', 'concepts/how-noticeos-thinks': 'concepts/how-notice-works' };

/** Leaves a page at each earlier address that forwards to the present one, with the section the link named, and the same for the Markdown copy.
 * The page is there twice, because GitHub Pages finds the address with a slash at its end only as a folder. */
function writeForwardingPages(outDir: string) {
  for (const [from, to] of Object.entries(MOVED)) {
    if (!existsSync(path.join(outDir, `${to}.html`))) throw new Error(`docs/.vitepress/config.mts forwards ${from} to ${to}, which is not a page.`);
    const address = new URL(`${base}${to}`, site).href;
    const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>This page has moved</title>
<link rel="canonical" href="${address}">
<script>location.replace(${JSON.stringify(`${base}${to}`)} + location.search + location.hash)</script>
<meta http-equiv="refresh" content="0; url=${base}${to}">
</head>
<body><p>This page has moved to <a href="${base}${to}">${address}</a>.</p></body>
</html>
`;
    mkdirSync(path.join(outDir, from), { recursive: true });
    for (const file of [`${from}.html`, `${from}/index.html`]) writeFileSync(path.join(outDir, file), page);
    writeFileSync(path.join(outDir, `${from}.md`), `This page has moved to ${address}.md\n`);
  }
}

/** A relative link that leaves docs/ points at the file on GitHub, where it exists; the source keeps the relative link so it also works there. */
function linksOutOfSite(md: { core: { ruler: { push(name: string, rule: (state: { env: { relativePath?: string }; tokens: Token[] }) => void): void } } }) {
  md.core.ruler.push('links-out-of-site', (state) => {
    const page = state.env.relativePath ?? '';
    const visit = (tokens: Token[]) => {
      for (const token of tokens) {
        if (token.children) visit(token.children);
        if (token.type !== 'link_open') continue;
        const href = token.attrGet('href');
        if (!href || /^[a-z]+:|^[#/]/iu.test(href)) continue;
        const [target, hash = ''] = href.split('#');
        const repoPath = path.posix.normalize(path.posix.join('docs', path.posix.dirname(page), target));
        if (repoPath.startsWith('docs/')) continue;
        const kind = target.endsWith('/') ? 'tree' : 'blob';
        token.attrSet('href', `${repo}/${kind}/main/${repoPath.replace(/\/$/u, '')}${hash ? `#${hash}` : ''}`);
      }
    };
    visit(state.tokens);
  });
}
type Token = { type: string; children: Token[] | null; attrGet(name: string): string | null; attrSet(name: string, value: string): void };

export default defineConfig({
  title: 'Notice',
  description: 'Install and use Notice, a Product Harness for running your products with AI agents.',
  base,
  sitemap: { hostname: new URL(base, site).href },
  lang: 'en-US',
  cleanUrls: true,
  lastUpdated: true,
  ignoreDeadLinks: false,
  // Dated evidence and private reports may sit in an installation's own checkout; they are never pages.
  srcExclude: ['artifacts/**', 'reports/**'],
  rewrites: { 'README.md': 'design.md' },
  head: [
    ['link', { rel: 'icon', href: `${base}favicon.svg` }],
    ['link', { rel: 'alternate', type: 'text/markdown', href: `${base}llms.txt`, title: 'llms.txt' }],
  ],
  // The llms plugin uses the home page for llms.txt and writes each section index as <section>.md.
  transformHead: ({ pageData: { relativePath } }) => {
    if (relativePath === 'index.md' || relativePath === '404.md') return [];
    const markdown = relativePath.replace(/\/index\.md$/u, '.md');
    return [['link', { rel: 'alternate', type: 'text/markdown', href: `${base}${markdown}` }]];
  },
  buildEnd: ({ outDir }) => writeForwardingPages(outDir),
  markdown: {
    config(md) {
      md.use(copyOrDownloadAsMarkdownButtons);
      md.use(linksOutOfSite);
    },
  },
  vite: {
    plugins: [llmstxt({ domain: site.origin, title: 'Notice', description: 'Install the self-hosted Notice Product Harness, connect your products and agents, and check the results of a release.' })],
  },
  themeConfig: {
    siteTitle: false,
    search: { provider: 'local' },
    nav: [
      { text: 'Start', link: '/start/what-is-notice' },
      { text: 'Guides', link: '/guides/add-your-first-site' },
      { text: 'The Tower', link: '/tower/' },
      { text: 'Operate', link: '/operate/daily-operations' },
      { text: 'Concepts', link: '/concepts/how-notice-works' },
      { text: 'Reference', link: '/reference/commands' },
      { text: 'Design', link: '/design' },
    ],
    sidebar: [
      {
        text: 'Start',
        items: [
          { text: 'What is Notice?', link: '/start/what-is-notice' },
          { text: 'Install in five minutes', link: '/start/quickstart' },
          { text: 'Install with an agent', link: '/start/install-with-an-agent' },
          { text: 'Install with Docker', link: '/start/install-with-docker' },
          { text: 'Install from source', link: '/start/install-from-source' },
          { text: 'Run with Docker', link: '/start/run-with-docker' },
          { text: 'Try the demo', link: '/start/try-the-demo' },
          { text: 'Upgrade an installation', link: '/start/upgrade' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Add your first product', link: '/guides/add-your-first-site' },
          { text: 'Connect data sources', link: '/guides/connect-data-sources' },
          { text: 'Connect Google', link: '/guides/connect-google' },
          { text: 'Connect a task project', link: '/guides/connect-a-task-project' },
          { text: 'Keep tasks in Ntasks', link: '/guides/keep-tasks-in-ntasks' },
          { text: 'Connect an agent', link: '/guides/connect-an-agent' },
          { text: 'Send your own report', link: '/guides/send-your-own-report' },
          { text: 'Record your releases', link: '/guides/record-your-releases' },
          { text: 'Measure your codebase', link: '/guides/measure-your-codebase' },
          { text: 'Record revenue and costs', link: '/guides/record-revenue-and-costs' },
          { text: 'Set up the TV dashboard', link: '/guides/arrange-the-wall' },
          { text: 'Find a report', link: '/guides/choose-your-view' },
        ],
      },
      {
        text: 'The Tower',
        items: [
          { text: 'What the Tower is', link: '/tower/' },
          { text: 'Home', link: '/tower/home' },
          { text: 'Workflows', link: '/tower/workflows' },
          { text: 'Portfolio', link: '/tower/sites' },
          { text: 'Bot Detector', link: '/tower/bot-detector' },
          { text: 'Alerts', link: '/tower/alerts' },
          { text: 'Tasks', link: '/tower/tasks' },
          { text: 'Agents', link: '/tower/agents' },
          { text: 'Money', link: '/tower/financials' },
          { text: 'System health', link: '/tower/health' },
          { text: 'Integrations', link: '/tower/integrations' },
          { text: 'Settings', link: '/tower/settings' },
          { text: 'The Wall', link: '/tower/wall' },
        ],
      },
      {
        text: 'Operate',
        items: [
          { text: 'Daily operations', link: '/operate/daily-operations' },
          { text: 'Backups and restore', link: '/operate/backups-and-restore' },
          { text: 'Scheduled jobs', link: '/operate/scheduled-jobs' },
          { text: 'Budgets and the kill switch', link: '/operate/budgets-and-the-kill-switch' },
          { text: 'Secrets and credentials', link: '/operate/secrets-and-credentials' },
          { text: 'Troubleshooting', link: '/operate/troubleshooting' },
        ],
      },
      {
        text: 'Concepts',
        items: [
          { text: 'How Notice works', link: '/concepts/how-notice-works' },
          { text: 'Alerts', link: '/concepts/alerts' },
          { text: 'Attribution and measurement', link: '/concepts/attribution-and-measurement' },
          { text: 'Tasks and agents', link: '/concepts/tasks-and-agents' },
          { text: 'Glossary', link: '/concepts/glossary' },
        ],
      },
      {
        text: 'Reference',
        items: [
          { text: 'Commands', link: '/reference/commands' },
          { text: 'Configuration', link: '/reference/configuration' },
          { text: 'Release policy', link: '/reference/release-policy' },
        ],
      },
      {
        text: 'Design library',
        collapsed: true,
        items: [{ text: 'Overview', link: '/design' }, ...designItems, { text: 'Brand', link: '/brand' }],
      },
    ],
    socialLinks: [{ icon: 'github', link: repo }],
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: 'Edit this page on GitHub' },
    footer: { message: 'Released under the AGPL-3.0 license.', copyright: 'Notice' },
    outline: { level: [2, 3] },
    llms: { copyText: 'Copy page', copiedText: 'Copied', viewMarkdownText: 'View as Markdown', openInAIText: 'Open in {provider}' },
  },
});
