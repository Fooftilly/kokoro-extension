// Mutation testing (#225): `npm run mutation`. Changes one thing at a time in the
// files below and checks that a test notices. Advisory, there is no threshold.
export default {
    // Add a file only once its tests are meant to pin its behavior down.
    mutate: ['audio-manager.js', 'pcm-wav.js', 'server-audio-playback-start.js'],
    testRunner: 'jest',
    jest: { configFile: 'jest.config.js' },
    coverageAnalysis: 'perTest',
    buildCommand: 'node scripts/prepare-mutation-tests.mjs',
    reporters: ['clear-text', 'json', 'html', 'progress-append-only'], // into reports/mutation
    clearTextReporter: { logTests: false },
    cleanTempDir: 'always', // Jest would find the tests in a copy that is left behind.
};
