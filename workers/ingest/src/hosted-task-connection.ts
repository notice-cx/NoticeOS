import { TOWER_CONFIG_FILES } from '@noticeos/contract/configuration';
import { mapTaskProjects } from '../../../scripts/task-projects.mjs';
import { getConfigDocument } from './config-store.js';
import { resolveCredential } from './credentials.js';
import { readHostedNtasksProjects, TaskServiceError } from './ntasks.js';
import { isRecord } from './shared.js';

/** The saved key reaches projects that no site links to, so hosted reads stop
 * (doc 23). It carries those projects for the people who can change the key. */
export class UnlinkedTaskProjects extends TaskServiceError {
  constructor(readonly projects: readonly { readonly prefix: string; readonly displayName: string }[]) {
    super({ kind: 'configuration' });
    this.name = 'UnlinkedTaskProjects';
  }
}

export async function readHostedTaskMapping(env: IngestEnv) {
  const document = await getConfigDocument(env, TOWER_CONFIG_FILES.beads, { fresh: true });
  const configured = isRecord(document.body) && Array.isArray(document.body.spokes) ? document.body.spokes : [];
  const spokes = configured.flatMap(spoke => isRecord(spoke) && typeof spoke.asset === 'string' && typeof spoke.prefix === 'string'
    ? [{ asset: spoke.asset, prefix: spoke.prefix }] : []);
  return { document, spokes };
}

export async function readHostedTaskConnection(env: IngestEnv, fetchImpl: typeof fetch) {
  const credential = await resolveCredential(env, 'ntasks', 'store-only');
  if (credential.source !== 'store') {
    if (credential.connectionId !== null) throw new TaskServiceError({ kind: 'invalid-response' });
    return null;
  }
  const { document, spokes } = await readHostedTaskMapping(env);
  const connection = await readHostedNtasksProjects(env, credential.fields, fetchImpl);
  // Workspace-wide reads such as search and the change feed use the provider's
  // grant boundary. Refuse a credential whose grant includes an unmapped project.
  const projects = mapTaskProjects(spokes, connection.projects);
  const selectedIds = new Set(projects.flatMap(entry => entry.project ? [entry.project.projectId] : []));
  if (projects.filter(entry => entry.project).length !== selectedIds.size) throw new TaskServiceError({ kind: 'configuration' });
  const unlinked = connection.projects.filter(project => !selectedIds.has(project.projectId));
  if (unlinked.length) throw new UnlinkedTaskProjects(unlinked.map(({ prefix, displayName }) => ({ prefix, displayName })));
  return { ...connection, credential, projects, catalog: connection.projects, selectedIds,
    async stillCurrent() {
      const [current, currentMap] = await Promise.all([resolveCredential(env, 'ntasks', 'store-only'),
        getConfigDocument(env, TOWER_CONFIG_FILES.beads, { fresh: true })]);
      return current.source === 'store' && current.connectionId === credential.connectionId
        && current.secretVersion === credential.secretVersion && currentMap.version === document.version;
    },
  };
}
