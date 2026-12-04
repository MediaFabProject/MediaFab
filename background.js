import "./lib/protobuf.min.js";
import "./lib/license_protocol.min.js";
const { SignedMessage, LicenseRequest, License } = protobuf.roots.default.license_protocol;

import "./lib/forge.min.js";

import { Session } from "./lib/cdm.js";
import { DeviceManager, SettingsManager, AsyncLocalStorage, RemoteCDMManager, IconManager, Util } from "./lib/util.js";
import { WidevineDevice } from "./lib/device.js";
import { RemoteCdm } from "./lib/remote_cdm.js";
import {
    MultiModeCaptureOwnership,
    mergeCaptureHeaders,
    prepareManifestForDispatch,
} from "./multi-mode/capture-state.mjs";
import { inspectMaxDashManifest, selectMaxManifestForKeys } from "./multi-mode/max-dash.mjs";

const MEDIAFAB_CONTENT_SCRIPTS = [
    {
        id: "MEDIAFAB_ISOLATED",
        matches: ["<all_urls>"],
        js: ["message_proxy.js"],
        runAt: "document_start",
        world: "ISOLATED",
        allFrames: true,
    },
    {
        id: "MEDIAFAB_MAIN",
        matches: ["<all_urls>"],
        js: ["content_script.js"],
        runAt: "document_start",
        world: "MAIN",
        allFrames: true,
    },
];
let contentScriptRegistrationPromise = null;

async function syncContentScriptRegistration() {
    if (!chrome.scripting) {
        throw new Error("This browser does not support enabled-only content-script registration.");
    }
    if (contentScriptRegistrationPromise) {
        return contentScriptRegistrationPromise;
    }
    contentScriptRegistrationPromise = (async () => {
        const registered = await chrome.scripting.getRegisteredContentScripts();
        const registeredIds = new Set(registered.map((script) => script.id));
        const mediaFabIds = MEDIAFAB_CONTENT_SCRIPTS.map((script) => script.id);
        if (await SettingsManager.getEnabled()) {
            const missing = MEDIAFAB_CONTENT_SCRIPTS.filter((script) => !registeredIds.has(script.id));
            const existing = MEDIAFAB_CONTENT_SCRIPTS.filter((script) => registeredIds.has(script.id));
            if (missing.length) {
                await chrome.scripting.registerContentScripts(missing);
            }
            if (existing.length) {
                await chrome.scripting.updateContentScripts(existing);
            }
        } else {
            const activeIds = mediaFabIds.filter((id) => registeredIds.has(id));
            if (activeIds.length) {
                await chrome.scripting.unregisterContentScripts({ ids: activeIds });
            }
        }
    })().finally(() => {
        contentScriptRegistrationPromise = null;
    });
    return contentScriptRegistrationPromise;
}


let manifests = new Map();
let subtitles = new Map();
let requests = new Map();
let sessions = new Map();
let logs = [];
const subtitleCaptureWindowMs = 60 * 1000;
// Give an HLS master a moment to expose a media playlist and its duration
// before presenting the single public-media entry.
const publicManifestCaptureDelayMs = 3000;
let protectedPages = new Map();
let protectedTabs = new Map();
let providerCaptures = new Map();
let activeProviderCaptureByTab = new Map();
let queuedPublicManifests = new Map();
let queuedPublicManifestTabs = new Map();
let capturedPublicManifests = new Set();
let jwMasterRecoveries = new Map();
let amazonEpisodeIdentities = new Map();
let maxDashInspections = new Map();
let maxMetadataLinks = new Map();
let maxEpisodeMetadataLinks = new Map();
let maxEpisodeIdentities = new Map();
let disneyMetadataLinks = new Map();
let maxQueueSparkleLaunchClaims = new Map();
const maxQueueSparkleClaimTtlMs = 2 * 60 * 1000;
const multiModeCaptures = new MultiModeCaptureOwnership();
const multiModePublicTimers = new Map();
const multiModeProtectedTimers = new Map();
const multiModeProtectedSettleMs = 1250;
const crunchyrollProtectedSettleMs = 2500;
const amazonPrimeProtectedSettleMs = 10 * 1000;
const mediaFabExtensionOrigin = new URL(chrome.runtime.getURL('/')).origin;

function rememberProviderCapture(tabId, frameId, message, tabUrl) {
    const captureId = String(message?.captureId || '');
    const provider = String(message?.provider || '');
    if (tabId < 0 || !captureId || !['crunchyroll', 'max'].includes(provider)) return null;
    const previous = providerCaptures.get(captureId);
    const capture = previous?.tabId === tabId
        ? previous
        : {
            captureId,
            provider,
            tabId,
            frameId: Number.isInteger(frameId) ? frameId : -1,
            pageUrl: String(tabUrl || ''),
            createdAtMs: Date.now(),
            stages: [],
        };
    capture.pageUrl = String(tabUrl || capture.pageUrl || '');
    capture.observedAtMs = Date.now();
    providerCaptures.set(captureId, capture);
    const stage = message?.type === 'CAPTURE_STAGE' ? String(message.body || '') : '';
    if (message?.type !== 'CAPTURE_STAGE' || stage !== 'script-ready') {
        activeProviderCaptureByTab.set(tabId, captureId);
        multiModeCaptures.recordCaptureIdentity(tabId, captureId);
    }
    return capture;
}

function providerCaptureIdForTab(tabId) {
    return activeProviderCaptureByTab.get(tabId) || '';
}

function recordProviderCaptureStage(tabId, stage, captureOverride = null, readyCapture = null) {
    const capture = captureOverride || providerCaptures.get(providerCaptureIdForTab(tabId));
    if (!capture || !stage) return;
    if (!capture.stages.includes(stage)) capture.stages.push(stage);
    capture.lastStage = stage;
    capture.observedAtMs = Date.now();
    console.debug('[MediaFab capture]', capture.provider, stage, capture.captureId);
    const queueState = multiModeCaptures.get(tabId);
    if (queueState?.armed) {
        sendMultiModeEvent({
            type: 'MULTI_MODE_CAPTURE_STAGE',
            jobId: queueState.jobId,
            navigationId: queueState.navigationId,
            stage,
            captureId: capture.captureId,
            readyCapture,
        });
    }
}

function recordProtectedCommandStages(tabId, log) {
    if (!Array.isArray(log?.manifests) || log.manifests.length === 0) return;
    if (isMaxPageUrl(log.url)) recordProviderCaptureStage(tabId, 'matching-programme-manifest');
}

function isMaxCaptureTab(tabId) {
    if (multiModeCaptures.get(tabId)?.provider === 'max') return true;
    return providerCaptures.get(providerCaptureIdForTab(tabId))?.provider === 'max';
}

function manifestsForTabCapture(tabId, captureId = '') {
    const cutoff = Date.now() - subtitleCaptureWindowMs;
    const allowMaxCaptureRotation = isMaxCaptureTab(tabId);
    const found = [];
    for (const entries of manifests.values()) {
        for (const manifest of entries) {
            if (manifest.tabId !== tabId || Number(manifest.capturedAtMs || 0) < cutoff) continue;
            if (!allowMaxCaptureRotation
                && captureId
                && manifest.captureId
                && manifest.captureId !== captureId) continue;
            if (!found.some((candidate) => candidate.url === manifest.url)) found.push(manifest);
        }
    }
    return found;
}

function markTabProtected(tabId, tabUrl = '') {
    if (tabId >= 0) {
        protectedTabs.set(tabId, Date.now());
        for (const [identity, queuedTabId] of queuedPublicManifestTabs) {
            if (queuedTabId !== tabId) continue;
            clearTimeout(queuedPublicManifests.get(identity));
            queuedPublicManifests.delete(identity);
            queuedPublicManifestTabs.delete(identity);
        }
        const removedPublic = logs.filter((log) => log.type === 'PUBLIC' && log.tabId === tabId);
        if (removedPublic.length > 0) {
            logs = logs.filter((log) => !(log.type === 'PUBLIC' && log.tabId === tabId));
            const storageKeys = removedPublic.flatMap((log) => (log.manifests || []).map((manifest) =>
                `public:${encodeURIComponent(`${log.url}\n${manifest.url}`)}`
            ));
            if (storageKeys.length) AsyncLocalStorage.removeStorage(storageKeys).catch(() => {});
        }
    }
    markPageProtected(tabUrl);
    markMultiModeProtected(tabId);
}

function amazonEpisodeIdentityForTab(tabId, tabUrl = '', pssh = '') {
    const matching = (manifests.get(tabUrl) || []).filter((manifest) =>
        manifest.amazonEpisodeIdentity?.status === 'resolved'
        && Array.isArray(manifest.psshValues)
        && manifest.psshValues.includes(pssh)
    );
    const matchedUrls = new Set(matching.map((manifest) => manifest.amazonEpisodeIdentity.detailUrl));
    if (matchedUrls.size === 1) {
        return matching[matching.length - 1].amazonEpisodeIdentity;
    }
    const entry = amazonEpisodeIdentities.get(tabId);
    return entry?.status === 'resolved' && Date.now() - entry.observedAtMs <= 10 * 60 * 1000
        ? entry
        : null;
}

