import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileDigest, packDirectory } from './backup-archive.mjs';

async function scratch(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-archive-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  return base;
}

test('the system tar unpacks an archive to the files that were packed, long names included', async (t) => {
  const base = await scratch(t), source = path.join(base, 'store');
  const files = {
    'blobs/a': 'blob-a',
    empty: '',
    'one-block': 'x'.repeat(512),
    // Longer than the name field: split across the prefix and name fields.
    [`${'b'.repeat(63)}/blobs/${'f'.repeat(64)}`]: 'a blob in a bucket with the longest name',
    // No split fits: named in a pax record.
    [`${'d'.repeat(120)}/${'e'.repeat(120)}`]: 'a name longer than both fields',
  };
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), text);
  }
  const archive = path.join(base, 'store.tar.gz');
  const packed = await packDirectory(source, archive);
  assert.equal(packed.files, 5);
  assert.equal(packed.bytes, (await fs.stat(archive)).size);

  const unpacked = path.join(base, 'unpacked');
  await fs.mkdir(unpacked);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  assert.deepEqual(await fs.readdir(unpacked), ['store']);
  const found = (await fs.readdir(path.join(unpacked, 'store'), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => path.relative(path.join(unpacked, 'store'), path.join(entry.parentPath, entry.name)));
  assert.deepEqual(found.sort(), Object.keys(files).sort());
  for (const [name, text] of Object.entries(files)) {
    assert.equal(await fs.readFile(path.join(unpacked, 'store', name), 'utf8'), text);
  }
});

test('an archive of a folder with no files unpacks to the empty folder', async (t) => {
  const base = await scratch(t), source = path.join(base, 'store');
  await fs.mkdir(source);
  const archive = path.join(base, 'store.tar.gz');
  assert.equal((await packDirectory(source, archive)).files, 0);

  const unpacked = path.join(base, 'unpacked');
  await fs.mkdir(unpacked);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  assert.deepEqual(await fs.readdir(path.join(unpacked, 'store')), []);
});

test('a symbolic link in the folder refuses the archive before any file is written', async (t) => {
  const base = await scratch(t), source = path.join(base, 'store');
  await fs.mkdir(source);
  await fs.writeFile(path.join(base, 'outside'), 'not part of the store');
  await fs.symlink(path.join(base, 'outside'), path.join(source, 'link'));
  const archive = path.join(base, 'store.tar.gz');
  await assert.rejects(packDirectory(source, archive));
  await assert.rejects(fs.lstat(archive), { code: 'ENOENT' });
});

test('a file that was changed, added or removed after it was listed refuses the archive', async (t) => {
  const base = await scratch(t), source = path.join(base, 'store');
  await fs.mkdir(source);
  for (const name of ['a', 'b']) await fs.writeFile(path.join(source, name), `file ${name}`);
  const expected = new Map();
  for (const name of ['a', 'b']) expected.set(name, await fileDigest(path.join(source, name)));
  assert.equal((await packDirectory(source, path.join(base, 'listed.tar.gz'), { expected })).files, 2);

  await fs.writeFile(path.join(source, 'b'), 'file B');
  await assert.rejects(packDirectory(source, path.join(base, 'changed.tar.gz'), { expected }), /^Error: b: differs/u);
  await fs.rename(path.join(source, 'b'), path.join(source, 'c'));
  await assert.rejects(packDirectory(source, path.join(base, 'renamed.tar.gz'), { expected }), /^Error: c: differs/u);
  await fs.rm(path.join(source, 'c'));
  await assert.rejects(packDirectory(source, path.join(base, 'removed.tar.gz'), { expected }), /exactly the files/u);
});
