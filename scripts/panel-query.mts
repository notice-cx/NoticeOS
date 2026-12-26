/** One read-only SQL query over one panel version, for the panel tools
 * (panel-mcp.mts).
 *
 * Bounded. Each query runs in its own child process with a JavaScript heap
 * limit and a wall-time limit, and DuckDB inside it runs in memory with one
 * thread, a memory limit and a spill limit. It may read only the version's
 * folder and its own spill folder, loads no extension and cannot change a
 * setting. A query is admitted only when it is one statement that DuckDB
 * plans as a SELECT; COPY, ATTACH, SET, INSTALL and the like never run.
 *
 * Each table is a view over one of the version's CSV files, read where it is
 * stored (`x.csv` or `x.csv.gz`). Results stream back until the row or byte
 * limit, and a cut result says so.
 */
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedDirectly } from './invoked-directly.mjs';

const MODULE = fileURLToPath(import.meta.url);
const JOB_FLAG = '--panel-query';

export const PANEL_QUERY_LIMITS = Object.freeze({
  /** Rows returned when the caller names none, and the most it may name. */
  defaultRows: 200,
  maxRows: 2000,
  /** The serialized rows a result may carry. */
  resultBytes: 256 * 1024,
  seconds: 30,
  heapMb: 512,
  duckdbMemoryMb: 512,
  spillMb: 1024,
  /** Queries one process runs at once; the rest wait their turn. */
  concurrent: 2,
});

export interface PanelTable {
  /** The SQL name, e.g. `posthog_web_vitals`. */
  readonly table: string;
  /** Where the file is stored now, inside the version's folder. */
  readonly file: string;
}
export interface PanelQueryInput {
  readonly folder: string;
  readonly tables: readonly PanelTable[];
  readonly sql: string;
  readonly maxRows: number;
  /** A shorter wall-time limit than PANEL_QUERY_LIMITS.seconds; tests set it. */
  readonly seconds?: number;
}
export interface PanelQueryResult {
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  readonly rows: readonly unknown[][];
  readonly truncated: false | 'rows' | 'bytes';
  readonly ms: number;
}

