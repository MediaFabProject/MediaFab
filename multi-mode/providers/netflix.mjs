const NETFLIX_HOSTS = new Set(['netflix.com', 'www.netflix.com']);

function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function integer(value) {
    const parsed = Number.parseInt(String(value || ''), 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function titleId(value) {
    return cleanText(value).match(/\/(?:title|watch)\/(\d+)/i)?.[1]
        || cleanText(value).match(/^\d+$/)?.[0]
        || '';
}

function canonicalTitleUrl(url) {
    const id = titleId(url.href);
    if (!id) throw new Error('Enter a Netflix /title/ or /watch/ link.');
    return `https://www.netflix.com/title/${id}`;
}

function jsonScripts(page) {
    const values = [];
    for (const match of String(page || '').matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try { values.push(JSON.parse(match[1])); } catch { /* Ignore malformed public data. */ }
    }
    const next = String(page || '').match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (next) {
        try { values.push(JSON.parse(next[1])); } catch { /* Ignore malformed public data. */ }
    }
    return values;
}

function decodeJavascriptString(value) {
    let output = '';
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (character !== '\\') {
            output += character;
            continue;
        }
        const escaped = value[++index];
        if (escaped === undefined) break;
        if (escaped === '\n') continue;
        if (escaped === '\r' && value[index + 1] === '\n') { index += 1; continue; }
        const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', "'": "'", '"': '"', '\\': '\\', '/': '/' };
        if (Object.hasOwn(simple, escaped)) {
            output += simple[escaped];
            continue;
        }
        if (escaped === 'u' && /^[0-9a-f]{4}$/i.test(value.slice(index + 1, index + 5))) {
            output += String.fromCharCode(Number.parseInt(value.slice(index + 1, index + 5), 16));
            index += 4;
            continue;
        }
        if (escaped === 'x' && /^[0-9a-f]{2}$/i.test(value.slice(index + 1, index + 3))) {
            output += String.fromCharCode(Number.parseInt(value.slice(index + 1, index + 3), 16));
            index += 2;
            continue;
        }
        output += escaped;
    }
    return output;
}

function graphqlData(page) {
    const match = String(page || '').match(
        /netflix\.reactContext\.models\.graphql\s*=\s*JSON\.parse\('(.*?)'\);/s,
    );
    if (match) {
        try {
            const payload = JSON.parse(decodeJavascriptString(match[1]));
            if (payload?.data && typeof payload.data === 'object' && Object.keys(payload.data).length) {
                return payload.data;
            }
        } catch {
            // Try the current CLCS container below.
        }
    }

    // Netflix's current logged-out title page keeps the provider graph inside
    // the direct reactContext object while leaving models.graphql empty.
    const contextMatch = String(page || '').match(
        /netflix\.reactContext\s*=\s*(\{[\s\S]*?\})\s*;\s*<\/script>/i,
    );
    if (!contextMatch) return {};
    try {
        const serialized = contextMatch[1].replace(/\\x([0-9a-f]{2})/gi, (_match, hex) =>
            String.fromCharCode(Number.parseInt(hex, 16))
        );
        const context = JSON.parse(serialized);
        const expectedShowId = cleanText(context?.models?.nmTitleGQL?.data?.metaData?.topLevelVideoId);
        let show = null;
        walk(context?.models?.graphqlClcs, (value) => {
            if (show || cleanText(value?.__typename).toLowerCase() !== 'show') return;
            if (!value?.seasons || !Array.isArray(value.seasons.edges)) return;
            if (expectedShowId && cleanText(value.videoId) !== expectedShowId) return;
            show = value;
        });
        if (!show) return {};
        const showId = cleanText(show.videoId);
        return { ROOT_QUERY: { videos: { [showId]: show } } };
    } catch {
        return {};
    }
}

function resolveGraphReference(value, graph) {
    if (!value || typeof value !== 'object') return {};
    const reference = cleanText(value.__ref);
    return reference && graph?.[reference] && typeof graph[reference] === 'object'
        ? graph[reference]
        : value;
}

function graphConnection(record, name) {
    if (!record || typeof record !== 'object') return {};
    const key = Object.keys(record).find((candidate) =>
        candidate === name || candidate.startsWith(`${name}:`) || candidate.startsWith(`${name}(`)
    );
    return key && record[key] && typeof record[key] === 'object' ? record[key] : {};
}

function graphConnectionRecords(record, graph, name) {
    const edges = graphConnection(record, name).edges;
    if (!Array.isArray(edges)) return [];
    return edges.map((edge) => resolveGraphReference(edge?.node, graph)).filter((item) => Object.keys(item).length);
}

function graphMainRecord(graph) {
    const videos = graph?.ROOT_QUERY?.videos;
    if (!videos || typeof videos !== 'object') return {};
    for (const reference of Object.values(videos)) {
        const record = resolveGraphReference(reference, graph);
        if (Object.keys(record).length) return record;
    }
    return {};
}

function graphParentShow(record, graph) {
    if (cleanText(record?.__typename).toLowerCase() === 'show') return record;
    const direct = resolveGraphReference(record?.parentShow, graph);
    if (cleanText(direct?.__typename).toLowerCase() === 'show') return direct;
    const recordId = cleanText(record?.videoId);
    if (!recordId) return {};
    for (const candidate of Object.values(graph || {})) {
        if (cleanText(candidate?.__typename).toLowerCase() !== 'show') continue;
        const containsEpisode = graphConnectionRecords(candidate, graph, 'seasons').some((season) =>
            graphConnectionRecords(season, graph, 'episodes')
                .some((episode) => cleanText(episode.videoId) === recordId)
        );
        if (containsEpisode) return candidate;
    }
    return {};
}

function graphArtwork(record, artworkType) {
    const token = `"artworkType":"${artworkType}"`;
    for (const [key, value] of Object.entries(record || {})) {
        if (key.startsWith('artwork(') && key.includes(token) && value?.available !== false && value?.url) {
            return cleanText(value.url);
        }
    }
    if (artworkType === 'MERCH_STILL') {
        return cleanText(record?.merchStill300?.url || record?.artwork?.url);
    }
    return '';
}

function graphEpisodeRecords(show, graph, catalogUrl) {
    if (cleanText(show?.__typename).toLowerCase() !== 'show') return { episodes: [], complete: false };
    const seasonsConnection = graphConnection(show, 'seasons');
    const seasons = graphConnectionRecords(show, graph, 'seasons');
    let complete = seasons.length > 0
        && seasonsConnection?.pageInfo?.hasNextPage !== true
        && !(Number.isInteger(seasonsConnection.totalCount) && seasonsConnection.totalCount > seasons.length);
    const episodes = [];
    for (let seasonIndex = 0; seasonIndex < seasons.length; seasonIndex += 1) {
        const season = seasons[seasonIndex];
        const label = cleanText(
            season['numberLabelV2({"label":"LONG"})'] || season.shortTitle || season.title,
        );
        const seasonNumber = integer(label.match(/\d+/)?.[0]) || seasonIndex + 1;
        const connection = graphConnection(season, 'episodes');
        const records = graphConnectionRecords(season, graph, 'episodes');
        if (connection?.pageInfo?.hasNextPage === true
            || (Number.isInteger(connection.totalCount) && connection.totalCount > records.length)) complete = false;
        for (let episodeIndex = 0; episodeIndex < records.length; episodeIndex += 1) {
            const record = records[episodeIndex];
            const id = cleanText(record.videoId);
            const episodeNumber = integer(record.number);
            if (!/^\d+$/.test(id) || !episodeNumber) {
                complete = false;
                continue;
            }
            const playbackUrl = `https://www.netflix.com/watch/${id}`;
            episodes.push({
                id: `netflix:${id}`, provider: 'netflix', seasonNumber, episodeNumber,
                title: cleanText(record.title) || `Episode ${episodeNumber}`,
                description: cleanText(record.shortSynopsis),
                thumbnailUrl: graphArtwork(record, 'MERCH_STILL'),
                playbackUrl, detailUrl: catalogUrl, sourceUrl: playbackUrl,
                executionMode: 'external-backend', backendId: 'netflix', selected: true,
            });
        }
    }
    return {
        episodes: episodes.sort((left, right) =>
            left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber
        ),
        complete,
    };
}

const NETFLIX_SEASONS_OPERATION = Object.freeze({
    name: 'PreviewModalEpisodeSelector',
    id: 'dbc3b274-d4f9-4811-aaf1-d082d3b936f2',
});
const NETFLIX_EPISODES_OPERATION = Object.freeze({
    name: 'PreviewModalEpisodeSelectorSeasonEpisodes',
    id: '4cf0a279-dd32-454d-9758-486359c0d48b',
});

async function requestNetflixGraphQL(operation, variables) {
    const response = await fetch('https://www.netflix.com/graphql', {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Netflix.context.operation-name': operation.name,
        },
        body: JSON.stringify({
            operationName: operation.name,
            variables,
            extensions: { persistedQuery: { id: operation.id, version: 102 } },
        }),
    });
    if (!response.ok) throw new Error(`Netflix member catalogue request failed (${response.status}).`);
    const payload = await response.json();
    if (payload?.errors?.length || !payload?.data) {
        throw new Error('Netflix did not return a complete signed-in catalogue response.');
    }
    return payload.data;
}

