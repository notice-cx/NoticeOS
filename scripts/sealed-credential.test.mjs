import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { customerCredentialFields } from './customer-stored-connection.mjs';
import { credentialBinding, unsealCredential } from './sealed-credential.mjs';

const EAST = '00000000-0000-4000-8000-00000000000a';
const WEST = '00000000-0000-4000-8000-00000000000b';
const key = new Uint8Array(randomBytes(32));
const fields = { NTASKS_TOKEN: 'synthetic-value' };

async function sealed(additionalData) {
  const iv = new Uint8Array(randomBytes(12));
  const aes = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, ...(additionalData && { additionalData }) }, aes,
    new TextEncoder().encode(JSON.stringify(fields)));
  return { iv, ciphertext: new Uint8Array(ciphertext) };
}

test('an envelope opens only for the workspace and provider it was sealed for', async () => {
  const { iv, ciphertext } = await sealed(credentialBinding(EAST, 'ntasks'));
  const opened = await unsealCredential(key, iv, ciphertext, credentialBinding(EAST, 'ntasks'));
  assert.equal(opened.bound, true);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(opened.plaintext)), fields);
  await assert.rejects(unsealCredential(key, iv, ciphertext, credentialBinding(WEST, 'ntasks')));
  await assert.rejects(unsealCredential(key, iv, ciphertext, credentialBinding(EAST, 'cloudflare')));
});

test('an envelope that names no workspace still opens, and is reported as such', async () => {
  const { iv, ciphertext } = await sealed();
  assert.equal((await unsealCredential(key, iv, ciphertext, credentialBinding(EAST, 'ntasks'))).bound, false);
});

test('the encoding a stored envelope was sealed under does not change', () => {
  assert.equal(new TextDecoder().decode(credentialBinding(EAST, 'site-report/example.test')),
    `["noticeos-credential/1","${EAST}","site-report/example.test"]`);
});

test('the backup and the startup checks open a saved connection only where it was saved', async () => {
  const row = { connection_id: EAST, secret_version: 1, provider: 'ntasks', workspaceId: EAST, ...await sealed(credentialBinding(EAST, 'ntasks')) };
  const secret = Buffer.from(key).toString('base64');
  assert.deepEqual(await customerCredentialFields(row, secret), fields);
  await assert.rejects(customerCredentialFields({ ...row, workspaceId: WEST }, secret));
  assert.deepEqual(await customerCredentialFields({ ...row, ...await sealed() }, secret), fields);
});
