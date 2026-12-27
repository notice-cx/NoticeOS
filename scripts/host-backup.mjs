// One host backup operation. Scheduling and recording belong to the runner;
// copy completeness, publication and handoff belong here. See ../CONTEXT.md.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { backupEvidenceFromReport, backupFolder, backupRunOutcome, offsiteLeftoversLine } from '../packages/contract/src/backup-evidence.mjs';
export { backupRunOutcome };
import { claimBackup, BACKUP_OWNER_FAILURE } from './backup-claim.mjs';
import { redactLogText } from './os-log.mjs';
import { HOST_BACKUP_FILE, checkoutRelative, readablePath, installationDir } from './installation.mjs';
import { assertOffsiteOutsideInstallation } from './installation-path-guard.mjs';
import { dumpPostgres, POSTGRES_DUMP_FILE } from './postgres-backup.mjs';
import { parseNtasksBackup, readPrivateExport } from './ntasks-backup.mjs';
import { backupAsset, validateAssetBackups } from './asset-backup.mjs';
import { createCloudflareD1BackupClient, cloudflareD1FailureCause, cloudflareD1FailureProvider, cloudflareD1FileStem, cloudflareD1InventoryKey, copyCloudflareD1 } from './cloudflare-d1-backup.mjs';
import { backupDate, backupReportComplete, backupSetDay, isBackupRetry, laterSetName, reportNamesRecord, retainedBackupDates, validateBackupRetention, SETS_PER_DAY } from './backup-retention.mjs';
import { BACKUP_PATHS, readBackupWorker, privateBackupFile } from './container-backup-profile.mjs';
import { dumpContainerPostgres, copyContainerRecovery, verifyContainerRecovery, ownContainerBackup, copyOffsiteBackup } from './container-backup-transport.mjs';
import { analyticalHistoryDirectory, backupAnalyticalHistory, verifyAnalyticalHistoryBackup,
  DamagedSetError, missingRecord, heldCoverage, coversAnalyticalHistory, retainedAnalyticalHistoryDates } from './analytical-history-backup.mjs';
import { packDirectory, assertArchive, fileDigest } from './backup-archive.mjs';
import { REPORT_FILES, REPORT_FILES_ARCHIVE, REPORT_FILES_LIST, keepReportFile, previousReportFiles, writeReportFilesList } from './backup-report-files.mjs';

/** A container set's bootstrap key, database credentials and task-service
 * settings. It stays in the local set; the offsite copy leaves it out. */
const RECOVERY_DIR = 'recovery';

/** The offsite copy's R2 store as one file, so a sync folder uploads one file a
 * night and not one per stored object. It unpacks to the folder `report-files/`,
 * which is what the local set holds. */
/** A set's own record: whether it is complete, and what proves its larger parts. */
const BACKUP_RECORD = 'backup.json';
/** `setComplete`'s answer for a set whose record is missing, cut off or no JSON. */
const DAMAGED_SET = 'damaged';
/** What a rename answers when the new name belongs to a folder that holds files. */
const NAME_TAKEN = ['ENOTEMPTY', 'EEXIST'];
/** How many names a run tries for its set, when each one turns out to be taken. */
const NAME_TRIES = 5;
/** How often a run looks at the copy it has just written before it gives that copy up, and the pause in between. */
const OWN_COPY_LOOKS = 3, OWN_COPY_PAUSE_MS = 500;
const TASKS_FILE = 'ntasks-tasks.json';
/** One folder per asset, named by the asset's id, holding its database exports. */
const ASSET_DATABASES_DIR = 'asset-databases';
const FOLDER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/u;

/** Each selected database's file name without its extension: the database's
 * saved name as a file name, or its id. The id is used when no name is saved,
 * when another selected database of the same asset has the same file name, and
 * when the file name is a selected database's id, which that database may need.
 * File names compare without case: a sync folder may not tell `Shop` from `shop`. */
function databaseFileStems(targets, names) {
  const named = target => cloudflareD1FileStem(names.get(target.databaseId));
  const key = target => `${target.asset}/${named(target).toLowerCase()}`;
  const ids = new Set(targets.map(target => target.databaseId.toLowerCase()));
  const shared = new Map();
  for (const target of targets) if (named(target)) shared.set(key(target), (shared.get(key(target)) ?? 0) + 1);
  const usable = target => named(target) && shared.get(key(target)) === 1 && !ids.has(named(target).toLowerCase());
  return new Map(targets.map(target => [target.databaseId, usable(target) ? named(target) : target.databaseId]));
}

const LABELS = {
  preparation: 'Preparation', postgres: 'Postgres', r2: 'R2', taskHub: 'Task hub', assets: 'Asset databases', history: 'Analytical history',
  instructions: 'Restore instructions', publication: 'Local publication',
  offsite: 'Offsite handoff', retention: 'Retention', cleanup: 'Cleanup',
  recovery: 'Recovery credentials',
};

function stage(status = 'completed') {
  return { status, expected: null, copied: 0, failureCount: 0, errors: [] };
}

function fail(result, item, error) {
  if (result.failureCount === 0) {
    result.cause = cloudflareD1FailureCause(error) ?? 'stage_failed';
    const provider = cloudflareD1FailureProvider(error);
    if (provider) result.provider = provider;
  }
  result.status = 'failed';
  result.failureCount += 1;
  if (result.errors.length < 8) result.errors.push({
    item: redactLogText(item).slice(0, 200),
    detail: redactLogText(error?.message ?? error).slice(0, 300),
  });
}

function summary(stages) {
  // Failures go first: the existing job ledger bounds the length of detail.
  return Object.entries(stages).sort(([, a], [, b]) =>
    Number(['failed', 'blocked'].includes(b.status)) - Number(['failed', 'blocked'].includes(a.status)),
  ).map(([key, result]) => `${LABELS[key]}: ${result.status}`
    + (result.expected === null ? '' : ` (${result.copied}/${result.expected})`)
    + (result.errors.length ? ` — ${result.errors[0].detail}` : '')).join(' · ');
}

/** The latest run's stage results, beside the backups folder and never inside a set. */
export const BACKUP_REPORT_FILE = 'backup-report.json';
const OFFSITE_COPY_NOTE = 'noticeos-offsite-copy-v1';
/** The sets this installation made, beside its report. The offsite folder can hold those of another. */
const OFFSITE_SETS_FILE = 'backup-offsite-sets.json';
/** Folder names the report lists at most, so that the Tower can still read it. */
const LEFTOVER_NAMES = 200;

/** Write a new file. `owner` is given it through its descriptor: a sync client
 * may already have linked it, so nothing is changed by path afterwards. */
async function writeNewFile(io, file, text, owner) {
  const handle = await io.open(file, 'wx', 0o600);
  try {
    if (owner) await handle.chown(owner.operatorUid, owner.operatorGid);
    await handle.writeFile(text);
  } finally { await handle.close(); }
}

