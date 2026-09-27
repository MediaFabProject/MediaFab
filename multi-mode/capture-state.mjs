const MANIFEST_PRIORITY = Object.freeze({
    HLS_MASTER: 50,
    DASH: 40,
    MSS: 40,
    DIRECT_MP4: 35,
    HLS_PLAYLIST: 20,
});

function headerNameMatches(left, right) {
    return String(left).toLowerCase() === String(right).toLowerCase();
}

export function mergeCaptureHeaders(existing = {}, incoming = {}) {
    const merged = { ...(existing || {}) };
    for (const [name, value] of Object.entries(incoming || {})) {
        const priorName = Object.keys(merged).find((candidate) => headerNameMatches(candidate, name));
        if (priorName && priorName !== name) {
            delete merged[priorName];
        }
        if (value != null && value !== '') {
            merged[name] = value;
        }
    }
    return merged;
}

export function hasUsableContentKeys(keys = []) {
    return keys.some((key) => key?.kid && key?.k);
}

export function prepareManifestForDispatch(manifest, pageUrl, latestHeaders = {}) {
    if (!manifest) {
        return null;
    }
    const prepared = {
        ...manifest,
        headers: mergeCaptureHeaders(manifest.headers, latestHeaders),
    };
    try {
        const page = new URL(pageUrl);
        const media = new URL(prepared.url);
        const isCrunchyrollWatch = /(^|\.)crunchyroll\.com$/i.test(page.hostname)
            && /\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?watch\/[^/]+/i.test(page.pathname);
        const isCrunchyrollManifest = /(^|\.)crunchyroll\.com$/i.test(media.hostname)
            && media.pathname.startsWith('/playback/');
        const hasReferer = Object.keys(prepared.headers).some((name) => headerNameMatches(name, 'referer'));
        if (isCrunchyrollWatch && isCrunchyrollManifest && !hasReferer) {
            prepared.headers.Referer = page.href;
        }
    } catch {
        // Keep the browser-observed values when either URL is malformed.
    }
    return prepared;
}

export function hasRequiredProtectedHeaders(manifest, pageUrl) {
    if (!manifest) {
        return false;
    }
    try {
        const page = new URL(pageUrl);
        const media = new URL(manifest.url);
        const isCrunchyrollWatch = /(^|\.)crunchyroll\.com$/i.test(page.hostname)
            && /\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?watch\/[^/]+/i.test(page.pathname);
        const isCrunchyrollManifest = /(^|\.)crunchyroll\.com$/i.test(media.hostname)
            && media.pathname.startsWith('/playback/');
        if (!isCrunchyrollWatch || !isCrunchyrollManifest) {
            return true;
        }
        const names = Object.keys(manifest.headers || {}).map((name) => name.toLowerCase());
        return ['authorization', 'cookie', 'referer'].every((name) => names.includes(name));
    } catch {
        return false;
    }
}

export class MultiModeCaptureOwnership {
    constructor(now = () => Date.now()) {
        this.now = now;
        this.byTabId = new Map();
    }

    register({ tabId, jobId, navigationId, pageUrl, provider = '', amazonEpisodeIdentity = null }) {
        if (!Number.isInteger(tabId) || tabId < 0) {
            throw new TypeError('A Queue Mode capture needs a browser tab ID.');
        }
        if (!jobId || !navigationId) {
            throw new TypeError('A Queue Mode capture needs job and navigation IDs.');
        }
        const state = {
            tabId,
            jobId: String(jobId),
            navigationId: String(navigationId),
            pageUrl: String(pageUrl || ''),
            provider: String(provider || ''),
            captureId: '',
            registeredAtMs: this.now(),
            armed: false,
            protected: false,
            readySent: false,
            manifests: new Map(),
            subtitles: new Map(),
            amazonEpisodeIdentity: null,
            expectedAmazonEpisodeIdentity: amazonEpisodeIdentity && typeof amazonEpisodeIdentity === 'object'
                ? { ...amazonEpisodeIdentity }
                : null,
        };
        this.byTabId.set(tabId, state);
        return state;
    }

    arm(tabId, pageUrl) {
        const state = this.get(tabId);
        if (!state) {
            return null;
        }
        state.pageUrl = String(pageUrl || state.pageUrl || '');
        state.armedAtMs = this.now();
        state.armed = true;
        state.protected = false;
        state.readySent = false;
        state.manifests.clear();
        state.subtitles.clear();
        state.amazonEpisodeIdentity = null;
        state.captureId = '';
        delete state.protectedResult;
        return state;
    }

    get(tabId) {
        return this.byTabId.get(tabId) || null;
    }

    clear() {
        this.byTabId.clear();
    }

    release(tabId, navigationId = null) {
        const state = this.get(tabId);
        if (!state || (navigationId && state.navigationId !== String(navigationId))) {
            return false;
        }
        this.byTabId.delete(tabId);
        return true;
    }

    markProtected(tabId) {
        const state = this.get(tabId);
        if (state?.armed) {
            state.protected = true;
        }
        return state?.armed ? state : null;
    }

