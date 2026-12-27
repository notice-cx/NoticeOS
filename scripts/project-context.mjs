#!/usr/bin/env node
// Prepare repository context only. Task provisioning and provider access have
// separate operator-owned boundaries; this command never contacts either.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokedDirectly } from './invoked-directly.mjs';
import { runCommand } from './run-command.mjs';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BEGIN = '<!-- noticeos-project:begin -->';
const END = '<!-- noticeos-project:end -->';
const LIMIT = 1024 * 1024;
/** SHA-256 of every section this command has written, markers included and the
 * current one last. A section that matches one is the command's own text, so
 * it can be replaced. When the section changes, add its hash and keep the rest. */
export const SECTION_VERSIONS = Object.freeze([
  '60aec96d7f41c1befa0f9da96d114900444fa9b3c13c53202dd3a42917566eb3',
  'e8c8e3fba86c3d55587512df0c55d31c8b7ed5dbc8ce5a440eff8783078fee76',
  'e30f0f232718241852733e8d30a8f005a4650c89cd75d3d97fa64a5490a7300b',
  '10a76c8124943561b7c2c158e3e98ed7222080a63d2365939d80d5db513241c6',
  'ac2d77ec0061112d96cca81c31535ae42abdf97d0c5797a0819f51127670329c',
]);
export const sectionVersion = section => createHash('sha256').update(section).digest('hex');
/** `advice` is what the person can do about it, and never quotes their file. */
const refuse = advice => {
  throw Object.assign(new Error('Project context preparation refused; preserve existing files and review the setup guide.'), { advice });
};

function regularDirectory(directory) {
  for (let current = directory; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) refuse();
    if (current === path.dirname(current)) return;
  }
}

function contents(file) {
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > LIMIT) refuse();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size > LIMIT) refuse();
    return { text: fs.readFileSync(fd, 'utf8'), mode: opened.mode & 0o777 };
  } finally { fs.closeSync(fd); }
}

export function agentBlock(sourceRoot = SOURCE) {
  const contract = fs.readFileSync(path.join(sourceRoot, 'config/beads.README.md'), 'utf8');
  const match = /<!-- spoke-stanza:begin -->\n([\s\S]+?)\n<!-- spoke-stanza:end -->/u.exec(contract);
  if (!match) refuse();
  return `${BEGIN}\n## Notice project context\n\n` +
    'Before changing a measured surface, check the project\'s open readback tasks for an active measurement window.\n' +
    'Keep this project\'s goals, verification commands, protected operations and dated STATE in its own context pack.\n' +
    'Production reads and writes require the owner\'s explicit approval for the exact target, action and verification.\n' +
    'Provider credentials are connected in Notice. This repository never pulls external analytics about itself.\n\n' +
    `<!-- spoke-stanza:begin -->\n${match[1]}\n<!-- spoke-stanza:end -->\n${END}\n`;
}

function instructions(name, previous, block) {
  if (previous === null) return `# Project instructions\n\n${block}`;
  if (previous.includes(BEGIN) || previous.includes(END)) {
    const start = previous.indexOf(BEGIN);
    const end = previous.indexOf(END) + END.length;
    if (previous.split(BEGIN).length !== 2 || previous.split(END).length !== 2 || end < start) {
      refuse(`${name} needs exactly one ${BEGIN} line with one ${END} line after it. Repair the markers, then run this again.`);
    }
    const section = previous.slice(start, end);
    if (section === block.trimEnd()) return previous;
    if (!SECTION_VERSIONS.includes(sectionVersion(section))) {
      refuse(`${name} holds a Notice section with text this command did not write. Move your own lines out of it, ` +
        `delete the rest from ${BEGIN} to ${END}, then run this again.`);
    }
    return previous.slice(0, start) + block.trimEnd() + previous.slice(end);
  }
  // Existing task instructions need human reconciliation, not a second block
  // whose rules silently disagree with the first.
  if (previous.includes('<!-- spoke-stanza:') || previous.includes('- `bd ready`')) refuse();
  return `${previous}${previous.endsWith('\n') ? '' : '\n'}\n${block}`;
}

export async function projectContextPlan(repo, { run = runCommand, env = process.env, sourceRoot = SOURCE } = {}) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo) || /[\0\r\n]/u.test(repo)) refuse();
  regularDirectory(repo);
  const ownEnv = { PATH: env.PATH ?? '', HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0' };
  const root = await run('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { cwd: repo, env: ownEnv });
  if (root.code !== 0 || root.stdout.trim() !== repo) refuse();
  const tracked = await run('git', ['-C', repo, 'ls-files', '-z', '--', '.beads', '.beads.gate.lock'], { cwd: repo, env: ownEnv });
  if (tracked.code !== 0 || tracked.stdout !== '') refuse();
  const changes = [];
  const add = (relative, before, text) => {
    if (before?.text !== text) changes.push({ relative, before, text });
  };
  const block = agentBlock(sourceRoot);
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const before = contents(path.join(repo, name));
    if (name === 'CLAUDE.md' && before === null) continue;
    add(name, before, instructions(name, before?.text ?? null, block));
  }
  return { repo, changes };
}

export async function prepareProjectContext(repo, { write = false, ...options } = {}) {
  const plan = await projectContextPlan(repo, options);
  if (write) {
    // Check the whole plan again before the first mutation.
    for (const change of plan.changes) {
      const current = contents(path.join(repo, change.relative));
      if ((current?.text ?? null) !== (change.before?.text ?? null)) refuse();
    }
    for (const change of plan.changes) {
      const file = path.join(repo, change.relative);
      regularDirectory(path.dirname(file));
      if (change.before === null) {
        fs.writeFileSync(file, change.text, { flag: 'wx', mode: change.mode ?? 0o644 });
      } else {
        // An exclusive sibling avoids partial rewrites of existing instructions.
        const stage = `${file}.noticeos-${process.pid}`;
        let created = false;
        try {
          fs.writeFileSync(stage, change.text, { flag: 'wx', mode: change.before.mode });
          created = true;
          const current = contents(file);
          if (!current || current.text !== change.before.text) refuse();
          fs.renameSync(stage, file);
          created = false;
        } finally {
          if (created) fs.unlinkSync(stage);
        }
      }
    }
  }
  return { mode: write ? 'prepared' : 'check', files: plan.changes.map(change => change.relative), tasks: 'not_checked' };
}

export async function main(argv = process.argv.slice(2), { out = process.stdout, err = process.stderr, ...options } = {}) {
  try {
    let repo = null; let mode = null;
    for (let index = 0; index < argv.length; index++) {
      const arg = argv[index];
      if (arg === '--repo' && repo === null && argv[index + 1]) repo = argv[++index];
      else if (['--check', '--write'].includes(arg) && mode === null) mode = arg;
      else refuse();
    }
    if (!repo || !mode) refuse();
    out.write(JSON.stringify(await prepareProjectContext(path.resolve(repo), { ...options, write: mode === '--write' }), null, 2) + '\n');
    return 0;
  } catch (error) {
    err.write(`Project context refused. ${error?.advice ?? 'Use --repo <absolute checkout> and --check or --write; review docs/guides/connect-a-task-project.md.'}\n`);
    return 1;
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = await main();
