import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkoutRelative, installationDir } from './installation.mts';

// The product is called Notice; an earlier name comes back one label or import
// at a time. Rule 1: no tracked text file says ReindexOS, bar tests, their
// data, settings and the historical records below. Rule 2: no import of
// `@reindex-os/`, and no `Reindex…` identifier or `x-reindex-` wire name in
// product code. Rule 3: the files of rule 1 do not call the product NoticeOS
// either, except in a code comment.
// Names that machines use keep `noticeos`, and the legacy names a running
// installation still carries are spelled in one registry module each
// (docs/06-operations.md § Legacy names).

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The old product name as a person reads it: `ReindexOS`, `Reindex OS`, the
 * lowercase `reindexos`, and the lockup's `Reindex<span …>OS</span>`. */
export const OLD_PRODUCT_NAME = /reindex(?:\s|<[^>]*>)*os\b/i;

/** The capitalised word standing alone, as a sentence used it for the product. */
export const OLD_SHORT_NAME = /(?<![-\w])Reindex(?![-\w])(?!\s+Ventures)/;

/** Historical records, each with why it keeps its original wording. */
export const HISTORICAL_PATHS = Object.freeze({
  'docs/reports/': 'Dated reports: a record of what was found under the name of the day.',
  'docs/artifacts/': 'Dated evidence: captures, measurements and the scripts that took them.',
});

/** Blocks that name the old product on purpose. */
export const SHARED_BLOCKS = Object.freeze([
  Object.freeze({
    file: 'docs/06-operations.md',
    begin: '<!-- legacy-names:begin -->',
    end: '<!-- legacy-names:end -->',
    why: 'The list of legacy names says what the product was called, once, so a contributor can recognize every old name still in use.',
  }),
]);

/** This installation's own folder, repo-relative with a trailing slash, or
 * null when it sits outside the checkout. Its documents are the owner's. */
const INSTALLATION_PREFIX = (() => {
  const relative = checkoutRelative(installationDir({ root: REPO_ROOT }), { root: REPO_ROOT });
  return path.isAbsolute(relative) ? null : `${relative}/`;
})();

const USER_VISIBLE_ROOTS = ['apps/tower/src/', 'apps/tower/shared/', 'apps/tower/public/'];
const USER_VISIBLE_FILES = ['apps/tower/index.html', 'apps/tower/viewport-audit.html'];
const TEXT = /\.(?:tsx?|mts|mjs|js|css|html|md|json|svg|txt)$/;

