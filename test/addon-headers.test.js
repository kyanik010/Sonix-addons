const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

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
const { parsePatSection, parsePmtSection } = require('../dist/audio/mpegTsExtractor.js');
const { buildMuxedTsSegment, buildMinimalFmp4Init, TS_PACKET_SIZE } = require('./fixtures-helper.js');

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

function encryptAes128Cbc(plain, keyBuf, ivBuf) {
  const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

function decryptAes128Cbc(enc, keyBuf, ivBuf) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, ivBuf);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

function collectPidsFromTs(buf) {
  const pids = new Set();
  for (let i = 0; i + TS_PACKET_SIZE <= buf.length; i += TS_PACKET_SIZE) {
    assert.equal(buf[i], 0x47, `Expected TS sync byte at ${i}`);
    const pid = ((buf[i + 1] & 0x1f) << 8) | buf[i + 2];
    pids.add(pid);
  }
  return pids;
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

test('LiveManifestManager proxies Master->Variant, #EXT-X-MAP, #EXT-X-KEY, and audio-extracted segments with auth headers, cookies, and post-302 baseUrl', async () => {
  const seenUpstream = [];
  const aesKey = Buffer.from('0123456789abcdef', 'utf8');
  const aesIv = Buffer.from('00000000000000000000000000000001', 'hex');
  const rawInit = buildMinimalFmp4Init({ includeVideo: true, includeAudio: true, videoTrackId: 1, audioTrackId: 2 });
  const rawTs = buildMuxedTsSegment({ pmtPid: 4096, pcrPid: 256, videoPid: 256, audioPid: 257 });
  const encryptedTs = encryptAes128Cbc(rawTs, aesKey, aesIv);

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
        '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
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
        res.end(aesKey);
      } else {
        res.statusCode = 401;
        res.end('Unauthorized key');
      }
      return;
    }
    if (req.url === '/cdn/v2/sub/init.mp4') {
      if (req.headers['authorization'] === 'Bearer tok_master' && String(req.headers['cookie'] || '').includes('edge_cookie=from_redirect')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'video/mp4');
        res.end(rawInit);
      } else {
        res.statusCode = 401;
        res.end('Unauthorized init');
      }
      return;
    }
    if (req.url === '/cdn/v2/sub/seg_001.ts?token=abc') {
      if (req.headers['authorization'] === 'Bearer tok_master' && String(req.headers['cookie'] || '').includes('edge_cookie=from_redirect')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'video/mp2t');
        res.end(encryptedTs);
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

    assert.ok(!masterM3u8.includes('avc1.'), 'Master playlist should strip video codec tokens');
    assert.ok(!masterM3u8.includes('RESOLUTION='), 'Master playlist should strip RESOLUTION attribute');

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

    const mapRes = await manager.fetchProxiedResource(sid, mapMatch[1], undefined, resolveFn);
    assert.equal(mapRes.kind, 'binary');
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.contentType, 'audio/mp4');
    assert.ok(mapRes.bodyBuffer && mapRes.bodyBuffer.length > 0);
    assert.ok(!mapRes.bodyBuffer.includes(Buffer.from('vide', 'ascii')), 'Extracted init.mp4 must exclude video track');

    const segRes = await manager.fetchProxiedResource(sid, segRid, undefined, resolveFn);
    assert.equal(segRes.kind, 'binary');
    assert.equal(segRes.status, 200);
    const segEncBuf = Buffer.from(await new Response(segRes.bodyStream).arrayBuffer());
    const segPlain = decryptAes128Cbc(segEncBuf, aesKey, aesIv);
    const pids = collectPidsFromTs(segPlain);
    assert.ok(pids.has(0) && pids.has(4096) && pids.has(257), 'Extracted TS must contain PAT, PMT, and AAC audio PID');
    assert.ok(!pids.has(256), 'Extracted TS must NOT contain video PID 256');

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
  const validTs = buildMuxedTsSegment({ pmtPid: 4096, pcrPid: 256, videoPid: 256, audioPid: 257 });
  const { server: upstream, port } = await startServer((req, res) => {
    if (req.url === '/tok_v1/index.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:4.0,\nseg_live.ts\n');
      return;
    }
    if (req.url === '/tok_v1/seg_live.ts') {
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
        res.setHeader('Content-Type', 'video/mp2t');
        res.end(validTs);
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

    const segRes = await manager.fetchProxiedResource(sid, rid, undefined, resolveFn);
    assert.equal(segRes.status, 200);
    assert.equal(resolveCount, 2);
    assert.equal(manifestToken, 'v2');
    const outBuf = Buffer.from(await new Response(segRes.bodyStream).arrayBuffer());
    const outPids = collectPidsFromTs(outBuf);
    assert.ok(outPids.has(257) && !outPids.has(256));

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

test('Express stream handler exposes ONLY NoFreeze Audio & Vavoo Clean Audio (V2/Play3 permanently removed) and proxies audio-only TS with 401 handling', async () => {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const aesKey = Buffer.from('1234567890abcdef', 'utf8');
  const aesIv = Buffer.alloc(16, 0); // media-sequence 0
  const muxedTs = buildMuxedTsSegment({ pmtPid: 4096, pcrPid: 256, videoPid: 256, audioPid: 257 });
  const encryptedTs = encryptAes128Cbc(muxedTs, aesKey, aesIv);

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
      res.end(aesKey);
      return;
    }
    if (req.url === '/hls/seg0.ts') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'video/mp2t');
      res.end(encryptedTs);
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
    // 1. Stream list includes ONLY NoFreeze Audio & Vavoo Clean Audio (V2 and Play3 strictly absent)
    const catRes = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/catalog/tv/vavoo_tv_ar.json`);
    assert.equal(catRes.status, 200);
    const streamId = encodeURIComponent('vavoo_BEIN SPORTS 1 HD|group:ar');
    const res = await fetch(`http://127.0.0.1:${addonPort}/cfg-ar/stream/tv/${streamId}.json`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.streams.length, 2);

    const serialized = JSON.stringify(body.streams);
    assert.ok(!serialized.includes('V2') && !serialized.includes('Play3') && !serialized.includes('play3'), 'V2 and Play3 must not appear anywhere');
    assert.ok(!serialized.includes(`127.0.0.1:${upPort}/hls/live.m3u8`), 'Raw upstream video URL must never be returned to Stremio');

    const byTitle = (needle) => body.streams.find((s) => String(s.title || '').includes(needle));
    for (const label of ['NoFreeze Audio', 'Vavoo Clean Audio']) {
      const s = byTitle(label);
      assert.ok(s, `${label} must exist`);
      assert.ok(s.url.includes('/live/audio/'), `${label} must route through unified audio engine endpoint`);
      assert.equal(s.behaviorHints?.isLive, true);
      assert.equal(s.behaviorHints?.notWebReady, true);
      const reqHdrs = s.behaviorHints?.proxyHeaders?.request;
      assert.ok(reqHdrs?.['User-Agent']);
      assert.equal(reqHdrs?.['Referer'], 'https://vavoo.to/');
    }

    // 2. Verify BOTH NoFreeze Audio and Vavoo Clean Audio extract audio and strip video PID 256
    for (const label of ['NoFreeze Audio', 'Vavoo Clean Audio']) {
      const audioManifestUrl = byTitle(label).url;
      const mfRes = await fetch(audioManifestUrl);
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
      const segEnc = Buffer.from(await segHttp.arrayBuffer());
      const segPlain = decryptAes128Cbc(segEnc, aesKey, aesIv);
      const pids = collectPidsFromTs(segPlain);
      assert.ok(!pids.has(256), `${label}: video PID 256 must be stripped`);
      assert.ok(pids.has(257), `${label}: audio PID 257 must remain`);

      // Verify PMT PCR_PID was moved to 257
      const packets = [];
      for (let i = 0; i < segPlain.length; i += TS_PACKET_SIZE) {
        packets.push(segPlain.subarray(i, i + TS_PACKET_SIZE));
      }
      const patPkt = packets.find((p) => (((p[1] & 0x1f) << 8) | p[2]) === 0);
      const pmtPkt = packets.find((p) => (((p[1] & 0x1f) << 8) | p[2]) === 4096);
      assert.ok(patPkt && pmtPkt);
      const patMap = parsePatSection(patPkt.subarray(5));
      assert.equal(patMap.get(1), 4096);
      const pmt = parsePmtSection(pmtPkt.subarray(5));
      assert.equal(pmt.pcrPid, 257);
      assert.deepEqual(pmt.streams.map((s) => s.pid), [257]);
    }

    // 3. Upstream HTTP 401 returns HTTP 401 directly (NOT 500 or 302 redirect)
    const rejRes = await fetch(`http://127.0.0.1:${addonPort}/live/audio/nofreeze/manifest.m3u8?url=${encodeURIComponent('https://vavoo.to/vavoo-iptv/play/reject401')}`, { redirect: 'manual' });
    assert.equal(rejRes.status, 401);
  } finally {
    await stopServer(addonSrv);
    await stopServer(upstream);
  }
});

test.after(() => {
  closeAddonHttpAgents?.();
});
