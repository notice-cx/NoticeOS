// A PostHog project's saved funnels, picked up only when the archive counts them
// as PostHog does. Each case is an insight in the shape PostHog's API returns.

import { describe, expect, it } from 'vitest';
import { readInsight, savedFunnels } from '../src/posthog-saved-funnels.js';

const node = (event: string | null, extra: object = {}) => ({ kind: 'EventsNode', event, ...extra });
const STEPS = [node('$pageview'), node('signed_up')];
/** A query-based funnel; `extra` joins the query, `filter` its funnel settings. */
const query = (extra: object = {}, filter?: object, series: unknown = STEPS) => ({
  short_id: 'sgn', name: 'Signup',
  query: { kind: 'InsightVizNode', source: { kind: 'FunnelsQuery', series, ...extra, ...(filter ? { funnelsFilter: filter } : {}) } },
});
/** The same funnel as an older project stores it. */
const filters = (extra: object = {}, events: unknown = [{ id: '$pageview', order: 0 }, { id: 'signed_up', order: 1 }]) => ({
  short_id: 'sgn', name: 'Signup', filters: { insight: 'FUNNELS', events, ...extra },
});
const SIGNUP = { id: 'signup', name: 'Signup', steps: [{ event: '$pageview' }, { event: 'signed_up' }] };
const reason = (insight: Record<string, unknown>) => {
  const read = readInsight(insight);
  return read !== null && 'reason' in read ? read.reason : read;
};

describe('saved funnels the archive counts as PostHog does', () => {
  it('reads query-based and filter-based funnels, in step order, with one exact page path', () => {
    expect(readInsight(query())).toEqual(SIGNUP);
    expect(readInsight({ name: 'Signup', query: { kind: 'FunnelsQuery', series: STEPS } })).toEqual(SIGNUP);
    expect(readInsight(filters({}, [
      { id: 'purchase', order: 2 },
      { id: '$pageview', order: 0, properties: [{ key: '$pathname', operator: 'exact', value: ['/pricing'], type: 'event' }] },
      { id: 'checkout_started', order: 1 },
    ]))).toMatchObject({ steps: [{ event: '$pageview', path: '/pricing' }, { event: 'checkout_started' }, { event: 'purchase' }] });
    expect(readInsight({ derived_name: 'Pageview → Signed up', query: query().query })).toMatchObject({ id: 'pageview-signed-up' });
  });

  it('accepts settings written out at PostHog’s defaults, and ones that only change the chart', () => {
    expect(readInsight(query({
      dateRange: { date_from: '-30d', date_to: null, explicitDate: false, daysOfWeek: [] }, interval: 'day', filterTestAccounts: false, samplingFactor: null, aggregation_group_type_index: null,
      properties: { type: 'AND', values: [{ type: 'AND', values: [] }] }, breakdownFilter: { breakdown_type: 'event' }, version: 2,
    }, {
      funnelOrderType: 'ordered', funnelVizType: 'steps', funnelWindowInterval: 14, funnelWindowIntervalUnit: 'day', exclusions: [],
      layout: 'horizontal', funnelStepReference: 'previous', breakdownAttributionType: 'first_touch', showValuesOnSeries: true,
      hideIncompleteConversionWindowPeriods: true, showAnnotations: true,
    }, [node('$pageview', { name: '$pageview', math: 'total' }), node('signed_up', { custom_name: 'Joined', properties: [] })]))).toEqual(SIGNUP);
    expect(readInsight(filters({
      actions: [], new_entity: [], properties: [], filter_test_accounts: false, funnel_viz_type: 'steps', funnel_order_type: 'ordered',
      funnel_window_interval: 14, funnel_window_interval_unit: 'day', date_from: '-7d', layout: 'vertical',
    }))).toEqual(SIGNUP);
  });

  it('accepts a time limit at least as long as the report’s seven days, and refuses a shorter one', () => {
    for (const [amount, unit] of [[7, 'day'], [1, 'week'], [30, 'day'], [168, 'hour'], [1, 'month']] as const) {
      expect(readInsight(query({}, { funnelWindowInterval: amount, funnelWindowIntervalUnit: unit })), `${amount} ${unit}`).toEqual(SIGNUP);
    }
    expect(readInsight(filters({ funnel_window_interval: 30 }))).toEqual(SIGNUP);
    expect(reason(query({}, { funnelWindowInterval: 1, funnelWindowIntervalUnit: 'hour' }))).toBe('It gives people 1 hour to finish; the report counts over 7 days.');
    expect(reason(filters({ funnel_window_interval: 6 }))).toBe('It gives people 6 days to finish; the report counts over 7 days.');
    expect(reason(query({}, { funnelWindowInterval: 'soon' }))).toBe('Its settings could not be read.');
  });
});

