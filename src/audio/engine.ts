import crypto from 'crypto';
import { PassThrough, Readable, Transform, pipeline } from 'stream';
import {
    AudioExtractionError,
    AudioSessionState,
    AudioSourceName,
    HlsKeyInfo,
    SegmentContainerFormat,
    logAudioEvent,
} from './types';
import { detectContainerFormat, looksLikeAdtsAac, looksLikeMp3, looksLikeMpegTsBuffer } from './formatDetector';
import {
    FormatProxyUrlFn,
    RegisterResourceFn,
    RewrittenManifestResult,
    rewriteHlsManifestForAudio,
} from './manifestProcessor';
import { MpegTsAudioTransform } from './mpegTsExtractor';
import { extractFmp4InitAudio, extractFmp4MediaAudio } from './fmp4Extractor';

const DEFAULT_MAX_SEGMENT_BYTES = Math.max(
    1024 * 1024,
    Number(process.env.AUDIO_MAX_SEGMENT_BYTES || 32 * 1024 * 1024) || 32 * 1024 * 1024
);
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const PROBE_READ_BYTES = 8192;

export function deriveHlsAes128Iv(ivHex: string | undefined, mediaSequence: number): Buffer {
    if (ivHex) {
        const clean = ivHex.replace(/^0x/i, '').padStart(32, '0').slice(-32);
        return Buffer.from(clean, 'hex');
    }
    const iv = Buffer.alloc(16, 0);
    const seq = BigInt(Math.max(0, mediaSequence));
    iv.writeBigUInt64BE(seq, 8);
    return iv;
}

export interface ProbeResponseResult {
    kind: 'manifest' | 'raw-stream';
    rawText?: string;
    rawFormat?: SegmentContainerFormat;
}

export async function readBoundedManifestOrProbeStream(
    res: any,
    source: AudioSourceName,
    contentType: string
): Promise<ProbeResponseResult> {
    const ct = (contentType || '').toLowerCase();
    const body = res?.body;

    // Mock responses in unit tests may only implement .buffer() / .text() without a Node Readable body
    if (!body || typeof body.on !== 'function') {
        const buf: Buffer = typeof res.buffer === 'function'
            ? await res.buffer()
            : Buffer.from(await res.arrayBuffer());
        if (!ct.includes('mpegurl') && looksLikeMpegTsBuffer(buf)) {
            return { kind: 'raw-stream', rawFormat: 'mpegts' };
        }
        if (!ct.includes('mpegurl') && looksLikeAdtsAac(buf)) {
            return { kind: 'raw-stream', rawFormat: 'aac-adts' };
        }
        if (!ct.includes('mpegurl') && looksLikeMp3(buf)) {
            return { kind: 'raw-stream', rawFormat: 'mp3' };
        }
        return { kind: 'manifest', rawText: buf.toString('utf8') };
    }

    return await new Promise<ProbeResponseResult>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        let decidedManifest = ct.includes('mpegurl');

        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            cleanup();
            fn();
        };

        const cleanup = () => {
            body.removeListener('data', onData);
            body.removeListener('end', onEnd);
            body.removeListener('error', onError);
        };

        const onError = (err: Error) => {
            finish(() => reject(new AudioExtractionError(source, 'UPSTREAM_ERROR', err?.message || 'Stream read failed', 502, 'manifest')));
        };

        const onData = (chunk: Buffer) => {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(b);
            total += b.length;

            if (!decidedManifest && total >= 16) {
                const probe = Buffer.concat(chunks);
                const headText = probe.subarray(0, 64).toString('utf8').trimStart().toUpperCase();
                if (headText.startsWith('#EXTM3U')) {
                    decidedManifest = true;
                } else if (looksLikeMpegTsBuffer(probe)) {
                    try { body.destroy?.(); } catch { }
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'mpegts' }));
                } else if (looksLikeAdtsAac(probe)) {
                    try { body.destroy?.(); } catch { }
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'aac-adts' }));
                } else if (looksLikeMp3(probe)) {
                    try { body.destroy?.(); } catch { }
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'mp3' }));
                } else if (total >= PROBE_READ_BYTES) {
                    try { body.destroy?.(); } catch { }
                    return finish(() => reject(new AudioExtractionError(
                        source,
                        'UNSUPPORTED_FORMAT',
                        'Upstream returned non-HLS, non-TS/audio content',
                        502,
                        'manifest'
                    )));
                }
            }

            if (total > MAX_PLAYLIST_BYTES) {
                try { body.destroy?.(); } catch { }
                return finish(() => reject(new AudioExtractionError(
                    source,
                    'SEGMENT_TOO_LARGE',
                    'HLS manifest exceeded maximum allowed size',
                    502,
                    'manifest'
                )));
            }
        };

        const onEnd = () => {
            const buf = Buffer.concat(chunks);
            if (!decidedManifest) {
                if (looksLikeMpegTsBuffer(buf)) {
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'mpegts' }));
                }
                if (looksLikeAdtsAac(buf)) {
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'aac-adts' }));
                }
                if (looksLikeMp3(buf)) {
                    return finish(() => resolve({ kind: 'raw-stream', rawFormat: 'mp3' }));
                }
            }
            finish(() => resolve({ kind: 'manifest', rawText: buf.toString('utf8') }));
        };

        body.on('data', onData);
        body.on('end', onEnd);
        body.on('error', onError);
    });
}

