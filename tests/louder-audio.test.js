/**
 * @jest-environment jsdom
 */
import { createVolumeControl, normalizeVolume } from '../louder-audio.js';

describe('volume up to 200% (#416)', () => {
    let contexts;
    let sources;
    let state; // of a new context
    let audio;

    class Node {
        constructor(name) {
            this.name = name;
            this.to = null;
            this.gain = { value: 1 };
            for (const key of ['threshold', 'knee', 'ratio', 'attack', 'release']) this[key] = { value: 0 };
        }
        connect(node) { this.to = node; return node; }
        disconnect() { this.to = null; }
    }

    class FakeContext extends EventTarget {
        constructor() {
            super();
            this.state = state;
            this.destination = new Node('speakers');
            this.resume = jest.fn(async () => {});
            this.close = jest.fn(async () => {});
            contexts.push(this);
        }
        createGain() { return new Node('gain'); }
        createDynamicsCompressor() { return new Node('limiter'); }
        createMediaElementSource() {
            const source = new Node('source');
            sources.push(source);
            return source;
        }
        run() {
            this.state = 'running';
            this.dispatchEvent(new Event('statechange'));
        }
    }

    const path = () => {
        const names = [];
        for (let node = sources[0]; node; node = node.to) names.push(node.name);
        return names.join(' > ');
    };
    const control = () => createVolumeControl(audio, { AudioContext: FakeContext });

    beforeEach(() => {
        contexts = [];
        sources = [];
        state = 'running';
        audio = document.createElement('audio');
    });

    test.each([
        ['', 1], [undefined, 1], [null, 1], ['loud', 1], [Number.NaN, 1],
        ['1.0', 1], ['0', 0], ['0.4', 0.4], ['1.5', 1.5], [2, 2], [7, 2], [-1, 0],
    ])('a stored volume of %p is %p', (stored, volume) => {
        expect(normalizeVolume(stored)).toBe(volume);
    });

    test('up to 100%, only the audio element is used', () => {
        const volume = control();
        for (const value of [0, 0.3, 1]) {
            volume.set(value);
            expect([audio.volume, volume.volume]).toEqual([value, value]);
        }
        audio.dispatchEvent(new Event('play'));
        expect(contexts).toHaveLength(0);
    });

    test('above 100% the rest goes through the limiter, and back at 100% nothing does', () => {
        const volume = control();
        volume.set(1.5);
        expect(audio.volume).toBe(1);
        expect(path()).toBe('source > gain > limiter > gain > speakers');
        expect(sources[0].to.gain.value).toBe(1.5);
        volume.set(2);
        expect(sources[0].to.gain.value).toBe(2);
        volume.set(0.5);
        expect(audio.volume).toBe(0.5);
        expect(path()).toBe('source > speakers');
        volume.set(1.2);
        expect(path()).toBe('source > gain > limiter > gain > speakers');
        expect([contexts.length, sources.length]).toEqual([1, 1]); // an element can have only one source
        volume.close();
        expect(contexts[0].close).toHaveBeenCalledTimes(1);
    });

    test('the element keeps its own sound until Web Audio may start', () => {
        state = 'suspended';
        const volume = control();
        volume.set(1.5);
        expect(sources).toHaveLength(0);
        expect(audio.volume).toBe(1);
        audio.dispatchEvent(new Event('play'));
        expect(contexts).toHaveLength(1);
        expect(contexts[0].resume).toHaveBeenCalledTimes(2);
        contexts[0].run();
        expect(path()).toBe('source > gain > limiter > gain > speakers');
    });

    test('a volume that is normal again before Web Audio runs needs no Web Audio', () => {
        state = 'suspended';
        const volume = control();
        volume.set(1.5);
        volume.set(0.8);
        contexts[0].run();
        expect(sources).toHaveLength(0);
        expect(audio.volume).toBe(0.8);
    });

    test.each([
        ['there is none', undefined],
        ['it fails', class { constructor() { throw new Error('No audio device'); } }],
    ])('without Web Audio because %s, the volume stays at 100%%', (_, AudioContext) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const volume = createVolumeControl(audio, { AudioContext });
        expect(() => { volume.set(1.5); volume.close(); }).not.toThrow();
        expect([audio.volume, volume.volume]).toEqual([1, 1.5]);
        warn.mockRestore();
    });
});
