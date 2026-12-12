import { Transform, TransformCallback } from 'stream';
import {
    AudioCodecName,
    AudioExtractionError,
    AudioSourceName,
    TsElementaryStream,
    TsSessionState,
} from './types';

export const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const MAX_STARTUP_PACKETS = 64;
const MAX_PSI_SEARCH_BYTES = 256 * 1024;
const PCR_MASK_33 = 0x1ffffffffn;
const PCR_MOD_33 = 0x200000000n;

// Standard MPEG-2 CRC-32 (polynomial 0x04C11DB7, MSB-first, init 0xFFFFFFFF, no final XOR)
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let crc = i << 24;
        for (let b = 0; b < 8; b++) {
            crc = (crc & 0x80000000) !== 0 ? ((crc << 1) ^ 0x04c11db7) : (crc << 1);
        }
        table[i] = crc >>> 0;
    }
    return table;
})();

export function crc32Mpeg2(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        const idx = ((crc >>> 24) ^ buf[i]) & 0xff;
        crc = ((crc << 8) ^ CRC32_TABLE[idx]) >>> 0;
    }
    return crc >>> 0;
}

export function parsePatSection(section: Buffer): Map<number, number> {
    const programs = new Map<number, number>();
    if (section.length < 12 || section[0] !== 0x00) return programs;
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(section.length, 3 + sectionLength) - 4; // exclude CRC32
    for (let pos = 8; pos + 4 <= end; pos += 4) {
        const programNumber = (section[pos] << 8) | section[pos + 1];
        const pid = ((section[pos + 2] & 0x1f) << 8) | section[pos + 3];
        if (programNumber !== 0) {
            programs.set(programNumber, pid);
        }
    }
    return programs;
}

function parseIso639Language(esInfo: Buffer): string | undefined {
    let pos = 0;
    while (pos + 2 <= esInfo.length) {
        const tag = esInfo[pos];
        const len = esInfo[pos + 1];
        if (pos + 2 + len > esInfo.length) break;
        if (tag === 0x0a && len >= 4) {
            const lang = esInfo.toString('ascii', pos + 2, pos + 5).replace(/[^a-zA-Z]/g, '').toLowerCase();
            if (lang) return lang;
        }
        pos += 2 + len;
    }
    return undefined;
}

function classifyElementaryStream(streamType: number, esInfo: Buffer): {
    isAudio: boolean;
    isVideo: boolean;
    codec: AudioCodecName;
} {
    switch (streamType) {
        case 0x0f:
            return { isAudio: true, isVideo: false, codec: 'aac' };
        case 0x11:
            return { isAudio: true, isVideo: false, codec: 'aac-latm' };
        case 0x03:
            return { isAudio: true, isVideo: false, codec: 'mp3' };
        case 0x04:
            return { isAudio: true, isVideo: false, codec: 'mp2' };
        case 0x81:
            return { isAudio: true, isVideo: false, codec: 'ac3' };
        case 0x87:
            return { isAudio: true, isVideo: false, codec: 'eac3' };
        case 0x06: {
            // Private PES data: inspect DVB / registration descriptors
            let pos = 0;
            while (pos + 2 <= esInfo.length) {
                const tag = esInfo[pos];
                const len = esInfo[pos + 1];
                if (pos + 2 + len > esInfo.length) break;
                if (tag === 0x6a) return { isAudio: true, isVideo: false, codec: 'ac3' };
                if (tag === 0x7a) return { isAudio: true, isVideo: false, codec: 'eac3' };
                if (tag === 0x7c) return { isAudio: true, isVideo: false, codec: 'aac' };
                if (tag === 0x05 && len >= 4) {
                    const reg = esInfo.toString('ascii', pos + 2, pos + 6);
                    if (reg === 'AC-3') return { isAudio: true, isVideo: false, codec: 'ac3' };
                    if (reg === 'EAC3') return { isAudio: true, isVideo: false, codec: 'eac3' };
                    if (reg === 'Opus') return { isAudio: true, isVideo: false, codec: 'opus' };
                }
                pos += 2 + len;
            }
            return { isAudio: false, isVideo: false, codec: 'unknown' };
        }
        case 0x01:
        case 0x02:
        case 0x10:
        case 0x1b:
        case 0x24:
        case 0xd1:
        case 0xea:
            return { isAudio: false, isVideo: true, codec: 'unknown' };
        default:
            return { isAudio: false, isVideo: false, codec: 'unknown' };
    }
}

