module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    moduleFileExtensions: ['ts', 'js'],
    transform: {
        '^.+\\.(ts|js|mjs)$': 'ts-jest',
    },
    transformIgnorePatterns: [
        'node_modules/(?!(@trystero-p2p|trystero)/)'
    ],
    testMatch: ['**/tests/**/*.test.ts'],
    moduleNameMapper: {
        '^obsidian$': '<rootDir>/tests/__mocks__/obsidian.ts',
    },
    testTimeout: 2000
    
};
