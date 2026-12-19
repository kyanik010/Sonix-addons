const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// Disable boot refresh & cron during unit tests before requiring addon
process.env.VAVOO_BOOT_REFRESH = '0';
process.env.VAVOO_SCHEDULE_REFRESH = '0';
process.env.VAVOO_DISABLE_EPG = '1';
process.env.VAVOO_DEBUG = '0';

const {
  sanitizeRequestHeaders,
  buildCleanBehaviorHints,
  LiveManifestManager,
  UpstreamHttpError,
  isSameTrustedOrigin,
  app,
  closeAddonHttpAgents,
} = require('../dist/addon.js');

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function stopServer(srv) {
  srv.closeAllConnections?.();
  return new Promise((resolve) => srv.close(resolve));
}

test('sanitizeRequestHeaders removes invalid/empty entries and canonicalizes header names', () => {
  const cleaned = sanitizeRequestHeaders({
    'user-agent': 'VAVOO/2.6',
    'REFERER': 'https://vavoo.to/',
    'origin': 'https://vavoo.to',
    'cookie': 'session=abc123',
    'authorization': 'Bearer tok_1',
    'Host': 'evil.example',
    'Content-Length': '99',
    'empty': '   ',
    'nullVal': null,
    'undefVal': 'undefined',
    'bad\r\nkey': 'value',
    'badVal': 'line1\nline2',
  });

  assert.deepEqual(cleaned, {
    'User-Agent': 'VAVOO/2.6',
    'Referer': 'https://vavoo.to/',
    'Origin': 'https://vavoo.to',
    'Cookie': 'session=abc123',
    'Authorization': 'Bearer tok_1',
  });
});

test('buildCleanBehaviorHints emits Stremio proxyHeaders.request when non-empty and omits when empty', () => {
  assert.deepEqual(buildCleanBehaviorHints({}), { isLive: true });
  assert.deepEqual(buildCleanBehaviorHints(null), { isLive: true });

  const hints = buildCleanBehaviorHints({
    'user-agent': 'VAVOO/2.6',
    'referer': 'https://vavoo.to/',
  });
  assert.deepEqual(hints, {
    isLive: true,
    notWebReady: true,
    proxyHeaders: {
      request: {
        'User-Agent': 'VAVOO/2.6',
        'Referer': 'https://vavoo.to/',
      },
    },
  });
});