async function manifestsForProtectedLog(tabUrl, pssh, amazonEpisodeIdentity, keys = [], availableOverride = null) {
    const available = availableOverride || manifests.get(tabUrl) || [];
    if (isMaxPageUrl(tabUrl)) {
        await Promise.all(available.map(async (manifest) => {
            if (!isMaxMediaManifestUrl(manifest.url) || manifest.maxContentPeriodId) {
                return;
            }
            Object.assign(manifest, await inspectMaxDashUrl(manifest.url) || {});
        }));
        return selectMaxManifestForKeys(available, keys);
    }
    if (isDisneyPlusPageUrl(tabUrl)) {
        return preferredDisneyProtectedManifests(available);
    }
    let matching = available;
    if (pssh) {
        const psshAware = matching.filter((manifest) => Array.isArray(manifest.psshValues) && manifest.psshValues.length > 0);
        if (psshAware.length > 0) {
            matching = psshAware.filter((manifest) => manifest.psshValues.includes(pssh));
            // Never combine keys with a manifest that advertises a different
            // PSSH. Waiting for the matching request is safer than producing
            // an encrypted or corrupt file.
            if (matching.length === 0) return [];
        }
    }
    if (amazonEpisodeIdentity?.status !== 'resolved') {
        return matching;
    }
    const identityMatching = matching.filter((manifest) =>
        manifest.amazonEpisodeIdentity?.status === 'resolved'
            && manifest.amazonEpisodeIdentity.detailUrl === amazonEpisodeIdentity.detailUrl
    );
    return identityMatching.length > 0 ? identityMatching : matching;
}

function maxWatchId(value) {
    try {
        const parsed = new URL(value);
        return isMaxPageUrl(value)
            ? parsed.pathname.match(/\/video\/watch\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase() || ''
            : '';
    } catch {
        return '';
    }
}

function maxMetadataLinkForCapture(tabId, tabUrl = '') {
    return maxEpisodeMetadataLinks.get(maxWatchId(tabUrl))
        || maxMetadataLinks.get(tabId)
        || '';
}

function maxEpisodeIdentityForCapture(tabUrl = '') {
    return maxEpisodeIdentities.get(maxWatchId(tabUrl)) || null;
}

function isDisneyPlusPageUrl(value) {
    try {
        return /(^|\.)disneyplus\.com$/i.test(new URL(value).hostname);
    } catch {
        return false;
    }
}

function isDisneyHlsMaster(manifest) {
    if (manifest?.type === 'HLS_MASTER') return true;
    try {
        const pathname = new URL(manifest?.url || '').pathname;
        return /\/ctr-(?:all|[^/]+)\.m3u8$/i.test(pathname);
    } catch {
        return false;
    }
}

function preferredDisneyProtectedManifests(available = []) {
    return available.filter(isDisneyHlsMaster).sort((left, right) =>
        (right.type === 'HLS_MASTER' ? 1 : 0) - (left.type === 'HLS_MASTER' ? 1 : 0)
    );
}
const crunchyrollCatalogueRequestFilter = {
    urls: [
        'https://www.crunchyroll.com/auth/v1/token*',
        'https://www.crunchyroll.com/content/v2/cms/*',
    ],
};
function isMediaFabExtensionRequest(details) {
    return [details.initiator, details.originUrl, details.documentUrl]
        .some((value) => {
            try {
                return typeof value === 'string' && new URL(value).origin === mediaFabExtensionOrigin;
            } catch {
                return false;
            }
        });
}

function useCrunchyrollCatalogueUserAgent(details) {
    if (!isMediaFabExtensionRequest(details)) {
        return {};
    }
    const requestHeaders = [...(details.requestHeaders || [])];
    const userAgent = requestHeaders.find((header) => header.name.toLowerCase() === 'user-agent');
    if (userAgent) {
        userAgent.value = 'Crunchyroll/1.8.0';
    } else {
        requestHeaders.push({ name: 'User-Agent', value: 'Crunchyroll/1.8.0' });
    }
    return { requestHeaders };
}

chrome.webRequest.onBeforeSendHeaders.addListener(
    useCrunchyrollCatalogueUserAgent,
    crunchyrollCatalogueRequestFilter,
    ['blocking', 'requestHeaders', chrome.webRequest.OnSendHeadersOptions.EXTRA_HEADERS].filter(Boolean),
);

function sendMultiModeEvent(message) {
    try {
        const pending = chrome.runtime.sendMessage(message);
        if (pending?.catch) {
            pending.catch(() => {});
        }
    } catch {
        // The Queue Mode control page may have been closed between capture events.
    }
}

function clearMultiModePublicTimer(tabId) {
    const timer = multiModePublicTimers.get(tabId);
    if (timer) {
        clearTimeout(timer);
        multiModePublicTimers.delete(tabId);
    }
}

function clearMultiModeProtectedTimer(tabId) {
    const timer = multiModeProtectedTimers.get(tabId);
    if (timer) {
        clearTimeout(timer);
        multiModeProtectedTimers.delete(tabId);
    }
}

function dispatchMultiModeCaptureReady(tabId) {
    const state = multiModeCaptures.get(tabId);
    if (!state || state.readySent) {
        return null;
    }
    const selected = multiModeCaptures.bestManifest(tabId);
    if (selected) {
        multiModeCaptures.recordManifest(tabId, prepareManifestForDispatch(
            selected,
            state.pageUrl,
            requests.get(selected.url) || {},
        ));
    }
    const ready = multiModeCaptures.createReadyCapture(tabId, state.protectedResult || {});
    if (ready) {
        // Carry the launchable capture on the same event that Queue Mode has
        // already proven it receives. This avoids a second background lookup
        // between displaying "Command ready" and launching the Companion.
        recordProviderCaptureStage(tabId, 'command-ready', null, ready);
        sendMultiModeEvent({ type: "MULTI_MODE_CAPTURE_READY", ...ready });
    }
    return ready;
}

function scheduleMultiModeProtectedCapture(tabId) {
    const state = multiModeCaptures.get(tabId);
    let isAmazonPrime = false;
    try {
        isAmazonPrime = /(^|\.)(?:primevideo\.com|amazon\.)/i.test(new URL(state?.pageUrl || '').hostname);
    } catch {
        // Non-page captures retain the normal protected settle time.
    }
    const isCrunchyroll = state?.provider === 'crunchyroll';
    if (multiModeProtectedTimers.has(tabId) && !isAmazonPrime && !isCrunchyroll) {
        return;
    }
    if (isAmazonPrime || isCrunchyroll) {
        clearMultiModeProtectedTimer(tabId);
    }
    multiModeProtectedTimers.set(tabId, setTimeout(() => {
        multiModeProtectedTimers.delete(tabId);
        dispatchMultiModeCaptureReady(tabId);
    }, isAmazonPrime
        ? amazonPrimeProtectedSettleMs
        : (isCrunchyroll ? crunchyrollProtectedSettleMs : multiModeProtectedSettleMs)));
}

function emitMultiModeCaptureReady(tabId, protectedResult = null) {
    clearMultiModePublicTimer(tabId);
    const state = multiModeCaptures.get(tabId);
    if (state && protectedResult) {
        state.protectedResult = protectedResult;
    }
    if (state?.protected) {
        // Max reaches this point only after its keyed programme manifest has
        // been selected from ads and bumpers. Publish that complete sparkled
        // capture immediately so Queue Mode launches the same command already
        // visible in the popup. Keep the settle timer only as a fallback when
        // the matching manifest has not finished entering capture state yet.
        if (state.provider !== 'max' || !protectedResult || !dispatchMultiModeCaptureReady(tabId)) {
            scheduleMultiModeProtectedCapture(tabId);
        }
    } else {
        dispatchMultiModeCaptureReady(tabId);
    }
}

function recordMultiModeManifest(tabId, manifest) {
    const state = multiModeCaptures.recordManifest(tabId, manifest);
    if (!state || state.readySent) {
        return;
    }
    if (state.protected) {
        if (state.protectedResult) {
            emitMultiModeCaptureReady(tabId);
        }
        return;
    }
    clearMultiModePublicTimer(tabId);
    const delayMs = manifest.type === "HLS_PLAYLIST"
        ? 600
        : (manifest.type === "DASH" || manifest.type === "MSS" ? 1500 : 100);
    multiModePublicTimers.set(tabId, setTimeout(() => {
        multiModePublicTimers.delete(tabId);
        const current = multiModeCaptures.get(tabId);
        if (current && !current.protected && !current.readySent) {
            emitMultiModeCaptureReady(tabId);
        }
    }, delayMs));
}

function markMultiModeProtected(tabId) {
    if (multiModeCaptures.markProtected(tabId)) {
        clearMultiModePublicTimer(tabId);
    }
}

function protectedLogCapturedAtMs(log) {
    const exact = Number(log?.capturedAtMs || 0);
    if (exact > 0) return exact;
    return Number(log?.timestamp || 0) * 1000;
}

function dispatchFirstMaxSparkledCapture(tabId, log) {
    const state = multiModeCaptures.get(tabId);
    if (!state?.armed
        || state.readySent
        || state.provider !== 'max'
        || Number(log?.tabId) !== Number(tabId)
        || protectedLogCapturedAtMs(log) < Number(state.armedAtMs || state.registeredAtMs || 0)
        || !hasUsableContentKeys(log?.keys || [])
        || !Array.isArray(log?.manifests)
        || !log.manifests[0]?.url) {
        return false;
    }
    const manifest = prepareManifestForDispatch(
        log.manifests[0],
        state.pageUrl,
        requests.get(log.manifests[0].url) || {},
    );
    const ready = {
        jobId: state.jobId,
        navigationId: state.navigationId,
        capture: {
            captureId: log.captureId || state.captureId || '',
            capturedAtMs: Date.now(),
            pageUrl: state.pageUrl,
            manifest,
            keys: log.keys,
            pssh: log.pssh_data || null,
            subtitles: log.subtitles || [],
        },
    };
    // Use the same first fresh sparkled result and default manifest that the
    // normal panel exposes. Queue Mode must not wait for a second match after
    // the browser has already produced a runnable protected command.
    state.protected = true;
    state.protectedResult = { keys: log.keys, pssh: log.pssh_data || null };
    state.readySent = true;
    state.readyCapture = ready;
    recordProviderCaptureStage(tabId, 'command-ready', null, ready);
    sendMultiModeEvent({ type: 'MULTI_MODE_CAPTURE_READY', ...ready });
    return true;
}

function rebindMatchingMaxSparkledLog(tabId, state) {
    if (!state?.armed || state.provider !== 'max') return null;
    const freshManifests = [...state.manifests.values()].filter((manifest) =>
        Number(manifest.capturedAtMs || 0) >= Number(state.armedAtMs || state.registeredAtMs || 0)
    );
    if (freshManifests.length === 0) return null;
    for (const log of [...logs].reverse()) {
        if (log.type === 'PUBLIC' || !hasUsableContentKeys(log.keys || [])) continue;
        const matching = selectMaxManifestForKeys(freshManifests, log.keys || []);
        if (matching.length === 0) continue;
        return {
            ...log,
            tabId,
            captureId: state.captureId || '',
            url: state.pageUrl,
            capturedAtMs: Date.now(),
            manifests: matching,
            maxMetadataDetailUrl: maxMetadataLinkForCapture(tabId, state.pageUrl),
            maxEpisodeIdentity: maxEpisodeIdentityForCapture(state.pageUrl),
        };
    }
    return null;
}

function firstFreshMaxPanelSparkle(tabId, state) {
    if (!state?.armed || state.provider !== 'max') return null;
    const armedAtMs = Number(state.armedAtMs || state.registeredAtMs || 0);
    const log = logs
        .filter((candidate) =>
            candidate.type !== 'PUBLIC'
            && protectedLogCapturedAtMs(candidate) >= armedAtMs
            && hasUsableContentKeys(candidate.keys || [])
            && Array.isArray(candidate.manifests)
            && candidate.manifests.some((manifest) => isMaxMediaManifestUrl(manifest.url))
        )
        .sort((left, right) => protectedLogCapturedAtMs(left) - protectedLogCapturedAtMs(right))[0];
    if (!log) return null;
    const maxManifests = log.manifests.filter((manifest) => isMaxMediaManifestUrl(manifest.url));
    return {
        ...log,
        tabId,
        captureId: state.captureId || log.captureId || '',
        url: state.pageUrl,
        capturedAtMs: Date.now(),
        manifests: maxManifests,
        maxMetadataDetailUrl: maxMetadataLinkForCapture(tabId, state.pageUrl),
        maxEpisodeIdentity: maxEpisodeIdentityForCapture(state.pageUrl),
    };
}

function emitProtectedLogToMultiMode(tabId, log) {
    const state = multiModeCaptures.get(tabId);
    let currentLog = log;
    const isArmedMax = state?.armed && state.provider === 'max';
    const logPredatesCurrentMaxCapture = isArmedMax && (
        Number(log?.tabId) !== Number(tabId)
        || protectedLogCapturedAtMs(log) < Number(state.armedAtMs || state.registeredAtMs || 0)
    );
    if (logPredatesCurrentMaxCapture) {
        if (!hasUsableContentKeys(log?.keys || [])) return;
        // Max can legitimately reuse a cached key response while moving from
        // its bumper to the programme, but its old signed manifest, subtitles,
        // and page identity belong to the prior item. Retain only the keys and
        // reconcile them with this armed worker's matching programme manifest.
        markMultiModeProtected(tabId);
        state.protectedResult = { keys: log.keys || [], pssh: log.pssh_data || null };
        const currentManifests = selectMaxManifestForKeys(
            [...state.manifests.values()],
            log.keys || [],
        );
        if (currentManifests.length === 0) {
            emitMultiModeCaptureReady(tabId, state.protectedResult);
            return;
        }
        currentLog = {
            ...log,
            tabId,
            captureId: state.captureId || '',
            url: state.pageUrl,
            capturedAtMs: Date.now(),
            manifests: currentManifests,
        };
    }
    if (dispatchFirstMaxSparkledCapture(tabId, currentLog)) return;
    if (state?.armed) {
        const isCurrentMaxQueueLog = state.provider === 'max'
            && Number(currentLog.tabId) === Number(tabId)
            && protectedLogCapturedAtMs(currentLog) >= Number(state.armedAtMs || state.registeredAtMs || 0)
            && hasUsableContentKeys(currentLog.keys || []);
        if (isCurrentMaxQueueLog) {
            // Max changes its page-side capture identity while moving from the
            // opening bumper into the programme. The panel's sparkled log is
            // still authoritative when it belongs to this exact armed worker
            // tab and its keys match the selected programme manifest.
            markMultiModeProtected(tabId);
        }
        const protectedManifests = isCurrentMaxQueueLog
            ? selectMaxManifestForKeys(currentLog.manifests || [], currentLog.keys || [])
            : (currentLog.manifests || []);
        for (const manifest of protectedManifests) {
            multiModeCaptures.recordManifest(tabId, prepareManifestForDispatch(
                isCurrentMaxQueueLog
                    ? { ...manifest, captureId: state.captureId || manifest.captureId || '' }
                    : manifest,
                state.pageUrl,
                requests.get(manifest.url) || {},
            ));
        }
        for (const subtitle of currentLog.subtitles || []) {
            multiModeCaptures.recordSubtitle(tabId, subtitle);
        }
    }
    emitMultiModeCaptureReady(tabId, {
        keys: currentLog.keys || [],
        pssh: currentLog.pssh_data || null,
    });
}

async function reconcileLateManifestWithProtectedLogs(tabId, tabUrl) {
    const queueState = multiModeCaptures.get(tabId);
    const allowMaxCaptureRotation = isMaxCaptureTab(tabId);
    const armedAtMs = Number(queueState?.armedAtMs || queueState?.registeredAtMs || 0);
    const candidates = logs.filter((log) =>
        log.type !== 'PUBLIC'
        && (log.tabId === tabId || log.url === tabUrl)
        && protectedLogCapturedAtMs(log) >= armedAtMs
        && (allowMaxCaptureRotation
            || !queueState?.captureId
            || !log.captureId
            || log.captureId === queueState.captureId)
        && Date.now() - protectedLogCapturedAtMs(log) <= subtitleCaptureWindowMs
    );
    for (const log of candidates) {
        const captureId = log.captureId || providerCaptureIdForTab(tabId);
        const sameCapture = (captureId || allowMaxCaptureRotation)
            ? manifestsForTabCapture(tabId, captureId)
            : [];
        const matching = await manifestsForProtectedLog(
            log.url,
            log.pssh_data,
            log.amazonEpisodeIdentity,
            log.keys || [],
            sameCapture.length > 0 ? sameCapture : (manifests.get(tabUrl) || []),
        );
        if (matching.length === 0) continue;
        log.tabId = tabId;
        log.captureId = captureId;
        log.manifests = matching;
        recordProtectedCommandStages(tabId, log);
        if (log.pssh_data) {
            await AsyncLocalStorage.setStorage({ [log.pssh_data]: log });
        }
        emitProtectedLogToMultiMode(tabId, log);
    }
}

function getManifestTypeFromUrl(url) {
    try {
        const pathname = new URL(url).pathname.toLowerCase();
        if (pathname.endsWith(".m3u8")) {
            return "HLS_PLAYLIST";
        }
        if (pathname.endsWith(".mpd")) {
            return "DASH";
        }
        // A Smooth Streaming manifest ends at `*.ism/Manifest`. Do not match
        // the `.ts` chunks that happen to live beneath the same `.ism` path.
        if (/\.ism\/manifest$/i.test(pathname)) {
            return "MSS";
        }
    } catch {
        // A malformed URL cannot be a usable media manifest.
    }
    return null;
}

function isMaxPageUrl(value) {
    try {
        return /(^|\.)(?:max\.com|hbomax\.com)$/i.test(new URL(value).hostname);
    } catch {
        return false;
    }
}

function canonicalMaxShowUrlForBackground(value) {
    try {
        const parsed = new URL(value);
        const match = parsed.pathname.match(/\/(show|movie)\/([0-9a-f-]{36})(?:\/|$)/i);
        return isMaxPageUrl(value) && match
            ? `https://www.hbomax.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}`
            : '';
    } catch {
        return '';
    }
}

function isDisneyPageUrl(value) {
    try {
        return /(^|\.)disneyplus\.com$/i.test(new URL(value).hostname);
    } catch {
        return false;
    }
}

function canonicalDisneyEntityUrl(value) {
    try {
        const parsed = new URL(value);
        const match = parsed.pathname.match(/\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?browse\/entity-([0-9a-f-]{36})(?:\/|$)/i);
        return isDisneyPageUrl(value) && match
            ? `https://www.disneyplus.com/browse/entity-${match[1].toLowerCase()}`
            : '';
    } catch {
        return '';
    }
}

function disneyPageIdentity(value) {
    try {
        const parsed = new URL(value);
        const match = parsed.pathname.match(
            /\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:play\/|browse\/entity-)([0-9a-f-]{36})(?:\/|$)/i,
        );
        return isDisneyPageUrl(value) && match ? match[1].toLowerCase() : '';
    } catch {
        return '';
    }
}