async function readStreamToBoundedBuffer(readable: Readable, source: AudioSourceName, maxBytes: number, stage: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of readable) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
            try { readable.destroy(); } catch { }
            throw new AudioExtractionError(source, 'SEGMENT_TOO_LARGE', `Segment exceeded max size (${maxBytes} bytes)`, 413, stage);
        }
        chunks.push(b);
    }
    return Buffer.concat(chunks);
}

async function readProbeHead(
    readable: Readable,
    source: AudioSourceName,
    minProbeBytes = 1024
): Promise<{ head: Buffer; rest: Readable; ended: boolean }> {
    return await new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let done = false;

        const detach = () => {
            readable.removeListener('data', onData);
            readable.removeListener('end', onEnd);
            readable.removeListener('error', onError);
        };

        const onError = (err: Error) => {
            if (done) return;
            done = true;
            detach();
            reject(new AudioExtractionError(source, 'UPSTREAM_ERROR', err?.message || 'Upstream stream error', 502, 'probe'));
        };

        const onEnd = () => {
            if (done) return;
            done = true;
            detach();
            const pt = new PassThrough();
            pt.end();
            resolve({ head: Buffer.concat(chunks), rest: pt, ended: true });
        };

        const onData = (chunk: Buffer) => {
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            chunks.push(b);
            total += b.length;
            if (total >= minProbeBytes) {
                done = true;
                readable.pause();
                detach();
                resolve({ head: Buffer.concat(chunks), rest: readable, ended: false });
            }
        };

        readable.on('data', onData);
        readable.on('end', onEnd);
        readable.on('error', onError);
    });
}

function createPrefixStream(head: Buffer, rest: Readable, ended: boolean): Readable {
    if (ended) {
        return Readable.from([head]);
    }
    const out = new PassThrough();
    out.write(head);
    rest.pipe(out);
    rest.on('error', (err) => out.destroy(err));
    out.on('close', () => {
        try { (rest as any).destroy?.(); } catch { }
    });
    rest.resume();
    return out;
}

function createByteLimitTransform(source: AudioSourceName, maxBytes: number): Transform {
    let seen = 0;
    return new Transform({
        transform(chunk: Buffer, _enc, cb) {
            seen += chunk.length;
            if (seen > maxBytes) {
                cb(new AudioExtractionError(source, 'SEGMENT_TOO_LARGE', `Stream segment exceeded ${maxBytes} bytes`, 413, 'segment'));
                return;
            }
            cb(null, chunk);
        }
    });
}