test('LiveManifestManager proxies Master->Variant, #EXT-X-MAP, #EXT-X-KEY, and relative segments with auth headers, cookies, and post-302 baseUrl', async () => {
  const seenUpstream = [];
  const { server: upstream, port } = await startServer((req, res) => {
    seenUpstream.push({
      url: req.url,
      ua: req.headers['user-agent'],
      ref: req.headers['referer'],
      cookie: req.headers['cookie'],
      auth: req.headers['authorization'],
    });
    if (req.url === '/entry/start.m3u8') {
      res.statusCode = 302;
      res.setHeader('Set-Cookie', 'edge_cookie=from_redirect; Path=/');
      res.setHeader('Location', `http://127.0.0.1:${port}/cdn/v2/master.m3u8`);
      res.end();
      return;
    }
    if (req.url === '/cdn/v2/master.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
        'sub/audio.m3u8',
      ].join('\n'));
      return;
    }
    if (req.url === '/cdn/v2/sub/audio.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        '#EXT-X-VERSION:6',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k.bin",IV=0x00000001',
        '#EXTINF:4.0,',
        'seg_001.ts?token=abc',
      ].join('\n'));
      return;
    }
    if (req.url === '/cdn/v2/keys/k.bin') {
      if (req.headers['authorization'] === 'Bearer tok_master' && String(req.headers['cookie'] || '').includes('edge_cookie=from_redirect')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(Buffer.from('0123456789abcdef'));
      } else {
        res.statusCode = 401;
        res.end('Unauthorized key');
      }
      return;
    }
    if (req.url === '/cdn/v2/sub/init.mp4' || req.url === '/cdn/v2/sub/seg_001.ts?token=abc') {
      if (req.headers['authorization'] === 'Bearer tok_master' && String(req.headers['cookie'] || '').includes('edge_cookie=from_redirect')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'video/mp2t');
        res.end(Buffer.from([0x47, 0x40, 0x00, 0x10]));
      } else {
        res.statusCode = 401;
        res.end('Unauthorized seg');
      }
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const manager = new LiveManifestManager();
    const resolveFn = async () => ({
      url: `http://127.0.0.1:${port}/entry/start.m3u8`,
      headers: {
        'User-Agent': 'VAVOO/2.6',
        'Referer': 'https://vavoo.to/',
        'Cookie': 'init_cook=1',
        'Authorization': 'Bearer tok_master',
      },
      validUntil: Date.now() + 60_000,
    });

    const masterM3u8 = await manager.getLiveManifest(
      'https://vavoo.to/vavoo-iptv/play/500',
      '203.0.113.10',
      resolveFn,
      { proxyBase: 'http://127.0.0.1:9999' },
    );

    const variantLine = masterM3u8.split(/\r?\n/).find((l) => l.includes('/live/proxy/') && l.endsWith('/playlist.m3u8'));
    assert.ok(variantLine, `Expected proxied variant URL in:\n${masterM3u8}`);
    const [, sid, varRid] = variantLine.match(/\/live\/proxy\/([^/]+)\/([^/]+)\/playlist\.m3u8/);

    const variantRes = await manager.fetchProxiedResource(sid, varRid, undefined, resolveFn, { proxyBase: 'http://127.0.0.1:9999' });
    assert.equal(variantRes.kind, 'manifest');
    const varLines = variantRes.bodyText.split(/\r?\n/);

    const mapMatch = variantRes.bodyText.match(/#EXT-X-MAP:URI="http:\/\/127\.0\.0\.1:9999\/live\/proxy\/[^/]+\/([^/]+)\/init\.mp4"/);
    const keyMatch = variantRes.bodyText.match(/#EXT-X-KEY:METHOD=AES-128,URI="http:\/\/127\.0\.0\.1:9999\/live\/proxy\/[^/]+\/([^/]+)\/key\.bin",IV=0x00000001/);
    const segMatch = varLines.find((l) => l.includes('/live/proxy/') && l.endsWith('/seg.ts'));
    assert.ok(mapMatch, 'Expected proxied #EXT-X-MAP');
    assert.ok(keyMatch, 'Expected proxied #EXT-X-KEY preserving IV');
    assert.ok(segMatch, 'Expected proxied segment');
    const segRid = segMatch.match(/\/live\/proxy\/[^/]+\/([^/]+)\/seg\.ts/)[1];

    const keyRes = await manager.fetchProxiedResource(sid, keyMatch[1], undefined, resolveFn);
    assert.equal(keyRes.kind, 'binary');
    assert.equal(keyRes.status, 200);
    const keyBuf = Buffer.from(await new Response(keyRes.bodyStream).arrayBuffer());
    assert.equal(keyBuf.toString('utf8'), '0123456789abcdef');

    const segRes = await manager.fetchProxiedResource(sid, segRid, undefined, resolveFn);
    assert.equal(segRes.kind, 'binary');
    assert.equal(segRes.status, 200);
    const segBuf = Buffer.from(await new Response(segRes.bodyStream).arrayBuffer());
    assert.deepEqual([...segBuf], [0x47, 0x40, 0x00, 0x10]);

    // Check upstream saw merged Set-Cookie + original headers on post-302 key and segment
    const keyReq = seenUpstream.find((r) => r.url === '/cdn/v2/keys/k.bin');
    assert.ok(keyReq);
    assert.ok(keyReq.cookie.includes('init_cook=1'));
    assert.ok(keyReq.cookie.includes('edge_cookie=from_redirect'));
    assert.equal(keyReq.auth, 'Bearer tok_master');
  } finally {
    await stopServer(upstream);
  }
});

