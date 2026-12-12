const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { PassThrough, Readable } = require('node:stream');

process.env.VAVOO_BOOT_REFRESH = '0';
process.env.VAVOO_SCHEDULE_REFRESH = '0';
process.env.VAVOO_DISABLE_EPG = '1';
process.env.VAVOO_DEBUG = '0';

const {
  AudioExtractionEngine,
  AudioExtractionError,
  createInitialAudioSessionState,
} = require('../dist/audio/index.js');
const { parsePmtSection } = require('../dist/audio/mpegTsExtractor.js');
const { buildMuxedTsSegment, makeAdtsFrame, TS_PACKET_SIZE } = require('./fixtures-helper.js');

function startServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
  });
}

function stopServer(srv) {
  srv.closeAllConnections?.();
  return new Promise((resolve) => srv.close(resolve));
}

function loadAddonWithMockFetch(fetchInterceptor) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  delete require.cache[require.resolve('../dist/addon.js')];

  Module._load = function (request, parent, isMain) {
    if (request === 'node-fetch') {
      const realFetch = originalLoad.apply(this, arguments);
      return async (url, opts) => fetchInterceptor(String(url), opts, realFetch);
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    return require('../dist/addon.js');
  } finally {
    Module._load = originalLoad;
  }
}

test('AudioExtractionEngine prefers explicit #EXT-X-MEDIA:TYPE=AUDIO playlist URI in master manifests', () => {
  const engine = new AudioExtractionEngine();
  const state = createInitialAudioSessionState('nofreeze');
  const registered = [];
  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:6',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Arabic",DEFAULT=YES,URI="audio/ara.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    'video/1080p.m3u8',
    '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=300000,URI="video/iframe.m3u8"',
  ].join('\n');

  const out = engine.processManifest(
    master,
    'https://cdn.example.com/live/master.m3u8',
    state,
    'http://127.0.0.1:3000',
    (upstreamUrl, kind) => {
      const entry = { id: `r_${registered.length}`, upstreamUrl, kind };
      registered.push(entry);
      return entry;
    },
    (entry, proxyBase) => `${proxyBase}/live/proxy/s1/${entry.id}/${entry.kind === 'manifest' ? 'playlist.m3u8' : 'seg.ts'}`
  );

  assert.equal(out.manifestKind, 'master');
  assert.ok(!out.bodyText.includes('video/1080p.m3u8'));
  assert.ok(!out.bodyText.includes('iframe.m3u8'));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].upstreamUrl, 'https://cdn.example.com/live/audio/ara.m3u8');
});

test('AudioExtractionEngine handles ADTS AAC passthrough and rejects unsupported SAMPLE-AES / HTML responses', async () => {
  const engine = new AudioExtractionEngine();
  const state = createInitialAudioSessionState('clean');

  // 1. SAMPLE-AES must be rejected explicitly
  assert.throws(
    () => engine.processManifest(
      '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://example.com/k"\n#EXTINF:4,\nseg.ts',
      'https://example.com/live.m3u8',
      state,
      'http://127.0.0.1:3000',
      (u, k) => ({ id: '1', upstreamUrl: u, kind: k }),
      (e, b) => `${b}/${e.id}`
    ),
    (err) => err instanceof AudioExtractionError && err.code === 'UNSUPPORTED_ENCRYPTION'
  );

  // 2. ADTS AAC segment extraction passthrough
  const adtsData = Buffer.concat(Array.from({ length: 10 }, () => makeAdtsFrame()));
  const adtsOut = await engine.processResource({
    source: 'clean',
    sessionState: state,
    kind: 'segment',
    filenameHint: 'chunk.aac',
    upstreamRes: {
      status: 200,
      headers: { get: () => 'audio/aac' },
      body: Readable.from([adtsData]),
    },
  });
  assert.equal(adtsOut.detectedFormat, 'aac-adts');
  assert.equal(adtsOut.contentType, 'audio/aac');
  const readAdts = Buffer.from(await new Response(adtsOut.bodyStream).arrayBuffer());
  assert.deepEqual(readAdts, adtsData);

  // 3. HTML masquerading as segment must be rejected
  await assert.rejects(
    () => engine.processResource({
      source: 'nofreeze',
      sessionState: state,
      kind: 'segment',
      filenameHint: 'seg.ts',
      upstreamRes: {
        status: 200,
        headers: { get: () => 'text/html' },
        body: Readable.from([Buffer.from('<!DOCTYPE html><html><body>Access Denied</body></html>')]),
      },
    }),
    (err) => err instanceof AudioExtractionError && err.code === 'UNSUPPORTED_FORMAT'
  );
});

