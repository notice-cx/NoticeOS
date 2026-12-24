#!/usr/bin/env node
// Open one Tower page on a throwaway server at desktop and phone sizes, fail on errors, and save two screenshots.
//
//   pnpm tower:verify <address>
//   pnpm tower:verify -- --port <n> <address>
//   pnpm tower:verify -- --url <throwaway-origin> <address>
//   pnpm tower:verify -- --chrome <path> <address>
//
// Starts a disposable throwaway Tower (`scripts/start.mjs`) in a temporary
// directory and seeds it with invented demo data (`scripts/db-seed.mjs`),
// unless `--url` names an already-running throwaway Tower. Refuses external
// URLs and the NoticeOS stack's own ports (`MANAGED_START_PORTS`). Opens the
// target at desktop (1440x900) and phone (390x844) in Playwright Chromium,
// fails non-zero on console errors, uncaught page errors, failed requests,
// HTTP >= 400 responses, or render failures, and writes one PNG screenshot per
// viewport to a temporary directory.

import { execFile, spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { JOURNEY_BROWSERS } from '../apps/tower/e2e/journey-browsers.mjs';
import { invokedDirectly } from './invoked-directly.mjs';
import { MANAGED_START_PORTS } from './start-ports.mjs';

const execFileAsync = promisify(execFile);
const requireTower = createRequire(new URL('../apps/tower/package.json', import.meta.url));

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const USAGE = 'pnpm tower:verify [--port <n> | --url <throwaway-origin>] [--chrome <path>] <address>';

export const VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false }),
  Object.freeze({ name: 'phone', width: 390, height: 844, isMobile: true, hasTouch: true }),
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SYNTHETIC_IMAGE_TLDS = ['.example', '.test', '.invalid'];
const SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const READY_TIMEOUT_MS = 120_000;
const RENDER_TIMEOUT_MS = 25_000;
const SETTLE_POLL_MS = 250;
const STOP_TIMEOUT_MS = 15_000;

/** Parse CLI arguments for `pnpm tower:verify`. */
export function parseArgs(argv) {
  const opts = {
    address: null,
    port: null,
    url: null,
    chrome: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--port') {
      const raw = argv[++i];
      if (!raw) throw new Error(`--port requires a number. ${USAGE}`);
      opts.port = Number(raw);
      continue;
    }
    if (arg === '--url') {
      const raw = argv[++i];
      if (!raw) throw new Error(`--url requires an origin. ${USAGE}`);
      opts.url = raw;
      continue;
    }
    if (arg === '--chrome') {
      const raw = argv[++i];
      if (!raw) throw new Error(`--chrome requires a browser path. ${USAGE}`);
      opts.chrome = raw;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}. ${USAGE}`);
    }
    if (opts.address !== null) {
      throw new Error(`unexpected extra argument ${arg}. ${USAGE}`);
    }
    opts.address = arg;
  }
  return opts;
}

/** Check whether `port` is a valid throwaway Tower port outside `MANAGED_START_PORTS`. */
export function assertThrowawayPort(port, { span = 3 } = {}) {
  const maxPort = 65536 - span;
  if (!Number.isInteger(port) || port < 1024 || port > maxPort) {
    throw new Error(`--port must be an integer from 1024 to ${maxPort}, not ${port}.`);
  }
  for (let offset = 0; offset < span; offset++) {
    const candidate = port + offset;
    if (MANAGED_START_PORTS.includes(candidate)) {
      throw new Error(`port ${candidate} belongs to the NoticeOS stack (MANAGED_START_PORTS); choose another port.`);
    }
  }
  return port;
}

/** Parse and validate `--url` as a loopback HTTP throwaway Tower origin. */
export function validateThrowawayOrigin(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`invalid --url ${rawUrl}: expected a loopback http:// URL.`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`refusing non-HTTP URL ${rawUrl}; only loopback http:// throwaway Tower origins are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`refusing URL with credentials: ${rawUrl}.`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`refusing external host ${parsed.hostname}; only a running throwaway Tower on loopback is allowed.`);
  }
  if (!parsed.port) {
    throw new Error(`--url ${rawUrl} must name an explicit throwaway port.`);
  }
  const port = Number(parsed.port);
  assertThrowawayPort(port);
  return {
    origin: parsed.origin,
    port,
    defaultPath: `${parsed.pathname}${parsed.search}${parsed.hash}` || '/',
  };
}