test('LiveManifestManager renews session after 401 on manifest and mid-stream segment, and bounds retries', async () => {
  let manifestToken = 'v1';
  const { server: upstream, port } = await startServer((req, res) => {
    if (req.url === '/tok_v1/index.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:4.0,\nseg_live.ts\n');
      return;
    }
    if (req.url === '/tok_v1/seg_live.ts') {
      // Simulate token expiry on segment stage!
      res.statusCode = 401;
      res.end('Token expired');
      return;
    }
    if (req.url === '/tok_v2/index.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:4.0,\nseg_live.ts?t=fresh\n');
      return;
    }
    if (req.url === '/tok_v2/seg_live.ts?t=fresh') {
      if (req.headers['authorization'] === 'Bearer fresh_v2') {
        res.statusCode = 200;
        res.end(Buffer.from([0x47, 0x41, 0x00, 0x10]));
      } else {
        res.statusCode = 401;
        res.end();
      }
      return;
    }
    if (req.url === '/always_dead/index.m3u8' || req.url === '/always_dead/seg.ts') {
      res.statusCode = 401;
      res.end('Always 401');
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const manager = new LiveManifestManager();
    let resolveCount = 0;
    const resolveFn = async () => {
      resolveCount++;
      if (resolveCount === 1) {
        return {
          url: `http://127.0.0.1:${port}/tok_v1/index.m3u8`,
          headers: { 'User-Agent': 'VAVOO/2.6', 'Authorization': 'Bearer old_v1' },
          validUntil: Date.now() + 60_000,
        };
      }
      manifestToken = 'v2';
      return {
        url: `http://127.0.0.1:${port}/tok_v2/index.m3u8`,
        headers: { 'User-Agent': 'VAVOO/2.6', 'Authorization': 'Bearer fresh_v2' },
        validUntil: Date.now() + 60_000,
      };
    };

    const m1 = await manager.getLiveManifest('https://vavoo.to/play/renew', '198.51.100.5', resolveFn);
    const segLine = m1.split(/\r?\n/).find((l) => l.includes('/live/proxy/'));
    const [, sid, rid] = segLine.match(/\/live\/proxy\/([^/]+)\/([^/]+)\/seg\.ts/);

    // Segment hits 401 on tok_v1, manager renews session -> tok_v2 -> returns 200 segment bytes!
    const segRes = await manager.fetchProxiedResource(sid, rid, undefined, resolveFn);
    assert.equal(segRes.status, 200);
    assert.equal(resolveCount, 2);
    assert.equal(manifestToken, 'v2');

    // Bounded retries: permanently 401 manifest throws UpstreamHttpError(401) after 2 resolves (initial + 1 retry)
    let deadResolves = 0;
    await assert.rejects(
      () => manager.getLiveManifest('https://vavoo.to/play/dead', '198.51.100.5', async () => {
        deadResolves++;
        return {
          url: `http://127.0.0.1:${port}/always_dead/index.m3u8`,
          headers: { 'User-Agent': 'VAVOO/2.6' },
        };
      }),
      (err) => err instanceof UpstreamHttpError && err.status === 401
    );
    assert.equal(deadResolves, 2);
  } finally {
    await stopServer(upstream);
  }
});

