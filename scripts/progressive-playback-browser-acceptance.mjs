/**
 * Acceptance for server audio that plays while it arrives (#209), with the packaged
 * extension in Chromium (dist/chrome) or Firefox (dist/firefox). It speaks through a
 * stand-in server on this computer, which sends silent MP3 frames slowly. Opt-in: see
 * extension-page-browsers.mjs for what each browser needs.
 *
 *   node scripts/progressive-playback-browser-acceptance.mjs [chromium|firefox]
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { startChromium, startFirefox } from './extension-page-browsers.mjs';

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
    // The background passes only audio/mpeg on in pieces.
    response.setHeader('Content-Type', input.includes('another type') ? 'audio/mp3' : 'audio/mpeg');
    if (input.includes('length')) {
        response.setHeader('Content-Length', mp3.length);
        response.end(mp3);
        return;
    }
    let audio = mp3;
    if (input.includes('garbage')) audio = Buffer.alloc(mp3.length, 65);
    if (input.includes('mislabeled')) audio = wav;
    if (input.includes('empty')) audio = Buffer.from('TAG'.padEnd(128));
    if (input.includes('damaged')) audio = Buffer.concat([mp3.subarray(0, 417 * 60), Buffer.alloc(900, 65), mp3]);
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

const browser = await (process.argv[2] === 'firefox' ? startFirefox() : startChromium());

/** Open the player with these sentences. Returns its page. */
async function play(sentences, { autoplay = true } = {}) {
    requests.length = 0;
    return browser.openPlayer({
        pendingText: sentences.join(' '),
        pendingContent: sentences.map((content) => ({ type: 'text', content })),
        pendingVoice: 'af_sarah',
        pendingApiUrl: apiUrl,
        pendingTtsBackend: 'fastapi',
        pendingAutoplay: autoplay,
    });
}

const state = (page) => page.evaluate(() => {
    const audio = document.getElementById('audio');
    return {
        now: performance.now(),
        times: window.__kokoroClipTimes,
        status: document.getElementById('status').textContent,
        time: audio.currentTime,
        isWaiting: getComputedStyle(document.getElementById('loadingSpinner')).display !== 'none' ||
            document.getElementById('playPause').textContent !== 'Play',
        canRetry: getComputedStyle(document.getElementById('retry')).display !== 'none',
    };
});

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
const isPlaying = ({ time }) => time > 0;
const isDone = ({ status }) => status === 'Done';

try {
    let page = await play(['A slow sentence.']);
    const early = await until(page, 'Playback', isPlaying);
    const { requested, received, appended, audible } = early.times;
    assert.ok(requested <= received && received <= appended && appended <= audible);
    assert.equal(requests[0].state, 'open', 'sound starts before the response is complete');
    const end = await until(page, 'Playback to the end', isDone);
    assert.ok(end.time > 3.5, 'the whole clip was played');
    assert.equal(requests.length, 1, 'one request per sentence');
    await page.close();

    page = await play(['A slow sentence with another type.']);
    const late = await until(page, 'Playback of the complete response', isPlaying);
    assert.ok(!late.times, 'it was not played in pieces');
    assert.ok(late.now - early.now > PIECES * PIECE_DELAY_MS / 2,
        'sound starts earlier than with the complete response');
    await page.close();
    console.log(JSON.stringify({
        requestToFirstByteMs: Math.round(received - requested),
        requestToFirstAppendMs: Math.round(appended - requested),
        requestToSoundMs: Math.round(audible - requested),
        pageOpenToSoundMs: Math.round(early.now),
        pageOpenToSoundOfCompleteResponseMs: Math.round(late.now),
    }, null, 2));

    page = await play(['A length sentence.']);
    const whole = await until(page, 'Playback with Content-Length', isDone);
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

    page = await play(['An empty sentence.']);
    await until(page, 'Giving up on a response without audio', ({ isWaiting }) =>
        requests[0]?.state === 'done' && !isWaiting);
    await page.close();

    page = await play(['A damaged sentence.']);
    let heard = 0;
    await until(page, 'Playback past the damage', ({ time, status }) => {
        assert.ok(time > heard - 0.1, `playback went back from ${heard} to ${time}`);
        heard = time;
        return status === 'Done';
    });
    await page.close();

    // MediaSource refuses these, so the complete clip has to take over.
    for (const autoplay of [true, false]) {
        page = await play(['A mislabeled sentence.', 'A mislabeled ending.'], { autoplay });
        if (!autoplay) {
            await until(page, 'The first request', () => requests.length > 0);
            await sleep(100);
            await page.click('playPause');
        }
        await until(page, 'Both complete clips', isDone);
        assert.equal(requests.length, 2);
        await page.close();
    }

    page = await play(['Slow one.', 'Slow two.', 'Slow three.', 'Slow four.', 'Slow five.']);
    await until(page, 'Playback', isPlaying);
    for (let i = 0; i < 4; i++) await page.click('seekFwd');
    await until(page, 'The last sentence', ({ status, time }) =>
        status.includes('5/5') && time > 0.2);
    assert.equal(requests.find(({ input }) => input.includes('one')).state, 'aborted');
    assert.equal(requests.at(-1).state, 'open');
    await page.close();
    for (let i = 0; i < 20 && requests.at(-1).state === 'open'; i++) await sleep(50);
    assert.equal(requests.at(-1).state, 'aborted', 'closing the player stops the request');

    console.log('Progressive playback acceptance passed');
} finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
}
