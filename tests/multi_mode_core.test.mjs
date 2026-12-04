import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    DEFAULT_MULTI_MODE_SETTINGS,
    normalizeMultiModeSettings,
    useSharedMetadataSettings,
    buildDownloaderArguments,
    buildQueueMediaCommand,
    buildQueueLocalCommand,
    createCrunchyrollExistingEpisodeGuard,
    quoteShellArgument,
    formatDownloaderArgumentPreview,
    createDirectLinkCatalog,
    createManualLinkCatalog,
    getSelectedEpisodes,
    getSelectionState,
    setAllEpisodesSelected,
    buildBatchJobs,
} from '../multi-mode/core.mjs';
import {
    MultiModeCaptureOwnership,
    hasRequiredProtectedHeaders,
    mergeCaptureHeaders,
    prepareManifestForDispatch,
} from '../multi-mode/capture-state.mjs';
import { discoverProviderCatalog, getRegisteredProviderIds } from '../multi-mode/providers/registry.mjs';
import { discoverNetflixCatalog, netflixAdapter } from '../multi-mode/providers/netflix.mjs';
import { buildNetflixNormalArguments } from '../multi-mode/netflix-settings.mjs';
import { crunchyrollAdapter, discoverCrunchyrollCatalog } from '../multi-mode/providers/crunchyroll.mjs';
import { disneyPlusAdapter, discoverDisneyPlusCatalog } from '../multi-mode/providers/disneyplus.mjs';
import { discoverHBOMaxCatalog, hboMaxAdapter } from '../multi-mode/providers/hbo-max.mjs';
import { amazonPrimeEpisodeRecords } from '../multi-mode/providers/amazon-prime.mjs';
import { bbcIPlayerAdapter, discoverBBCIPlayerCatalog } from '../multi-mode/providers/bbc-iplayer.mjs';
import { buildBBCIPlayerCommand } from '../multi-mode/bbc-iplayer-settings.mjs';
import { discoverPBSKidsCatalog, pbsKidsAdapter } from '../multi-mode/providers/pbs-kids.mjs';
import { buildTubiCatalog, tubiAdapter } from '../multi-mode/providers/tubi.mjs';
import {
    getBroadwayHDDetailLink,
    getCrunchyrollDetailLink,
    resolveLPMAEGDetailLink,
    resolveMMEDetailLink,
} from '../panel/metadata-links.mjs';
import { applyPreferredSubtitleLanguage, buildNormalMediaCommand, quoteCommandValue } from '../panel/command-builder.mjs';
import { createSubtitleRetentionCommand, getSelectedSubtitleLanguage } from '../panel/command-builder.mjs';
import {
    buildParamountPlusArguments,
    getParamountPlusPageTitle,
    isParamountPlusPage,
} from '../multi-mode/paramountplus-settings.mjs';
import {
    DEFAULT_NETFLIX_SETTINGS,
    buildNetflixArguments,
    buildNetflixServiceArguments,
    getNetflixPageTitle,
    isNetflixPage,
} from '../multi-mode/netflix-settings.mjs';
import {
    buildHBOMaxArguments,
    isHBOMaxPage,
    normalizeHBOMaxSettings,
} from '../multi-mode/hbo-max-settings.mjs';

const contentScriptSource = readFileSync(new URL('../content_script.js', import.meta.url), 'utf8');
const messageProxySource = readFileSync(new URL('../message_proxy.js', import.meta.url), 'utf8');
const queuePageSource = readFileSync(new URL('../multi-mode/multi-mode.js', import.meta.url), 'utf8');
const backgroundSource = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const hboMaxAdapterSource = readFileSync(new URL('../multi-mode/providers/hbo-max.mjs', import.meta.url), 'utf8');
const tubiAdapterSource = readFileSync(new URL('../multi-mode/providers/tubi.mjs', import.meta.url), 'utf8');

test('defaults mirror the requested visible Queue Mode media preferences', () => {
    const settings = normalizeMultiModeSettings();
    assert.equal(settings.container, 'mkv');
    assert.equal(settings.videoMode, '1080');
    assert.equal(settings.audioMode, 'best');
    assert.equal(settings.preferredAudioLanguage, 'en');
    assert.equal(settings.subtitleMode, 'all');
    assert.equal(settings.preferredSubtitleLanguage, 'en');
    assert.equal(settings.onlyPreferredSubtitleLanguage, true);
    assert.equal(settings.useShakaPackager, true);
    assert.equal(settings.externalSubtitles, true);
    assert.equal(settings.keepDownloaderLog, false);
    assert.deepEqual(settings.companion, {
        enabled: false,
        projectFolder: '',
        destination: '',
        closeTerminalOnComplete: false,
    });
    assert.equal('simultaneousJobs' in settings, false);
    assert.equal('filenameTemplate' in settings, false);
    assert.deepEqual(buildDownloaderArguments(settings), [
        '-M', 'format=mkv', '--no-log', '-sv', 'res=1920*:for=best',
        '-sa', 'lang=^en(-.*)?$:for=best', '-ss', 'lang=^en(-.*)?$:for=best',
    ]);
    assert.deepEqual(buildDownloaderArguments({ ...settings, preferredSubtitleLanguage: 'fr' }), [
        '-M', 'format=mkv', '--no-log', '-sv', 'res=1920*:for=best',
        '-sa', 'lang=^en(-.*)?$:for=best', '-ss', 'lang=^fr(-.*)?$:for=best',
    ]);
    assert.deepEqual(buildDownloaderArguments({ ...settings, onlyPreferredSubtitleLanguage: false }), [
        '-M', 'format=mkv', '--no-log', '-sv', 'res=1920*:for=best',
        '-sa', 'lang=^en(-.*)?$:for=best', '-ss', 'all',
    ]);
    assert.deepEqual(buildDownloaderArguments({ ...settings, preferredAudioLanguage: 'fr' }), [
        '-M', 'format=mkv', '--no-log', '-sv', 'res=1920*:for=best',
        '-sa', 'lang=^fr(-.*)?$:for=best', '-ss', 'lang=^en(-.*)?$:for=best',
    ]);
    assert.match(formatDownloaderArgumentPreview(settings), /^--use-shaka-packager /);
});

test('normal preferred subtitle control replaces conflicting selectors and matches English variants', () => {
    const rewritten = applyPreferredSubtitleLanguage(
        '-M format=mkv -ss all -ds all --save-dir /tmp/DisneyPlus',
        'en',
        true,
    );
    assert.match(rewritten, /-ss "lang=\^en\(-\.\*\)\?\\\$:for=best"/);
    assert.doesNotMatch(rewritten, /-ss all|-ds all/);
    assert.equal(applyPreferredSubtitleLanguage('-M format=mkv -ss all', 'en', false), '-M format=mkv -ss all');
    assert.equal(getSelectedSubtitleLanguage(rewritten), 'en');
});

test('normal downloads stage temporary work locally and resolve only their own marked output', () => {
    const command = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://www.disneyplus.com/play/ad5f6c58-8513-4de1-8420-350ce867ffdd',
        },
        metadataGetterType: 'mme',
        metadataGetterConfig: {
            enabled: true,
            detailLink: 'https://www.disneyplus.com/browse/entity-example',
            projectFolder: '/tmp/MME',
        },
        outputDirectory: '/Volumes/Media/DisneyPlus',
    });
    assert.match(command, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/mediafab-download\.XXXXXX"/);
    assert.match(command, /--tmp-dir "\$mediafab_temp_dir"/);
    assert.match(command, /mediafab_marker_files/);
    assert.match(command, /mediafab_download_marker:t/);
});

test('MediaFab Queue Mode Companion settings are normalized without changing downloader options', () => {
    const settings = normalizeMultiModeSettings({
        companion: { enabled: true, projectFolder: '/Applications/MediaFab Queue Mode Companion' },
    });
    assert.deepEqual(settings.companion, {
        enabled: true,
        projectFolder: '/Applications/MediaFab Queue Mode Companion',
        destination: '',
        closeTerminalOnComplete: false,
    });
    assert.deepEqual(buildDownloaderArguments(settings), buildDownloaderArguments(DEFAULT_MULTI_MODE_SETTINGS));
});

test('Queue refreshes the selected getter together with its matching shared configuration', () => {
    const refreshed = useSharedMetadataSettings({
        ...DEFAULT_MULTI_MODE_SETTINGS,
        metadata: {
            enabled: true,
            getter: 'lpmaeg',
            projectFolder: '/Users/test/Live Performance Metadata and Extras Getter',
        },
    }, 'mme', {
        enabled: true,
        detailLink: '',
        projectFolder: '/Users/test/Media Metadata and Extras Getter',
    });
    assert.equal(refreshed.metadata.getter, 'mme');
    assert.equal(refreshed.metadata.projectFolder, '/Users/test/Media Metadata and Extras Getter');
    const [job] = buildBatchJobs(
        createManualLinkCatalog([{
            playbackUrl: 'https://www.crunchyroll.com/watch/GE00362087ENUS/example',
            detailUrl: 'https://www.crunchyroll.com/series/GW4HM7WQ5/example',
        }]),
        { ...refreshed, destination: '/tmp/Queue Output' },
    );
    const command = buildQueueMediaCommand(job, {
        manifest: { type: 'DASH', url: 'https://cdn.example.test/manifest.mpd', headers: {} },
        keys: [{ kid: 'aa', k: 'bb' }],
    });
    assert.match(command, /media_metadata_and_extras_getter\.py/);
    assert.doesNotMatch(command, /live_performance_metadata_and_extras_getter\.py/);
    assert.match(command, /--detail-link 'https:\/\/www\.crunchyroll\.com\/series\/GW4HM7WQ5\/example'/);
    assert.match(command, /--media-folder "\$mediafab_media_file"/);
});

test('legacy Queue Mode path templates are discarded', () => {
    const settings = normalizeMultiModeSettings({
        filenameTemplate: '{series}/Season {season2}/{series} - S{season2}E{episode2} - {title}',
    });
    assert.equal('filenameTemplate' in settings, false);
});

test('legacy simultaneous-job settings are discarded because batches are sequential', () => {
    assert.equal('simultaneousJobs' in normalizeMultiModeSettings({ simultaneousJobs: 10 }), false);
});

test('selection helpers support select all and build isolated jobs', () => {
    const catalog = createDirectLinkCatalog('https://example.test/episode/1');
    assert.equal(getSelectedEpisodes(catalog).length, 1);
    setAllEpisodesSelected(catalog, false);
    assert.deepEqual(getSelectionState(catalog.seasons[0].episodes), {
        checked: false,
        indeterminate: false,
        selectedCount: 0,
        totalCount: 1,
    });
    setAllEpisodesSelected(catalog, true);
    const settings = {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/media',
    };
    const jobs = buildBatchJobs(catalog, settings);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].detailUrl, 'https://example.test/episode/1');
    assert.equal(jobs[0].outputDirectory, '/tmp/media');
    assert.equal(jobs[0].closeTerminalOnComplete, false);
    assert.equal('saveName' in jobs[0], false);
    assert.deepEqual(jobs[0].downloaderArguments, buildDownloaderArguments(settings));
});

test('Queue Mode passes the close-Terminal preference to every queued job', () => {
    const settings = {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        companion: {
            ...DEFAULT_MULTI_MODE_SETTINGS.companion,
            closeTerminalOnComplete: true,
        },
    };
    const [job] = buildBatchJobs(createDirectLinkCatalog('https://example.test/episode/1'), settings);
    assert.equal(job.closeTerminalOnComplete, true);
});

test('Paramount+ renders real seasons and episodes while keeping one external backend job', async () => {
    const source = 'https://www.paramountplus.com/shows/legends-of-the-hidden-temple/?tracking=ignored';
    const showPage = `
        <meta property="og:title" content="Legends of the Hidden Temple - Watch on Paramount Plus">
        <meta property="og:image" content="https://images.example/show.jpg">
        <div class="about__header-title">Legends of the Hidden Temple</div>
        <div class="about__header-description">Temple adventures.</div>
        <span class="about__metadata-title">Year</span><span>1993</span>
        <span class="about__metadata-title">Seasons</span><span>2</span>
        <span class="about__metadata-title">Rating</span><span>TV-Y7</span>
        <span class="about__metadata-title">Genre</span><span>Kids &amp; Family</span>
        <option value="1">Season 1</option><option value="2">Season 2</option>`;
    const episode = (season, number, id, title) => `
        <div class="episode">
          <a href="/shows/video/${id}/">
            <abbr class="seNum" title="Season ${season}">S${season}</abbr>
            <abbr class="epNum" title="Episode ${number}">E${number}</abbr>
            <div class="epTitle">${title}</div>
            <div class="ep__copy">Description for ${title}</div>
          </a>
        </div>`;
    const responses = new Map([
        ['https://www.paramountplus.com/shows/legends-of-the-hidden-temple/', showPage],
        ['https://www.paramountplus.com/browse/all/', `var collectionConfig = ${JSON.stringify([
            { title: 'All+Shows+A-Z', model: 'shows', token: 'public-token' },
        ])};`],
        ['https://www.paramountplus.com/carousels/collections/configItems/shows/public-token/offset/0/limit/20/', JSON.stringify({
            result: {
                orientation: 'portrait', total: 1, data: [{
                    alt: 'Legends of the Hidden Temple', orientation: 'portrait',
                    thumb: 'https://images.example/w300-q60/temple-poster.jpg',
                }],
            },
        })],
        ['https://www.paramountplus.com/shows/legends-of-the-hidden-temple/episodes/1/',
            episode(1, 1, 'one', 'The Map') + episode(1, 2, 'two', 'The Temple')],
        ['https://www.paramountplus.com/shows/legends-of-the-hidden-temple/episodes/2/',
            episode(2, 1, 'three', 'The Return')],
    ]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({
        ok: responses.has(String(url)),
        status: responses.has(String(url)) ? 200 : 404,
        text: async () => responses.get(String(url)) || '',
        json: async () => JSON.parse(responses.get(String(url)) || '{}'),
    });
    let catalog;
    try {
        catalog = await discoverProviderCatalog(source);
    } finally {
        globalThis.fetch = originalFetch;
    }
    assert.equal(catalog.provider, 'paramountplus');
    assert.equal(catalog.externalBackend, true);
    assert.equal(catalog.seriesTitle, 'Legends of the Hidden Temple');
    assert.equal(catalog.seriesPosterUrl, 'https://images.example/w1400-q90/temple-poster.jpg');
    assert.equal(catalog.seriesArtworkShape, 'portrait');
    assert.equal(catalog.seasons.length, 2);
    assert.equal(catalog.seasons[0].episodes.length, 2);
    assert.equal(catalog.seasons[1].episodes[0].title, 'The Return');
    assert.equal(catalog.seriesEpisodeCount, 3);

    catalog.seasons[0].episodes[1].selected = false;

    const [job] = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/Paramount Queue',
        metadata: {
            enabled: true,
            getter: 'mme',
            projectFolder: '/tmp/MME',
        },
    });
    assert.equal(job.executionMode, 'external-backend');
    assert.equal(job.backendId, 'paramountplus');
    assert.equal(job.outputDirectory, '/tmp/Paramount Queue');
    assert.equal(job.sourceUrl, 'https://www.paramountplus.com/shows/legends-of-the-hidden-temple/');
    assert.equal(job.metadata.enabled, true);
    assert.equal(job.metadata.getter, 'mme');
    assert.deepEqual(job.backendArguments.slice(0, 8), [
        '--quality', '1080', '--range', 'SDR', '--lang', 'orig', '--s-lang', 'en',
    ]);
    const wantedIndex = job.backendArguments.indexOf('--wanted');
    assert.ok(wantedIndex >= 0);
    assert.equal(job.backendArguments[wantedIndex + 1], 'S01E01,S02E01');
    assert.equal(buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS,
    }).length, 1);
});

