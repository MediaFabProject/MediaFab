import assert from 'node:assert/strict';
import test from 'node:test';
import { getPlutoMovieTitle, isPlutoMoviePage } from '../multi-mode/pluto-settings.mjs';

test('Pluto movie toggle only appears where normal MME handoff supports metadata', () => {
    assert.equal(isPlutoMoviePage('https://pluto.tv/us/movies/5f88acce377682001a58c3cf/#open'), true);
    assert.equal(isPlutoMoviePage('https://www.pluto.tv/movies/5f88acce377682001a58c3cf'), true);
    assert.equal(isPlutoMoviePage('https://pluto.tv/us/on-demand/series/example'), false);
    assert.equal(isPlutoMoviePage('https://example.com/us/movies/5f88acce377682001a58c3cf'), false);
    assert.equal(getPlutoMovieTitle('', 'Bad Santa for Free Online | Pluto TV'), 'Bad Santa');
});
