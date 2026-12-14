import { Buffer } from 'node:buffer';
import { SITE_COVER_BYTE_LIMIT } from '@noticeos/contract/site-icons';
import { sha256Hex } from './shared.js';

function landscape(width: number, height: number): boolean {
  return width >= 480 && height >= 240 && width > height && width <= 4096 && width * height <= 8_000_000;
}

// Inspect the image container without expanding untrusted pixels in the collector.
// The browser still has to decode the image before displaying the preview.
function png(data: Buffer): boolean {
  if (data.readUInt32BE(0) !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a
    || data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR'
    || !landscape(data.readUInt32BE(16), data.readUInt32BE(20))) return false;
  let pixels = false;
  for (let offset = 33; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    offset += size + 12;
    if (type === 'IHDR' || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false;
    if (type === 'IDAT' && size) pixels = true;
    if (type === 'IEND') return pixels && size === 0 && offset === data.length;
  }
  return false;
}

function jpeg(data: Buffer): boolean {
  if (data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let offset = 2; offset + 4 < data.length;) {
    if (data[offset++] !== 0xff) return false;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++]!;
    const size = data.readUInt16BE(offset);
    if (size < 2 || offset + size >= data.length - 2) return false;
    if (marker >= 0xc0 && marker <= 0xc2) {
      if (frame || size < 11 || size !== 8 + 3 * data[offset + 7]!
        || !landscape(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3))) return false;
      frame = true;
    }
    if (marker === 0xda) return frame && size >= 8 && size === 6 + 2 * data[offset + 2]!;
    offset += size;
  }
  return false;
}

function webp(data: Buffer): boolean {
  if (data.toString('latin1', 0, 4) !== 'RIFF' || data.readUInt32LE(4) + 8 !== data.length
    || data.toString('latin1', 8, 12) !== 'WEBP') return false;
  let frame = false;
  let width = 0, height = 0;
  for (let offset = 12; offset < data.length;) {
    if (offset + 8 > data.length) return false;
    const type = data.toString('latin1', offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    if (offset > data.length || type === 'ANIM' || type === 'ANMF') return false;
    if (type === 'VP8X') {
      if (start !== 20 || size !== 10 || (data[start]! & 2)) return false;
      width = data.readUIntLE(start + 4, 3) + 1;
      height = data.readUIntLE(start + 7, 3) + 1;
    }
    if (type !== 'VP8 ' && type !== 'VP8L') continue;
    if (frame) return false;
    let w: number, h: number;
    if (type === 'VP8 ') {
      if (size <= 10 || (data[start]! & 1) || data.readUIntBE(start + 3, 3) !== 0x9d012a) return false;
      w = data.readUInt16LE(start + 6) & 0x3fff;
      h = data.readUInt16LE(start + 8) & 0x3fff;
    } else {
      if (size <= 5 || data[start] !== 0x2f) return false;
      const bits = data.readUInt32LE(start + 1);
      if (bits >>> 29) return false;
      w = (bits & 0x3fff) + 1;
      h = ((bits >>> 14) & 0x3fff) + 1;
    }
    if (!landscape(w, h) || (width && (width !== w || height !== h))) return false;
    frame = true;
  }
  return frame;
}

export async function fetchSiteCover(images: string[], base: string | null, pageUrl: string,
  domain: string, fetchImpl: typeof fetch, userAgent: string) {
  const host = domain.toLowerCase().replace(/^www\./, '');
  if (!images.length || !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(host) || /\.(local|localhost|internal)$/.test(host)) return null;
  const allowed = (url: URL) => url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash
    && (url.hostname === host || url.hostname === 'www.' + host) && url.href.length <= 2048;
  // URL normalizes an explicit default port away.
  const extraAuthority = /^(?:https?:)?[/\\]{2,}[^/\\?#]*[:@]/i;
  if (extraAuthority.test(pageUrl) || !allowed(new URL(pageUrl)) || (base && extraAuthority.test(base.trim()))) return null;
  if (base !== null && !URL.canParse(base, pageUrl)) return null;
  const root = base === null ? pageUrl : new URL(base, pageUrl).href;
  // One additional GET at most. The injected transport can further restrict the
  // allowed origins for this particular workspace and product.
  for (const image of images) {
    if (extraAuthority.test(image) || !URL.canParse(image, root)) continue;
    const url = new URL(image, root);
    if (!allowed(url)) continue;
    const request = {
      method: 'GET', redirect: 'manual', referrerPolicy: 'no-referrer', credentials: 'omit',
      headers: { accept: 'image/png,image/jpeg,image/webp', 'user-agent': userAgent },
      signal: AbortSignal.timeout(5_000),
    };
    const response = await fetchImpl(url.href, request);
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      return 'unavailable' as const;
    }
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const valid = mime === 'image/png' ? png : mime === 'image/jpeg' ? jpeg : mime === 'image/webp' ? webp : null;
    if (!mime || !valid || response.status !== 200 || response.redirected || !response.body
      || (response.url && !allowed(new URL(response.url)))
      || Number(response.headers.get('content-length')) > SITE_COVER_BYTE_LIMIT) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const buffer = Buffer.alloc(SITE_COVER_BYTE_LIMIT);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > buffer.length) {
        await reader.cancel();
        return null;
      }
      buffer.set(value, length);
      length += value.byteLength;
    }
    const data = buffer.subarray(0, length);
    if (length < 24 || !valid(data)) return null;
    return { id: await sha256Hex(data), mime, bytes: data.toString('base64') };
  }
  return null;
}
