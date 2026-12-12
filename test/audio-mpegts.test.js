const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { Readable } = require('node:stream');

const { createInitialAudioSessionState, AudioExtractionError } = require('../dist/audio/types.js');
const {
  TS_PACKET_SIZE,
  crc32Mpeg2,
  parsePatSection,
  parsePmtSection,
  extractPcrFromPacket,
  extractPtsDtsFromTsPacket,
  MpegTsAudioTransform,
} = require('../dist/audio/mpegTsExtractor.js');
const { buildMuxedTsSegment } = require('./fixtures-helper.js');

function splitPackets(buf) {
  assert.equal(buf.length % TS_PACKET_SIZE, 0, 'Output buffer must be 188-byte aligned');
  const pkts = [];
  for (let i = 0; i < buf.length; i += TS_PACKET_SIZE) {
    assert.equal(buf[i], 0x47, `Missing TS sync byte at offset ${i}`);
    pkts.push(buf.subarray(i, i + TS_PACKET_SIZE));
  }
  return pkts;
}

async function runTransform(inputBuf, tsState, source = 'clean') {
  const transform = new MpegTsAudioTransform(source, tsState);
  const chunks = [];
  // Feed in non-aligned chunk sizes to test TS boundary re-synchronization
  const readable = Readable.from([
    inputBuf.subarray(0, 77),
    inputBuf.subarray(77, 250),
    inputBuf.subarray(250),
  ]);
  await new Promise((resolve, reject) => {
    readable.pipe(transform);
    transform.on('data', (c) => chunks.push(c));
    transform.on('end', resolve);
    transform.on('error', reject);
  });
  return { output: Buffer.concat(chunks), stats: transform.stats };
}

test('Vavoo Termux sample PAT hex (00b00d0001c100000001f0002ab104b2) parses to PMT PID 4096 with valid CRC32', () => {
  const patSec = Buffer.from('00b00d0001c100000001f0002ab104b2', 'hex');
  const programs = parsePatSection(patSec);
  assert.equal(programs.get(1), 4096);
  const computedCrc = crc32Mpeg2(patSec.subarray(0, 12));
  assert.equal(computedCrc, patSec.readUInt32BE(12));
});

test('MpegTsAudioTransform extracts AAC (PID 257) and relocates PCR from video PID 256 to audio PID 257 with valid CRC & CC', async () => {
  const input = buildMuxedTsSegment({
    pmtPid: 4096,
    pcrPid: 256,
    videoPid: 256,
    audioPid: 257,
    audioStreamType: 0x0f,
    audioFrames: 6,
  });

  const tsState = createInitialAudioSessionState('clean').tsState;
  const { output, stats } = await runTransform(input, tsState, 'clean');
  const packets = splitPackets(output);

  assert.equal(stats.droppedVideoPackets, 6);
  assert.equal(stats.emittedAudioPackets, 6);
  assert.ok(stats.injectedPcrPackets >= 1, 'Expected at least 1 relocated PCR adaptation packet on audio PID');

  const patPkts = packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 0);
  const pmtPkts = packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 4096);
  const videoPkts = packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 256);
  const audioPkts = packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 257);

  assert.equal(videoPkts.length, 0, 'Video PID 256 must be completely excluded from output');
  assert.ok(patPkts.length >= 1 && pmtPkts.length >= 1);
  assert.ok(audioPkts.length >= 6);

  // Verify PAT & PMT CRC32 and PMT contents
  const patMap = parsePatSection(patPkts[0].subarray(5));
  assert.equal(patMap.get(1), 4096);
  const pmt = parsePmtSection(pmtPkts[0].subarray(5));
  assert.equal(pmt.pcrPid, 257);
  assert.deepEqual(pmt.streams.map((s) => ({ pid: s.pid, type: s.streamType, codec: s.codec })), [
    { pid: 257, type: 0x0f, codec: 'aac' },
  ]);

  // Verify PCR monotonicity & adaptation-only CC preservation
  let prevPcr = -1n;
  let expectedAudioCc = null;
  for (const pkt of audioPkts) {
    const afc = (pkt[3] >> 4) & 0x03;
    const cc = pkt[3] & 0x0f;
    if (afc === 2) {
      // Adaptation-only PCR packet must carry PCR and NOT advance CC
      const pcr = extractPcrFromPacket(pkt);
      assert.ok(pcr !== null, 'Adaptation-only audio packet must contain valid PCR');
      assert.ok(pcr.base > prevPcr, 'PCR must increase monotonically');
      prevPcr = pcr.base;
      if (expectedAudioCc !== null) {
        assert.equal(cc, (expectedAudioCc - 1) & 0x0f, 'Adaptation-only packet CC must match last payload packet CC');
      }
    } else {
      if (expectedAudioCc === null) expectedAudioCc = cc;
      assert.equal(cc, expectedAudioCc, 'Audio payload CC must increment sequentially');
      expectedAudioCc = (expectedAudioCc + 1) & 0x0f;
    }
  }
});

