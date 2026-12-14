import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, symlinkSync, copyFileSync } from 'node:fs';

// A private, offline process with a temporary home. Never use a running
// provider or offer the browser a general-purpose generation endpoint.
export async function localModel(root, models, name) {
  if (!name) return null;
  const match = /^([a-z0-9][a-z0-9._-]*):([a-z0-9][a-z0-9._-]*)$/u.exec(name);
  if (!models || !match) throw new Error('Specify a local model and tag.');
  const relative = join('manifests/registry.ollama.ai/library', match[1]);
  const manifest = join(models, relative, match[2]);
  if (!existsSync(manifest)) return null;
  const own = join(root, 'models');
  mkdirSync(join(own, relative), { recursive: true });
  mkdirSync(join(own, 'blobs'));
  copyFileSync(manifest, join(own, relative, match[2]));
  const { layers, config } = JSON.parse(readFileSync(manifest, 'utf8'));
  const digests = new Set([...layers, config].map(item => item.digest));
  for (const digest of digests) {
    if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error('Invalid model blob');
    const blob = join('blobs', digest.replace(':', '-'));
    if (!existsSync(join(models, blob))) return null;
    symlinkSync(join(models, blob), join(own, blob));
  }
  const child = spawn('ollama', ['serve'], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, OLLAMA_MODELS: own,
      OLLAMA_HOST: '127.0.0.1:0', OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1' } });
  const endpoint = await new Promise(resolve => {
    const timeout = setTimeout(() => finish(null), 15000);
    function finish(port) { clearTimeout(timeout); resolve(port); }
    child.on('error', () => finish(null));
    child.once('exit', () => finish(null));
    createInterface({ input: child.stderr }).on('line', line => {
      const port = /Listening on 127\.0\.0\.1:(\d+)/u.exec(line)?.[1];
      if (port) finish('http://127.0.0.1:' + port);
    });
  });
  if (!endpoint) { child.kill(); return null; }
  return {
    name,
    close() { child.kill(); },
    async choose(options, signal, report) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Agent unavailable');
      const response = await fetch(endpoint + '/api/generate', {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
        body: JSON.stringify({ model: name, stream: false, think: false, options: { num_ctx: 2048, temperature: 0, num_predict: 48 },
          format: { type: 'object', required: ['id'], properties: { id: { type: 'string', enum: options.map(o => o.id) } } },
          prompt: 'Pinwell is a research library. Select the replacement guide for the broken link “Save a paper from your browser”. Return its id as JSON. Available guides: ' + JSON.stringify(options) }),
      });
      if (!response.ok) throw new Error('Agent unavailable');
      const data = await response.json();
      if ([data.prompt_eval_count, data.eval_count].every(n => Number.isSafeInteger(n) && n >= 0)) {
        report({ input: data.prompt_eval_count, output: data.eval_count });
      }
      return JSON.parse(data.response).id;
    },
  };
}
