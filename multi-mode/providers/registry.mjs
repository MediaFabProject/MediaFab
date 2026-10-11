import { amazonPrimeAdapter } from './amazon-prime.mjs';
import { bbcIPlayerAdapter } from './bbc-iplayer.mjs';
import { crunchyrollAdapter } from './crunchyroll.mjs';
import { disneyPlusAdapter } from './disneyplus.mjs';
import { hboMaxAdapter } from './hbo-max.mjs';
import { pbsKidsAdapter } from './pbs-kids.mjs';
import { paramountPlusAdapter } from './paramountplus.mjs';
import { netflixAdapter } from './netflix.mjs';
import { tubiAdapter } from './tubi.mjs';

const adapters = [
    amazonPrimeAdapter,
    bbcIPlayerAdapter,
    crunchyrollAdapter,
    disneyPlusAdapter,
    hboMaxAdapter,
    pbsKidsAdapter,
    netflixAdapter,
    paramountPlusAdapter,
    tubiAdapter,
];
const playbackAdapters = [amazonPrimeAdapter, crunchyrollAdapter, disneyPlusAdapter, hboMaxAdapter, pbsKidsAdapter, tubiAdapter];

export function registerProviderAdapter(adapter) {
    if (!adapter?.id || typeof adapter.matches !== 'function' || typeof adapter.discover !== 'function') {
        throw new TypeError('A provider adapter needs id, matches(), and discover().');
    }
    adapters.push(adapter);
}

export function getRegisteredProviderIds() {
    return adapters.map((adapter) => adapter.id);
}

export async function discoverProviderCatalog(url) {
    const parsed = new URL(url);
    const adapter = adapters.find((candidate) => candidate.matches(parsed));
    if (!adapter) {
        return null;
    }
    return adapter.discover(parsed);
}

export async function activateProviderPlayback(providerId, tabId, context = {}) {
    const adapter = playbackAdapters.find((candidate) => candidate.id === providerId);
    return typeof adapter?.activate === 'function' ? adapter.activate(tabId, context) : null;
}