test('Paramount+ settings produce structured public media arguments without private backend controls', () => {
    const args = buildParamountPlusArguments({
        quality: '2160', range: 'DV,HDR10,SDR', subtitleLanguage: 'en',
        wanted: 'S01-S03', forcedSubtitles: false, adaptiveWorkers: true,
    });
    assert.deepEqual(args.slice(0, 6), ['--quality', '2160', '--range', 'DV,HDR10,SDR', '--lang', 'orig']);
    assert.ok(args.includes('--wanted'));
    assert.ok(args.includes('--adaptive-workers'));
    assert.ok(!args.includes('--forced-subs'));
    for (const forbidden of ['--proxy', '--remote', '--cdm', '--profile', '--output', '--postscript']) {
        assert.ok(!args.includes(forbidden));
    }
    assert.equal(isParamountPlusPage('https://www.paramountplus.com/shows/example/'), true);
});

test('Paramount+ movie video URLs use the page title instead of the generic video slug', () => {
    const url = 'https://www.paramountplus.com/movies/video/6QE2xkf21fv_5lVwo9oYtGPaQ5KWCnYb/';
    assert.equal(getParamountPlusPageTitle(url, 'The Addams Family - Watch on Paramount+'), 'The Addams Family');
    assert.equal(getParamountPlusPageTitle(url), 'Paramount+ Movie');
});

test('Queue Mode passes the common destination without pre-creating a series folder', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/GE00362091ENUS/episode-three';
    const [job] = buildBatchJobs(createManualLinkCatalog([watchUrl]), {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/May I Ask for One Final Thing',
    });
    assert.equal(job.outputDirectory, '/tmp/May I Ask for One Final Thing');
    assert.equal('filenameTemplate' in job, false);
    assert.equal('saveName' in job, false);
});

test('multiple Queue jobs retain per-item detail links in one selected destination', () => {
    const catalogUrl = 'https://www.crunchyroll.com/series/GW4HM7WQ5/example';
    const catalog = createManualLinkCatalog([
        { playbackUrl: 'https://www.crunchyroll.com/watch/GE00362087ENUS/one', detailUrl: catalogUrl },
        { playbackUrl: 'https://www.crunchyroll.com/watch/GE00362091ENUS/two', detailUrl: '' },
    ]);
    const jobs = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/Common Destination',
        metadata: { enabled: true, getter: 'mme', projectFolder: '/tmp/MME' },
    });
    assert.equal(jobs.length, 2);
    assert.deepEqual(jobs.map((job) => job.playbackUrl), [
        'https://www.crunchyroll.com/watch/GE00362087ENUS/one',
        'https://www.crunchyroll.com/watch/GE00362091ENUS/two',
    ]);
    assert.deepEqual(new Set(jobs.map((job) => job.detailUrl)), new Set([catalogUrl]));
    assert.deepEqual(new Set(jobs.map((job) => job.outputDirectory)), new Set(['/tmp/Common Destination']));
    assert.ok(jobs.every((job) => !job.outputDirectory.includes('Manual Queue')));
});

test('manual episode links create an unlimited provider-independent queue catalogue', () => {
    const catalog = createManualLinkCatalog([
        'https://www.crunchyroll.com/watch/GE00362091ENUS/episode-three',
        'https://video.example.test/episodes/four',
        'https://another.example.test/play/five',
        'https://www.disneyplus.com/browse/entity-d010d071-99c7-4821-90f9-ab03ec144cc9',
    ]);
    assert.equal(catalog.discovery, 'manual-links');
    assert.equal(catalog.seasons[0].episodes.length, 4);
    assert.equal(catalog.seasons[0].episodes[0].provider, 'crunchyroll');
    assert.equal(catalog.seasons[0].episodes[1].provider, 'manual');
    assert.equal(catalog.seasons[0].episodes[2].episodeNumber, 3);
    assert.equal(catalog.seasons[0].episodes[3].provider, 'disneyplus');
    assert.throws(() => createManualLinkCatalog(['file:///tmp/video']), /http\(s\)/);
});

test('manual Queue items keep individual detail fields and share one link within a contiguous series group', () => {
    const catalog = createManualLinkCatalog([
        { playbackUrl: 'https://video.example.test/show-a/episode-1', detailUrl: '' },
        { playbackUrl: 'https://video.example.test/show-a/episode-2', detailUrl: 'https://details.example.test/show-a' },
        { playbackUrl: 'https://video.example.test/show-a/episode-3', detailUrl: '' },
        { playbackUrl: 'https://video.example.test/show-b/episode-1', detailUrl: 'https://details.example.test/show-b' },
        { playbackUrl: 'https://video.example.test/show-b/episode-2', detailUrl: '' },
    ]);
    const episodes = catalog.seasons[0].episodes;
    assert.deepEqual(episodes.map((episode) => episode.detailUrl), [
        'https://details.example.test/show-a',
        'https://details.example.test/show-a',
        'https://details.example.test/show-a',
        'https://details.example.test/show-b',
        'https://details.example.test/show-b',
    ]);
    assert.deepEqual(episodes.map((episode) => episode.suppliedDetailUrl), [
        '', 'https://details.example.test/show-a', '', 'https://details.example.test/show-b', '',
    ]);
});

test('normal English subtitle selector is recognized for separately captured playlists', () => {
    assert.equal(getSelectedSubtitleLanguage('-M format=mkv -ss lang=en:for=best'), 'en');
    assert.equal(getSelectedSubtitleLanguage('--select-subtitle="lang=en-US:for=best"'), 'en-us');
    assert.equal(getSelectedSubtitleLanguage('-ss all'), '');
});

test('Amazon signed manifest dollar segments reach the downloader literally', () => {
    const manifestUrl = 'https://example.amazon.pv-cdn.net/dm/3$0CioIAhoFZW5fVVM/manifest.mpd?encoding=segmentBase';
    const quotedUrl = quoteCommandValue(manifestUrl);
    assert.match(quotedUrl, /3\\\$0CioIAhoFZW5fVVM/);
    assert.equal(
        execFileSync('/bin/zsh', ['-c', `printf %s ${quotedUrl}`], { encoding: 'utf8' }),
        manifestUrl,
    );

    const command = buildNormalMediaCommand({
        metadata: {
            url: manifestUrl,
            headers: {
                'User-Agent': 'Mozilla/5.0',
                Referer: 'https://www.primevideo.com/',
                Origin: 'https://www.primevideo.com',
            },
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://www.primevideo.com/detail/example',
        },
    });
    assert.match(command, /N_m3u8DL-RE "https:\/\/example\.amazon\.pv-cdn\.net\/dm\/3\\\$0Cio/);
});

test('Amazon Prime Queue can launch a provider-confirmed episode when its sparkle arrives first', () => {
    const gti = 'amzn1.dv.gti.ed62b583-0291-449a-bf1b-832eca11cfbc';
    const detailUrl = 'https://www.primevideo.com/region/na/detail/0T7JO2241T55LWMCISEYPPG2WS';
    const page = {
        init: { preparations: { body: { btf: { state: {
            detail: { detail: { [gti]: {
                titleType: 'episode', episodeNumber: 1, title: 'The Swap',
            } } },
            self: { [gti]: {
                link: detailUrl, compactGTI: '0T7JO2241T55LWMCISEYPPG2WS',
                asins: ['B0DSLYGGCK'], sequenceNumber: 1,
            } },
            action: { btf: { [gti]: { primaryActions: [{
                actionType: 'PLAY',
                payload: { playback: { playbackID: gti, playbackURL: `${detailUrl}?autoplay=1` } },
            }] } } },
            episodeList: { cardTitleIds: [gti] },
        } } } } },
    };
    const [episode] = amazonPrimeEpisodeRecords(page, 1);
    assert.equal(episode.amazonEpisodeIdentity.status, 'resolved');

    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({
        tabId: 31,
        jobId: 'prime-job',
        navigationId: 'prime-navigation',
        pageUrl: episode.playbackUrl,
        provider: 'amazon-prime',
        amazonEpisodeIdentity: episode.amazonEpisodeIdentity,
    });
    ownership.arm(31, episode.playbackUrl);
    ownership.recordManifest(31, {
        type: 'DASH',
        url: 'https://example.amazon.pv-cdn.net/programme/manifest.mpd',
        capturedAtMs: 1000,
    });
    ownership.markProtected(31);
    const ready = ownership.createReadyCapture(31, {
        keys: [{ kid: '0011', k: '2233' }],
        pssh: 'programme-pssh',
    });
    assert.equal(ready.capture.amazonEpisodeIdentity.detailUrl, detailUrl);
    assert.doesNotThrow(() => buildQueueMediaCommand({
        provider: 'amazon-prime',
        playbackUrl: episode.playbackUrl,
        detailUrl,
        amazonEpisodeIdentity: episode.amazonEpisodeIdentity,
        externalSubtitles: false,
        onlyPreferredSubtitleLanguage: true,
        preferredSubtitleLanguage: 'en',
        useShakaPackager: true,
        additionalArguments: '',
        downloaderArguments: '',
        outputDirectory: '/tmp/Prime',
        metadata: { enabled: false },
    }, ready.capture));
});

test('normal Disney English subtitle arguments keep only English captured playlists', () => {
    const command = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [
                { url: 'https://media.dssott.com/subtitles/en/master.m3u8', language: 'en-US', playlist: true },
                { url: 'https://media.dssott.com/subtitles/en-gb/master.m3u8', language: 'en-GB', playlist: true },
                { url: 'https://media.dssott.com/subtitles/da/master.m3u8', language: 'da', playlist: true },
                { url: 'https://media.dssott.com/subtitles/fr/master.m3u8', language: 'fr-FR', playlist: true },
            ],
            isPublicMedia: false,
            pageUrl: 'https://www.disneyplus.com/browse/entity/example',
        },
        additionalArguments: '-M format=mkv -ss lang=en:for=best --save-dir /tmp/DisneyPlus',
    });

    assert.match(command, /subtitles\/en\/master\.m3u8/);
    assert.match(command, /subtitles\/en-gb\/master\.m3u8/);
    assert.doesNotMatch(command, /subtitles\/da\/master\.m3u8/);
    assert.doesNotMatch(command, /subtitles\/fr\/master\.m3u8/);
    assert.match(command, /en\.srt/);
});

test('Disney+ HLS falls back to its best available video instead of selecting audio only', () => {
    const command = buildNormalMediaCommand({
        metadata: {
            type: 'HLS_MASTER',
            url: 'https://vod.media.dssott.com/example/master.m3u8?r=720',
            headers: {},
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://www.disneyplus.com/play/ad5f6c58-8513-4de1-8420-350ce867ffdd',
        },
        additionalArguments: '-M format=mkv -sv res="1920*":for=best -sa best',
    });

    assert.doesNotMatch(command, /res=1920/);
    assert.match(command, /-M format=mkv -sa best -sv best/);
});

