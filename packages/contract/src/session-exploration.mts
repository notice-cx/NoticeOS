/** Daily, mutually exclusive session-path counts an asset may send in its report; no raw visitor or session identifiers.
 * They are checked and stored with the report, and no page draws them. */
export interface ExplorationPath { surfaces: string[]; sessions: number; ending: 'exit' | 'continued' | 'unknown' }
export interface ExplorationSurface { id: string; label: string }
export interface SessionExplorationReport {
  schemaVersion: 1; source: 'first-party'; journeyId: string; journeyVersion: number; definitionId: string;
  date: string; timeZone: string; sessionTimeoutMinutes: number;
  sessions: number; surfaces: ExplorationSurface[]; paths: ExplorationPath[];
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const id = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000_000;
const date = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
function dayAt(at: number, timeZone: string): string {
  const p = new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  return `${p.find(p => p.type === 'year')!.value}-${p.find(p => p.type === 'month')!.value}-${p.find(p => p.type === 'day')!.value}`;
}
export function readSessionExplorationReport(v: unknown): SessionExplorationReport | null {
  if (!record(v) || !keys(v, ['schemaVersion','source','journeyId','journeyVersion','definitionId','date','timeZone','sessionTimeoutMinutes','sessions','surfaces','paths']) ||
    v.schemaVersion !== 1 || v.source !== 'first-party' || !id(v.journeyId) || !Number.isSafeInteger(v.journeyVersion) || Number(v.journeyVersion) < 1 || Number(v.journeyVersion) > 1_000_000 || !id(v.definitionId) || !date(v.date) ||
    typeof v.timeZone !== 'string' || v.timeZone.length > 64 || !Number.isInteger(v.sessionTimeoutMinutes) ||
    Number(v.sessionTimeoutMinutes) < 1 || Number(v.sessionTimeoutMinutes) > 1440 || !count(v.sessions) ||
    !Array.isArray(v.surfaces) || v.surfaces.length < 1 || v.surfaces.length > 32 || !Array.isArray(v.paths) || v.paths.length > 128) return null;
  try { dayAt(0, v.timeZone); } catch { return null; }
  const surfaces: ExplorationSurface[] = [];
  const ids = new Set<string>();
  for (const s of v.surfaces) {
    if (!record(s) || !keys(s, ['id','label']) || !id(s.id) || ids.has(s.id) || typeof s.label !== 'string' || s.label.trim() !== s.label || !s.label || s.label.length > 64 || /[\x00-\x1f\x7f]/.test(s.label)) return null;
    ids.add(s.id); surfaces.push({id: s.id, label: s.label});
  }
  const paths: ExplorationPath[] = [], seen = new Set<string>();
  let represented = 0;
  for (const p of v.paths) {
    if (!record(p) || !keys(p, ['surfaces','sessions','ending']) || !Array.isArray(p.surfaces) || p.surfaces.length < 1 || p.surfaces.length > 8 ||
      !p.surfaces.every((s, i, values): s is string => typeof s === 'string' && ids.has(s) && (i === 0 || s !== values[i - 1])) || !count(p.sessions) || p.sessions === 0 ||
      (p.ending !== 'exit' && p.ending !== 'continued' && p.ending !== 'unknown')) return null;
    const key = JSON.stringify([p.surfaces, p.ending]);
    if (seen.has(key)) return null;
    seen.add(key); represented += p.sessions;
    paths.push({surfaces: [...p.surfaces], sessions: p.sessions, ending: p.ending});
  }
  if (represented > v.sessions) return null;
  return {schemaVersion: 1, source: 'first-party', journeyId: v.journeyId, journeyVersion: Number(v.journeyVersion), definitionId: v.definitionId, date: v.date,
    timeZone: v.timeZone, sessionTimeoutMinutes: Number(v.sessionTimeoutMinutes), sessions: v.sessions, surfaces, paths};
}
/** Reports close after the local day plus inactivity timeout; corrections replace a whole daily histogram. */
export function readSessionExplorationReports(v: unknown, generatedAt?: string): SessionExplorationReport[] | null {
  if (!Array.isArray(v) || v.length > 8) return null;
  const reports: SessionExplorationReport[] = [], seen = new Set<string>();
  for (const raw of v) {
    const r = readSessionExplorationReport(raw);
    if (!r || (generatedAt !== undefined && (!Number.isFinite(Date.parse(generatedAt)) || r.date >= dayAt(Date.parse(generatedAt) - r.sessionTimeoutMinutes * 60_000, r.timeZone)))) return null;
    const key = `${r.journeyId}:${r.date}`;
    if (seen.has(key)) return null;
    seen.add(key); reports.push(r);
  }
  return reports;
}
