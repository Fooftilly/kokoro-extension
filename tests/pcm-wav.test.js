const { validateKokoroPcm, encodePcm16Wav, pcmToWavBlob } = require('../pcm-wav.js');

const TEN_MINUTES = 60 * 10;

describe('PCM to WAV', () => {
    test('writes a complete header and the exact sample values', () => {
        const wav = encodePcm16Wav(new Float32Array([0, 1, -1, 0.5, 2, -2]), 8000);
        const text = (from) => String.fromCharCode(...wav.slice(from, from + 4));
        expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
        const view = new DataView(wav.buffer);
        expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
        expect(view.getUint32(16, true)).toBe(16); // length of "fmt "
        expect(view.getUint16(20, true)).toBe(1); // PCM
        expect(view.getUint16(22, true)).toBe(1); // mono
        expect(view.getUint32(24, true)).toBe(8000);
        expect(view.getUint32(28, true)).toBe(16000); // bytes per second
        expect(view.getUint16(32, true)).toBe(2); // bytes per frame
        expect(view.getUint16(34, true)).toBe(16); // bits per sample
        expect(view.getUint32(40, true)).toBe(12);
        expect([...new Int16Array(wav.buffer, 44)]).toEqual([0, 32767, -32768, 16384, 32767, -32768]);
    });

    test('accepts 8 to 192 kHz and up to ten minutes', () => {
        const second = new Float32Array(1);
        expect(() => encodePcm16Wav(second, 192000)).not.toThrow();
        for (const rate of [7999, 192001, 24000.5]) {
            expect(() => encodePcm16Wav(second, rate)).toThrow(TypeError);
        }
        expect(() => encodePcm16Wav(new Float32Array(), 8000)).toThrow(TypeError);
        expect(() => encodePcm16Wav(new Float32Array(8000 * TEN_MINUTES), 8000)).not.toThrow();
        expect(() => encodePcm16Wav(new Float32Array(8000 * TEN_MINUTES + 1), 8000)).toThrow(TypeError);
        expect(() => encodePcm16Wav(new Float32Array([NaN]))).toThrow(/must be finite/);
    });

    test('the loudness that tells silence apart does not depend on the length', () => {
        expect(validateKokoroPcm(new Float32Array(10).fill(0.5), 24000).rms).toBeCloseTo(0.5);
        expect(() => validateKokoroPcm(new Float32Array(24000).fill(0.00005), 24000)).toThrow(/silent/);
        expect(() => validateKokoroPcm(new Float32Array(24000 * TEN_MINUTES + 1).fill(0.5), 24000))
            .toThrow(/bounded/);
    });

    test('the blob holds the WAV file', () => {
        const blob = pcmToWavBlob(new Float32Array(3));
        expect(blob.type).toBe('audio/wav');
        expect(blob.size).toBe(50);
    });
});
