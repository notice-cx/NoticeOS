import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';

import { MANAGED_START_PORTS } from './start-ports.mjs';
import {
  assertThrowawayPort,
  main,
  parseArgs,
  resolvePlaywrightBrowser,
  resolveTarget,
  validateThrowawayOrigin,
} from './tower-verify.mjs';

function captureStream() {
  let text = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      text += chunk.toString('utf8');
      callback();
    },
  });
  return { stream, text: () => text };
}

async function withFixtureServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

test('accepts relative routes and matching throwaway Tower origins', () => {
  assert.equal(
    resolveTarget(parseArgs(['/']), { spawnedPort: 6100 }).targetUrl,
    'http://127.0.0.1:6100/',
  );
  assert.equal(
    resolveTarget(parseArgs(['/assets']), { spawnedPort: 6100 }).targetUrl,
    'http://127.0.0.1:6100/assets',
  );
  assert.equal(
    resolveTarget(parseArgs(['wall?mode=focus']), { spawnedPort: 6100 }).targetUrl,
    'http://127.0.0.1:6100/wall?mode=focus',
  );
  assert.equal(
    resolveTarget(parseArgs(['--port', '6100', 'http://127.0.0.1:6100/assets'])).targetUrl,
    'http://127.0.0.1:6100/assets',
  );
  const reused = resolveTarget(parseArgs(['--url', 'http://127.0.0.1:6200', '/wall']));
  assert.equal(reused.targetUrl, 'http://127.0.0.1:6200/wall');
  assert.equal(reused.reuseRunning, true);
  assert.equal(
    resolveTarget(parseArgs(['--url', 'http://127.0.0.1:6200/assets'])).targetUrl,
    'http://127.0.0.1:6200/assets',
  );
});

test('refuses external URLs, non-HTTP schemes, and origin mismatches', () => {
  for (const address of [
    'https://example.com/',
    'http://example.com/assets',
    'http://example.com:6100/assets',
    '//example.com/assets',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'http://127.0.0.1:6100/assets',
  ]) {
    assert.throws(
      () => resolveTarget(parseArgs([address]), { spawnedPort: 6200 }),
      /refusing/iu,
      address,
    );
  }

  assert.throws(
    () => validateThrowawayOrigin('https://example.com:6100'),
    /non-HTTP/iu,
  );
  assert.throws(
    () => validateThrowawayOrigin('http://example.com:6100'),
    /external host/iu,
  );
  assert.throws(
    () => validateThrowawayOrigin('http://127.0.0.1'),
    /explicit throwaway port/iu,
  );
  assert.throws(
    () => resolveTarget(parseArgs(['--url', 'http://127.0.0.1:6200', 'http://127.0.0.1:6300/'])),
    /does not match throwaway Tower/iu,
  );
  assert.throws(
    () => resolveTarget(parseArgs(['--url', 'http://127.0.0.1:6200', '--port', '6300', '/'])),
    /does not match --url/iu,
  );
});

test('refuses managed NoticeOS stack ports and colliding blocks', () => {
  for (const managedPort of MANAGED_START_PORTS) {
    assert.throws(() => assertThrowawayPort(managedPort), /MANAGED_START_PORTS/u);
    assert.throws(() => assertThrowawayPort(managedPort - 1), /MANAGED_START_PORTS/u);
    assert.throws(() => assertThrowawayPort(managedPort - 2), /MANAGED_START_PORTS/u);
    assert.throws(
      () => resolveTarget(parseArgs(['--port', String(managedPort), '/'])),
      /MANAGED_START_PORTS/u,
    );
    assert.throws(
      () => resolveTarget(parseArgs(['--url', `http://127.0.0.1:${managedPort}`, '/'])),
      /MANAGED_START_PORTS/u,
    );
    assert.throws(
      () => resolveTarget(parseArgs([`http://127.0.0.1:${managedPort}/`]), { spawnedPort: 6100 }),
      /NoticeOS stack port/u,
    );
  }
});