export interface ProcessAudioResourceParams {
    source: AudioSourceName;
    sessionState: AudioSessionState;
    kind: 'segment' | 'map';
    upstreamRes: any;
    filenameHint?: string;
    keyInfo?: HlsKeyInfo;
    mediaSequence?: number;
    fetchKeyBuffer?: (keyInfo: HlsKeyInfo) => Promise<Buffer>;
    ensureInitProcessed?: () => Promise<void>;
    isContinuousRawStream?: boolean;
}

export interface ProcessedAudioOutput {
    status: number;
    contentType: string;
    bodyStream?: Readable;
    bodyBuffer?: Buffer;
    detectedFormat: SegmentContainerFormat;
    cleanup: () => void;
}

export class AudioExtractionEngine {
    public processManifest(
        rawText: string,
        baseUrl: string,
        sessionState: AudioSessionState,
        proxyBase: string,
        registerResource: RegisterResourceFn,
        formatProxyUrl: FormatProxyUrlFn
    ): RewrittenManifestResult {
        const res = rewriteHlsManifestForAudio(
            rawText,
            baseUrl,
            sessionState.source,
            proxyBase,
            registerResource,
            formatProxyUrl
        );
        sessionState.manifestKind = res.manifestKind;
        logAudioEvent({
            source: sessionState.source,
            stage: 'manifest',
            manifestType: res.manifestKind,
            status: 'ok',
        });
        return res;
    }

    public async processResource(params: ProcessAudioResourceParams): Promise<ProcessedAudioOutput> {
        const {
            source,
            sessionState,
            kind,
            upstreamRes,
            filenameHint,
            keyInfo,
            mediaSequence = 0,
            fetchKeyBuffer,
            ensureInitProcessed,
            isContinuousRawStream = false,
        } = params;

        const ct = String(upstreamRes?.headers?.get?.('content-type') || '');
        const status = Number(upstreamRes?.status || 200);
        const rawBody: Readable =
            upstreamRes?.body && typeof upstreamRes.body.on === 'function'
                ? upstreamRes.body
                : Readable.from([
                    typeof upstreamRes.buffer === 'function'
                        ? await upstreamRes.buffer()
                        : Buffer.from(await upstreamRes.arrayBuffer()),
                ]);

        const isAes128 = keyInfo?.method === 'AES-128';
        let keyBuf: Buffer | undefined;
        let ivBuf: Buffer | undefined;
        if (isAes128) {
            if (!fetchKeyBuffer) {
                try { rawBody.destroy?.(); } catch { }
                throw new AudioExtractionError(source, 'UNSUPPORTED_ENCRYPTION', 'AES-128 key fetcher unavailable', 500, 'decrypt');
            }
            keyBuf = await fetchKeyBuffer(keyInfo);
            ivBuf = deriveHlsAes128Iv(keyInfo.ivHex, mediaSequence);
        }

        // If AES-128 encrypted, decrypt stream before probing container format
        let workStream: Readable = rawBody;
        if (isAes128 && keyBuf && ivBuf) {
            const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, ivBuf);
            const decOut = new PassThrough();
            pipeline(rawBody, decipher, decOut, (err) => {
                if (err && !decOut.destroyed) {
                    decOut.destroy(new AudioExtractionError(source, 'EXTRACTION_FAILED', `AES-128 decryption failed: ${err.message}`, 422, 'decrypt'));
                }
            });
            workStream = decOut;
        }

        const cleanupRaw = () => {
            try { rawBody.destroy?.(); } catch { }
            if (workStream !== rawBody) {
                try { workStream.destroy?.(); } catch { }
            }
        };

        let probe: { head: Buffer; rest: Readable; ended: boolean };
        try {
            probe = await readProbeHead(workStream, source, 1024);
        } catch (err) {
            cleanupRaw();
            throw err;
        }

        const format = detectContainerFormat(probe.head, ct, filenameHint, kind === 'map');
        sessionState.lastSegmentFormat = format;