test('MpegTsAudioTransform dynamically discovers non-standard PIDs and DVB AC-3/MP3 codecs without hardcoded PID assumptions', async () => {
  // Custom PIDs: PMT=777, Video=333 (HEVC 0x24), Audio=888 (DVB PES private data 0x06 with AC-3 descriptor 0x6a)
  const input = buildMuxedTsSegment({
    pmtPid: 777,
    pcrPid: 333,
    videoPid: 333,
    videoStreamType: 0x24,
    audioPid: 888,
    audioStreamType: 0x06,
    audioEsInfo: Buffer.from([0x6a, 0x01, 0x00, 0x0a, 0x04, 0x61, 0x72, 0x61, 0x00]), // AC-3 + lang 'ara'
    audioFrames: 4,
  });

  const tsState = createInitialAudioSessionState('clean').tsState;
  const { output, stats } = await runTransform(input, tsState, 'nofreeze');
  const packets = splitPackets(output);

  assert.deepEqual(stats.audioPids, [888]);
  assert.deepEqual(stats.detectedCodecs, ['ac3']);
  assert.equal(tsState.audioStreams[0].language, 'ara');
  assert.equal(packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 333).length, 0);
  const pmtPkt = packets.find((p) => (((p[1] & 0x1f) << 8) | p[2]) === 777);
  assert.ok(pmtPkt);
  const pmt = parsePmtSection(pmtPkt.subarray(5));
  assert.equal(pmt.pcrPid, 888);
  assert.equal(pmt.streams[0].codec, 'ac3');
});

test('MpegTsAudioTransform preserves continuous Continuity Counters and monotonic PTS/PCR across 3+ consecutive segments', async () => {
  const tsState = createInitialAudioSessionState('clean').tsState;
  const ccIn = { pat: 0, pmt: 0, video: 0, audio: 0 };
  const allOutPackets = [];

  for (let segIdx = 0; segIdx < 3; segIdx++) {
    const seg = buildMuxedTsSegment({
      pmtPid: 4096,
      pcrPid: 256,
      videoPid: 256,
      audioPid: 257,
      audioFrames: 8,
      ptsStart: 90000 + segIdx * 8 * 1920,
      ccMap: ccIn,
    });
    const { output } = await runTransform(seg, tsState, 'nofreeze');
    allOutPackets.push(...splitPackets(output));
  }

  // Verify strict CC continuity per PID across all 3 concatenated segments!
  const nextExpectedCc = new Map();
  let lastPts = -1n;
  for (const pkt of allOutPackets) {
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
    const afc = (pkt[3] >> 4) & 0x03;
    const cc = pkt[3] & 0x0f;
    assert.notEqual(pid, 256, 'Video PID must never appear in any segment');
    if (afc === 1 || afc === 3) {
      if (nextExpectedCc.has(pid)) {
        assert.equal(cc, nextExpectedCc.get(pid), `Continuity Counter gap on PID ${pid}`);
      }
      nextExpectedCc.set(pid, (cc + 1) & 0x0f);
    }
    if (pid === 257) {
      const { pts } = extractPtsDtsFromTsPacket(pkt);
      if (pts !== undefined) {
        assert.ok(pts >= lastPts, 'Audio PTS must remain monotonic across segment boundaries');
        lastPts = pts;
      }
    }
  }
  assert.equal(nextExpectedCc.get(0), 3, '3 PAT packets emitted across 3 segments');
  assert.equal(nextExpectedCc.get(4096), 3, '3 PMT packets emitted across 3 segments');
  assert.equal(nextExpectedCc.get(257), 24 % 16, '24 audio payload packets emitted across 3 segments');
});

