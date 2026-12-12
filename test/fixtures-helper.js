const { crc32Mpeg2 } = require('../dist/audio/mpegTsExtractor');

const TS_PACKET_SIZE = 188;

function makeIsoBox(type, payloadParts) {
  const payload = Array.isArray(payloadParts) ? Buffer.concat(payloadParts) : payloadParts;
  const out = Buffer.allocUnsafe(8 + payload.length);
  out.writeUInt32BE(8 + payload.length, 0);
  out.write(type, 4, 4, 'ascii');
  payload.copy(out, 8);
  return out;
}

// Valid 7-byte ADTS AAC-LC 48kHz stereo header + silent frame payload (12 bytes total)
function makeAdtsFrame() {
  const frameLen = 16;
  const buf = Buffer.alloc(frameLen, 0x21);
  // Syncword 0xFFF, ID=0 (MPEG-4), layer=00, protection_absent=1 -> FF F1
  buf[0] = 0xff;
  buf[1] = 0xf1;
  // profile=1 (AAC-LC -> bits 01), freq_idx=3 (48kHz -> 0011), private=0, channel_cfg=2 (010)
  // byte2: 01 0011 0 0 = 0x4c
  buf[2] = 0x4c;
  // byte3: 10 00 00 (channel_cfg low 2 bits = 10, frame_len high 2 bits = 00)
  buf[3] = 0x80 | ((frameLen >> 11) & 0x03);
  buf[4] = (frameLen >> 3) & 0xff;
  buf[5] = ((frameLen & 0x07) << 5) | 0x1f;
  buf[6] = 0xfc;
  return buf;
}

function encodePtsBytes(pts) {
  const p = BigInt(pts);
  const out = Buffer.alloc(5);
  out[0] = 0x21 | (Number((p >> 30n) & 0x07n) << 1);
  out[1] = Number((p >> 22n) & 0xffn);
  out[2] = 0x01 | (Number((p >> 15n) & 0x7fn) << 1);
  out[3] = Number((p >> 7n) & 0xffn);
  out[4] = 0x01 | (Number(p & 0x7fn) << 1);
  return out;
}

function makeRawPatPacket(pmtPid = 4096, cc = 0, programNumber = 1) {
  const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40;
  pkt[2] = 0x00;
  pkt[3] = 0x10 | (cc & 0x0f);
  pkt[4] = 0x00;
  const s = 5;
  pkt[s + 0] = 0x00;
  pkt[s + 1] = 0xb0;
  pkt[s + 2] = 0x0d; // 13
  pkt[s + 3] = 0x00;
  pkt[s + 4] = 0x01;
  pkt[s + 5] = 0xc1;
  pkt[s + 6] = 0x00;
  pkt[s + 7] = 0x00;
  pkt[s + 8] = (programNumber >> 8) & 0xff;
  pkt[s + 9] = programNumber & 0xff;
  pkt[s + 10] = 0xe0 | ((pmtPid >> 8) & 0x1f);
  pkt[s + 11] = pmtPid & 0xff;
  const crc = crc32Mpeg2(pkt.subarray(s, s + 12));
  pkt.writeUInt32BE(crc, s + 12);
  return pkt;
}