        if (format === 'unsupported') {
            cleanupRaw();
            logAudioEvent({
                source,
                stage: 'probe',
                manifestType: sessionState.manifestKind,
                segmentType: format,
                status: 'failed',
                reason: 'Unsupported or non-audio container format',
            });
            throw new AudioExtractionError(
                source,
                'UNSUPPORTED_FORMAT',
                `Unsupported segment container format (content-type=${ct || 'unknown'}, file=${filenameHint || 'unknown'})`,
                422,
                'probe'
            );
        }

        // --- fMP4 Initialization Segment ---
        if (format === 'fmp4-init' || kind === 'map') {
            const fullStream = createPrefixStream(probe.head, probe.rest, probe.ended);
            const buf = await readStreamToBoundedBuffer(fullStream, source, 8 * 1024 * 1024, 'fmp4-init');
            const extracted = extractFmp4InitAudio(buf, source);

            sessionState.fmp4State.initProcessed = true;
            sessionState.fmp4State.audioTracks = extracted.audioTracks;
            sessionState.fmp4State.audioTrackIds = new Set(extracted.audioTracks.map(t => t.id));
            sessionState.fmp4State.droppedVideoTrackIds = extracted.droppedVideoTrackIds;
            sessionState.detectedTracks = extracted.audioTracks;

            let outBuf = extracted.initBuffer;
            if (isAes128 && keyBuf && ivBuf) {
                const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf);
                outBuf = Buffer.concat([cipher.update(outBuf), cipher.final()]);
            }

            logAudioEvent({
                source,
                stage: 'fmp4-init',
                manifestType: sessionState.manifestKind,
                segmentType: 'fmp4-init',
                audioTracksCount: extracted.audioTracks.length,
                codecs: extracted.audioTracks.map(t => t.codec),
                status: 'ok',
            });

