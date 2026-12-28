/** The panel tools of NoticeOS's MCP endpoint (served by hosted-mcp.mts): an
 * agent reads a site's published search, traffic and product data — the panel
 * the daily refresh builds — without a checkout, a file path or a provider
 * key. Each call is admitted for `evidence.read` in the workspace it names and
 * reads that workspace's panels only. Nothing here collects, spends or writes.
 *
 * The tools are offered where panels are on disk: a standalone installation
 * (standalone-mcp.mts), and the customer server, which publishes each
 * workspace's panels in that workspace's own folder (local-customer-agents.mjs).
 */
import { McpToolError } from './mcp-protocol.mjs';
import type { WorkspaceAdmission } from './workspace-admission.mjs';
import type { PostgresStore } from '../packages/postgres/src/store.mjs';
import { createPanelStore, PANEL_DOCUMENTS, PANEL_RULES, PanelReadError, type PanelDocument, type PanelRef } from './panel-store.mjs';
import { PANEL_QUERY_LIMITS, PanelQueryError, queryPanel } from './panel-query.mjs';
import { readSearchReview } from './panel-search-review.mjs';
import { PANEL_VERSION_KEEP_DAYS, panelVersionTime } from './panel-versions.mjs';

type Args = Record<string, unknown>;
/** The largest document part returned whole; anything larger is outlined. */
const DOCUMENT_BYTES = 64 * 1024;
const SQL_CHARS = 20_000;
const READ = Object.freeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });

function refuse(message: string): never { throw new McpToolError(message); }
function only(args: Args, allowed: readonly string[]): void {
  const unknown = Object.keys(args).filter(key => !allowed.includes(key));
  if (unknown.length) refuse(`invalid arguments: unknown ${unknown.join(', ')}`);
}
function textArg(args: Args, name: string, required: true): string;
function textArg(args: Args, name: string, required: false): string | null;
function textArg(args: Args, name: string, required: boolean): string | null {
  const value = args[name];
  if (value === undefined || value === null) return required ? refuse(`invalid arguments: ${name} is required`) : null;
  if (typeof value !== 'string' || !value.trim()) refuse(`invalid arguments: ${name} must be text`);
  return value;
}
function schema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required, additionalProperties: false };
}
const ASSET = Object.freeze({ type: 'string', description: 'The asset id, as list_panels names it, e.g. example.com.' });
const VERSION = Object.freeze({ type: 'string',
  description: `A panel version, as get_panel names it. Omit for the latest. Versions stay readable for ${PANEL_VERSION_KEEP_DAYS} days.` });

/** A JSON Pointer (RFC 6901) into `value`, or a refusal naming where it stopped. */
function pointAt(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  if (!pointer.startsWith('/')) refuse('invalid arguments: pointer must start with / (for example /items/0)');
  let at = value;
  const walked: string[] = [];
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    const next = Array.isArray(at) ? (/^(0|[1-9]\d*)$/u.test(key) ? at[Number(key)] : undefined)
      : at !== null && typeof at === 'object' && Object.hasOwn(at, key) ? (at as Args)[key] : undefined;
    if (next === undefined) refuse(`No ${key} at ${walked.length ? `/${walked.join('/')}` : 'the top'} of this document.`);
    walked.push(raw);
    at = next;
  }
  return at;
}
/** What a value is, in a few words, for an outline. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return `array of ${value.length}`;
  if (value !== null && typeof value === 'object') return `object with ${Object.keys(value).length} keys`;
  if (typeof value === 'string' && value.length > 120) return `text of ${value.length} characters`;
  return value;
}
/** A document part small enough to return, or an outline to narrow it by. */
function bounded(value: unknown): Args {
  const size = JSON.stringify(value)?.length ?? 0;
  if (size <= DOCUMENT_BYTES) return { value };
  const outline = Array.isArray(value) ? { length: value.length, first: shape(value[0]) }
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, shape(child)]))
      : shape(value);
  return { truncated: true, bytes: size, outline,
    note: `This part is ${Math.round(size / 1024)} KB; pass a pointer to one of the keys above (for example /${Array.isArray(value) ? '0' : Object.keys(value as Args)[0] ?? ''}).` };
}

