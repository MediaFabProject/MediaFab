async function processMessage(detail) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({
            type: detail.type,
            body: detail.body,
        }, (response) => {
            if (chrome.runtime.lastError) {
                return reject(chrome.runtime.lastError);
            }
            resolve(response);
        });
    })
}

document.addEventListener('response', async (event) => {
    const { detail } = event;
    const responseData = await processMessage(detail);
    const responseEvent = new CustomEvent('responseReceived', {
        detail: detail.requestId.concat(responseData)
    });
    document.dispatchEvent(responseEvent);
});

const providerBridgeReadyEvent = 'mediafabProviderBridgeReady';
const providerBridgePingEvent = 'mediafabProviderBridgePing';
const providerBridgeRequestEvent = 'mediafabProviderBridgeRequest';
const providerBridgeResponseEvent = 'mediafabProviderBridgeResponse';

function announceProviderBridgeReady() {
    document.dispatchEvent(new CustomEvent(providerBridgeReadyEvent));
}

document.addEventListener(providerBridgePingEvent, announceProviderBridgeReady);
document.addEventListener(providerBridgeRequestEvent, async (event) => {
    let detail = null;
    try {
        detail = typeof event.detail === 'string'
            ? JSON.parse(event.detail)
            : event.detail;
    } catch {
        return;
    }
    if (!detail?.requestId || !detail.type) return;
    let body;
    let error = '';
    try {
        body = await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage({
                type: detail.type,
                body: detail.body,
                provider: detail.provider || '',
                captureId: detail.captureId || '',
            }, (response) => {
                if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
                else resolve(response);
            });
        });
    } catch (caught) {
        error = caught?.message || String(caught);
    }
    document.dispatchEvent(new CustomEvent(providerBridgeResponseEvent, {
        detail: JSON.stringify({ requestId: detail.requestId, body, error }),
    }));
});
announceProviderBridgeReady();

function findMultiModePlaybackControl() {
    const roots = [document];
    let discoveredVideo = null;
    let discoveredButton = null;
    for (let index = 0; index < roots.length; index += 1) {
        const root = roots[index];
        const video = root.querySelector?.('video');
        discoveredVideo ||= video || null;
        const button = root.querySelector?.([
            'button[aria-label*="play" i]',
            'button[aria-label*="resume" i]',
            'button[title*="play" i]',
            'button[title*="resume" i]',
            '[role="button"][aria-label*="play" i]',
            '[role="button"][aria-label*="resume" i]',
            '[data-testid*="play" i]',
            '[data-testid*="resume" i]',
        ].join(','));
        discoveredButton ||= button || null;
        root.querySelectorAll?.('*').forEach((element) => {
            if (element.shadowRoot) {
                roots.push(element.shadowRoot);
            }
        });
    }
    return { video: discoveredVideo, button: discoveredButton };
}

async function activateExactMaxQueuePlayer(targetUrl) {
    let target;
    try {
        target = new URL(String(targetUrl || ''));
    } catch {
        return { activated: false, requiresUser: false };
    }
    const targetId = target.pathname.match(/\/video\/watch\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase();
    if (!targetId) {
        return { activated: false, requiresUser: false };
    }
    const currentId = location.pathname.match(/\/video\/watch\/([0-9a-f-]{36})(?:\/|$)/i)?.[1]?.toLowerCase();
    if (!/^play\.hbomax\.com$/i.test(location.hostname) || currentId !== targetId) {
        return { activated: false, requiresUser: false };
    }
    const control = findMultiModePlaybackControl();
    if (!control.video) {
        return { activated: false, requiresUser: false };
    }
    if (!control.video.paused) {
        return { activated: true, action: 'exact-player-playing' };
    }
    try {
        // A fresh Queue worker has no page-level user gesture, so unmuted
        // play() can be rejected before Max creates its EME request. Queue
        // needs only to start this exact episode far enough for capture.
        // Successful interception can leave play() pending, so do not await it.
        control.video.muted = true;
        const playAttempt = control.video.play();
        playAttempt?.catch?.(() => {});
        return { activated: true, action: 'exact-player-muted-play-requested' };
    } catch {
        // Keep polling the exact routed player. Never click a generic Max
        // play/resume button because it can select a trailer or another item.
        return { activated: false, requiresUser: false };
    }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const playbackHosts = {
        'amazon-prime': /(^|\.)(?:primevideo\.com|amazon\.(?:ae|ca|cn|com|de|eg|es|fr|in|it|nl|pl|sa|se|sg|co\.jp|co\.uk|com\.au|com\.be|com\.br|com\.mx|com\.tr))$/i,
        crunchyroll: /(^|\.)crunchyroll\.com$/i,
        disneyplus: /(^|\.)disneyplus\.com$/i,
        max: /(^|\.)(?:hbomax\.com|max\.com)$/i,
        'pbs-kids': /(^|\.)pbskids\.org$/i,
        tubi: /(^|\.)tubitv\.com$/i,
    };
    const expectedHost = playbackHosts[message?.provider];
    if (message?.type !== 'MULTI_MODE_ACTIVATE_PLAYBACK' || !expectedHost) {
        return false;
    }
    if (!expectedHost.test(location.hostname)) {
        sendResponse({ activated: false, requiresUser: true });
        return false;
    }

    (async () => {
        if (message.provider === 'max') {
            sendResponse(await activateExactMaxQueuePlayer(message.playbackUrl));
            return;
        }
        const control = findMultiModePlaybackControl();
        if (control.video) {
            if (!control.video.paused) {
                sendResponse({ activated: true, action: 'already-playing' });
                return;
            }
            try {
                await control.video.play();
                sendResponse({ activated: true, action: 'video-play' });
                return;
            } catch {
                // The browser or provider may require a user gesture before playback.
            }
        }
        if (control.button) {
            control.button.click();
            sendResponse({ activated: true, action: 'play-control' });
            return;
        }
        sendResponse({ activated: false, requiresUser: true });
    })();
    return true;
});