export function parsePmtSection(section: Buffer): {
    programNumber: number;
    pcrPid: number;
    streams: TsElementaryStream[];
} | null {
    if (section.length < 16 || section[0] !== 0x02) return null;
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2];
    const end = Math.min(section.length, 3 + sectionLength) - 4; // exclude CRC32
    if (end < 12) return null;
    const programNumber = (section[3] << 8) | section[4];
    const pcrPid = ((section[8] & 0x1f) << 8) | section[9];
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];

    const streams: TsElementaryStream[] = [];
    let pos = 12 + programInfoLength;
    while (pos + 5 <= end) {
        const streamType = section[pos];
        const pid = ((section[pos + 1] & 0x1f) << 8) | section[pos + 2];
        const esInfoLength = ((section[pos + 3] & 0x0f) << 8) | section[pos + 4];
        const infoStart = pos + 5;
        const infoEnd = Math.min(end, infoStart + esInfoLength);
        const esInfo = Buffer.from(section.subarray(infoStart, infoEnd));
        const cls = classifyElementaryStream(streamType, esInfo);
        const language = parseIso639Language(esInfo);
        streams.push({
            pid,
            streamType,
            esInfo,
            isAudio: cls.isAudio,
            isVideo: cls.isVideo,
            codec: cls.codec,
            language,
        });
        pos = infoStart + esInfoLength;
    }

    return { programNumber, pcrPid, streams };
}