describe('saved funnels the archive would count differently', () => {
  it.each<[string, object, object | undefined, string]>([
    ['a filter on every step', { properties: { type: 'AND', values: [{ type: 'AND', values: [{ key: '$browser', value: 'Chrome' }] }] } }, undefined, 'It filters every step.'],
    ['a flat filter list', { properties: [{ key: '$browser', value: 'Chrome' }] }, undefined, 'It filters every step.'],
    ['test accounts left out', { filterTestAccounts: true }, undefined, 'It leaves out test accounts.'],
    ['groups', { aggregation_group_type_index: 0 }, undefined, 'It counts groups, not people.'],
    ['a sample', { samplingFactor: 0.1 }, undefined, 'It counts a sample of events.'],
    ['a breakdown', { breakdownFilter: { breakdown: '$browser', breakdown_type: 'event' } }, undefined, 'It splits people by a property.'],
    ['some weekdays', { dateRange: { date_from: '-30d', daysOfWeek: [1, 2, 3, 4, 5] } }, undefined, 'It counts only some days of the week.'],
    ['an exclusion', {}, { exclusions: [{ kind: 'EventsNode', event: 'logged_in', funnelFromStep: 0, funnelToStep: 1 }] }, 'It leaves out people who did another event between steps.'],
    ['any order', {}, { funnelOrderType: 'unordered' }, 'Its steps count in any order.'],
    ['strict order', {}, { funnelOrderType: 'strict' }, 'Its steps count only with no other event between them.'],
    ['time to finish', {}, { funnelVizType: 'time_to_convert' }, 'It shows a trend or the time to finish, not steps.'],
    ['sessions', {}, { funnelAggregateByHogQL: 'properties.$session_id' }, 'It counts something other than people.'],
    ['a setting this reader does not know', {}, { funnelNewRule: 'x' }, 'It uses the PostHog setting funnelNewRule, which the report cannot count.'],
  ])('names %s', (_case, extra, filter, expected) => {
    expect(readInsight(query(extra, filter))).toEqual({ name: 'Signup', reason: expected });
  });

  it('names the same settings in an older project’s filters', () => {
    expect(reason(filters({ properties: [{ key: '$browser', value: 'Chrome' }] }))).toBe('It filters every step.');
    expect(reason(filters({ exclusions: [{ id: 'logged_in', funnel_from_step: 0, funnel_to_step: 1 }] }))).toBe('It leaves out people who did another event between steps.');
    expect(reason(filters({ breakdown: '$browser', breakdown_type: 'event' }))).toBe('It splits people by a property.');
    expect(reason(filters({ funnel_order_type: 'strict' }))).toBe('Its steps count only with no other event between them.');
    expect(reason(filters({ actions: [{ id: 4, order: 2 }] }))).toBe('A step is a PostHog action, not an event.');
  });

  it.each<[string, unknown, string]>([
    ['every event', node(null), 'Step 1 counts any event.'],
    ['an action', { kind: 'ActionsNode', id: 4 }, 'Step 1 is a PostHog action, not an event.'],
    ['a warehouse table', { kind: 'DataWarehouseNode', id: 'orders' }, 'Step 1 is not an event.'],
    ['another property', node('a', { properties: [{ key: '$browser', operator: 'exact', value: 'Chrome' }] }), 'Step 1 has a filter other than one exact page path.'],
    ['a person’s page', node('a', { properties: [{ key: '$pathname', value: '/join', type: 'person' }] }), 'Step 1 has a filter other than one exact page path.'],
    ['a page left out', node('a', { properties: [{ key: '$pathname', value: '/join', negation: true }] }), 'Step 1 has a filter other than one exact page path.'],
    ['two pages', node('a', { properties: [{ key: '$pathname', value: ['/join', '/start'] }] }), 'Step 1 has a filter other than one exact page path.'],
    ['fixed filters', node('a', { fixedProperties: [{ key: '$browser', value: 'Chrome' }] }), 'Step 1 has a filter other than one exact page path.'],
    ['its own counting', node('a', { math: 'first_time_for_user' }), 'Step 1 has its own counting rule.'],
    ['an optional step', node('a', { optionalInFunnel: true }), 'Step 1 is optional.'],
    ['a step that is no object', null, 'Step 1 is not an event.'],
  ])('names a step on %s', (_case, step, expected) => {
    expect(reason(query({}, undefined, [step, node('b')]))).toBe(expected);
  });

  it('names a funnel the settings would refuse, and one it cannot read', () => {
    expect(reason(query({}, undefined, [node('a')]))).toBe('A funnel has 2 to 10 steps; it has 1.');
    expect(reason(query({}, undefined, [node("x' OR 1=1"), node('b')]))).toBe('An event name or page path in it cannot be tracked.');
    expect(reason(query({}, undefined, 'none'))).toBe('Its settings could not be read.');
    expect(reason(filters({}, [{ id: 'a', order: 'bad' }, { id: 'b' }]))).toBe('Its settings could not be read.');
    expect(readInsight({ query: query().query })).toEqual({ name: 'Unnamed funnel', reason: 'It has no name in PostHog.' });
  });

  it('judges a query by itself, never by the older copy beside it', () => {
    expect(reason({ ...filters(), ...query({ properties: [{ key: '$browser', value: 'Chrome' }] }) })).toBe('It filters every step.');
  });
});

describe('a project’s saved insights', () => {
  it('lists what is picked up and what is not, and leaves out everything that is no funnel', () => {
    const trend = { name: 'Visitors', query: { kind: 'InsightVizNode', source: { kind: 'TrendsQuery', series: [] } } };
    expect(savedFunnels([query(), trend, { ...query(), deleted: true }, null, { ...query({ filterTestAccounts: true }), name: 'Signup, no staff' }])).toEqual({
      funnels: [SIGNUP], skipped: [{ name: 'Signup, no staff', reason: 'It leaves out test accounts.' }],
    });
    expect(savedFunnels(undefined)).toEqual({ funnels: [], skipped: [] });
  });

  it('keeps ids unique within a project and names the funnels past the limit', () => {
    const { funnels, skipped } = savedFunnels(Array.from({ length: 12 }, () => query()));
    expect(funnels.slice(0, 3).map((funnel) => funnel.id)).toEqual(['signup', 'signup-2', 'signup-3']);
    expect(funnels).toHaveLength(10);
    expect(skipped).toEqual(Array.from({ length: 2 }, () => ({ name: 'Signup', reason: 'A site tracks up to 10 funnels.' })));
  });
});
