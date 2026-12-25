// A PostHog project's saved funnel insights, read as the register's funnels.
//
// The archive counts one way: people, through named events in order, each event
// optionally on one exact page, inside the report's window. An insight that
// counts the same way is picked up; one with any setting that would count
// differently is named with that setting, so a different number is never shown
// under PostHog's name for it. A setting written out at PostHog's own default
// changes nothing and is no reason to skip.

import {
  POSTHOG_FUNNEL_LIMITS,
  POSTHOG_WINDOW_DAYS,
  posthogFunnelsRefusal,
  type PosthogFunnel,
  type PosthogFunnelStep,
  type SkippedFunnel,
} from '@noticeos/contract';
import { POSTHOG_FUNNEL_ID_SOURCE } from '@noticeos/contract/configuration';
import { asRecord } from './shared.js';

type Settings = Record<string, unknown>;
/** An insight's steps, or the sentence that says why they are not read. */
type Read = { steps: PosthogFunnelStep[] } | { reason: string };

const UNREADABLE = 'Its settings could not be read.';

/** The saved funnels the archive can count, up to the register's limit, and
 * every other one with its reason. Insights that are no funnel are neither. */
export function savedFunnels(results: unknown): { funnels: PosthogFunnel[]; skipped: SkippedFunnel[] } {
  const funnels: PosthogFunnel[] = [];
  const skipped: SkippedFunnel[] = [];
  const ids = new Set<string>();
  for (const insight of Array.isArray(results) ? results : []) {
    const read = readInsight(asRecord(insight), ids);
    if (read === null) continue;
    if ('reason' in read) skipped.push(read);
    else if (funnels.length >= POSTHOG_FUNNEL_LIMITS.maxFunnels) {
      skipped.push({ name: read.name, reason: `A site tracks up to ${POSTHOG_FUNNEL_LIMITS.maxFunnels} funnels.` });
    } else {
      ids.add(read.id);
      funnels.push(read);
    }
  }
  return { funnels, skipped };
}

/** One saved insight as a funnel or the reason it is skipped; null when it is
 * deleted or no funnel at all. */
export function readInsight(insight: Settings | null, taken: ReadonlySet<string> = new Set()): PosthogFunnel | SkippedFunnel | null {
  if (insight === null || insight.deleted === true) return null;
  // An insight with a query is that query: its older filters are a copy that
  // may say less.
  const read = insight.query === undefined || insight.query === null
    ? readFilters(asRecord(insight.filters))
    : readQuery(asRecord(insight.query));
  if (read === null) return null;
  const named = [insight.name, insight.derived_name].find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
  const name = (named ?? 'Unnamed funnel').slice(0, POSTHOG_FUNNEL_LIMITS.nameMaxLength);
  if ('reason' in read) return { name, reason: read.reason };
  if (named === undefined) return { name, reason: 'It has no name in PostHog.' };
  const { minSteps, maxSteps } = POSTHOG_FUNNEL_LIMITS;
  if (read.steps.length < minSteps || read.steps.length > maxSteps) return { name, reason: `A funnel has ${minSteps} to ${maxSteps} steps; it has ${read.steps.length}.` };
  const funnel: PosthogFunnel = { id: funnelId(named, typeof insight.short_id === 'string' ? insight.short_id : null, taken), name, steps: read.steps };
  // The save's own rule decides, so a picked-up funnel is one the register
  // would accept from the Data sources tab.
  return posthogFunnelsRefusal([funnel]) === null ? funnel : { name, reason: 'An event name or page path in it cannot be tracked.' };
}

/** A query-based funnel (`FunnelsQuery`, bare or inside an `InsightVizNode`). */
function readQuery(query: Settings | null): Read | null {
  const source = query?.kind === 'InsightVizNode' ? asRecord(query.source) : query;
  if (source?.kind !== 'FunnelsQuery') return null;
  const { kind: _kind, series, funnelsFilter, ...rest } = source;
  if (!Array.isArray(series)) return { reason: UNREADABLE };
  const own = isUnset(funnelsFilter) ? {} : asRecord(funnelsFilter);
  if (own === null) return { reason: UNREADABLE };
  const refused = countingRefusal({ ...rest, ...own });
  return refused === null ? readSteps(series.map((node) => {
    const { kind, event, ...settings } = asRecord(node) ?? {};
    return { what: kind === 'EventsNode' ? 'event' : kind === 'ActionsNode' ? 'action' : 'other', event, settings };
  })) : { reason: refused };
}

