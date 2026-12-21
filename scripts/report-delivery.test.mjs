import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { containerCommand } from '../deploy/compose/entrypoint.mjs';
import { deliveryInput, main, reportDelivery, REPORTER, SIGNAL_COMMITS } from './report-delivery.mjs';
import { TaskServiceToolRefused, TaskServiceUnavailable } from './task-service.mjs';

const commit = index => index.toString(16).padStart(40, '0');
const signal = count => ({ repository: 'example/repo', stage: 'live', commits: Array.from({ length: count }, (_, index) => commit(index + 1)) });

/** A task service that records each tool call and answers with `answer(args)`. */
function service({ connected = true, answer = args => ({ moved: args.commits.map((_, index) => ({ id: `t-${index}`, stage: 'live' })) }) } = {}) {
  const calls = [];
  return { calls, async connected() { return connected; },
    async tool(name, args, onBehalfOf) { calls.push({ name, args, onBehalfOf }); return answer(args); } };
}

test('a signal goes to Ntasks in batches it takes, and counts the tasks now at its stage', async () => {
  const tasks = service({ answer: args => ({ moved: [{ id: 'a', stage: 'live' }, { id: 'b', stage: 'merged' }, ...(args.commits.length < SIGNAL_COMMITS ? [] : [{ id: 'c', stage: 'live' }])] }) });
  const sent = signal(SIGNAL_COMMITS * 2 + 50);
  assert.deepEqual(await reportDelivery(sent, { service: tasks }), { told: true, commits: 250, moved: 5 });
  assert.deepEqual(tasks.calls.map(call => call.args.commits.length), [100, 100, 50]);
  assert.deepEqual(tasks.calls.flatMap(call => call.args.commits), sent.commits);
  for (const call of tasks.calls) {
    assert.equal(call.name, 'report_delivery');assert.equal(call.onBehalfOf, REPORTER);
    assert.equal(call.args.repository, 'example/repo');assert.equal(call.args.stage, 'live');
  }
});

test('an installation with no task service connected tells nothing', async () => {
  const tasks = service({ connected: false });
  assert.deepEqual(await reportDelivery(signal(3), { service: tasks }), { told: false, reason: 'not-connected' });
  assert.equal(tasks.calls.length, 0);
});

test('a refusal, an unanswered call or an unknown answer is not told, and stops the batches', async () => {
  const cases = [
    [() => { throw new TaskServiceToolRefused('refused: Ntasks refused this installation\'s service credential.'); },
      { told: false, reason: 'refused', detail: 'refused: Ntasks refused this installation\'s service credential.' }],
    [() => { throw new TaskServiceUnavailable('ingest'); }, { told: false, reason: 'ingest' }],
    [() => { throw new Error('socket closed'); }, { told: false, reason: 'network' }],
    [() => ({ answer: 'unexpected' }), { told: false, reason: 'invalid-response' }],
  ];
  for (const [answer, expected] of cases) {
    const tasks = service({ answer });
    assert.deepEqual(await reportDelivery(signal(150), { service: tasks }), expected);
    assert.equal(tasks.calls.length, 1);
  }
});

test('a batch Ntasks did not take after earlier ones did says how far it got', async () => {
  let calls = 0;
  const tasks = service({ answer: () => { if (++calls === 2) throw new TaskServiceUnavailable('network'); return { moved: [{ id: 'a', stage: 'live' }] }; } });
  assert.deepEqual(await reportDelivery(signal(250), { service: tasks }), { told: false, reason: 'network', commitsTold: 100, moved: 1 });
  assert.equal(tasks.calls.length, 2);
});

test('only a well-formed signal is read', () => {
  assert.deepEqual(deliveryInput({ repository: 'example/repo', stage: 'live', commits: ['abc1234', 'abc1234'] }),
    { repository: 'example/repo', stage: 'live', commits: ['abc1234'] });
  for (const value of [null, [], { repository: 'example/repo', stage: 'built', commits: ['abc1234'] },
    { repository: 'example', stage: 'live', commits: ['abc1234'] }, { repository: 'example/repo', stage: 'live', commits: [] },
    { repository: 'example/repo', stage: 'live', commits: ['ABC1234'] }, { repository: 'example/repo', stage: 'live', commits: ['abc1234'], extra: 1 }]) {
    assert.equal(deliveryInput(value), null);
  }
});

test('the job reads its signal on stdin and writes one JSON line', async () => {
  const run = async (input, report) => {
    let written = '';
    const code = await main({ input: Readable.from([input]), out: { write: value => { written += value; } }, report });
    return { code, written };
  };
  let received = null;
  const told = await run(JSON.stringify(signal(2)), async value => { received = value; return { told: true, commits: 2, moved: 1 }; });
  assert.equal(told.code, 0);assert.deepEqual(received, signal(2));assert.deepEqual(JSON.parse(told.written), { told: true, commits: 2, moved: 1 });
  const untold = await run(JSON.stringify(signal(2)), async () => ({ told: false, reason: 'network' }));
  assert.equal(untold.code, 1);assert.deepEqual(JSON.parse(untold.written), { told: false, reason: 'network' });
  const invalid = await run('not json', async () => assert.fail('an invalid signal is never sent'));
  assert.equal(invalid.code, 2);assert.deepEqual(JSON.parse(invalid.written), { told: false, reason: 'invalid-input' });
});

test('the app container runs the job for a standalone installation only, with no arguments', () => {
  assert.deepEqual(containerCommand(['report-delivery']), ['scripts/report-delivery.mjs']);
  assert.equal(containerCommand(['report-delivery', '--stage', 'live']), null);
  assert.equal(containerCommand(['report-delivery'], 'customer'), null);
});