test('End-to-end continuous raw MPEG-TS stream, video-only failure (no V2/Play3/video fallback), and log secret redaction', async () => {
  const activeIntervals = new Set();
  const muxedChunk = buildMuxedTsSegment({ pmtPid: 4096, pcrPid: 256, videoPid: 256, audioPid: 257, audioFrames: 8 });
  const videoOnlyTs = buildMuxedTsSegment({ includeVideo: true, includeAudio: false, pmtPid: 4096, videoPid: 256 });

  const { server: upstream, port: upPort } = await startServer((req, res) => {
    if (req.url === '/raw/channel.ts') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'video/mp2t');
      res.write(muxedChunk);
      let step = 1;
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(iv);
          activeIntervals.delete(iv);
          return;
        }
        const next = buildMuxedTsSegment({
          pmtPid: 4096,
          pcrPid: 256,
          videoPid: 256,
          audioPid: 257,
          audioFrames: 4,
          ptsStart: 90000 + step * 16000,
        });
        step++;
        res.write(next);
      }, 40);
      iv.unref?.();
      activeIntervals.add(iv);
      const stopIv = () => {
        clearInterval(iv);
        activeIntervals.delete(iv);
      };
      res.on('close', stopIv);
      req.on('close', stopIv);
      return;
    }
    if (req.url === '/video-only/live.m3u8') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U\n#EXTINF:4.0,\nvideo_only.ts\n');
      return;
    }
    if (req.url === '/video-only/video_only.ts') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'video/mp2t');
      res.end(videoOnlyTs);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const capturedLogs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  console.log = (...a) => capturedLogs.push(a.map(String).join(' '));
  console.warn = (...a) => capturedLogs.push(a.map(String).join(' '));
  console.error = (...a) => capturedLogs.push(a.map(String).join(' '));

  const fakeJson = (obj) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json', raw: () => ({}) },
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  });

  const addon = loadAddonWithMockFetch(async (url, opts, realFetch) => {
    if (url.startsWith(`http://127.0.0.1:${upPort}/`)) {
      return realFetch(url, opts);
    }
    if (url.includes('vypn.net/api/app/ping')) {
      return fakeJson({ addonSig: Buffer.from(JSON.stringify({ data: JSON.stringify({ validUntil: Date.now() + 600000, ips: [] }) })).toString('base64') });
    }
    if (url.includes('mediahubmx-resolve.json')) {
      const bodyObj = opts?.body ? JSON.parse(opts.body) : {};
      if (String(bodyObj.url || '').includes('rawchan')) {
        return fakeJson({ url: `http://127.0.0.1:${upPort}/raw/channel.ts` });
      }
      if (String(bodyObj.url || '').includes('vidonly')) {
        return fakeJson({ url: `http://127.0.0.1:${upPort}/video-only/live.m3u8` });
      }
      if (String(bodyObj.url || '').includes('cleanfail')) {
        return { ok: false, status: 502, headers: { get: () => 'text/plain', raw: () => ({}) }, text: async () => 'fail' };
      }
    }
    return { ok: false, status: 404, headers: { get: () => '', raw: () => ({}) }, json: async () => ({}), text: async () => '' };
  });

  const { server: addonSrv, port: addonPort } = await startServer(addon.app);
  try {
    // 1. Vavoo Clean continuous raw MPEG-TS stream probes safely & serves audio-only TS via streaming backpressure
    const cleanMfRes = await fetch(
      `http://127.0.0.1:${addonPort}/live/audio/clean/manifest.m3u8?url=${encodeURIComponent('https://vavoo.to/vavoo-iptv/play/rawchan')}`
    );
    assert.equal(cleanMfRes.status, 200);
    const cleanMfText = await cleanMfRes.text();
    const rawProxyUrl = cleanMfText.split(/\r?\n/).find((l) => l.includes('/live/proxy/'));
    assert.ok(rawProxyUrl, 'Raw stream must produce synthetic HLS pointing to /live/proxy/');

    const abortCtrl = new AbortController();
    const rawSegRes = await fetch(rawProxyUrl, { signal: abortCtrl.signal });
    assert.equal(rawSegRes.status, 200);
    const reader = rawSegRes.body.getReader();
    const collected = [];
    let readBytes = 0;
    while (readBytes < TS_PACKET_SIZE * 6) {
      const { value, done } = await reader.read();
      if (done) break;
      collected.push(Buffer.from(value));
      readBytes += value.length;
    }
    abortCtrl.abort();

    const fullChunk = Buffer.concat(collected);
    const alignedLen = Math.floor(fullChunk.length / TS_PACKET_SIZE) * TS_PACKET_SIZE;
    assert.ok(alignedLen >= TS_PACKET_SIZE * 4);
    for (let i = 0; i < alignedLen; i += TS_PACKET_SIZE) {
      assert.equal(fullChunk[i], 0x47);
      const pid = ((fullChunk[i + 1] & 0x1f) << 8) | fullChunk[i + 2];
      assert.notEqual(pid, 256, 'Continuous raw TS stream must strip video PID 256');
    }

    // 2. Video-only TS fails explicitly with HTTP 422 and NEVER falls back to video URL or V2/Play3
    const voMfRes = await fetch(
      `http://127.0.0.1:${addonPort}/live/audio/nofreeze/manifest.m3u8?url=${encodeURIComponent('https://vavoo.to/vavoo-iptv/play/vidonly')}`
    );
    assert.equal(voMfRes.status, 200);
    const voSegUrl = (await voMfRes.text()).split(/\r?\n/).find((l) => l.includes('/live/proxy/'));
    const voSegRes = await fetch(voSegUrl);
    assert.equal(voSegRes.status, 422);
    const voErrText = await voSegRes.text();
    assert.ok(voErrText.includes('no supported audio tracks'), `Expected explicit NO_AUDIO_TRACK error, got: ${voErrText}`);

    // 3. When Vavoo Clean resolve fails in stream handler, only NoFreeze Audio returns (zero V2/Play3/video fallback)
    const singleId = encodeURIComponent('vavoo:FAIL TEST|https://vavoo.to/vavoo-iptv/play/cleanfail');
    const stRes = await fetch(`http://127.0.0.1:${addonPort}/stream/tv/${singleId}.json`);
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.streams.length, 1);
    assert.ok(stJson.streams[0].title.includes('NoFreeze Audio'));

    // 4. Verify secret values like api_password / tokens do NOT leak into logs
    const mfUrlWithSecret = `http://127.0.0.1:${addonPort}/live/audio/nofreeze/manifest.m3u8?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/video-only/live.m3u8?api_password=SUPER_SECRET_PASS_99`)}`;
    await fetch(mfUrlWithSecret);
    const allLogText = capturedLogs.join('\n');
    assert.ok(!allLogText.includes('SUPER_SECRET_PASS_99'), 'Logs must never print api_password secrets');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
    for (const iv of activeIntervals) clearInterval(iv);
    activeIntervals.clear();
    await stopServer(addonSrv);
    await stopServer(upstream);
    addon.closeAddonHttpAgents?.();
  }
});

test('End-to-end Express HTTP fMP4 HLS (init + segments) extracts playable audio-only fMP4 verified by ffprobe', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync, spawnSync } = require('node:child_process');
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  if (!hasFfmpeg) {
    t.skip('ffmpeg not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonix-http-fmp4-'));
  let upstream, addonSrv, addon;
  try {
    const initPath = path.join(tmpDir, 'init.mp4');
    const segPattern = path.join(tmpDir, 'chunk_%03d.m4s');
    const m3u8Path = path.join(tmpDir, 'index.m3u8');

    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000',
      '-t', '3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
      '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '96k',
      '-f', 'hls',
      '-hls_time', '1',
      '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', 'init.mp4',
      '-hls_segment_filename', segPattern,
      m3u8Path,
    ], { stdio: 'pipe' });

    const m3u8Content = fs.readFileSync(m3u8Path, 'utf8');
    const srvInfo = await startServer((req, res) => {
      const cleanPath = req.url.split('?')[0].replace(/^\/+/, '');
      const filePath = path.join(tmpDir, cleanPath);
      if (!filePath.startsWith(tmpDir) || !fs.existsSync(filePath)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', cleanPath.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4');
      res.end(fs.readFileSync(filePath));
    });
    upstream = srvInfo.server;
    const upPort = srvInfo.port;

    addon = loadAddonWithMockFetch(async (url, opts, realFetch) => {
      if (url.startsWith(`http://127.0.0.1:${upPort}/`)) {
        return realFetch(url, opts);
      }
      return { ok: false, status: 404, headers: { get: () => '', raw: () => ({}) }, json: async () => ({}), text: async () => '' };
    });

    const addonInfo = await startServer(addon.app);
    addonSrv = addonInfo.server;
    const addonPort = addonInfo.port;

    const mfRes = await fetch(
      `http://127.0.0.1:${addonPort}/live/audio/nofreeze/manifest.m3u8?url=${encodeURIComponent(`http://127.0.0.1:${upPort}/index.m3u8`)}`
    );
    assert.equal(mfRes.status, 200);
    const mfText = await mfRes.text();
    const mapUrl = mfText.match(/#EXT-X-MAP:URI="([^"]+)"/)?.[1];
    const segUrls = mfText.split(/\r?\n/).filter((l) => l.includes('/live/proxy/') && !l.includes('#EXT-X-MAP'));
    assert.ok(mapUrl, 'Expected proxied #EXT-X-MAP URL');
    assert.ok(segUrls.length >= 2, 'Expected at least 2 proxied fMP4 segments');

    const initBuf = Buffer.from(await (await fetch(mapUrl)).arrayBuffer());
    const segBufs = [];
    for (const su of segUrls) {
      const r = await fetch(su);
      assert.equal(r.status, 200);
      segBufs.push(Buffer.from(await r.arrayBuffer()));
    }

    const outPath = path.join(tmpDir, 'http_extracted.mp4');
    fs.writeFileSync(outPath, Buffer.concat([initBuf, ...segBufs]));
    const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', outPath], { encoding: 'utf8' }));
    assert.equal(probed.streams.length, 1);
    assert.equal(probed.streams[0].codec_type, 'audio');
    assert.equal(probed.streams[0].codec_name, 'aac');
    execFileSync('ffmpeg', ['-v', 'error', '-i', outPath, '-f', 'null', '-'], { stdio: 'pipe' });
  } finally {
    if (addonSrv) await stopServer(addonSrv);
    if (upstream) await stopServer(upstream);
    addon?.closeAddonHttpAgents?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

