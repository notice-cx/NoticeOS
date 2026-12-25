/** The workspace vault's AES-GCM envelope, shared by its readers. */

/** The workspace and provider a sealed credential belongs to, as the additional
 * data AES-GCM authenticates: the envelope opens only for the same two. It is
 * derived from the row a reader asks for and stored nowhere. Changing this
 * encoding makes every credential sealed under it unreadable. */
export function credentialBinding(workspaceId: string, provider: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(JSON.stringify(['noticeos-credential/1', workspaceId, provider])));
}

/** Open an envelope under one key. One sealed before envelopes were bound still
 * opens, and `bound` says so: only sealing it again ties it to its workspace. */
export async function unsealCredential(
  key: Uint8Array<ArrayBuffer>,
  iv: Uint8Array<ArrayBuffer>,
  ciphertext: Uint8Array<ArrayBuffer>,
  binding: Uint8Array<ArrayBuffer>,
): Promise<{ plaintext: ArrayBuffer; bound: boolean }> {
  const decoded = await crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt']);
  try {
    return { plaintext: await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: binding }, decoded, ciphertext), bound: true };
  } catch {
    return { plaintext: await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, decoded, ciphertext), bound: false };
  }
}
