import { currencyMinorDigits } from '@noticeos/contract/money';
// Number formatting. Presentation only — every metric renders through a stat
// component that bakes in tabular-nums, so these never worry about alignment.

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const USD_CENTS = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const USD_FRACTIONAL_CENTS = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});

const INT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

const COMPACT = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

/** Dollars. An exact amount (`ExactUsd`, a number's digits as text) is
 * formatted from the decimal itself, never through a float. */
export function formatUsd(n: number | `${number}`, opts?: { cents?: boolean; fractionalCents?: boolean }): string {
  return (opts?.fractionalCents ? USD_FRACTIONAL_CENTS : opts?.cents ? USD_CENTS : USD).format(n);
}

/** A price that can be less than a cent, which whole cents would show as free. */
export function formatSmallUsd(n: number): string {
  return formatUsd(n, n > 0 && n < 0.01 ? { fractionalCents: true } : { cents: true });
}

export function formatInt(n: number): string {
  return INT.format(n);
}

const ORDINAL = new Intl.PluralRules("en-US", { type: "ordinal" });
const ORDINAL_SUFFIX: Record<string, string> = { one: "st", two: "nd", few: "rd", other: "th" };

/** A place in a list: 1st, 2nd, 3rd, 11th, 22nd. */
export function formatOrdinal(n: number): string {
  return `${formatInt(n)}${ORDINAL_SUFFIX[ORDINAL.select(n)] ?? "th"}`;
}

export function formatCompact(n: number): string {
  return COMPACT.format(n);
}

const COMPACT_WHOLE = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 0,
});

/**
 * A count-axis tick in at most four characters: the Wall's count axis is a
 * fixed 2rem column. The tick keeps one decimal while that still fits
 * ("59.5", "1.9K") and drops it when it does not ("931", "12K"); every bar's
 * exact value is on its own hover.
 */
export function formatAxisCount(n: number): string {
  const precise = COMPACT.format(n);
  return precise.length <= 4 ? precise : COMPACT_WHOLE.format(n);
}

/** Preserve small non-zero movement so a directional arrow never says 0%. */
export function formatPercent(n: number): string {
  if (n === 0) return "0";
  const formatted =
    Math.abs(n) < 10 ? n.toFixed(1) : Math.round(n).toString();
  return formatted.replace(/\.0$/, "");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A series label, a day (`YYYY-MM-DD`) or an accounting month (`YYYY-MM`), as
 * the compact axis label a chart prints beside it: "Sep 5", "Sep '26". Series
 * labels are calendar facts rather than instants, so it parses by hand:
 * routing one through `Date` would let the viewer's timezone move a
 * provider's day.
 */
export function formatSeriesDate(value: string): string {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(value);
  if (!match) return value;
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return value;
  return match[3] ? `${month} ${Number(match[3])}` : `${month} '${match[1]!.slice(2)}`;
}

/** An accounting period ('YYYY-MM') as the month an operator says out loud
 * ("Jul"). Parsed by hand rather than through `Date`, which would drag the
 * viewer's timezone into a label that has none. Falls back to the raw string. */
export function formatPeriodMonth(period: string): string {
  const month = MONTHS[Number(period.slice(5, 7)) - 1];
  return month ?? period;
}

const MONTHS_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** An accounting period's month in full ("August") — the Wall's revenue widget
 * names the month it is standing in and the one it is measured against. Same
 * hand parse as the short form. */
export function formatPeriodMonthLong(period: string): string {
  return MONTHS_LONG[Number(period.slice(5, 7)) - 1] ?? period;
}

/** An accounting period with its year ("August 2026"), for the one case where
 * a figure is not about the month the reader is standing in. Same hand parse,
 * same timezone-free promise. */
export function formatPeriodMonthYear(period: string): string {
  const month = MONTHS_LONG[Number(period.slice(5, 7)) - 1];
  const year = period.slice(0, 4);
  return month && /^\d{4}$/.test(year) ? `${month} ${year}` : period;
}

function parseCalendarDate(
  value: string,
): { year: string; month: string; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const month = MONTHS[Number(match[2]) - 1];
  const day = Number(match[3]);
  if (!month || day < 1 || day > 31) return null;
  return { year: match[1]!, month, day };
}

/** Human-facing labels for date-only evidence. Parse without `Date` so the
 * viewer's timezone cannot move a provider report into a neighboring day. */
export function formatCalendarDate(value: string): string {
  const date = parseCalendarDate(value);
  return date ? `${date.month} ${date.day}, ${date.year}` : value;
}

export function formatCalendarRange(first: string, last: string): string {
  const start = parseCalendarDate(first);
  const end = parseCalendarDate(last);
  if (!start || !end) return `${first}–${last}`;
  if (first === last) return formatCalendarDate(first);
  if (start.year === end.year && start.month === end.month) {
    return `${start.month} ${start.day}–${end.day}, ${start.year}`;
  }
  if (start.year === end.year) {
    return `${start.month} ${start.day}–${end.month} ${end.day}, ${start.year}`;
  }
  return `${start.month} ${start.day}, ${start.year}–${end.month} ${end.day}, ${end.year}`;
}

/** An evidence instant in the viewer's local zone, explicitly labelled.
 * Date-only reporting periods must use formatCalendarDate instead. Callers
 * retain the original instant in a time element for exact machine readback. */
export function formatTimestamp(value: string, timeZone?: string): string {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return "Unavailable";
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit",
    timeZoneName: "short", timeZone,
  }).format(instant);
}

