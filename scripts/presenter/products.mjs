import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

export const guides = [
  { id: 'export', title: 'Export a collection', text: 'Choose a collection, then select Export.' },
  { id: 'capture', title: 'Save from the web', text: 'In your browser, open the paper and choose Save to Pinwell. Select a collection to finish.' },
  { id: 'invite', title: 'Share your library', text: 'Open the library and choose Invite.' },
];
const mapPath = '/demo/data/p/example/map';
const route = '<svg viewBox="0 0 460 128" role="img" aria-label="Coastal trail from the beach to the overlook"><path fill="#c1dedf" d="M0 0H460V40Q240 30 180 80T0 90Z"/><path fill="none" stroke="#19604b" stroke-width="5" stroke-linecap="round" d="M30 98C190 130 175 38 325 72S370 36 425 50"/><circle cx="30" cy="98" r="7"/><circle cx="425" cy="50" r="7"/></svg>';
const map = `<section><strong>Route map</strong><a href="${mapPath}" aria-label="Open full map">${route}Open full map</a></section>`;
const directions = '<section><h2>Directions</h2>From the beach, follow the bluff trail north to the overlook. Return along the same path.</section>';
const html = (heading, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title>
<style>body{max-width:520px;margin:7vh auto;padding:20px;font:17px/1.6 system-ui;color:#142c40}section{margin:18px 0;border-radius:16px;padding:16px;background:#edf4ef}h2{font-size:19px;margin:0}a{color:#2341bc}svg{width:100%;display:block}small{color:#526775}</style>
<small>Notice · Local example</small><h1>${heading}</h1>${body}<p><a href="/demo/present">Back to Notice</a></p></html>`;
const broken = '/demo/data/p/example/old-guide';
const link = id => '/demo/data/p/example/guide/' + id;
const trail = above => html('Trail Notes · Bluff trail', above ? map + directions : directions + map);
const pinwell = href => html('Pinwell · Help', `<p><a href="${href}">Save a paper from your browser</a></p>`);

// The model picks a guide, never a path, command or patch. Only two exact
// edits to fresh copies are possible, with the original pages kept for review.
export function products(root) {
  const path = key => join(root, key + '.html');
  const read = key => readFileSync(path(key), 'utf8');
  for (const [key, body] of [['trail', trail(false)], ['pinwell', pinwell(broken)]]) {
    writeFileSync(path(key + '-before'), body);
    writeFileSync(path(key), body);
  }
  for (const g of guides) writeFileSync(path(g.id), html(g.title, g.text));
  function page(url) {
    if (url === mapPath) return { status: 200, html: html('Bluff Trail map', route + '<p>Beach → Bluff → Overlook</p>') };
    if (url === broken) return { status: 404, html: html('Guide not found', 'This link no longer works.') };
    const guide = guides.find(g => url === link(g.id));
    const key = guide?.id ?? ['trail', 'pinwell', 'trail-before', 'pinwell-before'].find(k => url === '/demo/data/p/example/' + k);
    return key ? { status: 200, html: read(key) } : null;
  }
  function replace(key, before, after, verify) {
    if (read(key) !== before || !verify(after)) throw new Error('Source or destination changed');
    const staged = path(key + '-next');
    writeFileSync(staged, after);
    if (!verify(read(key + '-next'))) throw new Error('Staged check failed');
    renameSync(staged, path(key));
    try {
      if (!verify(read(key))) throw new Error('Final check failed');
    } catch (error) {
      writeFileSync(path(key), before);
      throw error;
    }
  }
  function verifyGuide(id) {
    if (id !== 'capture' || page(broken).status !== 404 || read('pinwell') !== pinwell(broken)
      || page(link(id))?.status !== 200 || !page(link(id)).html.includes('Save to Pinwell')) {
      throw new Error('Source or destination changed');
    }
    return id;
  }
  return {
    page, verifyGuide,
    moveMap() {
      replace('trail', trail(false), trail(true), body => body === trail(true));
    },
    repair(id) {
      const destination = link(verifyGuide(id));
      replace('pinwell', pinwell(broken), pinwell(destination), body =>
        body === pinwell(destination) && page(destination)?.status === 200 && page(destination).html.includes('Save to Pinwell'));
    },
  };
}
