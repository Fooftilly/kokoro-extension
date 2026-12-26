module.exports = {
    testEnvironment: 'jsdom',
    transform: {
        // Not in a .babelrc: Stryker would load it into its own Babel 8, which refuses Babel 7 presets.
        '^.+\\.jsx?$': ['babel-jest', { presets: [['@babel/preset-env', { targets: { node: 'current' } }]] }],
    },
};