function netflixSynopsis(record) {
    const contextual = record?.contextualSynopsis;
    return cleanText(
        contextual?.text
        || contextual?.synopsis?.text
        || contextual?.synopsis
        || record?.shortSynopsis,
    );
}

async function netflixSeasonEpisodes(seasonId, expectedCount) {
    const records = [];
    let cursor = null;
    for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
        const data = await requestNetflixGraphQL(NETFLIX_EPISODES_OPERATION, {
            seasonId: Number(seasonId),
            cursor,
            count: Math.max(1, Math.min(100, expectedCount || 100)),
            opaqueImageFormat: 'WEBP',
            artworkContext: {},
        });
        const season = Array.isArray(data.videos) ? data.videos[0] : null;
        const connection = season?.episodes;
        if (!season || !connection || !Array.isArray(connection.edges)) {
            throw new Error('Netflix did not return a complete season catalogue.');
        }
        records.push(...connection.edges.map((edge) => edge?.node).filter(Boolean));
        if (connection.pageInfo?.hasNextPage !== true) {
            return { seasonNumber: integer(season.number), records };
        }
        const nextCursor = cleanText(connection.pageInfo?.endCursor);
        if (!nextCursor || nextCursor === cursor) {
            throw new Error('Netflix exposed an incomplete episode page without a usable cursor.');
        }
        cursor = nextCursor;
    }
    throw new Error('Netflix episode pagination did not complete.');
}