/** An IANA zone name as a person reads it: "America / New York". The Settings
 * picker and Home's first-run clock say a zone the same way. */
export function formatZoneName(zone: string): string {
  return zone.replaceAll("_", " ").replaceAll("/", " / ");
}

export type Direction = "up" | "down" | "flat";

export function direction(n: number): Direction {
  if (n > 0) return "up";
  if (n < 0) return "down";
  return "flat";
}


/** Ledger amounts always carry their own currency. Without one there is no
 * amount to state: unavailable, never USD zero. A null amount in a known
 * currency was not fully read: a dash. */
export function formatMoney(amount: number | null, currency: string | null, opts?: { cents?: boolean }): string {
  if (currency !== null && amount === null) return '—';
  if (currency === null || amount === null || !Number.isFinite(amount)) return 'Unavailable';
  const digits = currencyMinorDigits(currency);
  if (digits === null) return 'Unavailable';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency,
    minimumFractionDigits: opts?.cents ? digits : 0,
    maximumFractionDigits: opts?.cents ? digits : 0 }).format(amount);
}

/** Money per unit of traffic, often under a cent: to the cent, or to two
 * significant digits where cents would round the figure away. */
export function formatMoneyRate(amount: number, currency: string): string {
  const digits = currencyMinorDigits(currency);
  if (digits === null) return 'Unavailable';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, roundingPriority: 'morePrecision',
    minimumFractionDigits: digits, maximumFractionDigits: digits, minimumSignificantDigits: 2, maximumSignificantDigits: 2 }).format(amount);
}

/** A chart axis's amount: "€1.2K". */
export function formatCompactMoney(amount: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 }).format(amount);
}

export function formatSignedMoney(amount: number | null, currency: string | null, opts?: { cents?: boolean }): string {
  if (amount === null) return formatMoney(null, currency);
  return `${amount > 0 ? '+' : amount < 0 ? '−' : ''}${formatMoney(Math.abs(amount), currency, opts)}`;
}

/** "Sep 6–8", "Aug 30–Sep 2", "Sep 6". */
export function dateRange(start: string, end: string): string {
  if (start === end) return formatSeriesDate(start);
  return start.slice(0, 7) === end.slice(0, 7)
    ? `${formatSeriesDate(start)}–${Number(end.slice(8))}`
    : `${formatSeriesDate(start)}–${formatSeriesDate(end)}`;
}
