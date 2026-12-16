module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    moduleFileExtensions: ['ts', 'js', 'mjs'],
    transform: {
        '^.+\\.(ts|js|mjs)$': 'ts-jest',
    },
    transformIgnorePatterns: [
        'node_modules/(?!(@trystero-p2p|trystero|@noble)/)'
    ],
    testMatch: ['**/tests/**/*.test.ts'],
    testPathIgnorePatterns: ['/node_modules/', '/archive/'],
    moduleNameMapper: {
        '^obsidian$': '<rootDir>/tests/__mocks__/obsidian.ts',
    },
    testTimeout: 20000
};