test('Tubi HLS falls back to the best video at or below 1080 instead of selecting audio only', () => {
    const command = buildNormalMediaCommand({
        metadata: {
            type: 'HLS_MASTER',
            url: 'https://nc-fa.tubi.video/example/programme.m3u8?token=signed',
            headers: {
                Referer: 'https://tubitv.com/',
                Origin: 'https://tubitv.com',
            },
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://tubitv.com/tv-shows/200310461/s01-e01-house-of-bloo-s-pt-1',
        },
        additionalArguments: '-M format=mkv -sv res="1920*":for=best -sa best',
    });

    assert.doesNotMatch(command, /res=["']?1920\*/);
    assert.match(command, /-sv "res=\^\[0-9\]\+x\(1080\|720\|576\|540\|480\|360\|240\)\\\$:for=best"/);
    assert.match(command, /-sa best/);
});

test('Tubi accepts JSON subtitles only from the exact current content response', () => {
    assert.match(contentScriptSource, /const tubiContentId = isTubiPage/);
    assert.match(contentScriptSource, /content-cdn\\\.production-public\\\.tubi\\\.io/);
    assert.match(contentScriptSource, /parsed\.searchParams\.get\('content_id'\) === tubiContentId/);
    assert.match(contentScriptSource, /!isTubiPage \|\| isCurrentTubiContentResponse\(sourceUrl\)/);
});

function tubiCatalogueFixture({ incomplete = false } = {}) {
    const episode = (id, number, title, extra = {}) => ({
        id: String(id),
        series_id: '300019076',
        type: 'e',
        episode_number: number,
        title: `S01:E${String(number).padStart(2, '0')} - ${title}`,
        description: `${title} description`,
        images: { thumbnail: `https://img.test/${id}-16x9.jpg` },
        ...extra,
    });
    const seasonOne = [
        episode(200310461, 1, "House of Bloo's (Pt. 1)"),
        episode(200310462, 2, "House of Bloo's (Pt. 2)"),
        episode(200310463, 3, 'Coming Soon', { availability_starts: 4_000_000_000 }),
    ];
    const seasonTwo = [episode(200310500, 1, 'A New Season')];
    if (incomplete) seasonOne.splice(1, 1);
    const seriesPayload = (season, details) => ({
        id: '300019076', type: 's', title: "Foster's Home for Imaginary Friends",
        description: 'A home for imaginary friends.', year: 2004, rating: 'TV-Y7',
        images: {
            backgrounds: ['https://img.test/series-backdrop.jpg'],
            posterarts: ['https://img.test/series-poster-2x3.jpg'],
        },
        genres: ['Kids', 'Comedy'],
        children: [{ id: String(season), type: 'a', title: `Season ${season}`, children: details }],
    });
    return [
        {
            url: 'https://content-cdn.production-public.tubi.io/api/v3/content?content_id=200310461',
            body: JSON.stringify(seasonOne[0]),
        },
        {
            url: 'https://content-cdn.production-public.tubi.io/api/v3/content?content_id=300019076&pagination%5Bseason%5D=1',
            body: JSON.stringify(seriesPayload(1, seasonOne)),
        },
        {
            url: 'https://content-cdn.production-public.tubi.io/api/v3/content?content_id=300019076&pagination%5Bseason%5D=2',
            body: JSON.stringify(seriesPayload(2, seasonTwo)),
        },
        {
            url: 'https://content-cdn.production-public.tubi.io/api/v3/series/300019076/episodes?platform=web',
            body: JSON.stringify({
                series_id: 300019076,
                episodes_by_season: [{
                    name: 'Season 1', season: 1,
                    episodes: [
                        { id: 200310461, num: 1 },
                        { id: 200310462, num: 2 },
                        { id: 200310463, num: 3 },
                    ],
                }, {
                    name: 'Season 2', season: 2,
                    episodes: [{ id: 200310500, num: 1 }],
                }],
            }),
        },
    ];
}

test('Tubi Queue Mode resolves an exact episode to its complete available parent catalogue', () => {
    const catalog = buildTubiCatalog(
        'https://tubitv.com/tv-shows/200310461/s01-e01-house-of-bloo-s-pt-1',
        tubiCatalogueFixture(),
        2_000_000_000 * 1000,
    );
    assert.equal(catalog.provider, 'tubi');
    assert.equal(catalog.seriesTitle, "Foster's Home for Imaginary Friends");
    assert.equal(catalog.seriesSeasonCount, 2);
    assert.equal(catalog.seriesEpisodeCount, 3);
    assert.equal(catalog.seriesPosterUrl, 'https://img.test/series-poster-2x3.jpg');
    assert.deepEqual(catalog.seasons[0].episodes.map((episode) => episode.id), [
        'tubi:200310461', 'tubi:200310462',
    ]);
    assert.deepEqual(catalog.seasons[1].episodes.map((episode) => episode.id), ['tubi:200310500']);
    assert.equal(
        catalog.seasons[0].episodes[0].playbackUrl,
        'https://tubitv.com/tv-shows/200310461/s01-e01-house-of-bloo-s-pt-1',
    );
    assert.equal(catalog.seasons[0].episodes[0].detailUrl, catalog.seasons[0].episodes[0].playbackUrl);
    assert.equal(catalog.seasons[0].episodes[0].description, "House of Bloo's (Pt. 1) description");
    assert.equal(catalog.seasons[0].episodes[0].thumbnailUrl, 'https://img.test/200310461-16x9.jpg');
});

test('Tubi Queue Mode fails closed when its provider-confirmed index lacks episode metadata', () => {
    assert.throws(
        () => buildTubiCatalog(
            'https://tubitv.com/tv-shows/200310461/s01-e01-house-of-bloo-s-pt-1',
            tubiCatalogueFixture({ incomplete: true }),
        ),
        /incomplete catalogue/,
    );
});

test('Tubi Queue Mode uses the provider anonymous catalogue flow without opening a tab or requiring a browser session', () => {
    assert.equal(tubiAdapter.matches(new URL('https://tubitv.com/tv-shows/200310461/example')), true);
    assert.match(tubiAdapterSource, /device\/anonymous\/signing_key/);
    assert.match(tubiAdapterSource, /device\/anonymous\/token/);
    assert.match(tubiAdapterSource, /TUBI-HMAC-SHA256/);
    assert.match(tubiAdapterSource, /\/series\/\$\{encodeURIComponent\(seriesId\)\}\/episodes\?platform=web/);
    assert.match(tubiAdapterSource, /pagination\[season\]/);
    assert.match(tubiAdapterSource, /mapWithConcurrency\(seasonPages, 3/);
    assert.doesNotMatch(tubiAdapterSource, /chrome\.runtime\.sendMessage/);
    assert.doesNotMatch(tubiAdapterSource, /chrome\.tabs\.(?:create|update|reload)/);
    assert.doesNotMatch(backgroundSource, /TUBI_CATALOGUE_DISCOVER|tubiRequestContexts/);
    assert.match(messageProxySource, /tubi:\s*\/\(\^\|\\\.\)tubitv/);
});

test('Crunchyroll corrects a detected audio and video timeline offset before metadata', () => {
    const crunchyroll = buildNormalMediaCommand({
        metadata: {
            type: 'DASH',
            url: 'https://www.crunchyroll.com/playback/v2/manifest/GE00362087ENUS/cenc/dash/manifest.mpd',
            headers: {},
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://www.crunchyroll.com/watch/GE00362087ENUS/example',
        },
        additionalArguments: '-M format=mkv --save-dir /tmp/Crunchyroll',
    });
    const generic = buildNormalMediaCommand({
        metadata: {
            type: 'DASH',
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://example.test/watch',
        },
        additionalArguments: '-M format=mkv --save-dir /tmp/Other',
    });

    assert.match(crunchyroll, /ffprobe[^&]+-select_streams v:0/);
    assert.match(crunchyroll, /ffprobe[^&]+-select_streams a:0/);
    assert.match(crunchyroll, /ffmpeg[^&]+-itsoffset "\$mediafab_video_offset"/);
    assert.doesNotMatch(generic, /mediafab_video_offset|\.mediafab-sync/);
});

test('Crunchyroll downloads the exact browser-observed authenticated manifest', () => {
    const manifestUrl = 'https://www.crunchyroll.com/playback/v2/manifest/GTEST/static/exampleenus/0/en-US/dash/manifest.mpd?playbackGuid=one';
    const command = buildNormalMediaCommand({
        metadata: {
            url: manifestUrl,
            headers: { Authorization: 'Bearer current-account' },
            subtitles: [],
            isPublicMedia: false,
            pageUrl: 'https://www.crunchyroll.com/watch/GTEST/example',
        },
        keyString: '--key kid:key',
        metadataGetterConfig: { enabled: false },
        outputDirectory: '/tmp/Crunchyroll',
    });

    assert.match(command, /N_m3u8DL-RE "https:\/\/www\.crunchyroll\.com\/playback\/v2\/manifest\/GTEST\/static\/exampleenus\/0\/en-US\/dash\/manifest\.mpd\?playbackGuid=one"/);
    assert.match(command, /-H "Authorization: Bearer current-account"/);
    assert.doesNotMatch(command, /mediafab_manifest_file|\/usr\/bin\/base64 -D|--base-url|--append-url-params/);
    assert.match(command, /mediafab_video_offset/);
});

test('Queue Mode sends each capture through the shared normal command builder', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/GE00362091ENUS/episode-three';
    const catalog = createManualLinkCatalog([{
        playbackUrl: watchUrl,
        detailUrl: 'https://www.crunchyroll.com/series/GW4HM7WQ5/example-series',
    }]);
    const [job] = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/Queue Output',
        metadata: {
            enabled: true,
            getter: 'mme',
            detailLink: '',
            projectFolder: '/Applications/MME',
        },
    });
    const command = buildQueueMediaCommand(job, {
        manifest: {
            type: 'DASH',
            url: 'https://www.crunchyroll.com/playback/v2/manifest/GE00362091ENUS/cenc/dash/manifest.mpd',
            headers: {
                Authorization: 'Bearer fresh',
                Cookie: 'session=one',
                Referer: watchUrl,
            },
        },
        keys: [{ kid: 'aa', k: 'bb' }, { kid: 'cc', k: 'dd' }],
        subtitles: [{
            url: 'https://cdn.example.test/subtitles/en.vtt',
            language: 'en',
            headers: { Referer: watchUrl },
        }],
    }, {
        executableName: 'N_m3u8DL-RE',
        useSingleQuotes: false,
    });
    assert.match(command, /N_m3u8DL-RE "https:\/\/www\.crunchyroll\.com\/playback\/v2\/manifest\/GE00362091ENUS\/cenc\/dash\/manifest\.mpd"/);
    assert.doesNotMatch(command, /mediafab_manifest_file|\/usr\/bin\/base64 -D/);
    assert.match(command, /-H "Authorization: Bearer fresh"/);
    assert.match(command, /--key aa:bb --key cc:dd --use-shaka-packager/);
    assert.match(command, /-M format=mkv --no-log/);
    assert.equal((command.match(/--use-shaka-packager/g) || []).length, 1);
    assert.match(command, /curl --fail --location/);
    assert.match(command, /media_metadata_and_extras_getter\.py/);
    assert.match(command, /--detail-link 'https:\/\/www\.crunchyroll\.com\/series\/GW4HM7WQ5\/example-series'/);
    assert.match(command, /--save-dir '\/tmp\/Queue Output'/);
    assert.match(command, /--save-name "mediafab-crunchyroll-GE00362091ENUS-/);
    assert.match(command, /-ds all/);
    assert.doesNotMatch(command, /(?:^|\s)-ss all(?:\s|$)/);
    assert.doesNotMatch(command, /Queue Output\/Manual Queue\/S01/);
    assert.match(command, /--media-folder "\$mediafab_media_file"/);
    assert.match(command, /MediaFab note: Complete\. Output is ready\./);
});

test('Queue Mode preserves playing-page identity in its per-item metadata handoff', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/G9DUE3QXP/prepare-for-the-interview';
    const command = buildQueueMediaCommand({
        provider: 'crunchyroll',
        playbackUrl: watchUrl,
        detailUrl: watchUrl,
        outputDirectory: '/tmp/Queue Output',
        downloaderArguments: ['-M', 'format=mkv'],
        externalSubtitles: false,
        useShakaPackager: true,
        metadata: { enabled: true, getter: 'mme', projectFolder: '/Applications/MME' },
    }, {
        manifest: { type: 'DASH', url: 'https://cdn.example.test/manifest.mpd', headers: {} },
        keys: [{ kid: 'aa', k: 'bb' }],
    });

    assert.match(command, new RegExp(`--detail-link '${watchUrl}'`));
    assert.match(command, /--save-name "mediafab-crunchyroll-G9DUE3QXP-/);
    assert.match(command, /--media-folder "\$mediafab_media_file"/);
});

test('Queue English subtitle mode keeps only English captured HLS playlists', () => {
    const command = buildQueueMediaCommand({
        provider: 'manual',
        playbackUrl: 'https://www.disneyplus.com/browse/entity-example',
        detailUrl: 'https://www.disneyplus.com/browse/entity-example',
        outputDirectory: '/tmp/DisneyPlus',
        downloaderArguments: ['-M', 'format=mkv', '-ss', 'lang=en:for=best'],
        subtitleMode: 'english',
        externalSubtitles: true,
        useShakaPackager: true,
        metadata: { enabled: false },
    }, {
        manifest: { type: 'DASH', url: 'https://cdn.example.test/manifest.mpd', headers: {} },
        keys: [{ kid: 'aa', k: 'bb' }],
        subtitles: [
            { url: 'https://media.dssott.com/subtitles/en/master.m3u8', language: 'en-US', playlist: true },
            { url: 'https://media.dssott.com/subtitles/da/master.m3u8', language: 'da', playlist: true },
            { url: 'https://media.dssott.com/subtitles/fr/master.m3u8', language: 'fr-FR', playlist: true },
        ],
    });

    assert.match(command, /subtitles\/en\/master\.m3u8/);
    assert.doesNotMatch(command, /subtitles\/da\/master\.m3u8/);
    assert.doesNotMatch(command, /subtitles\/fr\/master\.m3u8/);
    assert.match(command, /en\.srt/);
    assert.doesNotMatch(command, /en_us\.srt/);
});

test('Crunchyroll Queue skips only a filename carrying the exact provider identity', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-existing-episode-'));
    const episodeFolder = path.join(folder, 'SPY x FAMILY (2022-2025)', 'S01');
    mkdirSync(episodeFolder, { recursive: true });
    writeFileSync(path.join(episodeFolder, 'mediafab-crunchyroll-GE00362087ENUS-complete.mkv'), 'existing');
    const marker = path.join(folder, 'downloader-ran');
    const command = createCrunchyrollExistingEpisodeGuard({
        provider: 'crunchyroll',
        playbackUrl: 'https://www.crunchyroll.com/watch/GE00362087ENUS/secure-a-wife',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 1,
        episodeNumber: 2,
        outputDirectory: folder,
    }, `touch ${quoteShellArgument(marker)}`);

    const output = execFileSync('/bin/zsh', ['-c', command], { encoding: 'utf8' });
    assert.match(output, /Queue skipped existing episode:/);
    assert.equal(existsSync(marker), false);
});

test('Crunchyroll Queue runs normally when the selected episode does not exist', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-new-episode-'));
    const marker = path.join(folder, 'downloader-ran');
    const command = createCrunchyrollExistingEpisodeGuard({
        provider: 'crunchyroll',
        playbackUrl: 'https://www.crunchyroll.com/watch/GE00362091ENUS/new-episode',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 1,
        episodeNumber: 3,
        outputDirectory: folder,
    }, `touch ${quoteShellArgument(marker)}`);

    execFileSync('/bin/zsh', ['-c', command]);
    assert.equal(existsSync(marker), true);
});

test('Crunchyroll Queue skips an organized episode only inside the matching series root', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-existing-organized-crunchyroll-'));
    const matching = path.join(folder, 'May I Ask for One Final Thing (2025)', 'S01');
    const unrelated = path.join(folder, 'Another Show (2025)', 'S01');
    mkdirSync(matching, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(path.join(unrelated, 'S01E01 Another Show - Beginning.mkv'), 'unrelated');
    writeFileSync(path.join(matching, 'S01E01 May I Ask for One Final Thing - Episode.mkv'), 'existing');
    const marker = path.join(folder, 'downloader-ran');
    const command = createCrunchyrollExistingEpisodeGuard({
        provider: 'crunchyroll',
        playbackUrl: 'https://www.crunchyroll.com/watch/GE00362087ENUS/episode',
        seriesTitle: 'May I Ask for One Final Thing?',
        seasonNumber: 1,
        episodeNumber: 1,
        outputDirectory: folder,
    }, `touch ${quoteShellArgument(marker)}`);

    const output = execFileSync('/bin/zsh', ['-c', command], { encoding: 'utf8' });
    assert.match(output, /May I Ask for One Final Thing \(2025\).*S01E01/);
    assert.equal(existsSync(marker), false);
});

test('a stale S01E01 from another show is never claimed without the Disney episode UUID', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-existing-disney-episode-'));
    const episodeFolder = path.join(folder, 'Bluey Tunes (2026)', 'S01');
    mkdirSync(episodeFolder, { recursive: true });
    writeFileSync(path.join(episodeFolder, 'S01E01 Bluey Tunes - Taxi.mkv'), 'existing');
    const marker = path.join(folder, 'downloader-ran');
    const command = createCrunchyrollExistingEpisodeGuard({
        provider: 'disneyplus',
        playbackUrl: 'https://www.disneyplus.com/play/ad5f6c58-8513-4de1-8420-350ce867ffdd',
        seriesTitle: 'Bluey Tunes',
        seasonNumber: 1,
        episodeNumber: 1,
        outputDirectory: folder,
    }, `touch ${quoteShellArgument(marker)}`);

    const output = execFileSync('/bin/zsh', ['-c', command], { encoding: 'utf8' });
    assert.doesNotMatch(output, /Queue skipped existing episode:/);
    assert.equal(existsSync(marker), true);
});

test('a failed captured subtitle does not prevent the normal MME handoff', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-subtitle-handoff-'));
    const project = path.join(folder, 'MME');
    mkdirSync(path.join(project, 'Launchers'), { recursive: true });
    writeFileSync(
        path.join(project, 'Launchers', 'media_metadata_and_extras_getter.py'),
        'from pathlib import Path\nPath(__file__).parents[2].joinpath("mme-ran").write_text("yes")\n',
    );
    const command = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [{ url: 'http://127.0.0.1:1/missing.vtt', language: 'en', headers: {} }],
            isPublicMedia: true,
            pageUrl: 'https://provider.example/episode/1',
        },
        executableName: path.join(folder, 'fake-downloader'),
        metadataGetterType: 'mme',
        metadataGetterConfig: {
            enabled: true,
            detailLink: 'https://provider.example/episode/1',
            projectFolder: project,
        },
        outputDirectory: folder,
    });

    writeFileSync(path.join(folder, 'fake-downloader'), `#!/bin/zsh\nprintf media > '${folder}/completed.mkv'\n`);
    chmodSync(path.join(folder, 'fake-downloader'), 0o700);

    execFileSync('/bin/zsh', ['-c', command], { stdio: 'pipe' });
    assert.equal(readFileSync(path.join(folder, 'mme-ran'), 'utf8'), 'yes');
    assert.match(command, /continuing to the metadata handoff/);
    assert.doesNotMatch(command, /subtitle_log"; return 1/);
});

test('Disney+ ignores individual VTT segments and captures subtitle playlists instead', () => {
    assert.match(contentScriptSource, /isDisneyPlusPage/);
    assert.match(contentScriptSource, /media\\\.dssott\\\.com/);
    assert.match(contentScriptSource, /segmentedVttPattern/);
    assert.match(contentScriptSource, /isIncompleteDisneySegment[\s\S]*?!isIncompleteDisneySegment/);
    assert.match(contentScriptSource, /subtitlePlaylistPattern/);
    assert.match(contentScriptSource, /TYPE=SUBTITLES/);
    assert.match(contentScriptSource, /playlist: isSubtitlePlaylistUrl\(resolvedUrl\)/);
});

test('Disney+ resolves a play UUID only through a provider-confirmed matching entity URL', () => {
    assert.match(contentScriptSource, /resolveDisneySameIdentityMetadataLink/);
    assert.match(contentScriptSource, /https:\/\/www\.disneyplus\.com\/browse\/entity-\$\{normalizedId\}/);
    assert.match(contentScriptSource, /link\[rel="canonical"\]/);
    assert.match(contentScriptSource, /meta\[property="og:url"\]/);
    assert.match(contentScriptSource, /advertised\.includes\(expected\) \? expected : ''/);
    assert.match(contentScriptSource, /emitDisneyMetadataLink = async/);
});

test('Crunchyroll observes page manifests without racing a second programme recovery request', () => {
    assert.doesNotMatch(contentScriptSource, /recoverCrunchyrollProgrammeInPage|crunchyrollProgrammeCandidates/);
    assert.doesNotMatch(contentScriptSource, /crunchyrollManifestBodyBase64|manifestRequestHeaders/);
    assert.match(contentScriptSource, /psshValues: getManifestPsshValues\((?:body|text)\)/);
    assert.match(contentScriptSource, /mediaFabRequestHeaders\[name\] = String\(value\)/);
});

