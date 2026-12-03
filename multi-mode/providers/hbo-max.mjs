const MAX_HOSTS = new Set(['hbomax.com', 'www.hbomax.com', 'play.hbomax.com']);
const MAX_ID = /(?:[0-9a-f]{8}-[0-9a-f-]{27}|PROM\d+)/i;
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function integer(value) {
    const parsed = Number.parseInt(String(value || ''), 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function contentId(value) {
    const matches = cleanText(value).match(new RegExp(MAX_ID.source, 'ig'));
    return matches?.at(-1) || '';
}

function titleValue(item) {
    const title = item?.title && typeof item.title === 'object' ? item.title : {};
    return cleanText(title.full || title.short);
}

function extractNextData(page) {
    const match = String(page || '').match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) throw new Error('HBO Max did not expose its public catalogue data.');
    try {
        return JSON.parse(match[1].replace(/&quot;/gi, '"').replace(/&amp;/gi, '&'));
    } catch {
        throw new Error('HBO Max returned invalid public catalogue data.');
    }
}

function mappedValues(data) {
    const mapped = data?.props?.pageProps?.mappedData;
    if (!mapped || typeof mapped !== 'object') return [];
    return Object.values(mapped).map((value) => {
        if (typeof value === 'string' && value.trimStart().startsWith('{')) {
            try { return JSON.parse(value); } catch { return value; }
        }
        return value;
    });
}

function pageData(data) {
    const value = data?.props?.pageProps?.pageData;
    if (value && typeof value === 'object') return value;
    if (typeof value === 'string' && value.trimStart().startsWith('{')) {
        try { return JSON.parse(value); } catch { return {}; }
    }
    return {};
}

function mappedValue(data, reference) {
    const key = cleanText(reference);
    if (!key) return '';
    const mapped = data?.props?.pageProps?.mappedData;
    return cleanText(mapped && Object.hasOwn(mapped, key) ? mapped[key] : reference);
}

function seoValue(data, propertyValue) {
    const setting = (Array.isArray(pageData(data)?.seoSettings) ? pageData(data).seoSettings : [])
        .find((item) => cleanText(item?.propertyValue).toLowerCase() === propertyValue.toLowerCase());
    return mappedValue(data, setting?.values?.content);
}

function customPageRecord(data, values, normalizedShowId) {
    if (!normalizedShowId) return null;
    const seasons = values.find((value) => Array.isArray(value)
        && value.some((season) => integer(season?.seasonNumber) > 0
            && Array.isArray(season?.episodes)
            && season.episodes.some((episode) => {
                const episodeUrl = cleanText(episode?.episodeUrl);
                return episodeUrl.includes(`/show/${normalizedShowId}/`)
                    && Boolean(contentId(episodeUrl));
            })));
    if (!seasons) return null;

    const props = data?.props?.pageProps || {};
    const details = pageData(data);
    const screenTitle = cleanText(props.screenName || details?.title?.value)
        .replace(/^watch\s+/i, '')
        .replace(/\s*\|\s*hbo\s*max\s*$/i, '');
    const title = seoValue(data, 'og:image:alt') || screenTitle;
    if (!title) return null;
    const description = mappedValue(data, details?.description?.value);
    const image = seoValue(data, 'og:image');
    return {
        hbomaxId: normalizedShowId,
        type: 'series',
        title: { short: title, full: title },
        summary: { short: description, full: description },
        images: image ? { 'default-wide': image } : {},
        releaseYear: integer(seoValue(data, 'og:video:release_date')),
        seasons,
    };
}

function contentRecord(data, expectedShowId = '') {
    const values = mappedValues(data);
    const records = values
        .filter((value) => value && typeof value === 'object'
            && cleanText(value.hbomaxId)
            && value.title && typeof value.title === 'object'
            && value.images && typeof value.images === 'object')
        .sort((left, right) => Number(Boolean(right.seasons)) - Number(Boolean(left.seasons))
            || JSON.stringify(right).length - JSON.stringify(left).length);
    const normalizedShowId = contentId(expectedShowId).toLowerCase();
    const exactRecord = normalizedShowId
        ? records.find((record) => contentId(record.hbomaxId).toLowerCase() === normalizedShowId)
        : null;
    if (exactRecord) return exactRecord;

    // Some HBO Max title pages expose their provider-owned catalogue in split
    // mapped records: TVSeries JSON-LD carries the show identity and a separate
    // array carries the complete season guide. Recombine only an exact-ID pair.
    if (normalizedShowId) {
        const schema = values.find((value) => value && typeof value === 'object'
            && !Array.isArray(value)
            && cleanText(value['@type']).toLowerCase() === 'tvseries'
            && contentId(value.url).toLowerCase() === normalizedShowId);
        const seasons = values.find((value) => Array.isArray(value)
            && value.some((season) => integer(season?.seasonNumber) > 0
                && Array.isArray(season?.episodes)
                && season.episodes.some((episode) => contentId(episode?.episodeUrl))));
        if (schema && seasons) {
            const rating = Array.isArray(schema.contentRating)
                ? cleanText(schema.contentRating[0])
                : cleanText(schema.contentRating);
            return {
                hbomaxId: normalizedShowId,
                type: 'series',
                title: { short: cleanText(schema.name), full: cleanText(schema.name) },
                summary: { short: cleanText(schema.description), full: cleanText(schema.description) },
                images: { 'default-wide': cleanText(schema.image) },
                genres: Array.isArray(schema.genre) ? schema.genre : [schema.genre].filter(Boolean),
                localizedRating: { classifier: rating },
                seasons,
            };
        }
        const custom = customPageRecord(data, values, normalizedShowId);
        if (custom) return custom;
    }
    return records[0] || {};
}

async function requestPage(url) {
    const response = await fetch(url, {
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0' },
        credentials: 'omit',
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`HBO Max catalogue request failed (${response.status}).`);
    return response.text();
}

function watchId(url) {
    return url.pathname.match(/^\/video\/watch\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase() || '';
}

async function resolveWatchCatalogUrl(url) {
    const episodeId = watchId(url);
    if (!episodeId) return '';
    try {
        const response = await chrome.runtime.sendMessage({
            type: 'MAX_RESOLVE_CATALOG_URL',
            episodeId,
        });
        if (response?.catalogUrl) return response.catalogUrl;
    } catch {
        // A fresh browser session can still resolve from provider page data.
    }
    const candidates = [
        url.href,
        `https://www.hbomax.com/video/watch/${episodeId}`,
    ];
    for (const candidate of candidates) {
        try {
            const page = await requestPage(candidate);
            const identityIndex = page.toLowerCase().indexOf(episodeId);
            if (identityIndex < 0) continue;
            const nearby = [...page.matchAll(/(?:https?:\\?\/\\?\/[^"'\s\\]+)?\\?\/(show)\\?\/([0-9a-f-]{36})/gi)]
                .map((match) => ({
                    url: `https://www.hbomax.com/show/${match[2].toLowerCase()}`,
                    distance: Math.abs((match.index || 0) - identityIndex),
                }))
                .sort((left, right) => left.distance - right.distance);
            if (nearby[0]) return nearby[0].url;
        } catch {
            // Try the public counterpart before refusing an unresolved watch link.
        }
    }
    return '';
}

async function completeSeriesRecord(record, showUrl) {
    const seasons = Array.isArray(record.seasons) ? record.seasons : [];
    const advertised = seasons.filter((season) => integer(season?.seasonNumber) > 0);
    const missing = advertised.filter((season) => !Array.isArray(season?.episodes) || !season.episodes.length);
    if (!missing.length) return record;

    const loaded = await Promise.all(missing.map(async (season) => {
        const number = integer(season?.seasonNumber);
        const slug = cleanText(season?.seasonNumberSlug);
        if (!slug) {
            throw new Error(`HBO Max advertised Season ${number}, but did not expose its season selector link.`);
        }
        const seasonUrl = `${showUrl}/${encodeURIComponent(slug)}`;
        const data = extractNextData(await requestPage(seasonUrl));
        const selectedNumber = integer(data?.props?.pageProps?.selectedSeasonNumber);
        if (selectedNumber && selectedNumber !== number) {
            throw new Error(`HBO Max returned Season ${selectedNumber} while loading Season ${number}.`);
        }
        const seasonRecord = contentRecord(data, record?.hbomaxId);
        if (contentId(seasonRecord?.hbomaxId).toLowerCase() !== contentId(record?.hbomaxId).toLowerCase()) {
            throw new Error(`HBO Max returned a different show while loading Season ${number}.`);
        }
        const matchingSeason = (Array.isArray(seasonRecord?.seasons) ? seasonRecord.seasons : [])
            .find((candidate) => cleanText(candidate?.seasonId) === cleanText(season?.seasonId))
            || (seasonRecord?.seasons || []).find((candidate) => integer(candidate?.seasonNumber) === number);
        if (!matchingSeason || !Array.isArray(matchingSeason.episodes) || !matchingSeason.episodes.length) {
            throw new Error(`HBO Max did not return the advertised episodes for Season ${number}.`);
        }
        return { ...season, ...matchingSeason };
    }));
    const byNumber = new Map(loaded.map((season) => [integer(season?.seasonNumber), season]));
    return {
        ...record,
        seasons: seasons.map((season) => byNumber.get(integer(season?.seasonNumber)) || season),
    };
}

function episodeRecord(episode, seasonNumber, showUrl) {
    const episodeId = contentId(episode?.episodeUrl) || contentId(episode?.hbomaxId);
    const episodeNumber = integer(episode?.episodeNumber);
    if (!episodeId || !seasonNumber || !episodeNumber) return null;
    const summary = episode?.summary && typeof episode.summary === 'object' ? episode.summary : {};
    const images = episode?.images && typeof episode.images === 'object' ? episode.images : {};
    let observedEpisodeUrl = `https://www.hbomax.com/video/watch/${episodeId}`;
    try {
        observedEpisodeUrl = new URL(cleanText(episode?.episodeUrl) || observedEpisodeUrl, showUrl).href;
    } catch {
        // The exact episode UUID still provides the public episode identity.
    }
    // Queue Mode must enter the same autoplaying player route as a working
    // individual capture. Keep the catalogue URL separately for metadata.
    const playbackUrl = `https://play.hbomax.com/video/watch/${episodeId}`;
    return {
        id: `max:${episodeId}`,
        provider: 'max',
        seasonNumber,
        episodeNumber,
        title: titleValue(episode) || `Episode ${episodeNumber}`,
        description: cleanText(summary.full || summary.short),
        thumbnailUrl: cleanText(images.default || images['cover-artwork-horizontal']),
        playbackUrl,
        publicEpisodeUrl: observedEpisodeUrl,
        detailUrl: showUrl,
        catalogUrl: showUrl,
        selected: true,
    };
}

export async function discoverHBOMaxCatalog(url) {
    if (!MAX_HOSTS.has(url.hostname.toLowerCase())) {
        throw new Error('Enter an HBO Max /show/ link so Queue Mode can load the complete episode guide.');
    }
    if (watchId(url)) {
        const catalogUrl = await resolveWatchCatalogUrl(url);
        if (!catalogUrl) {
            throw new Error('HBO Max did not expose a provider-confirmed parent show for this episode. Open its show page once, then load this player link again.');
        }
        url = new URL(catalogUrl);
    }
    if (!/^\/show\/[0-9a-f-]{36}(?:\/|$)/i.test(url.pathname)) {
        throw new Error('Enter an HBO Max /show/ link so Queue Mode can load the complete episode guide.');
    }
    const showId = url.pathname.match(/^\/show\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase() || '';
    const showUrl = `https://www.hbomax.com/show/${showId}`;
    let record = contentRecord(extractNextData(await requestPage(showUrl)), showId);
    if (!record || !titleValue(record)) throw new Error('HBO Max did not identify this public show catalogue.');
    record = await completeSeriesRecord(record, showUrl);
    const seasons = (Array.isArray(record.seasons) ? record.seasons : [])
        .map((season) => {
            const number = integer(season?.seasonNumber);
            const episodes = (Array.isArray(season?.episodes) ? season.episodes : [])
                .map((episode) => episodeRecord(episode, number, showUrl))
                .filter(Boolean)
                .sort((left, right) => left.episodeNumber - right.episodeNumber);
            return number && episodes.length ? {
                id: `max-season-${number}`,
                number,
                title: `Season ${number}`,
                episodes,
            } : null;
        })
        .filter(Boolean)
        .sort((left, right) => left.number - right.number);
    if (!seasons.length) throw new Error('HBO Max returned no numbered episodes for this show.');
    const images = record.images && typeof record.images === 'object' ? record.images : {};
    const summary = record.summary && typeof record.summary === 'object' ? record.summary : {};
    return {
        provider: 'max',
        mediaKind: 'series',
        seriesTitle: titleValue(record),
        seriesDescription: cleanText(summary.full || summary.short),
        seriesPosterUrl: cleanText(images['cover-artwork'] || images['default-wide']),
        seriesArtworkShape: cleanText(images['cover-artwork']) ? 'portrait' : 'landscape',
        seriesYear: integer(record.releaseYear),
        seriesContentRating: cleanText(record.localizedRating?.classifier),
        seriesGenres: Array.isArray(record.genres) ? record.genres.map(cleanText).filter(Boolean) : [],
        seriesSeasonCount: seasons.length,
        seriesEpisodeCount: seasons.reduce((total, season) => total + season.episodes.length, 0),
        sourceUrl: showUrl,
        discovery: 'provider-adapter',
        seasons,
    };
}

export const hboMaxAdapter = {
    id: 'max',
    matches(url) {
        return MAX_HOSTS.has(url.hostname.toLowerCase())
            && /^(?:\/show|\/video\/watch)\/[0-9a-f-]{36}(?:\/|$)/i.test(url.pathname);
    },
    discover: discoverHBOMaxCatalog,
    async activate(tabId, context = {}) {
        for (let attempt = 0; attempt < 60; attempt += 1) {
            try {
                const response = await chrome.tabs.sendMessage(tabId, {
                    type: 'MULTI_MODE_ACTIVATE_PLAYBACK',
                    provider: 'max',
                    playbackUrl: context.playbackUrl || '',
                });
                if (response?.activated || response?.requiresUser) {
                    return response;
                }
            } catch {
                // The worker tab can finish loading before its content script is ready.
            }
            try {
                const results = await chrome.scripting.executeScript({
                    target: { tabId, allFrames: true },
                    func: async (playbackUrl) => {
                        let expectedId = '';
                        try {
                            expectedId = new URL(playbackUrl).pathname
                                .match(/\/video\/watch\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase() || '';
                        } catch { return { activated: false }; }
                        const contextMatches = [location.href, document.referrer].some((value) => {
                            try {
                                return new URL(value).pathname.toLowerCase().includes(`/video/watch/${expectedId}`);
                            } catch { return false; }
                        });
                        if (!expectedId || !contextMatches) return { activated: false };
                        const roots = [document];
                        let video = null;
                        for (let index = 0; index < roots.length && !video; index += 1) {
                            video = roots[index].querySelector?.('video') || null;
                            roots[index].querySelectorAll?.('*').forEach((element) => {
                                if (element.shadowRoot) roots.push(element.shadowRoot);
                            });
                        }
                        if (!video) return { activated: false };
                        if (!video.paused) return { activated: true, action: 'exact-player-playing-frame' };
                        try {
                            // Muted autoplay can start the exact Queue worker
                            // without a page gesture. Do not await play(): the
                            // intercepted license request may leave it pending.
                            video.muted = true;
                            const playAttempt = video.play();
                            playAttempt?.catch?.(() => {});
                            return { activated: true, action: 'exact-player-muted-play-requested-frame' };
                        } catch {
                            return { activated: false };
                        }
                    },
                    args: [context.playbackUrl || ''],
                });
                const activated = results.find((entry) => entry?.result?.activated)?.result;
                if (activated) return activated;
            } catch {
                // Keep polling while Max creates or replaces its player frame.
            }
            await delay(500);
        }
        return { activated: false, requiresUser: true };
    },
};