/** An older filter-based funnel (`insight: "FUNNELS"`, `events` in order). */
function readFilters(filters: Settings | null): Read | null {
  if (filters?.insight !== 'FUNNELS') return null;
  const { insight: _insight, events, actions, ...rest } = filters;
  if (!isUnset(actions)) return { reason: 'A step is a PostHog action, not an event.' };
  if (!Array.isArray(events)) return { reason: UNREADABLE };
  const refused = countingRefusal(rest);
  if (refused !== null) return { reason: refused };
  const entries = events.map(asRecord);
  const orders = entries.map((entry) => entry?.order ?? 0);
  if (!orders.every((order): order is number => typeof order === 'number' && Number.isSafeInteger(order) && order >= 0)) return { reason: UNREADABLE };
  return readSteps(entries.map((entry, index) => ({ entry, order: orders[index]! })).sort((a, b) => a.order - b.order).map(({ entry }) => {
    const { id, type = 'events', order: _order, ...settings } = entry ?? {};
    return { what: entry !== null && type === 'events' ? 'event' : type === 'actions' ? 'action' : 'other', event: id, settings };
  }));
}

/** Absent, or written out as nothing: null, false, an empty text, list or
 * object, or a filter group that holds no filter. Zero is a value. */
function isUnset(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  const record = asRecord(value);
  if (record === null) return false;
  return Array.isArray(record.values) ? record.values.every(isUnset) : Object.keys(record).length === 0;
}

/** A setting's name, the same for `funnelOrderType` and `funnel_order_type`. */
const settingKey = (name: string) => name.replaceAll('_', '').toLowerCase();

/** Settings that change the period asked for, the chart or its labels, and
 * never who is counted at a step. */
const DISPLAY_SETTINGS: ReadonlySet<string> = new Set([
  'datefrom', 'dateto', 'explicitdate', 'excludeincompleteperiods', 'interval', 'comparefilter', 'compare', 'version', 'tags', 'response',
  'datacolortheme', 'layout', 'display', 'bincount', 'funnelfromstep', 'funneltostep', 'funnelstepreference', 'hiddenlegendbreakdowns',
  'breakdowntype', 'breakdownlimit', 'breakdownsorting', 'breakdownattributiontype', 'breakdownattributionvalue', 'resultcustomizations',
  'resultcustomizationby', 'goallines', 'showtrendlines', 'showlegend', 'legendposition', 'showvaluesonseries', 'showsummaryondashboards',
  'useudf', 'entitytype', 'chartstyle', 'showannotations', 'annotationsscope', 'hideincompleteconversionwindowperiods',
]);

/** Settings that change who is counted: the value PostHog counts by when none
 * is chosen, and what any other value does. */
const COUNTING_SETTINGS: Readonly<Record<string, { usual?: unknown; reason: string }>> = {
  properties: { reason: 'It filters every step.' },
  filtertestaccounts: { reason: 'It leaves out test accounts.' },
  samplingfactor: { usual: 1, reason: 'It counts a sample of events.' },
  aggregationgrouptypeindex: { reason: 'It counts groups, not people.' },
  funnelaggregatebyhogql: { usual: 'person_id', reason: 'It counts something other than people.' },
  customaggregationtarget: { reason: 'It counts something other than people.' },
  exclusions: { reason: 'It leaves out people who did another event between steps.' },
  breakdown: { reason: 'It splits people by a property.' },
  breakdowns: { reason: 'It splits people by a property.' },
  daysofweek: { reason: 'It counts only some days of the week.' },
  funnelviztype: { usual: 'steps', reason: 'It shows a trend or the time to finish, not steps.' },
};

const ORDER_REASONS: Readonly<Record<string, string>> = {
  unordered: 'Its steps count in any order.',
  strict: 'Its steps count only with no other event between them.',
};

const WINDOW_UNIT_DAYS: Readonly<Record<string, number>> = { second: 1 / 86_400, minute: 1 / 1_440, hour: 1 / 24, day: 1, week: 7, month: 30 };