/** A refusal or failure the caller can act on, worded for an agent. */
export class PanelQueryError extends Error {}
type Outcome = { type: 'result'; result: PanelQueryResult } | { type: 'failure'; refused: boolean; message: string };

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
function sqlName(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

const INTEGER_TYPES = new Set(['BIGINT', 'UBIGINT', 'HUGEINT', 'UHUGEINT']);
/** JSON rows as DuckDB gives them, with whole numbers and decimals that fit a
 * JavaScript number turned back into numbers. */
function jsonValue(value: unknown, type: string): unknown {
  if (typeof value !== 'string') return value;
  if (INTEGER_TYPES.has(type)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (type.startsWith('DECIMAL')) {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  return value;
}

/** The child's side: run one query and send back its result or its failure. */
async function runQuery(query: PanelQueryInput, spill: string): Promise<PanelQueryResult> {
  const started = performance.now();
  const input = { ...query, folder: path.resolve(query.folder) };
  const { DuckDBInstance, StatementType } = await import('@duckdb/node-api');
  const instance = await DuckDBInstance.create(':memory:', {
    threads: '1',
    memory_limit: `${PANEL_QUERY_LIMITS.duckdbMemoryMb}MiB`,
    temp_directory: spill,
    max_temp_directory_size: `${PANEL_QUERY_LIMITS.spillMb}MiB`,
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  });
  const connection = await instance.connect();
  try {
    for (const { table, file } of input.tables) {
      const stored = path.join(input.folder, file);
      if (path.dirname(stored) !== input.folder) throw new PanelQueryError(`${file} is not a file of this version.`);
      // The writers' dialect, stated: DuckDB guesses it from the file's first
      // rows, and a file whose first quoted field comes later reads as unquoted.
      await connection.run(`CREATE VIEW ${sqlName(table)} AS SELECT * FROM read_csv(${sqlString(stored)}, header = true, delim = ',', quote = '"', escape = '"')`);
    }
    await connection.run(`SET allowed_directories = [${[input.folder, spill].map(folder => sqlString(`${folder}${path.sep}`)).join(', ')}]`);
    await connection.run('SET enable_external_access = false');
    await connection.run('SET lock_configuration = true');

    const extracted = await connection.extractStatements(input.sql);
    if (extracted.count !== 1) throw new PanelQueryError(`Send exactly one SELECT statement; this text holds ${extracted.count}.`);
    const prepared = await extracted.prepare(0);
    if (prepared.statementType !== StatementType.SELECT) throw new PanelQueryError('Only a SELECT statement runs here (WITH … SELECT included).');
    const result = await prepared.stream();
    const names = result.columnNames();
    const types = result.columnTypes().map(type => type.toString());
    const rows: unknown[][] = [];
    let bytes = 0;
    let truncated: PanelQueryResult['truncated'] = false;
    read: for await (const chunk of result.yieldRowsJson()) {
      for (const raw of chunk) {
        if (rows.length === input.maxRows) { truncated = 'rows'; break read; }
        const row = raw.map((value, index) => jsonValue(value, types[index]!));
        bytes += JSON.stringify(row).length + 1;
        if (bytes > PANEL_QUERY_LIMITS.resultBytes) { truncated = 'bytes'; break read; }
        rows.push(row);
      }
    }
    return { columns: names.map((name, index) => ({ name, type: types[index]! })), rows, truncated,
      ms: Math.round(performance.now() - started) };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

function serveQuery(): void {
  process.on('disconnect', () => process.exit(1));
  process.once('message', (message: { input: PanelQueryInput; spill: string }) => {
    runQuery(message.input, message.spill).then(
      result => process.send!({ type: 'result', result }, () => process.exit(0)),
      (error: unknown) => process.send!({
        type: 'failure', refused: error instanceof PanelQueryError,
        message: error instanceof Error ? error.message : String(error),
      }, () => process.exit(1)),
    );
  });
}

/** A DuckDB message as an agent can read it: no path of this machine in it. */
function shown(message: string, folder: string, spill: string): string {
  const text = message.replaceAll(`${spill}${path.sep}`, '').replaceAll(spill, '<spill>')
    .replaceAll(`${folder}${path.sep}`, '').replaceAll(folder, '<panel>');
  return /out of memory/iu.test(text)
    ? `The query needed more than its ${PANEL_QUERY_LIMITS.duckdbMemoryMb} MB of memory. Aggregate or filter more, or select fewer columns.`
    : text;
}

let running = 0;
const waiting: (() => void)[] = [];
async function turn(): Promise<() => void> {
  if (running >= PANEL_QUERY_LIMITS.concurrent) await new Promise<void>(resolve => waiting.push(resolve));
  running += 1;
  return () => { running -= 1; waiting.shift()?.(); };
}

/** Run one query in its own bounded child process. `admitted` runs when the
 * query's turn comes, and rejects for a caller that lost its access while the
 * query waited; the query then never starts. */
export async function queryPanel(input: PanelQueryInput, admitted?: () => Promise<void>): Promise<PanelQueryResult> {
  const seconds = Math.min(input.seconds ?? PANEL_QUERY_LIMITS.seconds, PANEL_QUERY_LIMITS.seconds);
  const folder = path.resolve(input.folder);
  const release = await turn();
  const spill = path.join(os.tmpdir(), `noticeos-panel-query-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await admitted?.();
    await fs.mkdir(spill, { recursive: true });
    const child = fork(MODULE, [JOB_FLAG], {
      execArgv: [`--max-old-space-size=${PANEL_QUERY_LIMITS.heapMb}`],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (text: string) => { stderr = `${stderr}${text}`.slice(-4096); });
    const reply: { outcome: Outcome | null } = { outcome: null };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, seconds * 1000);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
      child.on('close', (code, signal) => resolve({ code, signal })));
    child.on('error', () => { /* `close` follows and the outcome stays empty. */ });
    child.on('message', message => { reply.outcome = message as Outcome; });
    child.send({ input, spill });
    const { signal } = await exited;
    clearTimeout(timer);
    const settled = reply.outcome;
    if (settled?.type === 'result') return settled.result;
    if (settled?.type === 'failure') throw new PanelQueryError(shown(settled.message, folder, spill));
    if (timedOut) throw new PanelQueryError(`The query ran longer than ${seconds} seconds and was stopped. Filter or aggregate more.`);
    if (/heap out of memory|allocation failed/iu.test(stderr) || signal === 'SIGABRT') {
      throw new PanelQueryError(`The result needed more than ${PANEL_QUERY_LIMITS.heapMb} MB of memory. Return fewer or narrower rows.`);
    }
    throw new Error(`The panel query stopped unexpectedly (${signal ?? 'no result'}).`);
  } finally {
    await fs.rm(spill, { recursive: true, force: true });
    release();
  }
}

if (invokedDirectly(process.argv[1], import.meta.url) && process.argv[2] === JOB_FLAG && typeof process.send === 'function') {
  serveQuery();
}
