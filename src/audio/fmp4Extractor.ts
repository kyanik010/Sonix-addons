import { AudioCodecName, AudioExtractionError, AudioSourceName, AudioTrackInfo } from './types';

export interface IsoBox {
    type: string;
    start: number;
    end: number;
    headerSize: number;
    payloadStart: number;
    payloadEnd: number;
}

export function parseIsoBoxes(buf: Buffer, start = 0, end = buf.length): IsoBox[] {
    const boxes: IsoBox[] = [];
    let pos = start;
    while (pos + 8 <= end) {
        const size32 = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        if (!/^[a-zA-Z0-9 _-]{4}$/.test(type)) break;

        let headerSize = 8;
        let boxSize = size32;
        if (size32 === 1) {
            if (pos + 16 > end) break;
            const hi = buf.readUInt32BE(pos + 8);
            const lo = buf.readUInt32BE(pos + 12);
            boxSize = hi * 0x100000000 + lo;
            headerSize = 16;
        } else if (size32 === 0) {
            boxSize = end - pos;
        }

        if (boxSize < headerSize || pos + boxSize > end) break;
        boxes.push({
            type,
            start: pos,
            end: pos + boxSize,
            headerSize,
            payloadStart: pos + headerSize,
            payloadEnd: pos + boxSize,
        });
        pos += boxSize;
    }
    return boxes;
}

function makeIsoBox(type: string, payloadParts: Buffer[]): Buffer {
    const payload = payloadParts.length === 1 ? payloadParts[0] : Buffer.concat(payloadParts);
    const out = Buffer.allocUnsafe(8 + payload.length);
    out.writeUInt32BE(8 + payload.length, 0);
    out.write(type, 4, 4, 'ascii');
    payload.copy(out, 8);
    return out;
}

function findChildBox(buf: Buffer, parent: IsoBox, type: string): IsoBox | undefined {
    const children = parseIsoBoxes(buf, parent.payloadStart, parent.payloadEnd);
    return children.find(c => c.type === type);
}

function mapFourccToCodec(fourcc: string): AudioCodecName {
    const f = fourcc.trim().toLowerCase();
    if (f === 'mp4a') return 'aac';
    if (f === 'ac-3') return 'ac3';
    if (f === 'ec-3') return 'eac3';
    if (f === 'opus') return 'opus';
    if (f === 'flac') return 'flac';
    if (f === '.mp3') return 'mp3';
    return 'unknown';
}

function parseTrackMetadata(buf: Buffer, trak: IsoBox): {
    trackId: number;
    handlerType: string;
    fourcc?: string;
    codec: AudioCodecName;
    timescale?: number;
    language?: string;
} | null {
    const tkhd = findChildBox(buf, trak, 'tkhd');
    if (!tkhd || tkhd.payloadEnd - tkhd.payloadStart < 20) return null;
    const tkhdVer = buf[tkhd.payloadStart];
    const trackIdOffset = tkhdVer === 1 ? tkhd.payloadStart + 20 : tkhd.payloadStart + 12;
    if (trackIdOffset + 4 > tkhd.payloadEnd) return null;
    const trackId = buf.readUInt32BE(trackIdOffset);

    const mdia = findChildBox(buf, trak, 'mdia');
    if (!mdia) return null;
    const hdlr = findChildBox(buf, mdia, 'hdlr');
    if (!hdlr || hdlr.payloadEnd - hdlr.payloadStart < 12) return null;
    const handlerType = buf.toString('ascii', hdlr.payloadStart + 8, hdlr.payloadStart + 12);

    let timescale: number | undefined;
    let language: string | undefined;
    const mdhd = findChildBox(buf, mdia, 'mdhd');
    if (mdhd && mdhd.payloadEnd - mdhd.payloadStart >= 16) {
        const mdhdVer = buf[mdhd.payloadStart];
        const tsOff = mdhdVer === 1 ? mdhd.payloadStart + 20 : mdhd.payloadStart + 12;
        if (tsOff + 6 <= mdhd.payloadEnd) {
            timescale = buf.readUInt32BE(tsOff);
            const langOff = mdhdVer === 1 ? mdhd.payloadStart + 28 : mdhd.payloadStart + 20;
            if (langOff + 2 <= mdhd.payloadEnd) {
                const packed = buf.readUInt16BE(langOff);
                const c1 = ((packed >> 10) & 0x1f) + 0x60;
                const c2 = ((packed >> 5) & 0x1f) + 0x60;
                const c3 = (packed & 0x1f) + 0x60;
                if (c1 >= 0x61 && c2 >= 0x61 && c3 >= 0x61) {
                    const lang = String.fromCharCode(c1, c2, c3);
                    if (lang !== 'und') language = lang;
                }
            }
        }
    }

    let fourcc: string | undefined;
    const minf = findChildBox(buf, mdia, 'minf');
    const stbl = minf ? findChildBox(buf, minf, 'stbl') : undefined;
    const stsd = stbl ? findChildBox(buf, stbl, 'stsd') : undefined;
    if (stsd && stsd.payloadEnd - stsd.payloadStart >= 16) {
        const entries = parseIsoBoxes(buf, stsd.payloadStart + 8, stsd.payloadEnd);
        if (entries.length > 0) {
            fourcc = entries[0].type;
        }
    }

    return {
        trackId,
        handlerType,
        fourcc,
        codec: fourcc ? mapFourccToCodec(fourcc) : 'unknown',
        timescale,
        language,
    };
}

