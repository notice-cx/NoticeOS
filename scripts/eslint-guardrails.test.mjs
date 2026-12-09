import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function createEslint() {
  return new ESLint({ cwd: REPO_ROOT });
}

test('eslint rejects worker and collector imports inside Tower routes and components', async () => {
  const eslint = createEslint();
  for (const [filePath, specifier] of [
    ['apps/tower/src/routes/SyntheticRoute.tsx', 'workers/ingest/src/pull'],
    ['apps/tower/src/components/SyntheticWidget.tsx', '@ingest/revenue'],
    ['apps/tower/src/components/SyntheticWidget.tsx', '../../worker/wall-payload'],
  ]) {
    const [result] = await eslint.lintText(`import x from "${specifier}";\nexport const v = x;\n`, {
      filePath: path.join(REPO_ROOT, filePath),
    });
    assert.ok(result.errorCount > 0, `expected error for ${specifier} in ${filePath}`);
    assert.ok(result.messages.some((msg) => msg.ruleId === 'no-restricted-imports'), `expected no-restricted-imports for ${specifier}`);
  }
});

test('eslint rejects useEffect in new or non-exempt Tower route files', async () => {
  const eslint = createEslint();
  const [importRes] = await eslint.lintText('import { useEffect } from "react";\nexport function R() { useEffect(() => {}, []); return null; }\n', {
    filePath: path.join(REPO_ROOT, 'apps/tower/src/routes/SyntheticRoute.tsx'),
  });
  assert.ok(importRes.errorCount > 0);
  assert.ok(importRes.messages.some((msg) => msg.ruleId === 'no-restricted-imports'));
  assert.ok(importRes.messages.some((msg) => msg.ruleId === 'no-restricted-syntax'));

  const [callRes] = await eslint.lintText('import React from "react";\nexport function R() { React.useEffect(() => {}, []); return null; }\n', {
    filePath: path.join(REPO_ROOT, 'apps/tower/src/routes/SyntheticRoute.tsx'),
  });
  assert.ok(callRes.errorCount > 0);
  assert.ok(callRes.messages.some((msg) => msg.ruleId === 'no-restricted-syntax'));
});

test('eslint rejects bespoke CSS imports outside src/index.css and public/brand/*', async () => {
  const eslint = createEslint();
  for (const filePath of ['apps/tower/src/components/SyntheticCard.tsx', 'apps/tower/src/routes/SyntheticRoute.tsx']) {
    const [bad] = await eslint.lintText('import "./Synthetic.css";\nexport const x = 1;\n', {
      filePath: path.join(REPO_ROOT, filePath),
    });
    assert.ok(bad.errorCount > 0, `expected bespoke CSS error in ${filePath}`);
    assert.ok(bad.messages.some((msg) => msg.ruleId === 'no-restricted-imports'));
  }

  for (const [filePath, specifier] of [
    ['apps/tower/src/main.tsx', '@/index.css'],
    ['apps/tower/src/components/BrandMark.tsx', '../../public/brand/notice.css'],
    ['apps/tower/src/routes/TasksRoute.tsx', '@notice-cx/ntasks-ui/styles.css'],
  ]) {
    const [good] = await eslint.lintText(`import "${specifier}";\nexport const x = 1;\n`, {
      filePath: path.join(REPO_ROOT, filePath),
    });
    assert.equal(good.errorCount, 0, `expected ${specifier} to be allowed in ${filePath}`);
  }
});

test('eslint rejects files exceeding 350 non-blank non-comment lines in Tower routes and components', async () => {
  const eslint = createEslint();
  const body = Array.from({ length: 351 }, (_, index) => `export const line${index} = ${index};`).join('\n') + '\n';
  for (const filePath of ['apps/tower/src/routes/SyntheticRoute.tsx', 'apps/tower/src/components/SyntheticCard.tsx']) {
    const [result] = await eslint.lintText(body, {
      filePath: path.join(REPO_ROOT, filePath),
    });
    assert.ok(result.errorCount > 0, `expected max-lines error in ${filePath}`);
    assert.ok(result.messages.some((msg) => msg.ruleId === 'max-lines'));
  }
});

test('docs/feature-map.json maps all six surfaces to existing routes, payload modules, and verification paths', () => {
  const map = JSON.parse(readFileSync(path.join(REPO_ROOT, 'docs', 'feature-map.json'), 'utf8'));
  const expected = ['home', 'portfolio', 'asset', 'tasks', 'system', 'wall'];
  assert.deepEqual(Object.keys(map.surfaces), expected);
  for (const name of expected) {
    const surface = map.surfaces[name];
    assert.ok(Array.isArray(surface.routes) && surface.routes.length > 0, `${name}.routes`);
    assert.ok(typeof surface.verify?.command === 'string' && surface.verify.command.startsWith('pnpm tower:verify '), `${name}.verify.command`);
    for (const rel of [...surface.routeComponents, ...surface.sharedModules, ...surface.workerModules, ...surface.verify.journeys]) {
      assert.ok(existsSync(path.join(REPO_ROOT, rel)), `${name} references missing file: ${rel}`);
    }
  }
});