function disneyMetadataLinkForCapture(tabId, tabUrl = '') {
    const entry = disneyMetadataLinks.get(tabId);
    if (!entry || typeof entry !== 'object') return '';
    const currentIdentity = disneyPageIdentity(tabUrl);
    return currentIdentity && currentIdentity === entry.pageIdentity
        ? entry.detailUrl
        : '';
}

function isMaxMediaManifestUrl(value) {
    try {
        return /(^|\.)h264\.io$/i.test(new URL(value).hostname);
    } catch {
        return false;
    }
}

function isMaxProtectedManifest(pageUrl, manifestUrl) {
    return isMaxPageUrl(pageUrl) && isMaxMediaManifestUrl(manifestUrl);
}

function isPlutoStitchedDashManifestUrl(value) {
    try {
        const url = new URL(value);
        return /(^|\.)pluto\.tv$/i.test(url.hostname)
            && /\/stitch\/dash\//i.test(url.pathname);
    } catch {
        return false;
    }
}

function inspectMaxDashUrl(url) {
    if (!maxDashInspections.has(url)) {
        maxDashInspections.set(url, (async () => {
            try {
                const response = await fetch(url, { credentials: 'include' });
                if (!response.ok) {
                    return null;
                }
                return inspectMaxDashManifest(await response.text());
            } catch {
                return null;
            }
        })());
    }
    return maxDashInspections.get(url);
}