export interface Fmp4InitExtractionResult {
    initBuffer: Buffer;
    audioTracks: AudioTrackInfo[];
    droppedVideoTrackIds: number[];
}

export function extractFmp4InitAudio(buf: Buffer, source: AudioSourceName): Fmp4InitExtractionResult {
    const topBoxes = parseIsoBoxes(buf);
    const moov = topBoxes.find(b => b.type === 'moov');
    if (!moov) {
        throw new AudioExtractionError(source, 'INVALID_CONTAINER', 'fMP4 initialization segment missing moov box', 422, 'fmp4-init');
    }

    const moovChildren = parseIsoBoxes(buf, moov.payloadStart, moov.payloadEnd);
    const audioTracks: AudioTrackInfo[] = [];
    const audioTrackIds = new Set<number>();
    const droppedVideoTrackIds: number[] = [];

    const rebuiltMoovParts: Buffer[] = [];
    let mvexBox: IsoBox | undefined;

    for (const child of moovChildren) {
        if (child.type === 'trak') {
            const meta = parseTrackMetadata(buf, child);
            if (!meta) continue;
            if (meta.handlerType === 'soun') {
                audioTrackIds.add(meta.trackId);
                audioTracks.push({
                    id: meta.trackId,
                    codec: meta.codec,
                    fourcc: meta.fourcc,
                    language: meta.language,
                    timescale: meta.timescale,
                });
                rebuiltMoovParts.push(Buffer.from(buf.subarray(child.start, child.end)));
            } else if (meta.handlerType === 'vide') {
                droppedVideoTrackIds.push(meta.trackId);
            }
        } else if (child.type === 'mvex') {
            mvexBox = child;
        } else {
            rebuiltMoovParts.push(Buffer.from(buf.subarray(child.start, child.end)));
        }
    }

    if (audioTracks.length === 0) {
        throw new AudioExtractionError(
            source,
            'NO_AUDIO_TRACK',
            'fMP4 initialization segment contains no audio (soun) tracks',
            422,
            'fmp4-init'
        );
    }

    if (mvexBox) {
        const mvexChildren = parseIsoBoxes(buf, mvexBox.payloadStart, mvexBox.payloadEnd);
        const keptMvex: Buffer[] = [];
        for (const mc of mvexChildren) {
            if (mc.type === 'trex') {
                if (mc.payloadEnd - mc.payloadStart >= 8) {
                    const tid = buf.readUInt32BE(mc.payloadStart + 4);
                    if (audioTrackIds.has(tid)) {
                        keptMvex.push(Buffer.from(buf.subarray(mc.start, mc.end)));
                    }
                }
            } else {
                keptMvex.push(Buffer.from(buf.subarray(mc.start, mc.end)));
            }
        }
        if (keptMvex.length > 0) {
            rebuiltMoovParts.push(makeIsoBox('mvex', keptMvex));
        }
    }

    const rebuiltMoov = makeIsoBox('moov', rebuiltMoovParts);
    const outTop: Buffer[] = [];
    for (const tb of topBoxes) {
        if (tb.type === 'ftyp') {
            outTop.push(Buffer.from(buf.subarray(tb.start, tb.end)));
        } else if (tb.type === 'moov') {
            outTop.push(rebuiltMoov);
        }
    }

    return {
        initBuffer: Buffer.concat(outTop),
        audioTracks,
        droppedVideoTrackIds,
    };
}

