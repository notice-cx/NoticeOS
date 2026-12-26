import { randomUUID } from 'node:crypto';
import { evaluate, mapOpens } from '../trail-notes-observations.mjs';
import { rehearseImpact } from '../trail-notes-impact.mjs';
import { products, guides } from './products.mjs';

export class Conflict extends Error {}
const control = new Set(['pause', 'resume', 'pausePinwell', 'resumePinwell', 'revoke', 'reviewFirst']);
const stages = {
  hold: 'ask', reconsider: 'held', approve: 'ask', week: 'running', finish: 'early',
};

export function rehearsal(root, workspace, agent, changed = () => {}) {
  const copies = products(root);
  const state = {
    visit: randomUUID(), example: null,
    revision: randomUUID(), assets: workspace.assets, stage: 'ask', result: null, trailTask: null, pinwellTask: null,
    paused: false, pinwellPaused: false, allowed: false, fixed: false, model: agent?.name ?? null,
    reviewFirst: false, suggestion: null, attempts: 0, lastRun: null,
    working: null, issue: null, receipt: null,
  };
  let flight = null, job;
  function refresh() { state.revision = randomUUID(); changed(state); }
  function requireState(condition) {
    if (!condition) throw new Conflict('This decision has changed. Check the latest version.');
  }
  async function record(id, text, done) {
    state.receipt = { id, text, done };
    refresh();
    await workspace.record(id, text, done);
    state.receipt = null;
  }
  async function perform(action, signal) {
    // Pausing or revocation invalidates this attempt even if the owner
    // resumes while an earlier model call or task handoff is finishing.
    const check = () => {
      signal.throwIfAborted();
      requireState(!state.paused && (action !== 'repair' || ((state.allowed || state.reviewFirst) && !state.pinwellPaused)));
    };
    if (action === 'sync') {
      const { id, text, done } = state.receipt;
      return record(id, text, done);
    }
    if (action === 'repair') {
      check();
      state.pinwellTask ??= await workspace.start('pw', 'Repair the missing browser guide',
        'People saving a paper from their browser reach a missing guide. Only replace that help link.',
        'The new guide opens and explains how to save from a browser.');
      check();
      let candidate = state.suggestion;
      if (!candidate) {
        const started = performance.now();
        state.attempts++;
        let usage = null;
        try {
          const id = await agent.choose(guides.map(({ id, title }) => ({ id, title })), signal, counts => { usage = counts; });
          check();
          candidate = copies.verifyGuide(id);
        } finally {
          state.lastRun = { milliseconds: Math.round(performance.now() - started), usage };
        }
      }
      check();
      if (state.reviewFirst) {
        state.suggestion = candidate;
        return record(state.pinwellTask, 'Checked the replacement guide. Waiting for approval. The original link is unchanged.', false);
      }
      try { copies.repair(candidate); }
      finally { state.suggestion = null; }
      state.fixed = true;
      state.allowed = false;
      return record(state.pinwellTask, 'Replaced the broken help link. The original returned 404. The new guide returned 200 and describes saving papers from the browser. No signup pages changed.', true);
    }
    if (action === 'approve') {
      state.trailTask ??= await workspace.start('tn', 'Put the Bluff Trail map preview above the directions',
        'Hikers scroll past the directions to reach the map. Of 10,000 readers, 6,000 opened the full map, down from 8,000 before the redesign.',
        'Check the preview opens the full map. After 28 days, did 66% of readers open it, up from 60%? Count each reader once.');
      check();
      copies.moveMap();
      state.stage = 'running';
      return record(state.trailTask, 'Moved the map preview above the directions on the local trail page and checked the order. The 28-day test has started.', false);
    }
    const result = evaluate(action === 'week' ? mapOpens.slice(0, 7) : mapOpens);
    state.result = result;
    const verdict = result.verdict === 'early' ? 'Too soon to decide. Wait for all 28 days.'
      : result.verdict === 'met' ? 'Goal met. Check comparable routes before expanding.'
      : 'Goal missed. Compare map opens on phones and computers.';
    state.stage = result.verdict === 'early' ? 'early' : 'complete';
    return record(state.trailTask, `Day ${result.days} · ${result.total.toLocaleString('en-US')} of ${result.readers.toLocaleString('en-US')} readers opened the full map (${result.openPct}%). The goal is 66%. ${verdict} The comparison alone cannot tell us how much the move helped.`, state.stage === 'complete');
  }

  function act(action, version) {
    requireState(version === state.revision);
    if (control.has(action)) {
      if (action === 'reviewFirst') {
        requireState(state.working === 'repair' && state.allowed && !state.fixed && !flight?.signal.aborted);
        state.allowed = false;
        state.reviewFirst = true;
      } else if (action === 'revoke') {
        requireState(state.allowed);
        state.allowed = false;
      } else if (action.endsWith('Pinwell')) {
        state.pinwellPaused = action.startsWith('pause');
      } else state.paused = action === 'pause';
      if (action === 'pause' || action === 'revoke' || (state.working === 'repair' && state.pinwellPaused)) {
        state.allowed = false;
        flight?.abort();
      }
      refresh();
      return;
    }
    requireState(!flight && (!state.receipt || action === 'sync'));
    if (action === 'hold' || action === 'reconsider') {
      requireState(stages[action] === state.stage);
      state.stage = action === 'hold' ? 'held' : 'ask';
      state.issue = null;
      refresh();
      return;
    }
    requireState(!state.paused);
    if (action === 'broken' || action === 'uncertain' || action === 'failed-recovery') {
      // This comparison owns a separate disposable release. It cannot modify
      // the map test, its measurement window or a customer's site.
      const { result } = rehearseImpact(action);
      state.example = { scenario: action, summary: result.summary, next: result.next };
      refresh();
      return;
    }
    if (action === 'repair' || action === 'inspect') {
      requireState(agent && !state.pinwellPaused && !state.fixed && !(action === 'inspect' && state.suggestion));
      state.reviewFirst = action === 'inspect';
      state.allowed = !state.reviewFirst;
      action = 'repair';
    } else if (action === 'sync') requireState(state.receipt);
    else requireState(Object.hasOwn(stages, action) && stages[action] === state.stage);

    state.issue = null;
    state.working = action;
    const controller = new AbortController();
    flight = controller;
    refresh();
    job = perform(action, controller.signal).catch(() => {
      if (state.receipt) state.issue = 'The change was saved, but Ntasks has not confirmed the update.';
      else if (controller.signal.aborted) state.issue = 'Work stopped before the page changed. Review it before trying again.';
      else if (action === 'repair') state.issue = 'The agent could not verify the repair. The original link is still in place.';
      else state.issue = 'Could not complete the check. Try again.';
    }).finally(() => {
      flight = null;
      state.working = null;
      state.reviewFirst = false;
      state.allowed = false;
      refresh();
    });
  }
  return {
    state, act, page: copies.page, read: workspace.read,
    async close() { flight?.abort(); await job; await workspace.close(); },
  };
}
