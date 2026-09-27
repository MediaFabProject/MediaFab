import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { MultiModeCaptureOwnership } from '../multi-mode/capture-state.mjs';
import { selectMaxManifestForKeys } from '../multi-mode/max-dash.mjs';

const contentSource = readFileSync(new URL('../content_script.js', import.meta.url), 'utf8');
const interceptorSource = contentSource.slice(
    contentSource.indexOf('function createProviderEmeInterceptor'),
    contentSource.indexOf('// MEDIAFAB_PROVIDER_EME_END'),
);

function harness({ delayReplacement = false } = {}) {
    class MessageEvent {
        constructor(type, { messageType = 'license-request', message = new ArrayBuffer(0), trusted = false } = {}) {
            this.type = type;
            this.messageType = messageType;
            this.message = message;
            this.isTrusted = trusted;
            this.defaultPrevented = false;
            this.immediatePropagationStopped = false;
        }
        preventDefault() { this.defaultPrevented = true; }
        stopImmediatePropagation() { this.immediatePropagationStopped = true; }
    }
    class Session {
        constructor() {
            this.listeners = [];
            this.propertyListener = null;
        }
        addEventListener(type, listener) { this.listeners.push({ type, listener }); }
        removeEventListener(type, listener) {
            this.listeners = this.listeners.filter((entry) => entry.type !== type || entry.listener !== listener);
        }
        dispatchEvent(event) {
            for (const entry of [...this.listeners]) {
                if (entry.type !== event.type) continue;
                if (typeof entry.listener === 'function') entry.listener.call(this, event);
                else entry.listener.handleEvent.call(entry.listener, event);
                if (event.immediatePropagationStopped) return true;
            }
            if (this.propertyListener) this.propertyListener.call(this, event);
            return true;
        }
    }
    Object.defineProperty(Session.prototype, 'onmessage', {
        configurable: true,
        get() { return this.propertyListener; },
        set(value) { this.propertyListener = value; },
    });
    const context = vm.createContext({ globalThis: null, Symbol, Object, WeakMap, JSON, Error });
    context.globalThis = context;
    vm.runInContext(`${interceptorSource}\nglobalThis.createProviderEmeInterceptor = createProviderEmeInterceptor;`, context);
    const stages = [];
    const requests = [];
    let release;
    const replacementGate = delayReplacement ? new Promise((resolve) => { release = resolve; }) : null;
    const state = context.createProviderEmeInterceptor({
        MediaKeySessionClass: Session,
        MediaKeyMessageEventClass: MessageEvent,
        requestReplacement: async (payload) => {
            requests.push(JSON.parse(payload));
            if (replacementGate) await replacementGate;
            return Buffer.from([9, 8, 7]).toString('base64');
        },
        reportStage: async (stage) => { stages.push(stage); },
        getServerCertificate: () => new Uint8Array([4, 5]),
        copyBytes: (value) => new Uint8Array(value instanceof ArrayBuffer ? value.slice(0) : value),
        encodeBytes: (value) => Buffer.from(value).toString('base64'),
        decodeBytes: (value) => new Uint8Array(Buffer.from(value, 'base64')),
    });
    return { context, stages, requests, state, release, Session, MessageEvent };
}

const trustedChallenge = (MessageEvent) => new MessageEvent('message', {
    trusted: true,
    message: new Uint8Array([1, 2, 3, 4]).buffer,
});

test('provider EME wrapper stops trusted challenges synchronously and emits one replacement', async () => {
    const { stages, requests, release, Session, MessageEvent } = harness({ delayReplacement: true });
    const session = new Session();
    const received = [];
    session.addEventListener('message', (event) => received.push([...new Uint8Array(event.message)]));
    const original = trustedChallenge(MessageEvent);
    session.dispatchEvent(original);
    assert.equal(original.immediatePropagationStopped, true);
    assert.equal(original.defaultPrevented, true);
    assert.deepEqual(received, []);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(requests.length, 1);
    assert.deepEqual(received, [[9, 8, 7]]);
    assert.deepEqual(stages, ['script-ready', 'eme-message', 'challenge-replaced']);
});

test('provider EME wrapper supports object listeners, onmessage, removal, and double-install prevention', async () => {
    const first = harness();
    const { Session, MessageEvent } = first;
    const secondState = first.context.createProviderEmeInterceptor({
        MediaKeySessionClass: Session,
        MediaKeyMessageEventClass: MessageEvent,
    });
    assert.equal(secondState, first.state);

    const removedSession = new Session();
    let removedCalls = 0;
    const removed = () => { removedCalls += 1; };
    removedSession.addEventListener('message', removed);
    removedSession.removeEventListener('message', removed);
    removedSession.dispatchEvent(trustedChallenge(MessageEvent));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(removedCalls, 0);

    const objectSession = new Session();
    let objectCalls = 0;
    objectSession.addEventListener('message', { handleEvent() { objectCalls += 1; } });
    objectSession.dispatchEvent(trustedChallenge(MessageEvent));

    const propertySession = new Session();
    let propertyCalls = 0;
    propertySession.onmessage = () => { propertyCalls += 1; };
    propertySession.dispatchEvent(trustedChallenge(MessageEvent));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(objectCalls, 1);
    assert.equal(propertyCalls, 1);
    assert.equal(first.requests.length, 2);
});