/** Resolve the target URL and validate that it stays strictly inside the throwaway Tower origin. */
export function resolveTarget(opts, { spawnedPort = null } = {}) {
  let baseOrigin = null;
  let port = null;
  let defaultPath = '/';

  if (opts.url !== null) {
    const running = validateThrowawayOrigin(opts.url);
    baseOrigin = running.origin;
    port = running.port;
    defaultPath = running.defaultPath;
    if (opts.port !== null && opts.port !== port) {
      throw new Error(`--port ${opts.port} does not match --url origin port ${port}.`);
    }
  } else if (opts.port !== null) {
    port = assertThrowawayPort(opts.port);
    baseOrigin = `http://127.0.0.1:${port}`;
  } else if (spawnedPort !== null) {
    port = assertThrowawayPort(spawnedPort);
    baseOrigin = `http://127.0.0.1:${port}`;
  }

  const rawAddress = opts.address ?? (opts.url !== null ? defaultPath : null);
  if (rawAddress === null || rawAddress.trim() === '') {
    throw new Error(`an address is required. ${USAGE}`);
  }
  const trimmed = rawAddress.trim();

  if (trimmed.startsWith('//')) {
    throw new Error(`refusing address outside the throwaway Tower: ${trimmed}`);
  }

  const placeholderOrigin = baseOrigin ?? 'http://127.0.0.1:4747';
  let target;
  if (SCHEME_PREFIX.test(trimmed)) {
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`invalid address: ${trimmed}`);
    }
    if (parsed.protocol !== 'http:') {
      throw new Error(`refusing non-HTTP address outside the throwaway Tower: ${trimmed}`);
    }
    const addrPort = parsed.port ? Number(parsed.port) : null;
    if (addrPort !== null && MANAGED_START_PORTS.includes(addrPort)) {
      throw new Error(`refusing NoticeOS stack port ${addrPort}: ${trimmed}`);
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error(`refusing external URL outside the throwaway Tower: ${trimmed}`);
    }
    if (!baseOrigin) {
      throw new Error(`refusing URL ${trimmed} without matching --url or --port.`);
    }
    if (parsed.origin !== baseOrigin) {
      throw new Error(
        `refusing address ${trimmed}: origin ${parsed.origin} does not match throwaway Tower ${baseOrigin}.`,
      );
    }
    target = parsed;
  } else {
    const relative = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    target = new URL(relative, placeholderOrigin);
    if (target.origin !== placeholderOrigin) {
      throw new Error(`refusing address outside the throwaway Tower: ${trimmed}`);
    }
  }

  return {
    targetUrl: baseOrigin ? target.toString() : null,
    origin: baseOrigin,
    port,
    reuseRunning: opts.url !== null,
  };
}

function canListen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

function reserveEphemeralPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Find three consecutive free loopback ports (Tower, ingest door, Postgres) outside `MANAGED_START_PORTS`. */
export async function findFreePortBlock() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const base = await reserveEphemeralPort();
    if (base < 1024 || base > 65533) continue;
    if ([0, 1, 2].some((offset) => MANAGED_START_PORTS.includes(base + offset))) continue;
    const checks = await Promise.all([canListen(base), canListen(base + 1), canListen(base + 2)]);
    if (checks.every(Boolean)) return base;
  }
  throw new Error('could not allocate three consecutive free loopback ports for the throwaway Tower.');
}