test('a captured HLS subtitle playlist is merged into one complete SRT', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'mediafab-hls-subtitles-'));
    const cueBlock = (startIndex, offsetSeconds) => Array.from({ length: 55 }, (_, index) => {
        const cue = startIndex + index;
        const start = offsetSeconds + index * 0.1;
        const end = start + 0.08;
        const time = (value) => `00:00:${value.toFixed(3).padStart(6, '0')}`;
        return `${cue}\n${time(start)} --> ${time(end)}\nDialogue ${cue}\n`;
    }).join('\n');
    writeFileSync(path.join(folder, 'segment0.vtt'), `WEBVTT\n\n${cueBlock(1, 0)}`);
    writeFileSync(path.join(folder, 'segment1.vtt'), `WEBVTT\n\n${cueBlock(56, 0)}`);
    writeFileSync(path.join(folder, 'subtitles.m3u8'), [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXTINF:6.0,',
        'segment0.vtt',
        '#EXTINF:6.0,',
        'segment1.vtt',
        '#EXT-X-ENDLIST',
        '',
    ].join('\n'));
    const playlistUrl = new URL(`file://${path.join(folder, 'subtitles.m3u8')}`).href;
    const command = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [{
                url: playlistUrl,
                language: 'en',
                playlist: true,
                headers: { Referer: 'https://www.disneyplus.com/', Cookie: 'session=one' },
            }],
            isPublicMedia: true,
            pageUrl: 'https://www.disneyplus.com/browse/entity/example',
        },
        executableName: '/usr/bin/true',
        outputDirectory: folder,
    });

    const execution = execFileSync('/bin/zsh', ['-c', command], { encoding: 'utf8' });
    assert.ok(existsSync(path.join(folder, 'en.srt')), execution);
    const merged = readFileSync(path.join(folder, 'en.srt'), 'utf8');
    assert.ok((merged.match(/-->/g) || []).length >= 100);
    assert.match(merged, /Dialogue 1/);
    assert.match(merged, /Dialogue 110/);
    assert.match(command, /ffmpeg[^&]+subtitles\.m3u8[^&]+en\.srt/);
    const remoteCommand = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/manifest.mpd',
            headers: {},
            subtitles: [{
                url: 'https://cdn.example.test/subtitles/en/playlist.m3u8?token=fresh',
                language: 'en',
                playlist: true,
                headers: { Referer: 'https://www.disneyplus.com/', Cookie: 'session=one' },
            }],
            isPublicMedia: true,
            pageUrl: 'https://www.disneyplus.com/browse/entity/example',
        },
        executableName: '/usr/bin/true',
        outputDirectory: folder,
    });
    assert.match(remoteCommand, /-headers \$'Referer: https:\/\/www\.disneyplus\.com\/\\r\\nCookie: session=one\\r\\n'/);
});

test('subtitle retention keeps one full track and removes copies and forced signs', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'wvp2-subtitles-'));
    const makeSrt = (count, prefix) => Array.from({ length: count }, (_, index) => [
        String(index + 1),
        `00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String((index + 1) % 60).padStart(2, '0')},000`,
        `${prefix} ${index + 1}`,
        '',
    ].join('\n')).join('\n');
    const full = makeSrt(450, 'Dialogue');
    writeFileSync(path.join(folder, 'en_us.srt'), full);
    writeFileSync(path.join(folder, 'en_us.02.srt'), makeSrt(25, 'Sign'));
    writeFileSync(path.join(folder, 'en_us.03.srt'), full);

    const command = createSubtitleRetentionCommand(
        ['en_us.srt', 'en_us.02.srt', 'en_us.03.srt'],
        folder,
    );
    execFileSync('/bin/zsh', ['-c', command]);

    assert.deepEqual(readdirSync(folder), ['en_us.srt']);
    assert.equal(readFileSync(path.join(folder, 'en_us.srt'), 'utf8'), full);
});

test('subtitle retention drops a lone signs-only track', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'wvp2-forced-subtitle-'));
    const forced = Array.from({ length: 20 }, (_, index) => [
        String(index + 1),
        '00:00:00,000 --> 00:00:01,000',
        `Sign ${index + 1}`,
        '',
    ].join('\n')).join('\n');
    writeFileSync(path.join(folder, 'en_us.srt'), forced);

    execFileSync('/bin/zsh', ['-c', createSubtitleRetentionCommand(['en_us.srt'], folder)]);

    assert.deepEqual(readdirSync(folder), []);
});

test('shared normal builder preserves the public HLS fallback behavior', () => {
    const command = buildNormalMediaCommand({
        metadata: {
            url: 'https://cdn.example.test/media.m3u8',
            headers: { Referer: 'https://example.test/watch' },
            subtitles: [],
            isPublicMedia: true,
            isHlsPlaylistFallback: true,
            pageUrl: 'https://example.test/watch',
        },
        executableName: 'N_m3u8DL-RE',
        useShakaPackager: true,
        additionalArguments: '-M format=mkv --no-log -sv res=1920*:for=best -sa best -ss all',
        metadataGetterConfig: { enabled: false },
    });
    assert.doesNotMatch(command, /--use-shaka-packager/);
    assert.doesNotMatch(command, /res=1920/);
    assert.match(command, /-M format=mkv --no-log -sa best -ss all -sv best/);
});

test('Pluto stitched DASH keeps the best available video and uses MP4Decrypt for protected audio', () => {
    const manifestUrl = 'https://ipv4.pluto.tv/api/tn/video/playout/v2/stitch/dash/episode/example/main.mpd';
    const publicCapture = buildNormalMediaCommand({
        metadata: {
            url: manifestUrl,
            pageUrl: 'https://pluto.tv/us/movies/example/',
            headers: {},
            subtitles: [],
            isPublicMedia: true,
        },
        metadataGetterConfig: { enabled: false },
    });
    assert.match(publicCapture, /^MediaFab command unavailable: Pluto DASH requires a protected capture with keys/);

    const normal = buildNormalMediaCommand({
        metadata: {
            url: manifestUrl,
            pageUrl: 'https://pluto.tv/on-demand/movies/example',
            headers: {},
            subtitles: [],
            isPublicMedia: false,
        },
        keyString: '--key aa:bb',
        useShakaPackager: true,
        additionalArguments: '-M format=mkv -sv res="1920*":for=best -sa best',
        metadataGetterConfig: { enabled: false },
    });
    assert.match(normal, /--decryption-engine MP4DECRYPT/);
    assert.match(normal, /-sa best -sv best/);
    assert.doesNotMatch(normal, /--use-shaka-packager|res="1920\*"/);

    const queue = buildQueueMediaCommand({
        provider: 'manual',
        playbackUrl: 'https://pluto.tv/on-demand/movies/example',
        outputDirectory: '/tmp/Pluto',
        downloaderArguments: ['-M', 'format=mkv', '-sv', 'res="1920*":for=best'],
        externalSubtitles: false,
        useShakaPackager: true,
        metadata: { enabled: false },
    }, {
        manifest: { type: 'DASH', url: manifestUrl, headers: {} },
        keys: [{ kid: 'aa', k: 'bb' }],
    });
    assert.match(queue, /--decryption-engine MP4DECRYPT/);
    assert.match(queue, /-sv best/);
    assert.doesNotMatch(queue, /--use-shaka-packager|res="1920\*"/);
});

test('argument preview includes generated and explicitly supplied options', () => {
    const preview = formatDownloaderArgumentPreview({
        ...DEFAULT_MULTI_MODE_SETTINGS,
        additionalArguments: '--thread-count 2',
    });
    assert.match(preview, /format=mkv/);
    assert.match(preview, /--no-log/);
    assert.match(preview, /--thread-count 2$/);
});

test('capture ownership isolates tabs and rejects late navigation cleanup', () => {
    let now = 1000;
    const ownership = new MultiModeCaptureOwnership(() => now++);
    ownership.register({ tabId: 7, jobId: 'job-a', navigationId: 'nav-a', pageUrl: 'https://example.test/a' });
    ownership.register({ tabId: 8, jobId: 'job-b', navigationId: 'nav-b', pageUrl: 'https://example.test/b' });
    ownership.arm(7, 'https://example.test/a');
    ownership.arm(8, 'https://example.test/b');
    ownership.recordManifest(7, { type: 'HLS_PLAYLIST', url: 'https://cdn.test/a/child.m3u8' });
    ownership.recordManifest(7, { type: 'HLS_MASTER', url: 'https://cdn.test/a/master.m3u8' });
    ownership.recordManifest(8, { type: 'DASH', url: 'https://cdn.test/b/manifest.mpd' });
    ownership.recordSubtitle(7, { url: 'https://cdn.test/a/en.vtt', language: 'en' });

    const ready = ownership.createReadyCapture(7, { keys: [{ kid: '01', k: '02' }] });
    assert.equal(ready.jobId, 'job-a');
    assert.equal(ready.capture.manifest.url, 'https://cdn.test/a/master.m3u8');
    assert.equal(ready.capture.subtitles.length, 1);
    assert.equal(ownership.bestManifest(8).url, 'https://cdn.test/b/manifest.mpd');
    assert.equal(ownership.release(7, 'stale-navigation'), false);
    assert.equal(ownership.release(7, 'nav-a'), true);
});

test('HBO Max preserves one queued navigation while its bumper capture identity rotates', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    const state = ownership.register({
        tabId: 27,
        jobId: 'max-job',
        navigationId: 'max-navigation',
        pageUrl: 'https://play.hbomax.com/video/watch/11111111-1111-4111-8111-111111111111',
        provider: 'max',
    });
    ownership.arm(27, state.pageUrl);
    ownership.recordCaptureIdentity(27, 'bumper-capture');
    ownership.recordManifest(27, {
        type: 'DASH',
        url: 'https://media.h264.io/current/dash.mpd',
        capturedAtMs: 1000,
    });
    ownership.markProtected(27);
    state.protectedResult = { keys: [{ kid: 'aa', k: 'bb' }], pssh: 'programme-pssh' };

    ownership.recordCaptureIdentity(27, 'programme-capture');

    assert.equal(state.captureId, 'programme-capture');
    assert.equal(state.protected, true);
    assert.equal(state.manifests.size, 1);
    assert.deepEqual(state.protectedResult.keys, [{ kid: 'aa', k: 'bb' }]);
});

test('subtitles observed after launch are marked as late job updates', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 2, jobId: 'job', navigationId: 'nav', pageUrl: 'https://example.test' });
    ownership.arm(2, 'https://example.test');
    ownership.recordManifest(2, { type: 'DASH', url: 'https://cdn.test/manifest.mpd' });
    ownership.createReadyCapture(2);
    const result = ownership.recordSubtitle(2, { url: 'https://cdn.test/fr.vtt', language: 'fr' });
    assert.equal(result.added, true);
    assert.equal(result.late, true);
});

test('a protected capture can retain its result until the manifest arrives', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    const state = ownership.register({ tabId: 3, jobId: 'job', navigationId: 'nav', pageUrl: 'https://example.test' });
    ownership.arm(3, 'https://example.test');
    ownership.markProtected(3);
    state.protectedResult = { keys: [{ kid: 'aa', k: 'bb' }], pssh: 'pssh' };
    assert.equal(ownership.createReadyCapture(3, state.protectedResult), null);
    ownership.recordManifest(3, { type: 'DASH', url: 'https://cdn.test/manifest.mpd' });
    const ready = ownership.createReadyCapture(3, state.protectedResult);
    assert.deepEqual(ready.capture.keys, [{ kid: 'aa', k: 'bb' }]);
    assert.equal(ready.capture.pssh, 'pssh');
});

test('protected capture keys are paired only with a manifest carrying the same PSSH', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 13, jobId: 'job', navigationId: 'nav', pageUrl: 'https://www.crunchyroll.com/watch/TEST' });
    ownership.arm(13, 'https://www.crunchyroll.com/watch/TEST');
    ownership.markProtected(13);
    ownership.recordManifest(13, {
        type: 'DASH', url: 'https://www.crunchyroll.com/playback/v2/manifest/TEST/old/cenc/dash/manifest.mpd',
        psshValues: ['old-pssh'], manifestBodyBase64: 'PE1QRC8+',
        headers: { Authorization: 'old', Cookie: 'old', Referer: 'https://www.crunchyroll.com/watch/TEST' },
    });
    ownership.recordManifest(13, {
        type: 'DASH', url: 'https://www.crunchyroll.com/playback/v2/manifest/TEST/current/cenc/dash/manifest.mpd',
        psshValues: ['current-pssh'], manifestBodyBase64: 'PE1QRC8+',
        headers: { Authorization: 'current', Cookie: 'current', Referer: 'https://www.crunchyroll.com/watch/TEST' },
    });
    const ready = ownership.createReadyCapture(13, {
        keys: [{ kid: 'aa', k: 'bb' }], pssh: 'current-pssh',
    });
    assert.equal(ready.capture.manifest.url, 'https://www.crunchyroll.com/playback/v2/manifest/TEST/current/cenc/dash/manifest.mpd');

    const mismatch = new MultiModeCaptureOwnership(() => 1000);
    mismatch.register({ tabId: 14, jobId: 'job', navigationId: 'nav', pageUrl: 'https://example.test/watch' });
    mismatch.arm(14, 'https://example.test/watch');
    mismatch.markProtected(14);
    mismatch.recordManifest(14, { type: 'DASH', url: 'https://cdn.test/old.mpd', psshValues: ['old-pssh'] });
    assert.equal(mismatch.createReadyCapture(14, { keys: [{ kid: 'aa', k: 'bb' }], pssh: 'new-pssh' }), null);
});

test('protected captures cannot launch without a usable content key', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 5, jobId: 'job', navigationId: 'nav', pageUrl: 'https://example.test/watch' });
    ownership.arm(5, 'https://example.test/watch');
    ownership.markProtected(5);
    ownership.recordManifest(5, { type: 'DASH', url: 'https://cdn.test/manifest.mpd' });
    assert.equal(ownership.createReadyCapture(5, { keys: [] }), null);
    assert.equal(ownership.get(5).readySent, false);
});

test('HBO Max Queue Mode cannot dispatch its clear bumper before protected keys arrive', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({
        tabId: 15,
        jobId: 'max-job',
        navigationId: 'max-nav',
        pageUrl: 'https://play.hbomax.com/video/watch/11111111-1111-1111-1111-111111111111',
        provider: 'max',
    });
    ownership.arm(15, 'https://play.hbomax.com/video/watch/11111111-1111-1111-1111-111111111111');
    ownership.recordManifest(15, { type: 'DASH', url: 'https://bumper.example.test/manifest.mpd' });
    assert.equal(ownership.createReadyCapture(15), null);
    ownership.markProtected(15);
    assert.equal(ownership.createReadyCapture(15), null);
});

test('Crunchyroll Queue Mode cannot dispatch an exact manifest before protected keys arrive', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/G7PU4Q194/big-fish--begonia';
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({
        tabId: 17,
        jobId: 'crunchyroll-job',
        navigationId: 'crunchyroll-nav',
        pageUrl: watchUrl,
        provider: 'crunchyroll',
    });
    ownership.arm(17, watchUrl);
    ownership.recordManifest(17, {
        type: 'DASH',
        url: 'https://www.crunchyroll.com/playback/v2/manifest/G7PU4Q194/static/id/1/clean/dash/manifest.mpd',
        headers: { Authorization: 'Bearer token', Cookie: 'session', Referer: watchUrl },
    });
    assert.equal(ownership.createReadyCapture(17), null);
    ownership.markProtected(17);
    assert.equal(ownership.createReadyCapture(17, { keys: [] }), null);
    assert.ok(ownership.createReadyCapture(17, { keys: [{ kid: 'aa', k: 'bb' }] }));
});

test('manifest retries accumulate newer headers without losing earlier values', () => {
    assert.deepEqual(
        mergeCaptureHeaders(
            { Accept: '*/*', Authorization: 'old-token' },
            { authorization: 'fresh-token', Cookie: 'session=one' },
        ),
        { Accept: '*/*', authorization: 'fresh-token', Cookie: 'session=one' },
    );
});

