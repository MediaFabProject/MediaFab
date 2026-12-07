import assert from 'node:assert/strict';
import test from 'node:test';
import { getPlutoPageTitle, isPlutoTitlePage, plutoBackendRequestFromPage } from '../multi-mode/pluto-settings.mjs';

test('Pluto toggle appears for on-demand movies, shows, seasons and episodes', () => {
    assert.equal(isPlutoTitlePage('https://pluto.tv/us/movies/5f88acce377682001a58c3cf/#open'), true);
    assert.equal(isPlutoTitlePage('https://www.pluto.tv/movies/5f88acce377682001a58c3cf'), true);
    assert.equal(isPlutoTitlePage('https://pluto.tv/us/shows/the-andy-griffith-show/'), true);
    assert.equal(isPlutoTitlePage('https://pluto.tv/us/shows/the-andy-griffith-show/season/2/'), true);
    assert.equal(isPlutoTitlePage('https://pluto.tv/us/shows/1550011/episode/60f5f9fe0bb675001324c3ee/'), true);
    assert.equal(isPlutoTitlePage('https://pluto.tv/us/watch/live-tv/18210/'), false);
    assert.equal(isPlutoTitlePage('https://example.com/us/movies/5f88acce377682001a58c3cf'), false);
    assert.equal(getPlutoPageTitle('', 'Watch Bad Santa for Free Online | Pluto TV'), 'Bad Santa');
    assert.deepEqual(plutoBackendRequestFromPage('https://pluto.tv/us/shows/the-andy-griffith-show/season/2/'), {
        sourceUrl: 'https://pluto.tv/us/shows/the-andy-griffith-show/',
        metadataDetailUrl: 'https://pluto.tv/us/shows/the-andy-griffith-show/season/2/',
        backendArguments: ['--wanted', 'S02'],
    });
    assert.deepEqual(plutoBackendRequestFromPage('https://pluto.tv/us/movies/64da68dea5aa6e0013b01b6f/#open'), {
        sourceUrl: 'https://pluto.tv/us/movies/64da68dea5aa6e0013b01b6f/',
        metadataDetailUrl: 'https://pluto.tv/us/movies/64da68dea5aa6e0013b01b6f/',
        backendArguments: [],
    });
});
