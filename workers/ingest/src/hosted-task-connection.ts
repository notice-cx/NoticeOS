import { TOWER_CONFIG_FILES } from '@noticeos/contract/configuration';
import type { WorkspaceContext } from '../../../scripts/workspace-admission.mjs';
import { mapTaskProjects } from '../../../scripts/task-projects.mjs';
import { getConfigDocument } from './config-store.js';
import { resolveCredential } from './credentials.js';
import { ntasksAccess } from './ntasks-access.js';
import { readHostedNtasksProjects, TaskServiceError } from './ntasks.js';
import { isRecord } from './shared.js';

export async function readHostedTaskMapping(env: IngestEnv) {
  const document = await getConfigDocument(env, TOWER_CONFIG_FILES.beads, { fresh: true });
  const configured = isRecord(document.body) && Array.isArray(document.body.spokes) ? document.body.spokes : [];
  const spokes = configured.flatMap(spoke => isRecord(spoke) && typeof spoke.asset === 'string' && typeof spoke.prefix === 'string'
    ? [{ asset: spoke.asset, prefix: spoke.prefix }] : []);
  return { document, spokes };
}

/** The saved key's projects, and which of them a site links to. `catalog` is
 * every project the key reaches, `linkedIds` those a site links to. The saved
 * key, the links and the key's projects are read now. A read passes `shared`:
 * whether the key may write then comes from an answer a few seconds old. */
export async function readHostedTaskConnection(env: IngestEnv, fetchImpl: typeof fetch,
  { shared = false, now = Date.now }: { shared?: boolean; now?: () => number } = {}) {
  const credential = await resolveCredential(env, 'ntasks', 'store-only');
  if (credential.source !== 'store') {
    if (credential.connectionId !== null) throw new TaskServiceError({ kind: 'invalid-response' });
    return null;
  }
  const { document, spokes } = await readHostedTaskMapping(env);
  const accessKey = JSON.stringify([credential.workspaceId, credential.connectionId, credential.secretVersion]);
  const read = (fresh: boolean) => readHostedNtasksProjects(env, credential.fields, fetchImpl, ask => ntasksAccess(accessKey, ask, { fresh, now }));
  const connection = await read(!shared).catch(error => {
    // The shared answer names other projects than the key reaches now.
    if (shared && error instanceof TaskServiceError && error.failure.kind === 'access' && error.failure.status === undefined) return read(true);
    throw error;
  });
  const projects = mapTaskProjects(spokes, connection.projects);
  const linkedIds = new Set(projects.flatMap(entry => entry.project ? [entry.project.projectId] : []));
  if (projects.filter(entry => entry.project).length !== linkedIds.size) throw new TaskServiceError({ kind: 'configuration' });
  return { ...connection, credential, accessKey, projects, catalog: connection.projects, linkedIds,
    async stillCurrent() {
      const [current, currentMap] = await Promise.all([resolveCredential(env, 'ntasks', 'store-only'),
        getConfigDocument(env, TOWER_CONFIG_FILES.beads, { fresh: true })]);
      return current.source === 'store' && current.connectionId === credential.connectionId
        && current.secretVersion === credential.secretVersion && currentMap.version === document.version;
    },
  };
}

export type HostedTaskConnection = NonNullable<Awaited<ReturnType<typeof readHostedTaskConnection>>>;

/** The projects one person reads through the saved key (doc 23). People who
 * can change the connection, owners and operators, reach every project the key
 * reaches. Anyone else reaches only the projects a site links to. Ntasks answers
 * a read across every project within the key's grant, so `everyProject` allows
 * one only while this person's projects are the whole grant. */
export function hostedTaskView(connection: HostedTaskConnection, context: WorkspaceContext) {
  const catalog = context.allowedActions.includes('integrations.write') ? connection.catalog
    : connection.catalog.filter(project => connection.linkedIds.has(project.projectId));
  return { catalog, ids: new Set(catalog.map(project => project.projectId)),
    prefixes: new Set(catalog.map(project => project.prefix)), everyProject: catalog.length === connection.catalog.length };
}

/** Whether a task ID starts with one of a set of project prefixes. */
export type SeesTask = (taskId: unknown) => boolean;
export const taskIn = (prefixes: ReadonlySet<string>): SeesTask =>
  taskId => typeof taskId === 'string' && prefixes.has(taskId.split('-', 1)[0]!);

const LINK_LISTS = new Set(['dependencies', 'dependents', 'reliesOnDropped']);

/** Ntasks's answer without its links to tasks of projects the person does not
 * reach. A link may cross projects, and carries the other task's title and
 * status. It names that task by `id`, or by `taskId` in a recorded change,
 * where each list is an old and a new one. */
export function withoutHiddenLinks(answer: unknown, sees: SeesTask): unknown {
  if (Array.isArray(answer)) return answer.map(item => withoutHiddenLinks(item, sees));
  if (!isRecord(answer)) return answer;
  const links = (value: unknown): unknown => Array.isArray(value)
    ? value.filter(link => isRecord(link) && (sees(link.id) || sees(link.taskId)))
    : isRecord(value) ? { old: links(value.old), new: links(value.new) } : null;
  return Object.fromEntries(Object.entries(answer).map(([key, value]) => [key,
    LINK_LISTS.has(key) ? links(value) : key === 'duplicateOf' && !sees(value) ? null : withoutHiddenLinks(value, sees)]));
}