/** Replace a private file of this installation whole. */
async function writeOwnFile(io, file, value, owner) {
  await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.report-${randomUUID()}.tmp`);
  try {
    await io.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    if (owner) await io.chown(temporary, owner.operatorUid, owner.operatorGid);
    await io.rename(temporary, file);
  } finally { await io.rm(temporary, { force: true }); }
}

function containerSummary(stages, firstFailed, claimIssue, reported) {
  if (claimIssue) return BACKUP_OWNER_FAILURE.detail;
  const failed = firstFailed
    ?? Object.entries(stages).find(([, result]) => result.status === 'blocked');
  // The worker's /state is the app's state folder on the host.
  const where = reported ? `Details: .local/${BACKUP_REPORT_FILE} in the state folder.` : 'Its report could not be saved.';
  if (failed?.[0] === 'preparation') return `Preparation: failed. ${where} Check the worker configuration and saved locks.`;
  if (failed) return `${LABELS[failed[0]]}: failed. ${where}`;
  return stages.offsite.status === 'completed'
    ? 'All configured stores backed up; declared offsite handoff completed.'
    : 'All configured stores backed up.';
}

/** This host's backup settings for the checkout at `repoRoot`: the
 * installation's `host-backup.json`, else the product's default, which names no
 * folder (config/host-backup.README.md). The home checkout for the live runner. */
export function hostBackupFile(repoRoot) {
  return readablePath(HOST_BACKUP_FILE, { root: repoRoot });
}

/**
 * The folder this host hands each finished set to, or null when it names none.
 * A file that is present but unreadable, or a value that is not an absolute
 * path, throws naming the file: a typo must fail the handoff it would otherwise
 * switch off in silence.
 */
async function readHostBackupSettings({ repoRoot, readHost }) {
  const file = hostBackupFile(repoRoot);
  let raw;
  try {
    raw = await (readHost ?? (() => fs.readFile(file, 'utf8')))();
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
  const where = checkoutRelative(file, { root: repoRoot });
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new Error(`${where} is not valid JSON`);
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${where} must be an object`);
  return settings;
}

export async function readOffsiteBackupDir(options) {
  const settings = await readHostBackupSettings(options);
  const where = checkoutRelative(hostBackupFile(options.repoRoot), { root: options.repoRoot });
  return offsiteDirectory(settings, where);
}

function offsiteDirectory(settings, where) {
  const dir = settings.offsiteBackupDir;
  if (dir === null || dir === undefined) return null;
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
    throw new Error(`${where}: offsiteBackupDir must be an absolute folder path, or null for no offsite copy`);
  }
  return dir;
}

/** Validate the handoff using the paths visible in each filesystem namespace. */
export async function assertOffsiteBackupDestination({ repoRoot, directory, transport, env = process.env }, { fs: io = fs } = {}) {
  if (transport === 'container') {
    const installation = backupFolder(env.NOTICEOS_HOST_FOLDER);
    const parent = backupFolder(env.NOTICEOS_HOST_BACKUP_OFFSITE_PARENT);
    if (!installation || !parent) throw new Error('Offsite backup requires absolute host installation and offsite parent paths; retention blocked.');
    await assertOffsiteOutsideInstallation(path.join(parent, 'backups'), installation, { resolve: false });
    // Separate mounts can conceal a host-side nested destination. The worker's
    // /state path alone cannot establish that its offsite mount is external.
    await assertOffsiteOutsideInstallation(directory, repoRoot, { fs: io });
  } else {
    await assertOffsiteOutsideInstallation(directory, installationDir({ root: repoRoot, env }), { fs: io });
  }
}

/**
 * Produce a fresh dated set, then hand it to the configured sync folder.
 * Every store and every independent item is attempted after failures elsewhere.
 * A partial set preserves independent copies without replacing an existing
 * set. Failed outputs never enter a set.
 * Filesystem/process adapters let tests exercise this same operation on scratch
 * stores. No adapter supplies a verdict or replaces an entire backup stage.
 *
 * `offsiteBackupDir` left out is read from this host's `host-backup.json`;
 * `null` means no offsite copy.
 *
 * `taskHub` is `ntasks` while the installation's tasks live in Ntasks: the
 * stage keeps `tasksExport`, the export the caller took from Ntasks for this
 * run (ntasks-backup.mjs), or fails with `tasksExportError` when it has none.
 * Otherwise no task service is connected, and there are no tasks to keep.
 */
