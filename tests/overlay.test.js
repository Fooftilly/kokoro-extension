/** What the background script keeps for the player: data, or a function that gives them. */
let waitingReading = null;
const readingFor = async ({ action }) => {
    if (action !== 'TAKE_READING') return undefined;
    return typeof waitingReading === 'function' ? waitingReading() : waitingReading;
};

// Setup global mocks
global.browser = {
    storage: {
        local: {
            get: jest.fn(() => Promise.resolve({})),
            set: jest.fn(() => Promise.resolve()),
            remove: jest.fn(() => Promise.resolve()),
        },
        sync: {
            get: jest.fn(() => Promise.resolve({
                apiUrl: 'http://localhost:8880/v1/',
                voice: 'af_sarah',
                mode: 'stream',
                normalizationOptions: {}
            }))
        },
        onChanged: { addListener: jest.fn() }
    },
    downloads: {
        download: jest.fn(() => Promise.resolve(1)),
        cancel: jest.fn(() => Promise.resolve()),
    },
    runtime: {
        sendMessage: jest.fn(message => readingFor(message)),
        onMessage: { addListener: jest.fn() }
    }
};

// Mock DOMPurify
global.window = global;
global.window.DOMPurify = {
    sanitize: jest.fn(html => html)
};
global.window.focus = jest.fn();
global.window.parent = {
    postMessage: jest.fn()
};

// Mock HTMLMediaElement methods to silence JSDOM "not implemented" errors
window.HTMLMediaElement.prototype.play = jest.fn().mockResolvedValue();
window.HTMLMediaElement.prototype.pause = jest.fn();
window.HTMLMediaElement.prototype.load = jest.fn();

// Mock AudioManager and processContent
jest.mock('../audio-manager.js', () => ({
    AUDIO_SETTINGS_KEYS: [
        'pendingVoice',
        'pendingApiUrl',
        'pendingNormalizationOptions',
        'pendingTtsBackend',
        'pendingMediaPipeVariant',
        'pendingLocalVoice',
        'pendingOnnxVoiceAsset',
    ],
    fingerprintAudioSettings: jest.fn(() => 'mock-settings-key'),
    AudioManager: jest.fn().mockImplementation(() => ({
        play: jest.fn().mockResolvedValue(),
        pause: jest.fn(),
        stop: jest.fn(),
        clear: jest.fn(),
        setVoice: jest.fn(),
        setSentences: jest.fn(),
        setApiUrl: jest.fn(),
        setNormalizationOptions: jest.fn(),
        setCustomPronunciations: jest.fn(),
        getAudio: jest.fn().mockResolvedValue('data:audio/mpeg;base64,SUQz'),
        async getPlayback(index) { return { url: await this.getAudio(index) }; },
        pinAudio: jest.fn(() => jest.fn()),
        retainWindow: jest.fn(),
        prioritizeNavigation: jest.fn(),
        prefetch: jest.fn(),
        on: jest.fn(),
        setDefaultSettings: jest.fn(),
        generation: 0,
        audioCache: new Map(),
        evictAudio: jest.fn(),
    }))
}));

const mockSentences = [
    { index: 0, text: 'Hello', html: 'Hello', blockIndex: 0,
        sourceText: 'Original 5 kg.', sourceBlockText: 'Original 5 kg. Context.' },
    { index: 1, text: 'Next sentence', html: 'Next sentence', blockIndex: 1,
        sourceText: 'Next original sentence.', sourceBlockText: 'Next original sentence.' },
];
jest.mock('../text-processor.js', () => ({
    isEnglishVoice: jest.requireActual('../text-processor.js').isEnglishVoice,
    processContent: jest.fn(() => ({
        sentences: mockSentences,
        renderData: [{ type: 'paragraph', sentences: mockSentences }]
    }))
}));

// Mock scrollIntoView
Element.prototype.scrollIntoView = jest.fn();

function installExportAudioFetchMock() {
    const { encodePcm16Wav } = require('../pcm-wav.js');
    const samples = new Float32Array(48);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i / 10) * 0.25;
    const wavBytes = encodePcm16Wav(samples, 24000);
    // One MPEG-1 Layer III frame (128 kbps / 44.1 kHz) after an empty ID3v2 tag.
    const frameLen = 417;
    const mp3Bytes = new Uint8Array(10 + frameLen);
    mp3Bytes.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
    mp3Bytes[10] = 0xFF;
    mp3Bytes[11] = 0xFB;
    mp3Bytes[12] = 0x90;
    mp3Bytes[13] = 0x00;

    global.fetch = jest.fn(async (url) => {
        const asString = String(url);
        const isMp3 = /mpeg|mp3/i.test(asString);
        const body = isMp3 ? mp3Bytes : wavBytes;
        return {
            ok: true,
            headers: {
                get: (name) => {
                    if (String(name).toLowerCase() !== 'content-type') return null;
                    return isMp3 ? 'audio/mpeg' : 'audio/wav';
                },
            },
            arrayBuffer: async () => body.buffer.slice(
                body.byteOffset, body.byteOffset + body.byteLength),
        };
    });
    if (!URL.createObjectURL || !jest.isMockFunction(URL.createObjectURL)) {
        URL.createObjectURL = jest.fn(() => 'blob:export-download');
    } else {
        URL.createObjectURL.mockReturnValue('blob:export-download');
    }
    if (!URL.revokeObjectURL || !jest.isMockFunction(URL.revokeObjectURL)) {
        URL.revokeObjectURL = jest.fn();
    }
}

/** Mock getAudio that fills audioCache so export can pin by entry identity. */
function mockCachedGetAudio(manager, url = 'data:audio/mpeg;base64,SUQz') {
    manager.audioCache = new Map();
    manager.getAudio.mockImplementation((index) => {
        const entry = { pending: false, url, promise: Promise.resolve(url) };
        manager.audioCache.set(index, entry);
        return entry.promise;
    });
}

function installDownloadChangeListeners() {
    const listeners = new Set();
    browser.downloads.onChanged = {
        addListener: jest.fn(fn => listeners.add(fn)),
        removeListener: jest.fn(fn => listeners.delete(fn)),
    };
    return listeners;
}

function postReaderSnapshot(snapshot, origin = window.location.origin) {
    window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'KOKORO_READER_RELOAD', snapshot },
        source: window.parent,
        origin,
    }));
}

let revision = 1000;

/** Give the player another text, as the reader or the page around it does. */
function reload(data = waitingReading) {
    const parameters = new URLSearchParams(window.location.search);
    if (parameters.has('waitForData')) {
        postReaderSnapshot({
            pendingReaderReloadRevision: ++revision,
            pendingReaderSessionId: parameters.get('readerSessionId'),
            ...data,
        });
        return;
    }
    waitingReading = data;
    window.dispatchEvent(new MessageEvent('message', {
        data: { action: 'RELOAD_DATA', readingId: 'next' },
    }));
}

/** Load overlay as a document-reader iframe with a chapter pending* snapshot. */
async function withDocumentReaderOverlay(revision, run, extras = {}) {
    await new Promise(resolve => setTimeout(resolve, 0));
    const previousUrl = window.location.pathname + window.location.search;
    const readerSessionId = extras.pendingReaderSessionId || 'test-reader-session';
    try {
        window.history.replaceState(
            {},
            '',
            '/overlay.html?waitForData=true&readerSessionId=' +
                encodeURIComponent(readerSessionId),
        );
        const snapshot = {
            pendingText: 'Chapter one sentence.',
            pendingContent: [{ type: 'text', content: 'Chapter one sentence.' }],
            pendingTitle: 'Chapter 1',
            pendingAutoplay: false,
            pendingTtsBackend: 'mediapipe',
            pendingReaderReloadRevision: revision,
            pendingDocumentExportAvailable: true,
            pendingReaderSessionId: readerSessionId,
            ...extras,
        };
        postReaderSnapshot(snapshot);
        await new Promise(resolve => setTimeout(resolve, 20));
        await run(readerSessionId);
    } finally {
        window.history.replaceState({}, '', previousUrl);
    }
}

function setupDOM() {
    document.body.className = '';
    document.body.innerHTML = `
        <div id="dragHandle">
            <span class="drag-grip">⋮⋮</span>
            <div class="title-stack">
                <div id="pageTitle">Kokoro TTS</div>
                <span id="backendBadge" class="backend-badge" hidden></span>
            </div>
        </div>
        <button id="moveToWindow" hidden></button>
        <button id="goToPage"></button>
        <button id="collapse" aria-label="Collapse player">–</button>
        <button id="close">×</button>
        <div id="progressBar"></div>
        <div id="timeEstimate"></div>
        <div id="loadingSpinner"></div>
        <div id="status">Ready</div>
        <div id="skipRuleNotice" hidden><span id="skipRuleText"></span><button id="skipRuleToggle"></button></div>
        <div id="text-display"></div>
        <audio id="audio"></audio>
        <button id="playPause" aria-label="Pause playback">Pause</button>
        <button id="seekBack" aria-label="Previous sentence">Prev</button>
        <button id="seekFwd" aria-label="Next sentence">Next</button>
        <input type="range" id="volumeControl" value="1" aria-label="Volume">
        <button id="retry" aria-label="Retry playback"></button>
        <div class="export-controls">
            <select id="exportScope" aria-label="Export scope">
                <option value="sentence" selected>Current sentence</option>
                <option value="article">Full article</option>
            </select>
            <button id="saveAudio" aria-label="Save audio export"></button>
            <button id="cancelExport" aria-label="Cancel audio export" hidden>Cancel</button>
        </div>
        <div id="exportProgress" hidden>
            <div id="exportProgressFill"></div>
            <span id="exportProgressLabel"></span>
        </div>
        <select id="speed" aria-label="Playback speed">
            <option value="1.0">1.0x</option>
        </select>
    `;
}