async function resolveManifestOwner(details) {
    if (details.tabId >= 0) {
        try {
            return {
                tabId: details.tabId,
                tabUrl: (await chrome.tabs.get(details.tabId)).url || details.documentUrl || details.initiator || '',
            };
        } catch {
            return {
                tabId: details.tabId,
                tabUrl: details.documentUrl || details.initiator || '',
            };
        }
    }
    if (!isMaxMediaManifestUrl(details.url)
        && !isMaxPageUrl(details.documentUrl)
        && !isMaxPageUrl(details.initiator)) {
        return null;
    }
    const candidates = (await chrome.tabs.query({})).filter((tab) =>
        Number.isInteger(tab.id)
            && isMaxPageUrl(tab.url)
    );
    return candidates.length === 1
        ? { tabId: candidates[0].id, tabUrl: candidates[0].url }
        : null;
}

function addManifest(tabUrl, manifest) {
    if (!tabUrl) {
        return;
    }

    const elements = manifests.get(tabUrl) || [];
    const existing = elements.find((element) => element.url === manifest.url);
    if (existing) {
        existing.headers = manifest.headers || existing.headers;
        existing.durationSeconds = manifest.durationSeconds || existing.durationSeconds || null;
        existing.psshValues = manifest.psshValues?.length ? manifest.psshValues : (existing.psshValues || []);
        existing.manifestBodyBase64 = manifest.manifestBodyBase64 || existing.manifestBodyBase64 || '';
        existing.amazonEpisodeIdentity = manifest.amazonEpisodeIdentity || existing.amazonEpisodeIdentity || null;
        existing.maxContentPeriodId = manifest.maxContentPeriodId || existing.maxContentPeriodId || null;
        existing.maxContentPeriodIds = manifest.maxContentPeriodIds?.length
            ? manifest.maxContentPeriodIds
            : (existing.maxContentPeriodIds || []);
        existing.maxContentDurationSeconds = manifest.maxContentDurationSeconds || existing.maxContentDurationSeconds || null;
        existing.maxVideoTracks = manifest.maxVideoTracks?.length ? manifest.maxVideoTracks : (existing.maxVideoTracks || []);
        existing.maxAudioTracks = manifest.maxAudioTracks?.length ? manifest.maxAudioTracks : (existing.maxAudioTracks || []);
        existing.tabId = Number.isInteger(manifest.tabId) ? manifest.tabId : existing.tabId;
        existing.captureId = manifest.captureId || existing.captureId || '';
        existing.capturedAtMs = Math.max(
            Number(existing.capturedAtMs || 0),
            Number(manifest.capturedAtMs || 0),
        );
        // The URL-only network observer sees every HLS file as a playlist.
        // Preserve the body-aware HLS master classification when it arrives.
        if (manifest.type === "HLS_MASTER" || existing.type !== "HLS_MASTER") {
            existing.type = manifest.type || existing.type;
        }
    } else {
        elements.push(manifest);
        manifests.set(tabUrl, elements);
    }

    if (isMaxPageUrl(tabUrl)) {
        for (const log of logs.filter((item) => item.type !== 'PUBLIC' && (
            item.url === tabUrl
            || (Number.isInteger(manifest.tabId) && item.tabId === manifest.tabId)
            || (manifest.captureId && item.captureId === manifest.captureId)
        ))) {
            const candidates = (manifest.captureId || multiModeCaptures.get(manifest.tabId)?.provider === 'max')
                ? manifestsForTabCapture(manifest.tabId, manifest.captureId)
                : elements;
            const matching = selectMaxManifestForKeys(candidates, log.keys);
            if (matching.length === 0) {
                continue;
            }
            log.captureId ||= manifest.captureId || '';
            log.manifests = matching;
            AsyncLocalStorage.setStorage({[log.pssh_data]: log}).catch(() => {});
            emitProtectedLogToMultiMode(log.tabId, log);
        }
    }
    if (isDisneyPlusPageUrl(tabUrl)) {
        const preferred = preferredDisneyProtectedManifests(elements);
        if (preferred.length > 0) {
            for (const log of logs.filter((item) => item.url === tabUrl)) {
                log.manifests = preferred;
                AsyncLocalStorage.setStorage({[log.pssh_data]: log}).catch(() => {});
            }
        }
    }
}

function getLongestManifestDuration(tabUrl) {
    return (manifests.get(tabUrl) || []).reduce((longest, manifest) =>
        Math.max(longest, Number(manifest.durationSeconds) || 0), 0
    ) || null;
}

