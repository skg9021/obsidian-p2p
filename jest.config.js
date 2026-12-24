module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    moduleFileExtensions: ['ts', 'js', 'mjs'],
    transform: {
        '^.+\\.(ts|js|mjs)$': 'ts-jest',
    },
    transformIgnorePatterns: [
        'node_modules/(?!(@noble)/)'
    ],
    testMatch: ['**/tests/**/*.test.ts'],
    testPathIgnorePatterns: ['/node_modules/', '/archive/', '/.workspaces/'],
    moduleNameMapper: {
        '^obsidian$': '<rootDir>/tests/__mocks__/obsidian.ts',
    },
    testTimeout: 20000
};