test('Crunchyroll dispatch uses the exact watch page as Referer and requires complete headers', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/GE00362091ENUS/episode-title';
    const manifest = {
        type: 'DASH',
        url: 'https://www.crunchyroll.com/playback/v2/manifest/GE00362091ENUS/static/title/enus/cenc/dash/manifest.mpd?token=fresh',
        headers: { Authorization: 'Bearer fresh', Cookie: 'session=one' },
    };
    assert.equal(hasRequiredProtectedHeaders(manifest, watchUrl), false);
    const prepared = prepareManifestForDispatch(manifest, watchUrl);
    assert.equal(prepared.headers.Referer, watchUrl);
    assert.equal(hasRequiredProtectedHeaders(prepared, watchUrl), true);

    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 6, jobId: 'job', navigationId: 'nav', pageUrl: watchUrl });
    ownership.arm(6, watchUrl);
    ownership.markProtected(6);
    ownership.recordManifest(6, prepared);
    const ready = ownership.createReadyCapture(6, { keys: [{ kid: 'aa', k: 'bb' }] });
    assert.equal(ready.capture.manifest.headers.Referer, watchUrl);
    assert.deepEqual(ready.capture.keys, [{ kid: 'aa', k: 'bb' }]);
});

test('Crunchyroll protected capture keeps the exact clean-labelled manifest observed by the browser', () => {
    const watchUrl = 'https://www.crunchyroll.com/watch/G7PU4Q194/big-fish--begonia';
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 16, jobId: 'job', navigationId: 'nav', pageUrl: watchUrl });
    ownership.arm(16, watchUrl);
    ownership.markProtected(16);
    ownership.recordManifest(16, {
        type: 'DASH',
        url: 'https://www.crunchyroll.com/playback/v2/manifest/G7PU4Q194/static/e00020827a00305963enus/1/clean/dash/manifest.mpd',
        headers: { Authorization: 'Bearer fresh', Cookie: 'session', Referer: watchUrl },
    });
    const ready = ownership.createReadyCapture(16, { keys: [{ kid: 'aa', k: 'bb' }] });
    assert.match(ready.capture.manifest.url, /\/1\/clean\/dash\/manifest\.mpd$/);
    assert.deepEqual(ready.capture.keys, [{ kid: 'aa', k: 'bb' }]);
});

test('a registered capture ignores stale requests until the new navigation begins', () => {
    const ownership = new MultiModeCaptureOwnership(() => 1000);
    ownership.register({ tabId: 4, jobId: 'new-job', navigationId: 'new-nav', pageUrl: 'https://example.test/new' });
    assert.equal(ownership.recordManifest(4, { type: 'DASH', url: 'https://cdn.test/old.mpd' }), null);
    ownership.arm(4, 'https://example.test/new');
    ownership.recordManifest(4, { type: 'DASH', url: 'https://cdn.test/new.mpd' });
    assert.equal(ownership.bestManifest(4).url, 'https://cdn.test/new.mpd');
});

test('a Queue capture rejects a signed manifest observed before the current navigation was armed', () => {
    let now = 1000;
    const ownership = new MultiModeCaptureOwnership(() => now);
    ownership.register({
        tabId: 24,
        jobId: 'fresh-job',
        navigationId: 'fresh-navigation',
        pageUrl: 'https://www.crunchyroll.com/watch/FRESH/episode',
        provider: 'crunchyroll',
    });
    now = 2000;
    ownership.arm(24, 'https://www.crunchyroll.com/watch/FRESH/episode');
    ownership.recordManifest(24, {
        type: 'DASH',
        url: 'https://www.crunchyroll.com/playback/v2/manifest/FRESH/stale/cenc/dash/manifest.mpd',
        capturedAtMs: 1500,
        headers: { Authorization: 'stale', Cookie: 'stale', Referer: 'https://www.crunchyroll.com/watch/FRESH/episode' },
    });
    ownership.markProtected(24);
    assert.equal(ownership.createReadyCapture(24, { keys: [{ kid: 'aa', k: 'bb' }] }), null);

    now = 2100;
    ownership.recordManifest(24, {
        type: 'DASH',
        url: 'https://www.crunchyroll.com/playback/v2/manifest/FRESH/current/cenc/dash/manifest.mpd',
        capturedAtMs: 2050,
        headers: { Authorization: 'fresh', Cookie: 'fresh', Referer: 'https://www.crunchyroll.com/watch/FRESH/episode' },
    });
    const ready = ownership.createReadyCapture(24, { keys: [{ kid: 'aa', k: 'bb' }] });
    assert.match(ready.capture.manifest.url, /\/current\/cenc\/dash\/manifest\.mpd$/);
});

test('automatic providers keep catalogue discovery inside the extension', async () => {
    assert.deepEqual(getRegisteredProviderIds(), [
        'amazon-prime',
        'bbciplayer',
        'crunchyroll',
        'disneyplus',
        'max',
        'pbs-kids',
        'netflix',
        'paramountplus',
        'tubi',
    ]);
    const adapterSource = readFileSync(new URL('../multi-mode/providers/crunchyroll.mjs', import.meta.url), 'utf8');
    assert.match(adapterSource, /async function discoverCrunchyrollCatalog/);
    assert.doesNotMatch(adapterSource, /companion\.request\('discover_provider'/);
    assert.equal(await discoverProviderCatalog('https://example.test/series/GTEST'), null);
    assert.equal(crunchyrollAdapter.matches(new URL('https://www.crunchyroll.com/en-gb/series/GTEST')), true);
    assert.equal(disneyPlusAdapter.matches(new URL('https://www.disneyplus.com/browse/entity-2e025d27-260e-48ce-a038-c87707de8e9e')), true);
    assert.equal(hboMaxAdapter.matches(new URL('https://www.hbomax.com/show/9f4a2d0c-1111-4222-8333-abcdefabcdef')), true);
    assert.equal(hboMaxAdapter.matches(new URL('https://play.hbomax.com/video/watch/11111111-1111-4111-8111-111111111111')), true);
    assert.equal(bbcIPlayerAdapter.matches(new URL('https://www.bbc.co.uk/iplayer/episodes/b006m8dq')), true);
    assert.equal(pbsKidsAdapter.matches(new URL('https://pbskids.org/videos/wild-kratts')), true);
    assert.equal(pbsKidsAdapter.matches(new URL('https://pbskids.org/videos/playlist/wild-kratts-full-episodes/1385807')), true);
    assert.equal(pbsKidsAdapter.matches(new URL('https://pbskids.org/videos/watch/wild-kratts-full-episodes/1385807/duck-duck-loon/2756856')), true);
});

test('Netflix settings keep common options before NF and service options after NF', () => {
    const arguments_ = buildNetflixArguments({ quality: '1080', subtitleLanguage: 'en' });
    assert.deepEqual(arguments_.slice(0, 4), ['--quality', '1080', '--range', 'SDR']);
    assert.deepEqual(arguments_.slice(arguments_.indexOf('--lang'), arguments_.indexOf('--lang') + 2), [
        '--lang', 'orig,en',
    ]);
    assert.equal(DEFAULT_NETFLIX_SETTINGS.language, 'orig,en');
    assert.match(buildNetflixArguments({ language: 'orig' }).join(' '), /--lang orig,en(?: |$)/);
    assert.deepEqual(buildNetflixServiceArguments({
        profile: 'main', hydrateTrack: true, highBitrate: true,
    }), ['--profile', 'main', '--hydrate-track', '--high-bitrate']);
    assert.equal(isNetflixPage('https://www.netflix.com/title/80100172'), true);
    assert.equal(isNetflixPage('https://www.netflix.com/watch/80100172'), true);
    assert.equal(getNetflixPageTitle(
        'https://www.netflix.com/title/81450803',
        'Watch maboroshi | Netflix Official Site',
    ), 'maboroshi');
});

test('Netflix Queue Mode reads exact episodes from the embedded public GraphQL catalogue', async () => {
    const graph = {
        data: {
            ROOT_QUERY: { videos: { '999': { __ref: 'Show:999' } } },
            'Show:999': {
                __typename: 'Show', videoId: '999', title: 'Graph Show', shortSynopsis: 'Summary',
                seasons: { totalCount: 1, pageInfo: { hasNextPage: false }, edges: [{ node: { __ref: 'Season:1' } }] },
            },
            'Season:1': {
                shortTitle: 'Season 1',
                episodes: { totalCount: 2, pageInfo: { hasNextPage: false }, edges: [
                    { node: { __ref: 'Episode:111' } }, { node: { __ref: 'Episode:222' } },
                ] },
            },
            'Episode:111': { videoId: '111', number: 1, title: 'One' },
            'Episode:222': { videoId: '222', number: 2, title: 'Two' },
        },
    };
    const encoded = JSON.stringify(graph).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const originalFetch = globalThis.fetch;
    let requestOptions = null;
    globalThis.fetch = async (_url, options) => {
        requestOptions = options;
        return {
            ok: true,
            text: async () => `<meta property="og:url" content="https://www.netflix.com/title/999"><script>netflix.reactContext.models.graphql = JSON.parse('${encoded}');</script>`,
        };
    };
    try {
        const catalog = await discoverNetflixCatalog(new URL('https://www.netflix.com/title/999'));
        assert.equal(catalog.seriesTitle, 'Graph Show');
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => episode.playbackUrl), [
            'https://www.netflix.com/watch/111', 'https://www.netflix.com/watch/222',
        ]);
        assert.equal(requestOptions.credentials, 'omit');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

function netflixPartialCatalogFixture({ total = 12, unavailable = [], returned = total } = {}) {
    const showId = '900';
    const seasonId = '901';
    const ids = Array.from({ length: total }, (_, index) => String(1001 + index));
    const firstPageIds = ids.slice(0, 10);
    const graph = {
        data: {
            ROOT_QUERY: { videos: { [showId]: { __ref: `Show:${showId}` } } },
            [`Show:${showId}`]: {
                __typename: 'Show', videoId: showId, title: 'Long Netflix Show', shortSynopsis: 'Series summary',
                seasons: { totalCount: 1, pageInfo: { hasNextPage: false }, edges: [{ node: { __ref: `Season:${seasonId}` } }] },
            },
            [`Season:${seasonId}`]: {
                __typename: 'Season', videoId: seasonId, shortTitle: 'Season 1',
                episodes: {
                    totalCount: total,
                    pageInfo: { hasNextPage: true, endCursor: '' },
                    edges: firstPageIds.map((id) => ({ node: { __ref: `Episode:${id}` } })),
                },
            },
        },
    };
    for (const [index, id] of firstPageIds.entries()) {
        graph.data[`Episode:${id}`] = {
            __typename: 'Episode', videoId: id, number: index + 1,
            title: `Episode ${index + 1}`, shortSynopsis: `Public ${index + 1}`,
        };
    }
    const encoded = JSON.stringify(graph).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const publicPage = [
        `<meta property="og:url" content="https://www.netflix.com/title/${showId}">`,
        `<title>Long Netflix Show - Netflix</title><div>${total} Episodes</div>`,
        `<script>netflix.reactContext.models.graphql = JSON.parse('${encoded}');</script>`,
    ].join('');
    const seasonsResponse = {
        data: {
            videos: [{
                videoId: showId,
                seasons: {
                    pageInfo: { hasNextPage: false, endCursor: '' },
                    edges: [{ node: {
                        videoId: seasonId,
                        title: 'Season 1',
                        episodes: { totalCount: total },
                    } }],
                },
            }],
        },
    };
    const episodesResponse = {
        data: {
            videos: [{
                videoId: seasonId,
                number: 1,
                episodes: {
                    pageInfo: { hasNextPage: false, endCursor: '' },
                    edges: ids.slice(0, returned).map((id, index) => ({ node: {
                        videoId: id,
                        number: index + 1,
                        title: `Episode ${index + 1}`,
                        contextualSynopsis: { text: `Description ${index + 1}` },
                        artwork: { url: `https://images.netflix.test/${id}.jpg` },
                        isAvailable: !unavailable.includes(index + 1),
                        isPlayable: !unavailable.includes(index + 1),
                    } })),
                },
            }],
        },
    };
    return { showId, seasonId, ids, publicPage, seasonsResponse, episodesResponse };
}

async function withNetflixMemberFixture(fixture, callback) {
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (url, options = {}) => {
        requests.push({ url: String(url), options });
        if (String(url) === 'https://www.netflix.com/graphql') {
            const body = JSON.parse(options.body);
            const response = body.operationName === 'PreviewModalEpisodeSelector'
                ? fixture.seasonsResponse
                : fixture.episodesResponse;
            return {
                ok: true,
                json: async () => response,
            };
        }
        return { ok: true, text: async () => fixture.publicPage };
    };
    try {
        return await callback(requests);
    } finally {
        globalThis.fetch = originalFetch;
    }
}

test('Netflix Queue Mode completes a season containing more than ten provider-confirmed episodes', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 12 });
    await withNetflixMemberFixture(fixture, async (requests) => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/title/${fixture.showId}`));
        assert.equal(catalog.seasons[0].episodes.length, 12);
        const graphqlRequests = requests.filter((request) => request.url === 'https://www.netflix.com/graphql');
        assert.equal(graphqlRequests.length, 2);
        assert.equal(graphqlRequests.every((request) => request.options.credentials === 'include'), true);
        assert.deepEqual(graphqlRequests.map((request) => JSON.parse(request.options.body).operationName), [
            'PreviewModalEpisodeSelector',
            'PreviewModalEpisodeSelectorSeasonEpisodes',
        ]);
    });
});

test('Netflix exact watch links resolve their complete parent-series catalogue', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 12 });
    await withNetflixMemberFixture(fixture, async () => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`));
        assert.equal(catalog.seriesTitle, 'Long Netflix Show');
        assert.equal(catalog.selectedEpisode.id, `netflix:${fixture.ids[0]}`);
        assert.equal(catalog.seasons.flatMap((season) => season.episodes).length, 12);
    });
});

test('Netflix exact watch links read the current CLCS graph when the legacy graph container is empty', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 12 });
    const show = {
        __typename: 'Show', videoId: Number(fixture.showId), title: 'Long Netflix Show',
        shortSynopsis: 'Series summary',
        seasons: {
            totalCount: 1,
            pageInfo: { hasNextPage: false },
            edges: [{ node: {
                __typename: 'Season', videoId: Number(fixture.seasonId), shortTitle: 'Season 1',
                episodes: {
                    totalCount: 12,
                    pageInfo: { hasNextPage: true, endCursor: '' },
                    edges: fixture.ids.slice(0, 10).map((id, index) => ({ node: {
                        __typename: 'Episode', videoId: Number(id), number: index + 1,
                        title: `Episode ${index + 1}`, shortSynopsis: `Public ${index + 1}`,
                        merchStill300: { available: true, url: `https://images.netflix.test/public-${id}.jpg` },
                    } })),
                },
            } }],
        },
    };
    const context = {
        title: 'Netflix',
        models: {
            graphql: {},
            nmTitleGQL: { data: { metaData: { topLevelVideoId: Number(fixture.showId) } }, type: 'Model' },
            graphqlClcs: { data: { request: { clcsHookV2: { result: { videos: [show] } } } } },
        },
    };
    const serialized = JSON.stringify(context).replace(/\//g, '\\x2F');
    fixture.publicPage = [
        `<meta property="og:url" content="https://www.netflix.com/title/${fixture.showId}">`,
        '<script>netflix.reactContext.models.graphql = JSON.parse(\'{"data":{}}\');</script>',
        `<script>window.netflix = window.netflix || {}; netflix.reactContext = ${serialized};</script>`,
    ].join('');
    await withNetflixMemberFixture(fixture, async (requests) => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`));
        assert.equal(catalog.seriesTitle, 'Long Netflix Show');
        assert.equal(catalog.selectedEpisode.id, `netflix:${fixture.ids[0]}`);
        assert.equal(catalog.seasons[0].episodes.length, 12);
        assert.equal(catalog.seasons[0].episodes.at(-1).thumbnailUrl, `https://images.netflix.test/${fixture.ids[11]}.jpg`);
        assert.equal(requests.filter((request) => request.url === 'https://www.netflix.com/graphql').length, 2);
    });
});