function getHlsMediaIdentity(url) {
    try {
        return new URL(url).pathname.match(/\/media\/([^/]+)\//i)?.[1] || null;
    } catch {
        return null;
    }
}

function getHlsPlaylistBitrate(url) {
    try {
        const filename = new URL(url).pathname.split('/').pop() || '';
        return Number(filename.match(/=(\d+)\.m3u8$/i)?.[1]) || 0;
    } catch {
        return 0;
    }
}

async function recoverJwPlayerMaster(tabUrl, mediaId, headers, tabId = -1) {
    const identity = `${tabUrl}\n${mediaId}`;
    if (!jwMasterRecoveries.has(identity)) {
        jwMasterRecoveries.set(identity, (async () => {
            try {
                const response = await fetch(`https://cdn.jwplayer.com/v2/media/${encodeURIComponent(mediaId)}`);
                if (!response.ok) {
                    return false;
                }
                const metadata = await response.json();
                const item = metadata?.playlist?.[0];
                const masterUrl = item?.sources?.find((source) =>
                    source?.type === 'application/vnd.apple.mpegurl' && typeof source.file === 'string'
                )?.file;
                if (!masterUrl) {
                    return false;
                }

                addManifest(tabUrl, {
                    type: 'HLS_MASTER',
                    url: masterUrl,
                    durationSeconds: Number(item.duration) || null,
                    headers: headers || {},
                });
                queuePublicManifest(tabUrl, {
                    type: 'HLS_MASTER',
                    url: masterUrl,
                    durationSeconds: Number(item.duration) || null,
                    headers: headers || {},
                }, tabId);
                return true;
            } catch {
                return false;
            }
        })());
    }
    const recovered = await jwMasterRecoveries.get(identity);
    if (!recovered) {
        jwMasterRecoveries.delete(identity);
    }
    return recovered;
}

function queuePublicManifest(tabUrl, manifest, tabId = -1) {
    // Pluto's stitched DASH manifests can carry CENC tracks. A manifest alone
    // is not evidence that the media can be downloaded without captured keys.
    if (isPlutoStitchedDashManifestUrl(manifest.url)) return;
    if (!tabUrl || !manifest?.url) {
        return;
    }

    const identity = `${tabUrl}\n${manifest.url}`;
    if (capturedPublicManifests.has(identity) || queuedPublicManifests.has(identity)) {
        return;
    }

    const observedAt = Date.now();
    const timer = setTimeout(async () => {
        queuedPublicManifests.delete(identity);
        queuedPublicManifestTabs.delete(identity);
        if (protectedPages.get(tabUrl) >= observedAt
            || protectedTabs.get(tabId) >= observedAt
            || capturedPublicManifests.has(identity)) {
            return;
        }

        const currentManifests = manifests.get(tabUrl) || [];
        const currentManifest = currentManifests.find((element) => element.url === manifest.url) || manifest;
        // A master playlist is the usable public entry. Its child playlists
        // are not separate videos and can carry stream-selection restrictions.
        if (currentManifest.type === "HLS_PLAYLIST"
            && currentManifests.some((element) => element.type === "HLS_MASTER")) {
            return;
        }

        const mediaIdentity = getHlsMediaIdentity(currentManifest.url);
        const isHlsPlaylistFallback = currentManifest.type === "HLS_PLAYLIST" && !currentManifests.some(
            (element) => element.type === "HLS_MASTER"
        );
        if (isHlsPlaylistFallback && mediaIdentity) {
            // JW Player's CDN child playlists contain no rendition list. Its
            // public media record supplies the master, so the user's existing
            // resolution preference can choose the closest available quality.
            if (await recoverJwPlayerMaster(tabUrl, mediaIdentity, currentManifest.headers, tabId)) {
                return;
            }
        }
        if (isHlsPlaylistFallback && mediaIdentity) {
            const currentBitrate = getHlsPlaylistBitrate(currentManifest.url);
            const hasHigherBitrateSibling = currentManifests.some((element) =>
                element.type === "HLS_PLAYLIST"
                && getHlsMediaIdentity(element.url) === mediaIdentity
                && getHlsPlaylistBitrate(element.url) > currentBitrate
            );
            if (hasHigherBitrateSibling) {
                return;
            }
        }

        const log = {
            type: "PUBLIC",
            tabId,
            captureId: currentManifest.captureId || providerCaptureIdForTab(tabId),
            url: tabUrl,
            timestamp: Math.floor(Date.now() / 1000),
            capturedAtMs: Date.now(),
            durationSeconds: getLongestManifestDuration(tabUrl),
            manifests: [{
                ...currentManifest,
                isHlsPlaylistFallback,
                headers: requests.get(currentManifest.url) || currentManifest.headers || {},
            }],
            subtitles: getSubtitlesNearTime(tabUrl, Date.now())
        };
        capturedPublicManifests.add(identity);
        logs.push(log);
        await AsyncLocalStorage.setStorage({[`public:${encodeURIComponent(identity)}`]: log});
        IconManager.setNotificationIcon();
    }, publicManifestCaptureDelayMs);
    queuedPublicManifests.set(identity, timer);
    queuedPublicManifestTabs.set(identity, tabId);
}

function markPageProtected(tabUrl) {
    if (!tabUrl) {
        return;
    }
    protectedPages.set(tabUrl, Date.now());
}

function getSubtitleIdentity(subtitle) {
    try {
        const url = new URL(subtitle.url);
        // Signed CDN URLs for the same sidecar can be requested more than once
        // with fresh query values. Keep the latest usable request, rather than
        // emitting multiple downloads for the same file.
        return `${url.origin}${url.pathname}`;
    } catch {
        return subtitle.url;
    }
}

function getSubtitlesNearTime(tabUrl, timestampMs) {
    return (subtitles.get(tabUrl) || []).filter((subtitle) =>
        Math.abs((subtitle.capturedAt || 0) - timestampMs) <= subtitleCaptureWindowMs
    );
}

function observeManifestRequest(details) {
    const type = getManifestTypeFromUrl(details.url);
    if (!type) {
        return;
    }

    SettingsManager.getEnabled().then(async (enabled) => {
        if (!enabled) {
            return;
        }

        const owner = await resolveManifestOwner(details);
        if (!owner?.tabUrl) {
            return;
        }

        const manifest = {
            type,
            url: details.url,
            headers: requests.get(details.url) || {},
            tabId: owner.tabId,
            captureId: providerCaptureIdForTab(owner.tabId),
            capturedAtMs: Date.now(),
        };
        const isMaxProtected = isMaxProtectedManifest(owner.tabUrl, manifest.url);
        const isPlutoDash = isPlutoStitchedDashManifestUrl(manifest.url);
        if (isMaxProtected) {
            // This provider DASH wrapper can arrive before, or without, a
            // fresh EME message. They must never become public no-key commands.
            markPageProtected(owner.tabUrl);
            markMultiModeProtected(owner.tabId);
            // Store the URL before inspection so a near-simultaneous license
            // result can await and enrich this exact manifest.
            addManifest(owner.tabUrl, manifest);
            Object.assign(manifest, await inspectMaxDashUrl(manifest.url) || {});
        }
        if (isPlutoDash) {
            markPageProtected(owner.tabUrl);
            markMultiModeProtected(owner.tabId);
        }
        addManifest(owner.tabUrl, manifest);
        if (manifest.captureId) recordProviderCaptureStage(owner.tabId, 'manifest-observed');
        await reconcileLateManifestWithProtectedLogs(owner.tabId, owner.tabUrl);
        if (!isMaxProtected && !isPlutoDash) {
            queuePublicManifest(owner.tabUrl, manifest, owner.tabId);
        }
        recordMultiModeManifest(owner.tabId, manifest);
    }).catch(() => {
        // A request can outlive the extension's service worker state.
    });
}

chrome.webRequest.onBeforeSendHeaders.addListener(
    function(details) {
        if (details.method === "GET" && !isMediaFabExtensionRequest(details)) {
            const headers = (details.requestHeaders || [])
                .filter(item => !(
                    item.name.startsWith('sec-ch-ua') ||
                    item.name.startsWith('Sec-Fetch') ||
                    item.name.startsWith('Accept-') ||
                    item.name.startsWith('Host') ||
                    item.name === "Connection"
                )).reduce((acc, item) => {
                    acc[item.name] = item.value;
                    return acc;
                }, {});
            requests.set(details.url, mergeCaptureHeaders(requests.get(details.url), headers));
            // Native media playback does not necessarily use fetch or XHR, so
            // observe playlist requests here as well as in the page hooks.
            observeManifestRequest(details);
        }
    },
    {urls: ["<all_urls>"]},
    ['requestHeaders', chrome.webRequest.OnSendHeadersOptions.EXTRA_HEADERS].filter(Boolean)
);

async function parseClearKey(body, sendResponse, tab_url, tab_id = -1) {
    markTabProtected(tab_id, tab_url);
    const clearkey = JSON.parse(atob(body));

    const formatted_keys = clearkey["keys"].map(key => ({
        ...key,
        kid: Util.bytesToHex(Util.b64.decode(key.kid.replace(/-/g, "+").replace(/_/g, "/") + "==")),
        k: Util.bytesToHex(Util.b64.decode(key.k.replace(/-/g, "+").replace(/_/g, "/") + "=="))
    }));
    const pssh_data = btoa(JSON.stringify({kids: clearkey["keys"].map(key => key.kid)}));

    const existingLog = logs.find(log => log.pssh_data === pssh_data);
    if (existingLog) {
        if (!providerCaptureIdForTab(tab_id)) {
            console.log("[WidevineProxy2]", `KEYS_ALREADY_RETRIEVED: ${pssh_data}`);
        }
        emitProtectedLogToMultiMode(tab_id, existingLog);
        sendResponse();
        return;
    }

    if (!providerCaptureIdForTab(tab_id)) {
        console.log("[WidevineProxy2]", "CLEARKEY KEYS", formatted_keys, tab_url);
    }
    const amazonEpisodeIdentity = amazonEpisodeIdentityForTab(tab_id, tab_url, pssh_data);
    const captureId = providerCaptureIdForTab(tab_id);
    const capturedManifests = captureId ? manifestsForTabCapture(tab_id, captureId) : [];
    const log = {
        type: "CLEARKEY",
        tabId: tab_id,
        captureId: providerCaptureIdForTab(tab_id),
        pssh_data: pssh_data,
        keys: formatted_keys,
        url: tab_url,
        timestamp: Math.floor(Date.now() / 1000),
        capturedAtMs: Date.now(),
        manifests: await manifestsForProtectedLog(
            tab_url,
            pssh_data,
            amazonEpisodeIdentity,
            formatted_keys,
            capturedManifests.length ? capturedManifests : null,
        ),
        subtitles: getSubtitlesNearTime(tab_url, Date.now()),
        amazonEpisodeIdentity,
        maxMetadataDetailUrl: maxMetadataLinkForCapture(tab_id, tab_url),
        maxEpisodeIdentity: maxEpisodeIdentityForCapture(tab_url),
        disneyMetadataDetailUrl: disneyMetadataLinkForCapture(tab_id, tab_url),
    }
    logs.push(log);
    recordProviderCaptureStage(tab_id, 'keys-extracted');
    recordProtectedCommandStages(tab_id, log);

    await AsyncLocalStorage.setStorage({[pssh_data]: log});
    emitProtectedLogToMultiMode(tab_id, log);
    subtitles.delete(tab_url);
    sendResponse();
}

function parseChallengePayload(body) {
    try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed.challenge === "string") {
            return {
                challenge: parsed.challenge,
                serverCertificate: typeof parsed.serverCertificate === "string"
                    ? parsed.serverCertificate
                    : null,
            };
        }
    } catch {
        // Backward compatibility with a page injected before an extension reload.
    }
    return { challenge: body, serverCertificate: null };
}

async function generateChallenge(body, sendResponse, tab_id = -1) {
    const request = parseChallengePayload(body);
    const originalChallenge = Util.b64.decode(request.challenge);
    const signed_message = SignedMessage.decode(originalChallenge);
    const license_request = LicenseRequest.decode(signed_message.msg);
    const pssh_data = license_request.contentId.widevinePsshData.psshData[0];

    if (!pssh_data) {
        console.log("[WidevineProxy2]", "NO_PSSH_DATA_IN_CHALLENGE");
        sendResponse(request.challenge);
        return;
    }

    const pssh = Session.psshDataToPsshBoxB64(pssh_data);
    const existingLog = logs.find(log => log.pssh_data === pssh);
    if (existingLog) {
        if (!providerCaptureIdForTab(tab_id)) {
            console.log("[WidevineProxy2]", `KEYS_ALREADY_RETRIEVED: ${Util.b64.encode(pssh_data)}`);
        }
        markMultiModeProtected(tab_id);
        emitProtectedLogToMultiMode(tab_id, existingLog);
        // A cached result can satisfy Queue Mode, but the fresh browser
        // request must still be intercepted and replaced.
    }

    const selected_device_name = await DeviceManager.getSelectedWidevineDevice();
    if (!selected_device_name) {
        sendResponse(request.challenge);
        return;
    }

    const device_b64 = await DeviceManager.loadWidevineDevice(selected_device_name);
    const widevine_device = new WidevineDevice(Util.b64.decode(device_b64).buffer);

    const private_key = `-----BEGIN RSA PRIVATE KEY-----${Util.b64.encode(widevine_device.private_key)}-----END RSA PRIVATE KEY-----`;
    const session = new Session(
        {
            privateKey: private_key,
            identifierBlob: widevine_device.client_id_bytes,
            deviceType: widevine_device.type
        },
        undefined
    );

    if (request.serverCertificate) {
        await session.setServiceCertificate(Util.b64.decode(request.serverCertificate));
    }
    const result = session.getLicenseChallenge(originalChallenge, Boolean(request.serverCertificate));
    if (!result) {
        sendResponse(request.challenge);
        return;
    }
    sessions.set(Util.b64.encode(result.requestId), session);

    sendResponse(Util.b64.encode(result.licenseRequest));
}

