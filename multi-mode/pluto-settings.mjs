export function isPlutoMoviePage(value) {
    try {
        const url = new URL(value);
        return /^(?:www\.)?pluto\.tv$/i.test(url.hostname)
            && /^\/(?:[a-z]{2}\/)?movies\/[0-9a-f]{24}\/?$/i.test(url.pathname);
    } catch { return false; }
}

export function getPlutoMovieTitle(value, documentTitle = '') {
    const title = String(documentTitle || '')
        .replace(/\s+for Free Online\s*\|\s*Pluto TV\s*$/i, '')
        .replace(/\s*\|\s*Pluto TV\s*$/i, '')
        .trim();
    if (title && !/^Pluto TV$/i.test(title)) return title;
    try { return `Pluto TV movie ${new URL(value).pathname.split('/').filter(Boolean).at(-1)}`; }
    catch { return 'Pluto TV movie'; }
}
