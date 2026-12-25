// One gzip-compressed tar archive of a folder's files. Written here, not by a
// `tar` binary: the backup worker starts a fixed set of commands. Any `tar`
// unpacks the result (`tar -xzf`).
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BLOCK = 512;
/** The largest file a tar header's 11 octal size digits describe. */
const LARGEST_ENTRY = 0o77777777777;
const READ_ONLY = constants.O_RDONLY | constants.O_NOFOLLOW;

const bytes = text => Buffer.byteLength(text);
/** The zero bytes that end an entry of `size` bytes on a block boundary, when it needs any. */
function* padding(size) {
  if (size % BLOCK) yield Buffer.alloc(BLOCK - (size % BLOCK));
}

/** A name as tar's `prefix` and `name` fields, or null when it fits neither way. */
function splitName(name) {
  if (bytes(name) <= 100) return { prefix: '', name };
  for (let slash = name.indexOf('/'); slash !== -1; slash = name.indexOf('/', slash + 1)) {
    const prefix = name.slice(0, slash), rest = name.slice(slash + 1);
    if (rest && bytes(prefix) <= 155 && bytes(rest) <= 100) return { prefix, name: rest };
  }
  return null;
}

function header({ prefix, name }, size, type, mtime, mode) {
  const block = Buffer.alloc(BLOCK);
  // `name` may be bytes already: a long name cut to the field's length.
  const field = (text, offset, length) => Buffer.from(text).copy(block, offset, 0, length);
  const octal = (value, offset, length) => block.write(value.toString(8).padStart(length - 1, '0'), offset, 'ascii');
  field(name, 0, 100);
  octal(mode, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
  octal(size, 124, 12); octal(mtime, 136, 12);
  block.fill(' ', 148, 156);
  block.write(type, 156, 'ascii');
  block.write('ustar\0' + '00', 257, 'latin1');
  field(prefix, 345, 155);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/** A name too long for the header fields goes in a pax record before its entry. */
function* entryHeaders(name, size, mtime, type = '0', mode = 0o600) {
  const fields = splitName(name);
  if (fields) { yield header(fields, size, type, mtime, mode); return; }
  const text = ` path=${name}\n`;
  let length = bytes(text) + 1;
  while (bytes(`${length}${text}`) !== length) length = bytes(`${length}${text}`);
  const record = Buffer.from(`${length}${text}`);
  yield header({ prefix: '', name: 'PaxHeader' }, record.length, 'x', mtime, 0o600);
  yield record;
  yield* padding(record.length);
  yield header({ prefix: '', name: Buffer.from(name).subarray(0, 100) }, size, type, mtime, mode);
}

async function* entries(directory, names, { io, root, mtime, count, expected }) {
  // The folder itself, so an archive of no files still unpacks to the folder.
  yield* entryHeaders(`${root}/`, 0, mtime, '5', 0o700);
  for (const name of names) {
    const handle = await io.open(path.join(directory, name), READ_ONLY);
    try {
      const { size } = await handle.stat();
      if (size > LARGEST_ENTRY) throw new Error(`${name}: larger than one archive entry holds`);
      yield* entryHeaders(path.posix.join(root, name.split(path.sep).join('/')), size, mtime);
      const hash = createHash('sha256');
      for (let position = 0; position < size;) {
        // A fresh buffer each time: the stream may still hold the last one.
        const chunk = Buffer.allocUnsafe(Math.min(1 << 20, size - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) throw new Error(`${name}: file changed while it was archived`);
        position += bytesRead;
        hash.update(chunk.subarray(0, bytesRead));
        yield chunk.subarray(0, bytesRead);
      }
      if (expected && hash.digest('hex') !== expected.get(name)?.sha256) throw new Error(`${name}: differs from the file this run kept`);
      yield* padding(size);
      count.files += 1;
    } finally { await handle.close(); }
  }
  yield Buffer.alloc(BLOCK * 2);
}

/** The archive's size and SHA-256 as stored. Given `unpacked`, the archive is
 * also decompressed whole and each decompressed length is passed to it. */
async function storedArchive(archive, io, unpacked) {
  const handle = await io.open(archive, READ_ONLY);
  const hash = createHash('sha256');
  let size = 0;
  try {
    await pipeline(handle.createReadStream(),
      async function* (source) { for await (const chunk of source) { hash.update(chunk); size += chunk.length; yield chunk; } },
      ...(unpacked ? [createGunzip()] : []),
      async (source) => { for await (const chunk of source) unpacked?.(chunk.length); });
  } finally { await handle.close(); }
  return { bytes: size, sha256: hash.digest('hex') };
}

/** A file's size and SHA-256. A symbolic link is refused. */
export const fileDigest = (file, { io = fs } = {}) => storedArchive(file, io);

/**
 * Pack every file under `directory` into the new private file `archive`, each
 * under the folder name `root`, then read the archive back whole. Returns the
 * file count with the archive's size and SHA-256. A folder entry that is not a
 * regular file or folder refuses the archive. Given `expected` (name to
 * SHA-256), so does a file that is missing, added or changed. `owner` is given
 * the archive through its descriptor, before any of it is written.
 */
export async function packDirectory(directory, archive, { io = fs, root = path.basename(directory), mtime = 0, expected, owner } = {}) {
  const names = [];
  for (const name of (await io.readdir(directory, { recursive: true })).sort()) {
    const entry = await io.lstat(path.join(directory, name));
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`${name}: only files and folders can be archived`);
    names.push(name);
  }
  if (expected && names.length !== expected.size) throw new Error('The folder does not hold exactly the files this run kept');
  const count = { files: 0, written: 0, unpacked: 0 };
  const output = await io.open(archive, 'wx', 0o600);
  try {
    if (owner) await output.chown(owner.operatorUid, owner.operatorGid);
    await pipeline(Readable.from(entries(directory, names, { io, root, mtime, count, expected }), { objectMode: false }),
      async function* (source) { for await (const chunk of source) { count.written += chunk.length; yield chunk; } },
      createGzip(), output.createWriteStream());
  } finally { await output.close(); }
  const stored = await storedArchive(archive, io, (length) => { count.unpacked += length; });
  if (count.unpacked !== count.written) throw new Error('The archive did not read back complete');
  return { files: count.files, ...stored };
}

/** Refuse an archive whose size or SHA-256 differs from the recorded ones. */
export async function assertArchive(archive, expected, { io = fs } = {}) {
  const found = await storedArchive(archive, io);
  if (found.bytes !== expected.bytes || found.sha256 !== expected.sha256) {
    throw new Error(`${path.basename(archive)} differs from the archive this run recorded`);
  }
}
