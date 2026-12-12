import { AudioExtractionError, AudioSourceName, HlsKeyInfo, ManifestKind } from './types';
import { detectManifestKind, filterAudioOnlyCodecsAttr } from './formatDetector';

export type ProxiedResourceKind = 'manifest' | 'segment' | 'key' | 'map';

export interface RegisteredResourceMeta {
    keyInfo?: HlsKeyInfo;
    initResourceId?: string;
    mediaSequence?: number;
}

export interface RegisterResourceFn {
    (upstreamUrl: string, kind: ProxiedResourceKind, meta?: RegisteredResourceMeta): { id: string; upstreamUrl: string; kind: ProxiedResourceKind };
}

export interface FormatProxyUrlFn {
    (entry: { id: string; upstreamUrl: string; kind: ProxiedResourceKind }, proxyBase: string): string;
}

function parseAttributes(attrStr: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(attrStr)) !== null) {
        const key = match[1].toUpperCase();
        const val = match[3] !== undefined ? match[3] : (match[4] || '');
        attrs[key] = val;
    }
    return attrs;
}

function resolveAbsoluteUrl(rawUri: string, baseUrl: string): string {
    if (/^https?:\/\//i.test(rawUri)) return rawUri;
    try {
        return new URL(rawUri, baseUrl).toString();
    } catch {
        return rawUri;
    }
}

function stripVideoAttributesFromStreamInf(line: string): string {
    const prefix = '#EXT-X-STREAM-INF:';
    const idx = line.toUpperCase().indexOf(prefix);
    if (idx < 0) return line;
    const rawAttrStr = line.slice(idx + prefix.length);

    // Split comma-separated attributes respecting quoted strings
    const tokens: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < rawAttrStr.length; i++) {
        const ch = rawAttrStr[i];
        if (ch === '"') inQuotes = !inQuotes;
        if (ch === ',' && !inQuotes) {
            tokens.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) tokens.push(current.trim());

    let hasCodecs = false;
    const kept: string[] = [];
    for (const tok of tokens) {
        const eq = tok.indexOf('=');
        if (eq < 0) {
            kept.push(tok);
            continue;
        }
        const k = tok.slice(0, eq).trim().toUpperCase();
        let v = tok.slice(eq + 1).trim();
        if (k === 'RESOLUTION' || k === 'FRAME-RATE' || k === 'VIDEO-RANGE' || k === 'HDCP-LEVEL' || k === 'VIDEO') {
            continue;
        }
        if (k === 'CODECS') {
            hasCodecs = true;
            const unquoted = v.replace(/^"|"$/g, '');
            const audioOnly = filterAudioOnlyCodecsAttr(unquoted);
            v = `"${audioOnly}"`;
        }
        kept.push(`${k}=${v}`);
    }
    if (!hasCodecs) {
        kept.push('CODECS="mp4a.40.2"');
    }
    return `${prefix}${kept.join(',')}`;
}

export interface RewrittenManifestResult {
    manifestKind: ManifestKind;
    bodyText: string;
}

export function rewriteHlsManifestForAudio(
    raw: string,
    baseUrl: string,
    source: AudioSourceName,
    proxyBase: string,
    registerResource: RegisterResourceFn,
    formatProxyUrl: FormatProxyUrlFn
): RewrittenManifestResult {
    const kind = detectManifestKind(raw);
    if (kind === 'unknown') {
        throw new AudioExtractionError(source, 'UNSUPPORTED_FORMAT', 'Upstream response is not a valid #EXTM3U playlist', 502, 'manifest');
    }

    const lines = raw.split(/\r?\n/);

    if (kind === 'master') {
        return {
            manifestKind: 'master',
            bodyText: rewriteMasterPlaylist(lines, baseUrl, proxyBase, registerResource, formatProxyUrl),
        };
    }

    return {
        manifestKind: 'media',
        bodyText: rewriteMediaPlaylist(lines, baseUrl, source, proxyBase, registerResource, formatProxyUrl),
    };
}

function rewriteMasterPlaylist(
    lines: string[],
    baseUrl: string,
    proxyBase: string,
    registerResource: RegisterResourceFn,
    formatProxyUrl: FormatProxyUrlFn
): string {
    // Check if there are explicit #EXT-X-MEDIA:TYPE=AUDIO entries WITH their own URI.
    // When present, prefer those pure-audio renditions directly!
    const audioMediaLines: Array<{ line: string; groupId: string; uri: string; isDefault: boolean }> = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.toUpperCase().startsWith('#EXT-X-MEDIA:')) continue;
        const attrs = parseAttributes(trimmed.slice('#EXT-X-MEDIA:'.length));
        if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs.URI) {
            const abs = resolveAbsoluteUrl(attrs.URI, baseUrl);
            if (/^https?:\/\//i.test(abs)) {
                const reg = registerResource(abs, 'manifest');
                const proxied = formatProxyUrl(reg, proxyBase);
                const rewrittenLine = trimmed.replace(/(\bURI=")([^"]+)(")/i, `$1${proxied}$3`);
                audioMediaLines.push({
                    line: rewrittenLine,
                    groupId: attrs['GROUP-ID'] || 'audio',
                    uri: proxied,
                    isDefault: (attrs.DEFAULT || '').toUpperCase() === 'YES' || (attrs.AUTOSELECT || '').toUpperCase() === 'YES',
                });
            }
        }
    }

    if (audioMediaLines.length > 0) {
        const out: string[] = ['#EXTM3U'];
        for (const l of lines) {
            const t = l.trim();
            if (t.toUpperCase().startsWith('#EXT-X-VERSION:') || t.toUpperCase() === '#EXT-X-INDEPENDENT-SEGMENTS') {
                out.push(t);
            }
        }
        const preferred = audioMediaLines.find(a => a.isDefault) || audioMediaLines[0];
        for (const a of audioMediaLines) {
            out.push(a.line);
        }
        // Emit audio-only #EXT-X-STREAM-INF pointing directly to the preferred audio playlist
        out.push(`#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"`);
        out.push(preferred.uri);
        return out.join('\n');
    }

    // No separate audio URI in master: rewrite STREAM-INF variants as audio-only variants
    // (their media segments will be audio-extracted by the unified engine!)
    let expectVariantUri = false;
    return lines.map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
            const upper = trimmed.toUpperCase();
            if (upper.startsWith('#EXT-X-STREAM-INF:')) {
                expectVariantUri = true;
                return stripVideoAttributesFromStreamInf(trimmed);
            }
            if (/\bURI="([^"]+)"/i.test(line)) {
                if (upper.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
                    return ''; // Omit I-frame video playlists
                }
                const attrKind: ProxiedResourceKind = upper.startsWith('#EXT-X-KEY:')
                    ? 'key'
                    : (upper.startsWith('#EXT-X-MAP:') ? 'map' : 'manifest');
                return line.replace(/(\bURI=")([^"]+)(")/gi, (_m, p1, uriVal, p3) => {
                    const abs = resolveAbsoluteUrl(uriVal, baseUrl);
                    if (!/^https?:\/\//i.test(abs)) return `${p1}${uriVal}${p3}`;
                    const reg = registerResource(abs, attrKind);
                    return `${p1}${formatProxyUrl(reg, proxyBase)}${p3}`;
                });
            }
            return line;
        }
        const abs = resolveAbsoluteUrl(trimmed, baseUrl);
        if (!/^https?:\/\//i.test(abs)) {
            expectVariantUri = false;
            return line;
        }
        const isPlaylistTarget = expectVariantUri || /\.m3u8?(?:$|[?#])/i.test(abs);
        expectVariantUri = false;
        const reg = registerResource(abs, isPlaylistTarget ? 'manifest' : 'segment');
        return formatProxyUrl(reg, proxyBase);
    }).filter((l, idx, arr) => !(l === '' && arr[idx] === '')).join('\n');
}