test('MpegTsAudioTransform handles PCR already on audio PID cleanly without duplicate PCR packets', async () => {
  const input = buildMuxedTsSegment({
    pmtPid: 4096,
    pcrPid: 257, // PCR already on audio PID
    videoPid: 256,
    audioPid: 257,
    audioFrames: 5,
  });
  const tsState = createInitialAudioSessionState('clean').tsState;
  const { output, stats } = await runTransform(input, tsState, 'nofreeze');
  const packets = splitPackets(output);
  assert.equal(stats.injectedPcrPackets, 0);
  const audioPkts = packets.filter((p) => (((p[1] & 0x1f) << 8) | p[2]) === 257);
  assert.equal(audioPkts.length, 5);
  assert.ok(extractPcrFromPacket(audioPkts[0]) !== null, 'Original PCR on audio PID must be preserved');
});

test('MpegTsAudioTransform rejects video-only MPEG-TS with NO_AUDIO_TRACK and zero video fallback', async () => {
  const videoOnly = buildMuxedTsSegment({
    includeVideo: true,
    includeAudio: false,
    pmtPid: 4096,
    videoPid: 256,
  });
  const tsState = createInitialAudioSessionState('clean').tsState;
  await assert.rejects(
    () => runTransform(videoOnly, tsState, 'nofreeze'),
    (err) => err instanceof AudioExtractionError && err.code === 'NO_AUDIO_TRACK' && err.status === 422
  );
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('Real ffmpeg muxed H.264 + AAC multi-segment TS extracts into valid ffprobe/ffmpeg-decodable audio-only TS', { skip: !hasFfmpeg }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonix-ts-test-'));
  try {
    const segPattern = path.join(tmpDir, 'seg_%03d.ts');
    const m3u8Path = path.join(tmpDir, 'live.m3u8');
    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '3',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
      '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '96k',
      '-f', 'hls', '-hls_time', '1', '-hls_segment_filename', segPattern,
      m3u8Path,
    ], { stdio: 'pipe' });

    const segFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.ts')).sort();
    assert.ok(segFiles.length >= 2, 'Expected ffmpeg to generate at least 2 TS segments');

    const tsState = createInitialAudioSessionState('clean').tsState;
    const extractedParts = [];
    for (const f of segFiles) {
      const segBuf = fs.readFileSync(path.join(tmpDir, f));
      const { output } = await runTransform(segBuf, tsState, 'nofreeze');
      extractedParts.push(output);
    }

    const outTsPath = path.join(tmpDir, 'audio_only_extracted.ts');
    fs.writeFileSync(outTsPath, Buffer.concat(extractedParts));

    const probeJson = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_streams',
      '-of', 'json',
      outTsPath,
    ], { encoding: 'utf8' });
    const probed = JSON.parse(probeJson);
    assert.equal(probed.streams.length, 1, 'Extracted TS must have exactly 1 stream');
    assert.equal(probed.streams[0].codec_type, 'audio');
    assert.equal(probed.streams[0].codec_name, 'aac');

    // Decode every extracted AAC frame via ffmpeg to verify zero bitstream/PTS/CC corruption
    execFileSync('ffmpeg', ['-v', 'error', '-i', outTsPath, '-f', 'null', '-'], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