interface ParsedTfhd {
    trackId: number;
    flags: number;
    baseDataOffset?: number;
    defaultSampleSize: number;
    rebuiltTfhd: Buffer;
}

function parseAndRebuildTfhd(buf: Buffer, tfhd: IsoBox): ParsedTfhd | null {
    if (tfhd.payloadEnd - tfhd.payloadStart < 8) return null;
    const version = buf[tfhd.payloadStart];
    const flags =
        (buf[tfhd.payloadStart + 1] << 16) |
        (buf[tfhd.payloadStart + 2] << 8) |
        buf[tfhd.payloadStart + 3];
    const trackId = buf.readUInt32BE(tfhd.payloadStart + 4);
    let cursor = tfhd.payloadStart + 8;

    let baseDataOffset: number | undefined;
    if ((flags & 0x000001) !== 0) {
        if (cursor + 8 > tfhd.payloadEnd) return null;
        const hi = buf.readUInt32BE(cursor);
        const lo = buf.readUInt32BE(cursor + 4);
        baseDataOffset = hi * 0x100000000 + lo;
        cursor += 8;
    }

    const trailingStart = cursor;
    let defaultSampleSize = 0;
    if ((flags & 0x000002) !== 0) cursor += 4; // sample_description_index
    if ((flags & 0x000008) !== 0) cursor += 4; // default_sample_duration
    if ((flags & 0x000010) !== 0) {
        if (cursor + 4 <= tfhd.payloadEnd) {
            defaultSampleSize = buf.readUInt32BE(cursor);
        }
        cursor += 4;
    }

    // Rebuild tfhd with default-base-is-moof (0x020000) set and base-data-offset-present (0x000001) cleared
    const newFlags = (flags & ~0x000001) | 0x020000;
    const trailingBytes = buf.subarray(trailingStart, tfhd.payloadEnd);
    const payload = Buffer.allocUnsafe(8 + trailingBytes.length);
    payload[0] = version;
    payload[1] = (newFlags >> 16) & 0xff;
    payload[2] = (newFlags >> 8) & 0xff;
    payload[3] = newFlags & 0xff;
    payload.writeUInt32BE(trackId, 4);
    trailingBytes.copy(payload, 8);

    return {
        trackId,
        flags,
        baseDataOffset,
        defaultSampleSize,
        rebuiltTfhd: makeIsoBox('tfhd', [payload]),
    };
}

interface ParsedTrun {
    sampleCount: number;
    hasDataOffset: boolean;
    dataOffset: number;
    totalSampleBytes: number;
    buildRebuiltTrun: (newDataOffset: number) => Buffer;
}

function parseTrun(buf: Buffer, trun: IsoBox, defaultSampleSize: number): ParsedTrun | null {
    if (trun.payloadEnd - trun.payloadStart < 8) return null;
    const version = buf[trun.payloadStart];
    const flags =
        (buf[trun.payloadStart + 1] << 16) |
        (buf[trun.payloadStart + 2] << 8) |
        buf[trun.payloadStart + 3];
    const sampleCount = buf.readUInt32BE(trun.payloadStart + 4);

    let p = trun.payloadStart + 8;
    const hasDataOffset = (flags & 0x000001) !== 0;
    let dataOffset = 0;
    if (hasDataOffset) {
        if (p + 4 > trun.payloadEnd) return null;
        dataOffset = buf.readInt32BE(p);
        p += 4;
    }

    const restStart = p;
    if ((flags & 0x000004) !== 0) p += 4; // first_sample_flags

    let totalSampleBytes = 0;
    for (let i = 0; i < sampleCount; i++) {
        if ((flags & 0x000100) !== 0) p += 4; // sample_duration
        if ((flags & 0x000200) !== 0) {
            if (p + 4 > trun.payloadEnd) return null;
            totalSampleBytes += buf.readUInt32BE(p);
            p += 4;
        } else {
            totalSampleBytes += defaultSampleSize;
        }
        if ((flags & 0x000400) !== 0) p += 4; // sample_flags
        if ((flags & 0x000800) !== 0) p += 4; // sample_composition_time_offset
    }

    const trailingBytes = buf.subarray(restStart, trun.payloadEnd);
    const newFlags = flags | 0x000001; // always include explicit data_offset

    return {
        sampleCount,
        hasDataOffset,
        dataOffset,
        totalSampleBytes,
        buildRebuiltTrun: (newDataOffset: number): Buffer => {
            const payload = Buffer.allocUnsafe(12 + trailingBytes.length);
            payload[0] = version;
            payload[1] = (newFlags >> 16) & 0xff;
            payload[2] = (newFlags >> 8) & 0xff;
            payload[3] = newFlags & 0xff;
            payload.writeUInt32BE(sampleCount, 4);
            payload.writeInt32BE(newDataOffset, 8);
            trailingBytes.copy(payload, 12);
            return makeIsoBox('trun', [payload]);
        },
    };
}

