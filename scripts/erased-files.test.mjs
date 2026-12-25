import assert from 'node:assert/strict';
import test from 'node:test';
import { customerErasedFiles } from './customer-erased-files.mjs';
import { finishErasedFiles } from './erased-files.mjs';

const triedAt = '2026-09-01T00:00:00.000Z';

test('reports each folder by itself, and one that could not be deleted as not deleted', async () => {
  const calls = [];
  const result = await finishErasedFiles({
    async call(body) {
      calls.push(body);
      return body.folders ? { folders: [], unfinished: 1 } : { folders: [{ asset: 'meadow.example', triedAt }, { asset: 'northwind.example', triedAt }], unfinished: 2 };
    },
    async deleteFolders(asset) { if (asset === 'meadow.example') throw new Error('busy'); return true; },
  });
  assert.deepEqual(calls, [{},
    { folders: [{ asset: 'meadow.example', triedAt, deleted: false, tables: false }] },
    { folders: [{ asset: 'northwind.example', triedAt, deleted: true, tables: true }] }]);
  assert.deepEqual(result, { unfinished: 1, failed: 1, tables: 1 });
  await assert.rejects(finishErasedFiles({ call: async () => ({ error: 'unavailable' }), deleteFolders: async () => {} }), /unreadable/u);
});

test('a customer server asks each workspace in turn, and one that fails holds back no other', async () => {
  const [first, second] = ['a', 'b'].map(name => ({ workspaceId: `workspace-${name}`, serviceId: `service-${name}` }));
  const asked = [], deleted = [], lines = [];
  let at = 0;
  const erased = customerErasedFiles({
    worker: { async fetch(request) {
      const { workspaceId, serviceId, ...body } = await request.json();
      asked.push([workspaceId, serviceId, request.url]);
      if (workspaceId === first.workspaceId) return new Response(null, { status: 403 });
      return Response.json(body.folders ? { folders: [], unfinished: 0 } : { folders: [{ asset: 'meadow.example', triedAt }], unfinished: 1 });
    } },
    bindings: () => [first, second], deleteFolders: async (...folder) => { deleted.push(folder); return true; },
    log: line => lines.push(line), now: () => at,
  });
  erased.tick();
  await erased.whenIdle();
  assert.deepEqual(asked.map(([workspace]) => workspace), [first, second, second].map(item => item.workspaceId));
  assert.ok(asked.every(([, , url]) => url === 'https://scheduler.internal/erased-files'));
  assert.deepEqual(deleted, [[second.workspaceId, 'meadow.example']]);
  assert.deepEqual(lines, [{ event: 'erased-files', workspace: first.workspaceId, outcome: 'failed' },
    { event: 'erased-files', workspace: second.workspaceId, outcome: 'archived_tables_kept', tables: 1 }]);

  // The schedule ticks every minute; a round starts every five.
  at = 4 * 60_000; erased.tick(); await erased.whenIdle();
  assert.equal(asked.length, 3);
  at = 5 * 60_000; erased.tick(); await erased.whenIdle();
  assert.equal(asked.length, 6);
  await erased.close();
  at = 60 * 60_000; erased.tick(); await erased.whenIdle();
  assert.equal(asked.length, 6);
});
