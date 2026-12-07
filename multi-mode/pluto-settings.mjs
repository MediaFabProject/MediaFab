export function isPlutoTitlePage(value) {
    try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol)
            && /^(?:www\.)?pluto\.tv$/i.test(url.hostname)
            && (
                /^\/(?:[a-z]{2}\/)?movies\/[0-9a-f]{24}\/?$/i.test(url.pathname)
                || /^\/(?:[a-z]{2}\/)?shows\/[^/]+(?:\/season\/\d+|\/episode\/[0-9a-f]{24})?\/?$/i.test(url.pathname)
            );
    } catch { return false; }
}

export function getPlutoPageTitle(value, documentTitle = '') {
    const title = String(documentTitle || '')
        .replace(/\s+for Free Online\s*\|\s*Pluto TV\s*$/i, '')
        .replace(/\s*\|\s*Pluto TV\s*$/i, '')
        .replace(/^Watch\s+/i, '')
        .trim();
    if (title && !/^Pluto TV$/i.test(title)) return title;
    try { return `Pluto TV ${new URL(value).pathname.split('/').filter(Boolean).at(-1)}`; }
    catch { return 'Pluto TV title'; }
}

export function plutoBackendRequestFromPage(value) {
    if (!isPlutoTitlePage(value)) throw new Error('Open a Pluto TV movie, show, season, or episode page.');
    const url = new URL(value);
    // Pluto's #open fragment is browser UI state. The remote service treats it
    // as part of the title identifier and returns no titles.
    url.hash = '';
    url.search = '';
    const season = url.pathname.match(/^(\/(?:[a-z]{2}\/)?shows\/[^/]+)\/season\/(\d+)\/?$/i);
    if (!season) return { sourceUrl: url.href, metadataDetailUrl: url.href, backendArguments: [] };
    return {
        sourceUrl: new URL(`${season[1]}/`, url.origin).href,
        metadataDetailUrl: url.href,
        backendArguments: ['--wanted', `S${String(Number(season[2])).padStart(2, '0')}`],
    };
}
