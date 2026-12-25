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

test('a credential saved by the version that seals it for its workspace opens here, for that workspace and provider only', async () => {
  // Bytes that version stored for synthetic values. Never seal them again with this code: they hold the two versions together.
  const secret = Buffer.alloc(32, 7).toString('base64');
  const row = { connection_id: EAST, secret_version: 1, workspaceId: '87066386-3d2d-44e5-bd8b-936897bcebb5', provider: 'ntasks',
    iv: new Uint8Array(Buffer.from('388cd0814aab52028b66b928', 'hex')),
    ciphertext: new Uint8Array(Buffer.from('69a020905819a70276e65419b284eedaac73cbe041b705e01f57004aa5a55580525b7dcd04de785ab3949bb3efae665b'
      + '3a9de2ec7c63a0eb13b5aa4ebfc59d3b9dcab1f468f1fdae02fb5a10691b40bbcf3616f25693ae04a39625136e9d8362e1fa01bf4372eeb351c50dc3db2517ec'
      + '6e64d323e2248bbe24a5ca6ddc699fc75364344ec3635e852d8756bdcb6cd093215a0a22d2f4df0d7a0a', 'hex')) };
  assert.deepEqual(await customerCredentialFields(row, secret), { NTASKS_URL: 'https://tasks.example.test/',
    NTASKS_WORKSPACE_ID: '00000000-0000-4000-8000-00000000000c', NTASKS_TOKEN: 'synthetic-value' });
  await assert.rejects(customerCredentialFields({ ...row, workspaceId: WEST }, secret));
  await assert.rejects(customerCredentialFields({ ...row, provider: 'cloudflare' }, secret));
});

test('a credential that names no workspace opens as before', async () => {
  const { iv, ciphertext } = await sealed();
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await unsealCredential(key, iv, ciphertext, credentialBinding(EAST, 'ntasks')))), fields);
  assert.deepEqual(await customerCredentialFields({ connection_id: EAST, secret_version: 1, workspaceId: EAST, provider: 'ntasks', iv, ciphertext },
    Buffer.from(key).toString('base64')), fields);
});

test('a changed envelope opens in neither form', async () => {
  for (const binding of [undefined, credentialBinding(EAST, 'ntasks')]) {
    const { iv, ciphertext } = await sealed(binding);
    ciphertext[0] ^= 1;
    await assert.rejects(unsealCredential(key, iv, ciphertext, credentialBinding(EAST, 'ntasks')));
  }
});
