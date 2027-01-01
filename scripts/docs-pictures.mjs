#!/usr/bin/env node
// Takes the README's and the documentation's pictures of the Tower and the
// Wall from the five-product demo, whose data is all invented.
//
//   node scripts/docs-pictures.mjs --ntasks <built Ntasks> [--out <folder>] [--only <name,name>]
//
// It starts everything it photographs: a throwaway Postgres, the demo's own
// Ntasks and the compiled demo, in a temporary folder it removes however the
// run ends. Each picture shows the demo at PICTURE_HOUR, whenever it is taken.
// It takes no address, forgets every setting of the shell it runs in
// but KEPT_ENVIRONMENT, and its browser reaches only that demo, so it cannot
// reach an installation. `--ntasks` names a folder made by
// `node scripts/demo-ntasks-build.mjs --out <folder>`.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { applyDemoNtasksProvision, demoNtasksProvisionRequest, demoNtasksWorker, openDemoTasks } from './demo-ntasks.mts';
import { generateDemoScenario } from './demo-scenario.mts';
import { buildHostedDemo } from './hosted-demo-build.mjs';
import { startHostedDemo } from './hosted-demo-runtime.mts';
import { readHostedDemoRuntimeFile, startHostedDemoServer } from './hosted-demo-server.mts';
import { setupHostedDemo } from './hosted-demo-setup.mts';
import { invokedDirectly } from './invoked-directly.mjs';
import { v4Miniflare } from './miniflare-v4.mts';
import { findPostgres, LOOPBACK_HBA } from './postgres-dev.mjs';
import { openOnLoopbackPort } from './postgres-test-cluster.mts';
import { resolvePlaywrightBrowser } from './tower-verify.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const ORIGIN = 'https://demo.example.com';
const DEMO_ROLES = ['noticeos_app', 'noticeos_identity', 'noticeos_service_grant'];
const wrangler = createRequire(createRequire(path.join(ROOT, 'workers/ingest/package.json')).resolve('wrangler/package.json'));

/** Where programs, the testing browser and temporary files are. Any other
 * variable could name a database, a state folder or an account. */
