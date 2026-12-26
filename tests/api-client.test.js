/**
 * @jest-environment jsdom
 */

const {
    normalizeVoiceEntry,
    normalizeVoiceIds,
    parseVoicesResponse,
    classifyApiFailure,
    fetchNormalizedVoices,
    probeApiConnection,
    resolveBackendStatus,
    messageForKind,
} = require('../api-client.js');

describe('normalizeVoiceEntry / normalizeVoiceIds (#6)', () => {
    test('legacy string voices pass through', () => {
        expect(normalizeVoiceIds(['af_alloy', 'bm_george'])).toEqual(['af_alloy', 'bm_george']);
    });

    test('object voices use id', () => {
        expect(normalizeVoiceIds([
            { id: 'af_alloy', name: 'af_alloy' },
            { id: 'af_aoede', name: 'af_aoede' },
        ])).toEqual(['af_alloy', 'af_aoede']);
    });

    test('object voices fall back to name when id missing', () => {
        expect(normalizeVoiceEntry({ name: 'bf_emma' })).toBe('bf_emma');
        expect(normalizeVoiceIds([{ name: 'bf_emma' }, { id: 'am_adam' }])).toEqual([
            'bf_emma',
            'am_adam',
        ]);
    });

    test('mixed string + object entries', () => {
        expect(normalizeVoiceIds([
            'af_sarah',
            { id: 'af_nicole', name: 'af_nicole' },
            'bm_lewis',
        ])).toEqual(['af_sarah', 'af_nicole', 'bm_lewis']);
    });

    test('malformed entries are filtered without throwing', () => {
        expect(normalizeVoiceIds([
            null,
            undefined,
            42,
            {},
            { id: null },
            { id: '' },
            { name: 7 },
            '  ',
            'af_sky',
            { id: '  am_echo  ' },
        ])).toEqual(['af_sky', 'am_echo']);
    });

    test('missing / non-array voices do not crash', () => {
        expect(normalizeVoiceIds(undefined)).toEqual([]);
        expect(normalizeVoiceIds(null)).toEqual([]);
        expect(normalizeVoiceIds({ id: 'af_alloy' })).toEqual([]);
        expect(normalizeVoiceIds('af_alloy')).toEqual([]);
        expect(parseVoicesResponse(undefined)).toEqual({ voices: [], qualities: new Map(), shapeOk: false });
        expect(parseVoicesResponse({})).toEqual({ voices: [], qualities: new Map(), shapeOk: false });
        expect(parseVoicesResponse({ voices: null })).toEqual({ voices: [], qualities: new Map(), shapeOk: false });
        expect(parseVoicesResponse({ voices: 'af_alloy' })).toEqual({ voices: [], qualities: new Map(), shapeOk: false });
    });
});

describe('parseVoicesResponse', () => {
    test('legacy string payload, with voices of every language and name (#408)', () => {
        expect(parseVoicesResponse({
            voices: ['af_alloy', 'zf_xiaoni', 'ax_name_tuned', 'myvoice', 'af_alloy'],
        })).toEqual({
            voices: ['af_alloy', 'zf_xiaoni', 'ax_name_tuned', 'myvoice'],
            qualities: new Map(),
            shapeOk: true,
        });
    });

    test('object payload (Kokoro-FastAPI >= 0.3), with the quality from v0.8.2 on (#409)', () => {
        expect(parseVoicesResponse({
            default_voice: 'af_heart',
            voices: [
                { id: 'af_heart', name: 'af_heart', overall_grade: ' A ', target_quality: 'A', training_duration: 'HH hours' },
                { id: 'zf_xiaoni', name: 'zf_xiaoni', overall_grade: 7 },
                { id: 'am_adam', name: 'am_adam', overall_grade: { grade: 'F+' }, target_quality: 'D' },
                { id: 'ax_mine', name: 'ax_mine', overall_grade: null },
            ],
        })).toEqual({
            voices: ['af_heart', 'zf_xiaoni', 'am_adam', 'ax_mine'],
            qualities: new Map([
                ['af_heart', { grade: 'A', recordings: 'A', duration: 'HH hours' }],
                ['zf_xiaoni', { grade: '7', recordings: '', duration: '' }],
            ]),
            shapeOk: true,
        });
    });
});

