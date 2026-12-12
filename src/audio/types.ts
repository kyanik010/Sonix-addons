export type AudioSourceName = 'nofreeze' | 'clean';

export type ManifestKind = 'master' | 'media' | 'raw-stream' | 'unknown';

export type SegmentContainerFormat =
    | 'mpegts'
    | 'fmp4-init'
    | 'fmp4-media'
    | 'aac-adts'
    | 'mp3'
    | 'unsupported';

export type AudioCodecName = 'aac' | 'aac-latm' | 'mp3' | 'mp2' | 'ac3' | 'eac3' | 'opus' | 'flac' | 'unknown';

export interface AudioTrackInfo {
    id: number; // MPEG-TS PID or ISOBMFF track_ID
    codec: AudioCodecName;
    streamType?: number; // MPEG-TS PMT stream_type
    fourcc?: string;     // ISOBMFF sample entry FourCC (e.g. mp4a, ec-3)
    language?: string;
    timescale?: number;
}

export interface HlsKeyInfo {
    method: 'NONE' | 'AES-128';
    keyResourceId?: string;
    keyUpstreamUrl?: string;
    ivHex?: string; // 0x... (optional explicit IV)
}

export interface TsElementaryStream {
    pid: number;
    streamType: number;
    esInfo: Buffer;
    isAudio: boolean;
    isVideo: boolean;
    codec: AudioCodecName;
    language?: string;
}

export interface TsSessionState {
    pmtPid: number | null;
    pcrPid: number | null;
    programNumber: number;
    audioStreams: TsElementaryStream[];
    primaryAudioPid: number | null;
    videoPids: Set<number>;
    outputCc: Map<number, number>; // PID -> next continuity counter (0..15)
    lastOutputCc: Map<number, number>; // PID -> last payload continuity counter (for afc=2)
    lastSourcePcrBase: bigint | null;
    lastEmittedPcrBase: bigint | null;
    lastEmittedPcrExt: number;
}

export interface Fmp4SessionState {
    audioTrackIds: Set<number>;
    audioTracks: AudioTrackInfo[];
    droppedVideoTrackIds: number[];
    initProcessed: boolean;
}

export interface AudioSessionState {
    source: AudioSourceName;
    manifestKind: ManifestKind;
    lastSegmentFormat?: SegmentContainerFormat;
    detectedTracks: AudioTrackInfo[];
    tsState: TsSessionState;
    fmp4State: Fmp4SessionState;
    keyCache: Map<string, Buffer>; // keyResourceId -> 16-byte AES-128 key
}

export function createInitialAudioSessionState(source: AudioSourceName): AudioSessionState {
    return {
        source,
        manifestKind: 'unknown',
        detectedTracks: [],
        tsState: {
            pmtPid: null,
            pcrPid: null,
            programNumber: 1,
            audioStreams: [],
            primaryAudioPid: null,
            videoPids: new Set<number>(),
            outputCc: new Map<number, number>(),
            lastOutputCc: new Map<number, number>(),
            lastSourcePcrBase: null,
            lastEmittedPcrBase: null,
            lastEmittedPcrExt: 0,
        },
        fmp4State: {
            audioTrackIds: new Set<number>(),
            audioTracks: [],
            droppedVideoTrackIds: [],
            initProcessed: false,
        },
        keyCache: new Map<string, Buffer>(),
    };
}

export type AudioExtractionErrorCode =
    | 'UNSUPPORTED_FORMAT'
    | 'UNSUPPORTED_ENCRYPTION'
    | 'NO_AUDIO_TRACK'
    | 'INVALID_CONTAINER'
    | 'SEGMENT_TOO_LARGE'
    | 'UPSTREAM_ERROR'
    | 'EXTRACTION_FAILED';

export class AudioExtractionError extends Error {
    public readonly source: AudioSourceName;
    public readonly code: AudioExtractionErrorCode;
    public readonly status: number;
    public readonly stage: string;

    constructor(
        source: AudioSourceName,
        code: AudioExtractionErrorCode,
        message: string,
        status = 422,
        stage = 'extract'
    ) {
        const label = source === 'nofreeze' ? 'NoFreeze' : 'Vavoo Clean';
        super(`${label} audio extraction failed (${code}): ${message}`);
        this.name = 'AudioExtractionError';
        this.source = source;
        this.code = code;
        this.status = status;
        this.stage = stage;
    }
}

export interface AudioLogFields {
    source: AudioSourceName;
    stage: string;
    manifestType?: ManifestKind | string;
    segmentType?: SegmentContainerFormat | string;
    audioTracksCount?: number;
    codecs?: string[];
    status: 'ok' | 'started' | 'failed';
    reason?: string;
    detail?: string;
}

export function logAudioEvent(fields: AudioLogFields): void {
    if (process.env.VAVOO_DEBUG === '0' && fields.status !== 'failed') return;
    try {
        const parts: string[] = [
            `source=${fields.source}`,
            `stage=${fields.stage}`,
            `status=${fields.status}`,
        ];
        if (fields.manifestType) parts.push(`manifest=${fields.manifestType}`);
        if (fields.segmentType) parts.push(`segment=${fields.segmentType}`);
        if (typeof fields.audioTracksCount === 'number') parts.push(`audioTracks=${fields.audioTracksCount}`);
        if (fields.codecs && fields.codecs.length) parts.push(`codecs=${fields.codecs.join(',')}`);
        if (fields.reason) parts.push(`reason=${JSON.stringify(fields.reason)}`);
        if (fields.detail) parts.push(`detail=${JSON.stringify(fields.detail)}`);
        const line = `[AUDIO_ENGINE] ${parts.join(' ')}`;
        if (fields.status === 'failed') console.error(line);
        else console.log(line);
    } catch { }
}
