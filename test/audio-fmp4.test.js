const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { AudioExtractionError } = require('../dist/audio/types.js');
const { extractFmp4InitAudio, extractFmp4MediaAudio } = require('../dist/audio/fmp4Extractor.js');
const { buildMinimalFmp4Init } = require('./fixtures-helper.js');

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('extractFmp4InitAudio detects audio track dynamically and rejects video-only init segments', () => {
  const initWithBoth = buildMinimalFmp4Init({
    includeVideo: true,
    includeAudio: true,
    videoTrackId: 5,
    audioTrackId: 9,
  });
  const extracted = extractFmp4InitAudio(initWithBoth, 'clean');
  assert.deepEqual(extracted.droppedVideoTrackIds, [5]);
  assert.equal(extracted.audioTracks.length, 1);
  assert.equal(extracted.audioTracks[0].id, 9);
  assert.equal(extracted.audioTracks[0].codec, 'aac');
  assert.ok(!extracted.initBuffer.includes(Buffer.from('vide', 'ascii')));

  const videoOnlyInit = buildMinimalFmp4Init({
    includeVideo: true,
    includeAudio: false,
    videoTrackId: 1,
  });
  assert.throws(
    () => extractFmp4InitAudio(videoOnlyInit, 'nofreeze'),
    (err) => err instanceof AudioExtractionError && err.code === 'NO_AUDIO_TRACK'
  );
});

test('extractFmp4MediaAudio rejects when no audio track IDs are initialized', () => {
  assert.throws(
    () => extractFmp4MediaAudio(Buffer.alloc(32), new Set(), 'nofreeze'),
    (err) => err instanceof AudioExtractionError && err.code === 'NO_AUDIO_TRACK'
  );
});

test('Real ffmpeg fMP4 HLS init + segments extract to decodable audio-only fMP4 preserving tfdt & zero video tracks', { skip: !hasFfmpeg }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonix-fmp4-test-'));
  try {
    const initPath = path.join(tmpDir, 'init.mp4');
    const segPattern = path.join(tmpDir, 'chunk_%03d.m4s');
    const m3u8Path = path.join(tmpDir, 'index.m3u8');

    execFileSync('ffmpeg', [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=48000',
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

    const rawInit = fs.readFileSync(initPath);
    const segFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.m4s')).sort();
    assert.ok(segFiles.length >= 2, 'Expected at least 2 fMP4 media segments');

    const initOut = extractFmp4InitAudio(rawInit, 'nofreeze');
    assert.equal(initOut.audioTracks.length, 1);
    assert.equal(initOut.audioTracks[0].codec, 'aac');
    assert.ok(initOut.droppedVideoTrackIds.length >= 1);

    const audioTrackIds = new Set(initOut.audioTracks.map((t) => t.id));
    const mediaBufs = [];
    const decodeTimes = [];
    for (const f of segFiles) {
      const rawSeg = fs.readFileSync(path.join(tmpDir, f));
      const mOut = extractFmp4MediaAudio(rawSeg, audioTrackIds, 'nofreeze');
      assert.ok(mOut.sampleCount > 0, `Expected audio samples in ${f}`);
      mediaBufs.push(mOut.mediaBuffer);
      if (mOut.firstDecodeTime !== undefined) {
        decodeTimes.push(mOut.firstDecodeTime);
      }
    }

    for (let i = 1; i < decodeTimes.length; i++) {
      assert.ok(decodeTimes[i] > decodeTimes[i - 1], 'tfdt decode time must advance strictly across segments');
    }

    const outMp4Path = path.join(tmpDir, 'extracted_audio.mp4');
    fs.writeFileSync(outMp4Path, Buffer.concat([initOut.initBuffer, ...mediaBufs]));

    const probeJson = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_streams',
      '-of', 'json',
      outMp4Path,
    ], { encoding: 'utf8' });
    const probed = JSON.parse(probeJson);
    assert.equal(probed.streams.length, 1, 'Extracted fMP4 must have ONLY 1 stream');
    assert.equal(probed.streams[0].codec_type, 'audio');
    assert.equal(probed.streams[0].codec_name, 'aac');

    execFileSync('ffmpeg', ['-v', 'error', '-i', outMp4Path, '-f', 'null', '-'], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
