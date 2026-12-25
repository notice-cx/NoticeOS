#!/usr/bin/env node
// Import Bing AI Performance exports from a shell; the Tower's Integrations page takes the same files.
//
//   pnpm bing-ai:import ~/Downloads/example.com_AIPageStatsReport_8_4_2026.csv
//
// Bing's AI Performance report exists only behind the dashboard's Export
// button, so the operator downloads a file and names the path. The archive is
// written over the loopback ingest door (`POST /api/bing-ai-export`), never
// by opening the store. The format is decided by the header row on the far
// side, and an unrecognized header is a loud refusal. The asset and the export
// date are read off Bing's own filename (`<site>_<Report>_<M_D_YYYY>.csv`); a
// renamed file is refused with the two flags that fix it. Running it twice is
// safe: the archive is content-addressed, so the same export answers
// `unchanged`, and where two exports overlap a day the panel resolves the day
// to the newest one (scripts/signal-archive.mjs).

import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeBingAiExportFile } from '../packages/contract/src/bing-ai-export-files.mjs';
import { isCalendarDate } from './config-registers.mjs';
import { DEFAULT_DOOR, MANAGED_DOOR, doorRequest, doorUrl, operatorToken } from './ingest-door.mjs';
import {
  parseArgs as parsePanelArgs,
  refreshPanels,
} from './signal-panels-refresh.mjs';

export { DEFAULT_DOOR };

/** The file that says this checkout runs a Compose installation (scripts/installation-layout.mjs). */
const COMPOSE_SELECTOR = fileURLToPath(new URL('../.local/stack.json', import.meta.url));

function usage() {
  console.log(`Usage:
  pnpm bing-ai:import <file.csv> [more files...] [options]

Drops a Bing Webmaster AI Performance export into the archive and refreshes the
asset's panel dir. The asset and export date come from Bing's own filename.

Options:
  --asset <id>          override the asset id read from the filename
  --export-date <YYYY-MM-DD>
                        override the export date read from the filename
                        (one file at a time — it is a fact about that file)
  --door <url>          ingest base url (default ${DEFAULT_DOOR})
  --no-refresh          archive only; do not rebuild the panel dir
`);
}

export function parseArgs(argv) {
  const options = {
    files: [],
    asset: null,
    exportDate: null,
    door: DEFAULT_DOOR,
    refresh: true,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      usage();
      process.exit(0);
    }
    if (arg === '--no-refresh') {
      options.refresh = false;
      continue;
    }
    if (!arg.startsWith('--')) {
      options.files.push(arg);
      continue;
    }
    const value = argv[index + 1];
    if (!value) throw new Error(`${arg} needs a value.`);
    if (arg === '--asset') options.asset = value;
    else if (arg === '--export-date') options.exportDate = value;
    else if (arg === '--door') options.door = value;
    else throw new Error(`Unknown option: ${arg}`);
    index++;
  }
  if (options.files.length === 0) {
    throw new Error('Name at least one exported CSV file to import.');
  }
  if (options.asset !== null && !/^[a-z0-9.-]+$/.test(options.asset)) {
    throw new Error('--asset must be an asset id such as example.com.');
  }
  if (options.exportDate !== null && !isCalendarDate(options.exportDate)) {
    throw new Error('--export-date must be a real YYYY-MM-DD date.');
  }
  if (options.exportDate !== null && options.files.length > 1) {
    throw new Error(
      '--export-date names the day ONE file was exported; import the files one at a time ' +
        'rather than stamping several with the same date.',
    );
  }
  return options;
}

/** What Bing's filename says this file is, or null when it says nothing; the
 * Tower's file drop reads the same rule. */
export const describeExportFile = describeBingAiExportFile;

/**
 * The property and export date this import will use: from the flags, from
 * the filename otherwise, and a refusal naming the missing flag when neither
 * answers. Never a guess: the export date keys the whole dated series.
 */