/** Why a funnel's own settings count people differently, or null. */
function countingRefusal(settings: Settings): string | null {
  const set = Object.entries(settings).flatMap(([name, value]) => {
    const key = settingKey(name);
    // The fields of a breakdown and of the date range are judged beside the rest.
    return key === 'breakdownfilter' || key === 'daterange' ? Object.entries(asRecord(value) ?? { [name]: value }) : [[name, value] as const];
  }).filter(([, value]) => !isUnset(value));
  const values = new Map(set.map(([name, value]) => [settingKey(name), value]));
  for (const [name, value] of set) {
    const key = settingKey(name);
    if (DISPLAY_SETTINGS.has(key) || key === 'funnelwindowinterval' || key === 'funnelwindowintervalunit') continue;
    if (key === 'funnelordertype') {
      if (value !== 'ordered') return ORDER_REASONS[String(value)] ?? 'Its steps count in another order.';
      continue;
    }
    const rule = Object.hasOwn(COUNTING_SETTINGS, key) ? COUNTING_SETTINGS[key] : undefined;
    if (rule === undefined) return unknownSetting(name);
    if (rule.usual === undefined || value !== rule.usual) return rule.reason;
  }
  // PostHog gives people 14 days to finish unless the funnel says otherwise.
  // Any limit at least as long as the report's window changes nothing in it.
  const amount = values.get('funnelwindowinterval') ?? 14;
  const unit = values.get('funnelwindowintervalunit') ?? 'day';
  const unitDays = typeof unit === 'string' && Object.hasOwn(WINDOW_UNIT_DAYS, unit) ? WINDOW_UNIT_DAYS[unit] : undefined;
  if (typeof amount !== 'number' || unitDays === undefined) return UNREADABLE;
  return amount * unitDays >= POSTHOG_WINDOW_DAYS.funnels ? null
    : `It gives people ${amount} ${String(unit)}${amount === 1 ? '' : 's'} to finish; the report counts over ${POSTHOG_WINDOW_DAYS.funnels} days.`;
}

const unknownSetting = (name: string) =>
  /^\w{1,60}$/.test(name) ? `It uses the PostHog setting ${name}, which the report cannot count.` : UNREADABLE;

/** A step's name and labels, which count nothing. */
const STEP_LABELS: ReadonlySet<string> = new Set(['name', 'customname', 'version', 'uuid']);

function readSteps(nodes: readonly { what: string; event: unknown; settings: Settings }[]): Read {
  const steps: PosthogFunnelStep[] = [];
  for (const [index, { what, event, settings }] of nodes.entries()) {
    const at = `Step ${index + 1}`;
    if (what !== 'event') return { reason: what === 'action' ? `${at} is a PostHog action, not an event.` : `${at} is not an event.` };
    if (typeof event !== 'string') return { reason: `${at} counts any event.` };
    const { properties, ...rest } = settings;
    for (const [name, value] of Object.entries(rest)) {
      const key = settingKey(name);
      if (STEP_LABELS.has(key) || isUnset(value) || (key === 'math' && value === 'total')) continue;
      return { reason: key === 'optionalinfunnel' ? `${at} is optional.` : key.startsWith('math') ? `${at} has its own counting rule.`
        : key === 'fixedproperties' ? pageFilterRefusal(at) : unknownSetting(name) };
    }
    if (isUnset(properties) && (properties === undefined || properties === null || Array.isArray(properties))) {
      steps.push({ event });
      continue;
    }
    const path = exactPath(properties);
    if (path === null) return { reason: pageFilterRefusal(at) };
    steps.push({ event, path });
  }
  return { steps };
}

const pageFilterRefusal = (at: string) => `${at} has a filter other than one exact page path.`;

/** The page path when a step's one filter is an exact `$pathname`, else null. */
function exactPath(properties: unknown): string | null {
  if (!Array.isArray(properties) || properties.length !== 1) return null;
  const only = asRecord(properties[0]);
  if (only === null || Object.keys(only).some((key) => !['key', 'operator', 'value', 'type'].includes(key))) return null;
  if (only.key !== '$pathname' || (only.operator ?? 'exact') !== 'exact' || (only.type ?? 'event') !== 'event') return null;
  const value: unknown = Array.isArray(only.value) && only.value.length === 1 ? only.value[0] : only.value;
  return typeof value === 'string' ? value : null;
}

/** A stable kebab-case id from the funnel's name (its short id when the name
 * has no letters or digits), unique within one project. */
function funnelId(name: string, shortId: string | null, taken: ReadonlySet<string>): string {
  const max = POSTHOG_FUNNEL_LIMITS.idMaxLength;
  const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
  const base = slug(name) || slug(shortId ?? '') || 'funnel';
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base.slice(0, max - String(n).length - 1)}-${n}`;
  return new RegExp(POSTHOG_FUNNEL_ID_SOURCE).test(id) ? id : 'funnel';
}