export interface PanelToolContext { readonly proof: Request; readonly workspaceId: string; readonly operations: PanelOperations }
export interface PanelTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: Record<string, unknown>;
  run(context: PanelToolContext, args: Args): Promise<unknown>;
}

export interface PanelOperations {
  /** Runs `work` on the named workspace's panels, after fresh `evidence.read`
   * admission. A query may wait and then run for a while, so its result leaves
   * only after a second one; `admitted` is that check, for work that queues. */
  read<T>(proof: Request, workspaceId: string, work: PanelWork<T>): Promise<T>;
}
type PanelWork<T> = (store: ReturnType<typeof createPanelStore>, asOf: string, admitted: () => Promise<void>) => Promise<T>;
export interface PanelOperationsOptions {
  readonly admission: WorkspaceAdmission;
  /** Where a workspace's panels are published. */
  readonly root: (workspaceId: string) => string;
  /** The workspace's removed assets, which `list_panels` leaves out: their
   * last panel stays on disk and still answers by name. */
  readonly removedAssets?: (workspaceId: string) => Promise<ReadonlySet<string>>;
  readonly now?: () => Date;
}

/** The workspace's removed assets: archived, and no entry in the saved asset
 * list (`isRemovedAsset`, packages/contract/src/asset-lifecycle.ts). A list
 * never saved, or saved without its catalog, is the built-in copy, which
 * removes nothing. */
const REMOVED_ASSETS_SQL = `SELECT a.asset_id FROM noticeos.assets a
  JOIN noticeos.config_documents i ON i.workspace_id = a.workspace_id AND i.document_key = 'integrations'
 WHERE NOT a.is_os AND a.status = 'retired'
   AND jsonb_typeof(i.body::jsonb -> 'assets') = 'object' AND jsonb_typeof(i.body::jsonb -> 'catalog') = 'array'
   AND NOT (i.body::jsonb -> 'assets') ? a.asset_id`;

/** `removedAssets` read from the workspace's store, on the standalone and hosted profiles alike. */
export async function removedAssetIds(store: Pick<PostgresStore, 'inWorkspace'>, workspaceId: string): Promise<ReadonlySet<string>> {
  const rows = await store.inWorkspace(workspaceId, tx => tx.query<{ asset_id: string }>(REMOVED_ASSETS_SQL), { readOnly: true });
  return new Set(rows.map(row => row.asset_id));
}

export function createPanelOperations(options: PanelOperationsOptions): PanelOperations {
  const admission: WorkspaceAdmission = options.admission;
  const root = options.root;
  const removedAssets = options.removedAssets;
  const now = options.now ?? (() => new Date());
  if (typeof admission?.withAdmission !== 'function' || typeof root !== 'function') throw new Error('Panel configuration refused');
  return Object.freeze({
    read: <T,>(proof: Request, workspaceId: string, work: PanelWork<T>) => {
      const selection = { requestedWorkspaceId: workspaceId, correlationId: 'panels' };
      const admitted = () => admission.withAdmission('evidence.read', selection, proof, async () => {});
      return admission.withAdmission('evidence.read', selection, proof, async context => {
        admission.assertContext(context, 'evidence.read');
        try {
          const store = createPanelStore(root(context.workspaceId));
          const removed = removedAssets === undefined ? null : await removedAssets(context.workspaceId);
          const listed = removed === null || removed.size === 0 ? store
            : { ...store, sites: async () => (await store.sites()).filter(asset => !removed.has(asset)) };
          return await work(listed, now().toISOString(), admitted);
        } catch (error) {
          if (error instanceof PanelReadError || error instanceof PanelQueryError) throw new McpToolError(error.message);
          throw error;
        } finally {
          // A failure can quote the data too, so both answers wait for this.
          await admitted();
        }
      });
    },
  });
}

