import assert from 'node:assert/strict';
import { WORKSPACE_SELECTION_HEADER } from '../browser-request-policy.mjs';
import { sealedProviderSql } from './customer-backup.mjs';

const ORIGIN = 'https://calendar.example.test';
const EAST_FEED = ORIGIN + '/ical/east/private-fixture/basic.ics';
const WEST_FEED = ORIGIN + '/ical/west/private-fixture/basic.ics';

/** One calendar provider, approved for the first workspace only. */
export function customerCalendarProvider() {
  const requests = [];
  const instant = at => new Date(at).toISOString().replace(/[-:]/gu, '').replace(/\.\d{3}Z$/u, 'Z');
  return { origins: [ORIGIN], requests,
    async send(url, { method, headers }) {
      requests.push({ url, method, headers: new Headers(headers) });
      return new Response(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:one', 'DTSTART:' + instant(Date.now() + 3600000),
        'DTEND:' + instant(Date.now() + 7200000), 'SUMMARY:Planning', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'),
      { headers: { 'content-type': 'text/calendar' } });
    } };
}

/** The running server connects, tests and reads a workspace's own calendar at
 * an approved address, and reaches no address for the other workspace. */
export async function assertCustomerCalendar({ origin, db, credentialsKey, provider, owner, otherOwner }) {
  const connect = (headers, feed) => fetch(origin + '/api/integrations/calendar/connect', { method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ fields: { CALENDAR_FEEDS: JSON.stringify({ work: feed }) } }) });
  const read = headers => fetch(origin + '/api/calendar/upcoming', { headers });
  const refused = await connect(otherOwner, WEST_FEED);
  assert.equal(refused.status, 200, await refused.clone().text());
  assert.deepEqual(Object.entries(await refused.json()).filter(([key]) => ['verdict', 'failure'].includes(key)),
    [['verdict', 'refused'], ['failure', { kind: 'address-not-approved' }]]);
  db.cluster.run(sealedProviderSql(otherOwner[WORKSPACE_SELECTION_HEADER], credentialsKey, 'calendar', { CALENDAR_FEEDS: JSON.stringify({ work: WEST_FEED }) }));
  const blocked = await read(otherOwner);
  assert.equal(blocked.status, 200, await blocked.clone().text());
  const { calendars, meetings } = await blocked.json();
  assert.deepEqual([calendars, meetings], [[{ id: 'work', color: null, status: 'misconfigured' }], []]);
  assert.deepEqual(provider.requests, [], 'an unapproved address is never requested');

  const accepted = await connect(owner, EAST_FEED);
  assert.equal((await accepted.json()).verdict, 'accepted');
  const shown = await read(owner);
  assert.equal(shown.status, 200, await shown.clone().text());
  const text = await shown.text();
  assert.deepEqual(JSON.parse(text).meetings.map(meeting => meeting.title), ['Planning']);
  assert.equal(text.includes(ORIGIN), false, 'the address is a secret');
  const asked = provider.requests.length;
  assert.deepEqual(new Set(provider.requests.map(request => request.url)), new Set([EAST_FEED]));
  assert.ok(provider.requests.every(({ method, headers }) => method === 'GET' && !headers.has('cookie') && !headers.has('authorization')));

  const { cookie: _cookie, ...signedOut } = owner;
  for (const headers of [signedOut, { ...otherOwner, [WORKSPACE_SELECTION_HEADER]: owner[WORKSPACE_SELECTION_HEADER] }]) {
    assert.equal((await read(headers)).status, 403);
  }
  assert.equal((await read(owner)).status, 200);
  assert.equal(provider.requests.length, asked, 'a reading is kept between refreshes');
}
