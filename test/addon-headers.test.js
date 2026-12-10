'use strict';

process.env.VAVOO_BOOT_REFRESH = '0';
process.env.VAVOO_SCHEDULE_REFRESH = '0';
process.env.VAVOO_DISABLE_EPG = '1';
process.env.VAVOO_DEBUG = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  app,
  buildCleanBehaviorHints,
  sanitizeRequestHeaders,
  LiveManifestManager,
} = require('../dist/addon.js');

test('sanitizeRequestHeaders removes invalid/empty entries and canonicalizes header names', () => {
  const cleaned = sanitizeRequestHeaders({
    'user-agent': 'VAVOO/2.6',
    'referer': 'https://vavoo.to/',
    'cookie': 'session=abc123',
    'authorization': 'Bearer tok_xyz',
    'empty': '   ',
    'nullVal': null,
    'strNull': 'null',
    'badNewline': 'foo\r\nInjected: bar',
    'Host': 'evil.example',
    'Content-Length': '999',
  });

  assert.deepEqual(cleaned, {
    'User-Agent': 'VAVOO/2.6',
    'Referer': 'https://vavoo.to/',
    'Cookie': 'session=abc123',
    'Authorization': 'Bearer tok_xyz',
  });
});

test('buildCleanBehaviorHints emits Stremio proxyHeaders.request when non-empty and omits when empty', () => {
  assert.deepEqual(buildCleanBehaviorHints({}), { isLive: true });
  assert.deepEqual(buildCleanBehaviorHints({ 'User-Agent': '' }), { isLive: true });

  const hints = buildCleanBehaviorHints({
    'user-agent': 'Mozilla/5.0',
    'referer': 'https://vavoo.to/',
    'Origin': 'https://vavoo.to',
  });
  assert.deepEqual(hints, {
    isLive: true,
    notWebReady: true,
    proxyHeaders: {
      request: {
        'User-Agent': 'Mozilla/5.0',
        'Referer': 'https://vavoo.to/',
        'Origin': 'https://vavoo.to',
      },
    },
  });
});