            return {
                status,
                contentType: 'audio/mp4',
                bodyBuffer: outBuf,
                detectedFormat: 'fmp4-init',
                cleanup: cleanupRaw,
            };
        }

        // --- fMP4 Media Segment ---
        if (format === 'fmp4-media') {
            if (!sessionState.fmp4State.initProcessed && ensureInitProcessed) {
                await ensureInitProcessed();
            }
            const fullStream = createPrefixStream(probe.head, probe.rest, probe.ended);
            const buf = await readStreamToBoundedBuffer(fullStream, source, DEFAULT_MAX_SEGMENT_BYTES, 'fmp4-media');
            const extracted = extractFmp4MediaAudio(buf, sessionState.fmp4State.audioTrackIds, source);

            let outBuf = extracted.mediaBuffer;
            if (isAes128 && keyBuf && ivBuf) {
                const cipher = crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf);
                outBuf = Buffer.concat([cipher.update(outBuf), cipher.final()]);
            }

            logAudioEvent({
                source,
                stage: 'fmp4-media',
                manifestType: sessionState.manifestKind,
                segmentType: 'fmp4-media',
                audioTracksCount: sessionState.fmp4State.audioTracks.length,
                codecs: sessionState.fmp4State.audioTracks.map(t => t.codec),
                status: 'ok',
                detail: `samples=${extracted.sampleCount}`,
            });

            return {
                status,
                contentType: 'audio/mp4',
                bodyBuffer: outBuf,
                detectedFormat: 'fmp4-media',
                cleanup: cleanupRaw,
            };
        }

        // --- ADTS AAC or MP3 Audio-Only Segments ---
        if (format === 'aac-adts' || format === 'mp3') {
            const fullStream = createPrefixStream(probe.head, probe.rest, probe.ended);
            const outStream = new PassThrough();
            const stages: any[] = [fullStream];
            if (!isContinuousRawStream) {
                stages.push(createByteLimitTransform(source, DEFAULT_MAX_SEGMENT_BYTES));
            }
            if (isAes128 && keyBuf && ivBuf) {
                stages.push(crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf));
            }
            stages.push(outStream);

            pipeline(stages, (err) => {
                if (err && !outStream.destroyed) outStream.destroy(err);
            });

            logAudioEvent({
                source,
                stage: 'audio-passthrough',
                manifestType: sessionState.manifestKind,
                segmentType: format,
                audioTracksCount: 1,
                codecs: [format === 'aac-adts' ? 'aac' : 'mp3'],
                status: 'ok',
            });

            return {
                status,
                contentType: format === 'aac-adts' ? 'audio/aac' : 'audio/mpeg',
                bodyStream: outStream,
                detectedFormat: format,
                cleanup: cleanupRaw,
            };
        }

        // --- MPEG-TS Audio Extraction (Streaming with Backpressure + PCR Relocation) ---
        const fullStream = createPrefixStream(probe.head, probe.rest, probe.ended);
        const tsTransform = new MpegTsAudioTransform(source, sessionState.tsState);
        const outStream = new PassThrough();
        const stages: any[] = [fullStream];
        if (!isContinuousRawStream) {
            stages.push(createByteLimitTransform(source, DEFAULT_MAX_SEGMENT_BYTES));
        }
        stages.push(tsTransform);
        if (isAes128 && keyBuf && ivBuf) {
            stages.push(crypto.createCipheriv('aes-128-cbc', keyBuf, ivBuf));
        }
        stages.push(outStream);

        // Wait until TS parser validates PAT/PMT + at least 1 audio packet (or errors) BEFORE sending 200 OK!
        const firstChunkOrError = await new Promise<Buffer | null>((resolve, reject) => {
            let settled = false;
            const bufferedInitial: Buffer[] = [];

            const cleanupListeners = () => {
                outStream.removeListener('data', onOutData);
                outStream.removeListener('end', onOutEnd);
                outStream.removeListener('error', onOutErr);
            };

            const onOutData = (chunk: Buffer) => {
                bufferedInitial.push(chunk);
                if (!settled) {
                    settled = true;
                    outStream.pause();
                    cleanupListeners();
                    resolve(Buffer.concat(bufferedInitial));
                }
            };

            const onOutEnd = () => {
                if (!settled) {
                    settled = true;
                    cleanupListeners();
                    resolve(bufferedInitial.length ? Buffer.concat(bufferedInitial) : null);
                }
            };

            const onOutErr = (err: Error) => {
                if (!settled) {
                    settled = true;
                    cleanupListeners();
                    cleanupRaw();
                    reject(err);
                }
            };

            outStream.on('data', onOutData);
            outStream.on('end', onOutEnd);
            outStream.on('error', onOutErr);

            pipeline(stages, (err) => {
                if (err) {
                    if (!settled) {
                        settled = true;
                        cleanupListeners();
                        cleanupRaw();
                        reject(err);
                    } else if (!outStream.destroyed) {
                        outStream.destroy(err);
                    }
                }
            });
        });

        sessionState.detectedTracks = sessionState.tsState.audioStreams.map(s => ({
            id: s.pid,
            codec: s.codec,
            streamType: s.streamType,
            language: s.language,
        }));

        logAudioEvent({
            source,
            stage: 'mpegts',
            manifestType: sessionState.manifestKind,
            segmentType: 'mpegts',
            audioTracksCount: sessionState.tsState.audioStreams.length,
            codecs: sessionState.tsState.audioStreams.map(s => s.codec),
            status: 'ok',
            detail: `audioPids=[${sessionState.tsState.audioStreams.map(s => s.pid).join(',')}] droppedVideoPids=[${Array.from(sessionState.tsState.videoPids).join(',')}]`,
        });

        const finalStream = new PassThrough();
        if (firstChunkOrError && firstChunkOrError.length > 0) {
            finalStream.write(firstChunkOrError);
        }
        if (outStream.readableEnded) {
            finalStream.end();
        } else {
            outStream.pipe(finalStream);
            outStream.on('error', (err) => finalStream.destroy(err));
            outStream.resume();
        }
        finalStream.on('close', cleanupRaw);

        return {
            status,
            contentType: 'video/mp2t',
            bodyStream: finalStream,
            detectedFormat: 'mpegts',
            cleanup: cleanupRaw,
        };
    }
}