async function versionsOf(store: ReturnType<typeof createPanelStore>, ref: PanelRef) {
  return (await store.kept(ref.asset)).map(version => ({ version, builtAt: panelVersionTime(version), latest: version === ref.latestVersion }));
}

export const PANEL_MCP_TOOLS: readonly PanelTool[] = Object.freeze([
  { name: 'list_panels',
    description: 'Every asset with a published data panel: its latest version, when it was built and which report families need attention. '
      + 'A panel is one asset\'s Search Console, Analytics, Bing, DataForSEO, PostHog and Clarity reports, rebuilt daily as tables you can query. '
      + 'Start here, then get_panel.',
    inputSchema: schema({}), annotations: READ,
    async run({ proof, workspaceId, operations }, args) {
      only(args, []);
      return operations.read(proof, workspaceId, async (store, asOf) => {
        const panels: Args[] = [];
        for (const asset of await store.sites()) {
          const panel = await store.describe(await store.resolve(asset), asOf);
          panels.push({ asset, latestVersion: panel.version, builtAt: panel.builtAt, ageHours: panel.ageHours,
            families: panel.families.length, attention: panel.attention });
        }
        return { asOf, panels };
      });
    } },
  { name: 'get_panel',
    description: 'One version of an asset\'s panel: when it was built, each report family with its newest report day, its age today and how its '
      + 'collection stood, every table with its columns and row count, the versions kept, and the rules for reading the data. '
      + 'Read this before query_panel, and cite the version in any finding.',
    inputSchema: schema({ asset: ASSET, version: VERSION }, ['asset']), annotations: READ,
    async run({ proof, workspaceId, operations }, args) {
      only(args, ['asset', 'version']);
      const asset = textArg(args, 'asset', true), version = textArg(args, 'version', false);
      return operations.read(proof, workspaceId, async (store, asOf) => {
        const ref = await store.resolve(asset, version);
        const { tables, ...panel } = await store.describe(ref, asOf);
        return { ...panel,
          tables: tables.map(({ table, file, rows, bytes, columns }) => ({ table, file, rows, bytes, columns })),
          documents: Object.keys(PANEL_DOCUMENTS),
          versions: await versionsOf(store, ref),
          rules: PANEL_RULES,
          query: `query_panel runs one SELECT over these tables, e.g. SELECT * FROM ${tables[0]?.table ?? 'signal_trend_daily'} LIMIT 20.` };
      });
    } },
  { name: 'get_search_review',
    description: 'Read one weekly search review from a pinned panel. Includes the archived tracked-search requests where available, '
      + 'observed coverage, quality, aligned complete weeks for Search Console, Analytics and Bing, '
      + 'the largest click changes of Search Console and Bing pages and queries against the week before, '
      + 'the largest click changes of Search Console and Bing pages over the latest four weeks against the four before them, '
      + 'the pages with a row in every period of the earlier four weeks and none in the later four, '
      + 'the terms competitors rank for and the asset does not, the topics where an AI answer names a competitor and not the asset, '
      + 'and SQL to reproduce the numbers. '
      + 'Save the returned evidence with the review if it needs to outlive the panel version.',
    inputSchema: schema({ asset: ASSET, version: VERSION, report_date: { type: 'string', format: 'date',
      description: 'Only consider evidence through this date (YYYY-MM-DD). Defaults to the panel build date.' } }, ['asset']),
    annotations: READ,
    /** Resolve the asset and version once, within the caller's authorized workspace. */
    async run({ proof, workspaceId, operations }, args) {
      only(args, ['asset', 'version', 'report_date']);
      const asset = textArg(args, 'asset', true), version = textArg(args, 'version', false);
      const reportDate = textArg(args, 'report_date', false);
      return operations.read(proof, workspaceId, async (store, asOf) =>
        readSearchReview(store, await store.resolve(asset, version), asOf, reportDate));
    } },
  { name: 'query_panel',
    description: 'Run one read-only SQL SELECT (DuckDB dialect) over a panel version\'s tables, named as get_panel lists them '
      + '(e.g. posthog_web_vitals, gsc_page_query). Returns column names and types and at most max_rows rows, and says when it cut the result. '
      + `Filter and aggregate in SQL rather than paging raw rows. A query has ${PANEL_QUERY_LIMITS.seconds} seconds.`,
    inputSchema: schema({ asset: ASSET, version: VERSION,
      sql: { type: 'string', maxLength: SQL_CHARS, description: 'One SELECT statement (WITH … SELECT included).' },
      max_rows: { type: 'integer', minimum: 1, maximum: PANEL_QUERY_LIMITS.maxRows,
        description: `Rows to return at most; default ${PANEL_QUERY_LIMITS.defaultRows}.` } }, ['asset', 'sql']),
    annotations: READ,
    async run({ proof, workspaceId, operations }, args) {
      only(args, ['asset', 'version', 'sql', 'max_rows']);
      const asset = textArg(args, 'asset', true), version = textArg(args, 'version', false), sql = textArg(args, 'sql', true);
      if (sql.length > SQL_CHARS) refuse(`invalid arguments: sql is longer than ${SQL_CHARS} characters`);
      const maxRows = args.max_rows ?? PANEL_QUERY_LIMITS.defaultRows;
      if (!Number.isInteger(maxRows) || (maxRows as number) < 1 || (maxRows as number) > PANEL_QUERY_LIMITS.maxRows) {
        refuse(`invalid arguments: max_rows must be a whole number from 1 to ${PANEL_QUERY_LIMITS.maxRows}`);
      }
      return operations.read(proof, workspaceId, async (store, _asOf, admitted) => {
        const ref = await store.resolve(asset, version);
        const tables = await store.tables(ref);
        const result = await queryPanel({ folder: ref.folder, sql, maxRows: maxRows as number,
          tables: tables.map(({ table, stored }) => ({ table, file: stored })) }, admitted);
        return { asset, version: ref.version, latest: ref.version === ref.latestVersion, ...result, returned: result.rows.length,
          ...(result.truncated === 'rows' ? { note: `Cut at ${maxRows} rows; more rows match. Aggregate, filter or raise max_rows.` }
            : result.truncated === 'bytes' ? { note: 'Cut to keep the result readable; more rows match. Select fewer columns or aggregate.' } : {}) };
      });
    } },
  { name: 'read_panel_document',
    description: 'Read one of a panel version\'s JSON documents: executive (the findings fixed rules drew from the tables), summary (row counts '
      + 'and the provider archives behind each table), freshness (each report family\'s record) or report (the version\'s files and checksums). '
      + 'A large part comes back as an outline of its keys; pass pointer (a JSON Pointer such as /items/0) to read part of one.',
    inputSchema: schema({ asset: ASSET, version: VERSION,
      document: { type: 'string', enum: Object.keys(PANEL_DOCUMENTS) },
      pointer: { type: 'string', maxLength: 512, description: 'A JSON Pointer into the document; omit for all of it.' } }, ['asset', 'document']),
    annotations: READ,
    async run({ proof, workspaceId, operations }, args) {
      only(args, ['asset', 'version', 'document', 'pointer']);
      const asset = textArg(args, 'asset', true), version = textArg(args, 'version', false), document = textArg(args, 'document', true);
      if (!Object.hasOwn(PANEL_DOCUMENTS, document)) refuse(`invalid arguments: document is one of ${Object.keys(PANEL_DOCUMENTS).join(', ')}`);
      const pointer = args.pointer === undefined ? '' : typeof args.pointer === 'string' ? args.pointer : refuse('invalid arguments: pointer must be text');
      return operations.read(proof, workspaceId, async store => {
        const ref = await store.resolve(asset, version);
        const value = pointAt(await store.document(ref, document as PanelDocument), pointer);
        return { asset, version: ref.version, latest: ref.version === ref.latestVersion, document, pointer, ...bounded(value) };
      });
    } },
]);
export const PANEL_MCP_TOOL_NAMES: readonly string[] = Object.freeze(PANEL_MCP_TOOLS.map(tool => tool.name));