export async function runBackup({ repoRoot, retentionDays, offsiteBackupDir, taskHub, transport,
  tasksExport, tasksExportError, customer = false }, adapters = {}) {
  const io = adapters.fs ?? fs;
  const launch = adapters.spawn ?? spawn;
  const now = adapters.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const day = startedAt.slice(0, 10);
  const root = path.join(repoRoot, '.local', 'backups');
  let folder = day;
  let offsiteFolder = day;
  let destination = path.join(root, folder);
  const r2Root = path.join(repoRoot, '.wrangler/state/v3/r2');
  const containerMode = transport === 'container';
  const stores = ['postgres', 'r2', 'taskHub', 'assets', 'history', ...(containerMode ? ['recovery'] : [])];
  const stages = Object.fromEntries(Object.keys(LABELS).filter(key => key !== 'recovery' || containerMode).map((key) => [key, stage('blocked')]));
  const hasCopies = () => stores.some(key => key !== 'recovery' && stages[key].copied > 0
    && (key === 'assets' || stages[key].status === 'completed'));
  stages.cleanup = stage();
  let settings = {};
  let settingsError;
  let assetBackups = [];
  let historyDirectory = null;
  let historyCustody = null;
  const cloudflareCustody = [];
  /** The set's report files by name, once every one is kept, and what `backup.json` records about them. */
  const reportFiles = new Map();
  let reportFilesCustody = null;
  let record = null;
  let retention = null;
  let preparationError;
  let worker;
  try {
    if (transport !== undefined && !containerMode) throw new Error('Unknown backup transport; no fallback was selected.');
    if (containerMode) {
      if (repoRoot !== '/state') throw new Error('Container backup requires its fixed worker installation.');
      worker = readBackupWorker({ reportFiles: true });
    }
  } catch (error) { preparationError = error; }
  try {
    settings = await readHostBackupSettings({ repoRoot, readHost: () => containerMode
      ? privateBackupFile('/run/backup-worker/host-backup.json', undefined, true, 'host-backup.json').text
      : io.readFile(hostBackupFile(repoRoot), 'utf8') });
  } catch (error) { settingsError = error; }
  try {
    if (settingsError) throw settingsError;
    assetBackups = validateAssetBackups(settings.assetBackups);
  } catch (error) { fail(stages.assets, 'Settings', error); }
  try {
    if (settingsError) throw settingsError;
    historyDirectory = analyticalHistoryDirectory(settings);
  } catch (error) { fail(stages.history, 'Settings', error); }
  try { retention = validateBackupRetention(settings.retention); }
  catch (error) { fail(stages.retention, 'Settings', error); }
  if (offsiteBackupDir === undefined) {
    try {
      if (settingsError) throw settingsError;
      offsiteBackupDir = offsiteDirectory(settings, checkoutRelative(hostBackupFile(repoRoot), { root: repoRoot }));
      if (containerMode && offsiteBackupDir !== null && offsiteBackupDir !== BACKUP_PATHS.offsite) {
        throw new Error('The backup worker requires its declared offsite mount.');
      }
    } catch (error) {
      // The local set is still taken; the handoff it cannot find fails the run.
      offsiteBackupDir = null;
      stages.offsite = stage();
      fail(stages.offsite, 'Setting', error);
    }
  }
  if (!offsiteBackupDir && stages.offsite.status === 'blocked') stages.offsite = stage('not_configured');
  let working = null;
  let published = false;
  let cleanOutputs = true;
  let claim = null;
  let ownsClaim = false;
  let claimIssue = false;
  const temporary = new Set();
  const offsiteNotes = new Map();
  /** The marks of the sets this installation made (`setMark`). */
  const madeHere = new Set();
  let offsiteLeftovers = null;
  /** The sets with a damaged file, by folder, and what is wrong with each one. The cleanup keeps them. */
  const damagedSets = new Map();
  /** The sets whose record this run has read. One that has none later has lost it. */
  const recorded = new Set();
  /** The backup folders where the disk did not answer for a set. Nothing more is removed there. */
  const cleanupStopped = new Set();

  async function claimRun() {
    try { claim = await claimBackup(root, { fs: io, namespace: adapters.claimNamespace }); }
    catch (error) { claimIssue = error?.code === BACKUP_OWNER_FAILURE.code; throw error; }
    ownsClaim = true;
  }

  async function attempt(key, operation) {
    const result = stages[key] = stage();
    try { await operation(result); }
    catch (error) { fail(result, key, error); }
    return result;
  }

  async function removePartial(output, result) {
    try { await io.rm(output, { recursive: true, force: true }); }
    catch (error) {
      cleanOutputs = false;
      fail(result, 'Remove partial output', error);
    }
  }

  function command(binary, args, { cwd = repoRoot, processGroup = false, env } = {}) {
    return new Promise((resolve, reject) => {
      // Discard process output: backup commands can echo connection details.
      const child = launch(binary, args, { cwd, stdio: ['ignore', 'ignore', 'ignore'],
        ...(processGroup ? { detached: true } : {}), ...(env ? { env: containerMode && binary === 'npm'
          ? { ...env, HOME: BACKUP_PATHS.exporterHome, XDG_CONFIG_HOME: path.join(BACKUP_PATHS.exporterHome, '.config'),
            npm_config_cache: path.join(BACKUP_PATHS.exporterHome, '.npm') } : env } : {}),
        ...(containerMode && binary === 'npm' ? { uid: worker.clientUid, gid: worker.clientGid } : {}) });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (processGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* Already exited. */ }
      }, adapters.commandTimeoutMs ?? (processGroup ? 30 * 60_000 : 120_000));
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (!timedOut && code === 0) resolve();
        else reject(new Error(timedOut ? 'Backup command timed out' : `Backup command failed (${signal ?? code})`));
      });
    });
  }

  async function copyItem(result, name, output, copy, sqlite = false) {
    try {
      await io.mkdir(path.dirname(output), { recursive: true });
      const value = await copy();
      const copied = await io.lstat(output);
      if (sqlite) {
        if (!copied.isFile() || copied.size === 0) throw new Error('SQLite snapshot is missing or empty');
        for (const suffix of ['-wal', '-shm']) await io.rm(output + suffix, { force: true });
      }
      result.copied += 1;
      return value;
    } catch (error) {
      fail(result, name, error);
      await removePartial(output, result);
      if (sqlite) {
        for (const suffix of ['-wal', '-shm']) await removePartial(output + suffix, result);
      }
    }
  }

  // SQLite's online-backup API only reads the source, but the connection is
  // deliberately read-write: a WAL database cannot be read without its -shm
  // index, and a read-only connection may not create one. `persist_wal 0`
  // overrides Apple's default so the last connection to close removes the
  // sidecars again; a live writer's stay untouched. URI `mode=rw` never
  // creates a missing source and works with older Linux CLIs that lack
  // `-ifexists`. Never `?immutable=1`: it skips locking and the WAL, so a
  // live source loses committed data.
  const snapshot = (source, output) => command('sqlite3', [
    '-bail', `${pathToFileURL(source).href}?mode=rw`, '.timeout 5000', '.filectrl persist_wal 0', `.backup ${JSON.stringify(output)}`,
  ]);

  async function freshDirectory(base) {
    const dir = await io.mkdtemp(path.join(base, '.backup-'));
    temporary.add(dir);
    return dir;
  }

  /**
   * The offsite folder can hold another installation's sets, and this run's claim
   * covers only its own backups folder. So an unfinished folder there has a name
   * that nobody else has, and a note in the own folder holds that name before
   * the folder exists. A name without a note here is never this installation's.
   */
  async function noteOffsiteFolder(prefix) {
    const id = randomUUID();
    const dir = path.join(offsiteBackupDir, `${prefix}${id}`);
    const note = path.join(root, `.offsite-copy-${id}.json`);
    offsiteNotes.set(dir, note);
    const handle = await io.open(note, 'wx', 0o600);
    try {
      if (containerMode) await handle.chown(worker.operatorUid, worker.operatorGid);
      await handle.writeFile(JSON.stringify({ format: OFFSITE_COPY_NOTE, directory: path.resolve(offsiteBackupDir) }));
      await handle.sync();
    } finally { await handle.close(); }
    // A network share can make the folder and still answer with an error.
    temporary.add(dir);
    return dir;
  }

  async function freshOffsiteCopy() {
    const dir = await noteOffsiteFolder('.backup-');
    await io.mkdir(dir, { mode: 0o700 });
    return dir;
  }

  /**
   * Remove a whole set. A removal that is cut off can leave the data and take the
   * files that tell what the folder was, and then no run would remove the rest.
   * So the set first gets a name that the next run finishes, whatever is in it.
   */
  async function removeSet(base, name) {
    const removing = base === root ? path.join(root, `.removing-${randomUUID()}`) : await noteOffsiteFolder('.removing-');
    temporary.add(removing);
    await io.rename(path.join(base, name), removing);
    await io.rm(removing, { recursive: true, force: true });
    temporary.delete(removing);
  }

  /** Remove a set that a whole one replaces. One that can't be removed now stays for the next run, and this run goes on. */
  async function removeReplaced(base, name) {
    try { await removeSet(base, name); }
    catch (error) { fail(stages.retention, path.join(base, name), error); }
  }

  /** The offsite folders that a run of this installation noted and did not finish. Only this run holds the notes now. */
  async function removeCutOffOffsiteCopies() {
    for (const name of await io.readdir(root)) {
      const id = /^\.offsite-copy-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/u.exec(name)?.[1];
      if (!id) continue;
      const note = path.join(root, name);
      try {
        let noted;
        try { noted = JSON.parse(await io.readFile(note, 'utf8')); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        if (noted?.format === OFFSITE_COPY_NOTE) {
          // Another folder was in use then. Its copy waits until that folder is in use again.
          if (noted.directory !== path.resolve(offsiteBackupDir)) continue;
          // On a cloned server the original can still be writing this copy. Once
          // it has another name, that run fails and never saves what is left as a set.
          const removing = path.join(offsiteBackupDir, `.removing-${id}`);
          // A sync client can bring back the folder of an earlier removal, and
          // nothing is renamed onto a folder that holds files.
          await io.rm(removing, { recursive: true, force: true });
          try { await io.rename(path.join(offsiteBackupDir, `.backup-${id}`), removing); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          await io.rm(removing, { recursive: true, force: true });
        }
        // A note that was cut off itself is older than its copy, so there is none.
        await io.rm(note, { force: true });
      } catch (error) { fail(stages.cleanup, note, error); }
    }
  }

  /** Partial copies and removals that an earlier run left behind. Only this run uses the folder now, so nothing else is writing them. */
  async function removeCutOffCopies() {
    for (const name of await io.readdir(root)) {
      if (!/^\.(?:backup-[A-Za-z0-9]{6}|removing-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u.test(name)) continue;
      try { await io.rm(path.join(root, name), { recursive: true, force: true }); }
      catch (error) { fail(stages.cleanup, path.join(root, name), error); }
    }
  }

  /** What tells a set from every other one: the digest of its RESTORE.md. The
   * local and the offsite copy of a set hold the same one. Null without one. */
  async function setMark(directory) {
    try { return (await fileDigest(path.join(directory, 'RESTORE.md'), { io })).sha256; }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
  }

  /**
   * Add the new set and every local one to the list of sets this installation
   * made, before the new set replaces one or a limit removes one. An offsite set
   * that is not on the list is never counted, replaced or removed: another
   * installation made it, or this one did before it was restored. The list holds
   * sets and not a name for the installation, because a clone has the name too.
   * A set of a version without the list joins it here, also from a local folder
   * that a person renamed: its offsite copy still has the date.
   */
  async function listOwnSets() {
    const file = path.join(path.dirname(root), OFFSITE_SETS_FILE);
    try {
      try {
        const listed = JSON.parse(await io.readFile(file, 'utf8'))?.sets;
        if (Array.isArray(listed)) for (const mark of listed) madeHere.add(mark);
      }
      // A damaged list starts again from the local sets.
      catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      for (const name of await io.readdir(root)) {
        const mark = await setMark(path.join(root, name));
        if (mark) madeHere.add(mark);
      }
      await writeOwnFile(io, file, { format: 'noticeos-offsite-sets-v1', sets: [...madeHere] }, containerMode ? worker : null);
    } catch (error) { fail(stages.retention, file, error); }
  }

  /** Whether this installation may count, replace or remove a set: every local one,
   * and the offsite ones it made. One that it is not allowed to read is unknown, so it stays. */
  async function isOwnSet(base, name) {
    if (base === root) return true;
    try { return madeHere.has(await setMark(path.join(base, name))); }
    catch (error) { if (['EACCES', 'EPERM'].includes(error.code)) return false; throw error; }
  }

  /** Whether `prune` removes this set of the installation once the limits allow it. It passes
   * over a day that is still to come and a set whose record does not fit its name. */
  async function canExpire(directory, name) {
    if (backupDate(name.slice(0, 10)) === null || name.slice(0, 10) > day) return false;
    if (isBackupRetry(name)) return await setComplete(directory) === false;
    if (backupDate(name) === null) return backupSetDay(name) !== null && await setComplete(directory) === true;
    const verdict = await setComplete(directory);
    return verdict !== DAMAGED_SET && (!retention || verdict !== null);
  }

  /**
   * The offsite folders that no cleanup of this installation removes: every one
   * but the sets it made that can expire. Only the report uses this, and nothing
   * is kept or removed because of it. So a folder that cannot be read, for any
   * reason, is counted and never an error. Null when there are none.
   */
  async function findOffsiteLeftovers() {
    const names = [], unreadableNames = [], dates = [];
    for (const entry of await io.readdir(offsiteBackupDir, { withFileTypes: true })) {
      const { name } = entry;
      if (!entry.isDirectory()) continue;
      // What a sync client, a network drive or the file system keeps there for itself.
      if (name === 'lost+found' || (/^[.@]/u.test(name) && !/^\.(?:backup|removing)-/u.test(name))) continue;
      const directory = path.join(offsiteBackupDir, name);
      let title = '';
      try {
        const mark = await setMark(directory);
        if (madeHere.has(mark) && await canExpire(directory, name)) continue;
        if (mark) [title] = (await io.readFile(path.join(directory, 'RESTORE.md'), 'utf8')).split('\n', 1);
      } catch { unreadableNames.push(name); }
      names.push(name);
      const date = [name, title].map(text => /\d{4}-\d{2}-\d{2}/u.exec(text)?.[0]).find(found => found && backupDate(found) !== null);
      if (date) dates.push(date);
    }
    if (!names.length) return null;
    return { folders: names.length, unreadable: unreadableNames.length, oldest: dates.sort()[0] ?? null,
      names: names.sort().slice(0, LEFTOVER_NAMES),
      ...(unreadableNames.length ? { unreadableNames: unreadableNames.sort().slice(0, LEFTOVER_NAMES) } : {}) };
  }

  /** The sets in a folder that are this installation's. An unfinished offsite copy
   * is not a set: only its note says whose it is (`freshOffsiteCopy`), and
   * another installation's can be unreadable here. */
  async function ownSets(base) {
    const sets = [];
    for (const entry of await io.readdir(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || (backupSetDay(entry.name) === null && !isBackupRetry(entry.name))) continue;
      if (await isOwnSet(base, entry.name)) sets.push(entry);
    }
    return sets;
  }

  async function recoverPrevious(base) {
    for (const name of await io.readdir(base)) {
      const match = /^\.backup-previous-(\d{4}-\d{2}-\d{2})$/.exec(name);
      if (!match || !await isOwnSet(base, name)) continue;
      const previous = path.join(base, name);
      const target = path.join(base, match[1]);
      try { await io.lstat(target); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        try {
          await io.rename(previous, target);
          continue;
        }
        // The set of that date was only away for a moment.
        catch (renameError) { if (!NAME_TAKEN.includes(renameError.code)) throw renameError; }
      }
      // Another installation took the date in between, so nothing replaced this set.
      if (!await isOwnSet(base, match[1])) {
        await io.rename(previous, path.join(base, `${match[1]}-incomplete-${randomUUID()}`));
        continue;
      }
      if (cleanupStopped.has(base) || damagedSets.has(previous) || damagedSets.has(target)) continue;
      // The new tree can exist only after the completed set's rename. A kill
      // between that rename and cleanup leaves two good copies, never partial.
      // The new one can lose a file later, so check it before the old one goes.
      if (await canReplace(base, previous, target)) await removeReplaced(base, name);
    }
  }

  /** Whether `previous` can go because `next` is a complete set and holds all its archived table
   * files. Both stay when one of them is damaged or can't be read, and the run goes on to save its set. */
  async function canReplace(base, previous, next) {
    for (let look = 1; ; look += 1) {
      try {
        const covers = await coversAnalyticalHistory(previous, next, { io, recorded });
        const complete = await setComplete(next);
        if (complete === null) throw new DamagedSetError(next, `Nothing shows that the set ${path.basename(next)} is complete, so ${path.basename(previous)} stays.`);
        if (complete === DAMAGED_SET) throw new DamagedSetError(next, damagedSets.get(next));
        return covers && complete === true;
      } catch (error) {
        const directory = error.directory ?? next;
        if (temporary.has(directory)) {
          // This run's own copy. One that is not good is never saved as a set. It was
          // whole a moment ago, so the disk can also be away: look again before giving it up.
          damagedSets.delete(directory);
          if (!(error instanceof DamagedSetError) || look === OWN_COPY_LOOKS) throw error;
          await wait(OWN_COPY_PAUSE_MS);
          continue;
        }
        if (error instanceof DamagedSetError) damagedSets.set(directory, error.message);
        else {
          cleanupStopped.add(base);
          fail(stages.retention, directory, error);
        }
        return false;
      }
    }
  }

  /** What each of these sets holds of the archived table files. A damaged one is left
   * out: nobody can tell what it holds, so it stays and no other set goes because of it. */
  async function coverageOf(base, names) {
    const coverage = new Map();
    for (const name of names) {
      try { coverage.set(name, await heldCoverage(path.join(base, name), { io, recorded })); }
      catch (error) {
        if (!(error instanceof DamagedSetError)) throw error;
        damagedSets.set(error.directory, error.message);
      }
    }
    return coverage;
  }

  async function publishDirectory(source, base, name) {
    await recoverPrevious(base);
    const complete = storesComplete();
    // The name of a set that is saved beside `sets`, which has the day's name taken.
    const nameBeside = sets => complete ? laterSetName(name !== day ? name : `${day}-${startedAt.slice(11, 19).replaceAll(':', '')}`, sets)
      : `${day}-incomplete-${randomUUID()}`;
    const setsOfDay = names => names.filter(entry => backupSetDay(entry) === day);
    const publishAs = async (folder, taken = []) => {
      const target = path.join(base, folder);
      try { await io.rename(source, target); }
      catch (error) {
        // The folder of that name was away for a moment, or another installation saved it just now.
        taken.push(folder);
        if (!NAME_TAKEN.includes(error.code) || taken.length === NAME_TRIES) throw error;
        return publishAs(nameBeside([...setsOfDay(await io.readdir(base)), ...taken]), taken);
      }
      temporary.delete(source);
      return target;
    };
    // The sync folder can still have sets of this day after the local copies
    // were moved, so the name is decided in each folder.
    const names = await io.readdir(base);
    const sameDay = setsOfDay(names);
    // A retry may contain different or newer items.
    if (!complete) return publishAs(name === day && sameDay.length ? nameBeside(sameDay) : name);
    const target = path.join(base, day);
    // A deterministic recovery path survives an abrupt process exit. It is
    // never in `temporary`, so cleanup cannot delete the only previous copy.
    const previous = path.join(base, `.backup-previous-${day}`);
    // A complete set replaces only an incomplete one of this installation, and none whose
    // archived table files it lacks. It replaces nothing in a folder whose cleanup
    // stopped. `<date>` is the oldest of its day by name, so it is
    // never given to a set that has older neighbours. A set can still be at `previous`.
    if (name !== day || sameDay.some(entry => entry !== day)
      || (sameDay.length && (cleanupStopped.has(base) || names.includes(path.basename(previous)) || !await isOwnSet(base, day)
        || await setComplete(target) !== false || !await canReplace(base, target, source)))) {
      return publishAs(nameBeside(sameDay));
    }
    // Moving a set aside here would move one that another installation saved
    // just now. This one is saved beside it instead.
    if (!sameDay.length) return publishAs(day);
    // Two renames with rollback, not an atomic directory exchange. Keep the
    // previous set until the new tree is ready; never merge same-day contents.
    let movedPrevious = false;
    try {
      await io.rename(target, previous);
      movedPrevious = true;
    } catch (error) {
      // When it is still there, the new set is saved beside it.
      if (!['ENOENT', ...NAME_TAKEN].includes(error.code)) throw error;
    }
    let saved;
    try { saved = await publishAs(day); }
    catch (error) {
      if (movedPrevious) {
        try { await io.rename(previous, target); }
        catch (rollbackError) {
          // Never delete the only remaining old copy after a failed rollback.
          throw new Error(`Publication failed; previous set retained at ${previous}: ${rollbackError.message}`);
        }
      }
      throw error;
    }
    if (movedPrevious && saved === target) await removeReplaced(base, path.basename(previous));
    return saved;
  }

  /** Remove the day's oldest complete sets beyond the number a day keeps. This
   * follows every complete publication, whatever the handoff does: retention
   * waits for a run that succeeds, and retries must not fill the disk before it.
   * The set just published stays. It is the newest by name (`laterSetName`), unless
   * the listing missed the day's other sets when the name was chosen. */
  async function limitSameDaySets(base, published) {
    if (cleanupStopped.has(base)) return;
    try {
      const sets = [];
      for (const { name } of (await ownSets(base)).filter(entry => backupSetDay(entry.name) === day)) {
        if (await setComplete(path.join(base, name)) === true) sets.push(name);
      }
      if (sets.length <= SETS_PER_DAY) return;
      const coverage = await coverageOf(base, sets);
      const keep = retainedAnalyticalHistoryDates(coverage, [...coverage.keys()].sort().slice(-SETS_PER_DAY));
      for (const name of [...coverage.keys()].filter(name => !keep.has(name) && name !== published)) await removeSet(base, name);
    } catch (error) { fail(stages.retention, base, error); }
  }

  async function prune(base, result) {
    const entries = [];
    for (const entry of await ownSets(base)) {
      // Nobody can tell what a damaged set holds: it stays, and no other set goes because of it.
      if (await setComplete(path.join(base, entry.name)) !== DAMAGED_SET) entries.push(entry);
    }
    const candidates = entries.filter(entry => backupDate(entry.name) !== null
      && backupDate(entry.name) <= Date.parse(`${day}T00:00:00Z`)).map(entry => entry.name);
    // A day's later sets rotate with it, never as days of their own.
    const later = entries.filter(entry => backupDate(entry.name) === null
      && backupSetDay(entry.name) !== null && backupSetDay(entry.name) <= day);
    for (const { name } of later) {
      if (await setComplete(path.join(base, name)) === true) candidates.push(name);
    }
    // Partial retries are separate snapshots. They age with the daily copies
    // but cannot use a daily or weekly slot, or evict a complete set.
    const retries = entries.filter(entry => isBackupRetry(entry.name) && entry.name.slice(0, 10) <= day);
    for (const { name } of retries) {
      if (await setComplete(path.join(base, name)) === false) candidates.push(name);
    }
    const coverage = await coverageOf(base, candidates);
    const dates = [...coverage.keys()];
    const dateOf = name => backupDate(name.slice(0, 10));
    if (retention) {
      const known = dates.filter(name => name.length > 10);
      const complete = known.filter(name => !isBackupRetry(name));
      const unverified = [];
      for (const name of dates.filter(name => name.length === 10)) {
        const verdict = await setComplete(path.join(base, name));
        // Never delete unrelated or unrecognized directories in a sync folder. A
        // sync client can change a record after the first read of it, and then no
        // other set goes because of this one.
        if (verdict === null || verdict === DAMAGED_SET) { coverage.delete(name); continue; }
        if (verdict === 'legacy_unverified') unverified.push(name);
        else known.push(name);
        if (verdict === true) complete.push(name);
      }
      if (complete.some((name) => dateOf(name) <= Date.parse(`${day}T00:00:00Z`) - 7 * 86_400_000)) known.push(...unverified);
      // Retention counts days. The daily days keep each of their sets; a day
      // that only a weekly slot holds keeps its newest one.
      const newest = new Map(complete.sort().map(name => [name.slice(0, 10), name]));
      const retained = new Set([...retainedBackupDates(newest.keys(), retention)].map(date => newest.get(date)));
      const earliest = [...newest.keys()].at(-retention.daily);
      for (const name of known) {
        if (!earliest || name.slice(0, 10) >= earliest) retained.add(name);
      }
      const keep = retainedAnalyticalHistoryDates(coverage, retained);
      for (const name of known.filter((name) => !keep.has(name))) {
        try { await removeSet(base, name); }
        catch (error) { fail(result, name, error); }
      }
      return;
    }
    const keep = retainedAnalyticalHistoryDates(coverage,
      dates.filter(date => dateOf(date) >= now() - retentionDays * 86_400_000));
    for (const name of dates.filter(name => !keep.has(name))) {
      try { await removeSet(base, name); }
      catch (error) { fail(result, name, error); }
    }
  }

  /** Whether a set's record calls it complete. Null for a folder that is no recognized set. A
   * set whose record is lost, cut off or no JSON is noted for the report, and this run never removes it. */
  async function setComplete(directory) {
    if (damagedSets.has(directory)) return DAMAGED_SET;
    const damaged = (message) => { damagedSets.set(directory, message); return DAMAGED_SET; };
    let text;
    try { text = await io.readFile(path.join(directory, BACKUP_RECORD), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (text !== undefined) {
      recorded.add(directory);
      let manifest;
      try { manifest = JSON.parse(text); }
      catch { return damaged(`The ${BACKUP_RECORD} of the set ${path.basename(directory)} is damaged.`); }
      return manifest?.format === 'noticeos-backup-v1' && typeof manifest.complete === 'boolean' ? manifest.complete : null;
    }
    if (recorded.has(directory)) return damaged(missingRecord(directory).message);
    // Recognize sets from before the record existed by their generated restore report.
    let instructions;
    try { instructions = await io.readFile(path.join(directory, 'RESTORE.md'), 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
    if (reportNamesRecord(instructions)) return damaged(missingRecord(directory).message);
    return backupReportComplete(instructions, path.basename(directory));
  }

  const storesComplete = () => stores.every((key) =>
    ['completed', 'not_configured'].includes(stages[key].status));

  try {
    await attempt('preparation', async () => {
      if (preparationError) throw preparationError;
      await io.mkdir(root, { recursive: true });
      if (containerMode) {
        const directory = await io.lstat(root);
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Backup storage must be a private regular folder.');
        await io.chmod(root, 0o700);
        await io.chown(root, worker.operatorUid, worker.operatorGid);
      }
      await claimRun();
      await removeCutOffCopies();
      await recoverPrevious(root);
      working = await freshDirectory(root);
    });
    if (working) {
      if (containerMode) await attempt('recovery', async result => {
        const copied = await copyContainerRecovery(path.join(working, RECOVERY_DIR), { customer });
        result.expected = copied.files; result.copied = copied.files;
      });
      await attempt('postgres', async (result) => {
        result.expected = 1;
        const output = path.join(working, POSTGRES_DUMP_FILE);
        await copyItem(result, 'Operational database', output,
          () => containerMode ? dumpContainerPostgres(output) : dumpPostgres(repoRoot, output, { ...adapters, fs: io, spawn: launch }));
      });

      await attempt('r2', async (result) => {
        const names = (await io.readdir(r2Root, { recursive: true })).sort();
        result.expected = 0; // An existing, readable, empty R2 store is valid.
        const folder = path.join(working, REPORT_FILES), snapshots = [];
        await io.mkdir(folder, { recursive: true });
        const previous = await previousReportFiles(root, { io });
        for (const name of names) {
          if (name.endsWith('-wal') || name.endsWith('-shm')) continue;
          const source = path.join(r2Root, name);
          const output = path.join(folder, name);
          try {
            if (!(await io.lstat(source)).isFile()) continue;
          } catch (error) {
            result.expected += 1;
            fail(result, name, error);
            continue;
          }
          result.expected += 1;
          // A database changes in place, so each set has its own snapshot of it.
          if (name.endsWith('.sqlite')) {
            await copyItem(result, name, output, () => snapshot(source, output), true);
            snapshots.push(name);
          } else {
            const kept = await copyItem(result, name, output, () => keepReportFile(source, output,
              previous && path.join(previous, name), { io, owner: containerMode ? worker : null }));
            if (kept) reportFiles.set(name, kept);
          }
        }
        if (result.status !== 'completed') return;
        for (const name of snapshots) reportFiles.set(name, await fileDigest(path.join(folder, name), { io }));
        if (reportFiles.size !== result.copied) throw new Error('The list does not hold every copied file');
        reportFilesCustody = { folder: REPORT_FILES, ...await writeReportFilesList(working, reportFiles, { io }) };
      });

      // Blobs and their index form one store: part of it cannot be restored.
      if (stages.r2.status === 'failed') {
        for (const name of [REPORT_FILES, REPORT_FILES_LIST]) await removePartial(path.join(working, name), stages.r2);
      }

      await attempt('taskHub', async (result) => {
        if (taskHub === 'ntasks') {
          result.expected = 1;
          result.targets = ['ntasks'];
          if (!tasksExport) throw new Error(tasksExportError ?? 'no Ntasks export came with this backup');
          const output = path.join(working, TASKS_FILE);
          await copyItem(result, 'Ntasks', output, async () => {
            // One read through one descriptor: the set keeps the bytes that were checked and counted.
            const bytes = await readPrivateExport(tasksExport, { fs: io });
            const kept = parseNtasksBackup(bytes);
            await io.writeFile(output, bytes, { flag: 'wx', mode: 0o600 });
            result.takenAt = kept.takenAt;
            result.format = kept.format;
            result.rows = kept.rows;
          });
          return;
        }
        // With no task service connected the installation has no tasks to keep.
        stages.taskHub = stage('not_configured');
      });

      if (stages.assets.status !== 'failed') {
        await attempt('assets', async (result) => {
          const client = adapters.cloudflareD1 ?? createCloudflareD1BackupClient({ repoRoot, transport, env: adapters.env ?? process.env });
          const selection = await client.inventory();
          const inventoryKey = cloudflareD1InventoryKey(selection);
          const targets = selection?.targets ?? [];
          result.targets = [...assetBackups.map(source => source.asset), ...targets.map(target => target.asset)];
          result.expected = assetBackups.length + targets.length;
          const nativeAssets = new Set(targets.map(target => target.asset));
          if (assetBackups.some(source => nativeAssets.has(source.asset))) throw new Error('An asset has both legacy and native D1 backup declarations; choose one before retrying.');
          for (const source of assetBackups) {
            const output = path.join(working, ASSET_DATABASES_DIR, source.asset);
            await copyItem(result, source.asset, output, async () => {
              const directory = await freshDirectory(root);
              if (containerMode) await io.chown(directory, worker.clientUid, worker.clientGid);
              await backupAsset({ source, repoRoot, output, directory, io, command });
            });
          }
          const names = client.databaseNames?.() ?? new Map();
          const stems = databaseFileStems(targets, names);
          for (const target of targets) {
            // Checked before any path is built from it: a selection's asset is any text without spaces.
            if (!FOLDER_NAME.test(target.asset)) {
              fail(result, target.databaseId, new Error('The asset\'s id cannot name a folder'));
              continue;
            }
            const relative = path.posix.join(ASSET_DATABASES_DIR, target.asset);
            const output = path.join(working, relative), stem = stems.get(target.databaseId);
            // The export is the copied item; a failed copy also removes its receipt.
            const custody = await copyItem(result, target.databaseId, path.join(output, `${stem}.sql.gz`), () =>
              copyCloudflareD1({ client, selection, target, output, stem, databaseName: names.get(target.databaseId), io }));
            if (custody) cloudflareCustody.push({ directory: relative, ...custody });
            else await removePartial(path.join(output, `${stem}.receipt.json`), result);
          }
          if (cloudflareD1InventoryKey(await client.inventory()) !== inventoryKey) throw new Error('Cloudflare D1 selection changed during backup; the previous complete set is preserved.');
          if (!result.expected) stages.assets = stage('not_configured');
        });
      }

      if (stages.history.status !== 'failed') {
        if (historyDirectory === null) stages.history = stage('not_configured');
        else await attempt('history', async result => {
          result.expected = 1;
          await copyItem(result, 'Published analytical generations', path.join(working, 'history'), async () => {
            historyCustody = await backupAnalyticalHistory({
              installation: installationDir({ root: repoRoot, env: adapters.env ?? process.env }),
              relative: historyDirectory, output: path.join(working, 'history'), io,
            });
          });
        });
      }

      if (containerMode && stages.recovery.status === 'completed') {
        try { await verifyContainerRecovery(path.join(working, RECOVERY_DIR), { customer }); }
        catch (error) { fail(stages.recovery, 'Credential generation', error); }
      }

      if (stages.recovery?.status === 'failed') await removePartial(path.join(working, RECOVERY_DIR), stages.recovery);

      await attempt('instructions', async () => {
        await io.writeFile(path.join(working, 'RESTORE.md'), restoreInstructions(startedAt, stages, retentionDays, retention, containerMode, taskHub === 'ntasks'));
        record = {
          format: 'noticeos-backup-v1', startedAt, complete: storesComplete(),
          ...(!storesComplete() ? { failed: stores.filter(key => stages[key].status === 'failed') } : {}),
          ...(reportFilesCustody ? { reportFiles: reportFilesCustody } : {}),
          ...(historyCustody ? { analyticalHistory: historyCustody } : {}),
          ...(cloudflareCustody.length ? { cloudflareD1: cloudflareCustody } : {}),
        };
        await io.writeFile(path.join(working, BACKUP_RECORD), JSON.stringify(record, null, 2) + '\n');
      });
      if (cleanOutputs && stages.instructions.status === 'completed' && (storesComplete() || hasCopies())) {
        await attempt('publication', async () => {
          if (containerMode) await ownContainerBackup(working, worker, { shared: new Set([...reportFiles.keys()].map(name => path.join(REPORT_FILES, name))) });
          if (offsiteBackupDir) await listOwnSets();
          destination = await publishDirectory(working, root, day);
          folder = path.basename(destination);
          offsiteFolder = folder;
          published = true;
        });
        if (published && storesComplete()) await limitSameDaySets(root, folder);
      }
      if (offsiteBackupDir && published) {
        await attempt('offsite', async () => {
          await assertOffsiteBackupDestination({ repoRoot, directory: offsiteBackupDir, transport, env: adapters.env ?? process.env }, { fs: io });
          // The existing synchronization parent must exist. Never fabricate a
          // local replacement for an unavailable sync mount.
          await io.access(path.dirname(offsiteBackupDir));
          await io.mkdir(offsiteBackupDir, { recursive: true });
          if (containerMode) {
            const directory = await io.lstat(offsiteBackupDir);
            if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Backup handoff must be a private regular folder.');
            await io.chmod(offsiteBackupDir, 0o700);
            await io.chown(offsiteBackupDir, worker.operatorUid, worker.operatorGid);
          }
          await removeCutOffOffsiteCopies();
          await recoverPrevious(offsiteBackupDir);
          const offsiteWorking = await freshOffsiteCopy();
          const omit = [RECOVERY_DIR, ...(reportFilesCustody ? [REPORT_FILES, BACKUP_RECORD] : [])];
          if (containerMode) await copyOffsiteBackup(destination, offsiteWorking, worker, { fs: io, omit });
          else await io.cp(destination, offsiteWorking, { recursive: true, filter: source => !omit.includes(path.relative(destination, source)) });
          if (reportFilesCustody) {
            const owner = containerMode ? worker : null;
            const packed = await packDirectory(path.join(destination, REPORT_FILES), path.join(offsiteWorking, REPORT_FILES_ARCHIVE),
              { io, mtime: Math.floor(now() / 1000), expected: reportFiles, owner });
            await writeNewFile(io, path.join(offsiteWorking, BACKUP_RECORD), JSON.stringify({ ...record,
              reportFiles: { archive: REPORT_FILES_ARCHIVE, ...packed, list: reportFilesCustody.list } }, null, 2) + '\n', owner);
          }
          for (const { directory, ...custody } of cloudflareCustody) {
            const archive = path.join(offsiteWorking, directory, custody.gzip.file);
            await assertArchive(archive, custody.gzip, { io });
            const receipt = await io.readFile(archive.replace(/\.sql\.gz$/u, '.receipt.json'), 'utf8');
            if (JSON.stringify(JSON.parse(receipt)) !== JSON.stringify(custody)) throw new Error('The copied database receipt differs from its export.');
          }
          if (historyCustody) await verifyAnalyticalHistoryBackup(path.join(offsiteWorking, 'history'), { io, expected: historyCustody });
          offsiteFolder = path.basename(await publishDirectory(offsiteWorking, offsiteBackupDir, folder));
          if (storesComplete()) await limitSameDaySets(offsiteBackupDir, offsiteFolder);
        });
      }
    }

    if (ownsClaim && stages.retention.status !== 'failed' && published && storesComplete()
      && ['completed', 'not_configured'].includes(stages.offsite.status)) await attempt('retention', async (result) => {
      for (const base of [root, ...(offsiteBackupDir ? [offsiteBackupDir] : [])]) {
        try { await prune(base, result); }
        catch (error) { fail(result, base, error); }
      }
    });
    // Named after the cleanup, which a failed retention would stop.
    for (const [set, damage] of damagedSets) {
      fail(stages.retention, set, `${damage} The cleanup keeps that set until you delete or rename its folder.`);
    }
    for (const dir of temporary) {
      try { await io.rm(dir, { recursive: true, force: true }); temporary.delete(dir); }
      catch (error) { fail(stages.cleanup, dir, error); }
    }
    // A copy that could not be removed keeps its note for the next run.
    for (const [dir, note] of offsiteNotes) if (!temporary.has(dir)) {
      try { await io.rm(note, { force: true }); }
      catch (error) { fail(stages.cleanup, note, error); }
    }
    // After a failed cleanup the next backup still removes some of what is there.
    if (offsiteBackupDir && stages.offsite.status === 'completed' && ![stages.retention, stages.cleanup].some(({ status }) => status === 'failed')) {
      try { offsiteLeftovers = await findOffsiteLeftovers(); }
      catch (error) { fail(stages.retention, offsiteBackupDir, error); }
    }
  } finally {
    if (claim) {
      try { await claim.release(); }
      catch (error) { fail(stages.cleanup, claim.directory, error); }
    }
  }
  // A task hub this installation does not link (`linked`) is not missing.
  const complete = storesComplete() && stages.instructions.status === 'completed';
  const ok = Object.values(stages).every((result) => ['completed', 'not_configured'].includes(result.status));
  const firstFailed = Object.entries(stages).find(([, result]) => result.status === 'failed');
  const backupSet = { path: published ? destination : null, complete: published && complete };
  const finishedAt = new Date(now()).toISOString();
  const hostFolder = containerMode ? backupFolder((adapters.env ?? process.env).NOTICEOS_HOST_FOLDER) : null;
  const hostOffsite = containerMode ? backupFolder((adapters.env ?? process.env).NOTICEOS_HOST_BACKUP_OFFSITE_PARENT) : null;
  const report = {
    format: 'noticeos-backup-report-v1', startedAt, finishedAt, ok, backupSet,
    context: containerMode ? 'backup-worker' : 'host',
    locations: {
      local: { path: published ? hostFolder ? path.join(hostFolder, 'state/.local/backups', folder) : destination : null, context: hostFolder || !containerMode ? 'host' : 'backup-worker' },
      offsite: { path: offsiteBackupDir ? path.join(hostOffsite ?? offsiteBackupDir, ...(hostOffsite ? ['backups', offsiteFolder] : [offsiteFolder])) : null, context: hostOffsite || !containerMode ? 'host' : 'backup-worker' },
    },
    ...(offsiteLeftovers ? { offsiteLeftovers } : {}),
    stages: Object.fromEntries(Object.entries(stages).map(([key, result]) => [key, { label: LABELS[key], ...result }])),
  };
  const backup = backupEvidenceFromReport(report);
  let reported = false;
  try {
    await writeOwnFile(io, path.join(path.dirname(root), BACKUP_REPORT_FILE), report, containerMode ? worker : null);
    reported = true;
  } catch { /* The returned verdict says the report is missing. */ }
  return {
    ok,
    // Container jobs return only a bounded verdict to the Tower. Full stage
    // diagnostics are in the operator's private backup report.
    detail: (containerMode ? containerSummary(stages, firstFailed, claimIssue, reported) : summary(stages))
      + (offsiteLeftovers ? `${containerMode ? '' : '.'} ${offsiteLeftoversLine(offsiteLeftovers)}` : ''), day, startedAt, finishedAt,
    ...(firstFailed ? { stage: firstFailed[0], cause: firstFailed[1].cause, ...(firstFailed[1].provider ? { provider: firstFailed[1].provider } : {}) } : {}),
    ...(backup ? { backup } : {}),
    backupSet,
    stages,
    // Existing workflow recording projects outcomes, never arbitrary objects.
    // Keep store counts and stage verdicts visible without exposing raw errors.
    outcomes: Object.entries(stages).map(([id, result]) => ({
      id,
      ...(result.status === 'not_configured' ? { status: 'skipped' } : { ok: result.status === 'completed' }),
      ...(result.expected === null ? {} : {
        attempted: result.expected, succeeded: result.copied, failed: result.expected - result.copied,
      }),
    })),
  };
}

function restoreInstructions(startedAt, stages, retentionDays, retention, containerMode = false, tasksInNtasks = false) {
  const parts = ['postgres', 'r2', 'taskHub', 'assets', 'history', ...(containerMode ? ['recovery'] : [])];
  const incomplete = parts.some(key => !['completed', 'not_configured'].includes(stages[key].status));
  const stores = parts.map((key) => {
    const result = stages[key];
    return `- ${LABELS[key]}: ${result.status}; ${result.copied}/${result.expected ?? 'unknown'} copied`
      + (result.rows ? `; rows: ${Object.entries(result.rows).map(([table, rows]) => `${table} ${rows}`).join(', ')}` : '')
      + (key === 'assets' ? result.errors.map(error => `\n  - Failed item: ${error.item}`).join('') : '');
  }).join('\n');
  const customerRestore = containerMode ? `- For customer recovery, restore into the new installation's \`noticeos\` database.
  If the set includes \`recovery/customer-runtime.json\`, run \`pnpm db:prepare-customer-roles\`
  with the new stack's selector to generate and verify its logins. In a private copy of the
  runtime file, replace \`database.identity\` and \`database.grant\` with the plan's two internal URLs.
  Keep the identity secret and workspace mapping. If the file declares \`mailDelivery\`, restore its relay
  file from \`recovery/identity-mail/\` beside it. Keep both files owned by the app user with
  mode \`0600\`. Run customer preflight before enabling the profile.
  Without a checkout, \`deploy/cloud/server.md\` in the repository runs these steps from the app's image.
` : '';
  return `# NoticeOS backup — ${startedAt.slice(0, 10)}

Created at ${startedAt} by \`scripts/host-backup.mjs\` (nightly 04:00 UTC or
manual \`pnpm os:backup\`) as set ${randomUUID()}. ${retention
    ? `Retention keeps ${retention.daily} daily and ${retention.weekly} weekly complete sets (first successful set of each UTC Monday week).`
    : `Dated dirs are pruned after ${retentionDays} days.`}
A UTC day keeps its ${SETS_PER_DAY} newest complete sets: \`<date>\`, then \`<date>-<HHMMSS>\` for each later one.
It keeps more when an older set holds analytical history files that no other kept set covers.
${retention ? 'A day kept only as a weekly set keeps its newest one.\n' : ''}Sets of older days are pruned only after all configured stores and the offsite handoff succeed. The limit for
one day applies to the local sets as soon as a complete one is saved, even if its offsite handoff then fails.
With two or more weekly slots, an available week-old anchor stays until its replacement is a week old.

## Backup set

${stores}

${incomplete
    ? '**Incomplete backup.** Restore only the successful items listed above. Use a complete set for full recovery.'
    : 'This set contains every required store. Check the copy results before restoring.'}
The Postgres dump and each SQLite file are individually consistent; the stores are copied in sequence,
not at one shared instant. Copy completion does not establish restore verification.
The job-run record reports the final offsite handoff separately. A handoff into
the synchronization folder does not establish completed remote synchronization.

## ${incomplete ? 'File guide for the items marked as copied above' : 'Contents'}

- \`${POSTGRES_DUMP_FILE}\`: custom-format operational Postgres dump, taken on
  the declared Compose service's local socket. Schema ownership and ACLs are kept;
  ${containerMode ? 'protected role credentials and bootstrap secrets are kept separately in `recovery/`.' : 'role passwords and host bootstrap secrets are excluded.'}
- \`${REPORT_FILES}/\`: the immutable blobs and online SQLite metadata snapshots from \`.wrangler/state/v3/r2/\`.
  The offsite copy holds them as one file, \`${REPORT_FILES_ARCHIVE}\`, which unpacks to the same folder.
  In a local set, a blob that did not change is a hard link to the copy in an earlier set. Each set
  holds every file it needs, and deleting another set removes none of them. Do not edit a file here:
  the edit would show in every set that shares it.
- \`${REPORT_FILES_LIST}\`: the SHA-256 of each file in \`${REPORT_FILES}/\`. \`backup.json\` records the
  list's own SHA-256 and the number of files, and in the offsite copy the archive's size and SHA-256.
${tasksInNtasks
    ? stages.taskHub.status === 'completed'
      ? `- \`${TASKS_FILE}\`: every row of the Ntasks task store, as its backup route hands them out (${stages.taskHub.format}).`
      : '- The task export is missing. Recover tasks from a complete backup.'
    : '- No tasks: no task service was connected when the set was taken.'}
- \`${ASSET_DATABASES_DIR}/<asset>/\`: each asset's database exports, in a folder named by the asset's id.
  - \`<database>.sql.gz\` and \`<database>.receipt.json\`, for a Cloudflare D1 database selected in
    Integrations: the verified native export and its receipt with the account, database and asset,
    SQL/compressed byte counts and SHA-256 hashes, and the D1 REST import pointer. \`<database>\` is
    made from the database's saved name, or is the database's id: read \`receipt.databaseId\`,
    \`receipt.asset\` and \`databaseName\` in the receipt to identify the database, not the file name.
  - \`*.sql.gz\` from an explicitly configured asset \`backup:prod\` task, under the names the task gave them.
- \`history/\`, when configured: every generation published at snapshot start and
  all referenced Parquet files, including held table datasets. \`custody.json\`
  records their generation content fingerprints and file sizes/SHA-256 hashes.
- \`backup.json\`: copy completeness used by daily/weekly retention.
- \`RESTORE.md\`: these copy results and restore instructions.
${containerMode ? '- `recovery/`: private bootstrap credentials and Postgres role custody, with a hashed manifest. Keep the whole set private.\n  Only the local set has it; the offsite copy leaves it out. Keep a copy of it in a password manager.\n' : ''}

## Restore

Never restore over a RUNNING system. Restore into an isolated scratch copy first;
replacing an existing installation requires an explicitly approved maintenance window.

- Inspect SQLite files: \`sqlite3 <file>.sqlite "PRAGMA integrity_check;"\`.
- Postgres: prepare roles from \`db/postgres/roles.sql\` and a separate empty
  database owned by \`noticeos_owner\`. Inside its isolated Postgres container,
  as the operating-system user \`postgres\` (required by peer authentication), run
  \`pg_restore --host=/var/run/postgresql --username=postgres --no-password --dbname=<empty-db> --exit-on-error < ${POSTGRES_DUMP_FILE}\`.
  Do not apply migrations before restoring; the dump includes the schema and
  recorded migration hashes. Reconcile rows, archive references and application
  reads/writes before accepting recovery. No existing database is replaced here.
${customerRestore}- R2: in the offsite copy, first check \`${REPORT_FILES_ARCHIVE}\` against the SHA-256 in \`backup.json\` and unpack it
  with \`tar -xzf ${REPORT_FILES_ARCHIVE}\`. In either set, run \`sha256sum -c ${REPORT_FILES_LIST}\` in this folder
  (\`shasum -a 256 -c ${REPORT_FILES_LIST}\` on a Mac): it names every missing or changed file.
  Then copy the contents of \`${REPORT_FILES}/\` back over \`.wrangler/state/v3/r2/\`. Copy them, do not move them.
  If present, restore \`recovery/resource-names.json\` into the new installation's settings folder before starting the app.
  For older sets without it, keep the original declaration or set \`rawSignalsBucket\` to the verified archive bucket before starting customer mode.
  If the restore contains several buckets, verify which physical bucket contains the indexed report objects before choosing the name.
- Analytical history: copy the whole \`history/\` tree into a new scratch folder.
  Run \`verifyAnalyticalHistoryBackup\` from \`scripts/analytical-history-backup.mjs\`
  against that folder, then use the existing history readers with its published
  manifests to read retained rows. Parquet files and manifests must stay together;
  PostgreSQL does not contain rows held only in history. Byte custody does not
  authorize operational row deletion or establish analytical readback by itself.
- Asset SQL: \`gzip -t <export>.sql.gz\` checks the archive; \`gzip -dc <export>.sql.gz > restore.sql\`
  decompresses it. Verify against an isolated database before any separately approved production restore.
- Native D1: use the account/database and hashes in \`<database>.receipt.json\`, verify
  both the gzip and decompressed SQL, and test the SQL in an isolated database.
  The receipt links Cloudflare's REST import procedure. Import into a named
  remote database is a separate, explicitly approved operation; this backup
  performs no restore, database deletion or schema migration.
${tasksInNtasks && stages.taskHub.status === 'completed'
    ? `- Task hub: in an Ntasks checkout of the version the set was taken from, run\n  \`node tools/migrate/src/cli.ts restore --from <this-dir>/${TASKS_FILE} --store restored.sqlite\`.\n  It loads every row into a new store copy and prints \`0 differences.\` when the copy matches the file.`
    : ''}

Operational detail and the restore drill: scripts/README.md in the repo.
Cadence and retention: config/host-backup.README.md.
Terminology: CONTEXT.md in the repo.
`;
}