describe('fetchNormalizedVoices (#6 + #4 error kinds)', () => {
    test('legacy strings → ok', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ voices: ['af_alloy', 'bm_george'] }),
        });
        const result = await fetchNormalizedVoices('http://127.0.0.1:8880/v1/', fetchImpl);
        expect(result.ok).toBe(true);
        expect(result.kind).toBe('ok');
        expect(result.voices).toEqual(['af_alloy', 'bm_george']);
        expect(fetchImpl).toHaveBeenCalledWith(
            'http://127.0.0.1:8880/v1/audio/voices',
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
    });

    test('adds the missing slash of an unsaved base URL (#275)', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true, json: async () => ({ voices: ['af_alloy'] }),
        });
        await fetchNormalizedVoices('http://host/v1', fetchImpl);
        expect(fetchImpl.mock.calls[0][0]).toBe('http://host/v1/audio/voices');
    });

    test('object response → ok', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                voices: [
                    { id: 'af_alloy', name: 'af_alloy' },
                    { id: 'af_aoede', name: 'af_aoede' },
                ],
            }),
        });
        const result = await fetchNormalizedVoices('http://127.0.0.1:8880/v1/', fetchImpl);
        expect(result.ok).toBe(true);
        expect(result.kind).toBe('ok');
        expect(result.voices).toEqual(['af_alloy', 'af_aoede']);
    });

    test('mixed + malformed entries still succeed', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                voices: ['af_sarah', null, { id: 'bm_lewis' }, { bad: true }],
            }),
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.ok).toBe(true);
        expect(result.voices).toEqual(['af_sarah', 'bm_lewis']);
    });

    test('missing voices key → malformed (not network)', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ models: [] }),
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.ok).toBe(false);
        expect(result.kind).toBe('malformed');
        expect(result.message).not.toMatch(/reach/i);
    });

    test('non-array voices → malformed', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ voices: { id: 'af_alloy' } }),
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('malformed');
    });

    test('invalid JSON → malformed', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => {
                throw new SyntaxError('Unexpected token');
            },
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('malformed');
        expect(result.message).toMatch(/unsupported|format/i);
    });

    test('HTTP error → http kind', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: false,
            status: 502,
            json: async () => ({}),
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('http');
        expect(result.message).toMatch(/HTTP/i);
    });

    test('fetch rejection → network kind', async () => {
        const fetchImpl = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'));
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('network');
        expect(result.message).toMatch(/reach/i);
    });

    test('a list without usable voices → empty kind (success path)', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ voices: ['  ', { id: null }] }),
        });
        const result = await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(result.ok).toBe(true);
        expect(result.kind).toBe('empty');
        expect(result.voices).toEqual([]);
    });

    test('sends the API key as a Bearer header', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true, json: async () => ({ voices: ['af_alloy'] }),
        });
        await fetchNormalizedVoices('https://x/v1/', fetchImpl, { apiKey: 'kok-1' });
        expect(fetchImpl).toHaveBeenCalledWith(
            'https://x/v1/audio/voices',
            expect.objectContaining({
                headers: { Authorization: 'Bearer kok-1' },
            })
        );
    });

    test('no key sends no Authorization header', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true, json: async () => ({ voices: ['af_alloy'] }),
        });
        await fetchNormalizedVoices('http://x/v1/', fetchImpl);
        expect(fetchImpl.mock.calls[0][1].headers).toEqual({});
    });
});

