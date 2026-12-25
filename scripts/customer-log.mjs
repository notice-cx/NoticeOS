/** Lines for a customer server's container log: one JSON object per line.
 * Values are ids, counts, durations and fixed words. A line never holds an
 * address, query, header, body, key, email address or a site's own name, so
 * every field is chosen here rather than copied from what a job returned. */

// No dot: a warning that is only an address, or that names one as its code, is not a word.
const WORD = /^[a-z][a-z0-9_-]{0,63}$/iu;
// Fields of a Worker's own JSON warning that hold only a fixed word or a number.
const WORKER_WORDS = ['lane', 'stage', 'kind', 'code', 'outcome'];
const WORKER_NUMBERS = ['status', 'elapsedMs', 'attempt'];

export function writeCustomerLog(line, write = text => console.log(text)) {
  write(JSON.stringify({ at: new Date().toISOString(), ...line }));
}

/** What a job's answer counted. A list is counted, not shown: its entries can name a site. */
export function jobCounts(value) {
  const counts = {};
  if (!value || typeof value !== 'object') return counts;
  for (const key of ['attempted', 'succeeded', 'unchanged', 'failed', 'unfinished']) {
    const field = value[key];
    if (Number.isFinite(field)) counts[key] = field;
    else if (Array.isArray(field)) counts[key] = field.length;
  }
  if (typeof value.outcome === 'string' && WORD.test(value.outcome)) counts.outcome = value.outcome;
  return counts;
}

/** A backup's result as fixed words: whether it saved, and the stage and cause of a failure. */
export function backupLogFields(result) {
  if (!result || typeof result !== 'object') return {};
  return { ok: result.ok === true,
    ...(typeof result.stage === 'string' && WORD.test(result.stage) ? { stage: result.stage } : {}),
    ...(typeof result.cause === 'string' && WORD.test(result.cause) ? { cause: result.cause } : {}) };
}

/** A Worker's warning or error, kept only as its event name and the fields above.
 * Other Worker text can quote a site, an address or a provider's answer, so an
 * error line with no event name is kept only as the fact that one was written. */
export function workerLogEvent({ level, message } = {}) {
  const severity = level === 'warn' || level === 'warning' ? 'warn' : level === 'error' ? 'error' : null;
  if (!severity) return null;
  const text = typeof message === 'string' ? message.trim() : '';
  if (WORD.test(text)) return { event: 'worker', level: severity, name: text };
  let parsed;
  try { parsed = JSON.parse(text); } catch { /* not an event */ }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.event !== 'string' || !WORD.test(parsed.event)) {
    return severity === 'error' ? { event: 'worker', level: severity, name: 'unnamed' } : null;
  }
  const line = { event: 'worker', level: severity, name: parsed.event };
  for (const key of WORKER_WORDS) if (typeof parsed[key] === 'string' && WORD.test(parsed[key])) line[key] = parsed[key];
  for (const key of WORKER_NUMBERS) if (Number.isFinite(parsed[key])) line[key] = parsed[key];
  return line;
}