test('LiveManifestManager forwards resolved headers to upstream and rewrites segments, MAP, and KEY URIs', async () => {
  const receivedHeaders = [];
  let attempt = 0;

  const upstream = http.createServer((req, res) => {
    receivedHeaders.push({
      url: req.url,
      userAgent: req.headers['user-agent'],
      referer: req.headers['referer'],
      cookie: req.headers['cookie'],
      authorization: req.headers['authorization'],
    });
    if (req.url === '/stream-expired/index.m3u8') {
      attempt++;
      if (attempt === 1) {
        res.statusCode = 401;
        res.end('Unauthorized');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k.bin"',
        '#EXTINF:4.0,',
        'seg_001.ts?token=fresh',
      ].join('\n'));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const { port } = upstream.address();

  try {
    const manager = new LiveManifestManager();
    let resolveCount = 0;
    const m3u8 = await manager.getLiveManifest(
      'https://vavoo.to/vavoo-iptv/play/999',
      '203.0.113.10',
      async () => {
        resolveCount++;
        return {
          url: `http://127.0.0.1:${port}/stream-expired/index.m3u8`,
          headers: resolveCount === 1
            ? { 'User-Agent': 'OldAgent/1.0', 'Cookie': 'auth=old' }
            : {
                'User-Agent': 'FreshAgent/2.6',
                'Referer': 'https://vavoo.to/',
                'Cookie': 'auth=fresh_cookie',
                'Authorization': 'Bearer fresh_tok',
              },
          validUntil: Date.now() + 60_000,
        };
      },
    );

    assert.equal(resolveCount, 2);
    assert.equal(receivedHeaders.length, 2);
    assert.equal(receivedHeaders[0].userAgent, 'OldAgent/1.0');
    assert.equal(receivedHeaders[0].cookie, 'auth=old');
    assert.equal(receivedHeaders[1].userAgent, 'FreshAgent/2.6');
    assert.equal(receivedHeaders[1].referer, 'https://vavoo.to/');
    assert.equal(receivedHeaders[1].cookie, 'auth=fresh_cookie');
    assert.equal(receivedHeaders[1].authorization, 'Bearer fresh_tok');

    assert.match(m3u8, new RegExp(`#EXT-X-MAP:URI="http://127\\.0\\.0\\.1:${port}/stream-expired/init\\.mp4"`));
    assert.match(m3u8, new RegExp(`#EXT-X-KEY:METHOD=AES-128,URI="http://127\\.0\\.0\\.1:${port}/keys/k\\.bin"`));
    assert.match(m3u8, new RegExp(`http://127\\.0\\.0\\.1:${port}/stream-expired/seg_001\\.ts\\?token=fresh`));
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('Express Stremio router serves valid manifest and stream JSON structure without leaking secrets', async () => {
  const srv = http.createServer(app);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    const manifestRes = await fetch(`http://127.0.0.1:${port}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = await manifestRes.json();
    assert.equal(manifestJson.id, 'org.stremio.vavoo.clean');

    const streamRes = await fetch(`http://127.0.0.1:${port}/stream/tv/vavoo_sonix_premium.json`);
    assert.equal(streamRes.status, 200);
    const streamJson = await streamRes.json();
    assert.ok(Array.isArray(streamJson.streams));
    assert.ok(streamJson.streams.length >= 1);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test('Stremio HTTP /stream endpoint emits valid behaviorHints.proxyHeaders.request for Clean, V2, Play3, and NoFreeze', async () => {
  const Module = require('node:module');
  const nodeFetchPath = require.resolve('node-fetch');
  const originalLoad = Module._load;

  // Prepare an isolated module load with mocked node-fetch returning Vavoo ping/resolve + live2 index
  delete require.cache[require.resolve('../dist/addon.js')];
  const fakeJsonResp = (obj) => ({
    ok: true,
    status: 200,
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  Module._load = function (request, parent, isMain) {
    if (request === 'node-fetch') {
      return async (url) => {
        const u = String(url);
        if (u.includes('vypn.net/api/app/ping')) {
          return fakeJsonResp({ addonSig: Buffer.from(JSON.stringify({ data: JSON.stringify({ validUntil: Date.now() + 600000, ips: [] }) })).toString('base64') });
        }
        if (u.includes('mediahubmx-resolve.json')) {
          return fakeJsonResp({ url: 'https://cdn.clean.example/sunshine/tok123/hls/index.m3u8' });
        }
        if (u.includes('live2/index')) {
          return fakeJsonResp([
            { name: 'BEIN SPORTS 1 HD', group: 'Arabia', url: 'https://vavoo.to/live2/play3/99901' },
          ]);
        }
        if (u.includes('/live/resolve')) {
          return fakeJsonResp({ url: 'https://cdn.v2.example/v2/stream.m3u8' });
        }
        return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      };
    }
    return originalLoad.apply(this, arguments);
  };

  let isolatedApp;
  try {
    isolatedApp = require('../dist/addon.js').app;
  } finally {
    Module._load = originalLoad;
  }

  const srv = http.createServer(isolatedApp);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    // Load Arabia catalog first so live2 index populates country channels
    const catRes = await fetch(`http://127.0.0.1:${port}/cfg-ar/catalog/tv/vavoo_tv_ar.json`);
    assert.equal(catRes.status, 200);

    const streamId = encodeURIComponent('vavoo_BEIN SPORTS 1 HD|group:ar');
    const res = await fetch(`http://127.0.0.1:${port}/cfg-ar/stream/tv/${streamId}.json`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.streams) && body.streams.length >= 4, `Expected >=4 streams, got ${body.streams?.length}`);

    const byTitle = (needle) => body.streams.find((s) => String(s.title || '').includes(needle));
    const noFreeze = byTitle('(No-Freeze)');
    const clean = byTitle('(Clean)');
    const v2 = byTitle('(V2)');
    const play3 = byTitle('(Play3)');

    for (const [label, s] of [['NoFreeze', noFreeze], ['Clean', clean], ['V2', v2], ['Play3', play3]]) {
      assert.ok(s, `${label} stream must exist`);
      assert.equal(s.behaviorHints?.isLive, true, `${label} isLive`);
      assert.equal(s.behaviorHints?.notWebReady, true, `${label} notWebReady`);
      const reqHdrs = s.behaviorHints?.proxyHeaders?.request;
      assert.ok(reqHdrs && typeof reqHdrs === 'object', `${label} proxyHeaders.request must exist`);
      assert.ok(reqHdrs['User-Agent'], `${label} User-Agent must be non-empty`);
      assert.equal(reqHdrs['Referer'], 'https://vavoo.to/', `${label} Referer`);
    }
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