function tracked() {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  assert.equal(listed.status, 0, `git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split('\0').filter((name) => name !== '');
}

const historical = (file) => Object.keys(HISTORICAL_PATHS).some((prefix) => file.startsWith(prefix));
const ownersOwn = (file) => INSTALLATION_PREFIX !== null && file.startsWith(INSTALLATION_PREFIX);

export function inScope(file) {
  if (historical(file) || ownersOwn(file)) return false;
  if (USER_VISIBLE_FILES.includes(file)) return true;
  if (USER_VISIBLE_ROOTS.some((root) => file.startsWith(root))) return TEXT.test(file);
  return file.endsWith('.md');
}

const blank = (text) => text.replace(/[^\n]/g, ' ');

/** `text` with every shared block of `file` blanked, line count kept. */
function withoutSharedBlocks(file, text) {
  let out = text;
  for (const block of SHARED_BLOCKS.filter((entry) => entry.file === file)) {
    const start = out.indexOf(block.begin);
    const end = out.indexOf(block.end, start);
    if (start === -1 || end === -1) continue;
    out = out.slice(0, start) + blank(out.slice(start, end)) + out.slice(end);
  }
  return out;
}

/** Each line of `text` that still names the product by its old name. */
export function oldNameLines(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    if (OLD_PRODUCT_NAME.test(line) || OLD_SHORT_NAME.test(line)) {
      found.push({ line: index + 1, text: line.trim().slice(0, 160) });
    }
  });
  return found;
}

// ── rule 2: code, package and wire names ────────────────────────────────────

/** Product code: what ships, not what tests it. */
const PRODUCT_CODE_ROOTS = ['apps/tower/src/', 'apps/tower/shared/', 'apps/tower/worker/', 'apps/tower/vite/', 'apps/tower/e2e/',
  'workers/ingest/src/', 'packages/contract/src/', 'packages/mediavine/src/', 'scripts/'];
const PRODUCT_CODE_FILES = ['apps/tower/vite.config.ts', 'apps/tower/index.html', 'workers/ingest/wrangler.jsonc', 'apps/tower/wrangler.jsonc'];
const CODE = /\.(?:tsx?|mts|mjs|js|jsonc?|html|css)$/;
const TEST_FILE = /(?:\.test\.|\/test\/|-test\.|\.spec\.)/;

export function isProductCode(file) {
  if (historical(file) || ownersOwn(file) || TEST_FILE.test(file)) return false;
  if (PRODUCT_CODE_FILES.includes(file)) return true;
  return PRODUCT_CODE_ROOTS.some((root) => file.startsWith(root)) && CODE.test(file);
}

/** Names retired everywhere in product code, comments included. */
export const RETIRED_CODE_NAMES = Object.freeze([
  Object.freeze({ pattern: /@reindex-os\//, what: 'the old package scope (now @noticeos/)' }),
  Object.freeze({ pattern: /(?<![A-Za-z])[Rr]eindex[A-Z][A-Za-z]*/, what: 'a Reindex… identifier' }),
  Object.freeze({ pattern: /x-reindex-/i, what: 'an x-reindex- header or media type' }),
  Object.freeze({ pattern: /reindexos-/, what: 'a reindexos- name' }),
  Object.freeze({ pattern: /reindex-os-(?:tower|ingest)\b/, what: 'an old Worker name (now noticeos-tower / noticeos-ingest)' }),
  Object.freeze({ pattern: /(?:process\.)?env\.REINDEX_|<key>REINDEX_/, what: 'a direct read or write of a REINDEX_* variable (scripts/product-env.mts reads both names)' }),
]);

/** Legacy names written as LITERALS, each allowed only in the one module that
 * reads it for compatibility. A mention in a comment (in backticks) is prose. */
export const LEGACY_LITERALS = Object.freeze([
  Object.freeze({
    pattern: /["']REINDEX_[A-Z_]+["']/,
    registry: ['scripts/product-env.mts'],
    what: 'a pre-rename environment variable',
  }),
  Object.freeze({
    pattern: /["']reindex-os:/,
    registry: [],
    what: 'a retired browser storage key',
  }),
  Object.freeze({
    pattern: /["'](?:reindex_(?:source|asset|kind|rule|key|panel_asset|panel_date|push_asset|task_map_asset)|reindex-handoff)["']/,
    registry: ['packages/contract/src/task-metadata.mts'],
    what: 'a pre-rename task metadata key or handoff label',
  }),
  Object.freeze({
    pattern: /["']com\.reindexos\.local["']/,
    registry: [],
    what: 'the retired launchd label',
  }),
  // An older store's database and bucket names live in that installation's
  // own folder (resource-names.json), never in product code or the Worker
  // configs a stranger deploys.
  Object.freeze({
    pattern: /["']reindex-os-(?:central|raw-signals)["']/,
    registry: [],
    what: "a resource name only the owner's installation folder may keep",
  }),
]);

/** Each problem rule 2 finds in one file's text. */
export function codeNameProblems(file, text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const { pattern, what } of RETIRED_CODE_NAMES) {
      if (pattern.test(line)) found.push(`${file}:${index + 1}  ${what}: ${line.trim().slice(0, 140)}`);
    }
    for (const { pattern, registry, what } of LEGACY_LITERALS) {
      if (!registry.includes(file) && pattern.test(line)) found.push(`${file}:${index + 1}  ${what} outside ${registry[0] ?? 'the installation folder'}: ${line.trim().slice(0, 140)}`);
    }
  });
  return found;
}

// ── rule 3: the name before this one, where a person reads it ───────────────

/** `NoticeOS` as a name of its own, also as `Notice OS` and the lockup's
 * `Notice<span …>OS</span>`, the repository's earlier address included: not a request
 * header (`X-NoticeOS-Actor`) or a request name (`NoticeOS-Icons/1.0`). */
const EARLIER_NAME = /(?<!X-)\bNotice(?:\s|<[^>]*>)*OS\b(?!-[A-Z][a-z]+\/\d)/;

/** Text that keeps the earlier name, each in the one file that needs it, with
 * what depends on it. */
export const KEPT_TEXTS = Object.freeze([
  Object.freeze({
    file: 'workers/ingest/src/ntasks.ts',
    text: "EARLIER_NTASKS_APP_NAME = 'NoticeOS Tower'",
    why: 'An Ntasks older than API version 78 finds the app it already has for a Tower by this name and its address.',
  }),
  Object.freeze({
    file: 'packages/postgres/src/identity-engine.mts',
    text: "appName: 'NoticeOS'",
    why: "The sign-in library's own setting; no screen or message shows it.",
  }),
  Object.freeze({
    file: 'scripts/customer-postgres-roles.mjs',
    text: '# NoticeOS customer roles',
    why: "Marks the customer logins' rule in an installed pg_hba.conf.",
  }),
  Object.freeze({
    file: 'scripts/start-development.mjs',
    text: 'Foreground-only NoticeOS development runtime.',
    why: 'Marks a folder that the development start may reuse.',
  }),
  Object.freeze({
    file: 'apps/tower/worker/site-name-route.ts',
    text: '"user-agent": "NoticeOS asset name lookup"',
    why: 'The name a request sends; a site may allow it by name.',
  }),
  Object.freeze({
    file: 'apps/tower/public/design-system.html',
    text: 'name: "NoticeOS"',
    why: 'Readers of the exported design tokens know the file by it.',
  }),
  Object.freeze({
    file: 'docs/start/upgrade.md',
    text: '## Upgrading from NoticeOS',
    why: 'Tells an owner who knows the earlier name that this is the same product.',
  }),
  Object.freeze({
    file: 'docs/start/upgrade.md',
    text: 'GitHub forwards older links and existing checkouts from `notice-cx/NoticeOS`.',
    why: 'Tells an owner which address GitHub forwards.',
  }),
]);

/** Invented data that only tests load, and the settings in `config/`, which a
 * unit test may not read (scripts/test-config-isolation.mts). Their Markdown is
 * read all the same. */
const NOT_READ = ['db/fixtures/', 'db/postgres/tests/', 'config/'];
const BINARY = /\.(?:png|webp|ico|woff2?|zip)$/;

/** Every tracked text file, bar tests, `NOT_READ` and the records and folders
 * that keep their own wording. */
export function isRead(file) {
  if (historical(file) || ownersOwn(file) || BINARY.test(file)) return false;
  return inScope(file) || !(TEST_FILE.test(file) || NOT_READ.some((root) => file.startsWith(root)));
}

/** A comment that starts its line, by file type. A type without an entry has
 * none, so all of its text counts. */
const COMMENTS = [
  { files: /\.(?:tsx?|mts|mjs|js|jsonc|css)$/, comment: /^[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/.*$)/gm },
  { files: /\.html$/, comment: /^[ \t]*<!--[\s\S]*?-->/gm },
  { files: /\.sql$/, comment: /^[ \t]*--.*$/gm },
  { files: /(?:\.(?:ya?ml|sh|py|env|conf|dockerignore)|\/(?:Dockerfile|noticeos|pre-commit))$/, comment: /^[ \t]*#.*$/gm },
];

/** Each line of `file` that calls the product by its earlier name. Comments
 * count on a page and in a document, not in code. */
export function earlierNameLines(file, text) {
  const comment = inScope(file) ? undefined : COMMENTS.find(({ files }) => files.test(file))?.comment;
  const kept = KEPT_TEXTS.filter((entry) => entry.file === file);
  return (comment ? text.replace(comment, blank) : text).split('\n').flatMap((line, index) => {
    const rest = kept.reduce((left, entry) => left.replaceAll(entry.text, ''), line);
    return EARLIER_NAME.test(rest) ? [`${file}:${index + 1}  ${line.trim().slice(0, 160)}`] : [];
  });
}

const FILES = tracked();
const SCANNED = FILES.filter(isRead);
const CODE_FILES = FILES.filter(isProductCode);

test('the product-name rules read every text file, bar tests, their data and settings', () => {
  assert.ok(SCANNED.length > 300, `only ${SCANNED.length} files in scope — the listing did not resolve`);
  for (const file of ['apps/tower/index.html', 'apps/tower/src/components/BrandLockup.tsx', 'README.md', 'AGENTS.md', 'CONTEXT.md', 'docs/10-control-tower.md',
    'docs/.vitepress/config.mts', 'scripts/host-backup.mjs', 'deploy/compose/noticeos', 'packages/postgres/src/identity-engine.mts', '.github/actions/codebase-report/action.yml',
    'db/postgres/host/first-start.sh', 'package.json']) {
    assert.ok(SCANNED.includes(file), `${file} must be read by the rule`);
  }
  for (const file of ['scripts/os-setup.test.mjs', 'db/fixtures/invented-sites.json', 'config/integrations.json', 'apps/tower/public/brand/notice-design-system.zip']) {
    assert.ok(!isRead(file), `${file} is a test, its data, a setting or not text`);
  }
});

test('the rule sees every way the old name was written', () => {
  for (const sample of ['ReindexOS', 'the Reindex OS', 'reindexos-tokens.json', 'Reindex<span className="brand-os">OS</span>', "ReindexOS's own",
    'Reindex owns the credential store', "Check Reindex’s database"]) {
    assert.equal(oldNameLines(sample).length, 1, sample);
  }
  for (const sample of ['NoticeOS', 'reindex-os', 'reindex_key', 'reindex-os-central', 'Reindex Ventures',
    'X-Reindex-Runner-Door', 'ReindexSignIn']) {
    assert.deepEqual(oldNameLines(sample), [], sample);
  }
});

test('nothing a person reads calls the product by its old name', () => {
  const offenders = [];
  for (const file of SCANNED) {
    const text = withoutSharedBlocks(file, readFileSync(path.join(REPO_ROOT, file), 'utf8'));
    for (const hit of oldNameLines(text)) offenders.push(`${file}:${hit.line}  ${hit.text}`);
  }
  assert.deepEqual(offenders, [], `the product is Notice; rename these, or record a dated file in HISTORICAL_PATHS with its reason:\n${offenders.join('\n')}`);
});

test('every historical entry still names a tracked record', () => {
  for (const prefix of Object.keys(HISTORICAL_PATHS)) {
    // The public source deliberately omits private reports and evidence, so a
    // dated folder may be absent from a checkout; a named file may not.
    if (/^docs\/(?:reports|artifacts)\/$/u.test(prefix) && !FILES.some((file) => file.startsWith(prefix))) continue;
    assert.ok(FILES.some((file) => file.startsWith(prefix)), `${prefix} matches no tracked file; remove it from HISTORICAL_PATHS`);
  }
});

test('every shared block is still where its exception says', () => {
  for (const block of SHARED_BLOCKS) {
    const text = readFileSync(path.join(REPO_ROOT, block.file), 'utf8');
    const start = text.indexOf(block.begin);
    const end = text.indexOf(block.end, start);
    assert.ok(start !== -1 && end !== -1, `${block.file} no longer carries ${block.begin}…${block.end}`);
  }
});

test('the code-name rule reads the product code and leaves tests alone', () => {
  assert.ok(CODE_FILES.length > 300, `only ${CODE_FILES.length} code files in scope — the listing did not resolve`);
  for (const file of ['scripts/os-up.mjs', 'apps/tower/vite/runner-door.ts', 'workers/ingest/src/posthog-dumps.ts', 'packages/mediavine/src/index.ts',
    'apps/tower/src/lib/task-handoff.ts', 'scripts/os-migrate.mjs']) {
    assert.ok(CODE_FILES.includes(file), `${file} must be read by the code-name rule`);
  }
  for (const file of ['scripts/os-up.test.mjs', 'apps/tower/test/browser-storage.test.tsx', 'apps/tower/e2e/journeys.spec.ts']) {
    assert.ok(!CODE_FILES.includes(file), `${file} is a test; it may build a pre-rename shape on purpose`);
  }
});

test('the code-name rule sees every retired name, and lets the registries and the prose keep theirs', () => {
  for (const line of ['import { x } from "@reindex-os/contract";', 'function reindexLane() {}', 'mutation ReindexSignIn(', '"x-reindex-runner-door"',
    'https://reindexos-cache.internal/', 'process.env.REINDEX_OS_MANAGED', '<key>REINDEX_OS_HOME</key>', '"service": "reindex-os-ingest"']) {
    assert.equal(codeNameProblems('scripts/example.mjs', line).length, 1, line);
  }
  for (const line of ["const home = 'REINDEX_OS_HOME';", 'const key = "reindex-os:theme";', "metadata['reindex_key']", "label: 'reindex-handoff'",
    "const LABEL = 'com.reindexos.local';", "const DB_NAME = 'reindex-os-central';"]) {
    assert.equal(codeNameProblems('scripts/example.mjs', line).length, 1, line);
  }
  assert.deepEqual(codeNameProblems('scripts/product-env.mts', 'installationDir: { name: "NOTICEOS_INSTALLATION_DIR", legacy: "REINDEX_OS_INSTALLATION_DIR" },'), []);
  // Prose about the legacy names, and ids that stay ids, pass.
  for (const line of ['// a task filed before the rename carries `reindex_*` and `reindex-handoff`', "asset: 'reindex-os'", 'reindex-os-central',
    'Reindex Ventures LLC']) {
    assert.deepEqual(codeNameProblems('scripts/example.mjs', line), [], line);
  }
});

test('no product code uses a retired code, package or wire name', () => {
  const problems = CODE_FILES.flatMap((file) => codeNameProblems(file, readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  assert.deepEqual(problems, [], `rename these, or read the legacy name through its registry module:\n${problems.join('\n')}`);
});

test('no tracked file imports or names the old package scope', () => {
  const offenders = FILES.filter((file) => !historical(file) && !ownersOwn(file) && /\.(?:tsx?|mts|mjs|js|json|jsonc|ya?ml|md)$/.test(file))
    .filter((file) => file !== 'scripts/product-name.test.mjs')
    // The product's config documents are settings, read only by seed-validation
    // tests (scripts/test-config-isolation.mts); their prose is `config/**/*.md`.
    .filter((file) => !file.startsWith('config/') || file.endsWith('.md'))
    .filter((file) => /@reindex-os\//.test(readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  assert.deepEqual(offenders, [], 'the workspace scope is @noticeos/');
});

test('the rule sees the earlier name in what a person reads, and leaves the names machines use', () => {
  for (const line of ["say(`NoticeOS is running: ${url}`);", 'the NoticeOS stack', "NoticeOS's own report", 'Contributing to NoticeOS', '<title>NoticeOS</title>',
    'the NoticeOS Tower', 'the Notice OS', 'Notice<span className="brand-os">OS</span>', 'git clone https://github.com/notice-cx/NoticeOS']) {
    assert.equal(earlierNameLines('scripts/example.mjs', line).length, 1, line);
  }
  for (const line of ['git clone https://github.com/notice-cx/Notice', "--header 'X-NoticeOS-Actor: claude'", "'NoticeOS-Hygiene/1.0 (+https://www.notice.cx)'",
    'query NoticeOSSites {', 'docker pull ghcr.io/notice-cx/noticeos:main']) {
    assert.deepEqual(earlierNameLines('scripts/example.mjs', line), [], line);
  }
});

test('a comment is one only where the language says so, and only up to its end', () => {
  for (const [file, text] of [
    ['scripts/example.mjs', '  // the NoticeOS stack'], ['scripts/example.mts', '/** The NoticeOS stack,\n * and NoticeOS again.\n */'],
    ['deploy/compose/stack.yaml', '# The NoticeOS stack'], ['deploy/cloud/install.sh', '  # NoticeOS'], ['deploy/compose/Dockerfile', '# NoticeOS'],
    ['deploy/compose/noticeos', '# NoticeOS'], ['db/postgres/roles.sql', '-- NoticeOS roles'], ['apps/tower/vite/demo-head.html', '<!-- NoticeOS\n  NoticeOS -->'],
  ]) assert.deepEqual(earlierNameLines(file, text), [], `${file}: ${text}`);
  // Headings and list items of a document that a script writes are text.
  for (const [file, text] of [
    ['scripts/host-backup.mjs', '## Restore NoticeOS'], ['scripts/host-backup.mjs', '* Restore NoticeOS'], ['docs/example.md', '# NoticeOS'], ['deploy/example.txt', '# NoticeOS'],
    ['scripts/example.mjs', '/* Ready. */ say("NoticeOS is ready");'], ['scripts/example.mjs', '/* Ready.\n */\nsay("NoticeOS is ready");'],
    ['deploy/cloud/install.sh', 'echo "NoticeOS is ready"'], ['db/postgres/roles.sql', "RAISE EXCEPTION 'NoticeOS needs a role';"],
  ]) assert.equal(earlierNameLines(file, text).length, 1, `${file}: ${text}`);
});

test('a kept text is kept in its own file only', () => {
  for (const { file, text } of KEPT_TEXTS) {
    assert.deepEqual(earlierNameLines(file, text), [], file);
    assert.equal(earlierNameLines('apps/tower/src/example.tsx', text).length, 1, text);
  }
  assert.equal(earlierNameLines('workers/ingest/src/ntasks.ts', "label: 'NoticeOS Tower'").length, 1, 'another use in the same file');
});

test('nothing a person reads calls the product by its earlier name', () => {
  const offenders = SCANNED.flatMap((file) => earlierNameLines(file, withoutSharedBlocks(file, readFileSync(path.join(REPO_ROOT, file), 'utf8'))));
  assert.deepEqual(offenders, [], `the product is Notice; rename these, or name in KEPT_TEXTS what depends on the text:\n${offenders.join('\n')}`);
});

test('every kept text is still in its file', () => {
  for (const { file, text } of KEPT_TEXTS) {
    assert.ok(readFileSync(path.join(REPO_ROOT, file), 'utf8').includes(text), `${file} no longer says ${text}; remove it from KEPT_TEXTS`);
  }
});
