/**
 * @jest-environment jsdom
 */
'use strict';

const { readFileSync } = require('node:fs');
const path = require('node:path');
const LocalVoice = require('../local-voice-mixing.js');
const { listOnnxVoiceAssets, manifestForOnnxVoiceAsset } = require('../model-catalog.js');

describe('local voice mixing policy (#59)', () => {
    test('normalizes MediaPipe voice IDs and rejects mixes', () => {
        expect(LocalVoice.normalizeLocalVoiceId('AF_Heart')).toBe('af_heart');
        expect(LocalVoice.normalizeLocalVoiceId('af_sarah(5)+af_nicole(3)')).toBe('af_heart');
        expect(LocalVoice.normalizeLocalVoiceId('')).toBe('af_heart');
    });

    test('FastAPI keeps weighted mixing; local backends do not', () => {
        expect(LocalVoice.weightedMixingSupported('fastapi')).toBe(true);
        expect(LocalVoice.weightedMixingSupported('mediapipe')).toBe(false);
        expect(LocalVoice.weightedMixingSupported('onnx')).toBe(false);
    });

    test('MediaPipe and ONNX prefs are distinct from the FastAPI mix', () => {
        const settings = {
            voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
            mediaPipeVoice: 'af_bella',
            onnxVoiceAsset: 'voices/af.bin',
        };
        expect(LocalVoice.resolvePlaybackVoice('mediapipe', settings)).toEqual({
            kind: 'mediapipe-single',
            voiceId: 'af_bella',
            preservedServerVoice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
        });
        expect(LocalVoice.resolvePlaybackVoice('onnx', settings)).toEqual({
            kind: 'onnx-fixed-asset',
            voiceAsset: 'voices/af.bin',
            preservedServerVoice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
        });
        expect(LocalVoice.resolvePlaybackVoice('fastapi', settings)).toEqual({
            kind: 'fastapi-mix',
            voice: 'af_sarah(5)+af_nicole(3)+af_sky(2)',
        });
    });

    test('mediaPipeVoice falls back to legacy localVoice once', () => {
        expect(LocalVoice.mediaPipeVoiceFromSettings({ localVoice: 'af_bella' })).toBe('af_bella');
        expect(LocalVoice.mediaPipeVoiceFromSettings({
            mediaPipeVoice: 'af_sky',
            localVoice: 'af_bella',
        })).toBe('af_sky');
        expect(LocalVoice.mediaPipeVoiceFromSettings({})).toBe('af_heart');
    });

    test('onnxVoiceAsset defaults to the catalog-fixed af.bin path', () => {
        expect(LocalVoice.onnxVoiceAssetFromSettings({})).toBe('voices/af.bin');
        expect(LocalVoice.ONNX_FIXED_VOICE_ASSET).toBe('voices/af.bin');
        expect(LocalVoice.normalizeOnnxVoiceAsset('voices/af_bella.bin')).toBe('voices/af_bella.bin');
        expect(LocalVoice.normalizeOnnxVoiceAsset('voices/nope.bin')).toBe('voices/af.bin');
        expect(LocalVoice.normalizeOnnxVoiceAsset('voices/am_puck.bin')).toBe('voices/am_puck.bin');
    });

    test('the catalog, the settings and the popup have the same ONNX voices (#411, #448)', () => {
        const popup = document.createElement('div');
        popup.innerHTML = readFileSync(path.join(__dirname, '../popup.html'), 'utf8');
        const offered = [...popup.querySelectorAll('#onnxVoiceAsset option')].map(({ value }) => value);
        const catalog = listOnnxVoiceAssets();
        expect(catalog.map((voice) => voice.path)).toEqual(offered);
        expect(LocalVoice.ONNX_VOICE_ASSETS).toEqual(offered);
        // 510 styles of 256 numbers, as the limit for long sentences expects.
        expect(catalog.slice(1).map(({ bytes }) => bytes / 4 / 256)).toEqual(Array(14).fill(510));
        expect(new Set(catalog.slice(1).map(({ path: file }) => manifestForOnnxVoiceAsset(file).assets[0].integrity)).size)
            .toBe(14);
    });

    test('MediaPipe curated catalog lists 54 Kokoro-82M voice IDs (#194 item 6)', () => {
        expect(LocalVoice.MEDIAPIPE_VOICE_IDS).toHaveLength(54);
        expect(LocalVoice.MEDIAPIPE_VOICE_IDS).toContain('af_heart');
        expect(LocalVoice.MEDIAPIPE_VOICE_IDS).toContain('bf_emma');
        expect(LocalVoice.MEDIAPIPE_VOICE_IDS).toContain('zf_xiaobei');
        expect(LocalVoice.MEDIAPIPE_VOICE_IDS).toContain('jf_alpha');
        expect(new Set(LocalVoice.MEDIAPIPE_VOICE_IDS).size).toBe(54);
        expect(LocalVoice.isKnownMediaPipeVoice('af_bella')).toBe(true);
        expect(LocalVoice.isKnownMediaPipeVoice('xx_custom')).toBe(false);
    });

    test('populateMediaPipeVoiceSelect fills optgroups and preserves custom IDs', () => {
        document.body.innerHTML = '<select id="mediaPipeVoice"></select>';
        const selectEl = document.getElementById('mediaPipeVoice');

        expect(LocalVoice.populateMediaPipeVoiceSelect(selectEl, 'bf_emma')).toBe('bf_emma');
        expect(selectEl.value).toBe('bf_emma');
        expect(selectEl.querySelectorAll('optgroup').length).toBe(LocalVoice.MEDIAPIPE_VOICE_GROUPS.length);
        expect(selectEl.querySelectorAll('option').length).toBe(54);

        expect(LocalVoice.populateMediaPipeVoiceSelect(selectEl, 'xx_custom')).toBe('xx_custom');
        expect(selectEl.value).toBe('xx_custom');
        expect(selectEl.querySelector('optgroup[label="Custom"]')).toBeTruthy();
        expect(selectEl.querySelectorAll('option').length).toBe(55);
    });

    test('limitation notes disclose single-voice local behavior', () => {
        expect(LocalVoice.localVoiceLimitationNote('mediapipe')).toMatch(/SynthesisOptions\.voiceId/);
        expect(LocalVoice.localVoiceLimitationNote('onnx')).toMatch(/af\.bin/);
        expect(LocalVoice.localVoiceLimitationNote('onnx')).toMatch(/af_bella/);
        expect(LocalVoice.localVoiceLimitationNote('fastapi')).toBe('');
    });
});