async function parseLicense(body, sendResponse, tab_url, tab_id = -1) {
    markTabProtected(tab_id, tab_url);
    const license = Util.b64.decode(body);
    const signed_license_message = SignedMessage.decode(license);

    if (signed_license_message.type !== SignedMessage.MessageType.LICENSE) {
        sendResponse();
        return;
    }

    const license_obj = License.decode(signed_license_message.msg);
    const loaded_request_id = Util.b64.encode(license_obj.id.requestId);

    if (!sessions.has(loaded_request_id)) {
        sendResponse();
        return;
    }

    const loadedSession = sessions.get(loaded_request_id);
    const keys = await loadedSession.parseLicense(license);
    const pssh = loadedSession.getPSSH();

    if (!providerCaptureIdForTab(tab_id)) {
        console.log("[WidevineProxy2]", "KEYS", JSON.stringify(keys), tab_url);
    }
    const amazonEpisodeIdentity = amazonEpisodeIdentityForTab(tab_id, tab_url, pssh);
    const captureId = providerCaptureIdForTab(tab_id);
    const capturedManifests = captureId ? manifestsForTabCapture(tab_id, captureId) : [];
    const log = {
        type: "WIDEVINE",
        tabId: tab_id,
        captureId: providerCaptureIdForTab(tab_id),
        pssh_data: pssh,
        keys: keys,
        url: tab_url,
        timestamp: Math.floor(Date.now() / 1000),
        capturedAtMs: Date.now(),
        manifests: await manifestsForProtectedLog(
            tab_url,
            pssh,
            amazonEpisodeIdentity,
            keys,
            capturedManifests.length ? capturedManifests : null,
        ),
        subtitles: getSubtitlesNearTime(tab_url, Date.now()),
        amazonEpisodeIdentity,
        maxMetadataDetailUrl: maxMetadataLinkForCapture(tab_id, tab_url),
        maxEpisodeIdentity: maxEpisodeIdentityForCapture(tab_url),
        disneyMetadataDetailUrl: disneyMetadataLinkForCapture(tab_id, tab_url),
    }
    logs.push(log);
    recordProviderCaptureStage(tab_id, 'keys-extracted');
    recordProtectedCommandStages(tab_id, log);
    await AsyncLocalStorage.setStorage({[pssh]: log});
    IconManager.setNotificationIcon();
    emitProtectedLogToMultiMode(tab_id, log);

    subtitles.delete(tab_url);
    sessions.delete(loaded_request_id);
    sendResponse();
}

async function generateChallengeRemote(body, sendResponse, tab_id = -1) {
    const request = parseChallengePayload(body);
    const signed_message = SignedMessage.decode(Util.b64.decode(request.challenge));
    const license_request = LicenseRequest.decode(signed_message.msg);
    const pssh_data = license_request.contentId.widevinePsshData.psshData[0];

    if (!pssh_data) {
        console.log("[WidevineProxy2]", "NO_PSSH_DATA_IN_CHALLENGE");
        sendResponse(request.challenge);
        return;
    }

    const pssh = Session.psshDataToPsshBoxB64(pssh_data);

    const existingLog = logs.find(log => log.pssh_data === pssh);
    if (existingLog) {
        if (!providerCaptureIdForTab(tab_id)) {
            console.log("[WidevineProxy2]", `KEYS_ALREADY_RETRIEVED: ${Util.b64.encode(pssh_data)}`);
        }
        markMultiModeProtected(tab_id);
        emitProtectedLogToMultiMode(tab_id, existingLog);
        // A cached result can satisfy Queue Mode, but the fresh browser
        // request must still be intercepted and replaced.
    }

    const selected_remote_cdm_name = await RemoteCDMManager.getSelectedRemoteCDM();
    if (!selected_remote_cdm_name) {
        sendResponse(request.challenge);
        return;
    }

    const selected_remote_cdm = JSON.parse(await RemoteCDMManager.loadRemoteCDM(selected_remote_cdm_name));
    const remote_cdm = RemoteCdm.from_object(selected_remote_cdm);

    const session_id = await remote_cdm.open();
    if (request.serverCertificate) {
        await remote_cdm.set_service_certificate(session_id, request.serverCertificate);
    }
    const challenge_b64 = await remote_cdm.get_license_challenge(session_id, pssh, true);

    const signed_challenge_message = SignedMessage.decode(Util.b64.decode(challenge_b64));
    const challenge_message = LicenseRequest.decode(signed_challenge_message.msg);

    sessions.set(Util.b64.encode(challenge_message.contentId.widevinePsshData.requestId), {
        id: session_id,
        pssh: pssh
    });
    sendResponse(challenge_b64);
}

