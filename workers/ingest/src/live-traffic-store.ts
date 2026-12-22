import { GA4_PULSE_MINUTES, ga4MinuteBuckets, type Ga4MinuteRow } from '@noticeos/contract';
import { javascriptInstant, type SqlValue, type WorkspaceStore } from '@noticeos/postgres';

// A customer server's own short record of each site's live minutes
// (`noticeos.live_traffic_readings`), so today's line on the Today chart has
// no hole between Google's processed minutes and the live half hour. The
// standalone installation's minute history (`realtime_traffic_readings`)
// stays append-only and is never read or written here.

/** How long a reading is kept. Today's line needs only today's minutes; two
 * days covers a whole local day in every time zone. */
export const LIVE_TRAFFIC_KEEP_MS = 2 * 86_400_000;
const MINUTE_MS = 60_000;

export interface LiveMinutes {
  observedAtMs: number;
  /** Oldest first, ending with the minute the reading was taken in. */
  minutes: (number | null)[];
}

/** GA4's last 30 minutes as one reading keeps them: the minute the read was
 * taken in was still running, so it is left unknown, never a zero. */
export function liveMinutes(rows: readonly Ga4MinuteRow[], readAtMs: number): (number | null)[] {
  const minutes = ga4MinuteBuckets(rows, readAtMs, readAtMs);
  minutes[GA4_PULSE_MINUTES - 1] = null;
  return minutes;
}

/** Keeps one reading for every site that shares the property, and deletes
 * this workspace's readings older than `LIVE_TRAFFIC_KEEP_MS` in the same
 * transaction. A reading already kept (the same read) is not kept twice. */
export async function saveLiveMinutes(store: WorkspaceStore, assets: readonly string[], property: string,
  reading: LiveMinutes): Promise<void> {
  if (assets.length === 0) return;
  const observedAt = new Date(reading.observedAtMs).toISOString();
  await store.write(async tx => {
    const params: SqlValue[] = [tx.workspaceId, property, observedAt, JSON.stringify(reading.minutes)];
    const values = assets.map(asset => `($1::uuid,$${params.push(asset)},$2,$3::timestamptz,$4::jsonb)`);
    await tx.execute(`INSERT INTO noticeos.live_traffic_readings (workspace_id, asset_id, property_ref, observed_at, minutes)
      VALUES ${values.join(',')} ON CONFLICT DO NOTHING`, params);
    await tx.execute('DELETE FROM noticeos.live_traffic_readings WHERE observed_at < $1::timestamptz',
      [new Date(reading.observedAtMs - LIVE_TRAFFIC_KEEP_MS).toISOString()]);
  });
}

/** Deletes this workspace's readings older than `LIVE_TRAFFIC_KEEP_MS`, also
 * when no site is read any more. Returns how many went. */
export async function sweepLiveMinutes(store: WorkspaceStore, nowMs: number): Promise<number> {
  return store.write(tx => tx.execute('DELETE FROM noticeos.live_traffic_readings WHERE observed_at < $1::timestamptz',
    [new Date(nowMs - LIVE_TRAFFIC_KEEP_MS).toISOString()]));
}

/** The readings of one site's property whose minutes fall in [startMs, endMs),
 * oldest first, none taken after `nowMs`. */
export async function readLiveMinutes(store: WorkspaceStore, asset: string, property: string,
  startMs: number, endMs: number, nowMs: number): Promise<LiveMinutes[]> {
  const rows = await store.read(tx => tx.query<{ observed_at: string; minutes: string }>(
    `SELECT observed_at, minutes::text FROM noticeos.live_traffic_readings
      WHERE asset_id=$1 AND property_ref=$2 AND observed_at >= $3::timestamptz AND observed_at < $4::timestamptz
        AND observed_at <= $5::timestamptz ORDER BY observed_at`,
    [asset, property, new Date(startMs).toISOString(), new Date(endMs + GA4_PULSE_MINUTES * MINUTE_MS).toISOString(),
      new Date(nowMs).toISOString()]));
  return rows.map(row => ({ observedAtMs: Date.parse(javascriptInstant(row.observed_at)), minutes: JSON.parse(row.minutes) as (number | null)[] }));
}

/** Lays each reading's minutes on a day that starts at `startMs`, a later
 * reading over an earlier one. A minute no reading covered stays null. */
export function layLiveMinutes(day: (number | null)[], startMs: number, readings: readonly LiveMinutes[]): (number | null)[] {
  const laid = [...day];
  for (const reading of readings) {
    const firstMinute = Math.floor(reading.observedAtMs / MINUTE_MS) - (reading.minutes.length - 1);
    for (const [offset, value] of reading.minutes.entries()) {
      if (value === null) continue;
      const index = ((firstMinute + offset) * MINUTE_MS - startMs) / MINUTE_MS;
      if (Number.isInteger(index) && index >= 0 && index < laid.length) laid[index] = value;
    }
  }
  return laid;
}