async function completeNetflixMemberCatalog({ show, catalogUrl, requestedTitleId }) {
    const showId = cleanText(show?.videoId);
    if (!/^\d+$/.test(showId)) return [];
    const expectedSeasonCount = integer(graphConnection(show, 'seasons').totalCount) || 100;
    const seasonData = await requestNetflixGraphQL(NETFLIX_SEASONS_OPERATION, {
        showId: Number(showId),
        seasonCount: expectedSeasonCount,
    });
    const showRecord = Array.isArray(seasonData.videos) ? seasonData.videos[0] : null;
    const seasonsConnection = showRecord?.seasons;
    const seasonEdges = seasonsConnection?.edges;
    if (!Array.isArray(seasonEdges)
        || !seasonEdges.length
        || seasonsConnection.pageInfo?.hasNextPage === true
        || seasonEdges.length !== expectedSeasonCount) {
        throw new Error('Netflix exposed only part of this series catalogue. Queue Mode will not guess the missing seasons.');
    }
    const episodes = [];
    for (let seasonIndex = 0; seasonIndex < seasonEdges.length; seasonIndex += 1) {
        const season = seasonEdges[seasonIndex]?.node || {};
        const seasonId = cleanText(season.videoId);
        const expectedEpisodeCount = integer(season.episodes?.totalCount);
        if (!/^\d+$/.test(seasonId) || !expectedEpisodeCount) {
            throw new Error('Netflix did not provide an exact season identity and episode count.');
        }
        const completed = await netflixSeasonEpisodes(seasonId, expectedEpisodeCount);
        if (completed.records.length !== expectedEpisodeCount) {
            throw new Error('Netflix exposed only part of this series catalogue. Queue Mode will not guess the missing episodes.');
        }
        const seasonNumber = completed.seasonNumber || seasonIndex + 1;
        for (const record of completed.records) {
            const episodeId = cleanText(record.videoId);
            const episodeNumber = integer(record.number);
            const title = cleanText(record.title);
            if (!/^\d+$/.test(episodeId) || !episodeNumber || !title) {
                throw new Error('Netflix returned an available episode without an exact identity, position, or title.');
            }
            if (record.isAvailable === false || record.isPlayable === false) continue;
            const playbackUrl = `https://www.netflix.com/watch/${episodeId}`;
            episodes.push({
                id: `netflix:${episodeId}`, provider: 'netflix', seasonNumber, episodeNumber,
                title,
                description: netflixSynopsis(record),
                thumbnailUrl: cleanText(record.artwork?.url),
                playbackUrl, detailUrl: catalogUrl, sourceUrl: playbackUrl,
                executionMode: 'external-backend', backendId: 'netflix', selected: true,
            });
        }
    }
    const unique = new Map(episodes.map((episode) => [episode.id, episode]));
    if (!unique.size || (requestedTitleId && showId !== requestedTitleId
        && !unique.has(`netflix:${requestedTitleId}`))) {
        throw new Error('Netflix could not connect this watch link to exactly one available episode in its complete series catalogue.');
    }
    return [...unique.values()].sort((left, right) =>
        left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber
    );
}