export function buildPatPacket(pmtPid: number, cc: number, programNumber = 1): Buffer {
    const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
    pkt[0] = TS_SYNC_BYTE;
    pkt[1] = 0x40; // PUSI=1, PID=0x0000
    pkt[2] = 0x00;
    pkt[3] = 0x10 | (cc & 0x0f); // afc=1 (payload only)
    pkt[4] = 0x00; // pointer_field

    const secStart = 5;
    // section_length = 5 (header after length) + 4 (1 program entry) + 4 (CRC32) = 13
    const sectionLength = 13;
    pkt[secStart + 0] = 0x00; // table_id = PAT
    pkt[secStart + 1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
    pkt[secStart + 2] = sectionLength & 0xff;
    pkt[secStart + 3] = 0x00; // transport_stream_id MSB
    pkt[secStart + 4] = 0x01; // transport_stream_id LSB
    pkt[secStart + 5] = 0xc1; // version 0, current_next=1
    pkt[secStart + 6] = 0x00; // section_number
    pkt[secStart + 7] = 0x00; // last_section_number
    pkt[secStart + 8] = (programNumber >> 8) & 0xff;
    pkt[secStart + 9] = programNumber & 0xff;
    pkt[secStart + 10] = 0xe0 | ((pmtPid >> 8) & 0x1f);
    pkt[secStart + 11] = pmtPid & 0xff;

    const crc = crc32Mpeg2(pkt.subarray(secStart, secStart + 12));
    pkt.writeUInt32BE(crc, secStart + 12);
    return pkt;
}

export function buildPmtPacket(
    pmtPid: number,
    pcrPid: number,
    audioStreams: TsElementaryStream[],
    cc: number,
    programNumber = 1
): Buffer {
    const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
    pkt[0] = TS_SYNC_BYTE;
    pkt[1] = 0x40 | ((pmtPid >> 8) & 0x1f);
    pkt[2] = pmtPid & 0xff;
    pkt[3] = 0x10 | (cc & 0x0f);
    pkt[4] = 0x00; // pointer_field

    const secStart = 5;
    let bodyLen = 0;
    for (const s of audioStreams) {
        const esLen = Math.min(s.esInfo.length, 64);
        if (12 + bodyLen + 5 + esLen + 4 > TS_PACKET_SIZE - secStart) break;
        bodyLen += 5 + esLen;
    }
    const sectionLength = 9 + bodyLen + 4; // 9 fixed bytes after section_length + ES entries + 4 CRC
    pkt[secStart + 0] = 0x02; // table_id = PMT
    pkt[secStart + 1] = 0xb0 | ((sectionLength >> 8) & 0x0f);
    pkt[secStart + 2] = sectionLength & 0xff;
    pkt[secStart + 3] = (programNumber >> 8) & 0xff;
    pkt[secStart + 4] = programNumber & 0xff;
    pkt[secStart + 5] = 0xc1; // version 0, current_next=1
    pkt[secStart + 6] = 0x00; // section_number
    pkt[secStart + 7] = 0x00; // last_section_number
    pkt[secStart + 8] = 0xe0 | ((pcrPid >> 8) & 0x1f);
    pkt[secStart + 9] = pcrPid & 0xff;
    pkt[secStart + 10] = 0xf0; // program_info_length = 0
    pkt[secStart + 11] = 0x00;

    let pos = secStart + 12;
    for (const s of audioStreams) {
        const esLen = Math.min(s.esInfo.length, 64);
        if (pos + 5 + esLen + 4 > TS_PACKET_SIZE) break;
        pkt[pos++] = s.streamType & 0xff;
        pkt[pos++] = 0xe0 | ((s.pid >> 8) & 0x1f);
        pkt[pos++] = s.pid & 0xff;
        pkt[pos++] = 0xf0 | ((esLen >> 8) & 0x0f);
        pkt[pos++] = esLen & 0xff;
        if (esLen > 0) {
            s.esInfo.copy(pkt, pos, 0, esLen);
            pos += esLen;
        }
    }

    const crc = crc32Mpeg2(pkt.subarray(secStart, pos));
    pkt.writeUInt32BE(crc, pos);
    return pkt;
}

export function extractPcrFromPacket(pkt: Buffer): { base: bigint; ext: number } | null {
    if (pkt.length < TS_PACKET_SIZE || pkt[0] !== TS_SYNC_BYTE) return null;
    const afc = (pkt[3] >> 4) & 0x03;
    if (afc !== 2 && afc !== 3) return null;
    const afLen = pkt[4];
    if (afLen < 7 || 5 + afLen > TS_PACKET_SIZE) return null;
    const flags = pkt[5];
    if ((flags & 0x10) === 0) return null; // PCR_flag not set

    const b0 = BigInt(pkt[6]);
    const b1 = BigInt(pkt[7]);
    const b2 = BigInt(pkt[8]);
    const b3 = BigInt(pkt[9]);
    const b4 = pkt[10];
    const b5 = pkt[11];
    const base = (b0 << 25n) | (b1 << 17n) | (b2 << 9n) | (b3 << 1n) | BigInt((b4 >> 7) & 1);
    const ext = ((b4 & 0x01) << 8) | b5;
    return { base, ext };
}

export function buildPcrAdaptationPacket(
    pid: number,
    pcrBase: bigint,
    pcrExt: number,
    cc: number,
    discontinuity = false
): Buffer {
    const pkt = Buffer.alloc(TS_PACKET_SIZE, 0xff);
    pkt[0] = TS_SYNC_BYTE;
    pkt[1] = (pid >> 8) & 0x1f;
    pkt[2] = pid & 0xff;
    // adaptation_field_control = 2 (adaptation only, NO payload -> CC must NOT increment)
    pkt[3] = 0x20 | (cc & 0x0f);
    pkt[4] = 183; // adaptation_field_length fills remaining 183 bytes
    pkt[5] = (discontinuity ? 0x80 : 0x00) | 0x10; // PCR_flag = 1

    const base = pcrBase & PCR_MASK_33;
    const ext = pcrExt & 0x1ff;
    pkt[6] = Number((base >> 25n) & 0xffn);
    pkt[7] = Number((base >> 17n) & 0xffn);
    pkt[8] = Number((base >> 9n) & 0xffn);
    pkt[9] = Number((base >> 1n) & 0xffn);
    pkt[10] = (Number(base & 1n) << 7) | 0x7e | ((ext >> 8) & 0x01);
    pkt[11] = ext & 0xff;
    return pkt;
}

export function extractPtsDtsFromTsPacket(pkt: Buffer): { pts?: bigint; dts?: bigint } {
    if (pkt.length < TS_PACKET_SIZE || pkt[0] !== TS_SYNC_BYTE) return {};
    const pusi = (pkt[1] & 0x40) !== 0;
    if (!pusi) return {};
    const afc = (pkt[3] >> 4) & 0x03;
    if (afc !== 1 && afc !== 3) return {};
    let offset = 4;
    if (afc === 3) {
        offset += 1 + pkt[4];
    }
    if (offset + 9 > TS_PACKET_SIZE) return {};
    if (pkt[offset] !== 0x00 || pkt[offset + 1] !== 0x00 || pkt[offset + 2] !== 0x01) return {};
    const ptsDtsFlags = (pkt[offset + 7] >> 6) & 0x03;
    if (ptsDtsFlags === 0 || ptsDtsFlags === 1) return {};

    const read33 = (p: number): bigint | undefined => {
        if (p + 5 > TS_PACKET_SIZE) return undefined;
        return (
            (BigInt((pkt[p] >> 1) & 0x07) << 30n) |
            (BigInt(pkt[p + 1]) << 22n) |
            (BigInt((pkt[p + 2] >> 1) & 0x7f) << 15n) |
            (BigInt(pkt[p + 3]) << 7n) |
            BigInt((pkt[p + 4] >> 1) & 0x7f)
        );
    };

    const pts = read33(offset + 9);
    const dts = ptsDtsFlags === 3 ? read33(offset + 14) : undefined;
    return { pts, dts };
}

function getTsPayloadSlice(pkt: Buffer): { payload: Buffer; pusi: boolean } | null {
    const pusi = (pkt[1] & 0x40) !== 0;
    const afc = (pkt[3] >> 4) & 0x03;
    if (afc === 0 || afc === 2) return null;
    let offset = 4;
    if (afc === 3) {
        offset += 1 + pkt[4];
    }
    if (offset >= TS_PACKET_SIZE) return null;
    return { payload: pkt.subarray(offset), pusi };
}

function stripPcrFlagFromAudioPacket(pkt: Buffer): void {
    const afc = (pkt[3] >> 4) & 0x03;
    if (afc !== 2 && afc !== 3) return;
    const afLen = pkt[4];
    if (afLen < 1 || 5 + afLen > TS_PACKET_SIZE) return;
    // Leave packet size untouched, just clear PCR_flag if a non-PCR PID carried one unexpectedly
    if ((pkt[5] & 0x10) !== 0) {
        pkt[5] &= ~0x10;
    }
}

export interface MpegTsExtractionStats {
    inputPackets: number;
    emittedAudioPackets: number;
    droppedVideoPackets: number;
    injectedPcrPackets: number;
    firstAudioPts?: bigint;
    lastAudioPts?: bigint;
    detectedCodecs: AudioCodecName[];
    audioPids: number[];
}

export class MpegTsAudioTransform extends Transform {
    private readonly source: AudioSourceName;
    private readonly state: TsSessionState;
    private readonly onError?: (err: Error) => void;
    private carry: Buffer = Buffer.alloc(0);
    private pmtBuf: Buffer = Buffer.alloc(0);
    private pmtExpectedLen = 0;

    private headersEmitted = false;
    private startupQueue: Buffer[] = [];
    private pendingFirstPcr: { base: bigint; ext: number } | null = null;
    private firstAudioPtsInSegment: bigint | undefined;
    private totalInputBytes = 0;
    private packetsSincePcrEmit = 0;

    public readonly stats: MpegTsExtractionStats = {
        inputPackets: 0,
        emittedAudioPackets: 0,
        droppedVideoPackets: 0,
        injectedPcrPackets: 0,
        detectedCodecs: [],
        audioPids: [],
    };

    constructor(source: AudioSourceName, state: TsSessionState, onError?: (err: Error) => void) {
        super();
        this.source = source;
        this.state = state;
        this.onError = onError;
    }

    private nextCc(pid: number): number {
        const cur = this.state.outputCc.get(pid) ?? 0;
        this.state.lastOutputCc.set(pid, cur);
        this.state.outputCc.set(pid, (cur + 1) & 0x0f);
        return cur;
    }

    private lastCc(pid: number): number {
        return this.state.lastOutputCc.get(pid) ?? 0;
    }

    private isAudioPid(pid: number): boolean {
        return this.state.audioStreams.some(s => s.pid === pid);
    }

    private emitPatAndPmt(): void {
        if (!this.state.pmtPid || !this.state.primaryAudioPid || this.state.audioStreams.length === 0) return;
        this.push(buildPatPacket(this.state.pmtPid, this.nextCc(0x0000), this.state.programNumber));
        this.push(
            buildPmtPacket(
                this.state.pmtPid,
                this.state.primaryAudioPid,
                this.state.audioStreams,
                this.nextCc(this.state.pmtPid),
                this.state.programNumber
            )
        );
    }

    private emitNormalizedPcr(base: bigint, ext: number): void {
        const audioPid = this.state.primaryAudioPid;
        if (audioPid === null) return;
        const masked = base & PCR_MASK_33;
        let emitBase = masked;
        let emitExt = ext & 0x1ff;
        let discontinuity = false;

        if (this.state.lastEmittedPcrBase !== null) {
            const prev = this.state.lastEmittedPcrBase;
            const delta = (masked - prev) & PCR_MASK_33;
            if (delta === 0n) {
                if (emitExt <= this.state.lastEmittedPcrExt) return;
            } else if (delta > 900000n && delta < (PCR_MOD_33 - 900000n)) {
                // > 10s jump -> explicit discontinuity
                discontinuity = true;
            } else if (delta >= (PCR_MOD_33 - 900000n)) {
                // Tiny negative jitter -> clamp monotonically
                emitBase = prev;
                emitExt = this.state.lastEmittedPcrExt;
                return;
            }
        }

        this.state.lastEmittedPcrBase = emitBase;
        this.state.lastEmittedPcrExt = emitExt;
        this.packetsSincePcrEmit = 0;
        this.stats.injectedPcrPackets++;
        this.push(buildPcrAdaptationPacket(audioPid, emitBase, emitExt, this.lastCc(audioPid), discontinuity));
    }

    private emitAudioPacket(pkt: Buffer): void {
        const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
        const afc = (pkt[3] >> 4) & 0x03;
        const out = Buffer.from(pkt);

        const { pts } = extractPtsDtsFromTsPacket(out);
        if (pts !== undefined) {
            if (this.stats.firstAudioPts === undefined) this.stats.firstAudioPts = pts;
            this.stats.lastAudioPts = pts;
        }

        if (this.state.pcrPid !== pid) {
            stripPcrFlagFromAudioPacket(out);
        } else {
            const pcr = extractPcrFromPacket(out);
            if (pcr) {
                this.state.lastEmittedPcrBase = pcr.base;
                this.state.lastEmittedPcrExt = pcr.ext;
                this.packetsSincePcrEmit = 0;
            }
        }

        const cc = (afc === 1 || afc === 3) ? this.nextCc(pid) : this.lastCc(pid);
        out[3] = (out[3] & 0xf0) | cc;
        this.stats.emittedAudioPackets++;
        this.packetsSincePcrEmit++;
        this.push(out);
    }

    private flushStartupQueue(): void {
        if (this.headersEmitted) return;
        if (!this.state.pmtPid || this.state.audioStreams.length === 0 || this.state.primaryAudioPid === null) {
            return;
        }
        this.headersEmitted = true;
        this.emitPatAndPmt();

        // Ensure an initial PCR is emitted before audio if PCR_PID was video (or absent)
        if (this.state.pcrPid !== this.state.primaryAudioPid) {
            if (this.pendingFirstPcr) {
                this.emitNormalizedPcr(this.pendingFirstPcr.base, this.pendingFirstPcr.ext);
                this.pendingFirstPcr = null;
            } else if (this.firstAudioPtsInSegment !== undefined) {
                const lead = this.firstAudioPtsInSegment >= 4500n ? this.firstAudioPtsInSegment - 4500n : 0n;
                this.emitNormalizedPcr(lead, 0);
            } else if (this.state.lastEmittedPcrBase !== null) {
                this.emitNormalizedPcr(this.state.lastEmittedPcrBase, this.state.lastEmittedPcrExt);
            }
        }

        for (const qPkt of this.startupQueue) {
            this.emitAudioPacket(qPkt);
        }
        this.startupQueue = [];
    }

    private handlePatPacket(pkt: Buffer): void {
        const slice = getTsPayloadSlice(pkt);
        if (!slice || !slice.pusi || slice.payload.length < 2) return;
        const ptr = slice.payload[0];
        const sec = slice.payload.subarray(1 + ptr);
        const programs = parsePatSection(sec);
        if (programs.size > 0) {
            const first = programs.entries().next().value as [number, number];
            this.state.programNumber = first[0];
            this.state.pmtPid = first[1];
        }
    }

    private handlePmtPacket(pkt: Buffer): void {
        const slice = getTsPayloadSlice(pkt);
        if (!slice) return;
        let payload = slice.payload;
        if (slice.pusi) {
            if (payload.length < 1) return;
            const ptr = payload[0];
            this.pmtBuf = Buffer.from(payload.subarray(1 + ptr));
            if (this.pmtBuf.length >= 3) {
                const secLen = ((this.pmtBuf[1] & 0x0f) << 8) | this.pmtBuf[2];
                this.pmtExpectedLen = 3 + secLen;
            } else {
                this.pmtExpectedLen = 0;
            }
        } else if (this.pmtBuf.length > 0) {
            this.pmtBuf = Buffer.concat([this.pmtBuf, payload]);
            if (this.pmtExpectedLen === 0 && this.pmtBuf.length >= 3) {
                const secLen = ((this.pmtBuf[1] & 0x0f) << 8) | this.pmtBuf[2];
                this.pmtExpectedLen = 3 + secLen;
            }
        }

        if (this.pmtExpectedLen > 0 && this.pmtBuf.length >= this.pmtExpectedLen) {
            const parsed = parsePmtSection(this.pmtBuf.subarray(0, this.pmtExpectedLen));
            this.pmtBuf = Buffer.alloc(0);
            this.pmtExpectedLen = 0;
            if (!parsed) return;

            const audioStreams = parsed.streams.filter(s => s.isAudio);
            const videoPids = new Set(parsed.streams.filter(s => s.isVideo).map(s => s.pid));
            if (audioStreams.length === 0) {
                throw new AudioExtractionError(
                    this.source,
                    'NO_AUDIO_TRACK',
                    'MPEG-TS PMT contains no supported audio tracks (video-only stream rejected)',
                    422,
                    'mpegts'
                );
            }

            this.state.programNumber = parsed.programNumber || this.state.programNumber;
            this.state.pcrPid = parsed.pcrPid;
            this.state.audioStreams = audioStreams;
            this.state.primaryAudioPid = audioStreams[0].pid;
            this.state.videoPids = videoPids;
            this.stats.audioPids = audioStreams.map(s => s.pid);
            this.stats.detectedCodecs = Array.from(new Set(audioStreams.map(s => s.codec)));
        }
    }

    private processPacket(pkt: Buffer): void {
        this.stats.inputPackets++;
        const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];

        if (pid === 0x0000) {
            this.handlePatPacket(pkt);
            return;
        }
        if (this.state.pmtPid !== null && pid === this.state.pmtPid) {
            this.handlePmtPacket(pkt);
            return;
        }

        // Capture PCR from source PCR_PID (even when PCR_PID is a video PID like 256!)
        if (this.state.pcrPid !== null && pid === this.state.pcrPid) {
            const pcr = extractPcrFromPacket(pkt);
            if (pcr) {
                this.state.lastSourcePcrBase = pcr.base;
                if (this.state.pcrPid !== this.state.primaryAudioPid) {
                    if (!this.headersEmitted) {
                        if (!this.pendingFirstPcr) this.pendingFirstPcr = pcr;
                    } else {
                        this.emitNormalizedPcr(pcr.base, pcr.ext);
                    }
                }
            }
        }

        if (this.isAudioPid(pid)) {
            const { pts } = extractPtsDtsFromTsPacket(pkt);
            if (pts !== undefined && this.firstAudioPtsInSegment === undefined) {
                this.firstAudioPtsInSegment = pts;
            }
            if (!this.headersEmitted) {
                this.startupQueue.push(Buffer.from(pkt));
                const readyWithPcr =
                    this.state.audioStreams.length > 0 &&
                    (this.pendingFirstPcr !== null ||
                        this.state.pcrPid === this.state.primaryAudioPid ||
                        this.startupQueue.length >= MAX_STARTUP_PACKETS);
                if (readyWithPcr) {
                    this.flushStartupQueue();
                }
            } else {
                // Periodically re-emit PCR from audio PTS only if source PCR_PID went silent for > 50 audio packets
                if (
                    this.packetsSincePcrEmit >= 50 &&
                    pts !== undefined &&
                    this.state.pcrPid !== this.state.primaryAudioPid
                ) {
                    const fallbackPcr = pts >= 4500n ? pts - 4500n : 0n;
                    this.emitNormalizedPcr(fallbackPcr, 0);
                }
                this.emitAudioPacket(pkt);
            }
            return;
        }

        if (this.state.videoPids.has(pid)) {
            this.stats.droppedVideoPackets++;
        }

        // If startup queue exceeded limit without PCR (e.g. PMT arrived early), flush anyway once audio tracks are known
        if (
            !this.headersEmitted &&
            this.state.audioStreams.length > 0 &&
            this.stats.inputPackets >= MAX_STARTUP_PACKETS
        ) {
            this.flushStartupQueue();
        }
    }

    _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
        try {
            this.totalInputBytes += chunk.length;
            this.carry = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : Buffer.from(chunk);

            let pos = 0;
            // Sync to 0x47 boundary
            while (pos + TS_PACKET_SIZE <= this.carry.length) {
                if (this.carry[pos] !== TS_SYNC_BYTE) {
                    const nextSync = this.carry.indexOf(TS_SYNC_BYTE, pos + 1);
                    if (nextSync < 0) {
                        pos = this.carry.length;
                        break;
                    }
                    pos = nextSync;
                    continue;
                }
                if (pos + TS_PACKET_SIZE < this.carry.length && this.carry[pos + TS_PACKET_SIZE] !== TS_SYNC_BYTE) {
                    // False 0x47 byte inside previous garbage; scan forward
                    pos++;
                    continue;
                }

                const pkt = this.carry.subarray(pos, pos + TS_PACKET_SIZE);
                this.processPacket(pkt);
                pos += TS_PACKET_SIZE;

                if (!this.headersEmitted && this.state.audioStreams.length === 0 && this.totalInputBytes > MAX_PSI_SEARCH_BYTES) {
                    throw new AudioExtractionError(
                        this.source,
                        'NO_AUDIO_TRACK',
                        'No PAT/PMT with audio tracks found within probe limit',
                        422,
                        'mpegts'
                    );
                }
            }

            this.carry = pos < this.carry.length ? Buffer.from(this.carry.subarray(pos)) : Buffer.alloc(0);
            callback();
        } catch (err: any) {
            const outErr = err instanceof Error ? err : new Error(String(err));
            this.onError?.(outErr);
            callback(outErr);
        }
    }

    _flush(callback: TransformCallback): void {
        try {
            if (!this.headersEmitted) {
                if (this.state.audioStreams.length === 0) {
                    throw new AudioExtractionError(
                        this.source,
                        'NO_AUDIO_TRACK',
                        'No PAT/PMT or audio stream detected in MPEG-TS segment',
                        422,
                        'mpegts'
                    );
                }
                this.flushStartupQueue();
            }
            if (this.stats.emittedAudioPackets === 0) {
                throw new AudioExtractionError(
                    this.source,
                    'NO_AUDIO_TRACK',
                    'MPEG-TS segment produced zero audio packets',
                    422,
                    'mpegts'
                );
            }
            callback();
        } catch (err: any) {
            const outErr = err instanceof Error ? err : new Error(String(err));
            this.onError?.(outErr);
            callback(outErr);
        }
    }
}
