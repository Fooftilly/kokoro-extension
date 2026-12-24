/**
 * Packaged Chromium acceptance for server audio that plays while it arrives (#209).
 * Loads dist/chrome and speaks through a stand-in server on this computer, which
 * sends silent MP3 frames slowly. Opt-in: requires the Playwright module.
 *
 *   PLAYWRIGHT_MODULE_PATH=.../playwright/index.mjs \
 *   node scripts/progressive-playback-browser-acceptance.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.PLAYWRIGHT_MODULE_PATH) {
    throw new Error('PLAYWRIGHT_MODULE_PATH is required for the packaged playback acceptance');
}
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE_PATH).href);
const extension = path.resolve('dist/chrome');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const PIECES = 12;
const PIECE_DELAY_MS = 250; // the whole answer takes 3 seconds
// Silence: 154 MPEG-1 Layer III frames (128 kbps, 44.1 kHz, mono), about 4 seconds.
const frame = Buffer.alloc(417);
frame.set([0xff, 0xfb, 0x90, 0xc4]);
const mp3 = Buffer.concat(Array(154).fill(frame));

/** A WAV file with a second of silence, which a server may send with the wrong type. */
const wav = Buffer.alloc(44 + 48_000);
wav.write('RIFF', 0);
wav.writeUInt32LE(wav.length - 8, 4);
wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); // then: PCM, mono, 24 kHz, 16 bits
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(24_000, 24);
wav.writeUInt32LE(48_000, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write('data', 36);
wav.writeUInt32LE(48_000, 40);

/** The sentence decides how the server answers. */
const requests = [];
const server = http.createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method !== 'POST') {
        response.end('{}');
        return;
    }
    const { input } = JSON.parse(body);
    const entry = { input, state: 'open' };
    requests.push(entry);
    response.on('close', () => { entry.state = response.writableFinished ? 'done' : 'aborted'; });
    response.setHeader('Content-Type', 'audio/mpeg');
    if (input.includes('length')) {
        response.setHeader('Content-Length', mp3.length);
        response.end(mp3);
        return;
    }
    let audio = mp3;
    if (input.includes('garbage')) audio = Buffer.alloc(mp3.length, 65);
    if (input.includes('mislabeled')) audio = wav;
    const size = Math.ceil(audio.length / PIECES);
    for (let i = 0; i < PIECES && !response.destroyed; i++) {
        if (input.includes('broken') && i === 5) {
            response.destroy();
            return;
        }
        response.write(audio.subarray(i * size, (i + 1) * size));
        await sleep(PIECE_DELAY_MS);
    }
    response.end();
});
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
const apiUrl = `http://127.0.0.1:${server.address().port}/v1/`;

const profile = await mkdtemp(path.join(tmpdir(), 'kokoro-playback-'));
const context = await chromium.launchPersistentContext(profile, {
    channel: process.env.KOKORO_CHROME_CHANNEL || 'chromium',
    headless: true,
    args: [
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
        '--autoplay-policy=no-user-gesture-required',
    ],
});