describe('probeApiConnection (#4)', () => {
    test('success via /test', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ status: 'ok' }),
        });
        const result = await probeApiConnection('http://127.0.0.1:8880/v1/', fetchImpl);
        expect(result).toEqual({
            ok: true,
            kind: 'ok',
            message: expect.stringMatching(/connected/i),
        });
        expect(fetchImpl).toHaveBeenCalledWith(
            'http://127.0.0.1:8880/v1/test',
            expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) })
        );
        expect(fetchImpl.mock.calls.some((c) => String(c[0]).includes('/health'))).toBe(false);
    });

    test('falls back to /health when /test fails', async () => {
        const fetchImpl = jest.fn(async (url) => {
            if (String(url).includes('/health')) {
                return { ok: true, json: async () => ({ status: 'healthy' }) };
            }
            return { ok: false, status: 404 };
        });
        const result = await probeApiConnection('http://127.0.0.1:8880/v1/', fetchImpl);
        expect(result.ok).toBe(true);
        expect(result.kind).toBe('ok');
        expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
            'http://127.0.0.1:8880/v1/test',
            'http://127.0.0.1:8880/health',
        ]);
    });

    test('network failure on both probes', async () => {
        const fetchImpl = jest.fn().mockRejectedValue(new TypeError('NetworkError'));
        const result = await probeApiConnection('http://bad/', fetchImpl);
        expect(result.ok).toBe(false);
        expect(result.kind).toBe('network');
    });

    test('HTTP error when /test and /health both fail', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status: 500 });
        const result = await probeApiConnection('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('http');
    });

    test('bad shape is not labeled unreachable', async () => {
        const fetchImpl = jest.fn(async (url) => {
            if (String(url).includes('/health')) {
                return { ok: true, json: async () => ({ status: 'weird' }) };
            }
            return { ok: true, json: async () => ({ status: 'weird' }) };
        });
        const result = await probeApiConnection('http://x/v1/', fetchImpl);
        expect(result.kind).toBe('malformed');
        expect(result.message).not.toMatch(/Unable to reach/i);
    });

    test('sends the API key as a Bearer header on /test and /health', async () => {
        const fetchImpl = jest.fn(async (url) => {
            if (String(url).includes('/health')) {
                return { ok: true, json: async () => ({ status: 'healthy' }) };
            }
            return { ok: false, status: 404 };
        });
        const result = await probeApiConnection('https://x/v1/', fetchImpl, { apiKey: 'kok-1' });
        expect(result.ok).toBe(true);
        expect(fetchImpl.mock.calls.map((c) => c[0])).toEqual([
            'https://x/v1/test',
            'https://x/health',
        ]);
        for (const [, options] of fetchImpl.mock.calls) {
            expect(options.headers).toMatchObject({ Authorization: 'Bearer kok-1' });
        }
    });

    test('no key keeps the Accept-only probe header', async () => {
        const fetchImpl = jest.fn().mockResolvedValue({
            ok: true, json: async () => ({ status: 'ok' }),
        });
        await probeApiConnection('http://x/v1/', fetchImpl);
        expect(fetchImpl.mock.calls[0][1].headers).toEqual({ Accept: 'application/json' });
    });

    test('never-resolving fetch times out as network (Checking terminates)', async () => {
        jest.useFakeTimers();
        const fetchImpl = jest.fn(() => new Promise(() => {}));
        const pending = probeApiConnection('http://hang/v1/', fetchImpl, { timeoutMs: 50 });
        const assertion = expect(pending).resolves.toEqual({
            ok: false,
            kind: 'network',
            message: expect.stringMatching(/reach/i),
        });
        await jest.advanceTimersByTimeAsync(50);
        // /test times out, then /health also hangs — advance again
        await jest.advanceTimersByTimeAsync(50);
        await assertion;
        jest.useRealTimers();
    });
});

describe('fetchNormalizedVoices timeout', () => {
    test('never-resolving fetch times out as network', async () => {
        jest.useFakeTimers();
        const fetchImpl = jest.fn(() => new Promise(() => {}));
        const pending = fetchNormalizedVoices('http://hang/v1/', fetchImpl, { timeoutMs: 40 });
        const assertion = expect(pending).resolves.toMatchObject({
            ok: false,
            kind: 'network',
        });
        await jest.advanceTimersByTimeAsync(40);
        await assertion;
        jest.useRealTimers();
    });

    test('hung response.json() times out as network (timeout through body)', async () => {
        jest.useFakeTimers();
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            json: () => new Promise(() => {}),
        }));
        const pending = fetchNormalizedVoices('http://hang-body/v1/', fetchImpl, { timeoutMs: 40 });
        const assertion = expect(pending).resolves.toMatchObject({
            ok: false,
            kind: 'network',
        });
        await jest.advanceTimersByTimeAsync(40);
        await assertion;
        jest.useRealTimers();
    });
});

