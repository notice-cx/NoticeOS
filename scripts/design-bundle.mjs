#!/usr/bin/env node
// The design reference's "Download HTML bundle" zip, built from the page and the public files it uses.
//
// The files are stored without compression: compressed bytes differ between
// processors, and `pnpm generate -- --check` compares the committed zip byte
// for byte. Every entry carries one fixed date and the order is fixed, so the
// same files always make the same zip.
//
//   node scripts/design-bundle.mjs --write    rewrite apps/tower/public/brand/notice-design-system.zip
//   node scripts/design-bundle.mjs --check    exit 1 when it is stale

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { invokedDirectly } from './invoked-directly.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC = 'apps/tower/public';
export const OUTPUT = 'brand/notice-design-system.zip';
const README = 'design-system.README.txt';
const FILES = ['design-system.html', 'brand-preview.html', 'brand/notice.css', 'brand/precise.css', 'brand/notice-mark.svg',
  'brand/notice-mark-light.svg', 'brand/notice-icon-32.png', 'brand/notice-icon-32-dark.png', 'brand/notice-icon-16-dark.png',
  'brand/notice-icon-180.png'];
const FOLDERS = ['fonts', 'integrations'];
// January 1, 2026 at midnight, as a zip writes a date and a time.
const DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const TIME = 0;

/** The bundle's entries: each name in the zip and the public file it holds. */
export function bundleEntries(folder) {
  // Hidden files are left out: Finder writes `.DS_Store` into a folder it shows, and Git ignores it.
  const listed = [...FILES, ...FOLDERS.flatMap((name) => readdirSync(path.join(folder, name))
    .filter((file) => !file.startsWith('.')).sort().map((file) => `${name}/${file}`))];
  const entries = [...listed.map((name) => [name, name]), ['README.txt', README]]
    .map(([name, file]) => ({ name, bytes: readFileSync(path.join(folder, file)) }));
  const held = new Set(entries.map(({ name }) => name));
  for (const { name, bytes } of entries) {
    if (!/\.(?:html|css)$/u.test(name)) continue;
    for (const [, url] of bytes.toString('utf8').matchAll(/(?:(?:href|src)="|url\("?)(\.\.?\/[^"#?)]+)/gu)) {
      const target = path.posix.join(path.posix.dirname(name), url);
      if (target !== OUTPUT && !held.has(target)) throw new Error(`${name} uses ${target}, which the bundle does not hold: add it to scripts/design-bundle.mjs.`);
    }
  }
  return entries;
}

/** A zip of these entries, stored as they are. */
export function storedZip(entries) {
  const parts = [], directory = [];
  let offset = 0;
  for (const { name, bytes } of entries) {
    const file = Buffer.from(name, 'utf8');
    // What the local header and the directory both say: version, flags,
    // method, time, date, checksum, both sizes, name and extra lengths.
    const facts = Buffer.alloc(26);
    facts.writeUInt16LE(20, 0);
    facts.writeUInt16LE(TIME, 6);
    facts.writeUInt16LE(DATE, 8);
    facts.writeUInt32LE(crc32(bytes), 10);
    facts.writeUInt32LE(bytes.length, 14);
    facts.writeUInt32LE(bytes.length, 18);
    facts.writeUInt16LE(file.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.from([0x50, 0x4b, 1, 2, 20, 3]), facts, rest, file);
    const local = [Buffer.from([0x50, 0x4b, 3, 4]), facts, file, bytes];
    parts.push(...local);
    offset += local.reduce((sum, part) => sum + part.length, 0);
  }
  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, listing, end]);
}

export function main(argv = process.argv.slice(2), root = REPO_ROOT) {
  const folder = path.join(root, PUBLIC);
  const written = storedZip(bundleEntries(folder));
  const file = path.join(folder, OUTPUT);
  if (argv.includes('--write')) { writeFileSync(file, written); return 0; }
  let current = Buffer.alloc(0);
  try { current = readFileSync(file); } catch { /* missing reads as stale */ }
  if (current.equals(written)) return 0;
  process.stderr.write(`${PUBLIC}/${OUTPUT} is stale: run pnpm generate.\n`);
  return 1;
}

if (invokedDirectly(process.argv[1], import.meta.url)) process.exitCode = main();