async function parseLicenseRemote(body, sendResponse, tab_url, tab_id = -1) {
    markTabProtected(tab_id, tab_url);
    const license = Util.b64.decode(body);
    const signed_license_message = SignedMessage.decode(license);

    if (signed_license_message.type !== SignedMessage.MessageType.LICENSE) {
        sendResponse();
        return;
    }

    const license_obj = License.decode(signed_license_message.msg);
    const loaded_request_id = Util.b64.encode(license_obj.id.requestId);

    if (!sessions.has(loaded_request_id)) {
        sendResponse();
        return;
    }

    const session_id = sessions.get(loaded_request_id);

    const selected_remote_cdm_name = await RemoteCDMManager.getSelectedRemoteCDM();
    if (!selected_remote_cdm_name) {
        sendResponse();
        return;
    }

    const selected_remote_cdm = JSON.parse(await RemoteCDMManager.loadRemoteCDM(selected_remote_cdm_name));
    const remote_cdm = RemoteCdm.from_object(selected_remote_cdm);

    await remote_cdm.parse_license(session_id.id, body);
    const returned_keys = await remote_cdm.get_keys(session_id.id, "CONTENT");
    await remote_cdm.close(session_id.id);

    if (returned_keys.length === 0) {
        sendResponse();
        return;
    }

    const keys = returned_keys.map(({ key, key_id }) => ({ k: key, kid: key_id }));

    if (!providerCaptureIdForTab(tab_id)) {
        console.log("[WidevineProxy2]", "KEYS", JSON.stringify(keys), tab_url);
    }
    const amazonEpisodeIdentity = amazonEpisodeIdentityForTab(tab_id, tab_url, session_id.pssh);
    const captureId = providerCaptureIdForTab(tab_id);
    const capturedManifests = captureId ? manifestsForTabCapture(tab_id, captureId) : [];
    const log = {
        type: "WIDEVINE",
        tabId: tab_id,
        captureId: providerCaptureIdForTab(tab_id),
        pssh_data: session_id.pssh,
        keys: keys,
        url: tab_url,
        timestamp: Math.floor(Date.now() / 1000),
        capturedAtMs: Date.now(),
        manifests: await manifestsForProtectedLog(
            tab_url,
            session_id.pssh,
            amazonEpisodeIdentity,
            keys,
            capturedManifests.length ? capturedManifests : null,
        ),
        subtitles: getSubtitlesNearTime(tab_url, Date.now()),
        amazonEpisodeIdentity,
        maxMetadataDetailUrl: maxMetadataLinkForCapture(tab_id, tab_url),
        maxEpisodeIdentity: maxEpisodeIdentityForCapture(tab_url),
        disneyMetadataDetailUrl: disneyMetadataLinkForCapture(tab_id, tab_url),
    }
    logs.push(log);
    recordProviderCaptureStage(tab_id, 'keys-extracted');
    recordProtectedCommandStages(tab_id, log);
    await AsyncLocalStorage.setStorage({[session_id.pssh]: log});
    emitProtectedLogToMultiMode(tab_id, log);

    subtitles.delete(tab_url);
    sessions.delete(loaded_request_id);
    sendResponse();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    (async () => {
        const tab_url = sender.tab ? sender.tab.url : null;
        const tab_id = sender.tab?.id ?? -1;
        const providerCapture = rememberProviderCapture(tab_id, sender.frameId, message, tab_url);

        switch (message.type) {
            case "CAPTURE_STAGE": {
                if (!providerCapture) {
                    sendResponse({ ok: false });
                    break;
                }
                const stage = String(message.body || '');
                recordProviderCaptureStage(tab_id, stage, providerCapture);
                if (stage === 'eme-message') {
                    markTabProtected(tab_id, tab_url);
                }
                if (stage === 'keys-extracted') {
                    markTabProtected(tab_id, tab_url);
                }
                sendResponse({ ok: true });
                break;
            }
            case "AMAZON_PLAYBACK_IDENTITY": {
                let identity = null;
                try {
                    identity = JSON.parse(message.body);
                } catch {
                    sendResponse({ ok: false });
                    break;
                }
                if (!identity || typeof identity !== 'object') {
                    sendResponse({ ok: false });
                    break;
                }
                const recorded = { ...identity, observedAtMs: Date.now() };
                amazonEpisodeIdentities.set(tab_id, recorded);
                multiModeCaptures.recordAmazonEpisodeIdentity(tab_id, recorded);
                sendResponse({ ok: true });
                break;
            }
            case "MAX_METADATA_LINK": {
                let detailUrl = String(message.body || '');
                let episodeIds = [];
                let episodeIdentities = {};
                try {
                    const payload = JSON.parse(detailUrl);
                    if (payload && typeof payload === 'object') {
                        detailUrl = String(payload.detailUrl || '');
                        episodeIds = Array.isArray(payload.episodeIds) ? payload.episodeIds : [];
                        episodeIdentities = payload.episodeIdentities && typeof payload.episodeIdentities === 'object'
                            ? payload.episodeIdentities
                            : {};
                    }
                } catch {
                    // Older page scripts send the canonical URL directly.
                }
                const canonicalDetailUrl = canonicalMaxShowUrlForBackground(detailUrl);
                if (canonicalDetailUrl) {
                    maxMetadataLinks.set(tab_id, canonicalDetailUrl);
                    for (const episodeId of episodeIds) {
                        const normalizedId = String(episodeId || '').toLowerCase();
                        if (/^[0-9a-f-]{36}$/.test(normalizedId)) {
                            maxEpisodeMetadataLinks.set(normalizedId, canonicalDetailUrl);
                        }
                    }
                    for (const [episodeId, identity] of Object.entries(episodeIdentities)) {
                        const normalizedId = String(episodeId || '').toLowerCase();
                        if (/^[0-9a-f-]{36}$/.test(normalizedId) && identity && typeof identity === 'object') {
                            maxEpisodeIdentities.set(normalizedId, {
                                seriesTitle: String(identity.seriesTitle || ''),
                                seasonNumber: Number(identity.seasonNumber) || 0,
                                episodeNumber: Number(identity.episodeNumber) || 0,
                                episodeTitle: String(identity.episodeTitle || ''),
                            });
                        }
                    }
                    const currentEpisodeId = maxWatchId(tab_url);
                    if (currentEpisodeId) maxEpisodeMetadataLinks.set(currentEpisodeId, canonicalDetailUrl);
                    for (const log of logs.filter((item) => item.url === tab_url)) {
                        log.maxMetadataDetailUrl = canonicalDetailUrl;
                        log.maxEpisodeIdentity = maxEpisodeIdentityForCapture(log.url);
                        if (log.pssh_data) {
                            AsyncLocalStorage.setStorage({[log.pssh_data]: log}).catch(() => {});
                        }
                    }
                    sendResponse({ ok: true });
                } else {
                    sendResponse({ ok: false });
                }
                break;
            }
            case "DISNEY_METADATA_LINK": {
                const detailUrl = canonicalDisneyEntityUrl(message.body);
                const pageIdentity = disneyPageIdentity(tab_url);
                if (detailUrl && pageIdentity) {
                    disneyMetadataLinks.set(tab_id, { detailUrl, pageIdentity });
                    for (const log of logs.filter((item) => item.url === tab_url)) {
                        log.disneyMetadataDetailUrl = detailUrl;
                        if (log.pssh_data) {
                            AsyncLocalStorage.setStorage({[log.pssh_data]: log}).catch(() => {});
                        }
                    }
                    sendResponse({ ok: true });
                } else {
                    sendResponse({ ok: false });
                }
                break;
            }
            case "MULTI_MODE_BEGIN_CAPTURE": {
                const captureTabId = Number(message.tabId);
                clearMultiModePublicTimer(captureTabId);
                clearMultiModeProtectedTimer(captureTabId);
                activeProviderCaptureByTab.delete(captureTabId);
                for (const [captureId, capture] of providerCaptures) {
                    if (capture.tabId === captureTabId) providerCaptures.delete(captureId);
                }
                multiModeCaptures.register({
                    tabId: captureTabId,
                    jobId: message.jobId,
                    navigationId: message.navigationId,
                    pageUrl: message.pageUrl,
                    provider: message.provider,
                    amazonEpisodeIdentity: message.amazonEpisodeIdentity,
                });
                // Queue awaits this response before asking Firefox to navigate.
                // Arm now so a provider request emitted before tabs.onUpdated's
                // loading notification cannot be rejected as pre-capture.
                multiModeCaptures.arm(captureTabId, message.pageUrl);
                if (message.provider === 'disneyplus') {
                    // The worker tab is reused across Queue items. Never let a
                    // parent entity resolved for the previous Disney title
                    // become the next item's metadata identity.
                    disneyMetadataLinks.delete(captureTabId);
                }
                if (message.provider === 'max') {
                    const canonicalDetailUrl = canonicalMaxShowUrlForBackground(message.metadataDetailUrl);
                    if (canonicalDetailUrl) {
                        maxMetadataLinks.set(captureTabId, canonicalDetailUrl);
                        const episodeId = maxWatchId(message.pageUrl);
                        if (episodeId) maxEpisodeMetadataLinks.set(episodeId, canonicalDetailUrl);
                        if (episodeId && message.maxEpisodeIdentity) {
                            maxEpisodeIdentities.set(episodeId, message.maxEpisodeIdentity);
                        }
                    }
                }
                sendResponse({ ok: true });
                break;
            }
            case "MULTI_MODE_GET_CAPTURE_READY": {
                const captureTabId = Number(message.tabId);
                const captureState = multiModeCaptures.get(captureTabId);
                if (!captureState
                    || captureState.jobId !== String(message.jobId)
                    || captureState.navigationId !== String(message.navigationId)) {
                    sendResponse({ ok: false, ready: null });
                    break;
                }
                const latestLog = [...logs].reverse().find((log) =>
                    log.type !== 'PUBLIC'
                    && protectedLogCapturedAtMs(log) >= Number(
                        captureState.armedAtMs || captureState.registeredAtMs || 0,
                    )
                    && (captureState.provider === 'max' && log.tabId === captureTabId
                        || !captureState.captureId
                        || !log.captureId
                        || log.captureId === captureState.captureId)
                    && (log.tabId === captureTabId
                        || (maxWatchId(log.url)
                            && maxWatchId(log.url) === maxWatchId(captureState.pageUrl)))
                    && Array.isArray(log.manifests)
                    && log.manifests.length > 0
                );
                if (latestLog) {
                    emitProtectedLogToMultiMode(captureTabId, latestLog);
                }
                if (!captureState.readyCapture && captureState.provider === 'max') {
                    const panelSparkle = firstFreshMaxPanelSparkle(captureTabId, captureState);
                    if (panelSparkle) emitProtectedLogToMultiMode(captureTabId, panelSparkle);
                }
                if (!captureState.readyCapture && captureState.provider === 'max') {
                    const reboundLog = rebindMatchingMaxSparkledLog(captureTabId, captureState);
                    if (reboundLog) emitProtectedLogToMultiMode(captureTabId, reboundLog);
                }
                const ready = captureState.readyCapture
                    || multiModeCaptures.createReadyCapture(
                        captureTabId,
                        captureState.protectedResult || {},
                    );
                sendResponse({ ok: true, ready });
                break;
            }
            case "MULTI_MODE_END_CAPTURE":
                clearMultiModePublicTimer(Number(message.tabId));
                clearMultiModeProtectedTimer(Number(message.tabId));
                sendResponse({
                    ok: multiModeCaptures.release(Number(message.tabId), message.navigationId),
                });
                break;
            case "REQUEST":
                if (!await SettingsManager.getEnabled()) {
                    sendResponse(message.body);
                    manifests.clear();
                    subtitles.clear();
                    return;
                }

                // An EME challenge is definitive protected-playback activity.
                // Mark it before the license round trip so a slow server cannot
                // briefly publish the same manifest as a public stream.
                markTabProtected(tab_id, tab_url);

                try {
                    JSON.parse(atob(message.body));
                    sendResponse(message.body);
                    return;
                } catch {
                    if (message.body) {
                        try {
                            const device_type = await SettingsManager.getSelectedDeviceType();
                            switch (device_type) {
                                case "WVD":
                                    await generateChallenge(message.body, sendResponse, tab_id);
                                    return;
                                case "REMOTE":
                                    await generateChallengeRemote(message.body, sendResponse, tab_id);
                                    return;
                            }
                        } catch (error) {
                            throw error;
                        }
                    }
                }
                break;

            case "CERTIFICATE": {
                try {
                    const certificateMessage = SignedMessage.decode(Util.b64.decode(message.body));
                    if (certificateMessage.type === SignedMessage.MessageType.SERVICE_CERTIFICATE
                        && certificateMessage.msg) {
                        sendResponse(`CERTIFICATE:${Util.b64.encode(certificateMessage.msg)}`);
                    } else {
                        sendResponse("NOT_CERTIFICATE");
                    }
                } catch {
                    sendResponse("NOT_CERTIFICATE");
                }
                return;
            }

            case "RESPONSE":
                if (!await SettingsManager.getEnabled()) {
                    sendResponse(message.body);
                    manifests.clear();
                    subtitles.clear();
                    return;
                }

                try {
                    await parseClearKey(message.body, sendResponse, tab_url, tab_id);
                    return;
                } catch (e) {
                    const device_type = await SettingsManager.getSelectedDeviceType();
                    switch (device_type) {
                        case "WVD":
                            await parseLicense(message.body, sendResponse, tab_url, tab_id);
                            break;
                        case "REMOTE":
                            await parseLicenseRemote(message.body, sendResponse, tab_url, tab_id);
                            break;
                    }
                    return;
                }
            case "GET_LOGS":
                sendResponse(logs);
                break;
            case "MAX_RESOLVE_CATALOG_URL": {
                const episodeId = String(message.episodeId || '').toLowerCase();
                let catalogUrl = /^[0-9a-f-]{36}$/.test(episodeId)
                    ? maxEpisodeMetadataLinks.get(episodeId) || ''
                    : '';
                if (!catalogUrl && episodeId) {
                    const matchingTabs = (await chrome.tabs.query({})).filter((tab) =>
                        maxWatchId(tab.url) === episodeId && maxMetadataLinks.has(tab.id)
                    );
                    const candidates = [...new Set(matchingTabs.map((tab) => maxMetadataLinks.get(tab.id)).filter(Boolean))];
                    if (candidates.length === 1) catalogUrl = candidates[0];
                }
                sendResponse({ catalogUrl });
                break;
            }
            case "MULTI_MODE_CLAIM_MAX_SPARKLE": {
                const identity = String(message.identity || '');
                const episodeUrl = String(message.episodeUrl || '');
                const claimKey = `${episodeUrl}\n${identity}`;
                const now = Date.now();
                for (const [key, claim] of maxQueueSparkleLaunchClaims) {
                    if (now - Number(claim?.claimedAtMs || 0) >= maxQueueSparkleClaimTtlMs) {
                        maxQueueSparkleLaunchClaims.delete(key);
                    }
                }
                if (!identity || !episodeUrl || maxQueueSparkleLaunchClaims.has(claimKey)) {
                    sendResponse({ claimed: false });
                    break;
                }
                maxQueueSparkleLaunchClaims.set(claimKey, {
                    navigationId: String(message.navigationId || ''),
                    claimedAtMs: now,
                });
                sendResponse({ claimed: true });
                break;
            }
            case "MULTI_MODE_RELEASE_MAX_SPARKLE": {
                const identity = String(message.identity || '');
                const episodeUrl = String(message.episodeUrl || '');
                const claimKey = `${episodeUrl}\n${identity}`;
                const claim = maxQueueSparkleLaunchClaims.get(claimKey);
                if (claim?.navigationId === String(message.navigationId || '')) {
                    maxQueueSparkleLaunchClaims.delete(claimKey);
                }
                sendResponse({ ok: true });
                break;
            }
            case "OPEN_PICKER_WVD":
                chrome.windows.create({
                    url: 'picker/wvd/filePicker.html',
                    type: 'popup',
                    width: 300,
                    height: 200,
                });
                break;
            case "OPEN_PICKER_WVD_MOBILE":
                chrome.tabs.create({
                    url: chrome.runtime.getURL("picker/wvd/filePicker.html")
                });
                break;
            case "OPEN_PICKER_REMOTE":
                chrome.windows.create({
                    url: 'picker/remote/filePicker.html',
                    type: 'popup',
                    width: 300,
                    height: 200,
                });
                break;
            case "OPEN_PICKER_REMOTE_MOBILE":
                chrome.tabs.create({
                    url: chrome.runtime.getURL("picker/remote/filePicker.html")
                });
                break;
            case "CLEAR":
                logs = [];
                maxQueueSparkleLaunchClaims.clear();
                manifests.clear();
                subtitles.clear();
                protectedPages.clear();
                protectedTabs.clear();
                providerCaptures.clear();
                activeProviderCaptureByTab.clear();
                queuedPublicManifests.forEach((timer) => clearTimeout(timer));
                queuedPublicManifests.clear();
                queuedPublicManifestTabs.clear();
                capturedPublicManifests.clear();
                jwMasterRecoveries.clear();
                amazonEpisodeIdentities.clear();
                maxDashInspections.clear();
                maxMetadataLinks.clear();
                maxEpisodeMetadataLinks.clear();
                maxEpisodeIdentities.clear();
                disneyMetadataLinks.clear();
                multiModePublicTimers.forEach((timer) => clearTimeout(timer));
                multiModePublicTimers.clear();
                multiModeProtectedTimers.forEach((timer) => clearTimeout(timer));
                multiModeProtectedTimers.clear();
                multiModeCaptures.clear();
                IconManager.setDefaultIcon();
                break;
            case "MANIFEST":
                const parsed = JSON.parse(message.body);
                const element = {
                    type: parsed.type,
                    url: parsed.url,
                    durationSeconds: parsed.durationSeconds || null,
                    psshValues: Array.isArray(parsed.psshValues) ? parsed.psshValues : [],
                    manifestBodyBase64: String(parsed.manifestBodyBase64 || ''),
                    headers: mergeCaptureHeaders(
                        requests.has(parsed.url) ? requests.get(parsed.url) : {},
                        parsed.requestHeaders && typeof parsed.requestHeaders === 'object'
                            ? parsed.requestHeaders
                            : {},
                    ),
                    captureId: providerCaptureIdForTab(tab_id),
                    tabId: tab_id,
                    capturedAtMs: Date.now(),
                    amazonEpisodeIdentity: parsed.amazonEpisodeIdentity || null,
                    maxContentPeriodId: parsed.maxContentPeriodId || null,
                    maxContentPeriodIds: Array.isArray(parsed.maxContentPeriodIds) ? parsed.maxContentPeriodIds : [],
                    maxContentDurationSeconds: parsed.maxContentDurationSeconds || null,
                    maxVideoTracks: Array.isArray(parsed.maxVideoTracks) ? parsed.maxVideoTracks : [],
                    maxAudioTracks: Array.isArray(parsed.maxAudioTracks) ? parsed.maxAudioTracks : [],
                };
                const isMaxProtected = isMaxProtectedManifest(tab_url, element.url);
                const isPlutoDash = isPlutoStitchedDashManifestUrl(element.url);
                if (isMaxProtected) {
                    markPageProtected(tab_url);
                    markMultiModeProtected(tab_id);
                    addManifest(tab_url, element);
                    Object.assign(element, await inspectMaxDashUrl(element.url) || {});
                }
                if (isPlutoDash) {
                    markPageProtected(tab_url);
                    markMultiModeProtected(tab_id);
                }
                addManifest(tab_url, element);
                if (element.captureId) recordProviderCaptureStage(tab_id, 'manifest-observed');
                await reconcileLateManifestWithProtectedLogs(tab_id, tab_url);
                if (!isMaxProtected && !isPlutoDash) {
                    queuePublicManifest(tab_url, element, tab_id);
                }
                recordMultiModeManifest(tab_id, element);
                sendResponse();
                break;
            case "DIRECT_VIDEO":
                const directVideo = JSON.parse(message.body);
                const directVideoElement = {
                    type: "DIRECT_MP4",
                    url: directVideo.url,
                    headers: requests.has(directVideo.url) ? requests.get(directVideo.url) : {},
                };
                addManifest(tab_url, directVideoElement);
                queuePublicManifest(tab_url, directVideoElement, tab_id);
                recordMultiModeManifest(tab_id, directVideoElement);
                sendResponse();
                break;
            case "SUBTITLE":
                const subtitleData = JSON.parse(message.body);
                const subtitleElement = {
                    url: subtitleData.url,
                    language: subtitleData.language || null,
                    playlist: subtitleData.playlist === true,
                    observedDirectly: subtitleData.observedDirectly === true,
                    contentIdentity: subtitleData.contentIdentity || null,
                    capturedAt: Date.now(),
                    headers: requests.has(subtitleData.url)
                        ? requests.get(subtitleData.url)
                        : (requests.has(subtitleData.sourceUrl) ? requests.get(subtitleData.sourceUrl) : []),
                };

                if (!subtitles.has(tab_url)) {
                    subtitles.set(tab_url, [subtitleElement]);
                } else {
                    let elements = subtitles.get(tab_url);
                    const existingSubtitle = elements.find(
                        e => getSubtitleIdentity(e) === getSubtitleIdentity(subtitleElement)
                    );
                    if (!existingSubtitle) {
                        elements.push(subtitleElement);
                        subtitles.set(tab_url, elements);
                    } else {
                        existingSubtitle.url = subtitleElement.url;
                        existingSubtitle.headers = subtitleElement.headers;
                        existingSubtitle.language = subtitleElement.language || existingSubtitle.language;
                        existingSubtitle.playlist ||= subtitleElement.playlist;
                        existingSubtitle.observedDirectly ||= subtitleElement.observedDirectly;
                        existingSubtitle.contentIdentity ||= subtitleElement.contentIdentity;
                        existingSubtitle.capturedAt = subtitleElement.capturedAt;
                    }
                }
                const multiModeSubtitle = multiModeCaptures.recordSubtitle(tab_id, subtitleElement);
                if (multiModeSubtitle.added && multiModeSubtitle.late) {
                    sendMultiModeEvent({
                        type: "MULTI_MODE_SUBTITLE_FOUND",
                        jobId: multiModeSubtitle.state.jobId,
                        navigationId: multiModeSubtitle.state.navigationId,
                        subtitle: subtitleElement,
                    });
                }
                sendResponse();
                break;
        }
    })();
    return true;
});