/** Open the player with these sentences. Returns its page. */
async function play(sentences, { mediaSource = true, autoplay = true } = {}) {
    requests.length = 0;
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(({ sentences: texts, apiUrl: url, autoplay: starts }) => chrome.storage.local.set({
        pendingText: texts.join(' '),
        pendingContent: texts.map((content) => ({ type: 'text', content })),
        pendingVoice: 'af_sarah',
        pendingApiUrl: url,
        pendingTtsBackend: 'fastapi',
        pendingAutoplay: starts,
    }), { sentences, apiUrl, autoplay });
    const page = await context.newPage();
    await page.addInitScript((keepMediaSource) => {
        if (!keepMediaSource) delete window.MediaSource;
        window.soundEvents = [];
        for (const type of ['playing', 'ended']) {
            document.addEventListener(type, () => window.soundEvents.push(
                { type, at: performance.now() }), true);
        }
    }, mediaSource);
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/overlay.html`);
    return page;
}

const state = (page) => page.evaluate(() => ({
    events: window.soundEvents,
    times: window.__kokoroClipTimes,
    status: document.getElementById('status').textContent,
    time: document.getElementById('audio').currentTime,
    canRetry: getComputedStyle(document.getElementById('retry')).display !== 'none',
}));

/** Wait until the player's state passes `check` (the page's CSP forbids waitForFunction). */
async function until(page, what, check) {
    const deadline = Date.now() + 15_000;
    let last;
    while (Date.now() < deadline) {
        last = await state(page);
        if (check(last)) return last;
        await sleep(50);
    }
    throw new Error(`${what} did not happen: ${JSON.stringify({ last, requests })}`);
}
const hasEvent = (type) => ({ events }) => events.some((event) => event.type === type);

try {
    let page = await play(['A slow sentence.']);
    const early = await until(page, 'Playback to the end', hasEvent('ended'));
    const { requested, received, appended, audible } = early.times;
    assert.ok(requested <= received && received <= appended && appended <= audible);
    assert.ok(early.time > 3.5, 'the whole clip was played');
    assert.equal(requests.length, 1, 'one request per sentence');
    await page.close();

    page = await play(['A slow sentence.'], { mediaSource: false });
    const late = await until(page, 'Playback without MediaSource', hasEvent('playing'));
    assert.equal(late.times, undefined);
    const startOf = ({ events }) => Math.round(events.find(({ type }) => type === 'playing').at);
    assert.ok(startOf(late) - startOf(early) > PIECES * PIECE_DELAY_MS / 2,
        'sound starts earlier than with the complete response');
    await page.close();
    console.log(JSON.stringify({
        requestToFirstByteMs: Math.round(received - requested),
        requestToFirstAppendMs: Math.round(appended - requested),
        requestToSoundMs: Math.round(audible - requested),
        pageOpenToSoundMs: startOf(early),
        pageOpenToSoundWithoutMediaSourceMs: startOf(late),
    }, null, 2));

    page = await play(['A length sentence.']);
    const whole = await until(page, 'Playback with Content-Length', hasEvent('ended'));
    assert.ok(whole.time > 3.5);
    await page.close();

    for (const kind of ['broken', 'garbage']) {
        page = await play([`A ${kind} sentence.`]);
        if (kind === 'broken') {
            await until(page, 'An error with Retry', ({ canRetry, status }) =>
                canRetry && status.startsWith('Error playing audio'));
        } else {
            await until(page, 'The complete response', () => requests[0]?.state === 'done');
            assert.equal((await state(page)).time, 0);
        }
        await page.close();
    }

    // MediaSource refuses these, so the complete clip has to take over.
    for (const autoplay of [true, false]) {
        page = await play(['A mislabeled sentence.', 'A mislabeled ending.'], { autoplay });
        if (!autoplay) {
            await until(page, 'The first request', () => requests.length > 0);
            await sleep(100);
            await page.click('#playPause');
        }
        await until(page, 'Both complete clips', ({ events }) =>
            events.filter(({ type }) => type === 'ended').length === 2);
        await page.close();
    }

    page = await play(['Slow one.', 'Slow two.', 'Slow three.', 'Slow four.', 'Slow five.']);
    await until(page, 'Playback', hasEvent('playing'));
    for (let i = 0; i < 4; i++) await page.click('#seekFwd');
    await until(page, 'The last sentence', ({ status, time }) =>
        status.includes('5/5') && time > 0.2);
    assert.equal(requests.find(({ input }) => input.includes('one')).state, 'aborted');
    assert.equal(requests.at(-1).state, 'open');
    await page.close();
    for (let i = 0; i < 20 && requests.at(-1).state === 'open'; i++) await sleep(50);
    assert.equal(requests.at(-1).state, 'aborted', 'closing the player stops the request');

    console.log('Progressive playback acceptance passed');
} finally {
    await context.close();
    server.closeAllConnections();
    server.close();
    await rm(profile, { recursive: true, force: true });
}