function metaValue(page, property) {
    const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return cleanText(String(page || '').match(
        new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)`, 'i'),
    )?.[1]);
}

function walk(value, visit, seen = new Set()) {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    visit(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) walk(child, visit, seen);
}

function episodeRecords(payloads, catalogUrl) {
    const records = new Map();
    for (const payload of payloads) walk(payload, (value) => {
        const episodeNumber = integer(value.episodeNumber ?? value.episode ?? value.episode_index);
        const seasonNumber = integer(value.seasonNumber ?? value.season ?? value.season_index);
        const id = titleId(value.url || value.sameAs || value.id || value.videoId || value.titleId);
        if (!id || !seasonNumber || !episodeNumber) return;
        const playbackUrl = `https://www.netflix.com/watch/${id}`;
        records.set(`${seasonNumber}:${episodeNumber}:${id}`, {
            id: `netflix:${id}`,
            provider: 'netflix',
            seasonNumber,
            episodeNumber,
            title: cleanText(value.name || value.title || value.episodeTitle) || `Episode ${episodeNumber}`,
            description: cleanText(value.description || value.synopsis),
            thumbnailUrl: cleanText(value.image?.url || value.image || value.thumbnailUrl),
            playbackUrl,
            detailUrl: catalogUrl,
            sourceUrl: playbackUrl,
            executionMode: 'external-backend',
            backendId: 'netflix',
            selected: true,
        });
    });
    return [...records.values()].sort((left, right) =>
        left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber
    );
}

function publicTitleMetadata(payloads) {
    let best = {};
    for (const payload of payloads) walk(payload, (value) => {
        const type = Array.isArray(value['@type']) ? value['@type'].join(' ') : value['@type'];
        if (!/Movie|TVSeries|CreativeWorkSeries/i.test(cleanText(type))) return;
        if (JSON.stringify(value).length > JSON.stringify(best).length) best = value;
    });
    return best;
}

