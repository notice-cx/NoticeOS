// Where main's published app images are, and which commit the newest one was
// built from, asked of the registry without pulling anything. The release
// workflow (.github/workflows/release-image.yml) annotates each image's
// index with its commit; an index without the annotation is read through
// one platform's image configuration instead.

/** Where main's published app images are: one per commit, tagged with the commit and `main`. */
export const RELEASE_REPOSITORY = 'ghcr.io/notice-cx/noticeos';
/** The same images under the product's name: the release workflow gives each one this name after the one above. */
export const NOTICE_REPOSITORY = 'ghcr.io/notice-cx/notice';
/** Where an installation's newest version is. Its command's name decides, as in the launcher; a checkout has no such command. */
export const repositoryOf = (command: string | null): string => command?.split('/').at(-1) === 'notice' ? NOTICE_REPOSITORY : RELEASE_REPOSITORY;
export const REVISION_LABEL = 'org.opencontainers.image.revision';

const REVISION = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

/**
 * The commit `tag` of `repository` was built from, or null when the registry
 * cannot say: unreachable, private, or no such tag. Never throws.
 */
export interface PublishedRevisionOptions {
  repository?: string;
  tag?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

interface Manifest {
  annotations?: Record<string, string>;
  manifests?: { digest?: string; platform?: { os?: string } }[];
  config?: { digest?: string; };
}

export async function publishedRevision({ repository = RELEASE_REPOSITORY, tag = 'main', fetch = globalThis.fetch, timeoutMs = 10_000 }: PublishedRevisionOptions = {}): Promise<string | null> {
  try {
    const [registry, ...rest] = repository.split('/');
    const name = rest.join('/');
    const signal = AbortSignal.timeout(timeoutMs);
    const token = await fetch(`https://${registry}/token?scope=repository:${name}:pull`, { signal });
    if (!token.ok) return null;
    const bearer = { Authorization: `Bearer ${((await token.json()) as { token?: string }).token}` };
    const read = async <T,>(kind: string, reference: string, accept?: string): Promise<T | null> => {
      const response = await fetch(`https://${registry}/v2/${name}/${kind}/${reference}`, { signal, headers: { ...bearer, ...(accept ? { Accept: accept } : {}) } });
      return response.ok ? (await response.json()) as T : null;
    };
    const top = await read<Manifest>('manifests', tag, `${INDEX}, ${MANIFEST}`);
    const annotated = top?.annotations?.[REVISION_LABEL];
    if (annotated && REVISION.test(annotated)) return annotated;
    const platform = (top?.manifests ?? []).find((row) => row.platform?.os === 'linux' && DIGEST.test(row.digest ?? ''));
    const manifest = platform?.digest ? await read<Manifest>('manifests', platform.digest, MANIFEST) : top;
    const configDigest = manifest?.config?.digest;
    const config = configDigest && DIGEST.test(configDigest) ? await read<{ config?: { Labels?: Record<string, string> } }>('blobs', configDigest) : null;
    const labelled = config?.config?.Labels?.[REVISION_LABEL];
    return labelled && REVISION.test(labelled) ? labelled : null;
  } catch {
    return null;
  }
}