describe('probeApiConnection body timeout', () => {
    test('hung /test JSON body times out then /health also hangs → network', async () => {
        jest.useFakeTimers();
        const fetchImpl = jest.fn(async () => ({
            ok: true,
            json: () => new Promise(() => {}),
        }));
        const pending = probeApiConnection('http://hang-body/v1/', fetchImpl, { timeoutMs: 40 });
        const assertion = expect(pending).resolves.toMatchObject({
            ok: false,
            kind: 'network',
        });
        await jest.advanceTimersByTimeAsync(40);
        await jest.advanceTimersByTimeAsync(40);
        await assertion;
        jest.useRealTimers();
    });
});

describe('resolveBackendStatus', () => {
    test('/test failure + voices success → connected (not HTTP error)', () => {
        const resolved = resolveBackendStatus(
            { ok: false, kind: 'http', message: messageForKind('http') },
            { ok: true, kind: 'ok', voices: ['af_alloy'], message: '' }
        );
        expect(resolved.kind).toBe('ok');
        expect(resolved.voices).toEqual(['af_alloy']);
        expect(resolved.message).toMatch(/Connected/i);
        expect(resolved.message).not.toMatch(/HTTP/i);
    });

    test('both fail → probe error surfaces', () => {
        const resolved = resolveBackendStatus(
            { ok: false, kind: 'network', message: messageForKind('network') },
            { ok: false, kind: 'network', voices: [], message: messageForKind('network', 'Voice list') }
        );
        expect(resolved.kind).toBe('network');
        expect(resolved.showRetry).toBe(true);
    });
});

describe('a server that refuses the API key', () => {
    // As Kokoro-FastAPI: /test is open, and the voice list needs a key.
    const server = (status, openStatus = 200) => jest.fn(async (url) => {
        const open = !String(url).endsWith('/audio/voices');
        const code = open ? openStatus : status;
        return { ok: code === 200, status: code, json: async () => ({ status: 'ok' }) };
    });
    const check = async (fetchImpl, apiKey) => resolveBackendStatus(
        await probeApiConnection('https://x/v1/', fetchImpl, { apiKey }),
        await fetchNormalizedVoices('https://x/v1/', fetchImpl, { apiKey }));

    test.each([
        ['a wrong key', 401, 200, 'wrong', 'key-rejected', /did not accept the API key/],
        ['a key without access', 403, 200, 'wrong', 'key-rejected', /did not accept the API key/],
        ['no key', 401, 200, '', 'key-missing', /needs an API key/],
        ['a wrong key and no status routes', 401, 404, 'wrong', 'key-rejected', /did not accept/],
        ['every route closed', 401, 401, '', 'key-missing', /needs an API key/],
        ['a 403 without a key', 403, 200, '', 'http', /HTTP error/],
        ['another error', 500, 200, 'right', 'http', /HTTP error/],
    ])('%s', async (_name, status, openStatus, apiKey, kind, message) => {
        const result = await check(server(status, openStatus), apiKey);
        expect(result.kind).toBe(kind);
        expect(result.message).toMatch(message);
        expect(result.showRetry).toBe(true);
    });
});

describe('classifyApiFailure', () => {
    test('maps known shapes including AbortError → network', () => {
        expect(classifyApiFailure(new TypeError('fail'))).toBe('network');
        const httpErr = new Error('x');
        httpErr.kind = 'http';
        expect(classifyApiFailure(httpErr)).toBe('http');
        expect(classifyApiFailure(new SyntaxError('bad json'))).toBe('malformed');
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        expect(classifyApiFailure(abortErr)).toBe('network');
    });
});
