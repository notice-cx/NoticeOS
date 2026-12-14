import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { SITE_COVER_BYTE_LIMIT } from '@noticeos/contract/site-icons';
import { chooseSiteIcons, parseDeclaredIcons, readSiteCover as readCover } from '../src/site-icons.js';

const readSiteCover = (html: string, url: string, domain: string, fetchImpl: typeof fetch) =>
  readCover(parseDeclaredIcons(html), url, domain, fetchImpl);

// Solid 480 × 240 images. Repeated base64 characters stand for the flat rows.
const webp = 'UklGRigAAABXRUJQVlA4TBsAAAAv38E7AAdQs/5H/wMCkqT//8mI/mf85z//DwIA';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAeAAAADwCAMAAADvq0eIAAAAA1BMVEX/ZgAqRcUWAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAh0lEQVR4nO3BMQEAAADCoPVPbQsvo' + 'A'.repeat(148) + 'IDOBsL/AAGYy6qkAAAAAElFTkSuQmCC';
const jpeg = '/9j/2wBDAP' + '/'.repeat(86) + '2wBDAf' + '/'.repeat(86) + 'wAARCADwAeADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAH/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AK' + 'A'.repeat(899) + 'D//2Q==';
const page = 'https://example.com/home/';
const tag = (url: string) => `<meta property="og:image" content="${url}">`;
const image = (base64: string, type: string) =>
  new Response(Uint8Array.from(Buffer.from(base64, 'base64')), { headers: { 'content-type': type } });

describe('social covers from the icon read', () => {
  it('uses the first eligible head declaration, the final page and base, with one scoped request', async () => {
    const html = `<head><base href="../art/"><link rel="icon" href="icon.svg">
      <!-- ${tag('/comment')} --><script>${tag('/script')}</script>
      ${tag('https://other.example.com/promo')}<meta property="og:image:width" content="800">
      <META content="cover?v=1&amp;x=2" property="OG:IMAGE:SECURE_URL">${tag('/other')}</head>`;
    const requests: Request[] = [];
    const cover = await readSiteCover(html, page, 'www.example.com', async (input, init) => {
      requests.push(new Request(input, init));
      return image(webp, 'image/webp');
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: 'https://example.com/art/cover?v=1&x=2', redirect: 'manual' });
    expect([...requests[0]!.headers.keys()].sort()).toEqual(['accept', 'user-agent']);
    expect(cover).toEqual({ mime: 'image/webp', bytes: webp, id: '19545a202df7262479f8529fa9244ee785e4f4e1bbb7975c5c2c0c34275278cd' });
    expect(chooseSiteIcons(html, page).light).toBe('https://example.com/art/icon.svg');
  });

  it('rejects unrelated pages, images and unsafe addresses before fetching', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return image(webp, 'image/webp'); };
    for (const url of ['http://example.com', 'https://sub.example.com', '//other.example.net/', 'https://user@example.com',
      'https://example.com:8443/', 'https://example.com:443/', 'https://127.0.0.1/', 'data:image/svg+xml,abc']) {
      await readSiteCover(tag(url), page, 'example.com', fetchImpl);
      await readSiteCover(tag('https://example.com/art'), url, 'example.com', fetchImpl);
    }
    await readSiteCover('<base href="https://example.org">' + tag('/art'), page, 'example.com', fetchImpl);
    await readSiteCover('<head></head><body>' + tag('/art'), page, 'example.com', fetchImpl);
    expect(calls).toBe(0);
  });

  it('keeps static landscapes only and compares the actual file with its declared format', async () => {
    const read = (body: string, type: string) =>
      readSiteCover(tag('//www.example.com/art'), page, 'example.com', async () => image(body, type));
    for (const [body, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [webp, 'image/webp']] as const) {
      expect(await read(body, mime)).toMatchObject({ mime, bytes: body });
      expect(await read(body.slice(0, -8), mime)).toBeNull();
    }
    expect(await read(png, 'image/jpeg')).toBeNull();
    expect(await read(webp, 'image/svg+xml')).toBeNull();
    const portrait = Buffer.from(png, 'base64');
    portrait.writeUInt32BE(800, 20);
    expect(await read(portrait.toString('base64'), 'image/png')).toBeNull();
    const animated = Buffer.from(png, 'base64');
    animated.write('acTL', 37);
    expect(await read(animated.toString('base64'), 'image/png')).toBeNull();
  });

  it('does not follow redirects, exceed the stream limit or propagate a transport refusal', async () => {
    const read = (fetchImpl: typeof fetch) => readSiteCover(tag('/art'), page, 'example.com', fetchImpl);
    let calls = 0;
    expect(await read(async () => { calls++; return Response.redirect('https://example.org/art'); })).toBeNull();
    expect(calls).toBe(1);
    expect(await read(async () => { throw new Error('Origin unavailable'); })).toBe('unavailable');
    for (const status of [408, 429, 503]) {
      expect(await read(async () => new Response(null, { status }))).toBe('unavailable');
    }
    expect(await read(async () => new Response(null, { status: 404 }))).toBeNull();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(SITE_COVER_BYTE_LIMIT));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() { cancelled = true; },
    });
    expect(await read(async () => new Response(stream, { headers: { 'content-type': 'image/png' } }))).toBeNull();
    expect(cancelled).toBe(true);
  });
});