const KEPT_ENVIRONMENT = new Set(['PATH', 'HOME', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH']);
function forgetEnvironment() {
  for (const name of Object.keys(process.env)) if (!KEPT_ENVIRONMENT.has(name)) delete process.env[name];
}

/** The time of day every picture shows, UTC: the last one that passed at least
 * an hour ago. Moved by only seconds, a job still running as its stamps move
 * could end before it starts, which its table refuses.
 * The demo's ad network reports a day at 14:10 on the next, so from then on
 * yesterday's money is complete. */
const PICTURE_HOUR = 'T14:30:00.000Z';
function pictureShift() {
  const now = Date.now(), today = Date.parse(new Date(now).toISOString().slice(0, 10) + PICTURE_HOUR);
  return (today <= now - 3_600_000 ? today : today - 86_400_000) - now;
}
/** Moves the clock of the program it runs in. Also sent as text to the demo's
 * Workers and to the browser, so it uses nothing from outside itself. */
function shiftClock(shift) {
  const Clock = Date, now = () => Clock.now() + shift;
  globalThis.Date = new Proxy(Clock, {
    get: (target, name) => name === 'now' ? now : Reflect.get(target, name),
    construct: (target, args, made) => Reflect.construct(target, args.length ? args : [now()], made),
    apply: () => new Clock(now()).toString(),
  });
}
const shiftText = shift => `(${shiftClock})(${shift});\n`;
/** A Worker's options with its clock moved before its first request. */
const onPictureClock = (worker, shift) => ({ ...worker, modules: worker.modules.map((module, index) =>
  index ? module : { ...module, contents: shiftText(shift) + fs.readFileSync(module.path, 'utf8') }) });

/** Postgres stamps the scheduler's sign of life and each job's run with its own
 * time, which the pages would read as their future. This moves those stamps,
 * now and as they are written. Only once the demo's first jobs have run: the
 * scheduler starts none while its sign of life looks old to Postgres. */
const jobsOnPictureClock = shift => `
  CREATE FUNCTION public.picture_clock() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE stamp timestamptz; moved interval := '${shift} milliseconds';
  BEGIN
    FOR i IN 0..TG_NARGS - 1 LOOP
      stamp := (to_jsonb(NEW)->>TG_ARGV[i])::timestamptz;
      IF stamp > clock_timestamp() + moved THEN
        NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[i], stamp + moved));
      END IF;
    END LOOP;
    RETURN NEW;
  END $$;
  CREATE TRIGGER picture_clock BEFORE INSERT OR UPDATE ON noticeos.hosted_scheduler_status
    FOR EACH ROW EXECUTE FUNCTION public.picture_clock('observed_at');
  CREATE TRIGGER picture_clock BEFORE INSERT OR UPDATE ON noticeos.hosted_job_attempts
    FOR EACH ROW EXECUTE FUNCTION public.picture_clock('started_at', 'finished_at');
  UPDATE noticeos.hosted_scheduler_status SET observed_at = observed_at;
  UPDATE noticeos.hosted_job_attempts SET started_at = started_at;`;

/** A loopback port nothing listens on now. The demo's settings must name one before it starts. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
}

/** The five-product demo, new and complete, on a loopback port of its own, in
 * a new `folder`. `close` stops it and removes that folder; so does a start
 * that fails or that `signal` stops. */
export async function startPictureDemo({ ntasksRoot, say = () => {}, signal }) {
  forgetEnvironment();
  const shift = pictureShift();
  if (!fs.existsSync(path.join(ntasksRoot, 'dist/index.js'))) {
    throw new Error(`${ntasksRoot} holds no built Ntasks. Build one: node scripts/demo-ntasks-build.mjs --out <new folder>`);
  }
  // Ntasks' own tools do nothing when they are started through a link.
  ntasksRoot = fs.realpathSync(ntasksRoot);
  // A short path: Postgres refuses a socket path over about 100 characters.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'n-pics-')));
  fs.chmodSync(base, 0o700);
  let postgres, miniflare, server;
  const remove = () => {
    postgres?.close();
    postgres = undefined;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  // For an end that skips `close`, such as a second interrupt.
  process.once('exit', remove);
  const close = async () => {
    await Promise.allSettled([server?.close()]);
    await Promise.allSettled([miniflare?.dispose()]);
    process.off('exit', remove);
    remove();
  };
  // Between steps, so nothing still writes in the folder when it goes.
  const step = (line) => { signal?.throwIfAborted(); say(line); };
  shiftClock(shift);
  try {
    step('Building the demo');
    const artifactRoot = path.join(base, 'artifact');
    await buildHostedDemo({ out: artifactRoot });

    step('Starting Postgres and Ntasks');
    const tools = findPostgres();
    postgres = await openOnLoopbackPort(path.join(base, 'pg'), tools);
    const password = randomBytes(32).toString('hex');
    postgres.onDatabase('postgres').run(`ALTER ROLE postgres PASSWORD '${password}';`);
    fs.appendFileSync(path.join(postgres.root, LOOPBACK_HBA),
      ['postgres', ...DEMO_ROLES].map(role => `host all ${role} 127.0.0.1/32 scram-sha-256\n`).join(''));
    execFileSync(tools.pgCtl, ['reload', '-D', path.join(postgres.root, 'data')], { stdio: 'pipe' });

    const story = { seed: 'public-preview', cutoff: new Date(Date.now() - 1000).toISOString(),
      release: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() };
    const scenario = generateDemoScenario(story);
    const provisionRequest = path.join(base, 'ntasks-request.json'), provisionFile = path.join(base, 'ntasks-provision.json');
    fs.writeFileSync(provisionRequest, JSON.stringify(demoNtasksProvisionRequest(scenario)));
    execFileSync(process.execPath, [path.join(ntasksRoot, 'tools/migrate/src/cli.ts'), 'provision', '--from', provisionRequest, '--out', provisionFile], { stdio: 'pipe' });
    const { Miniflare, Log } = v4Miniflare(wrangler);
    miniflare = new Miniflare({ ...onPictureClock(demoNtasksWorker({ bundleRoot: path.join(ntasksRoot, 'dist'),
      authSecret: randomBytes(32).toString('base64url'), workspaceId: scenario.manifest.workspaceId }), shift),
    host: '127.0.0.1', port: 0, cf: false, resourcePersistencePath: path.join(base, 'ntasks'),
    logRequests: false, telemetry: { enabled: false }, log: new Log(0), handleStructuredLogs: () => undefined });
    const ntasksOrigin = (await miniflare.ready).origin;
    await applyDemoNtasksProvision(await miniflare.getD1Database('DB'), JSON.parse(fs.readFileSync(provisionFile, 'utf8')));

    step('Filling the demo with its invented history');
    const stateRoot = path.join(base, 'state'), port = await freePort();
    const { runtimeFile } = await setupHostedDemo({ version: 1, ...story, stateRoot, sourceRoot: ROOT, artifactRoot,
      workerStateRoot: path.join(stateRoot, 'worker'), publicOrigin: ORIGIN, listen: { host: '127.0.0.1', port },
      // Postgres keeps the real time, up to 25 hours after the pictures'.
      serviceExpiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      postgres: { adminUrl: `postgresql://postgres:${password}@127.0.0.1:${postgres.loopbackPort}/noticeos_dev?sslmode=disable` },
      ntasks: { origin: ntasksOrigin, provisionFile, toolRoot: ntasksRoot } });
    signal?.throwIfAborted();
    server = await startHostedDemoServer(readHostedDemoRuntimeFile(runtimeFile), {
      openTasks: async (options, tasks) => openDemoTasks(options, tasks), startActivity: startHostedDemo,
      openWorkers: options => new Miniflare({ ...options, workers: options.workers.map(worker => onPictureClock(worker, shift)),
        log: new Log(0), handleStructuredLogs: () => undefined }) });
    postgres.onDatabase('noticeos_dev').run(jobsOnPictureClock(shift));
    return { port, folder: base, shift, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** One request to the demo, which answers only for its public address. */
function askOnce(port, request) {
  const { pathname, search } = new URL(request.url());
  return new Promise((resolve, reject) => {
    const sent = http.request({ host: '127.0.0.1', port, agent: false, path: pathname + search, method: request.method(),
      headers: { ...request.headers(), host: new URL(ORIGIN).host } }, reply => {
      const parts = [];
      reply.on('data', part => parts.push(part)).once('error', reject)
        .once('end', () => resolve({ status: reply.statusCode, headers: reply.headers, body: Buffer.concat(parts) }));
    });
    sent.once('error', reject);
    sent.end(request.postDataBuffer() ?? undefined);
  });
}
/** The demo closes a connection now and then under a page's first burst of reads; a read is asked again. */
async function askDemo(port, request) {
  for (let left = 2; ; left--) {
    try { return await askOnce(port, request); } catch (error) {
      if (!left || request.method() !== 'GET') throw error;
    }
  }
}

/** A browser whose every request goes to the demo on `port`; anything else is refused. */
export async function openDemoBrowser(port, shift = 0) {
  const { chromium } = createRequire(path.join(ROOT, 'apps/tower/package.json'))('@playwright/test');
  const browser = await chromium.launch({ executablePath: await resolvePlaywrightBrowser() });
  return {
    async page(options) {
      const context = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark', locale: 'en-US', timezoneId: 'UTC', ...options });
      await context.addInitScript(shiftText(shift));
      await context.route('**/*', async route => {
        const request = route.request();
        // The stream of changes never ends, and a picture needs none.
        if (!request.url().startsWith(`${ORIGIN}/`) || request.headers().accept === 'text/event-stream') return route.abort();
        return route.fulfill(await askDemo(port, request));
      });
      return context.newPage();
    },
    close: () => browser.close(),
  };
}

// A page at 1280 pixels wide keeps its text readable at the size the
// documentation draws the picture.
const desk = height => ({ viewport: { width: 1280, height }, deviceScaleFactor: 1.25 });
const DESK = desk(800);
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const TV = { viewport: { width: 1920, height: 1080 } };

/**
 * Every picture by its file name in `docs/images`. `page` is the address in
 * the demo; `part` keeps only that element of it, and `size` takes a page in
 * another window than DESK. `frame` draws the pages it names inside devices,
 * in place of a single page.
 */
export const PICTURES = {
  'tower-devices': { pages: { desk: ['/', DESK], phone: ['/', PHONE] }, frame: devices },
  'wall-tv': { pages: { wall: ['/wall', TV] }, frame: television },
  'tower-tasks': { page: '/tasks' },
  'tower-money': { page: '/financials' },
  'tower-agents': { page: '/agents' },
  'tower-alerts': { page: '/alerts', size: desk(1040) },
  'tower-health': { page: '/health', size: desk(1000) },
  'health-flow': { page: '/health', part: '[data-system-map]' },
  'tower-site': { page: '/assets/weeknightpantry.example', size: desk(1226) },
  'tower-bot-detector': { page: '/assets/weeknightpantry.example/bot-detector', size: desk(1352) },
  'tower-site-health': { page: '/assets/pinwell.example/health', size: desk(910) },
};

const image = (bytes, style) => `<img src="data:image/png;base64,${bytes.toString('base64')}" style="display:block;${style}">`;
const scene = (width, height, body) => ({ width, height, html: `<!doctype html><style>
  body { margin: 0; width: ${width}px; height: ${height}px; position: relative; overflow: hidden; background: #1b1c22; }
  div { position: absolute; box-sizing: border-box; overflow: hidden; }
</style>${body}` });

/** Home in a browser window, with the same page on a phone in front of it. */
function devices({ desk, phone }) {
  return scene(2000, 1250, `
    <div style="left:90px;top:80px;width:1602px;height:1043px;border:1px solid #3a3b44;border-radius:14px;background:#26272e">
      <div style="left:20px;top:14px;width:12px;height:12px;border-radius:6px;background:#4a4b55;box-shadow:20px 0 #4a4b55,40px 0 #4a4b55;overflow:visible"></div>
      <div style="left:0;top:41px;width:1600px;height:1000px">${image(desk, 'width:1600px')}</div>
    </div>
    <div style="right:90px;bottom:60px;width:414px;height:868px;border:12px solid #050506;border-radius:58px;box-shadow:0 0 0 2px #4a4b55,0 30px 80px #000a">
      ${image(phone, 'width:390px')}
    </div>`);
}

/** The Wall on a television. */
function television({ wall }) {
  return scene(2000, 1250, `
    <div style="left:820px;top:1130px;width:360px;height:56px;background:#101116"></div>
    <div style="left:640px;top:1180px;width:720px;height:14px;border-radius:7px;background:#101116"></div>
    <div style="left:60px;top:56px;width:1880px;height:1077px;border:20px solid #050506;border-radius:16px;box-shadow:0 0 0 2px #3a3b44,0 30px 80px #0009">
      ${image(wall, 'width:1840px;height:1035px')}
    </div>`);
}

/** Pages are photographed this many times larger and scaled down after: the
 * browser draws a small icon of a photo grainy at the final size. */
const FINER = 2;
/** Kept around a `part`, so its edge is not the picture's. */
const MARGIN = 14;

/** One page of the demo, once its fonts and figures are in and nothing moves. */
async function photograph(browser, address, options, part) {
  const page = await browser.page({ ...options, deviceScaleFactor: (options.deviceScaleFactor ?? 1) * FINER, reducedMotion: 'reduce' });
  try {
    const reply = await page.goto(address);
    if (!reply?.ok()) throw new Error(`${address} answered ${reply?.status() ?? 'nothing'}`);
    // Some pages read again on a timer, so a page that never falls quiet is
    // photographed too; one still showing its placeholders is not.
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"], [data-slot="skeleton"]'), null, { timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    // A TV has no demo banner, and the banner takes the height of a row.
    if (options === TV) await page.addStyleTag({ content: '[data-demo-viewer] { display: none !important; }' });
    await page.waitForTimeout(500);
    if (!part) return await page.screenshot();
    const { x, y, width, height } = await page.locator(part).boundingBox();
    return await page.screenshot({ fullPage: true, clip: { x: x - MARGIN, y: y - MARGIN, width: width + 2 * MARGIN, height: height + 2 * MARGIN } });
  } finally {
    await page.context().close();
  }
}

/** Takes the named pictures from the demo on `port` and writes them as WebP files in `out`. */
export async function takePictures({ port, shift, out, names = Object.keys(PICTURES), say = () => {}, signal }) {
  const sharp = createRequire(wrangler.resolve('miniflare'))('sharp');
  const browser = await openDemoBrowser(port, shift);
  try {
    // Or the demo's bar reads "Generated 0s ago" in the first one.
    await new Promise(resolve => setTimeout(resolve, 2000));
    for (const name of names) {
      signal?.throwIfAborted();
      const { page, part, size = DESK, pages, frame } = PICTURES[name];
      let picture, scale = 1;
      if (frame) {
        const taken = {};
        for (const [key, [address, options]] of Object.entries(pages)) taken[key] = await photograph(browser, address, options);
        const { width, height, html } = frame(taken);
        const canvas = await browser.page({ viewport: { width, height } });
        await canvas.setContent(html);
        picture = await canvas.screenshot();
        await canvas.context().close();
      } else [picture, scale] = [await photograph(browser, page, size, part), 1 / FINER];
      const file = path.join(out, `${name}.webp`);
      const { width } = await sharp(picture).metadata();
      await sharp(picture).resize({ width: Math.round(width * scale) }).webp({ quality: 84 }).toFile(file);
      say(file);
    }
  } finally {
    await browser.close();
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  const say = line => process.stdout.write(`${line}\n`);
  const stop = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(name, () => {
      // The first ends the current step and cleans up; the second ends at once.
      if (stop.signal.aborted) process.exit(1);
      stop.abort(new Error('Stopped. The demo and its folder are removed.'));
    });
  }
  let demo;
  try {
    const { values } = parseArgs({ options: { ntasks: { type: 'string' }, out: { type: 'string', default: path.join(ROOT, 'docs/images') }, only: { type: 'string' } }, strict: true });
    if (!values.ntasks) throw new Error('usage: docs-pictures.mjs --ntasks <built Ntasks> [--out <folder>] [--only <name,name>]');
    const names = values.only?.split(',') ?? Object.keys(PICTURES);
    const unknown = names.filter(name => !Object.hasOwn(PICTURES, name));
    if (unknown.length) throw new Error(`No picture named ${unknown.join(', ')}. The names: ${Object.keys(PICTURES).join(', ')}`);
    const out = path.resolve(values.out);
    fs.mkdirSync(out, { recursive: true });
    demo = await startPictureDemo({ ntasksRoot: path.resolve(values.ntasks), say, signal: stop.signal });
    await takePictures({ port: demo.port, shift: demo.shift, out, names, say, signal: stop.signal });
  } catch (error) {
    // An interrupt can also show as the step it broke.
    process.stderr.write(`${(stop.signal.aborted ? stop.signal.reason : error).message}\n`);
    process.exitCode = 1;
  } finally {
    await demo?.close();
  }
}