test('LiveManifestManager isolates cookies and Authorization strictly per client/session (no cross-user or cross-origin leakage)', async () => {
  const clientBUpstreamCookies = [];
  const externalHostAuths = [];

  const { server: externalSrv, port: extPort } = await startServer((req, res) => {
    externalHostAuths.push({ auth: req.headers['authorization'], cookie: req.headers['cookie'], ua: req.headers['user-agent'] });
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end('#EXTM3U\n#EXTINF:4.0,\next_seg.ts\n');
  });

  const { server: originSrv, port: originPort } = await startServer((req, res) => {
    if (req.url === '/userA.m3u8') {
      res.statusCode = 200;
      res.setHeader('Set-Cookie', 'secret_userA=A_ONLY; Path=/');
      res.end('#EXTM3U\n#EXTINF:4.0,\nchunk.ts\n');
      return;
    }
    if (req.url === '/userB.m3u8') {
      clientBUpstreamCookies.push(req.headers['cookie'] || '');
      res.statusCode = 200;
      res.end('#EXTM3U\n#EXTINF:4.0,\nchunk.ts\n');
      return;
    }
    if (req.url === '/redirect-ext.m3u8') {
      res.statusCode = 302;
      res.setHeader('Location', `http://127.0.0.1:${extPort}/ext.m3u8`);
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const manager = new LiveManifestManager();
    await manager.getLiveManifest('https://vavoo.to/play/shared_chan', '203.0.113.1', async () => ({
      url: `http://127.0.0.1:${originPort}/userA.m3u8`,
      headers: { 'User-Agent': 'VAVOO/2.6', 'Authorization': 'Bearer secret_A' },
    }));

    await manager.getLiveManifest('https://vavoo.to/play/shared_chan', '203.0.113.2', async () => ({
      url: `http://127.0.0.1:${originPort}/userB.m3u8`,
      headers: { 'User-Agent': 'VAVOO/2.6', 'Cookie': 'userB=safe' },
    }));

    assert.equal(clientBUpstreamCookies.length, 1);
    assert.equal(clientBUpstreamCookies[0], 'userB=safe');
    assert.ok(!clientBUpstreamCookies[0].includes('secret_userA'));

    // Cross-port / cross-origin redirect strips Cookie and Authorization while preserving User-Agent/Referer
    await manager.getLiveManifest('https://vavoo.to/play/cross_origin', '203.0.113.3', async () => ({
      url: `http://127.0.0.1:${originPort}/redirect-ext.m3u8`,
      headers: {
        'User-Agent': 'VAVOO/2.6',
        'Referer': 'https://vavoo.to/',
        'Authorization': 'Bearer top_secret',
        'Cookie': 'origin_only=1',
      },
    }));
    assert.equal(externalHostAuths.length, 1);
    assert.equal(externalHostAuths[0].ua, 'VAVOO/2.6');
    assert.equal(externalHostAuths[0].auth, undefined);
    assert.equal(externalHostAuths[0].cookie, undefined);
    assert.equal(isSameTrustedOrigin('https://edge1.vavoo.to/a.m3u8', 'https://edge2.vavoo.to/b.ts'), true);
    assert.equal(isSameTrustedOrigin('https://edge1.vavoo.to/a.m3u8', 'http://edge1.vavoo.to/b.ts'), false);
  } finally {
    await stopServer(originSrv);
    await stopServer(externalSrv);
  }
});

test('Express /live/manifest.m3u8 + /live/proxy/:sid/:rid/:file serve full proxied HLS end-to-end and return real 401 status (never 500 or 302)', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;

  const { server: upstream, port: upPort } = await startServer((req, res) => {
    if (req.url === '/hls/live.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end([
        '#EXTM3U',
        '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
        '#EXTINF:4.0,',
        'seg0.ts',
      ].join('\n'));
      return;
    }
    if (req.url === '/hls/key.bin') {
      res.statusCode = 200;
      res.end(Buffer.from('1234567890abcdef'));
      return;
    }
    if (req.url === '/hls/seg0.ts') {
      res.statusCode = 200;
      res.end(Buffer.from([0x47, 0x40, 0x00, 0x10]));
      return;
    }
    if (req.url === '/hls/rejected.m3u8') {
      res.statusCode = 401;
      res.end('Upstream unauthorized');
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  delete require.cache[require.resolve('../dist/addon.js')];
  const fakeJsonResp = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json', raw: () => ({}) },
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  Module._load = function (request, parent, isMain) {
    if (request === 'node-fetch') {
      const realFetch = originalLoad.apply(this, arguments);
      return async (url, opts) => {
        const u = String(url);
        if (u.startsWith(`http://127.0.0.1:${upPort}/`)) {
          return realFetch(url, opts);
        }
        if (u.includes('vypn.net/api/app/ping')) {
          return fakeJsonResp({ addonSig: Buffer.from(JSON.stringify({ data: JSON.stringify({ validUntil: Date.now() + 600000, ips: [] }) })).toString('base64') });
        }
        if (u.includes('mediahubmx-resolve.json')) {
          const bodyObj = opts?.body ? JSON.parse(opts.body) : {};
          if (String(bodyObj.url || '').includes('reject401')) {
            return fakeJsonResp({ url: `http://127.0.0.1:${upPort}/hls/rejected.m3u8` });
          }
          return fakeJsonResp({ url: `http://127.0.0.1:${upPort}/hls/live.m3u8` });
        }
        if (u.includes('live2/index')) {
          return fakeJsonResp([
            { name: 'BEIN SPORTS 1 HD', group: 'Arabia', url: 'https://vavoo.to/live2/play3/99901' },
          ]);
        }
        if (u.includes('/live/resolve')) {
          return fakeJsonResp({ url: 'https://cdn.v2.example/v2/stream.m3u8' });
        }
        return { ok: false, status: 404, headers: { get: () => '', raw: () => ({}) }, json: async () => ({}), text: async () => '' };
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

  const { server: addonSrv, port: addonPort } = await startServer(isolatedApp);
  try {
    // 1. Stream list includes NoFreeze + direct Clean/V2/Play3
    // 0. Verify independent manifest identity & strict audio namespace rejection
    const mfCheck = await fetch(`http://127.0.0.1:${addonPort}/manifest.json`);
    assert.equal(mfCheck.status, 200);
    const mfJson = await mfCheck.json();
    assert.equal(mfJson.id, 'org.stremio.sonix.video');
    assert.equal(mfJson.name, 'SONIX VIDEO');
    assert.deepEqual(mfJson.idPrefixes, ['snxvid_']);
    assert.ok(mfJson.catalogs.every((c) => !String(c.id).startsWith('vavoo_')));
    assert.equal(mfJson.catalogs.some((c) => c.id === 'snxvid_tv_ar'), true);
    assert.equal(mfJson.catalogs.some((c) => c.id === 'snxvid_search_ar'), true);

    const legacyCatRes = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/catalog/tv/vavoo_tv_ar.json`);
    assert.equal(legacyCatRes.status, 200);
    const legacyCatBody = await legacyCatRes.json();
    assert.deepEqual(legacyCatBody.metas, []);

    const legacyStreamId = encodeURIComponent('vavoo_BEIN SPORTS 1 HD|group:ar');
    const legacyStreamRes = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/stream/tv/${legacyStreamId}.json`);
    assert.equal(legacyStreamRes.status, 200);
    const legacyStreamBody = await legacyStreamRes.json();
    assert.deepEqual(legacyStreamBody.streams, []);

    const legacyMetaRes = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/meta/tv/${legacyStreamId}.json`);
    assert.equal(legacyMetaRes.status, 200);
    const legacyMetaBody = await legacyMetaRes.json();
    assert.equal(legacyMetaBody.meta, null);

    // 1. Stream list includes NoFreeze + direct Clean/V2/Play3 on isolated snxvid_ namespace
    const catRes = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/catalog/tv/snxvid_tv_ar.json`);
    assert.equal(catRes.status, 200);
    const streamId = encodeURIComponent('snxvid_BEIN SPORTS 1 HD|group:ar');
    const res = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/stream/tv/${streamId}.json`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.streams) && body.streams.length >= 4);

    const byTitle = (needle) => body.streams.find((s) => String(s.title || '').includes(needle));
    for (const label of ['(No-Freeze)', '(Clean)', '(V2)', '(Play3)']) {
      const s = byTitle(label);
      assert.ok(s, `${label} must exist`);
      assert.equal(s.behaviorHints?.isLive, true);
      assert.equal(s.behaviorHints?.notWebReady, true);
      const reqHdrs = s.behaviorHints?.proxyHeaders?.request;
      assert.ok(reqHdrs?.['User-Agent']);
      assert.equal(reqHdrs?.['Referer'], 'https://vavoo.to/');
    }

    // 2. Fetch NoFreeze manifest -> fetch proxied KEY and SEGMENT via HTTP Express endpoints
    const noFreezeUrl = byTitle('(No-Freeze)').url;
    const mfRes = await fetch(noFreezeUrl);
    assert.equal(mfRes.status, 200);
    const mfText = await mfRes.text();
    const keyProxyUrl = mfText.match(/#EXT-X-KEY:METHOD=AES-128,URI="([^"]+)"/)?.[1];
    const segProxyUrl = mfText.split(/\r?\n/).find((l) => l.includes('/live/proxy/') && l.endsWith('/seg.ts'));
    assert.ok(keyProxyUrl && keyProxyUrl.includes(`127.0.0.1:${addonPort}/live/proxy/`));
    assert.ok(segProxyUrl && segProxyUrl.includes(`127.0.0.1:${addonPort}/live/proxy/`));

    const keyHttp = await fetch(keyProxyUrl);
    assert.equal(keyHttp.status, 200);
    assert.equal(await keyHttp.text(), '1234567890abcdef');

    const segHttp = await fetch(segProxyUrl);
    assert.equal(segHttp.status, 200);
    assert.deepEqual([...Buffer.from(await segHttp.arrayBuffer())], [0x47, 0x40, 0x00, 0x10]);

    // 3. Upstream HTTP 401 returns HTTP 401 directly (NOT 500 or 302 redirect)
    const rejRes = await fetch(`http://127.0.0.1:${addonPort}/live/manifest.m3u8?url=${encodeURIComponent('https://vavoo.to/vavoo-iptv/play/reject401')}`, { redirect: 'manual' });
    assert.equal(rejRes.status, 401);
  } finally {
    await stopServer(addonSrv);
    await stopServer(upstream);
  }
});

test.after(() => {
  closeAddonHttpAgents?.();
});
