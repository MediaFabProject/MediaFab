import {
    DEFAULT_PARAMOUNTPLUS_SETTINGS,
    buildParamountPlusArguments,
    mountParamountPlusSettings,
    normalizeParamountPlusSettings,
} from './paramountplus-settings.mjs';

export const DEFAULT_NETFLIX_SETTINGS = Object.freeze({
    ...DEFAULT_PARAMOUNTPLUS_SETTINGS,
    language: 'orig,en',
    profile: '',
    hydrateTrack: false,
    highBitrate: false,
});

export function normalizeNetflixSettings(value = {}) {
    const requested = { ...(value || {}) };
    // Older MediaFab builds inherited Paramount+'s `orig` default. Upgrade that
    // stored value so Netflix asks for the original track and English together.
    if (!requested.language || requested.language === 'orig') requested.language = 'orig,en';
    const common = normalizeParamountPlusSettings(requested);
    return {
        ...common,
        profile: String(value?.profile || '').trim(),
        hydrateTrack: value?.hydrateTrack === true,
        highBitrate: value?.highBitrate === true,
    };
}

export function buildNetflixArguments(value = {}) {
    return buildParamountPlusArguments(normalizeNetflixSettings(value));
}

export function buildNetflixNormalArguments(value = {}, selectedEpisode = null) {
    let wanted = '';
    if (selectedEpisode) {
        const season = Number(selectedEpisode.seasonNumber);
        const episode = Number(selectedEpisode.episodeNumber);
        if (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1) {
            throw new Error('The selected Netflix episode has no valid season and episode number.');
        }
        wanted = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
    }
    return buildNetflixArguments({ ...value, wanted, latestEpisode: false });
}

export function buildNetflixServiceArguments(value = {}) {
    const settings = normalizeNetflixSettings(value);
    const args = [];
    if (settings.profile) args.push('--profile', settings.profile);
    if (settings.hydrateTrack) args.push('--hydrate-track');
    if (settings.highBitrate) args.push('--high-bitrate');
    return args;
}

export function isNetflixPage(value) {
    try {
        const url = new URL(value);
        return /(^|\.)netflix\.com$/i.test(url.hostname)
            && /^\/(?:title|watch)\/\d+(?:\/|$)/i.test(url.pathname);
    } catch { return false; }
}

export function getNetflixPageTitle(value, documentTitle = '') {
    const title = String(documentTitle || '')
        .replace(/\s*[-|–—]\s*Netflix(?: Official Site)?\s*$/i, '')
        .replace(/^Watch\s+/i, '')
        .trim();
    if (title && !/^Netflix$/i.test(title)) return title;
    try {
        return `Netflix ${new URL(value).pathname.match(/\d+/)?.[0] || 'Title'}`;
    } catch { return 'Netflix'; }
}

export function mountNetflixSettings(container, initial, onChange, options = {}) {
    container.replaceChildren();
    let settings = normalizeNetflixSettings(initial);
    const common = document.createElement('div');
    const service = document.createElement('div');
    service.className = 'paramountplus-advanced-settings';

    const profileBox = document.createElement('div');
    const profileLabel = document.createElement('label');
    profileLabel.textContent = 'Netflix H.264 profile';
    const profile = document.createElement('input');
    profile.type = 'text';
    profile.placeholder = 'Optional profile';
    profile.value = settings.profile;
    profileBox.append(profileLabel, profile);

    const checks = document.createElement('div');
    checks.className = 'check-grid paramountplus-check-grid';
    const checkbox = (label, key) => {
        const wrapper = document.createElement('label');
        wrapper.className = 'check-control';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = settings[key];
        input.addEventListener('change', () => {
            settings = normalizeNetflixSettings({ ...settings, [key]: input.checked });
            onChange(settings);
        });
        wrapper.append(input, document.createTextNode(` ${label}`));
        checks.append(wrapper);
    };
    checkbox('Hydrate selected tracks', 'hydrateTrack');
    checkbox('Prefer high-bitrate tracks', 'highBitrate');
    profile.addEventListener('input', () => {
        settings = normalizeNetflixSettings({ ...settings, profile: profile.value });
        onChange(settings);
    });
    service.append(profileBox, checks);
    container.append(common, service);
    mountParamountPlusSettings(common, settings, (next) => {
        settings = normalizeNetflixSettings({ ...settings, ...next });
        onChange(settings);
    }, options);
}
