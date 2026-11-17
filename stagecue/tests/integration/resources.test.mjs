import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createServer, root } from '../../server.mjs';
import { publicFiles, legacyAliases } from '../../server/static.mjs';
import { assets } from '../../shared/runtime/assets.mjs';

// This checks the served dependency graph, not real browser inference or device input.
function moduleImports(source) {
  return [
    ...source.matchAll(/\b(?:import|export)\s+(?:[^;]*?\s+from\s*)?['"]([^'"]+)['"]/g),
    ...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((match) => match[1]);
}

async function withServer(run) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('both pages, compatibility URLs, module graphs, and model assets remain reachable', async () => {
  await withServer(async (base) => {
    const queue = [
      '/',
      '/index.html',
      '/repair.html',
      '/rehearsal/index.html',
      '/recording/browser/index.html',
      '/diagnostics.html',
      '/diagnostics/index.html',
      ...Object.keys(legacyAliases).map((name) => `/${name}`),
      ...[...publicFiles].map((name) => `/${name}`),
      assets.speechWorker,
      assets.audioWorklet,
    ];
    const visited = new Set();
    while (queue.length) {
      const url = new URL(queue.shift(), base).href;
      if (visited.has(url)) continue;
      visited.add(url);
      const vendorAsset = new URL(url).pathname.startsWith('/vendor/');
      const response = await fetch(url, { method: vendorAsset ? 'HEAD' : 'GET' });
      assert.equal(response.status, 200, `Public resource failed: ${url}`);
      if (vendorAsset) continue;
      const source = await response.text();
      const type = response.headers.get('content-type');
      if (type.startsWith('text/html')) {
        assert.match(source, /StageCue/, url);
        for (const match of source.matchAll(
          /<(?:script|link)\b[^>]*\b(?:src|href)=["']([^"']+)["']/g,
        )) {
          queue.push(new URL(match[1], response.url).href);
        }
      } else if (type.startsWith('text/javascript')) {
        for (const specifier of moduleImports(source)) {
          assert.ok(
            specifier.startsWith('.') || specifier.startsWith('/'),
            `Unexpected browser bare import: ${specifier}`,
          );
          queue.push(new URL(specifier, response.url).href);
        }
      } else if (type.startsWith('text/css')) {
        for (const match of source.matchAll(/@import\s+(?:url\()?['"]([^'"]+)['"]/g)) {
          queue.push(new URL(match[1], response.url).href);
        }
      }
    }

    // HEAD avoids downloading weights; assets remain in the single existing models/vendor roots.
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'asset-manifest.json'), 'utf8'));
    for (const { file } of manifest.files) {
      const response = await fetch(`${base}/${file}`, { method: 'HEAD' });
      assert.equal(response.status, 200, `Manifest resource failed: ${file}`);
      assert.ok(Number(response.headers.get('content-length')) > 0, file);
    }
  });
});

test('module migration does not expose server code, Python tools, tests, private media, or traversal paths', async () => {
  await withServer(async (_base, port) => {
    for (const target of [
      '/server.mjs',
      '/server/static.mjs',
      '/server/paths.mjs',
      '/recording/server/api.mjs',
      '/recording/server/jobs.mjs',
      '/recording/server/cloud.mjs',
      '/recording/processors/repair.py',
      '/recording/processors/cloud.py',
      '/recording/processors/media.py',
      '/rehearsal/server/speech.mjs',
      '/rehearsal/asr/engine.py',
      '/rehearsal/asr/service.py',
      '/rehearsal/asr/setup_models.py',
      '/tools/setup_models.py',
      '/setup_models.py',
      '/tests/shared/core.test.mjs',
      '/.local-media/source.bin',
      '/local-speech-config.json',
      '/asset-manifest.json',
      '/.env',
      '/constructor',
      '/__proto__',
      '/toString',
      '/..%2fREADME.md',
      '/shared/%2e%2e%2f%2e%2e%2fREADME.md',
      '/models/%2e%2e%2fserver.mjs',
    ]) {
      // Send the raw path so URL normalization cannot remove traversal cases before the server sees them.
      const status = await new Promise((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path: target }, (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        });
        request.on('error', reject);
      });
      assert.equal(status, 404, `Private route exposed: ${target}`);
    }
  });
});

function sourceFiles(folder) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(folder, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : file.endsWith('.mjs') ? [file] : [];
  });
}

test('feature modules and shared utilities retain one-way dependency boundaries', () => {
  for (const [folder, forbidden] of [
    ['rehearsal', ['recording', 'legacy']],
    ['recording', ['rehearsal', 'legacy']],
    ['shared', ['rehearsal', 'recording', 'legacy']],
  ]) {
    for (const file of sourceFiles(path.join(root, folder))) {
      for (const specifier of moduleImports(fs.readFileSync(file, 'utf8'))) {
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) continue;
        const target = specifier.startsWith('/')
          ? path.join(root, specifier.slice(1))
          : path.resolve(path.dirname(file), specifier);
        const owner = path.relative(root, target).split(path.sep)[0];
        assert.equal(
          forbidden.includes(owner),
          false,
          `${path.relative(root, file)} depends on ${specifier}`,
        );
      }
    }
  }
  for (const file of ['cloud.py', 'media.py']) {
    const source = fs.readFileSync(path.join(root, 'recording', 'processors', file), 'utf8');
    assert.doesNotMatch(
      source,
      /^\s*(?:from\s+[.\w]*repair(?:_processor)?\b|import\s+repair(?:_processor)?\b)/m,
      file,
    );
  }
});