test('Netflix Queue Mode excludes provider-confirmed unreleased episodes', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 13, unavailable: [13] });
    await withNetflixMemberFixture(fixture, async () => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`));
        const episodes = catalog.seasons.flatMap((season) => season.episodes);
        assert.equal(episodes.length, 12);
        assert.equal(episodes.some((episode) => episode.id === `netflix:${fixture.ids[12]}`), false);
    });
});

test('Netflix Queue Mode still fails closed for a genuinely incomplete member catalogue', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 12, returned: 11 });
    await withNetflixMemberFixture(fixture, async () => {
        await assert.rejects(
            discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`)),
            /will not guess the missing episodes/i,
        );
    });
});

test('Netflix completed catalogues preserve exact IDs, playback URLs, descriptions, and thumbnails', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 12 });
    await withNetflixMemberFixture(fixture, async () => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`));
        const last = catalog.seasons[0].episodes.at(-1);
        assert.deepEqual(last, {
            id: `netflix:${fixture.ids[11]}`,
            provider: 'netflix',
            seasonNumber: 1,
            episodeNumber: 12,
            title: 'Episode 12',
            description: 'Description 12',
            thumbnailUrl: `https://images.netflix.test/${fixture.ids[11]}.jpg`,
            playbackUrl: `https://www.netflix.com/watch/${fixture.ids[11]}`,
            detailUrl: `https://www.netflix.com/title/${fixture.showId}`,
            sourceUrl: `https://www.netflix.com/watch/${fixture.ids[11]}`,
            executionMode: 'external-backend',
            backendId: 'netflix',
            selected: true,
        });
    });
});

test('Netflix normal Run selects only the episode confirmed for the open watch link', async () => {
    const fixture = netflixPartialCatalogFixture({ total: 6 });
    await withNetflixMemberFixture(fixture, async () => {
        const catalog = await discoverNetflixCatalog(new URL(`https://www.netflix.com/watch/${fixture.ids[0]}`));
        const args = buildNetflixNormalArguments({ quality: '1080', wanted: 'S02' }, catalog.selectedEpisode);
        assert.equal(args[args.indexOf('--wanted') + 1], 'S01E01');
        assert.equal(args.includes('--latest-episode'), false);
        assert.equal(buildNetflixNormalArguments({ quality: '1080' }, null).includes('--wanted'), false);
    });
});

test('Netflix Queue Mode keeps selected exact episodes in one external backend job', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        text: async () => `<script type="application/ld+json">${JSON.stringify({
            '@type': 'TVSeries', name: 'Example Show',
            containsSeason: [{
                seasonNumber: 1,
                episode: [
                    { '@type': 'TVEpisode', seasonNumber: 1, episodeNumber: 1, name: 'One', url: 'https://www.netflix.com/watch/111' },
                    { '@type': 'TVEpisode', seasonNumber: 1, episodeNumber: 2, name: 'Two', url: 'https://www.netflix.com/watch/222' },
                ],
            }],
        })}</script>`,
    });
    try {
        const catalog = await discoverNetflixCatalog(new URL('https://www.netflix.com/title/999'));
        assert.equal(netflixAdapter.matches(new URL('https://www.netflix.com/title/999')), true);
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => episode.playbackUrl), [
            'https://www.netflix.com/watch/111', 'https://www.netflix.com/watch/222',
        ]);
        const allJobs = buildBatchJobs(catalog, {
            ...DEFAULT_MULTI_MODE_SETTINGS,
            destination: '/tmp/Netflix',
            netflix: { quality: '1080', subtitleLanguage: 'en', highBitrate: true },
        });
        assert.equal(allJobs.length, 1);
        assert.equal(allJobs[0].seriesTitle, 'Example Show');
        assert.doesNotMatch(allJobs[0].backendArguments.join(' '), /--wanted/);
        catalog.seasons[0].episodes[1].selected = false;
        const [job] = buildBatchJobs(catalog, {
            ...DEFAULT_MULTI_MODE_SETTINGS,
            destination: '/tmp/Netflix',
            netflix: { quality: '1080', subtitleLanguage: 'en', highBitrate: true },
        });
        assert.equal(job.backendId, 'netflix');
        assert.deepEqual(job.backendServiceArguments, ['--high-bitrate']);
        assert.match(job.backendArguments.join(' '), /--wanted S01E01/);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('HBO Max Queue Mode starts only the exact routed player and never clicks a generic control', () => {
    assert.match(messageProxySource, /async function activateExactMaxQueuePlayer\(targetUrl\)/);
    assert.match(messageProxySource, /\^play\\\.hbomax\\\.com\$/);
    assert.match(messageProxySource, /currentId !== targetId/);
    const maxBranch = messageProxySource.slice(
        messageProxySource.indexOf('async function activateExactMaxQueuePlayer'),
        messageProxySource.indexOf('chrome.runtime.onMessage.addListener'),
    );
    assert.match(maxBranch, /control\.video\.muted = true/);
    assert.match(maxBranch, /const playAttempt = control\.video\.play\(\)/);
    assert.match(maxBranch, /playAttempt\?\.catch\?\.\(\(\) => \{\}\)/);
    assert.doesNotMatch(maxBranch, /control\.button\.click\(\)/);
    assert.match(hboMaxAdapterSource, /for \(let attempt = 0; attempt < 60; attempt \+= 1\)/);
    assert.match(hboMaxAdapterSource, /await delay\(500\)/);
    assert.match(hboMaxAdapterSource, /playbackUrl: context\.playbackUrl/);
    assert.match(hboMaxAdapterSource, /target: \{ tabId, allFrames: true \}/);
    assert.match(hboMaxAdapterSource, /video\.muted = true/);
    assert.match(hboMaxAdapterSource, /const playAttempt = video\.play\(\)/);
    assert.match(hboMaxAdapterSource, /playAttempt\?\.catch\?\.\(\(\) => \{\}\)/);
    assert.match(queuePageSource, /const initialPageUrl = job\.playbackUrl/);
    const maxQueueStartupBranch = queuePageSource.slice(
        queuePageSource.indexOf('function requestAutomaticPlayback'),
        queuePageSource.indexOf('const readyCheck = claimReadyCapture'),
    );
    assert.match(maxQueueStartupBranch, /pollMaxReadyCapture\(job, navigationId, tabId\)/);
    assert.match(maxQueueStartupBranch, /activateProviderPlayback\('max', tabId, \{ playbackUrl: job\.playbackUrl \}\)/);
    assert.match(maxQueueStartupBranch, /Waiting through the HBO Max opening bumper/);
    assert.doesNotMatch(maxQueueStartupBranch, /chrome\.tabs\.reload|control\.button\.click/);
    assert.doesNotMatch(queuePageSource, /job\.provider === 'amazon-prime' \|\| job\.provider === 'max' \|\| job\.provider === 'crunchyroll'/);
    assert.match(queuePageSource, /Waiting for HBO Max player startup and opening bumper/);
    assert.match(queuePageSource, /Reloading the same Crunchyroll episode/);
    assert.match(queuePageSource, /Max's exact player URL produces its protected command without a[\s\S]*?navigation retry/);
    assert.match(queuePageSource, /isMaxQueueJob\(job\)[\s\S]{0,80}message\.stage === 'command-ready'/);
    assert.match(queuePageSource, /message\.readyCapture\?\.capture[\s\S]*?handleCaptureReady\(\{[\s\S]*?jobId: message\.jobId,[\s\S]*?navigationId: message\.navigationId,[\s\S]*?capture: message\.readyCapture\.capture/);
    assert.match(queuePageSource, /function renderQueueWithoutBlockingLaunch\(\)[\s\S]*?try \{[\s\S]*?renderQueue\(\)[\s\S]*?catch/);
    assert.match(queuePageSource, /Dispatching sparkled command to MediaFab Companion'[\s\S]*?renderQueueWithoutBlockingLaunch\(\)[\s\S]*?companion\.request\('launch_job'/);
    const commandReadyBranch = queuePageSource.slice(
        queuePageSource.indexOf("if (isMaxQueueJob(job) && message.stage === 'command-ready')"),
        queuePageSource.indexOf('\n    }\n}', queuePageSource.indexOf("if (isMaxQueueJob(job) && message.stage === 'command-ready')")) + 6,
    );
    assert.match(commandReadyBranch, /clearCaptureTimers\(\)/);
    assert.match(commandReadyBranch, /claimReadyCapture\(job, message\.navigationId, tabId\)/);
    assert.match(commandReadyBranch, /if \(!claimed[\s\S]*?pollMaxReadyCapture\(job, message\.navigationId, tabId, 100\)/);
    assert.match(queuePageSource, /function pollMaxReadyCapture\(job, navigationId, tabId, delayMs = 0\)/);
    assert.match(queuePageSource, /pollMaxReadyCapture\(job, navigationId, tabId, 500\)/);
    assert.match(queuePageSource, /job\.status = 'launching';[\s\S]{0,120}Dispatching sparkled command to MediaFab Companion/);
    assert.match(queuePageSource, /const firstMaxSparkledCommand = matchingActiveCapture && isMaxQueueJob\(job\)/);
    assert.match(queuePageSource, /\|\| \(job\.status !== 'capturing' && !firstMaxSparkledCommand\)/);
    assert.match(queuePageSource, /activeCapture\.launchStarted = true;[\s\S]*?companion\.request\('launch_job'/);
    assert.match(backgroundSource, /const isCurrentMaxQueueLog = state\.provider === 'max'/);
    assert.match(backgroundSource, /function protectedLogCapturedAtMs\(log\)/);
    assert.match(backgroundSource, /capturedAtMs: Date\.now\(\)/);
    assert.match(backgroundSource, /protectedLogCapturedAtMs\(currentLog\) >= Number\(state\.armedAtMs/);
    assert.match(backgroundSource, /selectMaxManifestForKeys\(currentLog\.manifests \|\| \[\], currentLog\.keys \|\| \[\]\)/);
    assert.match(backgroundSource, /captureState\.provider === 'max' && log\.tabId === captureTabId/);
    assert.match(backgroundSource, /case "MULTI_MODE_BEGIN_CAPTURE":[\s\S]*?multiModeCaptures\.register\([\s\S]*?multiModeCaptures\.arm\(captureTabId, message\.pageUrl\)/);
    assert.match(backgroundSource, /recordProviderCaptureStage\(tabId, 'command-ready', null, ready\)/);
    assert.match(backgroundSource, /function dispatchFirstMaxSparkledCapture\(tabId, log\)/);
    assert.match(backgroundSource, /const manifest = prepareManifestForDispatch\([\s\S]*?log\.manifests\[0\]/);
    assert.match(backgroundSource, /if \(dispatchFirstMaxSparkledCapture\(tabId, currentLog\)\) return;/);
    assert.doesNotMatch(
        backgroundSource.slice(
            backgroundSource.indexOf('function recordProtectedCommandStages'),
            backgroundSource.indexOf('function manifestsForTabCapture'),
        ),
        /command-ready/,
    );
    assert.match(queuePageSource, /metadataDetailUrl: job\.detailUrl/);
    assert.match(queuePageSource, /seriesTitle: job\.seriesTitle/);
});

test('HBO Max keeps browser capture by default and switches selected episodes to one Unshackle job only when requested', () => {
    const catalog = {
        provider: 'max', mediaKind: 'series', seriesTitle: 'Example Max Series',
        sourceUrl: 'https://www.hbomax.com/show/11111111-1111-4111-8111-111111111111',
        discovery: 'provider-adapter',
        seasons: [{ id: 'max-season-1', number: 1, title: 'Season 1', episodes: [
            { id: 'max:one', provider: 'max', seasonNumber: 1, episodeNumber: 1, title: 'One', selected: true,
                playbackUrl: 'https://play.hbomax.com/video/watch/22222222-2222-4222-8222-222222222222',
                detailUrl: 'https://www.hbomax.com/show/11111111-1111-4111-8111-111111111111' },
            { id: 'max:two', provider: 'max', seasonNumber: 1, episodeNumber: 2, title: 'Two', selected: false,
                playbackUrl: 'https://play.hbomax.com/video/watch/33333333-3333-4333-8333-333333333333',
                detailUrl: 'https://www.hbomax.com/show/11111111-1111-4111-8111-111111111111' },
        ] }],
    };
    const browserJobs = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS, destination: '/tmp/HBO Max',
    });
    assert.equal(browserJobs.length, 1);
    assert.equal(browserJobs[0].executionMode, 'browser-capture');
    assert.equal(browserJobs[0].playbackUrl, catalog.seasons[0].episodes[0].playbackUrl);

    const [backendJob] = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS, destination: '/tmp/HBO Max',
        hboMax: { useUnshackle: true, quality: '1080', language: 'orig,en', subtitleLanguage: 'en' },
    });
    assert.equal(backendJob.executionMode, 'external-backend');
    assert.equal(backendJob.backendId, 'hbo-max');
    assert.equal(backendJob.sourceUrl, catalog.sourceUrl);
    assert.match(backendJob.backendArguments.join(' '), /--wanted S01E01/);
    assert.deepEqual(backendJob.backendArguments.slice(0, 8), [
        '--quality', '1080', '--range', 'SDR', '--lang', 'orig,en', '--s-lang', 'en',
    ]);
    assert.equal(isHBOMaxPage(catalog.seasons[0].episodes[0].playbackUrl), true);
    assert.equal(normalizeHBOMaxSettings().useUnshackle, false);
    assert.doesNotMatch(buildHBOMaxArguments({ useUnshackle: true }).join(' '), /unshackle|remote|proxy/i);
});

test('HBO Max Queue Mode consumes the same fresh sparkled log shown by the normal panel', () => {
    assert.match(queuePageSource, /async function dispatchVisibleMaxSparkle\(job, navigationId, tabId, log\)/);
    assert.match(queuePageSource, /async function claimVisibleMaxSparkle\(job, navigationId, tabId\)/);
    assert.match(queuePageSource, /chrome\.runtime\.sendMessage\(\{ type: 'GET_LOGS' \}\)/);
    assert.match(queuePageSource, /\['WIDEVINE', 'CLEARKEY'\]\.includes\(log\?\.type\)/);
    assert.match(queuePageSource, /log\.manifests\.some\(\(manifest\) => isMaxManifestUrl\(manifest\?\.url\)\)/);
    assert.match(queuePageSource, /if \(await claimVisibleMaxSparkle\(job, navigationId, tabId\)\)/);
    assert.match(queuePageSource, /Sparkled command found; dispatching to MediaFab Companion/);
    assert.match(queuePageSource, /areaName === 'local' && activeCapture/);
    assert.match(queuePageSource, /void dispatchVisibleMaxSparkle\(job, navigationId, tabId, log\)/);
});

test('HBO Max sparkles are atomically claimed across every open Queue tab', () => {
    assert.match(queuePageSource, /type: 'MULTI_MODE_CLAIM_MAX_SPARKLE'/);
    assert.match(queuePageSource, /maxSparkleClaimIdentity = `\$\{message\.capture\.pssh \|\| ''\}\\n\$\{message\.capture\.manifest\.url\}`/);
    assert.match(queuePageSource, /activeCapture\.launchStarted = true;[\s\S]*?type: 'MULTI_MODE_CLAIM_MAX_SPARKLE'/);
    assert.match(queuePageSource, /episodeUrl: job\.playbackUrl/);
    assert.match(queuePageSource, /if \(!claim\?\.claimed[\s\S]*?return;/);
    assert.match(backgroundSource, /let maxQueueSparkleLaunchClaims = new Map\(\)/);
    assert.match(backgroundSource, /const maxQueueSparkleClaimTtlMs = 2 \* 60 \* 1000/);
    assert.match(backgroundSource, /case "MULTI_MODE_CLAIM_MAX_SPARKLE"/);
    assert.match(backgroundSource, /const claimKey = `\$\{episodeUrl\}\\n\$\{identity\}`/);
    assert.match(backgroundSource, /maxQueueSparkleLaunchClaims\.has\(claimKey\)/);
    assert.match(backgroundSource, /now - Number\(claim\?\.claimedAtMs \|\| 0\) >= maxQueueSparkleClaimTtlMs/);
    assert.match(queuePageSource, /type: 'MULTI_MODE_RELEASE_MAX_SPARKLE'/);
});

test('BBC iPlayer discovery uses public episode PIDs and the normal Queue picker shape', async () => {
    const originalFetch = globalThis.fetch;
    const brandPid = 'b006m8dq';
    const episodePids = ['m002abc1', 'm002abc2'];
    const brand = { pid: brandPid, type: 'brand', title: 'Example BBC Programme' };
    const records = {
        [brandPid]: brand,
        [episodePids[0]]: {
            pid: episodePids[0], type: 'episode', media_type: 'audio_video', position: 1,
            title: 'Episode One', medium_synopsis: 'The first episode.', first_broadcast_date: '2026-01-01',
            parent: { programme: { pid: 'p000s001', type: 'series', title: 'Series 1', position: 1, parent: { programme: brand } } },
        },
        [episodePids[1]]: {
            pid: episodePids[1], type: 'episode', media_type: 'audio_video', position: 2,
            title: 'Episode Two', medium_synopsis: 'The second episode.', first_broadcast_date: '2026-01-08',
            parent: { programme: { pid: 'p000s001', type: 'series', title: 'Series 1', position: 1, parent: { programme: brand } } },
        },
    };
    const catalogue = `<meta property="og:image" content="https://img.test/bbc.jpg">
        <div data-bbc-result="p000s009">Season 9</div>
        <a href="/iplayer/episode/${episodePids[0]}/episode-one">Episode One</a>
        <a href="/iplayer/episode/${episodePids[1]}/episode-two">Episode Two</a>`;
    globalThis.fetch = async (input) => {
        const url = String(input);
        const match = url.match(/\/programmes\/([a-z0-9]{8})\.json$/i);
        const body = match ? JSON.stringify({ programme: records[match[1]] }) : catalogue;
        return { ok: Boolean(match ? records[match[1]] : url === `https://www.bbc.co.uk/iplayer/episodes/${brandPid}`), status: 200, async text() { return body; } };
    };
    try {
        const catalog = await discoverBBCIPlayerCatalog(new URL(`https://www.bbc.co.uk/iplayer/episodes/${brandPid}`));
        assert.equal(catalog.provider, 'bbciplayer');
        assert.equal(catalog.seriesTitle, 'Example BBC Programme');
        assert.equal(catalog.seriesPosterUrl, 'https://img.test/bbc.jpg');
        assert.equal(catalog.seriesEpisodeCount, 2);
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => [episode.episodeNumber, episode.title]), [[1, 'Episode One'], [2, 'Episode Two']]);
        const jobs = buildBatchJobs(catalog, {
            ...DEFAULT_MULTI_MODE_SETTINGS,
            destination: '/tmp/BBC iPlayer',
            bbciplayer: { projectFolder: '/Applications/iPlayer Getter', quality: 'hd', subtitles: true },
            metadata: { enabled: true, getter: 'mme', projectFolder: '/tmp/MME' },
        });
        assert.equal(jobs.length, 2);
        assert.ok(jobs.every((job) => job.executionMode === 'local-command'));
        assert.ok(jobs.every((job) => job.metadata.enabled === false && job.backendHandlesMetadata));
        const command = buildQueueLocalCommand(jobs[0]);
        assert.match(command, /bbc_iplayer_tool\.py/);
        assert.match(command, /--quality 'hd'/);
        assert.match(command, /--download "\$mediafab_bbc_queue"/);
        assert.match(command, new RegExp(episodePids[0]));
        assert.doesNotMatch(command, /media_metadata_and_extras_getter\.py/);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('BBC iPlayer normal command requires an exact episode link and preserves the selected destination', () => {
    const command = buildBBCIPlayerCommand(
        'https://www.bbc.co.uk/iplayer/episode/m002abc1/example',
        '/Users/test/Downloads/BBC iPlayer',
        { projectFolder: '/Users/test/iPlayer Media and Extras Getter', quality: 'sd', subtitles: false },
    );
    assert.match(command, /--output '\/Users\/test\/Downloads\/BBC iPlayer'/);
    assert.match(command, /--no-subtitles/);
    assert.throws(
        () => buildBBCIPlayerCommand('https://www.bbc.co.uk/iplayer/episodes/b006m8dq', '/tmp/BBC', { projectFolder: '/tmp/iPlayer' }),
        /exact \/iplayer\/episode\//,
    );
});

test('extension-owned HBO Max discovery builds the normal season and episode picker with exact UUID playback links', async () => {
    const originalFetch = globalThis.fetch;
    const originalChrome = globalThis.chrome;
    const showId = '9f4a2d0c-1111-4222-8333-abcdefabcdef';
    const episodes = [
        {
            hbomaxId: 'ep-one', episodeNumber: 1,
            episodeUrl: '/video/watch/11111111-1111-4111-8111-111111111111?pf%5BadJourneyId%5D=journey-one',
            title: { full: 'First Episode' }, summary: { full: 'The first story.' },
            images: { default: 'https://img.test/one.jpg' },
        },
        {
            hbomaxId: 'ep-two', episodeNumber: 2,
            episodeUrl: '/video/watch/22222222-2222-4222-8222-222222222222',
            title: { full: 'Second Episode' }, summary: { full: 'The second story.' },
            images: { default: 'https://img.test/two.jpg' },
        },
    ];
    const record = {
        hbomaxId: showId,
        title: { full: 'Example Max Series' },
        summary: { full: 'A complete example series.' },
        images: { 'cover-artwork': 'https://img.test/poster.jpg' },
        releaseYear: 2025,
        localizedRating: { classifier: 'TV-14' },
        genres: ['Drama'],
        seasons: [{ seasonNumber: 1, numberOfEpisodes: 2, episodes }],
    };
    const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { mappedData: { show: JSON.stringify(record) } } },
    })}</script>`;
    globalThis.fetch = async (input) => ({
        ok: String(input) === `https://www.hbomax.com/show/${showId}`,
        status: 200,
        async text() { return page; },
    });
    globalThis.chrome = {
        runtime: {
            async sendMessage(message) {
                return message.type === 'MAX_RESOLVE_CATALOG_URL'
                    ? { catalogUrl: `https://www.hbomax.com/show/${showId}` }
                    : null;
            },
        },
    };
    try {
        const catalog = await discoverHBOMaxCatalog(new URL(`https://www.hbomax.com/show/${showId}`));
        assert.equal(catalog.provider, 'max');
        assert.equal(catalog.seriesTitle, 'Example Max Series');
        assert.equal(catalog.seriesPosterUrl, 'https://img.test/poster.jpg');
        assert.equal(catalog.seriesSeasonCount, 1);
        assert.equal(catalog.seriesEpisodeCount, 2);
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => [
            episode.episodeNumber, episode.title, episode.playbackUrl, episode.detailUrl,
        ]), [
            [1, 'First Episode', 'https://play.hbomax.com/video/watch/11111111-1111-4111-8111-111111111111', `https://www.hbomax.com/show/${showId}`],
            [2, 'Second Episode', 'https://play.hbomax.com/video/watch/22222222-2222-4222-8222-222222222222', `https://www.hbomax.com/show/${showId}`],
        ]);
        assert.equal(
            catalog.seasons[0].episodes[0].publicEpisodeUrl,
            'https://www.hbomax.com/video/watch/11111111-1111-4111-8111-111111111111?pf%5BadJourneyId%5D=journey-one',
        );
        const jobs = buildBatchJobs(catalog, {
            ...DEFAULT_MULTI_MODE_SETTINGS,
            destination: '/tmp/HBO Max',
            metadata: { enabled: true, getter: 'mme', projectFolder: '/tmp/MME' },
        });
        assert.equal(jobs.length, 2);
        assert.equal(jobs[0].detailUrl, catalog.seasons[0].episodes[0].detailUrl);
        assert.equal(jobs[1].detailUrl, catalog.seasons[0].episodes[1].detailUrl);
        const fromPlayer = await discoverHBOMaxCatalog(new URL(
            'https://play.hbomax.com/video/watch/11111111-1111-4111-8111-111111111111',
        ));
        assert.equal(fromPlayer.seriesTitle, 'Example Max Series');
        assert.equal(fromPlayer.seriesEpisodeCount, 2);
    } finally {
        globalThis.fetch = originalFetch;
        globalThis.chrome = originalChrome;
    }
});