function readTfdtDecodeTime(buf: Buffer, tfdt: IsoBox): bigint | undefined {
    if (tfdt.payloadEnd - tfdt.payloadStart < 8) return undefined;
    const version = buf[tfdt.payloadStart];
    if (version === 1) {
        if (tfdt.payloadEnd - tfdt.payloadStart < 12) return undefined;
        const hi = BigInt(buf.readUInt32BE(tfdt.payloadStart + 4));
        const lo = BigInt(buf.readUInt32BE(tfdt.payloadStart + 8));
        return (hi << 32n) | lo;
    }
    return BigInt(buf.readUInt32BE(tfdt.payloadStart + 4));
}

export interface Fmp4MediaExtractionResult {
    mediaBuffer: Buffer;
    sampleCount: number;
    firstDecodeTime?: bigint;
}

export function extractFmp4MediaAudio(
    buf: Buffer,
    audioTrackIds: Set<number>,
    source: AudioSourceName
): Fmp4MediaExtractionResult {
    if (audioTrackIds.size === 0) {
        throw new AudioExtractionError(
            source,
            'NO_AUDIO_TRACK',
            'No audio track IDs registered from initialization segment',
            422,
            'fmp4-media'
        );
    }

    const topBoxes = parseIsoBoxes(buf);
    const outChunks: Buffer[] = [];
    let totalSamples = 0;
    let firstDecodeTime: bigint | undefined;

    for (let i = 0; i < topBoxes.length; i++) {
        const box = topBoxes[i];
        if (box.type === 'styp') {
            outChunks.push(Buffer.from(buf.subarray(box.start, box.end)));
            continue;
        }
        if (box.type === 'emsg') {
            outChunks.push(Buffer.from(buf.subarray(box.start, box.end)));
            continue;
        }
        if (box.type !== 'moof') {
            // Skip sidx (byte offsets change) and standalone video mdat
            continue;
        }

        const mdat = topBoxes[i + 1];
        if (!mdat || mdat.type !== 'mdat') {
            throw new AudioExtractionError(source, 'INVALID_CONTAINER', 'fMP4 moof box missing following mdat box', 422, 'fmp4-media');
        }
        i++; // consume mdat pair

        const moofChildren = parseIsoBoxes(buf, box.payloadStart, box.payloadEnd);
        const mfhd = moofChildren.find(c => c.type === 'mfhd');
        const trafs = moofChildren.filter(c => c.type === 'traf');

        const audioDataParts: Buffer[] = [];
        let audioOffsetInMdat = 0;

        interface PendingTraf {
            tfhdBox: Buffer;
            otherChildren: Buffer[];
            truns: Array<{ parsed: ParsedTrun; relMdatOffset: number }>;
        }
        const pendingTrafs: PendingTraf[] = [];

        for (const traf of trafs) {
            const trafChildren = parseIsoBoxes(buf, traf.payloadStart, traf.payloadEnd);
            const tfhdBox = trafChildren.find(c => c.type === 'tfhd');
            if (!tfhdBox) continue;
            const tfhd = parseAndRebuildTfhd(buf, tfhdBox);
            if (!tfhd || !audioTrackIds.has(tfhd.trackId)) {
                continue; // Drop non-audio (video/subtitle) track fragment!
            }

            const tfdtBox = trafChildren.find(c => c.type === 'tfdt');
            if (tfdtBox && firstDecodeTime === undefined) {
                firstDecodeTime = readTfdtDecodeTime(buf, tfdtBox);
            }

            const baseOffset =
                (tfhd.flags & 0x000001) !== 0 && tfhd.baseDataOffset !== undefined && tfhd.baseDataOffset <= buf.length
                    ? tfhd.baseDataOffset
                    : box.start;

            const otherChildren: Buffer[] = [];
            const trunEntries: Array<{ parsed: ParsedTrun; relMdatOffset: number }> = [];
            let runningOffset = mdat.payloadStart;

            for (const tc of trafChildren) {
                if (tc.type === 'tfhd') continue;
                if (tc.type === 'trun') {
                    const parsed = parseTrun(buf, tc, tfhd.defaultSampleSize);
                    if (!parsed) {
                        throw new AudioExtractionError(source, 'INVALID_CONTAINER', 'Malformed trun box in fMP4 audio track', 422, 'fmp4-media');
                    }
                    const srcStart = parsed.hasDataOffset ? baseOffset + parsed.dataOffset : runningOffset;
                    const srcEnd = srcStart + parsed.totalSampleBytes;
                    if (srcStart < mdat.payloadStart || srcEnd > mdat.payloadEnd) {
                        throw new AudioExtractionError(source, 'INVALID_CONTAINER', 'fMP4 audio sample byte range exceeds mdat bounds', 422, 'fmp4-media');
                    }
                    const slice = Buffer.from(buf.subarray(srcStart, srcEnd));
                    audioDataParts.push(slice);
                    trunEntries.push({ parsed, relMdatOffset: audioOffsetInMdat });
                    audioOffsetInMdat += slice.length;
                    runningOffset = srcEnd;
                    totalSamples += parsed.sampleCount;
                } else {
                    otherChildren.push(Buffer.from(buf.subarray(tc.start, tc.end)));
                }
            }

            pendingTrafs.push({
                tfhdBox: tfhd.rebuiltTfhd,
                otherChildren,
                truns: trunEntries,
            });
        }

        if (pendingTrafs.length === 0) {
            throw new AudioExtractionError(
                source,
                'NO_AUDIO_TRACK',
                'fMP4 media segment contains no audio track fragments',
                422,
                'fmp4-media'
            );
        }

        // First compute exact rebuilt moof size using dummy 0 data_offset (size is invariant to offset value)
        const measureTraf = (pt: PendingTraf, moofSizeForPatch: number): Buffer => {
            const trunBufs = pt.truns.map(t => t.parsed.buildRebuiltTrun(moofSizeForPatch + 8 + t.relMdatOffset));
            return makeIsoBox('traf', [pt.tfhdBox, ...pt.otherChildren, ...trunBufs]);
        };

        const mfhdBuf = mfhd ? Buffer.from(buf.subarray(mfhd.start, mfhd.end)) : Buffer.alloc(0);
        const dummyTrafBufs = pendingTrafs.map(pt => measureTraf(pt, 0));
        const rebuiltMoofSize = 8 + mfhdBuf.length + dummyTrafBufs.reduce((acc, b) => acc + b.length, 0);

        const finalTrafBufs = pendingTrafs.map(pt => measureTraf(pt, rebuiltMoofSize));
        const finalMoof = makeIsoBox('moof', mfhdBuf.length ? [mfhdBuf, ...finalTrafBufs] : finalTrafBufs);
        const finalMdat = makeIsoBox('mdat', audioDataParts);

        outChunks.push(finalMoof, finalMdat);
    }

    if (totalSamples === 0 || outChunks.length === 0) {
        throw new AudioExtractionError(
            source,
            'NO_AUDIO_TRACK',
            'fMP4 media segment produced zero audio samples',
            422,
            'fmp4-media'
        );
    }

    return {
        mediaBuffer: Buffer.concat(outChunks),
        sampleCount: totalSamples,
        firstDecodeTime,
    };
}