function rewriteMediaPlaylist(
    lines: string[],
    baseUrl: string,
    source: AudioSourceName,
    proxyBase: string,
    registerResource: RegisterResourceFn,
    formatProxyUrl: FormatProxyUrlFn
): string {
    let currentKey: HlsKeyInfo = { method: 'NONE' };
    let currentInitResourceId: string | undefined;
    let mediaSequence = 0;
    for (const l of lines) {
        const t = l.trim();
        const m = t.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/i);
        if (m) {
            mediaSequence = parseInt(m[1], 10) || 0;
            break;
        }
    }

    let segIndex = 0;
    return lines.map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;

        if (trimmed.startsWith('#')) {
            const upper = trimmed.toUpperCase();
            if (upper.startsWith('#EXT-X-KEY:')) {
                const attrs = parseAttributes(trimmed.slice('#EXT-X-KEY:'.length));
                const method = (attrs.METHOD || 'NONE').toUpperCase();
                if (method === 'NONE') {
                    currentKey = { method: 'NONE' };
                    return line;
                }
                if (method !== 'AES-128') {
                    throw new AudioExtractionError(
                        source,
                        'UNSUPPORTED_ENCRYPTION',
                        `Unsupported HLS encryption method: ${method}`,
                        422,
                        'manifest'
                    );
                }
                const rawKeyUri = attrs.URI || '';
                const absKey = resolveAbsoluteUrl(rawKeyUri, baseUrl);
                if (!/^https?:\/\//i.test(absKey)) {
                    throw new AudioExtractionError(
                        source,
                        'UNSUPPORTED_ENCRYPTION',
                        'Invalid #EXT-X-KEY URI in HLS playlist',
                        422,
                        'manifest'
                    );
                }
                const regKey = registerResource(absKey, 'key');
                currentKey = {
                    method: 'AES-128',
                    keyResourceId: regKey.id,
                    keyUpstreamUrl: absKey,
                    ivHex: attrs.IV || undefined,
                };
                const proxiedKey = formatProxyUrl(regKey, proxyBase);
                return trimmed.replace(/(\bURI=")([^"]+)(")/i, `$1${proxiedKey}$3`);
            }

            if (upper.startsWith('#EXT-X-MAP:')) {
                return trimmed.replace(/(\bURI=")([^"]+)(")/i, (_m, p1, uriVal, p3) => {
                    const abs = resolveAbsoluteUrl(uriVal, baseUrl);
                    if (!/^https?:\/\//i.test(abs)) return `${p1}${uriVal}${p3}`;
                    const reg = registerResource(abs, 'map', {
                        keyInfo: currentKey.method === 'AES-128' ? { ...currentKey } : undefined,
                    });
                    currentInitResourceId = reg.id;
                    return `${p1}${formatProxyUrl(reg, proxyBase)}${p3}`;
                });
            }

            if (/\bURI="([^"]+)"/i.test(line)) {
                const attrKind: ProxiedResourceKind = upper.startsWith('#EXT-X-MEDIA:') || upper.startsWith('#EXT-X-I-FRAME-STREAM-INF:')
                    ? 'manifest'
                    : 'segment';
                return line.replace(/(\bURI=")([^"]+)(")/gi, (_m, p1, uriVal, p3) => {
                    const abs = resolveAbsoluteUrl(uriVal, baseUrl);
                    if (!/^https?:\/\//i.test(abs)) return `${p1}${uriVal}${p3}`;
                    const reg = registerResource(abs, attrKind);
                    return `${p1}${formatProxyUrl(reg, proxyBase)}${p3}`;
                });
            }
            return line;
        }

        const abs = resolveAbsoluteUrl(trimmed, baseUrl);
        if (!/^https?:\/\//i.test(abs)) {
            return line;
        }
        const isPlaylistTarget = /\.m3u8?(?:$|[?#])/i.test(abs);
        const seq = mediaSequence + segIndex;
        segIndex++;
        const reg = registerResource(abs, isPlaylistTarget ? 'manifest' : 'segment', {
            keyInfo: currentKey.method === 'AES-128' ? { ...currentKey } : undefined,
            initResourceId: currentInitResourceId,
            mediaSequence: seq,
        });
        return formatProxyUrl(reg, proxyBase);
    }).join('\n');
}
