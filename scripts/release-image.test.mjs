import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NOTICE_REPOSITORY, RELEASE_REPOSITORY } from './published-image.mts';
import { mainImage, pullReleaseImage } from './stack-deploy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMMIT = 'a'.repeat(40);
const SCHEMA = 'b'.repeat(64);
const MANIFEST = 'c'.repeat(64);
const ID = `sha256:${'d'.repeat(64)}`;
const inputs = async () => ({ source: { commit: COMMIT, schema: SCHEMA }, manifest: MANIFEST });

/** A registry and Docker that answer for one published image with `labels`. */
function registry({ published = true, labels = {}, architecture = 'arm64' } = {}) {
  const calls = [];
  const run = async (command, args) => {
    calls.push(args.join(' '));
    if (args.includes('pull')) return { code: published ? 0 : 1, stdout: '', stderr: 'manifest unknown' };
    if (args.includes('--format')) return { code: 0, stdout: `${ID}\n` };
    if (args.includes('inspect')) {
      return { code: 0, stdout: JSON.stringify([{ Id: ID, Os: 'linux', Architecture: architecture, Config: { Labels: {
        'org.opencontainers.image.revision': COMMIT, 'cx.noticeos.schema': SCHEMA, 'cx.noticeos.source': MANIFEST, ...labels } } }]) };
    }
    return { code: 0, stdout: '' };
  };
  return { calls, run };
}
const quiet = { write() {} };
const pull = (docker, platform = 'linux/arm64') => pullReleaseImage({ dockerHost: 'unix:///var/run/docker.sock', platform, run: docker.run, out: quiet, inputs });

test('the published image for main\'s commit is used when it was built from exactly this checkout\'s source', async () => {
  const docker = registry();
  assert.deepEqual(await pull(docker), { commit: COMMIT, image: ID, source: MANIFEST, schemaHash: SCHEMA, platform: 'linux/arm64' });
  assert.ok(docker.calls[0].endsWith(`pull --quiet --platform linux/arm64 ${RELEASE_REPOSITORY}:${COMMIT}`), docker.calls[0]);
});

test('an image that claims another commit, schema, source or platform is refused, never deployed', async () => {
  for (const labels of [{ 'org.opencontainers.image.revision': 'e'.repeat(40) }, { 'cx.noticeos.schema': 'e'.repeat(64) }, { 'cx.noticeos.source': 'e'.repeat(64) }]) {
    await assert.rejects(pull(registry({ labels })), /was not built from this checkout's source; nothing was changed\. Add -- --build to build it here\./u);
  }
  await assert.rejects(pull(registry({ architecture: 'amd64' })), /was not built from this checkout's source/u);
});

test('an image Docker could not unpack is refused, never deployed and never built here instead', async () => {
  for (const code of [0, 1]) {
    const docker = registry();
    const run = async (command, args) => args.includes('pull')
      ? { code, stdout: `${RELEASE_REPOSITORY}:${COMMIT}\n`, stderr: 'failed to register layer: write /app/x: no space left on device' } : docker.run(command, args);
    await assert.rejects(mainImage({ out: quiet, pull: async () => pull({ run }), make: async () => assert.fail('it built anyway') }),
      /could not unpack the published image; .* Nothing was changed\./u);
  }
});

test('with nothing published it builds here and says why; --build never asks the registry', async () => {
  assert.equal(await pull(registry({ published: false })), null);
  const built = { image: ID, built: true };
  let shown = '';
  let pulled = 0;
  assert.equal(await mainImage({ out: { write: (text) => { shown += text; } }, pull: async () => { pulled += 1; return null; }, make: async () => built }), built);
  assert.equal(pulled, 1);
  assert.match(shown, /No published image for this commit yet .* building it here instead\./u);
  assert.equal(await mainImage({ build: true, out: quiet, pull: async () => assert.fail('the registry was asked'), make: async () => built }), built);
  const published = { image: ID };
  assert.equal(await mainImage({ out: quiet, pull: async () => published, make: async () => assert.fail('it built anyway') }), published);
});

test('the release workflow publishes to the repository the commands pull from, only after CI passes on main', () => {
  const workflow = readFileSync(path.join(ROOT, '.github/workflows/release-image.yml'), 'utf8');
  assert.ok(![RELEASE_REPOSITORY, NOTICE_REPOSITORY].some(name => workflow.includes(name)), 'the workflow reads the repositories from scripts/published-image.mts rather than restating them');
  assert.match(workflow, /RELEASE_REPOSITORY/u);
  assert.match(workflow, /workflows: \[CI\]/u);
  assert.match(workflow, /conclusion == 'success'/u);
  const order = ['--build-only', 'ci-release-image.sh platform', 'ci-start-release-image.sh "$REPOSITORY:$COMMIT-', 'ci-release-image.sh index', 'ci-release-image.sh copy'].map(step => workflow.indexOf(step));
  assert.ok(order[0] > 0 && order.every((at, i) => i === 0 || order[i - 1] < at), 'each image is checked as pushed, before a tag an installation pulls names it; the second name comes last');
  for (const platform of ['linux/amd64', 'linux/arm64']) assert.ok(workflow.includes(platform), platform);
  assert.match(workflow, /actions\/attest-build-provenance@/u);
});

test('a commit published during the copy leaves main as its image under both names, never the older one', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nos-release-image-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // This registry's main moves from the older image to the newer one while the first write of main runs.
  writeFileSync(path.join(dir, 'docker'), `#!/bin/sh
case "$3" in
  inspect) if [ -f "${dir}/moved" ]; then echo '{"digest":"sha256:newer"}'; else echo '{"digest":"sha256:older"}'; fi ;;
  create) echo "$5 $6" >> "${dir}/written"; case "$5" in *:main) touch "${dir}/moved" ;; esac ;;
esac
`, { mode: 0o755 });
  const result = spawnSync('bash', [path.join(ROOT, 'scripts/ci-release-image.sh'), 'copy', 'example/new'],
    { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, COMMIT, REPOSITORY: 'example/old' } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(path.join(dir, 'written'), 'utf8').trim().split('\n'), [`example/new:${COMMIT} example/old:${COMMIT}`,
    'example/new:main example/old@sha256:older', 'example/new:main example/old@sha256:newer']);
});