test('Crunchyroll clean manifests remain exact and become protected only from captured EME keys', () => {
    const state = new MultiModeCaptureOwnership(() => 1000);
    state.register({
        tabId: 7,
        jobId: 'cr-job',
        navigationId: 'cr-nav',
        pageUrl: 'https://www.crunchyroll.com/watch/G7PU4Q194/big-fish--begonia',
        provider: 'crunchyroll',
    });
    state.arm(7);
    state.recordCaptureIdentity(7, 'capture-cr');
    const exactUrl = 'https://www.crunchyroll.com/playback/v2/manifest/G7PU4Q194/static/e00020827a00305963enus/1/clean/dash/manifest.mpd?playbackGuid=exact';
    state.recordManifest(7, {
        type: 'DASH',
        url: exactUrl,
        captureId: 'capture-cr',
        headers: { Authorization: 'Bearer private', Cookie: 'session=private', Referer: 'https://www.crunchyroll.com/watch/G7PU4Q194/big-fish--begonia' },
    });
    assert.equal(state.get(7).protected, false);
    state.markProtected(7);
    const ready = state.createReadyCapture(7, { keys: [{ kid: 'aa', k: 'bb' }] });
    assert.equal(ready.capture.manifest.url, exactUrl);
    assert.equal(ready.capture.captureId, 'capture-cr');
    assert.doesNotMatch(ready.capture.manifest.url, /\/cenc\//);
});

test('Max produces the same keyed programme selection in either arrival order', () => {
    const keys = [{ kid: 'programme-kid', k: 'key' }];
    const programme = {
        type: 'DASH',
        url: 'https://gcp.prd.media.h264.io/programme/dash.mpd',
        captureId: 'max-capture',
        maxContentPeriodId: 'programme',
        maxContentDurationSeconds: 5400,
        maxVideoTracks: [{ keyId: 'programme-kid', descriptive: false }],
        maxAudioTracks: [{ descriptive: false }],
    };
    const bumper = {
        type: 'DASH',
        url: 'https://gcp.prd.media.h264.io/bumper/dash.mpd',
        captureId: 'max-capture',
        maxContentPeriodId: 'bumper',
        maxContentDurationSeconds: 4,
        maxVideoTracks: [{ keyId: '', descriptive: false }],
    };
    assert.deepEqual(selectMaxManifestForKeys([bumper, programme], keys).map((item) => item.url), [programme.url]);

    for (const manifestFirst of [true, false]) {
        const state = new MultiModeCaptureOwnership(() => 2000);
        state.register({ tabId: 8, jobId: 'max-job', navigationId: 'max-nav', pageUrl: 'https://play.hbomax.com/video/watch/episode', provider: 'max' });
        state.arm(8);
        state.recordCaptureIdentity(8, 'max-capture');
        if (manifestFirst) state.recordManifest(8, programme);
        state.markProtected(8);
        if (!manifestFirst) assert.equal(state.createReadyCapture(8, { keys }), null);
        if (!manifestFirst) state.recordManifest(8, programme);
        const ready = state.createReadyCapture(8, { keys });
        assert.equal(ready.capture.manifest.url, programme.url);
    }
});

test('Max keeps programme manifests across bumper and player capture identity rotation', () => {
    const state = new MultiModeCaptureOwnership(() => 3000);
    state.register({
        tabId: 18,
        jobId: 'max-rotation-job',
        navigationId: 'max-rotation-nav',
        pageUrl: 'https://play.hbomax.com/video/watch/11111111-1111-1111-1111-111111111111',
        provider: 'max',
    });
    state.arm(18);
    state.recordCaptureIdentity(18, 'bumper-frame');
    state.recordManifest(18, {
        type: 'DASH',
        url: 'https://gcp.prd.media.h264.io/programme/dash.mpd',
        captureId: 'programme-frame',
        headers: { Referer: 'https://play.hbomax.com/' },
        maxContentPeriodId: 'programme',
        maxVideoTracks: [{ keyId: 'programme-kid', descriptive: false }],
        maxAudioTracks: [{ descriptive: false }],
    });
    state.recordCaptureIdentity(18, 'license-frame');
    state.markProtected(18);
    const ready = state.createReadyCapture(18, {
        keys: [{ kid: 'programme-kid', k: 'key' }],
    });
    assert.equal(ready.capture.manifest.url, 'https://gcp.prd.media.h264.io/programme/dash.mpd');
});