chrome.runtime.onSuspend.addListener(() => {
    IconManager.setDefaultIcon();
});

chrome.tabs.onRemoved.addListener((tabId) => {
    clearMultiModePublicTimer(tabId);
    clearMultiModeProtectedTimer(tabId);
    multiModeCaptures.release(tabId);
    protectedTabs.delete(tabId);
    activeProviderCaptureByTab.delete(tabId);
    for (const [captureId, capture] of providerCaptures) {
        if (capture.tabId === tabId) providerCaptures.delete(captureId);
    }
    amazonEpisodeIdentities.delete(tabId);
    maxMetadataLinks.delete(tabId);
    disneyMetadataLinks.delete(tabId);
});

chrome.tabs.onCreated.addListener((tab) => {
    if (!Number.isInteger(tab.id) || !Number.isInteger(tab.openerTabId)) return;
    const maxLink = maxMetadataLinks.get(tab.openerTabId);
    if (maxLink) maxMetadataLinks.set(tab.id, maxLink);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const state = multiModeCaptures.get(tabId);
    if (state && changeInfo.status === "loading") {
        const nextPageUrl = changeInfo.url || tab.url || state.pageUrl;
        if (!state.armed) {
            clearMultiModePublicTimer(tabId);
            clearMultiModeProtectedTimer(tabId);
            multiModeCaptures.arm(tabId, nextPageUrl);
        } else {
            // Max and other single-page players can update their URL after
            // the manifest/license pair arrives. Preserve that same job's
            // capture and its pending dispatch timer until Queue Mode uses it.
            state.pageUrl = String(nextPageUrl || state.pageUrl || '');
            if (state.protected && state.protectedResult && !state.readySent) {
                emitMultiModeCaptureReady(tabId);
            }
        }
    }
    if (changeInfo.status === "loading") {
        amazonEpisodeIdentities.delete(tabId);
        const nextUrl = changeInfo.url || tab.url || '';
        const maxShowUrl = canonicalMaxShowUrlForBackground(nextUrl);
        if (maxShowUrl) {
            maxMetadataLinks.set(tabId, maxShowUrl);
        } else if (!isMaxPageUrl(nextUrl)) {
            maxMetadataLinks.delete(tabId);
        }
        const disneyEntityUrl = canonicalDisneyEntityUrl(nextUrl);
        if (disneyEntityUrl) {
            disneyMetadataLinks.set(tabId, {
                detailUrl: disneyEntityUrl,
                pageIdentity: disneyPageIdentity(nextUrl),
            });
        } else if (!isDisneyPageUrl(nextUrl)
            || !disneyMetadataLinkForCapture(tabId, nextUrl)) {
            disneyMetadataLinks.delete(tabId);
        }
    }
});

chrome.runtime.onInstalled.addListener(() => {
    syncContentScriptRegistration().catch((error) => console.error("[MediaFab] Script registration failed:", error));
});

chrome.runtime.onStartup.addListener(() => {
    syncContentScriptRegistration().catch((error) => console.error("[MediaFab] Script registration failed:", error));
});

chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync" && Object.prototype.hasOwnProperty.call(changes, "enabled")) {
        syncContentScriptRegistration().catch((error) => console.error("[MediaFab] Script registration failed:", error));
    }
});

syncContentScriptRegistration().catch((error) => console.error("[MediaFab] Script registration failed:", error));