async function isExecutable(file) {
  if (!file || !path.isAbsolute(file)) return false;
  try {
    await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function lookupChromiumPath(browsersPath) {
  const entry = requireTower.resolve('@playwright/test');
  const env = { ...process.env };
  if (browsersPath) env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  else delete env.PLAYWRIGHT_BROWSERS_PATH;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['-e', 'process.stdout.write(require(process.argv[1]).chromium.executablePath())', entry],
    { env, timeout: 10_000, maxBuffer: 16_384 },
  );
  return stdout.trim();
}

/** Resolve the Playwright Chromium executable, checking `--chrome`, `PLAYWRIGHT_BROWSERS_PATH`, `JOURNEY_BROWSERS`, and Playwright's default cache. */
export async function resolvePlaywrightBrowser(override = null, { env = process.env, lookup = lookupChromiumPath } = {}) {
  if (override) {
    const resolved = path.resolve(override);
    if (await isExecutable(resolved)) return resolved;
    throw new Error(`--chrome binary is not executable: ${resolved}`);
  }
  const explicitCache = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const candidates = explicitCache ? [explicitCache] : [JOURNEY_BROWSERS, undefined];
  for (const cache of candidates) {
    try {
      const binary = await lookup(cache);
      if (await isExecutable(binary)) return binary;
    } catch {
      // try next cache
    }
  }
  throw new Error(
    'The testing browser is missing. Run pnpm --filter @noticeos/tower run journey:install once, or provide --chrome PATH.',
  );
}

async function runSeedScript({ dir, root = REPO_ROOT } = {}) {
  const seedScript = path.join(root, 'scripts', 'db-seed.mjs');
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [seedScript, '--dir', dir], {
      cwd: root,
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
    });
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    return 0;
  } catch (error) {
    if (error?.stdout) process.stdout.write(error.stdout);
    if (error?.stderr) process.stderr.write(error.stderr);
    return typeof error?.code === 'number' ? error.code : 1;
  }
}

/** A refusal another port would get past; callers that pick their own port read the code. */
const portTaken = (message) => Object.assign(new Error(message), { code: 'EADDRINUSE' });

/** How the start, its servers and its database say a port was taken once the start was under way. */
const PORT_TAKEN = /\bport \d+ is (?:already )?in use\b|address already in use/iu;