describe('voices of the server (#408, #409)', () => {
    const voices = ['zf_xiaoni', 'am_adam', 'af_sky', 'ax_name_tuned', 'narrator', 'bf_emma', 'af_heart', 'ef_dora'];
    const qualities = new Map(Object.entries({
        af_heart: { grade: 'A' }, af_sky: { grade: 'C-' }, am_adam: { grade: 'F+' }, ax_name_tuned: { grade: 'very good' },
    }));

    test('are grouped by language, and no voice is dropped', () => {
        expect(LocalVoice.groupServerVoices(voices, new Map(), 'quality')).toEqual([
            { label: 'English (American)', voices: ['af_heart', 'af_sky', 'am_adam', 'ax_name_tuned'] },
            { label: 'English (British)', voices: ['bf_emma'] },
            { label: 'Spanish', voices: ['ef_dora'] },
            { label: 'Mandarin Chinese', voices: ['zf_xiaoni'] },
            { label: 'Other', voices: ['narrator'] },
        ]);
    });

    test('can be sorted by grade, with unknown grades last', () => {
        const all = ['af_none', 'af_bplus', 'af_b', 'af_bminus', ...voices];
        const grades = new Map([...qualities,
            ['af_bminus', { grade: 'B-' }], ['af_b', { grade: 'B' }], ['af_bplus', { grade: 'B+' }]]);
        expect(LocalVoice.groupServerVoices(all, grades, 'quality')[0].voices).toEqual([
            'af_heart', 'af_bplus', 'af_b', 'af_bminus', 'af_sky', 'am_adam', 'af_none', 'ax_name_tuned']);
        expect(LocalVoice.groupServerVoices(all, grades, 'name')[0].voices).toEqual([
            'af_b', 'af_bminus', 'af_bplus', 'af_heart', 'af_none', 'af_sky', 'am_adam', 'ax_name_tuned']);
    });

    test.each([
        [[], ''],
        [['af_sky', 'bf_emma', 'am_adam'], ''],
        [['ef_dora', 'em_alex'], ''],
        [['ef_dora', 'af_sky'], /as Spanish, the language of the first one/],
        [['bf_emma', 'zf_xiaoni'], /as English, /],
        [['narrator', 'af_sky'], /in the language of the first one/],
    ])('a mix of %j has the right note', (ids, expected) => {
        expect(LocalVoice.mixedLanguageNote(ids)).toEqual(expected instanceof RegExp ? expect.stringMatching(expected) : expected);
    });
});