test('HBO Max discovery follows every advertised season selector without changing playback URLs', async () => {
    const originalFetch = globalThis.fetch;
    const showId = 'b9c27771-247a-459d-b751-85460d3fd5a2';
    const requests = [];
    const episode = (id, number, title) => ({
        episodeNumber: number,
        episodeUrl: `/show/${showId}/episode/${id}`,
        title: { full: title },
        images: { default: `https://img.test/${id}.jpg` },
    });
    const seasonOne = {
        seasonId: '11111111-1111-4111-8111-111111111111',
        seasonNumber: 1,
        seasonNumberSlug: '',
        numberOfEpisodes: 1,
        episodes: [episode('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1, 'Season One')],
    };
    const seasonTwo = {
        seasonId: '22222222-2222-4222-8222-222222222222',
        seasonNumber: 2,
        seasonNumberSlug: 's2',
        numberOfEpisodes: 2,
        episodes: [],
    };
    const seasonThree = {
        seasonId: '33333333-3333-4333-8333-333333333333',
        seasonNumber: 3,
        seasonNumberSlug: 's3',
        numberOfEpisodes: 1,
        episodes: [],
    };
    const record = (seasons) => ({
        hbomaxId: showId,
        title: { full: 'All Seasons Example' },
        images: { 'cover-artwork': 'https://img.test/poster.jpg' },
        seasons,
    });
    const page = (seasons, selectedSeasonNumber = null) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { selectedSeasonNumber, mappedData: { show: JSON.stringify(record(seasons)) } } },
    })}</script>`;
    const responses = new Map([
        [`https://www.hbomax.com/show/${showId}`, page([seasonOne, seasonTwo, seasonThree])],
        [`https://www.hbomax.com/show/${showId}/s2`, page([
            { ...seasonOne, numberOfEpisodes: 0, episodes: [] },
            { ...seasonTwo, episodes: [
                episode('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1, 'Season Two One'),
                episode('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 2, 'Season Two Two'),
            ] },
            seasonThree,
        ], 2)],
        [`https://www.hbomax.com/show/${showId}/s3`, page([
            { ...seasonOne, numberOfEpisodes: 0, episodes: [] },
            seasonTwo,
            { ...seasonThree, episodes: [episode('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 1, 'Season Three')] },
        ], 3)],
    ]);
    globalThis.fetch = async (input) => {
        const url = String(input);
        requests.push(url);
        return {
            ok: responses.has(url),
            status: responses.has(url) ? 200 : 404,
            async text() { return responses.get(url) || ''; },
        };
    };
    try {
        const catalog = await discoverHBOMaxCatalog(new URL(`https://play.hbomax.com/show/${showId}/s2`));
        assert.deepEqual(requests.sort(), [...responses.keys()].sort());
        assert.equal(catalog.seriesSeasonCount, 3);
        assert.equal(catalog.seriesEpisodeCount, 4);
        assert.deepEqual(catalog.seasons.map((season) => [season.number, season.episodes.length]), [
            [1, 1], [2, 2], [3, 1],
        ]);
        assert.deepEqual(catalog.seasons[1].episodes.map((item) => item.playbackUrl), [
            'https://play.hbomax.com/video/watch/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            'https://play.hbomax.com/video/watch/cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        ]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('HBO Max discovery refuses a partial multi-season catalogue when an advertised season cannot load', async () => {
    const originalFetch = globalThis.fetch;
    const showId = 'b9c27771-247a-459d-b751-85460d3fd5a2';
    const record = {
        hbomaxId: showId,
        title: { full: 'Incomplete Example' },
        images: { default: 'https://img.test/wide.jpg' },
        seasons: [
            {
                seasonId: '11111111-1111-4111-8111-111111111111', seasonNumber: 1,
                seasonNumberSlug: '', numberOfEpisodes: 1,
                episodes: [{
                    episodeNumber: 1,
                    episodeUrl: '/video/watch/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                    title: { full: 'Available Episode' },
                }],
            },
            {
                seasonId: '22222222-2222-4222-8222-222222222222', seasonNumber: 2,
                seasonNumberSlug: 's2', numberOfEpisodes: 0, episodes: [],
            },
        ],
    };
    const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { mappedData: { show: JSON.stringify(record) } } },
    })}</script>`;
    globalThis.fetch = async (input) => ({
        ok: String(input) === `https://www.hbomax.com/show/${showId}`,
        status: String(input).endsWith('/s2') ? 503 : 200,
        async text() { return page; },
    });
    try {
        await assert.rejects(
            discoverHBOMaxCatalog(new URL(`https://www.hbomax.com/show/${showId}`)),
            /catalogue request failed \(503\)/,
        );
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('HBO Max discovery recombines provider-confirmed split show identity and season records', async () => {
    const originalFetch = globalThis.fetch;
    const showId = '50cd4e99-04ee-427b-a3b4-da721ed05d9c';
    const episodeId = '81456ed2-4706-4905-97ab-96a73a9c1f81';
    const schema = {
        '@context': 'http://schema.org',
        '@type': 'TVSeries',
        url: `https://www.max.com/shows/${showId}`,
        name: 'Heated Rivalry',
        image: 'https://img.test/heated-rivalry-wide.jpg',
        genre: ['Sports', 'Drama'],
        contentRating: ['TV-MA'],
        description: 'Two hockey stars fall into a secret romance.',
    };
    const seasons = [{
        seasonId: 'b9f1d1f8-0ba3-4d33-b4af-2f2c107a3bca',
        seasonNumber: 1,
        seasonNumberSlug: '',
        numberOfEpisodes: 1,
        episodes: [{
            episodeNumber: 1,
            episodeUrl: `/show/${showId}/s1/e1-rookies/${episodeId}`,
            title: { short: 'Rookies', full: 'Rookies' },
            summary: { short: 'Episode summary.', full: 'Episode summary.' },
            images: { default: 'https://img.test/rookies.jpg' },
        }],
    }];
    const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { mappedData: {
            schema: JSON.stringify(schema),
            seasons,
            recommendations: [{
                hbomaxId: '11111111-1111-4111-8111-111111111111',
                title: { full: 'Unrelated Recommendation' },
                images: { default: 'https://img.test/unrelated.jpg' },
            }],
        } } },
    })}</script>`;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        async text() { return page; },
    });
    try {
        const catalog = await discoverHBOMaxCatalog(new URL(`https://play.hbomax.com/show/${showId}`));
        assert.equal(catalog.seriesTitle, 'Heated Rivalry');
        assert.equal(catalog.seriesDescription, 'Two hockey stars fall into a secret romance.');
        assert.deepEqual(catalog.seriesGenres, ['Sports', 'Drama']);
        assert.equal(catalog.seriesContentRating, 'TV-MA');
        assert.equal(catalog.seriesEpisodeCount, 1);
        assert.equal(catalog.seasons[0].episodes[0].id, `max:${episodeId}`);
        assert.equal(
            catalog.seasons[0].episodes[0].playbackUrl,
            `https://play.hbomax.com/video/watch/${episodeId}`,
        );
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('HBO Max discovery identifies custom show pages with exact season data and tracking parameters', async () => {
    const originalFetch = globalThis.fetch;
    const showId = '8c11d041-6b71-4e54-8369-fdb310e063b8';
    const episodeIds = [
        'bb988e99-2948-4cfe-b9e0-3d41f95380bf',
        'ce67d50b-0a2d-4856-9836-ad29f4cd5883',
    ];
    const seasons = [{
        seasonId: 'b10f10d1-abb8-4276-8cef-a135939d119c',
        seasonNumber: 1,
        seasonNumberSlug: '',
        numberOfEpisodes: 2,
        episodes: episodeIds.map((id, index) => ({
            episodeNumber: index + 1,
            episodeUrl: `/show/${showId}/s1/e${index + 1}-episode/${id}`,
            title: { full: index ? 'Trust Fall' : 'Pilot' },
            images: { default: `https://img.test/${id}.jpg` },
        })),
    }];
    const pageData = {
        title: { value: 'Watch Lanterns | HBO Max' },
        description: { value: 'idref6' },
        seoSettings: [
            { propertyValue: 'og:image', values: { content: 'https://img.test/lanterns-wide.jpg' } },
            { propertyValue: 'og:image:alt', values: { content: 'idref3' } },
            { propertyValue: 'og:video:release_date', values: { content: 'idref4' } },
        ],
    };
    const page = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: {
            screenName: 'Watch Lanterns | HBO Max',
            pageData: JSON.stringify(pageData),
            mappedData: {
                idref3: 'Lanterns',
                idref4: '2026',
                idref6: 'A provider-confirmed series description.',
                seasons,
                recommendations: {
                    hbomaxId: '11111111-1111-4111-8111-111111111111',
                    title: { full: 'Unrelated Recommendation' },
                    images: { default: 'https://img.test/unrelated.jpg' },
                },
            },
        } },
    })}</script>`;
    const requested = [];
    globalThis.fetch = async (input) => {
        requested.push(String(input));
        return { ok: true, status: 200, async text() { return page; } };
    };
    try {
        const catalog = await discoverHBOMaxCatalog(new URL(
            `https://play.hbomax.com/show/${showId}?pf%5BadJourneyId%5D=journey&pf%5BadCampaignId%5D=campaign`,
        ));
        assert.deepEqual(requested, [`https://www.hbomax.com/show/${showId}`]);
        assert.equal(catalog.seriesTitle, 'Lanterns');
        assert.equal(catalog.seriesDescription, 'A provider-confirmed series description.');
        assert.equal(catalog.seriesPosterUrl, 'https://img.test/lanterns-wide.jpg');
        assert.equal(catalog.seriesArtworkShape, 'landscape');
        assert.equal(catalog.seriesYear, 2026);
        assert.equal(catalog.seriesSeasonCount, 1);
        assert.equal(catalog.seriesEpisodeCount, 2);
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => episode.playbackUrl), [
            `https://play.hbomax.com/video/watch/${episodeIds[0]}`,
            `https://play.hbomax.com/video/watch/${episodeIds[1]}`,
        ]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('extension-owned Crunchyroll discovery builds the series and episode catalogue', async () => {
    const originalFetch = globalThis.fetch;
    const requests = [];
    const payloads = new Map([
        ['token', { access_token: 'test-token', expires_in: 3600 }],
        ['/content/v2/cms/objects/GSERIES', { data: [{
            title: 'Test Show',
            description: 'A test series.',
            images: { poster_tall: [[{ source: 'https://img.test/poster.jpg', width: 600, height: 900 }]] },
            series_metadata: { series_launch_year: 2024, tenant_categories: ['Anime'] },
        }] }],
        ['/content/v2/cms/series/GSERIES', { data: [{ title: 'Test Show', series_launch_year: 2024 }] }],
        ['/content/v2/cms/series/GSERIES/seasons', { data: [{
            id: 'SEASON1', season_number: 1, title: 'Season 1', versions: [{ guid: 'SEASON1', original: true }],
        }] }],
        ['/content/v2/cms/seasons/SEASON1/episodes', { data: [{
            id: 'EPISODE1', episode_number: 1, title: 'Pilot', slug_title: 'pilot',
            duration_ms: 1_440_000,
            versions: [{ guid: 'EPISODE1', audio_locale: 'en-US' }],
            images: { thumbnail: [[{ source: 'https://img.test/episode.jpg', width: 640, height: 360 }]] },
        }] }],
    ]);
    globalThis.fetch = async (input, options = {}) => {
        requests.push({ input: String(input), options });
        const url = String(input);
        const key = url.includes('/auth/v1/token')
            ? 'token'
            : [...payloads.keys()]
                .filter((candidate) => candidate !== 'token')
                .sort((left, right) => right.length - left.length)
                .find((candidate) => url.includes(candidate));
        return {
            ok: Boolean(key),
            status: key ? 200 : 404,
            async json() { return payloads.get(key); },
        };
    };
    try {
        const catalog = await discoverCrunchyrollCatalog(new URL('https://www.crunchyroll.com/series/GSERIES/test-show'));
        assert.equal(catalog.seriesTitle, 'Test Show');
        assert.equal(catalog.seasons[0].episodes[0].playbackUrl, 'https://www.crunchyroll.com/watch/EPISODE1/pilot');
        assert.equal(catalog.seriesPosterUrl, 'https://img.test/poster.jpg');
        assert.ok(requests.every((request) => request.options.headers.Accept === 'application/json'));
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('Crunchyroll Queue Mode converts consecutive overall episode numbers to season-local numbers', async () => {
    const originalFetch = globalThis.fetch;
    const payloads = new Map([
        ['token', { access_token: 'test-token', expires_in: 3600 }],
        ['/content/v2/cms/objects/GSERIES', { data: [{ title: 'Two Season Show', series_metadata: {} }] }],
        ['/content/v2/cms/series/GSERIES?', { data: [{ title: 'Two Season Show' }] }],
        ['/content/v2/cms/series/GSERIES/seasons', { data: [{
            id: 'SEASON2', season_display_number: 2, title: 'Season 2',
            versions: [{ guid: 'SEASON2', original: true }],
        }] }],
        ['/content/v2/cms/seasons/SEASON2/episodes', { data: [
            { id: 'EP13', episode_number: 13, title: 'Season Two Premiere', versions: [{ guid: 'EP13', audio_locale: 'en-US' }] },
            { id: 'EP14', episode_number: 14, title: 'Second Episode', versions: [{ guid: 'EP14', audio_locale: 'en-US' }] },
        ] }],
    ]);
    globalThis.fetch = async (input) => {
        const url = String(input);
        const key = url.includes('/auth/v1/token')
            ? 'token'
            : [...payloads.keys()].filter((candidate) => candidate !== 'token')
                .sort((left, right) => right.length - left.length)
                .find((candidate) => url.includes(candidate));
        return { ok: Boolean(key), status: key ? 200 : 404, async json() { return payloads.get(key); } };
    };
    try {
        const catalog = await discoverCrunchyrollCatalog(new URL('https://www.crunchyroll.com/series/GSERIES/show'));
        assert.deepEqual(catalog.seasons[0].episodes.map((episode) => ({
            episodeNumber: episode.episodeNumber,
            providerEpisodeNumber: episode.providerEpisodeNumber,
            id: episode.id,
        })), [
            { episodeNumber: 1, providerEpisodeNumber: 13, id: 'crunchyroll:EP13' },
            { episodeNumber: 2, providerEpisodeNumber: 14, id: 'crunchyroll:EP14' },
        ]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('extension-owned Disney+ discovery builds every public season and episode', async () => {
    const originalFetch = globalThis.fetch;
    const requests = [];
    const first = {
        _id: 'ad5f6c58-8513-4de1-8420-350ce867ffdd',
        title: 'S1:E1 Taxi',
        imageVariants: { defaultImage: { ripcutId: 'thumb-one' } },
        metadata: { summary: 'Description for Taxi.' },
    };
    const second = {
        _id: 'a1e78cb3-2704-4fa2-bf6a-ef0de2d3a233',
        title: 'S2:E1 Grannies',
        imageVariants: { defaultImage: { source: 'https://img.test/grannies.webp' } },
        metadata: { summary: 'Description for Grannies.' },
    };
    const data = { props: { pageProps: { stitchDocument: { mainContent: [
        {
            _type: 'DetailEntityHero', releaseYear: '2024 - Present',
            synopsisText: 'A Disney series.', genres: ['Animation', 'Family'],
            detailIcons: [{ alt: 'TV-Y' }],
            backgroundImage: { defaultImage: { source: 'https://img.test/backdrop.webp' } },
        },
        { _type: 'MediaDetails', title: 'Test Disney Show', summary: 'The full series summary.', release: '2024 - Present' },
        {
            _type: 'Episodes', seriesTitle: 'Test Disney Show', episodes: [second],
            seoSeasons: [{ seasonId: 'one', seasonName: 'Season 1', episodes: [first] }],
        },
        { _type: 'Metadata', metaTags: [
            { property: 'og:title', content: 'Test Disney Show | Watch Full Episodes | Disney+' },
            { property: 'og:image', content: 'https://img.test/social.webp' },
            { property: 'og:url', content: 'https://www.disneyplus.com/browse/entity-2e025d27-260e-48ce-a038-c87707de8e9e' },
        ] },
    ] } } } };
    globalThis.fetch = async (input, options) => {
        requests.push({ input: String(input), options });
        return {
            ok: true,
            status: 200,
            async text() {
                return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script>`;
            },
        };
    };
    try {
        const catalog = await discoverDisneyPlusCatalog(new URL(
            'https://www.disneyplus.com/browse/entity-2e025d27-260e-48ce-a038-c87707de8e9e'
        ));
        assert.equal(catalog.provider, 'disneyplus');
        assert.equal(catalog.seriesTitle, 'Test Disney Show');
        assert.equal(catalog.seriesPosterUrl, 'https://img.test/social.webp');
        assert.equal(catalog.seriesSeasonCount, 2);
        assert.equal(catalog.seriesEpisodeCount, 2);
        assert.equal(catalog.seasons[0].episodes[0].playbackUrl, 'https://www.disneyplus.com/play/ad5f6c58-8513-4de1-8420-350ce867ffdd');
        assert.match(catalog.seasons[0].episodes[0].thumbnailUrl, /thumb-one/);
        assert.equal(catalog.seasons[1].episodes[0].thumbnailUrl, 'https://img.test/grannies.webp');
        assert.equal(requests[0].options.credentials, 'omit');
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('extension-owned PBS KIDS discovery resolves every supported link to the current full-episode guide', async () => {
    const originalFetch = globalThis.fetch;
    const property = {
        slug: 'wild-kratts',
        title: 'Wild Kratts',
        mezzanine: [{ url: 'https://img.test/wild-kratts-card.jpg' }],
    };
    const entries = [
        {
            id: '2756856', slug: 'duck-duck-loon', title: 'Duck, Duck, Loon!', videoType: 'fullEpisode',
            mediaManagerAsset: { duration: 1585, description_short: 'A baby loon needs help.' },
            properties: [property],
        },
        {
            id: '2703471', slug: 'butternut-tree', title: 'Butternut Tree', videoType: 'fullEpisode',
            mediaManagerAsset: { duration: 1585, description_short: 'The brothers find a rare seedling.' },
            properties: [property],
        },
    ];
    const collection = {
        id: '1385807', slug: 'wild-kratts-full-episodes', entries, properties: [property],
    };
    const nextPage = (props) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: props } })}</script>`;
    const watchPage = (entry, seasonNumber, episodeNumber) => nextPage({
        videoData: {
            ...entry,
            mediaManagerAsset: {
                ...entry.mediaManagerAsset,
                season_number: seasonNumber,
                episode_number: episodeNumber,
                images: [{ profile: 'asset-kids-mezzanine1-16x9', image: `https://img.test/${entry.id}.png` }],
            },
        },
        videoDescription: entry.mediaManagerAsset.description_short,
        contextData: { id: collection.id, slug: collection.slug },
        pageProperty: property,
    });
    const pages = new Map([
        ['https://pbskids.org/videos/wild-kratts', nextPage({
            pageDescription: 'A wildlife adventure series.',
            pageProperty: property,
            pageData: { bodyContentModules: [{ heading: 'Episodes', collection: [collection] }] },
        })],
        ['https://pbskids.org/videos/playlist/wild-kratts-full-episodes/1385807', nextPage({
            collectionData: collection,
            pageProperty: property,
        })],
        ['https://pbskids.org/videos/watch/wild-kratts-full-episodes/1385807/duck-duck-loon/2756856', watchPage(entries[0], 7, 17)],
        ['https://pbskids.org/videos/watch/wild-kratts-full-episodes/1385807/butternut-tree/2703471', watchPage(entries[1], 7, 16)],
    ]);
    globalThis.fetch = async (input, options) => ({
        ok: pages.has(String(input)),
        status: pages.has(String(input)) ? 200 : 404,
        async text() { return pages.get(String(input)) || ''; },
        options,
    });
    try {
        for (const input of [
            'https://pbskids.org/videos/wild-kratts',
            'https://pbskids.org/videos/playlist/wild-kratts-full-episodes/1385807',
            'https://pbskids.org/videos/watch/wild-kratts-full-episodes/1385807/duck-duck-loon/2756856',
        ]) {
            const catalog = await discoverPBSKidsCatalog(new URL(input));
            assert.equal(catalog.provider, 'pbs-kids');
            assert.equal(catalog.seriesTitle, 'Wild Kratts');
            assert.equal(catalog.seriesPosterUrl, 'https://img.test/wild-kratts-card.jpg');
            assert.equal(catalog.seriesArtworkShape, 'landscape');
            assert.equal(catalog.seriesSeasonCount, 1);
            assert.equal(catalog.seriesEpisodeCount, 2);
            assert.deepEqual(
                catalog.seasons[0].episodes.map((episode) => [episode.episodeNumber, episode.title]),
                [[16, 'Butternut Tree'], [17, 'Duck, Duck, Loon!']],
            );
            assert.equal(
                catalog.seasons[0].episodes[1].playbackUrl,
                'https://pbskids.org/videos/watch/wild-kratts-full-episodes/1385807/duck-duck-loon/2756856',
            );
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('metadata handoff prioritizes a current Crunchyroll episode and preserves other-provider manual links', () => {
    const crunchyroll = 'https://www.crunchyroll.com/watch/GE00362087ENUS/episode-title';
    const localizedCrunchyroll = 'https://www.crunchyroll.com/en-gb/watch/GE00362087ENUS/episode-title';
    const broadwayHD = 'https://www.broadwayhd.com/video/12345';
    assert.equal(getCrunchyrollDetailLink(crunchyroll), crunchyroll);
    assert.equal(getCrunchyrollDetailLink(localizedCrunchyroll), localizedCrunchyroll);
    assert.equal(getCrunchyrollDetailLink('https://www.crunchyroll.com/series/GTEST/show'), '');
    assert.equal(getBroadwayHDDetailLink(broadwayHD), broadwayHD);
    assert.equal(resolveMMEDetailLink({ detailLink: '' }, crunchyroll), crunchyroll);
    assert.equal(resolveLPMAEGDetailLink({ detailLink: '' }, broadwayHD), broadwayHD);
    assert.equal(resolveMMEDetailLink({ detailLink: 'https://www.crunchyroll.com/series/GTEST/show' }, crunchyroll), crunchyroll);
    assert.equal(
        resolveMMEDetailLink({
            detailLink: 'https://manual.example/item',
            preferDetailLinkOverride: true,
        }, 'https://provider.example/play/1'),
        'https://manual.example/item',
    );
});

test('Queue Mode keeps a separately supplied per-item detail link as an explicit override', () => {
    const catalog = createManualLinkCatalog([{
        playbackUrl: 'https://provider.example/play/1',
        detailUrl: 'https://provider.example/detail/1',
    }]);
    const [job] = buildBatchJobs(catalog, {
        ...DEFAULT_MULTI_MODE_SETTINGS,
        destination: '/tmp/MediaFab',
        metadata: { enabled: true, getter: 'mme', projectFolder: '/tmp/MME', detailLink: '' },
    });
    assert.equal(job.detailLinkIsOverride, true);
    const command = buildQueueMediaCommand(job, {
        manifest: { url: 'https://cdn.example/media.m3u8', headers: {}, type: 'HLS_PLAYLIST' },
        keys: [],
        subtitles: [],
    });
    assert.match(command, /--detail-link 'https:\/\/provider\.example\/detail\/1'/);
});
