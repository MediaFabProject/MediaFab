import {
    DEFAULT_PARAMOUNTPLUS_SETTINGS,
    buildParamountPlusArguments,
    mountParamountPlusSettings,
    normalizeParamountPlusSettings,
} from './paramountplus-settings.mjs';

export const DEFAULT_HBO_MAX_SETTINGS = Object.freeze({
    ...DEFAULT_PARAMOUNTPLUS_SETTINGS,
    useUnshackle: false,
    language: 'orig,en',
});

export function normalizeHBOMaxSettings(value = {}) {
    const requested = { ...(value || {}) };
    if (!requested.language || requested.language === 'orig') requested.language = 'orig,en';
    return {
        ...normalizeParamountPlusSettings({ ...DEFAULT_HBO_MAX_SETTINGS, ...requested }),
        useUnshackle: requested.useUnshackle === true,
    };
}

export function buildHBOMaxArguments(value = {}) {
    const { useUnshackle: _useUnshackle, ...settings } = normalizeHBOMaxSettings(value);
    return buildParamountPlusArguments(settings);
}

export function isHBOMaxPage(value) {
    try {
        const url = new URL(value);
        return /(^|\.)(?:hbo)?max\.com$/i.test(url.hostname)
            && /^\/(?:show|movie|video\/watch)\/[0-9a-f-]{36}(?:\/|$)/i.test(url.pathname);
    } catch { return false; }
}

export function getHBOMaxPageTitle(value, documentTitle = '') {
    const title = String(documentTitle || '')
        .replace(/^Watch\s+/i, '')
        .replace(/\s*[|•–—-]\s*(?:HBO\s*)?Max\s*$/i, '')
        .trim();
    if (title && !/^(?:HBO\s*)?Max$/i.test(title)) return title;
    try {
        return `HBO Max ${new URL(value).pathname.split('/').filter(Boolean).at(-1) || 'Title'}`;
    } catch { return 'HBO Max'; }
}

export function mountHBOMaxSettings(container, initial, onChange, options = {}) {
    container.replaceChildren();
    let settings = normalizeHBOMaxSettings(initial);
    const common = document.createElement('div');
    container.append(common);
    mountParamountPlusSettings(common, settings, (next) => {
        settings = normalizeHBOMaxSettings({ ...settings, ...next });
        onChange(settings);
    }, options);
}
