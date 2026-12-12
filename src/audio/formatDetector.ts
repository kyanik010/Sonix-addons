import { ManifestKind, SegmentContainerFormat } from './types';

const VIDEO_CODEC_PREFIXES = [
    'avc1', 'avc2', 'avc3', 'avc4',
    'hvc1', 'hev1', 'dvh1', 'dvhe',
    'mp4v', 'vp08', 'vp09', 'vp8', 'vp9',
    'av01', 'theora', 'vc-1',
];

const AUDIO_CODEC_PREFIXES = [
    'mp4a', 'ac-3', 'ec-3', 'ac-4', 'mlpa',
    'opus', 'flac', 'mp3', 'vorbis', 'alac',
];

export function detectManifestKind(rawText: string): ManifestKind {
    const trimmed = (rawText || '').trimStart();
    if (!trimmed.toUpperCase().startsWith('#EXTM3U')) {
        return 'unknown';
    }
    const upper = trimmed.toUpperCase();
    if (upper.includes('#EXT-X-STREAM-INF:') || upper.includes('#EXT-X-I-FRAME-STREAM-INF:')) {
        return 'master';
    }
    if (upper.includes('#EXT-X-MEDIA:') && !upper.includes('#EXTINF:')) {
        return 'master';
    }
    if (upper.includes('#EXTINF:') || upper.includes('#EXT-X-TARGETDURATION:') || upper.includes('#EXT-X-MAP:')) {
        return 'media';
    }
    // Single-line or header-only playlist fallback
    const nonCommentLines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    if (nonCommentLines.some(l => /\.m3u8?(?:$|[?#])/i.test(l))) {
        return 'master';
    }
    return 'media';
}

export function looksLikeMpegTsBuffer(buf: Buffer): boolean {
    if (!buf || buf.length < 188) {
        // Short probe fallback for tiny buffers (must still start with sync byte 0x47 and not text)
        return !!buf && buf.length >= 4 && buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47);
    }
    const maxOffset = Math.min(buf.length - 189, 376);
    for (let i = 0; i <= maxOffset; i++) {
        if (buf[i] === 0x47 && buf[i + 188] === 0x47) {
            if (i + 376 < buf.length && buf[i + 376] !== 0x47) continue;
            return true;
        }
    }
    return false;
}

export function looksLikeAdtsAac(buf: Buffer): boolean {
    if (!buf || buf.length < 7) return false;
    let offset = 0;
    // Skip optional ID3v2 tag before ADTS frame
    if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
        const size =
            ((buf[6] & 0x7f) << 21) |
            ((buf[7] & 0x7f) << 14) |
            ((buf[8] & 0x7f) << 7) |
            (buf[9] & 0x7f);
        offset = 10 + size;
        if (offset + 7 > buf.length) return true; // ID3 header + remaining audio frames in next chunk
    }
    return (
        offset + 1 < buf.length &&
        buf[offset] === 0xff &&
        (buf[offset + 1] & 0xf6) === 0xf0
    );
}

export function looksLikeMp3(buf: Buffer): boolean {
    if (!buf || buf.length < 4) return false;
    let offset = 0;
    if (buf.length >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
        const size =
            ((buf[6] & 0x7f) << 21) |
            ((buf[7] & 0x7f) << 14) |
            ((buf[8] & 0x7f) << 7) |
            (buf[9] & 0x7f);
        offset = 10 + size;
        if (offset + 2 > buf.length) return false;
    }
    if (offset + 1 >= buf.length) return false;
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const layer = (b1 >> 1) & 0x03;
    // Sync word 11 bits (0xFFE0), MPEG audio layer != 00 (01 = Layer III, 10 = Layer II, 11 = Layer I)
    return b0 === 0xff && (b1 & 0xe0) === 0xe0 && layer !== 0 && layer !== 3;
}

function readTopLevelIsoBoxTypes(buf: Buffer): string[] {
    const types: string[] = [];
    let pos = 0;
    while (pos + 8 <= buf.length && types.length < 8) {
        const size32 = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        if (!/^[a-zA-Z0-9 _-]{4}$/.test(type)) break;
        types.push(type);
        let boxSize = size32;
        if (size32 === 1) {
            if (pos + 16 > buf.length) break;
            const hi = buf.readUInt32BE(pos + 8);
            const lo = buf.readUInt32BE(pos + 12);
            boxSize = hi * 0x100000000 + lo;
        } else if (size32 === 0) {
            break;
        }
        if (boxSize < 8) break;
        pos += boxSize;
    }
    return types;
}

export function detectContainerFormat(
    buf: Buffer,
    contentType?: string,
    filenameHint?: string,
    isMapSegment = false
): SegmentContainerFormat {
    const ct = (contentType || '').toLowerCase();
    const hint = (filenameHint || '').toLowerCase();

    if (buf && buf.length > 0) {
        const boxTypes = readTopLevelIsoBoxTypes(buf);
        if (boxTypes.length > 0) {
            if (boxTypes.includes('moov') || (boxTypes.includes('ftyp') && (isMapSegment || !boxTypes.includes('moof')))) {
                return 'fmp4-init';
            }
            if (boxTypes.includes('moof') || boxTypes.includes('styp') || boxTypes.includes('sidx') || boxTypes.includes('mdat')) {
                return 'fmp4-media';
            }
        }
        if (looksLikeMpegTsBuffer(buf)) {
            return 'mpegts';
        }
        if (looksLikeAdtsAac(buf)) {
            return 'aac-adts';
        }
        if (looksLikeMp3(buf)) {
            return 'mp3';
        }
        // Reject HTML/JSON/text payloads explicitly
        const prefix = buf.slice(0, 64).toString('utf8').trimStart().toLowerCase();
        if (
            prefix.startsWith('<!doctype') ||
            prefix.startsWith('<html') ||
            prefix.startsWith('{') ||
            prefix.startsWith('[') ||
            prefix.startsWith('#extm3u')
        ) {
            return 'unsupported';
        }
    }

    if (isMapSegment && (ct.includes('mp4') || hint.endsWith('.mp4') || hint.endsWith('.m4s'))) {
        return 'fmp4-init';
    }
    if (ct.includes('audio/aac') || ct.includes('audio/aacp') || hint.endsWith('.aac')) {
        return 'aac-adts';
    }
    if (ct.includes('audio/mpeg') || hint.endsWith('.mp3')) {
        return 'mp3';
    }
    if (ct.includes('mp2t') || hint.endsWith('.ts')) {
        return 'mpegts';
    }
    return 'unsupported';
}

export function isVideoCodecToken(codec: string): boolean {
    const c = codec.trim().toLowerCase();
    return VIDEO_CODEC_PREFIXES.some(p => c === p || c.startsWith(`${p}.`));
}

export function isAudioCodecToken(codec: string): boolean {
    const c = codec.trim().toLowerCase();
    return AUDIO_CODEC_PREFIXES.some(p => c === p || c.startsWith(`${p}.`));
}

export function filterAudioOnlyCodecsAttr(codecsAttr: string): string {
    const parts = codecsAttr
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    const kept = parts.filter(c => !isVideoCodecToken(c) && (isAudioCodecToken(c) || !c.includes('video')));
    return kept.length > 0 ? kept.join(',') : 'mp4a.40.2';
}