describe('overlay.js logic', () => {
    let overlayWindowListeners = [];

    beforeEach(() => {
        jest.clearAllMocks();
        browser.runtime.sendMessage = jest.fn(readingFor);
        // Prior tests may `delete browser.downloads.onChanged`; restore a
        // baseline so downloadPinnedSentence's feature-detect stays stable.
        browser.downloads.onChanged = { addListener: jest.fn() };
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(() => Promise.resolve(1));
        // Reset storage so a prior ONNX/MediaPipe mockResolvedValueOnce cannot
        // flip sessionAudioSettings and route article export through WAV merge.
        browser.storage.local.get.mockReset();
        browser.storage.local.get.mockImplementation(() => Promise.resolve({}));
        waitingReading = {
            pendingText: 'Hello world',
            pendingContent: [{ type: 'text', content: 'Hello world' }],
            pendingVoice: 'af_sarah',
            pendingApiUrl: 'http://localhost:8880/v1/',
            pendingTitle: 'Test Title',
            pendingTtsBackend: 'fastapi',
        };
        window.history.replaceState({}, '', '/overlay.html?reading=first');
        setupDOM();
        installExportAudioFetchMock();
        loadOverlay();
    });

    function loadOverlay() {
        // jest.resetModules() does not detach event handlers installed by an
        // earlier overlay.js instance. Preserve only this one's listeners so
        // RELOAD_DATA is delivered once, as it is in a real extension iframe.
        for (const { type, listener, options } of overlayWindowListeners) {
            window.removeEventListener(type, listener, options);
        }
        overlayWindowListeners = [];
        jest.resetModules();
        const addListener = window.addEventListener;
        window.addEventListener = function (type, listener, options) {
            overlayWindowListeners.push({ type, listener, options });
            return addListener.call(this, type, listener, options);
        };
        try {
            require('../overlay.js');
        } finally {
            window.addEventListener = addListener;
        }
    }

    afterAll(() => {
        for (const { type, listener, options } of overlayWindowListeners) {
            window.removeEventListener(type, listener, options);
        }
        overlayWindowListeners = [];
    });

    test('Initializes correctly', async () => {
        await new Promise(r => setTimeout(r, 100)); // Wait for async init
        const textDisplay = document.getElementById('text-display');
        expect(textDisplay.textContent).toContain('Hello');
    });

    test.each(['', '?reading=guess', '?returnedSession=guess', '?waitForData=true'])(
        'a player without a reading stays empty: %s', async (query) => {
            await new Promise(resolve => setTimeout(resolve, 0));
            window.history.replaceState({}, '', '/overlay.html' + query);
            setupDOM();
            const secret = waitingReading;
            waitingReading = null; // the background script knows no such id
            // What the reader or an earlier version may have left.
            browser.storage.local.get.mockImplementation(async (keys) => Object.fromEntries(
                Object.entries({ ...secret, autoScroll: true, highlightOnPage: true })
                    .filter(([key]) => keys.includes(key))));
            window.parent.postMessage.mockClear();
            loadOverlay();
            for (const data of ['RELOAD_DATA', { action: 'RELOAD_DATA' },
                { action: 'RELOAD_DATA', readingId: 'guess' }, 'NAV_NEXT', 'NAV_PREV']) {
                window.dispatchEvent(new MessageEvent('message', { data }));
                await new Promise(resolve => setTimeout(resolve, 0));
            }
            document.getElementById('playPause').click();
            document.getElementById('retry').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(document.getElementById('text-display').textContent).toBe('');
            expect(document.getElementById('pageTitle').textContent).toBe('Kokoro TTS');
            expect(window.parent.postMessage.mock.calls.filter(([message]) =>
                /SCROLL_TO_BLOCK|HIGHLIGHT_ON_PAGE|PROGRESS/.test(JSON.stringify(message))))
                .toEqual([]);
        });

    test('a reload with a wrong id leaves the text that the player has', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        reload(null);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(document.getElementById('pageTitle').textContent).toBe('Test Title');
        expect(document.getElementById('text-display').textContent).toContain('Hello');
    });

    test('EPUB iframe acknowledges chapter revision only after its content is rendered', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            window.parent.postMessage.mockClear();
            reload({
                pendingText: 'Fresh EPUB chapter',
                pendingContent: [{ type: 'text', content: 'Fresh EPUB chapter' }],
                pendingTitle: 'Book B',
                pendingAutoplay: false,
                pendingStartIndex: 1,
                pendingReaderReloadRevision: 42,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(document.getElementById('pageTitle').textContent).toBe('Book B');
            expect(document.getElementById('text-display').textContent).toContain('Hello');
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_RELOAD_READY' &&
                message.revision === 42)).toBe(true);
            const readyAt = window.parent.postMessage.mock.calls.findIndex(([message]) =>
                message?.type === 'KOKORO_READER_RELOAD_READY' &&
                message.revision === 42);
            expect(readyAt).toBeGreaterThanOrEqual(0);
            // No progress for this revision may precede READY (including other blocks).
            const progressBeforeReady = window.parent.postMessage.mock.calls
                .slice(0, readyAt)
                .some(([message]) =>
                    message?.type === 'KOKORO_READING_PROGRESS' &&
                    message.revision === 42);
            expect(progressBeforeReady).toBe(false);
            const progressAt = window.parent.postMessage.mock.calls.findIndex(([message]) =>
                message?.type === 'KOKORO_READING_PROGRESS' &&
                message.revision === 42 &&
                message.blockIndex === 1);
            expect(progressAt).toBeGreaterThan(readyAt);

            // Invalid revisions are never acknowledged as a successful read.
            window.parent.postMessage.mockClear();
            reload({
                pendingText: 'Another EPUB chapter',
                pendingContent: [{ type: 'text', content: 'Another EPUB chapter' }],
                pendingTitle: 'Book C',
                pendingAutoplay: false,
                pendingReaderReloadRevision: '42',
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_RELOAD_READY')).toBe(false);
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('Handles play/pause button', async () => {
        await new Promise(r => setTimeout(r, 100));
        const audio = document.getElementById('audio');
        const playPauseBtn = document.getElementById('playPause');

        // Mock audio.paused
        Object.defineProperty(audio, 'paused', { value: true, configurable: true });
        audio.play = jest.fn().mockResolvedValue();

        playPauseBtn.click();
        expect(playPauseBtn.textContent).toBe('Play');
        expect(audio.play).not.toHaveBeenCalled();
        playPauseBtn.click();
        expect(audio.play).toHaveBeenCalled();
    });

    test('native play/pause events keep playPause aria-label in sync', async () => {
        await new Promise(r => setTimeout(r, 50));
        // Start paused so navigate()/autoplay cannot pre-set Pause and mask the handler.
        reload({
            pendingText: 'Hello world',
            pendingContent: [{ type: 'text', content: 'Hello world' }],
            pendingTitle: 'Test Title',
            pendingAutoplay: false,
        });
        await new Promise(r => setTimeout(r, 0));

        const audio = document.getElementById('audio');
        const playPauseBtn = document.getElementById('playPause');
        expect(playPauseBtn.textContent).toBe('Play');
        expect(playPauseBtn.getAttribute('aria-label')).toBe('Play playback');

        Object.defineProperty(audio, 'ended', { value: false, configurable: true });
        Object.defineProperty(audio, 'currentTime', { value: 1, configurable: true });
        Object.defineProperty(audio, 'duration', { value: 10, configurable: true });

        audio.dispatchEvent(new Event('play'));
        expect(playPauseBtn.textContent).toBe('Pause');
        expect(playPauseBtn.getAttribute('aria-label')).toBe('Pause playback');

        audio.dispatchEvent(new Event('pause'));
        expect(playPauseBtn.textContent).toBe('Play');
        expect(playPauseBtn.getAttribute('aria-label')).toBe('Play playback');
    });

    test('blocked EPUB autoplay explains the required Play gesture and recovers after Play', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            const audio = document.getElementById('audio');
            const denied = Object.assign(new Error('Autoplay denied'), { name: 'NotAllowedError' });
            audio.play = jest.fn().mockRejectedValueOnce(denied).mockResolvedValue();
            reload({
                pendingText: 'Opening chapter',
                pendingContent: [{ type: 'text', content: 'Opening chapter' }],
                pendingTitle: 'EPUB chapter',
                pendingAutoplay: true,
                pendingReaderReloadRevision: 301,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(audio.play).toHaveBeenCalledTimes(1);
            expect(document.getElementById('playPause').textContent).toBe('Play');
            expect(document.getElementById('status').textContent).toBe(
                'Browser blocked autoplay. Click Play to start.');

            document.getElementById('playPause').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(audio.play).toHaveBeenCalledTimes(2);
            expect(document.getElementById('playPause').textContent).toBe('Pause');
            expect(document.getElementById('status').textContent)
                .toContain('Playing sentence');
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('EPUB autoplay disabled loads paused without attempting browser playback', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            const audio = document.getElementById('audio');
            audio.play = jest.fn().mockResolvedValue();
            reload({
                pendingText: 'Paused chapter',
                pendingContent: [{ type: 'text', content: 'Paused chapter' }],
                pendingAutoplay: false,
                pendingReaderReloadRevision: 302,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(audio.play).not.toHaveBeenCalled();
            expect(document.getElementById('playPause').textContent).toBe('Play');
            expect(document.getElementById('status').textContent)
                .not.toContain('blocked autoplay');
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('a blocked manual Play action also has a visible retry explanation', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const audio = document.getElementById('audio');
        Object.defineProperty(audio, 'paused', { configurable: true, value: true });
        audio.play = jest.fn().mockRejectedValueOnce(
            Object.assign(new Error('Browser denied play'), { name: 'NotAllowedError' }));
        document.getElementById('playPause').click(); // Pause
        document.getElementById('playPause').click(); // Play
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(document.getElementById('playPause').textContent).toBe('Play');
        expect(document.getElementById('status').textContent)
            .toBe('Browser blocked autoplay. Click Play to start.');
    });

    test('Auto-scroll toggles apply on the next sentence without recreating the player', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        window.parent.postMessage.mockClear();
        listener({ autoScroll: { oldValue: false, newValue: true } }, 'local');
        document.querySelectorAll('.sentence')[1].click();
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_SCROLL_TO_BLOCK',
            text: 'Next original sentence.',
            blockText: 'Next original sentence.',
        }, '*');

        listener({ autoScroll: { oldValue: true, newValue: false } }, 'local');
        window.parent.postMessage.mockClear();
        document.querySelectorAll('.sentence')[0].click();
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_SCROLL_TO_BLOCK')).toBe(false);
    });

    test('Highlight on page toggles independently of Auto-scroll', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        let mediaPaused = false;
        Object.defineProperty(document.getElementById('audio'), 'paused', {
            configurable: true, get: () => mediaPaused,
        });
        document.getElementById('audio').dispatchEvent(new Event('play'));
        window.parent.postMessage.mockClear();
        listener({ highlightOnPage: { oldValue: false, newValue: true } }, 'local');
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_HIGHLIGHT_ON_PAGE',
            text: 'Original 5 kg.',
            blockText: 'Original 5 kg. Context.',
        }, '*');
        window.parent.postMessage.mockClear();
        document.querySelectorAll('.sentence')[1].click();
        // Navigation clears immediately; paint waits until playback starts.
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT',
        }, '*');
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_HIGHLIGHT_ON_PAGE')).toBe(false);
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_SCROLL_TO_BLOCK')).toBe(false);
        await new Promise(resolve => setTimeout(resolve, 0));
        window.parent.postMessage.mockClear();
        mediaPaused = false;
        document.getElementById('audio').dispatchEvent(new Event('play'));
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_HIGHLIGHT_ON_PAGE',
            text: 'Next original sentence.',
            blockText: 'Next original sentence.',
        }, '*');

        listener({ highlightOnPage: { oldValue: true, newValue: false } }, 'local');
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT',
        }, '*');
    });

    test('Highlight on page does not paint while media is still paused during fetch', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        let mediaPaused = true;
        Object.defineProperty(document.getElementById('audio'), 'paused', {
            configurable: true, get: () => mediaPaused,
        });
        // isPaused false after a prior play intent, but audio has not started yet.
        document.getElementById('audio').dispatchEvent(new Event('play'));
        mediaPaused = true;
        window.parent.postMessage.mockClear();
        listener({ highlightOnPage: { oldValue: false, newValue: true } }, 'local');
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT',
        }, '*');
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_HIGHLIGHT_ON_PAGE')).toBe(false);
        window.parent.postMessage.mockClear();
        mediaPaused = false;
        document.getElementById('audio').dispatchEvent(new Event('play'));
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_HIGHLIGHT_ON_PAGE',
            text: 'Original 5 kg.',
            blockText: 'Original 5 kg. Context.',
        }, '*');
    });

    test('Highlight on page clears on pause without needing another seek', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        let mediaPaused = false;
        Object.defineProperty(document.getElementById('audio'), 'paused', {
            configurable: true, get: () => mediaPaused,
        });
        document.getElementById('audio').dispatchEvent(new Event('play'));
        listener({ highlightOnPage: { oldValue: false, newValue: true } }, 'local');
        window.parent.postMessage.mockClear();
        mediaPaused = false;
        document.getElementById('playPause').click(); // pause()
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT',
        }, '*');
        // Sentence click force-plays (product behavior) and may restore highlight;
        // prev/next while still paused must clear instead.
        window.parent.postMessage.mockClear();
        document.getElementById('seekFwd').click();
        // After pause(), isPaused stays true for seekFwd (no forcePlay).
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_HIGHLIGHT_ON_PAGE')).toBe(false);
        expect(window.parent.postMessage).toHaveBeenCalledWith({
            action: 'KOKORO_CLEAR_PAGE_HIGHLIGHT',
        }, '*');
    });

    test('a late chapter reload cannot revert a newer live Auto-scroll toggle', async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        let resolveStorage;
        browser.storage.local.get.mockImplementationOnce(() => new Promise(resolve => {
            resolveStorage = resolve;
        }));
        reload({
            pendingText: 'Delayed original article',
            pendingContent: [{ type: 'text', content: 'Delayed original article' }],
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(typeof resolveStorage).toBe('function');

        const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
        listener({ autoScroll: { oldValue: false, newValue: true } }, 'local');
        resolveStorage({ autoScroll: false });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(window.kokoroAutoScroll).toBe(true);
        window.parent.postMessage.mockClear();
        document.querySelectorAll('.sentence')[0].click();
        expect(window.parent.postMessage.mock.calls.some(([data]) =>
            data?.action === 'KOKORO_SCROLL_TO_BLOCK')).toBe(true);
    });

    test('document-reader iframe does not send origin-page auto-scroll requests', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const url = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            const listener = browser.storage.onChanged.addListener.mock.calls.at(-1)[0];
            listener({ autoScroll: { newValue: true } }, 'local');
            window.parent.postMessage.mockClear();
            document.querySelectorAll('.sentence')[0].click();
            expect(window.parent.postMessage.mock.calls.some(([data]) =>
                data?.action === 'KOKORO_SCROLL_TO_BLOCK')).toBe(false);
        } finally {
            window.history.replaceState({}, '', url);
        }
    });

    test('an obsolete storage read cannot restore a previous EPUB chapter', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        let resolveOld;
        browser.storage.local.get.mockImplementationOnce(() =>
            new Promise(resolve => { resolveOld = resolve; }));

        reload({
            pendingText: 'Stale chapter',
            pendingContent: [{ type: 'text', content: 'Stale chapter' }],
            pendingTitle: 'Chapter A',
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(typeof resolveOld).toBe('function');
        reload({
            pendingText: 'Fresh chapter',
            pendingContent: [{ type: 'text', content: 'Fresh chapter' }],
            pendingTitle: 'Chapter B',
            pendingAutoplay: false,
        });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(document.getElementById('pageTitle').textContent).toBe('Chapter B');
        const synthesisCount = manager.getAudio.mock.calls.length;
        resolveOld({});
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(document.getElementById('pageTitle').textContent).toBe('Chapter B');
        expect(manager.getAudio).toHaveBeenCalledTimes(synthesisCount);
        expect(document.getElementById('status').textContent)
            .toContain('Playing sentence');
    });

    test('download filename retains the sentence selected before asynchronous synthesis', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        let resolveAudio;
        manager.audioCache = new Map();
        manager.getAudio.mockImplementationOnce((index) => {
            const entry = { pending: true, promise: null };
            entry.promise = new Promise(resolve => { resolveAudio = resolve; });
            manager.audioCache.set(index, entry);
            return entry.promise;
        });

        document.getElementById('saveAudio').click();
        await Promise.resolve();
        expect(manager.getAudio).toHaveBeenCalledWith(
            0, expect.objectContaining({ settings: expect.any(Object) }));
        document.getElementById('seekFwd').click();
        const entry = manager.audioCache.get(0);
        if (entry) entry.pending = false;
        resolveAudio('data:audio/mpeg;base64,SUQzBAAAAAA=');
        await new Promise(resolve => setTimeout(resolve, 0));
        // Export copies bytes into a fresh blob URL for downloads.download;
        // the filename still reflects the sentence that was pinned for save.
        expect(browser.downloads.download).toHaveBeenCalledWith(expect.objectContaining({
            url: 'blob:export-download',
            filename: expect.stringMatching(/-sentence-1\.mp3$/),
        }));
    });

    test('rapid navigation does not let a stale rejection overwrite newer playback', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        let rejectOld;
        manager.getAudio.mockReset();
        manager.getAudio
            .mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }))
            .mockResolvedValueOnce('blob:fresh-selection');
        const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            document.getElementById('seekFwd').click();
            await Promise.resolve();
            document.getElementById('seekBack').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(document.getElementById('audio').getAttribute('src'))
                .toBe('blob:fresh-selection');
            rejectOld(new Error('Obsolete synth failed'));
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(document.getElementById('status').textContent)
                .toContain('Playing sentence 1/2');
            expect(document.getElementById('loadingSpinner').style.display).toBe('none');
            expect(logger).not.toHaveBeenCalledWith(
                'Playback error', expect.objectContaining({ message: 'Obsolete synth failed' }));
            expect(manager.prioritizeNavigation).toHaveBeenCalledWith(1);
            expect(manager.prioritizeNavigation).toHaveBeenCalledWith(0);
        } finally {
            logger.mockRestore();
        }
    });

    test('Retry appears for current playback failure and recovers after user action', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        const retry = document.getElementById('retry');
        const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            expect(retry.style.display).toBe('none');
            manager.getAudio.mockRejectedValueOnce(new Error('Unsupported English word'));
            document.getElementById('seekFwd').click();
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(document.getElementById('status').textContent).toMatch(/^Error playing audio/);
            expect(document.getElementById('playPause').textContent).toBe('Play');
            // Play must not resume the preceding sentence under the failed
            // sentence's highlight.
            expect(document.getElementById('audio').hasAttribute('src')).toBe(false);
            expect(retry.style.display).toBe('inline-flex');

            // Clicking the visible recovery control reinitializes the session.
            manager.getAudio.mockResolvedValueOnce('blob:recovered-after-error');
            const initialClearCount = manager.clear.mock.calls.length;
            retry.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(manager.clear.mock.calls.length).toBe(initialClearCount + 1);
            expect(document.getElementById('audio').getAttribute('src'))
                .toBe('blob:recovered-after-error');
            expect(retry.style.display).toBe('none');
        } finally {
            logger.mockRestore();
        }
    });

    describe('a clip that still arrives (#209)', () => {
        const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });
        const audio = () => document.getElementById('audio');
        const spinner = () => document.getElementById('loadingSpinner').style.display;
        let clip;

        beforeEach(async () => {
            await new Promise((resolve) => { setTimeout(resolve, 100); });
            const { AudioManager } = require('../audio-manager.js');
            const manager = AudioManager.mock.results[0].value;
            clip = { url: 'blob:arriving', times: {}, waitForRest: jest.fn() };
            clip.failed = new Promise((resolve) => { clip.fail = jest.fn(resolve); });
            clip.complete = new Promise((resolve, reject) => {
                clip.finish = resolve;
                clip.breakOff = reject;
            });
            manager.getPlayback = jest.fn(async () => clip);
            document.getElementById('seekFwd').click();
            await flush();
            expect(audio().getAttribute('src')).toBe('blob:arriving');
        });

        test('shows that it waits, and asks for the rest once speech has run out', () => {
            audio().dispatchEvent(new Event('waiting'));
            expect(spinner()).toBe('block');
            expect(clip.waitForRest).not.toHaveBeenCalled(); // nothing was heard yet
            audio().dispatchEvent(new Event('playing'));
            expect(spinner()).toBe('none');
            audio().currentTime = 2;
            audio().dispatchEvent(new Event('waiting'));
            expect(clip.waitForRest).toHaveBeenCalledTimes(1);
        });

        test('goes on at the same place in the complete clip if it cannot be played', async () => {
            audio().currentTime = 2;
            audio().dispatchEvent(new Event('error'));
            await flush();
            expect(clip.fail).toHaveBeenCalled();
            expect(spinner()).toBe('block');
            clip.finish('blob:complete');
            await flush();
            expect(audio().getAttribute('src')).toBe('blob:complete');
            expect(audio().currentTime).toBe(2);
            expect(spinner()).toBe('none');
        });

        test('does not repeat what was heard while it waited for the complete clip', async () => {
            audio().currentTime = 2;
            clip.fail(new Error('damaged'));
            await flush();
            audio().currentTime = 2.7; // what had already arrived played on
            clip.finish('blob:complete');
            await flush();
            expect(audio().currentTime).toBe(2.7);
        });

        test.each([
            ['the refused play() is reported late', false, 'NotSupportedError'],
            ['loading it aborts the earlier play() (Firefox)', false, 'AbortError'],
            ['Play is pressed before it is there', true, 'NotSupportedError'],
        ])('plays the complete clip when %s', async (_, pressPlay, name) => {
            const unsupported = Object.assign(new Error('no source'), { name });
            const playPause = document.getElementById('playPause');
            let reject;
            audio().play.mockImplementationOnce(() => new Promise((_resolve, r) => { reject = r; }));
            playPause.click();
            if (playPause.textContent === 'Play') playPause.click(); // it was playing: pause, play
            if (pressPlay) playPause.click();
            audio().dispatchEvent(new Event('error'));
            await flush();
            if (pressPlay) {
                audio().play.mockImplementationOnce(() => Promise.reject(unsupported));
                playPause.click();
                await flush();
            }
            clip.finish('blob:complete');
            await flush();
            reject(unsupported);
            await flush();
            expect(audio().getAttribute('src')).toBe('blob:complete');
            expect(playPause.textContent).toBe('Pause');
        });

        test('offers Retry if the rest never comes', async () => {
            const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
            clip.fail(new Error('lost'));
            clip.breakOff(new Error('lost'));
            await flush();
            expect(document.getElementById('status').textContent).toMatch(/^Error playing audio/);
            expect(document.getElementById('retry').style.display).toBe('inline-flex');
            logger.mockRestore();
        });

        test('a late failure does not touch the sentence that plays now', async () => {
            const old = clip;
            const { AudioManager } = require('../audio-manager.js');
            AudioManager.mock.results[0].value.getPlayback = jest.fn(async () => ({ url: 'blob:newer' }));
            document.getElementById('seekBack').click();
            await flush();
            old.fail(new Error('lost'));
            old.finish('blob:old');
            await flush();
            expect(audio().getAttribute('src')).toBe('blob:newer');
        });
    });

    test('successful navigation dismisses Retry after a failed sentence', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        const logger = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            manager.getAudio.mockRejectedValueOnce(new Error('Unsupported English word'));
            document.getElementById('seekFwd').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(document.getElementById('retry').style.display).toBe('inline-flex');

            manager.getAudio.mockResolvedValueOnce('blob:previous-good-sentence');
            document.getElementById('seekBack').click();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(document.getElementById('retry').style.display).toBe('none');
            expect(document.getElementById('audio').getAttribute('src'))
                .toBe('blob:previous-good-sentence');
        } finally {
            logger.mockRestore();
        }
    });

    test('stale success cannot replace playback after navigating back to the same index', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        let resolveOld;
        manager.getAudio.mockReset();
        manager.getAudio
            .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
            .mockResolvedValueOnce('blob:latest-request');

        const spans = document.querySelectorAll('.sentence');
        spans[0].click();
        await Promise.resolve();
        spans[0].click();
        await new Promise(resolve => setTimeout(resolve, 0));
        resolveOld('blob:stale-request');
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(document.getElementById('audio').getAttribute('src'))
            .toBe('blob:latest-request');
        expect(manager.retainWindow).toHaveBeenCalledWith(0);
    });

    test('releases source pin once download Blob owns bytes; revokes URL on complete', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        const release = jest.fn();
        manager.pinAudio.mockReturnValue(release);
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        browser.downloads.download.mockResolvedValue(17);
        URL.revokeObjectURL.mockClear();

        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        expect(manager.pinAudio).toHaveBeenCalledWith(
            0, expect.objectContaining({ settings: expect.any(Object) }));
        // Independent download Blob owns the bytes — synthesis pin drops now.
        expect(release).toHaveBeenCalledTimes(1);
        expect(listeners.size).toBe(1);
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        for (const fn of [...listeners]) fn({ id: 18, state: { current: 'complete' } });
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        for (const fn of [...listeners]) fn({ id: 17, state: { current: 'complete' } });
        expect(URL.revokeObjectURL).toHaveBeenCalled();
        expect(listeners.size).toBe(0);
        delete browser.downloads.onChanged;
    });

    test('failed browser download releases the pinned audio URL', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        const release = jest.fn();
        manager.pinAudio.mockReturnValue(release);
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        browser.downloads.download.mockRejectedValueOnce(new Error('Download rejected'));
        document.getElementById('saveAudio').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(release).toHaveBeenCalled();
        expect(listeners.size).toBe(0);
        expect(document.getElementById('status').textContent).toContain('Could not save audio');
        delete browser.downloads.onChanged;
    });

    test('local ONNX sentence downloads retain WAV format', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        mockCachedGetAudio(manager, 'blob:local-wav');
        // Document-load snapshot (not Save-time storage) selects the backend.
        reload({
            pendingText: 'Hello world',
            pendingContent: [{ type: 'text', content: 'Hello world' }],
            pendingTitle: 'Test Title',
            pendingTtsBackend: 'onnx',
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(manager.setDefaultSettings).toHaveBeenCalledWith(
            expect.objectContaining({ pendingTtsBackend: 'onnx' }));
        document.getElementById('saveAudio').click();
        await new Promise(resolve => setTimeout(resolve, 0));
        const call = browser.downloads.download.mock.calls[0][0];
        expect(call.filename.endsWith('-sentence-1.wav')).toBe(true);
    });

    test('chapter reload aborts an in-flight export session fence', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.generation = 1;
        let resolveAudio;
        manager.getAudio.mockReset();
        manager.getAudio.mockImplementation(
            () => new Promise(resolve => { resolveAudio = resolve; }));
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await Promise.resolve();
        await Promise.resolve();
        // Simulate RELOAD_DATA → initialize → clear() bumping generation.
        manager.generation = 2;
        reload();
        resolveAudio?.('blob:stale-chapter');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(document.getElementById('status').textContent)
            .toMatch(/cancel/i);
        expect(browser.downloads.download).not.toHaveBeenCalled();
    });

    test('full article export scope is offered for webpage overlays', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const select = document.getElementById('exportScope');
        const values = [...select.options].map(o => o.value);
        expect(values).toContain('sentence');
        expect(values).toContain('article');
        expect(values).not.toContain('document');
    });

    test('the audio of the server can be saved as one WAV file (#412)', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const select = document.getElementById('exportScope');
        expect([...select.options].map(o => [o.value, o.textContent])).toEqual([
            ['sentence', 'Current sentence'],
            ['article', 'Full article (MP3 files)'],
            ['article:one-file', 'Full article (one WAV)'],
        ]);
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.generation = 1;
        const release = jest.fn();
        manager.exportAudioForText = jest.fn(async () => ({ url: 'blob:pcm', entry: {}, release }));
        global.fetch = jest.fn(async () => ({
            ok: true, headers: { get: () => 'audio/pcm' },
            arrayBuffer: async () => new Int16Array([1, 2, 3]).buffer,
        }));
        manager.getAudio.mockClear();
        installDownloadChangeListeners();
        select.value = 'article:one-file';
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1, 1500);
        expect(manager.exportAudioForText).toHaveBeenCalledWith(
            expect.any(String), expect.objectContaining({ responseFormat: 'pcm' }));
        expect(manager.getAudio).not.toHaveBeenCalled();
        expect(browser.downloads.download.mock.calls[0][0].filename).toMatch(/-article\.wav$/);
        expect(release).toHaveBeenCalled();
    });

    test('every engine can save one small file, if the browser can encode it (#442)', async () => {
        const choices = () => [...document.getElementById('exportScope').options].map(o => o.textContent);
        global.AudioEncoder = class {};
        global.AudioData = class {};
        try {
            await withDocumentReaderOverlay(3, async () => {
                expect(choices()).toEqual(['Current sentence',
                    'Current chapter (MP3 files)', 'Current chapter (one WAV)', 'Current chapter (small Opus file)',
                    'Entire document (MP3 files)', 'Entire document (one WAV)', 'Entire document (small Opus file)']);
            }, { pendingTtsBackend: 'fastapi' });
            await withDocumentReaderOverlay(4, async () => {
                expect(choices()).toEqual(['Current sentence',
                    'Current chapter (WAV)', 'Current chapter (small Opus file)',
                    'Entire document (WAV)', 'Entire document (small Opus file)']);
            }, { pendingTtsBackend: 'onnx' });
        } finally {
            delete global.AudioEncoder;
            delete global.AudioData;
        }
    });

    test('document reader offers entire-document export scope', async () => {
        await withDocumentReaderOverlay(3, async () => {
            const select = document.getElementById('exportScope');
            const values = [...select.options].map(o => o.value);
            expect(values).toEqual(expect.arrayContaining([
                'sentence', 'chapter', 'document',
            ]));
            expect(select.querySelector('option[value="document"]').textContent)
                .toMatch(/Entire document/i);
        }, { pendingTtsBackend: undefined });
    });

    test('reader iframe ignores foreign origins and sessions', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState(
                {},
                '',
                '/overlay.html?waitForData=true&readerSessionId=own-session',
            );
            window.parent.postMessage.mockClear();
            const foreign = {
                pendingText: 'Foreign tab chapter',
                pendingTitle: 'Other book',
                pendingReaderReloadRevision: 7,
                pendingReaderSessionId: 'other-session',
            };
            document.getElementById('retry').click();
            postReaderSnapshot(foreign);
            postReaderSnapshot({
                ...foreign, pendingReaderSessionId: 'own-session',
            }, 'https://example.com');
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(document.getElementById('status').textContent)
                .toMatch(/Waiting for document/i);
            expect(document.getElementById('pageTitle').textContent)
                .not.toBe('Other book');
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_RELOAD_READY')).toBe(false);
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('reader iframe loads its own snapshot despite foreign flat storage', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState(
                {},
                '',
                '/overlay.html?waitForData=true&readerSessionId=own-session',
            );
            window.parent.postMessage.mockClear();
            const ownSnapshot = {
                pendingText: 'Own chapter text.',
                pendingContent: [{ type: 'text', content: 'Own chapter text.' }],
                pendingTitle: 'My book',
                pendingAutoplay: false,
                pendingTtsBackend: 'mediapipe',
                pendingReaderReloadRevision: 3,
                pendingReaderSessionId: 'own-session',
                pendingDocumentExportAvailable: true,
            };
            browser.storage.local.get.mockResolvedValueOnce({
                // Sibling tab already overwrote the shared flat keys.
                pendingText: 'Foreign tab chapter',
                pendingContent: [{ type: 'text', content: 'Foreign tab chapter' }],
                pendingTitle: 'Other book',
                pendingAutoplay: false,
                pendingReaderReloadRevision: 7,
                pendingReaderSessionId: 'other-session',
                pendingDocumentExportAvailable: true,
            });
            const { processContent } = require('../text-processor.js');
            processContent.mockClear();
            postReaderSnapshot(ownSnapshot);
            postReaderSnapshot({ ...ownSnapshot, pendingReaderReloadRevision: 2 });
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(document.getElementById('pageTitle').textContent).toBe('My book');
            // processContent is mocked globally; assert the scoped snapshot was
            // selected over the foreign flat pending* overwrite.
            expect(processContent).toHaveBeenCalledWith(
                ownSnapshot.pendingContent,
                expect.any(Intl.Segmenter),
                expect.anything(),
            );
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_RELOAD_READY' &&
                message.revision === 3 &&
                message.readerSessionId === 'own-session')).toBe(true);
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('reader image rendering keeps EPUB blob URLs and rejects script URLs', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const { processContent } = require('../text-processor.js');
        const src = 'blob:https://example.test/epub-image';
        processContent.mockReturnValueOnce({
            sentences: [],
            renderData: [
                { type: 'image', src },
                { type: 'image', src: 'javascript:invalid()' },
            ],
        });
        const originalSanitizer = window.DOMPurify;
        try {
            window.DOMPurify = require('dompurify')(window);
            await withDocumentReaderOverlay(8, async () => {
                const images = [...document.querySelectorAll('#text-display img')];
                expect(images.map(image => image.getAttribute('src'))).toEqual([src]);
            });
        } finally {
            window.DOMPurify = originalSanitizer;
        }
    });

    test.each([
        // backend, voice of MediaPipe, voice of the server, whether the text is prepared for English
        ['mediapipe', 'ff_siwis', 'af_sarah', false],
        ['mediapipe', 'bf_emma', 'ff_siwis', true],
        ['fastapi', 'ff_siwis', 'af_sarah(5)+ef_dora(3)', true],
        ['fastapi', 'af_heart', 'ef_dora(2)+af_sarah(5)', false],
        ['fastapi', 'af_heart', undefined, true],
        ['onnx', 'ff_siwis', 'ff_siwis', undefined],
    ])('the text is prepared for the voice: %s, %s, %s (#407)', async (backend, local, server, isEnglish) => {
        const { processContent } = require('../text-processor.js');
        await withDocumentReaderOverlay(10, async () => {
            expect(processContent.mock.calls.at(-1)[2].isEnglish).toBe(isEnglish);
            expect(processContent.mock.calls.at(-1)[2].voice).toBe(
                { mediapipe: local, fastapi: server, onnx: undefined }[backend]);
        }, { pendingTtsBackend: backend, pendingLocalVoice: local, pendingVoice: server });
    });

    test('a numbered list goes on after code in one of its items (#404)', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const { processContent } = require('../text-processor.js');
        const item = more => ({ type: 'list-item', listType: 'ol', depth: 0, sentences: [], ...more });
        processContent.mockReturnValueOnce({
            sentences: [],
            renderData: [item({ number: 1 }), { type: 'code', content: 'npm install', html: 'npm install' },
                item({ isContinued: true }), item({ number: 2 }), item({})],
        });
        await withDocumentReaderOverlay(9, async () => {
            const items = [...document.querySelectorAll('#text-display li')];
            expect(items.map(li => [li.getAttribute('value'), li.style.listStyleType]))
                .toEqual([['1', ''], [null, 'none'], ['2', ''], [null, '']]);
        });
    });

    test('reader hides entire-document export when the source cannot export', async () => {
        await withDocumentReaderOverlay(4, async () => {
            const select = document.getElementById('exportScope');
            const values = [...select.options].map(o => o.value);
            expect(values).toEqual(expect.arrayContaining(['sentence', 'chapter']));
            expect(values).not.toContain('document');
            expect(select.querySelector('option[value="document"]')).toBeNull();
        }, { pendingDocumentExportAvailable: false });
    });

    test('Entire document Save starts when the open chapter has no sentences', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        const { processContent } = require('../text-processor.js');
        processContent.mockClear();
        processContent.mockImplementationOnce(() => ({
            sentences: [],
            renderData: [],
        }));
        try {
            window.history.replaceState(
                {},
                '',
                '/overlay.html?waitForData=true&readerSessionId=test-reader-session',
            );
            const snapshot = {
                pendingText: '\u00a0',
                pendingContent: [{ type: 'text', content: '\u00a0' }],
                pendingTitle: 'Chapter 1',
                pendingAutoplay: false,
                pendingTtsBackend: 'mediapipe',
                pendingReaderReloadRevision: 12,
                pendingDocumentExportAvailable: true,
                pendingReaderSessionId: 'test-reader-session',
            };
            let requested = false;
            window.parent.postMessage.mockImplementation((message) => {
                if (message?.type === 'KOKORO_EXPORT_DOCUMENT_REQUEST') {
                    requested = true;
                    expect(message.revision).toBe(12);
                    queueMicrotask(() => {
                        window.dispatchEvent(new MessageEvent('message', {
                            data: {
                                type: 'KOKORO_EXPORT_DOCUMENT_RESPONSE',
                                requestId: message.requestId,
                                ok: false,
                                error: 'Document export found no readable chapter text',
                            },
                            source: window.parent,
                            origin: window.location.origin,
                        }));
                    });
                }
            });
            postReaderSnapshot(snapshot);
            await new Promise(resolve => setTimeout(resolve, 20));
            document.getElementById('exportScope').value = 'document';
            document.getElementById('saveAudio').click();
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(processContent).toHaveBeenCalledWith(
                [{ type: 'text', content: '\u00a0' }],
                expect.any(Intl.Segmenter),
                expect.anything(),
            );
            expect(requested).toBe(true);
            expect(document.getElementById('status').textContent)
                .not.toMatch(/No selected sentence/i);
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('cancel during entire-document chapter collection notifies the reader', async () => {
        await withDocumentReaderOverlay(9, async () => {
            let requestId = null;
            window.parent.postMessage.mockImplementation((message) => {
                if (message?.type === 'KOKORO_EXPORT_DOCUMENT_REQUEST') {
                    requestId = message.requestId;
                    expect(message.revision).toBe(9);
                }
            });

            document.getElementById('exportScope').value = 'document';
            document.getElementById('saveAudio').click();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(requestId).toEqual(expect.any(String));
            document.getElementById('cancelExport').click();
            await new Promise(resolve => setTimeout(resolve, 30));
            expect(window.parent.postMessage).toHaveBeenCalledWith({
                type: 'KOKORO_EXPORT_DOCUMENT_CANCEL',
                requestId,
                readerSessionId: 'test-reader-session',
            }, window.location.origin);
            expect(document.getElementById('status').textContent)
                .toMatch(/cancel/i);
        });
    });

    test('entire-document export requests chapters then downloads merged audio', async () => {
        await withDocumentReaderOverlay(8, async () => {
            const { AudioManager } = require('../audio-manager.js');
            const { processContent } = require('../text-processor.js');
            const manager = AudioManager.mock.results[0].value;
            manager.generation = 1;
            const playbackSentences = manager.sentences?.slice?.() ||
                [{ text: 'Chapter one sentence.' }];
            manager.sentences = playbackSentences.slice();
            const setSentences = jest.fn((next) => { manager.sentences = next; });
            manager.setSentences = setSentences;
            processContent.mockImplementation((blocks) => ({
                sentences: (blocks || []).map((block, index) => ({
                    index,
                    text: block.content,
                    html: block.html || block.content,
                    blockIndex: index,
                })),
                renderData: [{
                    type: 'paragraph',
                    sentences: (blocks || []).map((block, index) => ({
                        index,
                        text: block.content,
                        html: block.html || block.content,
                        blockIndex: index,
                    })),
                }],
            }));
            manager.exportAudioForText = jest.fn(async (text) => {
                const url = 'blob:doc-export-' + encodeURIComponent(text.slice(0, 12));
                return {
                    url,
                    entry: { pending: false, url, executing: true },
                    release: jest.fn(),
                };
            });
            installExportAudioFetchMock();
            const listeners = installDownloadChangeListeners();
            browser.downloads.download.mockReset();
            browser.downloads.download.mockImplementation(async () => 91);

            window.parent.postMessage.mockImplementation((message, targetOrigin) => {
                if (message?.type !== 'KOKORO_EXPORT_DOCUMENT_REQUEST') return;
                expect(targetOrigin).toBe(window.location.origin);
                queueMicrotask(() => {
                    window.dispatchEvent(new MessageEvent('message', {
                        data: {
                            type: 'KOKORO_EXPORT_DOCUMENT_RESPONSE',
                            requestId: message.requestId,
                            ok: true,
                            title: 'Sample Book.epub',
                            chapters: [
                                {
                                    href: 'c1.xhtml',
                                    label: 'One',
                                    blocks: [{
                                        type: 'text',
                                        content: 'First chapter.',
                                        html: 'First chapter.',
                                    }],
                                },
                                {
                                    href: 'c2.xhtml',
                                    label: 'Two',
                                    blocks: [{
                                        type: 'text',
                                        content: 'Second chapter.',
                                        html: 'Second chapter.',
                                    }],
                                },
                            ],
                        },
                        source: window.parent,
                        origin: window.location.origin,
                    }));
                });
            });

            document.getElementById('exportScope').value = 'document';
            document.getElementById('saveAudio').click();
            await waitForDownloadCalls(1, 1500);
            expect(window.parent.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'KOKORO_EXPORT_DOCUMENT_REQUEST',
                    revision: 8,
                    readerSessionId: 'test-reader-session',
                }),
                window.location.origin,
            );
            expect(manager.exportAudioForText.mock.calls.map(([text]) => text)).toEqual([
                'First chapter.',
                'Second chapter.',
            ]);
            expect(setSentences).not.toHaveBeenCalled();
            expect(browser.downloads.download).toHaveBeenCalledWith(
                expect.objectContaining({
                    filename: expect.stringMatching(/Sample Book_epub-document\.wav$/i),
                }),
            );
            for (const fn of [...listeners]) {
                fn({ id: 91, state: { current: 'complete' } });
            }
            await new Promise(resolve => setTimeout(resolve, 30));
            expect(document.getElementById('status').textContent)
                .toBe('Download started');
            // Playback sentence identity stays on the loaded chapter.
            expect(manager.sentences).toEqual(playbackSentences);
        });
    });

    test('document export releases Blob lease when byte read fails', async () => {
        await withDocumentReaderOverlay(11, async () => {
            const { AudioManager } = require('../audio-manager.js');
            const manager = AudioManager.mock.results[0].value;
            manager.generation = 1;
            const release = jest.fn();
            manager.exportAudioForText = jest.fn(async () => ({
                url: 'blob:doc-export-fail',
                entry: { pending: false, url: 'blob:doc-export-fail' },
                release,
            }));
            global.fetch = jest.fn(async () => {
                throw new TypeError('Failed to fetch export audio');
            });
            window.parent.postMessage.mockImplementation((message, targetOrigin) => {
                if (message?.type !== 'KOKORO_EXPORT_DOCUMENT_REQUEST') return;
                expect(targetOrigin).toBe(window.location.origin);
                queueMicrotask(() => {
                    window.dispatchEvent(new MessageEvent('message', {
                        data: {
                            type: 'KOKORO_EXPORT_DOCUMENT_RESPONSE',
                            requestId: message.requestId,
                            ok: true,
                            title: 'Fail Book.epub',
                            chapters: [{
                                href: 'c1.xhtml',
                                label: 'One',
                                blocks: [{
                                    type: 'text',
                                    content: 'Only chapter.',
                                    html: 'Only chapter.',
                                }],
                            }],
                        },
                        source: window.parent,
                        origin: window.location.origin,
                    }));
                });
            });

            document.getElementById('exportScope').value = 'document';
            document.getElementById('saveAudio').click();
            await new Promise(resolve => setTimeout(resolve, 80));
            expect(manager.exportAudioForText).toHaveBeenCalled();
            expect(release).toHaveBeenCalled();
            expect(browser.downloads.download).not.toHaveBeenCalled();
            expect(document.getElementById('status').textContent)
                .toMatch(/fail|error|fetch/i);
        });
    });

    test('cancel export aborts an in-flight multi-sentence save', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.audioCache = new Map();
        manager.evictAudio = jest.fn();
        let resolveAudio;
        manager.generation = 1;
        manager.getAudio.mockReset();
        manager.getAudio.mockImplementation((index, opts = {}) => {
            const entry = { pending: true, promise: null };
            entry.promise = new Promise((resolve, reject) => {
                resolveAudio = resolve;
                const signal = opts.signal;
                if (signal) {
                    if (signal.aborted) {
                        reject(new DOMException('Audio export cancelled', 'AbortError'));
                        return;
                    }
                    signal.addEventListener('abort', () => {
                        reject(new DOMException('Audio export cancelled', 'AbortError'));
                    }, { once: true });
                }
            });
            manager.audioCache.set(index, entry);
            return entry.promise;
        });
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(typeof resolveAudio).toBe('function');
        document.getElementById('cancelExport').click();
        // Do not resolve the hung synthesis — cancel must finish without it.
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(document.getElementById('status').textContent)
            .toMatch(/cancel/i);
        expect(browser.downloads.download).not.toHaveBeenCalled();
        expect(document.getElementById('saveAudio').disabled).toBe(false);
    });

    test('reader Close (PAUSE) aborts export without waiting on pending synthesis', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.audioCache = new Map();
        manager.evictAudio = jest.fn();
        let hungResolve;
        let fetchCount = 0;
        manager.generation = 1;
        manager.getAudio.mockReset();
        manager.getAudio.mockImplementation((index, opts = {}) => {
            fetchCount += 1;
            const entry = { pending: true, promise: null, executing: true };
            entry.promise = new Promise((resolve, reject) => {
                hungResolve = resolve;
                const signal = opts.signal;
                if (signal?.aborted) {
                    reject(new DOMException('Audio export cancelled', 'AbortError'));
                    return;
                }
                signal?.addEventListener('abort', () => {
                    reject(new DOMException('Audio export cancelled', 'AbortError'));
                }, { once: true });
            });
            manager.audioCache.set(index, entry);
            return entry.promise;
        });
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(fetchCount).toBe(1);
        window.dispatchEvent(new MessageEvent('message', {
            data: 'PAUSE_KOKORO_PLAYER',
            source: window.parent,
            origin: window.location.origin,
        }));
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(document.getElementById('status').textContent).toMatch(/cancel/i);
        expect(browser.downloads.download).not.toHaveBeenCalled();
        expect(document.getElementById('saveAudio').disabled).toBe(false);
        // Late synth must not resume the aborted export.
        hungResolve?.('blob:late-after-close');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(browser.downloads.download).not.toHaveBeenCalled();
        expect(fetchCount).toBe(1);
    });

    async function waitForDownloadCalls(minCount, timeoutMs = 500) {
        const start = Date.now();
        while (browser.downloads.download.mock.calls.length < minCount) {
            if (Date.now() - start > timeoutMs) {
                throw new Error(
                    'Timed out waiting for downloads.download ×' + minCount +
                    ' (have ' + browser.downloads.download.mock.calls.length +
                    '); status=' + document.getElementById('status').textContent);
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }

    test('cancel during pending Save As unblocks export and keeps Blob URL until terminal', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        const release = jest.fn();
        manager.pinAudio.mockReturnValue(release);
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(async () => 77);
        browser.downloads.cancel.mockClear();
        URL.revokeObjectURL.mockClear();
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        expect(document.getElementById('saveAudio').disabled).toBe(true);
        // Source pin already released; download Blob URL still leased.
        expect(release).toHaveBeenCalled();
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        document.getElementById('cancelExport').click();
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(document.getElementById('status').textContent).toMatch(/cancel/i);
        // Budget still holds the outstanding download Blob URL lease.
        expect(document.getElementById('saveAudio').disabled).toBe(true);
        expect(browser.downloads.cancel).toHaveBeenCalledWith(77);
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        for (const fn of [...listeners]) {
            fn({ id: 77, state: { current: 'complete' } });
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(URL.revokeObjectURL).toHaveBeenCalled();
        expect(document.getElementById('saveAudio').disabled).toBe(false);
        delete browser.downloads.onChanged;
    });

    test('repeated cancel/restart cannot accumulate outstanding download Blob URLs', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        let downloadSeq = 0;
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(async () => {
            downloadSeq += 1;
            return 500 + downloadSeq;
        });
        browser.downloads.cancel.mockClear();
        URL.createObjectURL.mockClear();
        URL.revokeObjectURL.mockClear();

        // First export accepts a download that never reaches terminal.
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        document.getElementById('cancelExport').click();
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(document.getElementById('status').textContent).toMatch(/cancel/i);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        // Save stays blocked while the outstanding lease occupies the budget.
        expect(document.getElementById('saveAudio').disabled).toBe(true);

        // Further cancel/restart attempts must not allocate more Blob URLs.
        // Save is disabled while the budget is exhausted; also exercise the
        // handler guard if a click is delivered anyway.
        for (let i = 0; i < 4; i++) {
            document.getElementById('saveAudio').disabled = false;
            document.getElementById('saveAudio').click();
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(browser.downloads.download).toHaveBeenCalledTimes(1);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
        expect(document.getElementById('status').textContent)
            .toMatch(/still finishing|try again/i);
        expect(document.getElementById('saveAudio').disabled).toBe(true);

        // Delayed Save As terminal frees the budget for a new export.
        for (const fn of [...listeners]) {
            fn({ id: 501, state: { current: 'complete' } });
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(document.getElementById('saveAudio').disabled).toBe(false);

        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(2);
        expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
        for (const fn of [...listeners]) {
            fn({ id: 502, state: { current: 'complete' } });
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
        delete browser.downloads.onChanged;
    });

    test('export download awaits complete; interrupted part stops remaining parts', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        let downloadSeq = 0;
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(async () => {
            downloadSeq += 1;
            return 100 + downloadSeq;
        });
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        expect(document.getElementById('saveAudio').disabled).toBe(true);
        // Interrupt the first accepted part — export must not start part 2.
        for (const fn of [...listeners]) {
            fn({ id: 101, state: { current: 'interrupted' } });
        }
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(browser.downloads.download).toHaveBeenCalledTimes(1);
        expect(document.getElementById('status').textContent)
            .toMatch(/interrupt|Could not save audio/i);
        expect(document.getElementById('saveAudio').disabled).toBe(false);
        delete browser.downloads.onChanged;
    });

    test('export download waits for delayed complete before next part', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        mockCachedGetAudio(manager);
        const listeners = installDownloadChangeListeners();
        let downloadSeq = 0;
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(async () => {
            downloadSeq += 1;
            return 200 + downloadSeq;
        });
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        // Part 2 must not start until part 1 reports complete.
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(browser.downloads.download).toHaveBeenCalledTimes(1);
        for (const fn of [...listeners]) {
            fn({ id: 201, state: { current: 'complete' } });
        }
        await waitForDownloadCalls(2);
        for (const fn of [...listeners]) {
            fn({ id: 202, state: { current: 'complete' } });
        }
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(document.getElementById('saveAudio').disabled).toBe(false);
        // Many files go into one folder, without a Save As window for each.
        const requests = browser.downloads.download.mock.calls.map(([r]) => r);
        expect(requests.map(r => r.saveAs)).toEqual([false, false]);
        const [folder, name] = requests[0].filename.split('/');
        expect(name).toMatch(/-article-part-01-of-02\.mp3$/);
        expect(requests[1].filename.startsWith(folder + '/')).toBe(true);
        expect(document.getElementById('status').textContent)
            .toBe('2 files are in your downloads, in the folder ' + folder);
        delete browser.downloads.onChanged;
    });

    test('an export cancelled after the first file says where that file is', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        mockCachedGetAudio(AudioManager.mock.results[0].value);
        const listeners = installDownloadChangeListeners();
        let downloadId = 300;
        browser.downloads.download.mockReset();
        browser.downloads.download.mockImplementation(async () => ++downloadId);
        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await waitForDownloadCalls(1);
        for (const fn of [...listeners]) fn({ id: 301, state: { current: 'complete' } });
        await waitForDownloadCalls(2);
        document.getElementById('cancelExport').click();
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(document.getElementById('status').textContent)
            .toMatch(/^Export cancelled\. 1 file is in your downloads, in the folder .+-article-/);
        for (const fn of [...listeners]) fn({ id: 302, state: { current: 'interrupted' } });
        delete browser.downloads.onChanged;
    });

    describe('in a Firefox webpage, which has no downloads API', () => {
        let downloads;
        let sent;
        let answer;
        const status = () => document.getElementById('status').textContent;
        const settle = () => new Promise(resolve => setTimeout(resolve, 40));
        const save = async (scope) => {
            document.getElementById('exportScope').value = scope;
            document.getElementById('saveAudio').click();
            await settle();
        };

        beforeEach(async () => {
            await new Promise(resolve => setTimeout(resolve, 100));
            const { AudioManager } = require('../audio-manager.js');
            mockCachedGetAudio(AudioManager.mock.results[0].value);
            ({ downloads } = browser);
            delete browser.downloads;
            sent = [];
            answer = async () => ({ state: 'complete' });
            browser.runtime.sendMessage = jest.fn((message) => {
                sent.push(message);
                return message.action === 'SAVE_FILE' ? answer() : Promise.resolve();
            });
            // randomUUID() is missing in a page without HTTPS.
            const { webcrypto } = require('node:crypto');
            Object.defineProperty(globalThis, 'crypto', {
                value: { getRandomValues: array => webcrypto.getRandomValues(array) }, configurable: true,
            });
        });
        afterEach(() => { browser.downloads = downloads; });

        test('the background script saves the files', async () => {
            await save('article');
            expect(sent.map(({ action, saveAs }) => [action, saveAs]))
                .toEqual([['SAVE_FILE', false], ['SAVE_FILE', false]]);
            expect(sent[0].blob).toBeInstanceOf(Blob);
            expect(sent[1].id).not.toBe(sent[0].id);
            expect(sent[0].filename).toMatch(/^Test Title-article-[\d-]+\/Test Title-article-part-01-of-02\.mp3$/);
            expect(status()).toMatch(/^2 files are in your downloads/);
        });

        test('a refused file ends the export with the reason', async () => {
            answer = async () => ({ state: 'interrupted', error: 'Disk full' });
            await save('article');
            expect(sent).toHaveLength(1);
            expect(status()).toBe('Could not save audio: Disk full');
        });

        test('cancelling reaches the background script', async () => {
            let end;
            answer = () => new Promise((resolve) => { end = resolve; });
            await save('sentence');
            expect(sent[0].saveAs).toBe(true);
            document.getElementById('cancelExport').click();
            await settle();
            expect(sent[1]).toEqual({ action: 'CANCEL_SAVE_FILE', id: sent[0].id });
            expect(status()).toBe('Export cancelled');
            // No second export while the browser may still read the first file.
            expect(document.getElementById('saveAudio').disabled).toBe(true);
            end({ state: 'interrupted' });
            await settle();
            expect(document.getElementById('saveAudio').disabled).toBe(false);
        });
    });

    test('cancel completes while synthesis promise stays unresolved', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.audioCache = new Map();
        manager.evictAudio = jest.fn((index, entry) => {
            if (manager.audioCache.get(index) === entry) {
                entry.evicted = true;
                manager.audioCache.delete(index);
            }
        });
        // Export a non-current sentence so cancel may evict synthesis.
        document.querySelectorAll('.sentence')[1].click();
        await Promise.resolve();

        let hungResolve;
        manager.generation = 1;
        manager.getAudio.mockReset();
        manager.getAudio.mockImplementation((index, opts = {}) => {
            const entry = { pending: true, promise: null, executing: true };
            entry.promise = new Promise((resolve, reject) => {
                hungResolve = resolve;
                const signal = opts.signal;
                if (signal?.aborted) {
                    reject(new DOMException('Audio export cancelled', 'AbortError'));
                    return;
                }
                signal?.addEventListener('abort', () => {
                    reject(new DOMException('Audio export cancelled', 'AbortError'));
                }, { once: true });
            });
            manager.audioCache.set(index, entry);
            return entry.promise;
        });

        document.getElementById('exportScope').value = 'sentence';
        // currentIndex is 1 after click
        document.getElementById('saveAudio').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(typeof hungResolve).toBe('function');
        document.getElementById('cancelExport').click();
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(document.getElementById('status').textContent).toMatch(/cancel/i);
        expect(browser.downloads.download).not.toHaveBeenCalled();
        expect(document.getElementById('saveAudio').disabled).toBe(false);
        // Hung promise intentionally never resolved.
    });

    test('obsolete export cleanup does not evict a newer generation entry', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results[0].value;
        manager.audioCache = new Map();
        manager.evictAudio = jest.fn((index, entry) => {
            if (manager.audioCache.get(index) === entry) {
                manager.audioCache.delete(index);
            }
        });
        // Play sentence 1 so export index 0 is non-current (cancel allowed).
        document.querySelectorAll('.sentence')[1].click();
        await Promise.resolve();

        let rejectOld;
        const oldEntry = { pending: true, promise: null };
        oldEntry.promise = new Promise((_, reject) => { rejectOld = reject; });
        manager.generation = 1;
        manager.getAudio.mockReset();
        manager.getAudio.mockImplementation((index) => {
            if (!manager.audioCache.has(index)) {
                manager.audioCache.set(index, oldEntry);
            }
            return manager.audioCache.get(index).promise;
        });

        document.getElementById('exportScope').value = 'article';
        document.getElementById('saveAudio').click();
        await Promise.resolve();
        await Promise.resolve();
        expect(manager.audioCache.get(0)).toBe(oldEntry);

        // Replacement document: bump generation and prefetch the same index.
        manager.generation = 2;
        const newEntry = {
            pending: true,
            promise: Promise.resolve('blob:new-prefetch'),
        };
        manager.audioCache.set(0, newEntry);
        rejectOld(new DOMException('stale export', 'AbortError'));
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(manager.audioCache.get(0)).toBe(newEntry);
        expect(manager.evictAudio).not.toHaveBeenCalledWith(0, newEntry);
        expect(document.getElementById('status').textContent)
            .toMatch(/cancel/i);
    });

    test('Handles navigation calls correctly', async () => {
        await new Promise(r => setTimeout(r, 100));
        const seekFwdBtn = document.getElementById('seekFwd');
        seekFwdBtn.click();

        expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });

    test('Current chapter export skips other chapters of the same file (#267)', async () => {
        await withDocumentReaderOverlay(6, async () => {
            const { AudioManager } = require('../audio-manager.js');
            const manager = AudioManager.mock.results[0].value;
            manager.getAudio.mockClear();
            document.getElementById('exportScope').value = 'chapter';
            document.getElementById('saveAudio').click();
            await new Promise(resolve => setTimeout(resolve, 20));
            expect(manager.getAudio.mock.calls.map(([index]) => index)).toEqual([1]);
        }, { pendingStartIndex: 1, pendingChapterStarts: [1] });
    });

    test('Collapse posts SET_COLLAPSED without closing; expand toggles label', async () => {
        await new Promise(r => setTimeout(r, 100));
        const collapseBtn = document.getElementById('collapse');
        window.parent.postMessage.mockClear();

        collapseBtn.click();
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_SET_COLLAPSED', collapsed: true },
            '*'
        );
        expect(window.parent.postMessage).not.toHaveBeenCalledWith('CLOSE_KOKORO_PLAYER', '*');

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: true, draggable: true }
        }));
        expect(document.body.classList.contains('collapsed')).toBe(true);
        expect(collapseBtn.getAttribute('aria-label')).toBe('Expand player');

        window.parent.postMessage.mockClear();
        collapseBtn.click();
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_SET_COLLAPSED', collapsed: false },
            '*'
        );
    });

    test('Drag handle captures pointer and forwards move/end (touch/pen style)', async () => {
        await new Promise(r => setTimeout(r, 100));
        const dragHandle = document.getElementById('dragHandle');
        dragHandle.setPointerCapture = jest.fn();
        dragHandle.releasePointerCapture = jest.fn();

        // Host must opt in before floating chrome is interactive
        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: false, draggable: true }
        }));
        window.parent.postMessage.mockClear();

        const firePointer = (type, el, props) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
                pointerId: { value: props.pointerId ?? 7 },
                pointerType: { value: props.pointerType ?? 'touch' },
                button: { value: props.button ?? 0 },
                clientX: { value: props.clientX ?? 0 },
                clientY: { value: props.clientY ?? 0 },
                screenX: { value: props.screenX ?? 0 },
                screenY: { value: props.screenY ?? 0 },
                target: { value: el },
            });
            el.dispatchEvent(event);
            return event;
        };

        firePointer('pointerdown', dragHandle, {
            pointerType: 'touch',
            screenX: 900,
            screenY: 80,
            clientX: 40,
            clientY: 20
        });
        expect(dragHandle.setPointerCapture).toHaveBeenCalledWith(7);
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_DRAG_START' },
            '*'
        );

        window.parent.postMessage.mockClear();
        firePointer('pointermove', dragHandle, {
            pointerType: 'touch',
            screenX: 860,
            screenY: 100,
            clientX: 20,
            clientY: 40
        });
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_DRAG_MOVE', dx: -40, dy: 20 },
            '*'
        );

        window.parent.postMessage.mockClear();
        firePointer('pointerup', dragHandle, {
            pointerType: 'touch',
            screenX: 860,
            screenY: 100
        });
        expect(dragHandle.releasePointerCapture).toHaveBeenCalledWith(7);
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_DRAG_END' },
            '*'
        );
    });

    test('Drag handle posts DRAG_START only when host supports floating chrome', async () => {
        await new Promise(r => setTimeout(r, 100));
        const dragHandle = document.getElementById('dragHandle');
        dragHandle.setPointerCapture = jest.fn();
        dragHandle.releasePointerCapture = jest.fn();
        window.parent.postMessage.mockClear();

        const firePointerDown = (el, clientX, clientY) => {
            const event = new Event('pointerdown', { bubbles: true, cancelable: true });
            Object.defineProperties(event, {
                pointerId: { value: 1 },
                clientX: { value: clientX },
                clientY: { value: clientY },
                screenX: { value: clientX },
                screenY: { value: clientY },
                button: { value: 0 },
                target: { value: el },
            });
            el.dispatchEvent(event);
        };

        // No host state yet (EPUB reader path) — drag must not start
        firePointerDown(dragHandle, 40, 50);
        expect(window.parent.postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ action: 'KOKORO_DRAG_START' }),
            '*'
        );

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: false, draggable: true }
        }));
        expect(document.body.classList.contains('has-host-overlay-state')).toBe(true);

        window.parent.postMessage.mockClear();
        firePointerDown(dragHandle, 40, 50);
        expect(window.parent.postMessage).toHaveBeenCalledWith(
            { action: 'KOKORO_DRAG_START' },
            '*'
        );

        window.parent.postMessage.mockClear();
        firePointerDown(document.getElementById('close'), 10, 10);
        expect(window.parent.postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ action: 'KOKORO_DRAG_START' }),
            '*'
        );

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'full', collapsed: false, draggable: false }
        }));
        window.parent.postMessage.mockClear();
        firePointerDown(dragHandle, 40, 50);
        expect(window.parent.postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ action: 'KOKORO_DRAG_START' }),
            '*'
        );
    });

    test('Collapse chrome is gated until host overlay state arrives', async () => {
        await new Promise(r => setTimeout(r, 100));
        expect(document.body.classList.contains('has-host-overlay-state')).toBe(false);

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: false, draggable: true }
        }));
        expect(document.body.classList.contains('has-host-overlay-state')).toBe(true);
    });

    test('Collapse chrome does not pause or recreate audio', async () => {
        await new Promise(r => setTimeout(r, 100));
        const audio = document.getElementById('audio');
        audio.pause = jest.fn();
        Object.defineProperty(audio, 'paused', { value: false, configurable: true });

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: true, draggable: true }
        }));
        expect(document.body.classList.contains('collapsed')).toBe(true);
        expect(audio.pause).not.toHaveBeenCalled();
        expect(document.getElementById('audio')).toBe(audio);

        window.dispatchEvent(new MessageEvent('message', {
            data: { action: 'KOKORO_OVERLAY_STATE', mode: 'popup', collapsed: false, draggable: true }
        }));
        expect(document.body.classList.contains('collapsed')).toBe(false);
        expect(document.getElementById('audio')).toBe(audio);
    });

    test('reader pause message stops audio without closing the embedded player', () => {
        const audio = document.getElementById('audio');
        audio.pause = jest.fn();
        window.parent.postMessage.mockClear();
        window.dispatchEvent(new MessageEvent('message', {
            data: 'PAUSE_KOKORO_PLAYER', source: window.parent,
            origin: window.location.origin,
        }));
        expect(audio.pause).toHaveBeenCalledTimes(1);
        expect(document.getElementById('playPause').textContent).toBe('Play');
        expect(window.parent.postMessage).not.toHaveBeenCalledWith('CLOSE_KOKORO_PLAYER', '*');
    });

    test('Close keeps a late autoplay reload paused until user resumes or opens a new document', async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
        const audio = document.getElementById('audio');
        audio.pause = jest.fn();
        audio.play = jest.fn().mockResolvedValue();

        let releaseStorage;
        browser.storage.local.get.mockImplementationOnce(() =>
            new Promise(resolve => { releaseStorage = resolve; }));
        reload({
            pendingText: 'Delayed chapter',
            pendingContent: [{ type: 'text', content: 'Delayed chapter' }],
            pendingTitle: 'Delayed chapter', pendingAutoplay: true,
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(typeof releaseStorage).toBe('function');

        window.dispatchEvent(new MessageEvent('message', {
            data: 'PAUSE_KOKORO_PLAYER', source: window.parent,
            origin: window.location.origin,
        }));
        releaseStorage({});
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(audio.pause).toHaveBeenCalled();
        expect(audio.play).not.toHaveBeenCalled();
        expect(document.getElementById('playPause').textContent).toBe('Play');

        window.dispatchEvent(new MessageEvent('message', {
            data: 'RESUME_READER_AUTOPLAY', source: window.parent,
            origin: window.location.origin,
        }));
        reload({
            pendingText: 'New document',
            pendingContent: [{ type: 'text', content: 'New document' }],
            pendingTitle: 'New document', pendingAutoplay: true,
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(audio.play).toHaveBeenCalledTimes(1);
    });

    test('opt-in reader requests the next chapter after the final spoken sentence', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            const audio = document.getElementById('audio');
            audio.play = jest.fn().mockResolvedValue();
            reload({
                pendingText: 'Current chapter',
                pendingContent: [{ type: 'text', content: 'Current chapter' }],
                pendingTitle: 'Chapter 1',
                pendingAutoplay: true,
                pendingContinuousReader: true,
                pendingReaderReloadRevision: 47,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            window.dispatchEvent(new MessageEvent('message', { data: 'NAV_NEXT' }));
            await new Promise(resolve => setTimeout(resolve, 0));
            window.parent.postMessage.mockClear();
            audio.dispatchEvent(new Event('ended'));
            await new Promise(resolve => setTimeout(resolve, 75));
            expect(window.parent.postMessage).toHaveBeenCalledWith({
                type: 'KOKORO_READER_CHAPTER_ENDED', revision: 47,
            }, '*');
            expect(document.getElementById('status').textContent)
                .toBe('Loading next chapter...');

            window.dispatchEvent(new MessageEvent('message', {
                data: { type: 'KOKORO_READER_LAST_CHAPTER', revision: 47 },
                source: window.parent, origin: window.location.origin,
            }));
            expect(document.getElementById('status').textContent).toBe('Done');
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('explicit Play after Close notifies the reader that playback resumed', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            reload({
                pendingText: 'Still reading',
                pendingContent: [{ type: 'text', content: 'Still reading' }],
                pendingAutoplay: false,
                pendingContinuousReader: true,
                pendingReaderReloadRevision: 99,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            const audio = document.getElementById('audio');
            audio.play = jest.fn().mockResolvedValue();
            window.parent.postMessage.mockClear();
            window.dispatchEvent(new MessageEvent('message', {
                data: 'PAUSE_KOKORO_PLAYER', source: window.parent,
                origin: window.location.origin,
            }));
            document.getElementById('playPause').click();
            expect(window.parent.postMessage).toHaveBeenCalledWith({
                type: 'KOKORO_READER_RESUMED', revision: 99,
            }, '*');
            expect(audio.play).toHaveBeenCalledTimes(1);
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('continuous mode is off by default and Close cancels a delayed completion', async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
        const previousUrl = window.location.pathname + window.location.search;
        try {
            window.history.replaceState({}, '', '/overlay.html?waitForData=true&readerSessionId=test');
            const audio = document.getElementById('audio');
            audio.play = jest.fn().mockResolvedValue();
            reload({
                pendingText: 'Current chapter',
                pendingContent: [{ type: 'text', content: 'Current chapter' }],
                pendingAutoplay: true,
                pendingContinuousReader: true,
                pendingReaderReloadRevision: 73,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            window.dispatchEvent(new MessageEvent('message', { data: 'NAV_NEXT' }));
            await new Promise(resolve => setTimeout(resolve, 0));
            window.parent.postMessage.mockClear();

            audio.dispatchEvent(new Event('ended'));
            window.dispatchEvent(new MessageEvent('message', {
                data: 'PAUSE_KOKORO_PLAYER', source: window.parent,
                origin: window.location.origin,
            }));
            await new Promise(resolve => setTimeout(resolve, 75));
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_CHAPTER_ENDED')).toBe(false);

            window.dispatchEvent(new MessageEvent('message', {
                data: 'RESUME_READER_AUTOPLAY', source: window.parent,
                origin: window.location.origin,
            }));
            reload({
                pendingText: 'No continuous setting',
                pendingContent: [{ type: 'text', content: 'No continuous setting' }],
                pendingAutoplay: true,
                pendingReaderReloadRevision: 74,
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            window.dispatchEvent(new MessageEvent('message', { data: 'NAV_NEXT' }));
            await new Promise(resolve => setTimeout(resolve, 0));
            window.parent.postMessage.mockClear();
            audio.dispatchEvent(new Event('ended'));
            await new Promise(resolve => setTimeout(resolve, 75));
            expect(window.parent.postMessage.mock.calls.some(([message]) =>
                message?.type === 'KOKORO_READER_CHAPTER_ENDED')).toBe(false);
            expect(document.getElementById('status').textContent).toBe('Done');
        } finally {
            window.history.replaceState({}, '', previousUrl);
        }
    });

    test('Close still posts CLOSE_KOKORO_PLAYER', async () => {
        await new Promise(r => setTimeout(r, 100));
        window.parent.postMessage.mockClear();
        document.getElementById('close').click();
        expect(window.parent.postMessage).toHaveBeenCalledWith('CLOSE_KOKORO_PLAYER', '*');
    });

    test('shows active backend badge from pendingTtsBackend (#194)', async () => {
        await new Promise(r => setTimeout(r, 50));
        reload({
            pendingText: 'Hello world',
            pendingContent: [{ type: 'text', content: 'Hello world' }],
            pendingTitle: 'Article',
            pendingTtsBackend: 'mediapipe',
            pendingAutoplay: false,
        });
        await new Promise(r => setTimeout(r, 0));
        const badge = document.getElementById('backendBadge');
        expect(badge.hidden).toBe(false);
        expect(badge.textContent).toBe('MediaPipe');
    });

    test('ArrowLeft/ArrowRight navigate when overlay is focused (#194)', async () => {
        await new Promise(r => setTimeout(r, 100));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results.at(-1)?.value;
        // Initial navigate lands on sentence 0; Right must advance, Left must retreat.
        manager.getAudio.mockClear();
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', bubbles: true }));
        await new Promise(r => setTimeout(r, 0));
        expect(manager.getAudio).toHaveBeenCalledWith(1);
        expect(document.getElementById('status').textContent).toMatch(/sentence 2\//);
        manager.getAudio.mockClear();
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowLeft', bubbles: true }));
        await new Promise(r => setTimeout(r, 0));
        expect(manager.getAudio).toHaveBeenCalledWith(0);
        expect(document.getElementById('status').textContent).toMatch(/sentence 1\//);
    });

    test('playback errors name the backend and point to recovery (#194)', async () => {
        await new Promise(r => setTimeout(r, 50));
        const { AudioManager } = require('../audio-manager.js');
        const manager = AudioManager.mock.results.at(-1)?.value;
        manager.getAudio.mockRejectedValueOnce(new Error('model missing'));
        reload({
            pendingText: 'Hello world',
            pendingContent: [{ type: 'text', content: 'Hello world' }],
            pendingTitle: 'Article',
            pendingTtsBackend: 'onnx',
            pendingAutoplay: true,
        });
        await new Promise(r => setTimeout(r, 20));
        expect(document.getElementById('backendBadge').textContent).toBe('ONNX');
        expect(document.getElementById('status').textContent).toMatch(/ONNX/);
        expect(document.getElementById('status').textContent).toMatch(/Test TTS backends/);
        expect(document.getElementById('retry').style.display).toBe('inline-flex');
    });
});
