#!/usr/bin/env node
// Remove shared pnpm package folders this checkout links to that are missing all of their dependency links.
//
// With `virtualStoreType: global`, a checkout's `node_modules` links into one
// folder per package under the pnpm store's `links/` directory, shared by every
// project on the machine. pnpm 12 also writes such a folder when an install
// that does not share packages (a project without `virtualStoreType: global`,
// or `pnpm install --ignore-workspace` in a scratch project) first meets a
// package. That install copies the package into its own `node_modules/.pnpm`
// and never adds the folder's dependency links. A sharing install that later
// finds the folder can keep it as it is. The package then fails to load its
// dependencies, as in `Cannot find package 'entities/decode' imported from
// .../parse5/...`.
//
// This runs after every install (from `scripts/after-install.mjs`). It follows
// the links from each workspace project's `node_modules` through the shared
// folders, and removes a folder whose package declares dependencies when none
// of them is linked beside it. pnpm rebuilds a removed folder on the next
// install, from its content-addressed files or the registry; a project that
// keeps its own copy loses nothing. The install then fails once, asking for
// one more `pnpm install --frozen-lockfile`.
//
// It leaves alone: optional dependencies, which a platform may skip; a folder
// changed in the last few minutes, which a concurrent install may still be
// writing; and anything outside a `links/` directory of a pnpm store.

import fs from 'node:fs';
import path from 'node:path';
import { invokedDirectly } from './invoked-directly.mjs';

/** A folder newer than this may belong to an install that is still running. */
export const SETTLE_MS = 5 * 60 * 1000;

const SLOT = /^(.*\/v\d+\/links)\/((?:@|@[^/]+)\/[^/]+\/[^/]+\/[^/]+)\/node_modules\//u;

/** The shared folder (`<links>/<scope>/<name>/<version>/<hash>`) a resolved path lies in, or null. */
export function sharedFolderOf(target) {
  const match = SLOT.exec(target.split(path.sep).join('/'));
  return match ? { links: match[1], slot: match[2] } : null;
}

/** The workspace project folders: the root and each match of `pnpm-workspace.yaml` `packages`. */
export function workspaceProjects(root) {
  const projects = [root];
  let text = '';
  try {
    text = fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
  } catch {
    return projects;
  }
  const patterns = [];
  let inPackages = false;
  for (const line of text.split('\n')) {
    if (/^packages:\s*$/u.test(line)) inPackages = true;
    else if (inPackages && /^\s+-\s+/u.test(line)) patterns.push(line.replace(/^\s+-\s+/u, '').replace(/["']/gu, '').trim());
    else if (inPackages && /^\S/u.test(line)) inPackages = false;
  }
  for (const pattern of patterns) {
    if (pattern.startsWith('!')) continue;
    if (pattern.endsWith('/*')) {
      const parent = path.join(root, pattern.slice(0, -2));
      let names = [];
      try {
        names = fs.readdirSync(parent, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        continue;
      }
      for (const name of names) projects.push(path.join(parent, name));
    } else if (!pattern.includes('*')) projects.push(path.join(root, pattern));
  }
  return projects;
}

/** Symlinks directly in a `node_modules` folder, including those under `@scope/`. */
function linksIn(nodeModules) {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(nodeModules, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(nodeModules, entry.name);
    if (entry.isSymbolicLink()) found.push(full);
    else if (entry.isDirectory() && entry.name.startsWith('@')) {
      for (const inner of fs.readdirSync(full, { withFileTypes: true })) {
        if (inner.isSymbolicLink()) found.push(path.join(full, inner.name));
      }
    }
  }
  return found;
}

function folderLinkedFrom(link) {
  try {
    return sharedFolderOf(path.resolve(path.dirname(link), fs.readlinkSync(link)));
  } catch {
    return null;
  }
}

/** The package name a shared folder holds: `<scope>/<name>`, where `@` is the unscoped scope. */
function packageName(slot) {
  const [scope, name] = slot.split('/');
  return scope === '@' ? name : `${scope}/${name}`;
}

/** Why a shared folder is broken, or null when it is whole or cannot be judged. */
export function missingDependencies(folder) {
  const nodeModules = path.join(folder.links, folder.slot, 'node_modules');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(nodeModules, packageName(folder.slot), 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
  const bundled = new Set([...(manifest.bundleDependencies ?? []), ...(manifest.bundledDependencies ?? [])]);
  const required = Object.keys(manifest.dependencies ?? {}).filter((name) => !optional.has(name) && !bundled.has(name));
  if (!required.length) return null;
  const linked = required.filter((name) => {
    try {
      fs.lstatSync(path.join(nodeModules, name));
      return true;
    } catch {
      return false;
    }
  });
  return linked.length ? null : required;
}

/**
 * The shared folders this checkout reaches that are missing all their dependency links.
 * @returns {{ broken: { path: string, missing: string[] }[], settling: string[], reached: number }}
 */
export function findBrokenSharedPackages({ root, now = Date.now(), settleMs = SETTLE_MS }) {
  const seen = new Map();
  const queue = [];
  const visit = (folder) => {
    if (!folder) return;
    const key = path.join(folder.links, folder.slot);
    if (seen.has(key)) return;
    seen.set(key, folder);
    queue.push(folder);
  };
  for (const project of workspaceProjects(root)) {
    for (const link of linksIn(path.join(project, 'node_modules'))) visit(folderLinkedFrom(link));
  }
  // A folder with any link beside its package is not the kind this removes, so only one with none has its manifest read.
  const unlinked = [];
  while (queue.length) {
    const folder = queue.shift();
    const links = linksIn(path.join(folder.links, folder.slot, 'node_modules'));
    if (!links.length) unlinked.push(folder);
    for (const link of links) visit(folderLinkedFrom(link));
  }
  const broken = [];
  const settling = [];
  for (const folder of unlinked) {
    const key = path.join(folder.links, folder.slot);
    const missing = missingDependencies(folder);
    if (!missing) continue;
    let changed = 0;
    try {
      changed = fs.statSync(path.join(key, 'node_modules')).mtimeMs;
    } catch {
      continue;
    }
    if (now - changed < settleMs) settling.push(key);
    else broken.push({ path: key, missing });
  }
  return { broken, settling, reached: seen.size };
}

/**
 * Removes the broken shared folders this checkout reaches.
 * @returns {{ removed: string[], settling: string[] }}
 */
export function repairSharedPackages({ root, now, settleMs, log = (line) => process.stdout.write(`${line}\n`) }) {
  const { broken, settling } = findBrokenSharedPackages({ root, now, settleMs });
  const removed = [];
  for (const { path: folder, missing } of broken) {
    fs.rmSync(folder, { recursive: true, force: true });
    removed.push(folder);
    log(`shared packages: removed ${folder} (missing ${missing.join(', ')})`);
  }
  if (removed.length) {
    log(
      `shared packages: removed ${removed.length} shared package folder${removed.length === 1 ? '' : 's'} that had none of their dependencies. ` +
        'Run `pnpm install --frozen-lockfile` again to rebuild them.',
    );
  }
  for (const folder of settling) log(`shared packages: ${folder} has no dependency links yet and changed in the last few minutes; left for the install writing it.`);
  return { removed, settling };
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  try {
    if (repairSharedPackages({ root: process.cwd() }).removed.length) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`shared packages: not checked (${error?.message ?? error})\n`);
  }
}
