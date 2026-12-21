#!/usr/bin/env node
// Tell this installation's task service that commits went live. `pnpm
// os:update` runs it in the new app container, as the container's
// `report-delivery` job, once the new app is healthy (scripts/stack-deploy.mjs):
// the Ntasks connection and its service credential live in this installation's
// store, and the ingest adds the credential to each call (scripts/task-service.mjs).
//
// It reads `{ repository, stage, commits }` as JSON on stdin and writes one
// JSON line: `{ told: true, commits, moved }`, or `{ told: false, reason }`
// with Ntasks's own sentence as `detail` when it refused, and, when Ntasks
// took some batches before that, `commitsTold` and the `moved` they made.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaskService, TaskServiceToolRefused, TaskServiceUnavailable } from './task-service.mjs';

/** The most commits one Ntasks delivery signal names (Ntasks docs/api.md, Delivery). */
export const SIGNAL_COMMITS = 100;
/** Who Ntasks records beside the service credential. */
export const REPORTER = 'os-update';
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u;
const COMMIT = /^[a-f0-9]{7,64}$/u;
const INPUT_BYTES = 4 * 1024 * 1024;

/** The signal to send, or null when `value` is not one. */
export function deliveryInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { repository, stage, commits, ...rest } = value;
  if (Object.keys(rest).length || typeof repository !== 'string' || !REPOSITORY.test(repository) || !['merged', 'live'].includes(stage) ||
      !Array.isArray(commits) || !commits.length || commits.some(commit => typeof commit !== 'string' || !COMMIT.test(commit))) return null;
  return { repository, stage, commits: [...new Set(commits)] };
}

/** Sends the signal in batches Ntasks takes, stopping at the first it did not; never throws. `moved` counts the tasks now at `stage`. */
export async function reportDelivery({ repository, stage, commits }, { service = createTaskService() } = {}) {
  let moved = 0; let told = 0;
  const stopped = (reason, more = {}) => ({ told: false, reason, ...more, ...(told ? { commitsTold: told, moved } : {}) });
  try {
    if (!(await service.connected({ fresh: true }))) return stopped('not-connected');
    for (let start = 0; start < commits.length; start += SIGNAL_COMMITS) {
      const batch = commits.slice(start, start + SIGNAL_COMMITS);
      const answer = await service.tool('report_delivery', { repository, stage, commits: batch }, REPORTER);
      if (!Array.isArray(answer?.moved)) return stopped('invalid-response');
      moved += answer.moved.filter(row => row?.stage === stage).length;
      told += batch.length;
    }
    return { told: true, commits: commits.length, moved };
  } catch (error) {
    if (error instanceof TaskServiceToolRefused) return stopped('refused', { detail: error.message.slice(0, 300) });
    return stopped(error instanceof TaskServiceUnavailable ? error.reason : 'network');
  }
}

async function readInput(stream) {
  let bytes = 0; const chunks = [];
  for await (const chunk of stream) {
    const piece = Buffer.from(chunk);
    bytes += piece.length;
    if (bytes > INPUT_BYTES) return null;
    chunks.push(piece);
  }
  try { return deliveryInput(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { return null; }
}

export async function main({ input = process.stdin, out = process.stdout, report = reportDelivery } = {}) {
  const signal = await readInput(input);
  if (!signal) { out.write(JSON.stringify({ told: false, reason: 'invalid-input' }) + '\n'); return 2; }
  const answer = await report(signal);
  out.write(JSON.stringify(answer) + '\n');
  return answer.told ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
