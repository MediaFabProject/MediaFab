const TUBI_HOSTS = new Set(['tubitv.com', 'www.tubitv.com']);
const TUBI_PATH = /^\/(?:tv-shows|movies|series)\/(\d+)(?:\/|$)/i;

function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function integer(value) {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function slugify(value) {
    return cleanText(value)
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function episodeTitle(value) {
    return cleanText(value).replace(/^S\d+\s*:\s*E\d+\s*[-–—]\s*/i, '');
}

function imageCandidates(value, output = []) {
    if (typeof value === 'string' && /^(?:https?:)?\/\//i.test(value)) {
        output.push(value.startsWith('//') ? `https:${value}` : value);
    } else if (Array.isArray(value)) {
        value.forEach((item) => imageCandidates(item, output));
    } else if (value && typeof value === 'object') {
        Object.entries(value).forEach(([key, child]) => {
            if (/image|thumb|poster|hero|landscape|portrait|url/i.test(key)) {
                imageCandidates(child, output);
            }
        });
    }
    return output;
}

function preferredImage(record, portrait = false) {
    if (portrait) {
        const posters = [...new Set(imageCandidates([
            record?.posterarts,
            record?.images?.posterarts,
            record?.images?.hero_422,
        ]))];
        if (posters.length) return posters[0];
    }
    const candidates = [...new Set(imageCandidates([
        record?.images,
        record?.image,
        record?.thumbnail,
        record?.thumbnails,
        record?.posterarts,
        record?.landscape_images,
        record?.hero_images,
        record?.backgrounds,
    ]))];
    const preferred = candidates.find((url) => portrait
        ? /portrait|poster|vertical|2x3/i.test(url)
        : /landscape|hero|thumb|16x9/i.test(url));
    return preferred || candidates[0] || '';
}

function walkRecords(value, output = []) {
    if (Array.isArray(value)) {
        value.forEach((item) => walkRecords(item, output));
        return output;
    }
    if (!value || typeof value !== 'object') return output;
    if (cleanText(value.id) && (value.title || value.episode_number || value.series_id || value.type)) {
        output.push(value);
    }
    Object.values(value).forEach((child) => walkRecords(child, output));
    return output;
}

function parseResponses(responses) {
    return (Array.isArray(responses) ? responses : []).flatMap((response) => {
        try {
            return [{ url: new URL(response.url), payload: JSON.parse(response.body) }];
        } catch {
            return [];
        }
    });
}

const TUBI_ACCOUNT_ROOT = 'https://account.production-public.tubi.io';
const TUBI_CONTENT_ROOT = 'https://content-cdn.production-public.tubi.io/api/v3';
const TUBI_PLATFORM = 'web';
const TUBI_SIGNING_ALGORITHM = 'TUBI-HMAC-SHA256';
let cachedAnonymousToken = '';
let cachedAnonymousTokenExpiresAt = 0;

function bytesToBase64(value) {
    return btoa(String.fromCharCode(...value));
}

function base64ToBytes(value) {
    return Uint8Array.from(atob(String(value || '')), (character) => character.charCodeAt(0));
}

function bytesToHex(value) {
    return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function concatenateBytes(...values) {
    const output = new Uint8Array(values.reduce((total, value) => total + value.length, 0));
    let offset = 0;
    for (const value of values) {
        output.set(value, offset);
        offset += value.length;
    }
    return output;
}

async function sha256(value) {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

async function hmacSha256(value, key) {
    const cryptoKey = await crypto.subtle.importKey(
        'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, bytes));
}

async function requestJson(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20_000);
    try {
        const response = await fetch(url, {
            method: options.method || 'GET',
            headers: { Accept: 'application/json', ...(options.headers || {}) },
            body: options.body,
            credentials: 'omit',
            cache: 'no-store',
            signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Tubi catalogue request failed (${response.status}).`);
        const payload = await response.json();
        return payload && typeof payload === 'object' ? payload : {};
    } catch (error) {
        if (error?.name === 'AbortError') throw new Error('Tubi catalogue request timed out.');
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

async function anonymousToken() {
    if (cachedAnonymousToken && Date.now() < cachedAnonymousTokenExpiresAt - 60_000) {
        return cachedAnonymousToken;
    }
    const deviceId = crypto.randomUUID();
    const verifierBytes = crypto.getRandomValues(new Uint8Array(16));
    const verifier = bytesToBase64(verifierBytes);
    const challenge = bytesToBase64(await sha256(verifier))
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
    const signingKey = await requestJson(`${TUBI_ACCOUNT_ROOT}/device/anonymous/signing_key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            challenge,
            version: '1.0.0',
            platform: TUBI_PLATFORM,
            device_id: deviceId,
        }),
    });
    const signingId = cleanText(signingKey.id);
    const signingBytes = base64ToBytes(signingKey.key);
    if (!signingId || !signingBytes.length) {
        throw new Error('Tubi did not return an anonymous catalogue signing key.');
    }

    const body = {
        verifier,
        id: signingId,
        platform: TUBI_PLATFORM,
        device_id: deviceId,
    };
    const bodyText = JSON.stringify(body);
    const bodyHash = bytesToHex(await sha256(bodyText));
    const canonicalRequest = `POST\n/device/anonymous/token\n\ncontent-type:application/json\n\ncontent-type\n${bodyHash}`;
    const requestDate = `${new Date().toISOString().split('.')[0]}Z`.replace(/[^A-Za-z0-9]/g, '');
    const stringToSign = `${TUBI_SIGNING_ALGORITHM}\n${requestDate}\n${bytesToHex(await sha256(canonicalRequest))}`;
    let signatureKey = concatenateBytes(new TextEncoder().encode('TUBI'), signingBytes);
    signatureKey = await hmacSha256(requestDate.split('T')[0], signatureKey);
    signatureKey = await hmacSha256('tubi_request', signatureKey);
    const endpoint = new URL(`${TUBI_ACCOUNT_ROOT}/device/anonymous/token`);
    const signatureParameters = {
        'X-Tubi-Algorithm': TUBI_SIGNING_ALGORITHM,
        'X-Tubi-Date': requestDate,
        'X-Tubi-Expires': '30',
        'X-Tubi-SignedHeaders': 'content-type',
        'X-Tubi-Signature': bytesToHex(await hmacSha256(stringToSign, signatureKey)),
    };
    Object.entries(signatureParameters).forEach(([name, value]) => endpoint.searchParams.set(name, value));
    const token = await requestJson(endpoint.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyText,
    });
    cachedAnonymousToken = cleanText(token.access_token);
    if (!cachedAnonymousToken) throw new Error('Tubi did not return an anonymous catalogue token.');
    const tokenLifetimeSeconds = integer(token.expires_in) || 24 * 60 * 60;
    cachedAnonymousTokenExpiresAt = Date.now() + tokenLifetimeSeconds * 1000;
    return cachedAnonymousToken;
}

async function mapWithConcurrency(values, limit, mapper) {
    const results = new Array(values.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(limit, Math.max(1, values.length)) }, async () => {
        while (nextIndex < values.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await mapper(values[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

function seriesIndex(records, seriesId) {
    return records.find(({ url }) =>
        new RegExp(`^/api/v3/series/${seriesId}/episodes/?$`, 'i').test(url.pathname)
    )?.payload || null;
}

function contentPayloads(records) {
    return records
        .filter(({ url }) => /^\/api\/v3\/content\/?$/i.test(url.pathname))
        .map(({ payload }) => payload);
}

function availabilityDate(record, names) {
    for (const name of names) {
        const raw = record?.[name];
        if (raw == null || raw === '') continue;
        const numeric = Number(raw);
        const milliseconds = Number.isFinite(numeric)
            ? numeric * (numeric > 10_000_000_000 ? 1 : 1000)
            : Date.parse(String(raw));
        if (Number.isFinite(milliseconds)) return milliseconds;
    }
    return Number.NaN;
}

function isCurrentlyAvailable(record, nowMs) {
    if (record?.available === false || record?.is_available === false || record?.released === false) return false;
    const starts = availabilityDate(record, [
        'availability_starts', 'availability_start', 'available_at', 'published_at', 'start_time',
    ]);
    const ends = availabilityDate(record, [
        'availability_ends', 'availability_end', 'expires_at', 'end_time',
    ]);
    return (!Number.isFinite(starts) || starts <= nowMs) && (!Number.isFinite(ends) || ends > nowMs);
}

function indexSeasons(payload) {
    const seasons = payload?.episodes_by_season;
    return Array.isArray(seasons) ? seasons : [];
}

function makePlaybackUrl(record, seasonNumber, episodeNumber) {
    const id = cleanText(record.id);
    const title = episodeTitle(record.title) || `episode-${episodeNumber}`;
    const position = `s${String(seasonNumber).padStart(2, '0')}-e${String(episodeNumber).padStart(2, '0')}`;
    return `https://tubitv.com/tv-shows/${id}/${position}-${slugify(title)}`;
}

export function buildTubiCatalog(sourceUrl, responses, nowMs = Date.now()) {
    const source = sourceUrl instanceof URL ? sourceUrl : new URL(sourceUrl);
    const sourceId = source.pathname.match(TUBI_PATH)?.[1] || '';
    const parsed = parseResponses(responses);
    const payloads = contentPayloads(parsed);
    const allRecords = payloads.flatMap((payload) => walkRecords(payload));
    const sourceRecord = allRecords.find((record) => cleanText(record.id) === sourceId);
    if (!sourceRecord) {
        throw new Error('Tubi did not return the requested title metadata.');
    }

    const sourceType = cleanText(sourceRecord.type).toLowerCase();
    const sourceSeriesId = cleanText(sourceRecord.series_id);
    const isMovie = /^(?:m|movie)$/.test(sourceType) || (!sourceSeriesId && /\/movies\//i.test(source.pathname));
    if (isMovie) {
        const playbackUrl = `https://tubitv.com/movies/${sourceId}/${slugify(sourceRecord.title)}`;
        return {
            provider: 'tubi',
            seriesTitle: cleanText(sourceRecord.title) || 'Tubi movie',
            seriesDescription: cleanText(sourceRecord.description),
            seriesPosterUrl: preferredImage(sourceRecord, true),
            seriesArtworkShape: 'portrait',
            seriesYear: cleanText(sourceRecord.year),
            seriesGenres: [],
            seriesContentRating: cleanText(sourceRecord.rating),
            seriesSeasonCount: 1,
            seriesEpisodeCount: 1,
            sourceUrl: playbackUrl,
            discovery: 'provider-adapter',
            seasons: [{
                id: 'tubi-movie', number: 1, title: 'Movie',
                episodes: [{
                    id: `tubi:${sourceId}`, provider: 'tubi', seasonNumber: 1, episodeNumber: 1,
                    title: cleanText(sourceRecord.title), description: cleanText(sourceRecord.description),
                    thumbnailUrl: preferredImage(sourceRecord), playbackUrl, detailUrl: playbackUrl,
                    sourceUrl: playbackUrl, selected: true,
                }],
            }],
        };
    }

    const seriesId = sourceSeriesId || (/^(?:s|series)$/.test(sourceType) ? sourceId : '');
    if (!seriesId) throw new Error('Tubi did not identify the parent series for this title.');
    const index = seriesIndex(parsed, seriesId);
    const indexedSeasons = indexSeasons(index);
    if (!index || indexedSeasons.length === 0) {
        throw new Error('Tubi did not return its complete provider-confirmed episode index.');
    }

    const detailById = new Map();
    for (const record of allRecords) {
        const id = cleanText(record.id);
        if (id && cleanText(record.series_id) === seriesId) detailById.set(id, record);
    }
    const seriesRecord = allRecords.find((record) =>
        cleanText(record.id) === seriesId && /^(?:s|series)$/.test(cleanText(record.type).toLowerCase())
    ) || allRecords.find((record) => cleanText(record.id) === seriesId) || {};

    const seasons = [];
    for (const [seasonIndex, indexedSeason] of indexedSeasons.entries()) {
        const seasonNumber = integer(indexedSeason.season) || integer(indexedSeason.number) || seasonIndex + 1;
        const indexedEpisodes = Array.isArray(indexedSeason.episodes) ? indexedSeason.episodes : [];
        const episodes = [];
        for (const indexedEpisode of indexedEpisodes) {
            const id = cleanText(indexedEpisode.id);
            const detail = detailById.get(id);
            if (!id || !detail) {
                throw new Error(`Tubi returned an incomplete catalogue for Season ${seasonNumber}; episode metadata is missing.`);
            }
            if (!isCurrentlyAvailable(detail, nowMs)) continue;
            const episodeNumber = integer(detail.episode_number) || integer(indexedEpisode.num) || integer(indexedEpisode.number);
            if (!episodeNumber) {
                throw new Error(`Tubi did not provide a confirmed episode number for title ${id}.`);
            }
            const playbackUrl = makePlaybackUrl(detail, seasonNumber, episodeNumber);
            episodes.push({
                id: `tubi:${id}`,
                provider: 'tubi',
                seasonNumber,
                episodeNumber,
                title: episodeTitle(detail.title) || `Episode ${episodeNumber}`,
                description: cleanText(detail.description),
                thumbnailUrl: preferredImage(detail),
                playbackUrl,
                detailUrl: playbackUrl,
                sourceUrl: playbackUrl,
                selected: true,
            });
        }
        if (episodes.length) {
            episodes.sort((left, right) => left.episodeNumber - right.episodeNumber);
            seasons.push({
                id: `tubi-season-${seasonNumber}`,
                number: seasonNumber,
                title: cleanText(indexedSeason.name) || `Season ${seasonNumber}`,
                episodes,
            });
        }
    }
    seasons.sort((left, right) => left.number - right.number);
    const episodeCount = seasons.reduce((total, season) => total + season.episodes.length, 0);
    if (!episodeCount) throw new Error('Tubi returned no currently available episodes.');

    const seriesTitle = cleanText(seriesRecord.title);
    if (!seriesTitle) throw new Error('Tubi did not expose the parent series title.');
    return {
        provider: 'tubi',
        seriesTitle,
        seriesDescription: cleanText(seriesRecord.description),
        seriesPosterUrl: preferredImage(seriesRecord, true),
        seriesArtworkShape: 'portrait',
        seriesYear: cleanText(seriesRecord.year),
        seriesGenres: (Array.isArray(seriesRecord.genres) ? seriesRecord.genres : seriesRecord.tags || []).map(cleanText).filter(Boolean),
        seriesContentRating: cleanText(seriesRecord.rating || seriesRecord.ratings?.[0]?.value || seriesRecord.ratings?.[0]?.code),
        seriesSeasonCount: seasons.length,
        seriesEpisodeCount: episodeCount,
        sourceUrl: source.href,
        discovery: 'provider-adapter',
        seasons,
    };
}

export async function discoverTubiCatalog(source) {
    const url = source instanceof URL ? source : new URL(source);
    if (!TUBI_HOSTS.has(url.hostname.toLowerCase()) || !TUBI_PATH.test(url.pathname)) {
        throw new Error('Enter a Tubi series, movie, or episode link.');
    }
    const token = await anonymousToken();
    const headers = { Authorization: `Bearer ${token}` };
    const sourceId = url.pathname.match(TUBI_PATH)?.[1] || '';
    const sourceEndpoint = `${TUBI_CONTENT_ROOT}/content?content_id=${encodeURIComponent(sourceId)}`;
    const sourcePayload = await requestJson(sourceEndpoint, { headers });
    const responses = [{ url: sourceEndpoint, body: JSON.stringify(sourcePayload) }];
    const sourceRecord = walkRecords(sourcePayload).find((record) => cleanText(record.id) === sourceId);
    if (!sourceRecord) throw new Error('Tubi did not return the requested title metadata.');

    const seriesId = cleanText(sourceRecord.series_id)
        || (/^(?:s|series)$/.test(cleanText(sourceRecord.type).toLowerCase()) ? sourceId : '');
    if (!seriesId) return buildTubiCatalog(url, responses);

    const indexEndpoint = `${TUBI_CONTENT_ROOT}/series/${encodeURIComponent(seriesId)}/episodes?platform=web`;
    const index = await requestJson(indexEndpoint, { headers });
    responses.push({ url: indexEndpoint, body: JSON.stringify(index) });
    const indexedSeasons = indexSeasons(index);
    if (!indexedSeasons.length) {
        throw new Error('Tubi did not return its complete provider-confirmed episode index.');
    }
    const pageSize = 20;
    const seasonPages = indexedSeasons.flatMap((season, index) => {
        const seasonNumber = integer(season?.season) || integer(season?.number) || index + 1;
        const episodeCount = Array.isArray(season?.episodes) ? season.episodes.length : 0;
        return Array.from({ length: Math.max(1, Math.ceil(episodeCount / pageSize)) }, (_value, pageIndex) => ({
            seasonNumber,
            pageNumber: pageIndex + 1,
        }));
    });
    const seasonResponses = await mapWithConcurrency(seasonPages, 3, async ({ seasonNumber, pageNumber }) => {
        const endpoint = new URL(`${TUBI_CONTENT_ROOT}/content`);
        endpoint.searchParams.set('content_id', seriesId);
        endpoint.searchParams.set('pagination[season]', String(seasonNumber));
        endpoint.searchParams.set('pagination[page_in_season]', String(pageNumber));
        endpoint.searchParams.set('pagination[page_size_in_season]', String(pageSize));
        const payload = await requestJson(endpoint.href, { headers });
        return { url: endpoint.href, body: JSON.stringify(payload) };
    });
    return buildTubiCatalog(url, responses.concat(seasonResponses));
}

export const tubiAdapter = {
    id: 'tubi',
    matches(url) {
        return TUBI_HOSTS.has(url.hostname.toLowerCase()) && TUBI_PATH.test(url.pathname);
    },
    discover(url) {
        return discoverTubiCatalog(url);
    },
    async activate(tabId) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
            try {
                const response = await chrome.tabs.sendMessage(tabId, {
                    type: 'MULTI_MODE_ACTIVATE_PLAYBACK',
                    provider: this.id,
                });
                if (response?.activated || response?.requiresUser) return response;
            } catch {
                // The content script is not ready during early navigation.
            }
            await delay(500);
        }
        return { activated: false, requiresUser: true };
    },
};