    recordCaptureIdentity(tabId, captureId) {
        const state = this.get(tabId);
        if (!state?.armed || !captureId) return null;
        if (state.captureId && state.captureId !== String(captureId)) {
            if (state.provider !== 'max') {
                state.manifests.clear();
                state.subtitles.clear();
                state.protected = false;
                delete state.protectedResult;
                delete state.readyCapture;
                state.readySent = false;
            }
        }
        state.captureId = String(captureId);
        return state;
    }

    recordManifest(tabId, manifest) {
        const state = this.get(tabId);
        if (!state?.armed || !manifest?.url) {
            return null;
        }
        const capturedAtMs = Number(manifest.capturedAtMs || this.now());
        if (capturedAtMs < Number(state.armedAtMs || state.registeredAtMs || 0)) {
            return state;
        }
        if (state.provider !== 'max'
            && state.captureId
            && manifest.captureId
            && manifest.captureId !== state.captureId) {
            return state;
        }
        const existing = state.manifests.get(manifest.url) || {};
        state.manifests.set(manifest.url, {
            ...existing,
            ...manifest,
            headers: mergeCaptureHeaders(existing.headers, manifest.headers),
            capturedAtMs: Math.max(Number(existing.capturedAtMs || 0), capturedAtMs),
        });
        return state;
    }

    recordSubtitle(tabId, subtitle) {
        const state = this.get(tabId);
        if (!state?.armed || !subtitle?.url) {
            return { state: null, added: false, late: false };
        }
        const identity = subtitle.contentIdentity || subtitle.url;
        const added = !state.subtitles.has(identity);
        state.subtitles.set(identity, {
            ...(state.subtitles.get(identity) || {}),
            ...subtitle,
            capturedAtMs: this.now(),
        });
        return { state, added, late: state.readySent };
    }

    recordAmazonEpisodeIdentity(tabId, identity) {
        const state = this.get(tabId);
        if (!state?.armed || !identity || typeof identity !== 'object') {
            return null;
        }
        state.amazonEpisodeIdentity = {
            ...identity,
            observedAtMs: this.now(),
        };
        return state;
    }

    bestManifest(tabId, pssh = null) {
        const state = this.get(tabId);
        if (!state) {
            return null;
        }
        let candidates = [...state.manifests.values()];
        if (state.captureId && state.provider !== 'max') {
            const matchingCapture = candidates.filter((manifest) =>
                !manifest.captureId || manifest.captureId === state.captureId
            );
            if (matchingCapture.length > 0) candidates = matchingCapture;
        }
        if (pssh) {
            const psshAware = candidates.filter((manifest) =>
                Array.isArray(manifest.psshValues) && manifest.psshValues.length > 0
            );
            if (psshAware.length > 0) {
                candidates = psshAware.filter((manifest) => manifest.psshValues.includes(pssh));
                if (candidates.length === 0) return null;
            }
        }
        return candidates.sort((left, right) =>
            (MANIFEST_PRIORITY[right.type] || 0) - (MANIFEST_PRIORITY[left.type] || 0)
                || right.capturedAtMs - left.capturedAtMs
        )[0] || null;
    }

    createReadyCapture(tabId, { keys = [], pssh = null } = {}) {
        const state = this.get(tabId);
        const manifest = this.bestManifest(tabId, pssh);
        const requiresProtectedCapture = ['crunchyroll', 'max'].includes(state?.provider);
        let isAmazonPrime = false;
        try {
            isAmazonPrime = /(^|\.)(?:primevideo\.com|amazon\.)/i.test(new URL(state?.pageUrl || '').hostname);
        } catch {
            // Non-Prime captures retain their existing readiness rules.
        }
        const observedAmazonIdentity = manifest?.amazonEpisodeIdentity?.status === 'resolved'
            ? manifest.amazonEpisodeIdentity
            : (state?.amazonEpisodeIdentity?.status === 'resolved' ? state.amazonEpisodeIdentity : null);
        const expectedAmazonIdentity = state?.expectedAmazonEpisodeIdentity;
        const amazonIdentityMismatch = isAmazonPrime && observedAmazonIdentity && expectedAmazonIdentity
            && observedAmazonIdentity.detailUrl !== expectedAmazonIdentity.detailUrl;
        const resolvedAmazonIdentity = observedAmazonIdentity || expectedAmazonIdentity;
        if (!state || !manifest
            || (requiresProtectedCapture && (!state.protected || !hasUsableContentKeys(keys)))
            || (state.protected && (!hasUsableContentKeys(keys) || !hasRequiredProtectedHeaders(manifest, state.pageUrl)))
            || (isAmazonPrime && (!resolvedAmazonIdentity || amazonIdentityMismatch))) {
            return null;
        }
        state.readySent = true;
        state.readyCapture = {
            jobId: state.jobId,
            navigationId: state.navigationId,
            capture: {
                captureId: state.captureId || manifest.captureId || '',
                capturedAtMs: this.now(),
                pageUrl: state.pageUrl,
                manifest,
                keys,
                pssh,
                subtitles: [...state.subtitles.values()],
                amazonEpisodeIdentity: isAmazonPrime
                    ? resolvedAmazonIdentity
                    : (manifest.amazonEpisodeIdentity || state.amazonEpisodeIdentity),
            },
        };
        return state.readyCapture;
    }
}