test('main refuses invalid targets before starting Tower or looking up a browser', async () => {
  let started = false;
  let lookedUp = false;
  const stdout = captureStream();
  const stderr = captureStream();

  const code = await main(['https://example.com/'], {
    allocatePorts: async () => {
      throw new Error('should not allocate ports');
    },
    resolveBrowser: async () => {
      lookedUp = true;
      return '/bin/false';
    },
    startTower: async () => {
      started = true;
      return { stop: async () => {} };
    },
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(code, 1);
  assert.equal(started, false);
  assert.equal(lookedUp, false);
  assert.match(stderr.text(), /refusing/iu);
});

test('main starts and always stops throwaway Tower on both success and failure', async () => {
  let stopCalls = 0;
  const stdout = captureStream();
  const stderr = captureStream();

  const okCode = await main(['/assets'], {
    allocatePorts: async () => 6400,
    resolveBrowser: async () => '/fake/chromium',
    startTower: async ({ port }) => {
      assert.equal(port, 6400);
      return {
        origin: 'http://127.0.0.1:6400',
        port,
        stop: async () => {
          stopCalls += 1;
        },
      };
    },
    verify: async (targetUrl, { screenshotDir }) => {
      assert.equal(targetUrl, 'http://127.0.0.1:6400/assets');
      assert.ok(existsSync(screenshotDir));
      const desktop = path.join(screenshotDir, 'desktop-1440x900.png');
      const phone = path.join(screenshotDir, 'phone-390x844.png');
      return {
        screenshots: [
          { viewport: 'desktop', width: 1440, height: 900, path: desktop },
          { viewport: 'phone', width: 390, height: 844, path: phone },
        ],
        failures: [],
      };
    },
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(okCode, 0);
  assert.equal(stopCalls, 1);
  assert.match(stdout.text(), /desktop: .*desktop-1440x900\.png/u);
  assert.match(stdout.text(), /phone: .*phone-390x844\.png/u);

  const printedDirs = stdout
    .text()
    .trim()
    .split('\n')
    .map((line) => path.dirname(line.split(': ').slice(1).join(': ')));
  for (const dir of new Set(printedDirs)) rmSync(dir, { recursive: true, force: true });

  let failStopCalls = 0;
  const failOut = captureStream();
  const failErr = captureStream();
  const failCode = await main(['/'], {
    allocatePorts: async () => 6410,
    resolveBrowser: async () => '/fake/chromium',
    startTower: async () => ({
      origin: 'http://127.0.0.1:6410',
      port: 6410,
      stop: async () => {
        failStopCalls += 1;
      },
    }),
    verify: async () => {
      throw new Error('simulated browser crash');
    },
    stdout: failOut.stream,
    stderr: failErr.stream,
  });

  assert.equal(failCode, 1);
  assert.equal(failStopCalls, 1);
  assert.match(failErr.text(), /simulated browser crash/u);
});

const browserPath = await resolvePlaywrightBrowser().catch(() => null);

test('browser: clean page exits 0 and writes desktop and phone PNG screenshots', { skip: !browserPath, timeout: 30_000 }, async (t) => {
  const origin = await withFixtureServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="root"><main><h1>Home</h1><p>Healthy page</p></main></div></body></html>');
  });
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await main(['--url', origin, '/'], {
    resolveBrowser: async () => browserPath,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });

  assert.equal(code, 0, stderr.text());
  const lines = stdout.text().trim().split('\n');
  assert.equal(lines.length, 2);
  const paths = lines.map((line) => line.split(': ').slice(1).join(': '));
  t.after(() => {
    for (const dir of new Set(paths.map((file) => path.dirname(file)))) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const shot of paths) {
    assert.ok(existsSync(shot), `screenshot missing: ${shot}`);
    const bytes = readFileSync(shot);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'valid PNG signature');
  }
});

test('browser: exits non-zero when a page logs console.error', { skip: !browserPath, timeout: 30_000 }, async (t) => {
  const origin = await withFixtureServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><div id="root"><main><h1>Broken</h1></main></div><script>console.error("console boom");</script></body></html>');
  });
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await main(['--url', origin, '/'], {
    resolveBrowser: async () => browserPath,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  t.after(() => {
    for (const line of stdout.text().trim().split('\n').filter(Boolean)) {
      rmSync(path.dirname(line.split(': ').slice(1).join(': ')), { recursive: true, force: true });
    }
  });

  assert.equal(code, 1);
  assert.match(stderr.text(), /console\.error: console boom/u);
});

test('browser: exits non-zero on uncaught pageerror, HTTP >= 400, and route render failure', { skip: !browserPath, timeout: 30_000 }, async (t) => {
  const origin = await withFixtureServer(t, (req, res) => {
    if (req.url === '/pageerror') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"><main><h1>Err</h1></main></div><script>throw new Error("uncaught boom");</script></body></html>');
      return;
    }
    if (req.url === '/bad-api') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"><main><h1>Fetch</h1></main></div><script>fetch("/api/missing");</script></body></html>');
      return;
    }
    if (req.url === '/render-fail') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><div id="root"><div role="alert" data-route-error="desk">This page ran into an error</div></div></body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  const cleanupShots = (out) => {
    for (const line of out.trim().split('\n').filter(Boolean)) {
      rmSync(path.dirname(line.split(': ').slice(1).join(': ')), { recursive: true, force: true });
    }
  };

  for (const [route, pattern] of [
    ['/pageerror', /pageerror:.*uncaught boom/u],
    ['/bad-api', /HTTP 404/u],
    ['/render-fail', /render failure: route error rendered/u],
  ]) {
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(['--url', origin, route], {
      resolveBrowser: async () => browserPath,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    cleanupShots(stdout.text());
    assert.equal(code, 1, `${route} should fail`);
    assert.match(stderr.text(), pattern, `${route} stderr`);
  }
});