function makeRawPmtPacket(pmtPid, pcrPid, streams, cc = 0, programNumber = 1) {
  const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pmtPid >> 8) & 0x1f);
  pkt[2] = pmtPid & 0xff;
  pkt[3] = 0x10 | (cc & 0x0f);
  pkt[4] = 0x00;
  const s = 5;
  let esBytesLen = 0;
  for (const st of streams) {
    const infoLen = st.esInfo ? st.esInfo.length : 0;
    esBytesLen += 5 + infoLen;
  }
  const sectionLen = 9 + esBytesLen + 4;
  pkt[s + 0] = 0x02;
  pkt[s + 1] = 0xb0 | ((sectionLen >> 8) & 0x0f);
  pkt[s + 2] = sectionLen & 0xff;
  pkt[s + 3] = (programNumber >> 8) & 0xff;
  pkt[s + 4] = programNumber & 0xff;
  pkt[s + 5] = 0xc1;
  pkt[s + 6] = 0x00;
  pkt[s + 7] = 0x00;
  pkt[s + 8] = 0xe0 | ((pcrPid >> 8) & 0x1f);
  pkt[s + 9] = pcrPid & 0xff;
  pkt[s + 10] = 0xf0;
  pkt[s + 11] = 0x00;
  let pos = s + 12;
  for (const st of streams) {
    const info = st.esInfo || Buffer.alloc(0);
    pkt[pos++] = st.streamType & 0xff;
    pkt[pos++] = 0xe0 | ((st.pid >> 8) & 0x1f);
    pkt[pos++] = st.pid & 0xff;
    pkt[pos++] = 0xf0 | ((info.length >> 8) & 0x0f);
    pkt[pos++] = info.length & 0xff;
    if (info.length > 0) {
      info.copy(pkt, pos);
      pos += info.length;
    }
  }
  const crc = crc32Mpeg2(pkt.subarray(s, pos));
  pkt.writeUInt32BE(crc, pos);
  return pkt;
}

function makePesPacket(pid, streamId, pts, payloadData, cc, pcrBase = null) {
  const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;

  const pesHdr = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x01, streamId, 0x00, 0x00, 0x80, 0x80, 0x05]),
    encodePtsBytes(pts),
    payloadData,
  ]);

  if (pcrBase !== null) {
    const base = BigInt(pcrBase);
    pkt[3] = 0x30 | (cc & 0x0f); // adaptation + payload
    const afLen = Math.max(7, TS_PACKET_SIZE - 5 - pesHdr.length);
    pkt[4] = afLen;
    pkt[5] = 0x10; // PCR flag
    pkt[6] = Number((base >> 25n) & 0xffn);
    pkt[7] = Number((base >> 17n) & 0xffn);
    pkt[8] = Number((base >> 9n) & 0xffn);
    pkt[9] = Number((base >> 1n) & 0xffn);
    pkt[10] = (Number(base & 1n) << 7) | 0x7e;
    pkt[11] = 0x00;
    const copyLen = Math.min(pesHdr.length, TS_PACKET_SIZE - (5 + afLen));
    pesHdr.copy(pkt, 5 + afLen, 0, copyLen);
  } else {
    pkt[3] = 0x10 | (cc & 0x0f);
    pesHdr.copy(pkt, 4, 0, Math.min(pesHdr.length, TS_PACKET_SIZE - 4));
  }
  return pkt;
}

function buildMuxedTsSegment(opts = {}) {
  const pmtPid = opts.pmtPid ?? 4096;
  const videoPid = opts.videoPid ?? 256;
  const audioPid = opts.audioPid ?? 257;
  const includeVideo = opts.includeVideo !== false;
  const includeAudio = opts.includeAudio !== false;
  const pcrPid = opts.pcrPid ?? (includeVideo ? videoPid : audioPid);
  const audioStreamType = opts.audioStreamType ?? 0x0f; // AAC
  const videoStreamType = opts.videoStreamType ?? 0x1b; // H.264
  const audioFrames = opts.audioFrames ?? 4;
  const ptsStart = BigInt(opts.ptsStart ?? 90000);
  const ptsStep = BigInt(opts.ptsStep ?? 1920);
  const ccMap = opts.ccMap || { pat: 0, pmt: 0, video: 0, audio: 0 };

  const streams = [];
  if (includeVideo) streams.push({ pid: videoPid, streamType: videoStreamType });
  if (includeAudio) streams.push({ pid: audioPid, streamType: audioStreamType, esInfo: opts.audioEsInfo });

  const packets = [];
  packets.push(makeRawPatPacket(pmtPid, ccMap.pat++ & 0x0f));
  packets.push(makeRawPmtPacket(pmtPid, pcrPid, streams, ccMap.pmt++ & 0x0f));

  const adts = makeAdtsFrame();
  const h264Nal = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88]);

  for (let i = 0; i < audioFrames; i++) {
    const pts = ptsStart + BigInt(i) * ptsStep;
    const pcr = pts >= 1800n ? pts - 1800n : 0n;
    if (includeVideo) {
      packets.push(makePesPacket(
        videoPid,
        0xe0,
        pts,
        h264Nal,
        ccMap.video++ & 0x0f,
        pcrPid === videoPid ? pcr : null
      ));
    }
    if (includeAudio) {
      packets.push(makePesPacket(
        audioPid,
        0xc0,
        pts,
        adts,
        ccMap.audio++ & 0x0f,
        pcrPid === audioPid ? pcr : null
      ));
    }
  }
  return Buffer.concat(packets);
}

