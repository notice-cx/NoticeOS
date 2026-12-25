import assert from 'node:assert/strict';
import { appendFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OUTPUT, PUBLIC, REPO_ROOT, bundleEntries, main } from './design-bundle.mjs';
import { testFixtureRoot } from './test-fixture-root.mjs';

test('the download is stale after a change to the page or a stylesheet, until it is written again', (t) => {
  const root = testFixtureRoot('design-bundle-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, PUBLIC);
  cpSync(path.join(REPO_ROOT, PUBLIC), folder, { recursive: true });
  const zip = () => readFileSync(path.join(folder, OUTPUT));
  t.mock.method(process.stderr, 'write', () => true);
  for (const file of ['design-system.html', 'brand/notice.css', 'brand/precise.css']) {
    assert.equal(main(['--check'], root), 0);
    appendFileSync(path.join(folder, file), '\n');
    assert.equal(main(['--check'], root), 1, file);
    assert.equal(main(['--write'], root), 0);
  }
  const once = zip();
  main(['--write'], root);
  assert.ok(zip().equals(once), 'the same files make the same zip');
  writeFileSync(path.join(folder, 'fonts/.DS_Store'), 'Finder');
  assert.equal(main(['--check'], root), 0, 'a hidden file is not packed');

  appendFileSync(path.join(folder, 'design-system.html'), '<img src="./brand/notice-demo-wall.png">');
  assert.throws(() => bundleEntries(folder), /design-system\.html uses brand\/notice-demo-wall\.png, which the bundle does not hold/u);
});
