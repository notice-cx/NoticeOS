/** The workspace vault's AES-GCM envelope, shared by its readers. */

/** The workspace and provider a credential is saved for, as the additional data
 * AES-GCM authenticates in an envelope that opens only for those two. It is
 * derived from the row a reader asks for and stored nowhere. Changing this
 * encoding makes every credential sealed under it unreadable. */
export function credentialBinding(workspaceId: string, provider: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(JSON.stringify(['noticeos-credential/1', workspaceId, provider])));
}

/** Open an envelope under one key, with or without that additional data. The app
 * writes envelopes without it. It opens both so that an installation which
 * returns to this version from one that writes the bound form keeps every
 * credential. */
export async function unsealCredential(
  key: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  ciphertext: Uint8Array<ArrayBuffer>,
  binding: Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer> {
  const decoded = await crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt']);
  try {
    return await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: binding }, decoded, ciphertext);
  } catch {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, decoded, ciphertext);
  }
}
