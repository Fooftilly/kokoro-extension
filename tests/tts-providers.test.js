const {
    FASTAPI, MEDIAPIPE, ONNX, KNOWN, resolveBackend, unavailableResponse,
    getCapabilities, listCapabilities, resolvePlaybackConnection,
    canSendApiKey, apiKeyHeaders
} = require('../tts-providers.js');

describe('three-way provider selection (#54)', () => {
    test('preserves FastAPI for missing settings on existing installs', () => {
        expect(resolveBackend()).toBe(FASTAPI);
        expect(resolveBackend(null)).toBe(FASTAPI);
        expect(resolveBackend('')).toBe(FASTAPI);
        expect(KNOWN).toEqual([FASTAPI, MEDIAPIPE, ONNX]);
    });

    test('recognizes each local runtime and fails closed on unknown values', () => {
        expect(resolveBackend('mediapipe')).toBe(MEDIAPIPE);
        expect(resolveBackend('onnx')).toBe(ONNX);
        expect(() => resolveBackend('docker-other')).toThrow(/Unknown Kokoro TTS backend/);
        expect(() => resolveBackend({ name: 'onnx' })).toThrow();
    });

    test('playback connections retain server URLs only for FastAPI', () => {
        const privateUrl = 'http://private-lan.example:8880/v1';
        expect(resolvePlaybackConnection(undefined, privateUrl)).toEqual({
            backend: FASTAPI, apiUrl: privateUrl + '/',
        });
        expect(resolvePlaybackConnection(FASTAPI, '  ' + privateUrl + '  ')).toEqual({
            backend: FASTAPI, apiUrl: privateUrl + '/',
        });
        for (const backend of [MEDIAPIPE, ONNX]) {
            expect(resolvePlaybackConnection(backend, privateUrl)).toEqual({
                backend, apiUrl: null,
            });
            expect(resolvePlaybackConnection(backend, null)).toEqual({
                backend, apiUrl: null,
            });
        }
        expect(() => resolvePlaybackConnection(FASTAPI, null)).toThrow(/Configure a Kokoro server URL/);
        expect(() => resolvePlaybackConnection('invalid', privateUrl)).toThrow(/Unknown Kokoro TTS backend/);
    });

    test('capability descriptors cover exactly three explicit engines without claiming readiness', () => {
        const entries = listCapabilities();
        expect(entries.map(item => item.id)).toEqual([FASTAPI, MEDIAPIPE, ONNX]);
        expect(entries.every(item => item.readiness !== 'ready')).toBe(true);
        expect(entries[0]).toEqual(expect.objectContaining({
            execution: 'server',
            installation: 'external',
            textSynthesis: 'supported',
            weightedVoiceMixing: true,
            availableVoices: 'query-server',
        }));
        expect(entries[1]).toEqual(expect.objectContaining({
            execution: 'on-device',
            modelStatus: 'not-checked',
            readiness: 'requires-runtime-check',
            textSynthesis: 'experimental',
            weightedVoiceMixing: false,
        }));
        expect(entries[2]).toEqual(expect.objectContaining({
            execution: 'on-device',
            modelStatus: 'not-checked',
            textSynthesis: 'experimental',
            phonemeSynthesis: 'diagnostic-only',
            weightedVoiceMixing: false,
        }));
        expect(getCapabilities()).toBe(getCapabilities(FASTAPI));
        expect(getCapabilities(ONNX).outputFormats).toEqual(['wav']);
        expect(() => getCapabilities('unknown')).toThrow(/Unknown Kokoro TTS backend/);
    });

    test('capability metadata is immutable in shared worker and test-page contexts', () => {
        const fastapi = getCapabilities(FASTAPI);
        const mediapipe = getCapabilities(MEDIAPIPE);
        expect(Object.isFrozen(fastapi)).toBe(true);
        expect(Object.isFrozen(mediapipe.outputFormats)).toBe(true);
        expect(Object.isFrozen(listCapabilities())).toBe(false);
        expect(mediapipe.outputFormats).toEqual(['wav']);
    });

    test('a selected local engine refuses the server request without a remote fallback', () => {
        expect(unavailableResponse(ONNX)).toEqual(expect.objectContaining({
            success: false, kind: 'local-backend-selected', backend: ONNX,
        }));
        expect(unavailableResponse(MEDIAPIPE).error).toMatch(/No text was sent to a server/);
        for (const backend of [ONNX, MEDIAPIPE]) {
            expect(unavailableResponse(backend).error).toMatch(/is now selected.*Reload/);
            expect(unavailableResponse(backend).error).not.toMatch(/installed/);
        }
        expect(() => unavailableResponse(FASTAPI)).toThrow();
    });
});

describe('optional API key of the server', () => {
    const server = 'https://kokoro.example/v1/';

    test('an empty, missing, or non-string key sends no header', () => {
        for (const key of [undefined, '', '   ', 42]) {
            expect(apiKeyHeaders(key, server, server)).toEqual({});
        }
    });

    test('a key becomes a trimmed Bearer header for its own server', () => {
        expect(apiKeyHeaders(' kok-1 ', server + 'audio/speech', server))
            .toEqual({ Authorization: 'Bearer kok-1' });
        expect(apiKeyHeaders('kok-1', 'https://kokoro.example/health', server))
            .toEqual({ Authorization: 'Bearer kok-1' });
    });

    test.each([
        'https://other.example/v1/', 'https://kokoro.example:8880/v1/',
        'http://kokoro.example/v1/', 'not a url', undefined,
    ])('no key goes along when the saved server is %s', (saved) => {
        expect(apiKeyHeaders('kok-1', server, saved)).toEqual({});
    });

    test('a key that a header cannot have is not sent (#428)', () => {
        for (const key of ['sekret–1', 'ключ', 'kok\u200B-1', 'kok\n1']) {
            expect(apiKeyHeaders(key, server, server)).toEqual({});
        }
        expect(apiKeyHeaders('a b~!"#1', server, server)).toEqual({ Authorization: 'Bearer a b~!"#1' });
    });

    test.each([
        ['https://192.168.1.10/', true], ['http://localhost:8880/', true],
        ['http://127.0.0.1:8880/', true], ['http://127.0.0.2/', true],
        ['http://[::1]:8880/', true], ['http://192.168.1.10/', false],
        ['http://localhost.example/', false], ['http://127.0.0.1.example/', false],
        ['http://127.example/', false], ['http://localhost@evil.example/', false],
        ['ftp://localhost/', false], ['not a url', false],
    ])('canSendApiKey(%s) is %s', (url, allowed) => {
        expect(canSendApiKey(url)).toBe(allowed);
    });
});