/** Start a disposable throwaway Tower in a fresh temp directory and seed it with demo data. */
export async function startThrowawayTower({
  port,
  root = REPO_ROOT,
  seed = runSeedScript,
  readyTimeoutMs = READY_TIMEOUT_MS,
} = {}) {
  for (const candidate of [port, port + 1, port + 2]) {
    if (!(await canListen(candidate))) {
      throw portTaken(`port ${candidate} is already in use; stop what holds it or choose another with --port.`);
    }
  }

  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-tower-verify-runtime-'));
  let child = null;
  let output = '';
  let stopped = false;

  const exited = new Promise((resolve) => {
    const startScript = path.join(root, 'scripts', 'start.mjs');
    child = spawn(process.execPath, [startScript, '--dir', runtimeDir, '--port', String(port), '--no-open'], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WRANGLER_LOG_PATH: path.join(runtimeDir, 'wrangler-logs'),
        CI: '1',
        WRANGLER_SEND_METRICS: 'false',
      },
    });
    const append = (chunk) => {
      output = (output + chunk.toString('utf8')).slice(-65_536);
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (err) => {
      append(`\nspawn error: ${err.message}\n`);
      resolve({ code: 127, signal: null });
    });
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // already exited
        }
        const retired = await Promise.race([
          exited.then(() => true),
          // Unreferenced: a Tower that stopped at once leaves no wait behind.
          new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS, false).unref()),
        ]);
        if (!retired) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // process group already gone
          }
          try {
            child.kill('SIGKILL');
          } catch {
            // child already gone
          }
          await Promise.race([
            exited.then(() => true),
            new Promise((resolve) => setTimeout(resolve, 2_000, false)),
          ]);
        }
      }
    } finally {
      await fs.rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish(new Error(`throwaway Tower did not become ready within ${Math.round(readyTimeoutMs / 1000)}s.\n${output.trim()}`));
      }, readyTimeoutMs);
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onData);
        if (error) reject(error);
        else resolve();
      };
      const onData = () => {
        if (output.includes('NoticeOS is running:')) finish(null);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      void exited.then(({ code, signal }) => {
        const message = `throwaway Tower exited before readiness (code=${code}, signal=${signal}):\n${output.trim()}`;
        finish(PORT_TAKEN.test(output) ? portTaken(message) : new Error(message));
      });
      onData();
    });

    const seedCode = await seed({ dir: runtimeDir, root });
    if (seedCode !== 0) {
      throw new Error('seeding demo data into the throwaway Tower failed.');
    }

    return {
      origin: `http://127.0.0.1:${port}`,
      port,
      runtimeDir,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function waitForPageRender(page, { timeoutMs = RENDER_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;

  while (Date.now() < deadline) {
    lastState = await page.evaluate(() => {
      const root = document.getElementById('root');
      const splash = document.getElementById('boot-splash');
      const splashVisible = Boolean(splash && getComputedStyle(splash).opacity !== '0');
      const routeLoading = document.querySelector('[data-route-loading]');
      const routeError = document.querySelector('[data-route-error]');
      const loadFailure = document.querySelector('[data-route-load-failure]');
      const bodyText = (document.body?.innerText ?? '').trim();
      const visualCount = document.querySelectorAll('svg, canvas, img, main').length;
      const rootReady = !root || root.children.length > 0;
      const hasContent = bodyText.length > 0 || visualCount > 0;
      return {
        readyState: document.readyState,
        hasRoot: Boolean(root),
        rootChildren: root ? root.children.length : null,
        splashVisible,
        loading: Boolean(routeLoading),
        routeError: routeError ? (routeError.textContent ?? '').trim() : null,
        loadFailure: loadFailure ? (loadFailure.textContent ?? '').trim() : null,
        hasContent,
        ready: document.readyState === 'complete' && rootReady && !splashVisible && !routeLoading && hasContent,
        elementCount: document.querySelectorAll('*').length,
        textLength: bodyText.length,
      };
    });

    if (lastState.routeError) return `route error rendered: ${lastState.routeError}`;
    if (lastState.loadFailure) return `route load failure rendered: ${lastState.loadFailure}`;
    if (lastState.ready) break;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }

  if (!lastState?.ready) {
    if (lastState?.splashVisible) return 'boot splash did not dismiss';
    if (lastState?.loading) return 'route stayed in loading state';
    if (lastState?.hasRoot && lastState.rootChildren === 0) return '#root rendered empty';
    return 'page did not finish rendering visible content';
  }

  let previous = `${lastState.elementCount}:${lastState.textLength}`;
  let stable = 0;
  const settleDeadline = Math.min(deadline, Date.now() + 3_000);
  while (Date.now() < settleDeadline) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
    const current = await page.evaluate(() => {
      const routeError = document.querySelector('[data-route-error]');
      const loadFailure = document.querySelector('[data-route-load-failure]');
      const bodyText = (document.body?.innerText ?? '').trim();
      return {
        routeError: routeError ? (routeError.textContent ?? '').trim() : null,
        loadFailure: loadFailure ? (loadFailure.textContent ?? '').trim() : null,
        fingerprint: `${document.querySelectorAll('*').length}:${bodyText.length}`,
        unavailable: bodyText.includes('Workspace unavailable'),
      };
    });
    if (current.routeError) return `route error rendered: ${current.routeError}`;
    if (current.loadFailure) return `route load failure rendered: ${current.loadFailure}`;
    if (current.unavailable) return 'workspace unavailable rendered';
    if (current.fingerprint === previous) {
      stable += 1;
      if (stable >= 2) break;
    } else {
      stable = 0;
      previous = current.fingerprint;
    }
  }

  return null;
}

function isSyntheticAssetImage(request) {
  if (request.resourceType() !== 'image') return false;
  try {
    const host = new URL(request.url()).hostname.toLowerCase();
    return SYNTHETIC_IMAGE_TLDS.some((tld) => host.endsWith(tld));
  } catch {
    return false;
  }
}

/** Open `targetUrl` at desktop and phone viewports in Playwright Chromium, check for errors, and save PNG screenshots. */
export async function verifyTarget(targetUrl, { executablePath, screenshotDir, renderTimeoutMs = RENDER_TIMEOUT_MS } = {}) {
  const { chromium } = requireTower('@playwright/test');
  const browser = await chromium.launch({ headless: true, executablePath });
  const screenshots = [];
  const failures = [];

  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.isMobile,
        hasTouch: vp.hasTouch,
        deviceScaleFactor: 1,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      });
      // Seeded demo assets use RFC 2606 synthetic domains (.example); fulfill their
      // favicon image probes with an empty 200 image response so PropertyFavicon
      // falls back to its initial tile without DNS console errors.
      await context.route('**/*', (route) => {
        if (isSyntheticAssetImage(route.request())) {
          return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.alloc(0) });
        }
        return route.continue();
      });
      const page = await context.newPage();
      const vpErrors = [];
      const pendingChecks = [];
      let closing = false;

      page.on('console', (msg) => {
        if (msg.type() === 'error') vpErrors.push(`console.error: ${msg.text()}`);
      });
      page.on('pageerror', (error) => {
        vpErrors.push(`pageerror: ${error.message || String(error)}`);
      });
      page.on('requestfailed', (request) => {
        if (closing) return;
        const errorText = request.failure()?.errorText ?? 'failed';
        if (errorText === 'net::ERR_ABORTED') {
          // App-release checks and SSE streams cancel the response body after
          // receiving HTTP 200; only report aborts that never got a valid response.
          pendingChecks.push(
            request.response().then(
              (res) => {
                if (!res || res.status() >= 400) {
                  vpErrors.push(`requestfailed: ${request.method()} ${request.url()} (${errorText})`);
                }
              },
              () => {
                vpErrors.push(`requestfailed: ${request.method()} ${request.url()} (${errorText})`);
              },
            ),
          );
          return;
        }
        vpErrors.push(`requestfailed: ${request.method()} ${request.url()} (${errorText})`);
      });
      page.on('response', (response) => {
        if (closing) return;
        if (response.status() >= 400) {
          vpErrors.push(`HTTP ${response.status()}: ${response.request().method()} ${response.url()}`);
        }
      });

      try {
        const response = await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: renderTimeoutMs });
        if (!response) {
          vpErrors.push(`navigation returned no response for ${targetUrl}`);
        }
        const renderFailure = await waitForPageRender(page, { timeoutMs: renderTimeoutMs });
        if (renderFailure) {
          vpErrors.push(`render failure: ${renderFailure}`);
        }
        await Promise.all(pendingChecks);
        const shotPath = path.join(screenshotDir, `${vp.name}-${vp.width}x${vp.height}.png`);
        await page.screenshot({ path: shotPath, fullPage: true });
        screenshots.push({ viewport: vp.name, width: vp.width, height: vp.height, path: shotPath });
      } catch (error) {
        vpErrors.push(error instanceof Error ? error.message : String(error));
      } finally {
        closing = true;
        await context.close().catch(() => {});
      }

      if (vpErrors.length > 0) {
        for (const msg of vpErrors) {
          failures.push(`[${vp.name} ${vp.width}x${vp.height}] ${msg}`);
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return { screenshots, failures };
}

export async function main(
  argv = process.argv.slice(2),
  {
    resolveBrowser = resolvePlaywrightBrowser,
    startTower = startThrowawayTower,
    allocatePorts = findFreePortBlock,
    verify = verifyTarget,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    stderr.write(`tower:verify: ${error.message}\n`);
    return 1;
  }
  if (opts.help) {
    stdout.write(`usage: ${USAGE}\n`);
    return 0;
  }

  let resolved;
  let tower = null;
  let screenshotDir = null;
  let keptScreenshots = false;

  const onSignal = (signal) => {
    stderr.write(`tower:verify: interrupted by ${signal}\n`);
    void (async () => {
      await tower?.stop().catch(() => {});
      if (!keptScreenshots && screenshotDir) {
        await fs.rm(screenshotDir, { recursive: true, force: true }).catch(() => {});
      }
      process.exit(signal === 'SIGINT' ? 130 : 143);
    })();
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    // Validate address, origin, and port before allocating ports or looking up a browser.
    resolveTarget(opts);
    const freePort = opts.url === null && opts.port === null ? await allocatePorts() : null;
    resolved = resolveTarget(opts, { spawnedPort: freePort });
    const executablePath = await resolveBrowser(opts.chrome);

    if (!resolved.reuseRunning) {
      tower = await startTower({ port: resolved.port });
    }

    screenshotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'noticeos-tower-verify-'));
    const { screenshots, failures } = await verify(resolved.targetUrl, {
      executablePath,
      screenshotDir,
    });

    if (screenshots.length > 0) {
      keptScreenshots = true;
      for (const shot of screenshots) {
        stdout.write(`${shot.viewport}: ${shot.path}\n`);
      }
    }

    if (failures.length > 0) {
      for (const failure of failures) {
        stderr.write(`tower:verify: ${failure}\n`);
      }
      return 1;
    }

    return 0;
  } catch (error) {
    stderr.write(`tower:verify: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await tower?.stop().catch(() => {});
    if (!keptScreenshots && screenshotDir) {
      await fs.rm(screenshotDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (invokedDirectly(process.argv[1], import.meta.url)) {
  process.exitCode = await main();
}
