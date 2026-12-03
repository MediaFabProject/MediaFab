import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const manifest = JSON.parse(read('../manifest.json'));
const background = read('../background.js');
const content = read('../content_script.js');
const providerEme = content.slice(
    content.indexOf('function createProviderEmeInterceptor'),
    content.indexOf('// MEDIAFAB_PROVIDER_EME_END'),
);
const panel = read('../panel/panel.js');
const queuePageSource = read('../multi-mode/multi-mode.js');
const cdm = read('../lib/cdm.js');
const remote = read('../lib/remote_cdm.js');
const messageProxy = read('../message_proxy.js');

test('MediaFab re-signs the browser request and strips outgoing OEMCrypto data', () => {
    assert.match(cdm, /SignedMessage\.decode\(new Uint8Array\(messageBytes\)\)/);
    assert.match(cdm, /delete signedMessage\.oemcryptoCoreMessage/);
    assert.match(cdm, /const licenseRequest = LicenseRequest\.decode\(signedMessage\.msg\)/);
    assert.match(cdm, /signedMessage\.msg = this\._rawLicenseRequest/);
    assert.match(cdm, /SignedMessage\.encode\(signedMessage\)\.finish\(\)/);
    assert.doesNotMatch(background, /createLicenseRequest\(LicenseType\.STREAMING/);
});

test('response HMAC includes OEMCrypto data before the signed license body', () => {
    const oemIndex = cdm.indexOf('hmac.update(Util.utf8.decode(signedLicense.oemcryptoCoreMessage))');
    const bodyIndex = cdm.indexOf('hmac.update(Util.utf8.decode(signedLicense.msg))');
    assert.ok(oemIndex > -1);
    assert.ok(bodyIndex > oemIndex);
});

test('service certificates cover explicit, session-message, and ArrayBuffer paths', () => {
    assert.match(content, /MediaKeys\.prototype, 'setServerCertificate'/);
    assert.match(content, /value instanceof ArrayBuffer/);
    assert.match(content, /ArrayBuffer\.isView\(value\)/);
    assert.match(content, /emitResponse\("CERTIFICATE"/);
    assert.match(content, /providerEmitAndWaitForResponse/);
    assert.match(content, /inspection\.startsWith\(prefix\)/);
    assert.match(background, /SignedMessage\.MessageType\.SERVICE_CERTIFICATE/);
    assert.match(remote, /set_service_certificate/);
});

test('the trusted browser event is stopped before the asynchronous replacement request', () => {
    const stopIndex = providerEme.indexOf('event.stopImmediatePropagation();');
    const requestIndex = providerEme.indexOf('await requestReplacement');
    assert.ok(stopIndex > -1);
    assert.ok(requestIndex > stopIndex);
    assert.match(providerEme, /removeEventListener/);
    assert.match(providerEme, /listenerMaps/);
});

test('Crunchyroll and Max use a bounded ready bridge with structured capture identity', () => {
    assert.match(content, /mediafabProviderBridgeReady/);
    assert.match(content, /mediafabProviderBridgePing/);
    assert.match(content, /waitForProviderBridge\(timeoutMs = 5000\)/);
    assert.match(content, /provider: providerName,\s*captureId: providerCaptureId/);
    assert.match(content, /detail: JSON\.stringify\(\{/);
    assert.match(messageProxy, /typeof event\.detail === 'string'/);
    assert.match(messageProxy, /detail: JSON\.stringify\(\{ requestId:/);
    assert.match(background, /function rememberProviderCapture\(tabId, frameId, message, tabUrl\)/);
    assert.match(background, /type: 'MULTI_MODE_CAPTURE_STAGE'/);
    assert.doesNotMatch(providerEme, /console\.(?:log|debug).*challenge|console\.(?:log|debug).*key/i);
});

test('Amazon Prime alone keeps its trusted event and replaces the message property', () => {
    assert.match(content, /const amazonPrimeHostPattern =/);
    assert.match(content, /const isAmazonPrimeVideoPage = amazonPrimeHostPattern\.test\(window\.location\.hostname\)/);

    const amazonBranch = content.slice(
        content.indexOf('if (isAmazonPrimeVideoPage) {'),
        content.indexOf('thisArg.dispatchEvent(new MediaKeyMessageEvent'),
    );
    assert.match(amazonBranch, /Object\.defineProperty\(event, "message"/);
    assert.match(amazonBranch, /get: \(\) => copyBytes\(challenge\)\.buffer/);
    assert.match(amazonBranch, /listener\.handleEvent\.call\(listener, event\)/);
    assert.doesNotMatch(amazonBranch, /new MediaKeyMessageEvent|stopImmediatePropagation/);
});

test('Crunchyroll covers property-assigned message handlers without enabling Amazon property mode', () => {
    assert.match(content, /const usesProviderScopedInterception = isMaxVideoPage \|\| isCrunchyrollVideoPage/);
    assert.match(content, /createProviderEmeInterceptor\(\{/);
    assert.match(providerEme, /Object\.defineProperty\(prototype, 'onmessage'/);
    const propertyMode = content.slice(
        content.indexOf('if (isAmazonPrimeVideoPage) {'),
        content.indexOf('thisArg.dispatchEvent(new MediaKeyMessageEvent'),
    );
    assert.doesNotMatch(propertyMode, /isCrunchyrollVideoPage/);
});

test('HBO Max reports one canonical public show link without changing its playback URL', () => {
    assert.match(content, /const resolveMaxMetadataLink =/);
    assert.match(content, /const observeMaxMetadataPayload =/);
    assert.match(content, /showId\|seriesId\|show_id\|series_id/);
    assert.match(content, /observeMaxMetadataPayload\(body\)/);
    assert.match(content, /observeMaxMetadataPayload\(text\)/);
    assert.match(content, /MAX_METADATA_LINK/);
    assert.match(content, /lastMaxMetadataSignature/);
    assert.match(content, /episodeIds: \[\.\.\.episodeIds\]/);
    assert.match(content, /episodeIdentities: Object\.fromEntries\(episodeIdentities\)/);
    assert.match(content, /https:\/\/www\.hbomax\.com\/\$\{match\[1\]\.toLowerCase\(\)\}/);
    assert.match(background, /case "MAX_METADATA_LINK"/);
    assert.match(background, /maxMetadataDetailUrl: maxMetadataLinkForCapture\(tab_id, tab_url\)/);
    assert.match(background, /maxEpisodeMetadataLinks\.get\(maxWatchId\(tabUrl\)\)/);
    assert.match(background, /maxEpisodeIdentity: maxEpisodeIdentityForCapture\(tab_url\)/);
    assert.match(background, /chrome\.tabs\.onCreated\.addListener/);
    assert.match(background, /else if \(!isMaxPageUrl\(nextUrl\)\)/);
    assert.match(panel, /data-max-episode-id/);
});

test('Crunchyroll keeps the exact browser-observed manifest flow used by upstream', () => {
    assert.doesNotMatch(content, /recoverCrunchyrollProgrammeInPage|crunchyrollProgrammeCandidates/);
    assert.doesNotMatch(background, /recoverCrunchyrollProgrammeManifest|filterResponseData|crunchyrollProgrammeManifestCandidate/);
    assert.doesNotMatch(content, /crunchyrollManifestBodyBase64|manifestRequestHeaders/);
    assert.match(content, /psshValues: getManifestPsshValues\((?:body|text)\)/);
    assert.match(background, /let matching = available;/);
    assert.doesNotMatch(background, /isCrunchyrollWatchManifest|crunchyrollManifestId|crunchyrollWatchId/);
});

test('Queue Mode consumes the same protected log and manifest selection as individual mode', () => {
    assert.match(background, /function emitProtectedLogToMultiMode\(tabId, log\)/);
    assert.match(background, /const protectedManifests = isCurrentMaxQueueLog/);
    assert.match(background, /: \(currentLog\.manifests \|\| \[\]\)/);
    assert.match(background, /for \(const manifest of protectedManifests\)/);
    assert.match(background, /emitMultiModeCaptureReady\(tabId, \{[\s\S]*?keys: currentLog\.keys \|\| \[\],[\s\S]*?pssh: currentLog\.pssh_data \|\| null/);
    assert.match(background, /state\.provider !== 'max' \|\| !protectedResult \|\| !dispatchMultiModeCaptureReady\(tabId\)/);
    assert.match(background, /readyCapture,[\s\S]*?recordProviderCaptureStage\(tabId, 'command-ready', null, ready\)/);
    assert.match(background, /case "MULTI_MODE_BEGIN_CAPTURE":[\s\S]*?multiModeCaptures\.arm\(captureTabId, message\.pageUrl\)/);
    assert.ok((background.match(/emitProtectedLogToMultiMode\(tab_id, log\)/g) || []).length >= 3);
    assert.match(background, /async function reconcileLateManifestWithProtectedLogs\(tabId, tabUrl\)/);
    assert.match(background, /log\.manifests = matching/);
    assert.ok((background.match(/await reconcileLateManifestWithProtectedLogs\(/g) || []).length >= 2);
    assert.match(background, /case "MULTI_MODE_GET_CAPTURE_READY"/);
    assert.match(background, /captureState\.readyCapture/);
    assert.match(background, /maxWatchId\(log\.url\) === maxWatchId\(captureState\.pageUrl\)/);
    assert.match(queuePageSource, /async function claimReadyCapture\(job, navigationId, tabId\)/);
});

test('Queue Mode preserves an armed capture across same-job player URL transitions', () => {
    assert.match(background, /if \(!state\.armed\) \{[\s\S]*?multiModeCaptures\.arm\(tabId, nextPageUrl\)/);
    assert.match(background, /else \{[\s\S]*?state\.pageUrl = String\(nextPageUrl/);
    assert.match(background, /state\.protected && state\.protectedResult && !state\.readySent/);
    assert.match(background, /emitMultiModeCaptureReady\(tabId\)/);
});

test('Disney+ reports its remembered public entity URL for metadata handoff', () => {
    assert.match(content, /const resolveDisneyMetadataLink =/);
    assert.match(content, /DISNEY_METADATA_LINK/);
    assert.match(content, /script\.textContent \|\| ''\)\.replace/);
    assert.match(content, /matchAll\(\/\\\/browse\\\/entity-/);
    assert.match(background, /case "DISNEY_METADATA_LINK"/);
    assert.match(background, /function disneyMetadataLinkForCapture\(tabId, tabUrl = ''\)/);
    assert.match(background, /disneyMetadataDetailUrl: disneyMetadataLinkForCapture\(tab_id, tab_url\)/);
    assert.match(background, /message\.provider === 'disneyplus'[\s\S]*?disneyMetadataLinks\.delete\(captureTabId\)/);
    assert.match(panel, /providerFamily\(result\?\.url\) === 'disneyplus'/);
    assert.match(panel, /captureIdentity === activeIdentity/);
    assert.match(background, /function preferredDisneyProtectedManifests/);
    assert.match(background, /return available\.filter\(isDisneyHlsMaster\)/);
});

test('protected manifests advertising a different PSSH are never paired with captured keys', () => {
    assert.match(background, /if \(matching\.length === 0\) return \[\]/);
    assert.match(background, /manifest\.psshValues\.includes\(pssh\)/);
});

test('late manifest and metadata updates replace their original protected capture card', () => {
    assert.match(panel, /entry\.dataset\.capturePssh === protectedPssh/);
    assert.match(panel, /priorCapture\?\.remove\(\)/);
    assert.match(panel, /logContainer\.dataset\.capturePssh = protectedPssh/);
});

test('interception scripts are registered only while MediaFab is enabled', () => {
    assert.ok(manifest.permissions.includes('scripting'));
    assert.deepEqual(manifest.content_scripts, []);
    assert.match(background, /chrome\.scripting\.registerContentScripts/);
    assert.match(background, /chrome\.scripting\.unregisterContentScripts/);
    assert.match(background, /await SettingsManager\.getEnabled\(\)/);
    assert.match(background, /message_proxy\.js/);
    assert.match(background, /content_script\.js/);
    assert.doesNotMatch(background, /matchOriginAsFallback|persistAcrossSessions/);
    assert.match(background, /js: \["content_script\.js"\],[\s\S]{0,100}world: "MAIN"/);
});

test('cached keys never make a fresh local or remote request return early', () => {
    const challengeRegion = background.slice(
        background.indexOf('async function generateChallenge('),
        background.indexOf('async function parseLicense('),
    );
    const remoteRegion = background.slice(
        background.indexOf('async function generateChallengeRemote('),
        background.indexOf('async function parseLicenseRemote('),
    );
    for (const region of [challengeRegion, remoteRegion]) {
        const cachedBlock = region.slice(region.indexOf('if (existingLog)'), region.indexOf('const selected_'));
        assert.doesNotMatch(cachedBlock, /return;/);
    }
});

test('cached Max keys are rebound only to the active worker manifest before Queue dispatch', () => {
    assert.match(background, /const logPredatesCurrentMaxCapture = isArmedMax/);
    assert.doesNotMatch(background, /if \(!isArmedMax\) \{[\s\S]*?state\.protectedResult/);
    assert.match(background, /selectMaxManifestForKeys\([\s\S]*?\.\.\.state\.manifests\.values\(\)/);
    assert.match(background, /tabId,[\s\S]*?captureId: state\.captureId[\s\S]*?capturedAtMs: Date\.now\(\)/);
    assert.match(background, /if \(currentManifests\.length === 0\)[\s\S]*?dispatchFirstMaxSparkledCapture\(tabId, currentLog\)/);
});

test('individual and Queue Max captures both tolerate bumper identity rotation', () => {
    assert.match(background, /function isMaxCaptureTab\(tabId\)/);
    assert.match(background, /providerCaptures\.get\(providerCaptureIdForTab\(tabId\)\)\?\.provider === 'max'/);
    assert.match(background, /const allowMaxCaptureRotation = isMaxCaptureTab\(tabId\)/);
});

test('Max Queue polling rebinds the visible cached sparkle only to a fresh matching manifest', () => {
    assert.match(background, /function rebindMatchingMaxSparkledLog\(tabId, state\)/);
    assert.match(background, /Number\(manifest\.capturedAtMs \|\| 0\) >= Number\(state\.armedAtMs/);
    assert.match(background, /selectMaxManifestForKeys\(freshManifests, log\.keys \|\| \[\]\)/);
    assert.match(background, /if \(!captureState\.readyCapture && captureState\.provider === 'max'\)/);
    assert.match(background, /emitProtectedLogToMultiMode\(captureTabId, reboundLog\)/);
});

test('Max Queue claims the first fresh panel sparkle even when its frame owner differs', () => {
    assert.match(background, /function firstFreshMaxPanelSparkle\(tabId, state\)/);
    assert.match(background, /protectedLogCapturedAtMs\(candidate\) >= armedAtMs/);
    assert.match(background, /candidate\.manifests\.some\(\(manifest\) => isMaxMediaManifestUrl\(manifest\.url\)\)/);
    assert.match(background, /const panelSparkle = firstFreshMaxPanelSparkle\(captureTabId, captureState\)/);
    assert.match(background, /if \(panelSparkle\) emitProtectedLogToMultiMode\(captureTabId, panelSparkle\)/);
});

test('ClearKey identity uses key IDs and manifest inspection accepts broader request shapes', () => {
    assert.match(background, /kids: clearkey\["keys"\]\.map\(key => key\.kid\)/);
    assert.match(content, /if \(thisArg\.readyState !== 4\)/);
    assert.doesNotMatch(content, /thisArg\.requestMethod !== "GET"/);
    assert.match(content, /const url = response\.url \|\|/);
});
