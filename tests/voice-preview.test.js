/**
 * @jest-environment jsdom
 */
const { createVoicePreview, MAX_CACHED_CLIPS } = require('../voice-preview.js');

const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('voice preview (#206)', () => {
    let voice;
    let requests;
    let audios;
    let states;
    let preview;

    beforeEach(() => {
        voice = 'af_sarah';
        requests = [];
        audios = [];
        states = [];
        preview = createVoicePreview({
            prepare: async () => ({ text: 'Hi', settings: { voice }, speed: 1.5, volume: 0.4 }),
            synthesize: (text, settings, signal) => new Promise((resolve, reject) => {
                const clip = { url: settings.voice, release: jest.fn() };
                requests.push({ signal, clip, finish: () => resolve(clip), fail: reject });
            }),
            createAudio: (url) => {
                const audio = Object.assign(new EventTarget(), {
                    url, play: jest.fn(async () => {}), pause: jest.fn(),
                });
                audios.push(audio);
                return audio;
            },
            setVolume: (audio, volume) => {
                audio.volume = volume;
                audio.volumeControl = { close: jest.fn() };
                return audio.volumeControl;
            },
            onState: (state, message) => states.push(message ? [state, message] : state),
        });
    });

    async function previewVoice(id) {
        voice = id;
        const before = requests.length;
        const played = preview.play();
        await flush();
        if (requests.length > before) requests.at(-1).finish();
        await played;
    }

    test('plays at the chosen speed and volume, and ends', async () => {
        await previewVoice('af_sarah');
        expect(audios[0]).toMatchObject({ url: 'af_sarah', playbackRate: 1.5, volume: 0.4 });
        expect(audios[0].volumeControl.close).not.toHaveBeenCalled();
        audios[0].dispatchEvent(new Event('ended'));
        expect(audios[0].volumeControl.close).toHaveBeenCalledTimes(1);
        expect(states).toEqual(['loading', 'playing', 'idle']);
        expect(preview.isActive()).toBe(false);
    });

    test('a quick switch plays only the second voice, even if the first arrives late', async () => {
        const first = preview.play();
        await flush();
        voice = 'af_sky';
        const second = preview.play();
        await flush();
        expect(requests[0].signal.aborted).toBe(true);
        requests[1].finish();
        await second;
        requests[0].finish();
        await first;
        expect(audios.map((audio) => audio.url)).toEqual(['af_sky']);
        expect(requests[0].clip.release).toHaveBeenCalledTimes(1);
        expect(requests[1].clip.release).not.toHaveBeenCalled();
        expect(states.at(-1)).toBe('playing');
    });

    test('stopping before the form was read starts no synthesis', async () => {
        const played = preview.play();
        preview.stop();
        await played;
        expect(requests).toHaveLength(0);
        expect(states).toEqual(['loading', 'idle']);
    });

    test('a failure is shown and the next attempt works', async () => {
        const played = preview.play();
        await flush();
        requests[0].fail(new Error('Voice not found'));
        await played;
        expect(states.at(-1)).toEqual(['error', 'Voice not found']);
        await previewVoice('af_sarah');
        expect(states.at(-1)).toBe('playing');
    });

    test('repeats come from a small cache that releases what it drops', async () => {
        const voices = Array.from({ length: MAX_CACHED_CLIPS + 1 }, (_, i) => 'af_' + i);
        for (const id of voices) await previewVoice(id);
        await previewVoice(voices.at(-1));
        expect(requests).toHaveLength(voices.length);
        expect(requests.map(({ clip }) => clip.release.mock.calls.length)).toEqual([1, 0, 0, 0, 0]);
        preview.dispose();
        expect(audios.at(-1).pause).toHaveBeenCalled();
        expect(requests.every(({ clip }) => clip.release.mock.calls.length === 1)).toBe(true);
    });
});