async function requestPage(url, credentials = 'omit') {
    const response = await fetch(url, {
        headers: { Accept: 'text/html,application/xhtml+xml' },
        // Netflix's signed-in application shell does not consistently include
        // the public GraphQL season/episode catalogue. The public title page
        // does, and it is the same source used by the metadata provider.
        credentials,
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Netflix catalogue request failed (${response.status}).`);
    return response.text();
}

export async function discoverNetflixCatalog(url) {
    const requestedTitleId = titleId(url.href);
    const requestedCatalogUrl = canonicalTitleUrl(url);
    const page = await requestPage(requestedCatalogUrl);
    const payloads = jsonScripts(page);
    const graph = graphqlData(page);
    const requestedGraphRecord = graphMainRecord(graph);
    const parentShow = graphParentShow(requestedGraphRecord, graph);
    const graphRecord = Object.keys(parentShow).length ? parentShow : requestedGraphRecord;
    const graphId = titleId(graphRecord.videoId);
    const canonicalPageId = titleId(metaValue(page, 'og:url'));
    const catalogUrl = `https://www.netflix.com/title/${graphId || canonicalPageId || titleId(requestedCatalogUrl)}`;
    const metadata = publicTitleMetadata(payloads);
    const graphCatalog = graphEpisodeRecords(graphRecord, graph, catalogUrl);
    let episodes = graphCatalog.episodes.length ? graphCatalog.episodes : episodeRecords(payloads, catalogUrl);
    if (graphCatalog.episodes.length && !graphCatalog.complete) {
        episodes = await completeNetflixMemberCatalog({
            show: graphRecord,
            catalogUrl,
            requestedTitleId,
        });
    }
    const pageTitle = cleanText(page.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1])
        .replace(/\s*[-|–—]\s*Netflix(?: Official Site)?\s*$/i, '')
        .replace(/^Watch\s+/i, '');
    const seriesTitle = cleanText(graphRecord.title || metadata.name || metadata.title) || pageTitle || `Netflix ${titleId(catalogUrl)}`;
    const image = graphArtwork(graphRecord, 'BOXSHOT') || cleanText(metadata.image?.url || metadata.image);
    if (episodes.length) {
        const selectedEpisode = episodes.find((episode) => episode.id === `netflix:${requestedTitleId}`) || null;
        const grouped = new Map();
        for (const episode of episodes) {
            if (!grouped.has(episode.seasonNumber)) grouped.set(episode.seasonNumber, {
                id: `netflix-season-${episode.seasonNumber}`,
                number: episode.seasonNumber,
                title: `Season ${episode.seasonNumber}`,
                episodes: [],
            });
            grouped.get(episode.seasonNumber).episodes.push(episode);
        }
        return {
            provider: 'netflix', mediaKind: 'series', seriesTitle,
            seriesDescription: cleanText(graphRecord.shortSynopsis || metadata.description), seriesPosterUrl: image,
            seriesArtworkShape: 'portrait', seriesSeasonCount: grouped.size,
            seriesEpisodeCount: episodes.length, sourceUrl: catalogUrl,
            discovery: 'provider-adapter', externalBackend: true,
            selectedEpisode,
            seasons: [...grouped.values()],
        };
    }
    const type = cleanText(graphRecord.__typename || metadata['@type']);
    const movie = /Movie/i.test(type);
    return {
        provider: 'netflix', mediaKind: movie ? 'movie' : 'series', seriesTitle,
        seriesDescription: cleanText(metadata.description), seriesPosterUrl: image,
        seriesArtworkShape: 'portrait', sourceUrl: catalogUrl,
        discovery: 'provider-adapter', externalBackend: true,
        seasons: [{
            id: movie ? 'netflix-movie' : 'netflix-complete-title',
            number: null,
            title: movie ? 'Movie' : 'Complete title',
            episodes: [{
                id: `netflix:${titleId(catalogUrl)}`, provider: 'netflix',
                seasonNumber: null, episodeNumber: null, title: seriesTitle,
                playbackUrl: catalogUrl, detailUrl: catalogUrl, sourceUrl: catalogUrl,
                executionMode: 'external-backend', backendId: 'netflix', selected: true,
            }],
        }],
    };
}

export const netflixAdapter = {
    id: 'netflix',
    matches(url) {
        return NETFLIX_HOSTS.has(url.hostname.toLowerCase())
            && /^\/(?:title|watch)\/\d+(?:\/|$)/i.test(url.pathname);
    },
    discover: discoverNetflixCatalog,
};