function buildMinimalFmp4Init({ includeVideo = true, includeAudio = true, videoTrackId = 1, audioTrackId = 2 } = {}) {
  const ftyp = makeIsoBox('ftyp', [
    Buffer.from('isom', 'ascii'),
    Buffer.from([0, 0, 2, 0]),
    Buffer.from('isomiso6dash', 'ascii'),
  ]);

  const mvhdPayload = Buffer.alloc(100, 0);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale
  mvhdPayload.writeUInt32BE(Math.max(videoTrackId, audioTrackId) + 1, 96); // next_track_ID
  const mvhd = makeIsoBox('mvhd', mvhdPayload);

  const makeTrak = (trackId, handler, fourcc, timescale) => {
    const tkhdPayload = Buffer.alloc(84, 0);
    tkhdPayload.writeUInt32BE(0x00000007, 0); // flags
    tkhdPayload.writeUInt32BE(trackId, 12);
    const tkhd = makeIsoBox('tkhd', tkhdPayload);

    const mdhdPayload = Buffer.alloc(24, 0);
    mdhdPayload.writeUInt32BE(timescale, 12);
    mdhdPayload.writeUInt16BE(0x15c7, 20); // 'eng'
    const mdhd = makeIsoBox('mdhd', mdhdPayload);

    const hdlrPayload = Buffer.alloc(16, 0);
    hdlrPayload.write(handler, 8, 4, 'ascii');
    const hdlr = makeIsoBox('hdlr', hdlrPayload);

    const stsdEntryPayload = Buffer.alloc(20, 0);
    stsdEntryPayload.writeUInt16BE(1, 6); // data_reference_index
    const stsdEntry = makeIsoBox(fourcc, stsdEntryPayload);
    const stsdHeader = Buffer.alloc(8, 0);
    stsdHeader.writeUInt32BE(1, 4); // entry_count = 1
    const stsd = makeIsoBox('stsd', [stsdHeader, stsdEntry]);
    const stts = makeIsoBox('stts', Buffer.alloc(8, 0));
    const stsc = makeIsoBox('stsc', Buffer.alloc(8, 0));
    const stsz = makeIsoBox('stsz', Buffer.alloc(12, 0));
    const stco = makeIsoBox('stco', Buffer.alloc(8, 0));
    const stbl = makeIsoBox('stbl', [stsd, stts, stsc, stsz, stco]);
    const minf = makeIsoBox('minf', [stbl]);
    const mdia = makeIsoBox('mdia', [mdhd, hdlr, minf]);
    return makeIsoBox('trak', [tkhd, mdia]);
  };

  const makeTrex = (trackId) => {
    const p = Buffer.alloc(24, 0);
    p.writeUInt32BE(trackId, 4);
    p.writeUInt32BE(1, 8);
    return makeIsoBox('trex', p);
  };

  const moovParts = [mvhd];
  const mvexParts = [];
  if (includeVideo) {
    moovParts.push(makeTrak(videoTrackId, 'vide', 'avc1', 90000));
    mvexParts.push(makeTrex(videoTrackId));
  }
  if (includeAudio) {
    moovParts.push(makeTrak(audioTrackId, 'soun', 'mp4a', 48000));
    mvexParts.push(makeTrex(audioTrackId));
  }
  moovParts.push(makeIsoBox('mvex', mvexParts));
  const moov = makeIsoBox('moov', moovParts);
  return Buffer.concat([ftyp, moov]);
}

module.exports = {
  TS_PACKET_SIZE,
  makeAdtsFrame,
  makeRawPatPacket,
  makeRawPmtPacket,
  buildMuxedTsSegment,
  buildMinimalFmp4Init,
};
