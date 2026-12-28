// Which workspaces of a server were deleted on purpose, and since when. The
// delete command writes this list into the app's state folder. The app reads it
// when the server's settings file still names such a workspace. A workspace that
// has no records and is not on the list was lost by a fault.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

export const DELETED_WORKSPACES = 'deleted-workspaces.json';

function read(file, io = fs) {
  try {
    const list = JSON.parse(io.readFileSync(file, 'utf8'));
    return list && typeof list === 'object' && !Array.isArray(list) ? list : {};
  } catch { return {}; }
}

function write(file, list) {
  const temporary = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(list, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export const noteDeletion = (file, workspaceId, at) => write(file, { ...read(file), [workspaceId]: at.toISOString().slice(0, 10) });

export function forgetDeletion(file, workspaceId) {
  const { [workspaceId]: noted, ...others } = read(file);
  if (noted !== undefined) write(file, others);
}

/** The day a workspace's deletion began, or null when it was not deleted on purpose. */
export function deletedOn(file, workspaceId, io) {
  const list = read(file, io);
  const day = Object.hasOwn(list, workspaceId) ? list[workspaceId] : null;
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? day : null;
}

/** The deletion of the workspace a running app started with, or null while it is
 * still served: a stopped deletion, or a restore, opens it again. */
export async function deletedSinceStart(file, { workspaceId, grantAddress }) {
  const day = deletedOn(file, workspaceId);
  if (!day) return null;
  const { readScheduleServices } = await import('../packages/postgres/src/service-grant.mts');
  const served = await readScheduleServices({ connectionString: grantAddress });
  return served.some(entry => entry.workspaceId === workspaceId) ? null : { workspaceId, day };
}

/** What the operator reads while the settings file still names a deleted workspace.
 * `emailed` says whether a failed backup is emailed, when the caller knows. */
export const leftOutLine = ({ workspaceId, day, emailed }, { backup }) => `customer-runtime.json still names workspace ${workspaceId}, whose deletion began on ${day}. The app leaves it out and starts with another customer in its place.${
  backup ? ` Backups go on, but without the copies of Ntasks tasks and Cloudflare databases.${
    emailed === undefined ? '' : emailed ? ' When one fails, operatorEmail gets an email.' : ' Set operatorEmail there to get an email when one fails.'}` : ' The server has no backup worker, so it makes no backups.'} Put a customer you choose there.`;
