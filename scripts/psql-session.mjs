// The psql transport: how the database scripts reach a Postgres. It connects
// where its caller says and knows no migration, model or cluster, so a command
// that must not reach those (scripts/customer-delete.mjs) can load it.
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import { findPsql, MINIMUM_MAJOR } from './postgres-tools.mjs';

/** This machine cannot run a server: no binaries, an old version, or the OS
 * refused one (a sandbox without shared memory). Distinct from a failure of
 * the SQL under test, which is a plain Error. */
export class PostgresUnavailable extends Error {}

/** A psql command that failed; `message` carries psql's own words, and
 * `output` what it printed before it stopped. */
export class PsqlError extends Error {
  constructor(message, output = '') {
    super(message);
    this.output = output;
  }
}

/** The client alone: psql, 15 or later. */
export function requireClient(tools) {
  if (!tools?.psql) throw new PostgresUnavailable('no psql on this machine; install the Postgres client (psql 15 or later)');
  if (!(tools.major >= MINIMUM_MAJOR)) {
    throw new PostgresUnavailable(`PostgreSQL ${MINIMUM_MAJOR} or later is required; this machine has ${tools.version}`);
  }
  return tools;
}

/** One libpq keyword/value pair, quoted. */
export const pair = (key, value) => `${key}='${String(value).replace(/\\/gu, '\\\\').replace(/'/gu, "\\'")}'`;

/** How long a psql child waits to connect, in seconds. The operator's own
 * commands keep 5, so a wrong address is told within seconds; a throwaway
 * cluster's sessions wait 30, so a proof on a busy machine fails on what it
 * proves and not on connection time. */
export const OPERATOR_CONNECT_SECONDS = 5;
export const THROWAWAY_CONNECT_SECONDS = 30;

/** The environment every psql child gets: this process's, minus anything
 * libpq reads to decide where to connect or what to present, and a connect
 * wait of `connectSeconds` (the operator's unless a throwaway cluster's
 * session passes its own). */
export function psqlEnvironment(base = process.env, { connectSeconds = OPERATOR_CONNECT_SECONDS } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (!/^PG/u.test(key) && key !== 'DATABASE_URL') env[key] = value;
  }
  return {
    ...env,
    LC_ALL: 'C',
    PGPASSFILE: os.devNull,
    PGSERVICEFILE: os.devNull,
    PGCONNECT_TIMEOUT: String(connectSeconds),
    PGAPPNAME: 'noticeos-dev',
  };
}

/** One psql variable value, as the text Postgres will cast. */
export function variableText(name, value) {
  if (!/^[a-z_][a-z0-9_]*$/iu.test(name)) throw new TypeError(`psql variable ${name}: letters, digits and _ only`);
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) return String(value);
    throw new TypeError(`${name}: ${value} is not a safe integer; pass decimals and large numbers as strings or BigInt`);
  }
  if (value instanceof Date) return value.toISOString();
  throw new TypeError(`${name}: write NULL in the SQL; a variable is text, a number, a BigInt, a boolean or a Date`);
}

/** Parse CSV (RFC 4180) as COPY writes it: an unquoted empty field is NULL,
 * a quoted one the empty string. */
export function parseCsv(text) {
  const records = [];
  let record = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  let i = 0;
  const endField = () => {
    record.push(field === '' && !wasQuoted ? null : field);
    field = '';
    wasQuoted = false;
  };
  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (char === '"') quoted = false;
      else field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      wasQuoted = true;
    } else if (char === ',') {
      endField();
    } else if (char === '\n') {
      endField();
      records.push(record);
      record = [];
    } else if (char !== '\r') {
      field += char;
    }
    i += 1;
  }
  if (field !== '' || wasQuoted || record.length) {
    endField();
    records.push(record);
  }
  if (records.length === 0) return [];
  const [header, ...rows] = records;
  return rows.map((values) => Object.fromEntries(header.map((name, index) => [name, values[index] ?? null])));
}

/** A psql child's environment: the clean one with its connect wait, plus the
 * password of a checked target that needs one (`checkedSession`), which so
 * never reaches psql's command line. The development profile itself never
 * passes one. */
const childEnvironment = (password, connectSeconds) => {
  const env = psqlEnvironment(process.env, { connectSeconds });
  return password === null ? env : { ...env, PGPASSWORD: password };
};

function runPsql(tools, connection, { script = null, file = null, sql = null, vars = {}, format = 'csv', password = null, connectSeconds = OPERATOR_CONNECT_SECONDS } = {}) {
  const args = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', connection];
  args.push(...(format === 'csv' ? ['--csv'] : ['-A', '-t']));
  for (const [name, value] of Object.entries(vars)) args.push('-v', `${name}=${variableText(name, value)}`);
  if (file) args.push('-f', file);
  else if (sql !== null) args.push('-c', sql);
  else args.push('-f', '-');
  const result = spawnSync(tools.psql, args, {
    encoding: 'utf8',
    env: childEnvironment(password, connectSeconds),
    input: script ?? undefined,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new PsqlError((result.stderr || `psql exited ${result.status}`).trim(), result.stdout ?? '');
  }
  return result.stdout;
}

/**
 * A connection to one development database. `run(sql, { vars })` runs SQL
 * through psql's reader (psql variables `:'name'` are interpolated as quoted
 * text) and returns what it printed; `script` returns that as rows of psql's
 * CSV, and `sql(text)` sends one command string as it is and returns its rows
 * (psql's CSV prints NULL and '' alike, so both read as null: for catalog and
 * bookkeeping reads; `inWorkspace` reads data exactly); `file(path)` runs a
 * file; `text(sql)` returns unaligned, tuples-only output. Every call is its
 * own connection; a transaction is what one call's script holds, and each
 * waits `connectSeconds` to connect.
 */
export function session(tools, connection, where, password = null, connectSeconds = OPERATOR_CONNECT_SECONDS) {
  const psql = (options) => runPsql(tools, connection, { ...options, password, connectSeconds });
  return {
    tools,
    where,
    connection,
    run: (script, { vars = {} } = {}) => psql({ script, vars }),
    script: (script, { vars = {} } = {}) => parseCsv(psql({ script, vars })),
    sql: (sql) => parseCsv(psql({ sql })),
    text: (sql) => psql({ sql, format: 'text' }),
    file: (file, { vars = {} } = {}) => psql({ file, vars, format: 'text' }),
    /** A psql child that holds this connection open, for proofs of concurrency. */
    spawnInteractive: () =>
      spawn(tools.psql, ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', connection], {
        env: childEnvironment(password, connectSeconds),
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
  };
}

/**
 * A session on a database the caller has checked itself: the one way in for
 * scripts/postgres-apply.mjs. Nothing in this profile calls it. `parts` are
 * libpq keywords and values, quoted here; `password` reaches psql only
 * through its environment. Needs psql alone, not the server binaries.
 *
 * @param {Record<string, string>} parts
 * @param {{ where: string, password?: string | null, tools?: ReturnType<typeof findPsql> }} options
 */
export function checkedSession(parts, { where, password = null, tools = findPsql() }) {
  const connection = Object.entries(parts).map(([key, value]) => pair(key, value)).join(' ');
  return { ...session(requireClient(tools), connection, where, password), close() {} };
}
