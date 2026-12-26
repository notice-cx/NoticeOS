// What one day's page-speed reading holds (`crux.ts` writes it to
// `hygiene_checks`, check `crux-vitals`), and those readings as the rows of an
// asset's `crux_page_speed` panel table. Reading them calls no provider.

import type { Transaction } from '@noticeos/postgres';
import { asRecord } from './shared.js';

export const CRUX_CHECK_ID = 'crux-vitals';

/** The form factors read for each site, the first one preferred for the headline. */
export const CRUX_FORM_FACTORS = ['PHONE', 'DESKTOP'] as const;
export type CruxFormFactor = (typeof CRUX_FORM_FACTORS)[number];

/** One form factor's p75s. LCP and INP in milliseconds; CLS unitless. */
export interface CruxVitals {
  lcp: number | null;
  inp: number | null;
  cls: number | null;
  /** The dates CrUX aggregated, `YYYY-MM-DD`. */
  collectionPeriod: { firstDate: string; lastDate: string } | null;
}

/** A form factor CrUX holds too few visits for is null. */
export type CruxByFormFactor = Record<CruxFormFactor, CruxVitals | null>;

/** One page of a site's reading. `formFactors` is null when CrUX did not
 * answer for the page that day, which says nothing about its visits. */
export interface CruxPageReading {
  url: string;
  formFactors: CruxByFormFactor | null;
}

/** How far back a panel's page-speed table reaches. Each reading already
 * covers 28 days, so a change shows only over a longer stretch than the
 * archive window. */
export const PAGE_SPEED_WINDOW_DAYS = 90;

/** One device's page speed on one day, for the whole site or one page. A row
 * without figures says why in `state`; it never carries a zero in their place. */
export interface PanelPageSpeedRow {
  reportDate: string;
  scope: 'site' | 'page';
  /** The address CrUX was asked about, empty when the reading does not name it. */
  url: string;
  device: 'mobile' | 'desktop';
  lcpP75: number | null;
  inpP75: number | null;
  clsP75: number | null;
  /** `not-enough-data`: CrUX holds too few visits. `not-read`: it gave no answer that day. */
  state: 'measured' | 'not-enough-data' | 'not-read';
  /** The days CrUX aggregated, null without figures. */
  periodStart: string | null;
  periodEnd: string | null;
}

const DEVICES = { PHONE: 'mobile', DESKTOP: 'desktop' } as const satisfies Record<CruxFormFactor, PanelPageSpeedRow['device']>;
const figure = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function deviceRows(reportDate: string, scope: PanelPageSpeedRow['scope'], url: string, stored: unknown): PanelPageSpeedRow[] {
  const formFactors = asRecord(stored);
  return CRUX_FORM_FACTORS.map((formFactor) => {
    const vitals = asRecord(formFactors?.[formFactor]);
    const figures = { lcpP75: figure(vitals?.lcp), inpP75: figure(vitals?.inp), clsP75: figure(vitals?.cls) };
    const measured = Object.values(figures).some((value) => value !== null);
    const period = measured ? asRecord(vitals?.collectionPeriod) : null;
    return {
      reportDate, scope, url, device: DEVICES[formFactor], ...figures,
      state: formFactors === null ? 'not-read' : measured ? 'measured' : 'not-enough-data',
      periodStart: text(period?.firstDate), periodEnd: text(period?.lastDate),
    };
  });
}

/** An asset's stored page-speed readings since `from`, oldest day first. A day
 * with no reading has no row. */
export async function readPageSpeedRows(tx: Transaction, asset: string, from: string): Promise<PanelPageSpeedRow[]> {
  const readings = await tx.query<{ date: string; detail: string }>(
    `SELECT observed_on AS date, detail::text AS detail
       FROM noticeos.hygiene_checks
      WHERE asset_id = $1 AND check_id = $2 AND observed_on >= $3::date
      ORDER BY observed_on`,
    [asset, CRUX_CHECK_ID, from],
  );
  return readings.flatMap(({ date, detail }) => {
    const reading = asRecord(JSON.parse(detail)) ?? {};
    const pages = Array.isArray(reading.pages) ? reading.pages : [];
    return [
      ...deviceRows(date, 'site', text(reading.origin) ?? '', reading.formFactors),
      ...pages.flatMap((page) => {
        const url = text(asRecord(page)?.url);
        return url === null ? [] : deviceRows(date, 'page', url, asRecord(page)?.formFactors);
      }),
    ];
  });
}
