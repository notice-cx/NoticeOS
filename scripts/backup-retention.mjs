const DAY_MS = 86_400_000;

export function validateBackupRetention(value) {
  if (value === undefined) return null; // Existing hosts retain their age policy.
  if (!value || !Number.isInteger(value.daily) || value.daily < 1 || value.daily > 365
    || !Number.isInteger(value.weekly) || value.weekly < 1 || value.weekly > 52) {
    throw new Error('retention needs daily (1–365) and weekly (1–52) counts');
  }
  return value;
}

/** Partial reruns use the UTC day and a v4 UUID, never an arbitrary suffix. */
export function isBackupRetry(name) {
  return backupDate(name.slice(0, 10)) !== null
    && /^.{10}-incomplete-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(name);
}

export function backupDate(name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) return null;
  const date = Date.parse(`${name}T00:00:00Z`);
  return Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === name ? date : null;
}

/** The complete sets one UTC day keeps: its newest ones. */
export const SETS_PER_DAY = 3;

/** The UTC day of a set's folder: `<date>` for the first set of a day and
 * `<date>-<HHMMSS>` for each later complete one, so that sorting the names
 * sorts the sets by age (see `laterSetName` for 235960 to 235999). Null for every other name, incomplete retries included. */
export function backupSetDay(name) {
  const [, day] = /^(\d{4}-\d{2}-\d{2})(?:-(?:(?:[01]\d|2[0-3])[0-5]\d[0-5]\d|2359[6-9]\d))?$/u.exec(name) ?? [];
  return day !== undefined && backupDate(day) !== null ? day : null;
}

/** The folder of a complete set whose UTC day already has `sets`: the wanted
 * name, or the second after the newest set when the wanted one would not sort
 * after it because the clock went back. The names of one day therefore sort by
 * age, and no set takes the name of another. After 235959 they count on to
 * 235999: a set needs a name more than the name needs to be a time. */
export function laterSetName(wanted, sets) {
  const newest = [...sets].sort().at(-1);
  if (newest === undefined || wanted > newest) return wanted;
  const [, day, hour, minute, second] = /^(.{10})-(\d\d)(\d\d)(\d\d)$/u.exec(newest);
  const next = (Number(hour) * 60 + Number(minute)) * 60 + Number(second) + 1;
  if (next < 86_400) return `${day}-${new Date(next * 1000).toISOString().slice(11, 19).replaceAll(':', '')}`;
  if (second === '99') throw new Error(`The clock went back, and no name of that day sorts after ${newest}.`);
  return `${day}-2359${Number(second) + 1}`;
}

/** Whether the report belongs to a set that was saved with a `backup.json`.
 * The report of a set from before that record existed never names it. */
export const reportNamesRecord = report => report.includes('`backup.json`');

/** Read the generated format, not the product name in its title: old backups
 * keep the branding they were created with. Null means unrecognized, never
 * permission to delete a manual or malformed report. */
export function backupReportComplete(report, day) {
  if (backupDate(day) === null || !report.split('\n', 1)[0].endsWith(` backup — ${day}`)
    || !report.startsWith('# ')) return null;
  if (report.includes('by `scripts/host-backup.mjs`') && report.includes('## Backup set\n')) {
    const operational = ['D1', 'Postgres'].filter((label) => new RegExp(`^- ${label}:`, 'm').test(report));
    if (operational.length !== 1) return null;
    const labels = [...operational, 'R2', 'Task hub', ...['Asset databases', 'Analytical history', 'Recovery credentials']
      .filter(label => new RegExp(`^- ${label}:`, 'm').test(report))];
    const results = labels.map((label) =>
      new RegExp(`^- ${label}: (completed|not_configured|failed); (\\d+)\\/(\\d+|unknown) copied$`, 'm').exec(report));
    if (results.some((result) => !result)) return null;
    return results.every(([, status, copied, expected]) => status === 'not_configured'
      ? copied === '0' && ['0', 'unknown'].includes(expected)
      : status === 'completed' && expected !== 'unknown' && copied === expected);
  }
  if (report.includes('Written by `scripts/os-up.mjs`') && report.includes('## This run\n')) {
    const results = [
      /^- D1: (\d+)\/(\d+) database\(s\)$/m,
      /^- R2: (\d+)\/(\d+) database\(s\) \+ \d+ blob\(s\)$/m,
      /^- task hub: (\d+)\/(\d+) database\(s\)$/m,
    ].map((pattern) => pattern.exec(report));
    if (results.some((result) => !result)) return null;
    if (results.some(([, copied, expected]) => copied !== expected)) return false;
    // That generator omitted blob-copy failures from its report. Equal DB
    // counts cannot prove the R2 store complete. Preserve this history until
    // an explicitly complete week-old set can replace its recovery role.
    return 'legacy_unverified';
  }
  return null;
}

/** Keep recent complete days and the first complete set of each recent UTC
 * Monday week. Keeping the first preserves an anchor as daily copies rotate. */
export function retainedBackupDates(dates, { daily, weekly }) {
  const sorted = [...new Set(dates)].filter((day) => backupDate(day) !== null).sort();
  const anchors = new Map();
  for (const day of sorted) {
    const date = backupDate(day);
    const week = date - ((new Date(date).getUTCDay() + 6) % 7) * DAY_MS;
    if (!anchors.has(week)) anchors.set(week, day);
  }
  const weeklyDates = [...anchors.values()].slice(-weekly);
  // A missed Monday can make last week's first copy only a day or two old.
  // Keep an older anchor in that slot until its replacement is a week old.
  if (weekly > 1 && sorted.length) {
    const cutoff = backupDate(sorted.at(-1)) - 7 * DAY_MS;
    const older = [...anchors.values()].filter((day) => backupDate(day) <= cutoff).at(-1);
    if (older && !weeklyDates.some((day) => backupDate(day) <= cutoff)) weeklyDates[0] = older;
  }
  return new Set([...sorted.slice(-daily), ...weeklyDates]);
}
