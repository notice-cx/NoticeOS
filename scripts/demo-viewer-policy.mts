/** One feature policy for the native server, Worker and browser. */
export const DEMO_READ_ONLY = 'Read only in this synthetic demo.';
export interface DemoViewerDescriptor {
  readonly version: 1;
  readonly synthetic: true;
  readonly release: string;
  readonly scenarioHash: string;
  readonly workspaceId: string;
  readonly cutoff: string;
  /** An actual completed generation receipt, never a response or file timestamp. */
  readonly generatedAt: string | null;
}

const KEYS = ['version', 'synthetic', 'release', 'scenarioHash', 'workspaceId', 'cutoff', 'generatedAt'];
function instant(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
export function validateDemoViewer(value: unknown): Readonly<DemoViewerDescriptor> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('The synthetic demo descriptor is invalid.');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== KEYS.length || KEYS.some(key => !Object.hasOwn(row, key))
    || row.version !== 1 || row.synthetic !== true
    || typeof row.release !== 'string' || !/^[a-f0-9]{40}$/u.test(row.release)
    || typeof row.scenarioHash !== 'string' || !/^[a-f0-9]{64}$/u.test(row.scenarioHash)
    || typeof row.workspaceId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(row.workspaceId)
    || !instant(row.cutoff) || (row.generatedAt !== null && !instant(row.generatedAt))) {
    throw new Error('The synthetic demo descriptor is invalid.');
  }
  return Object.freeze({ version: 1, synthetic: true, release: row.release, scenarioHash: row.scenarioHash,
    workspaceId: row.workspaceId, cutoff: row.cutoff, generatedAt: row.generatedAt as string | null });
}

export type DemoRequestPolicy = 'ordinary' | 'read' | 'config-capability' | 'task-capability' | 'descriptor' | 'refuse';
/** Reviewed stored-read tools; adding a tool requires a new explicit review. */
export const DEMO_MCP_READ_TOOLS: readonly string[] = Object.freeze(['list_properties', 'property_history', 'property_report', 'search_terms', 'research_lookup']);
export function demoMcpRequestAllowed(viewer: DemoViewerDescriptor | null, body: unknown): boolean {
  if (viewer === null) return true;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const row = body as Record<string, unknown>;
  if (row.jsonrpc !== '2.0') return false;
  // Both MCP eras' transport methods: the 2026-07-28 discovery and the
  // initialize handshake before it.
  if (['initialize', 'server/discover', 'notifications/initialized', 'ping', 'tools/list'].includes(String(row.method))) return true;
  if (row.method !== 'tools/call' || !row.params || typeof row.params !== 'object' || Array.isArray(row.params)) return false;
  const name = (row.params as Record<string, unknown>).name;
  return typeof name === 'string' && DEMO_MCP_READ_TOOLS.includes(name);
}
const STORED_GETS = new Set([
  '/api/health', '/api/wall', '/api/wall/feed', '/api/financials', '/api/settings',
  '/api/alerts/daily', '/api/alerts/history', '/api/alerts/rules', '/api/task-source', '/api/work',
  '/api/integrations', '/api/integrations/health', '/api/integrations/providers',
  '/api/integrations/mediavine/status', '/api/scheduled-jobs', '/api/workflows',
  // The demo server answers this one synthetically before any Worker; no provider is reached.
  '/api/ga4/realtime',
  // Owned native readers still pass the existing door and operator guards.
  '/api/runner/ingest/api/config-documents', '/api/runner/ingest/api/job-runs',
]);
const READ_POSTS = new Set(['/api/mcp', '/api/alerts/backtest']);
function boundedAsset(path: string): boolean {
  const match = path.match(/^\/api\/assets\/([^/]+)(?:\/(decisions|brief|watch-query-history))?$/u);
  if (!match) return false;
  try { return /^[a-z0-9][a-z0-9._-]{0,254}$/iu.test(decodeURIComponent(match[1]!)); }
  catch { return false; }
}
function taskRead(path: string): boolean {
  // The project list is the board's first read; without it every Tasks view waits forever.
  if (path === '/api/tasks' || path === '/api/tasks/projects') return true;
  const match = path.match(/^\/api\/tasks\/([^/]+)$/u);
  if (!match) return false;
  try { return /^[a-z0-9]+-{1,2}[a-z0-9]+(?:\.[0-9]+)*$/iu.test(decodeURIComponent(match[1]!)); }
  catch { return false; }
}
/** Query values never change feature mode; existing readers validate their own selectors. */
export function demoRequestPolicy(viewer: DemoViewerDescriptor | null, method: string, pathname: string): DemoRequestPolicy {
  if (viewer === null) return 'ordinary';
  if (method === 'GET') {
    if (pathname === '/api/demo-viewer') return 'descriptor';
    if (pathname === '/api/config') return 'config-capability';
    if (pathname === '/api/tasks/capabilities') return 'task-capability';
    if (STORED_GETS.has(pathname) || boundedAsset(pathname) || taskRead(pathname)) return 'read';
  }
  if (method === 'POST' && READ_POSTS.has(pathname)) return 'read';
  return 'refuse';
}

/** Read availability and write availability are independent, including for Tasks. */
export function viewerWritable(viewer: DemoViewerDescriptor | null, writable: boolean): boolean {
  return viewer === null && writable;
}

/** Preserve the reader's availability, source and failure facts; limit only writes. */
export function demoViewerCapabilities(viewer: DemoViewerDescriptor | null, pathname: string, body: unknown): unknown {
  if (viewer === null || !['/api/config', '/api/tasks/capabilities'].includes(pathname)) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('The demo capability response is invalid.');
  return { ...body, writable: false };
}

/** The same response contract before native and Worker dispatch. */
export function demoViewerReply(viewer: DemoViewerDescriptor | null, method: string, pathname: string): { status: number; body: unknown } | null {
  const policy = demoRequestPolicy(viewer, method, pathname);
  if (policy === 'ordinary' || policy === 'read' || policy === 'config-capability' || policy === 'task-capability') return null;
  return { status: policy === 'refuse' ? 403 : 200,
    body: policy === 'descriptor' ? viewer
      : { error: 'demo_read_only', detail: DEMO_READ_ONLY } };
}