export function resolveImport(file, options) {
  const basename = path.basename(file);
  const named = describeExportFile(basename);
  const asset = options.asset ?? named?.asset ?? null;
  const exportDate = options.exportDate ?? named?.exportDate ?? null;
  if (asset === null || exportDate === null) {
    const missing = [
      asset === null ? '--asset <asset id>' : null,
      exportDate === null ? '--export-date <YYYY-MM-DD>' : null,
    ].filter(Boolean);
    throw new Error(
      `"${basename}" is not named the way Bing names an export ` +
        '(<asset>_<Report>_<M_D_YYYY>.csv), so this importer cannot read ' +
        `${missing.join(' and ')} off it. Re-download the file, or pass ${missing.join(' and ')} ` +
        'explicitly — the export date is the only date these snapshots have, and guessing it ' +
        'would misdate the series.',
    );
  }
  return { file, basename, asset, exportDate, exportName: named?.exportName ?? null };
}

/** One file, through the door. Returns what the store did with it. */
export async function importExport(resolved, deps) {
  const { get = fetch, token, door = DEFAULT_DOOR, readFile = fs.readFile } = deps;
  const bytes = await readFile(resolved.file);
  const response = await doorRequest(get, doorUrl(door, 'api/bing-ai-export'), {
    token,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      asset: resolved.asset,
      file: resolved.basename,
      exportDate: resolved.exportDate,
      contentBase64: Buffer.from(bytes).toString('base64'),
    }),
  });
  return response.json();
}

/** The line the operator reads. `unchanged` is not a failure and must not look
 * like one: it means this exact file was already archived for that day. */
export function importLine(result) {
  const verb = result.status === 'unchanged' ? 'already held' : 'archived';
  return (
    `${result.file}: ${verb} ${result.rows} row(s) as ${result.report} ` +
    `for ${result.asset} on ${result.exportDate}` +
    (result.objectKey ? ` → ${result.objectKey}` : '')
  );
}

/** Why the import cannot run here, or null when it can. A Compose installation's
 * door answers only inside its app container, so on its host the import would
 * fail while every service is healthy. Another door is the caller's own choice. */
export function composeHostRefusal(door, selectorFile = COMPOSE_SELECTOR) {
  if (door !== MANAGED_DOOR || !existsSync(selectorFile)) return null;
  return (
    'This checkout runs a Compose installation, and this command cannot reach the ingest inside its app container. ' +
    'Import the files in the Tower: open Integrations, select Connect or Manage on Bing Webmaster Tools, ' +
    'and drop them on Drop Bing AI Performance CSVs.'
  );
}

export async function importBingAiExports(options, deps = {}) {
  const token = deps.token ?? (await operatorToken());
  const imported = [];
  for (const file of options.files) {
    const resolved = resolveImport(path.resolve(process.cwd(), file), options);
    const result = await importExport(resolved, { ...deps, token, door: options.door });
    imported.push(result);
    console.log(importLine(result));
  }

  if (!options.refresh) return { imported, refreshed: [] };

  // The panel dir is the surface a property agent reads (docs/20), so the
  // import ends with the same refresh the cron runs, scoped to the properties
  // this run touched; it costs no provider calls. An archived asset's export
  // is stored, but its panel is not rebuilt until it is restored.
  const refresh = deps.refreshPanels ?? refreshPanels;
  const refreshed = [];
  for (const asset of [...new Set(imported.map((result) => result.asset))]) {
    const { failures, archived = [] } = await refresh(
      parsePanelArgs(['--asset', asset, '--door', options.door]),
      { token },
    );
    const skipped = archived.includes(asset);
    if (skipped) {
      console.log(`${asset}: the export is stored, but its panel was not rebuilt because ${asset} is archived. ` +
        `After Restore, run pnpm signals:refresh --asset ${asset}.`);
    }
    refreshed.push({ asset, failures, archived: skipped });
  }
  return { imported, refreshed };
}

/** Whether the run did less than it was asked: a failed refresh, or a panel
 * left unrebuilt because its asset is archived. */
export function importIncomplete(refreshed) {
  return refreshed.some((entry) => entry.failures.length > 0 || entry.archived);
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const refusal = composeHostRefusal(options.door);
    if (refusal) {
      console.error(refusal);
      process.exitCode = 1;
    } else {
      const { refreshed } = await importBingAiExports(options);
      if (importIncomplete(refreshed)) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
    process.exitCode = 1;
  }
}
