module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  env: {
    es2022: true,
    node: true,
    browser: true,
  },
  ignorePatterns: [
    'node_modules/**',
    'archive/**',
    '.workspaces/**',
    'main.js',
    'styles.css',
  ],
  // Downgrade pre-existing legacy violations outside src/core to warnings during M0-M1
  // so `npm run lint` stays green before Slice 9 removes legacy adapters/UI.
  rules: {
    'no-empty': 'warn',
    'no-useless-escape': 'warn',
    'no-case-declarations': 'warn',
    'prefer-const': 'warn',
    '@typescript-eslint/ban-ts-comment': 'warn',
    '@typescript-eslint/no-empty-function': 'warn',
    '@typescript-eslint/no-explicit-any': 'warn',
    '@typescript-eslint/no-inferrable-types': 'warn',
    '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
    '@typescript-eslint/no-require-imports': 'warn',
  },
  overrides: [
    {
      files: ['src/core/**/*.ts'],
      rules: {
        'no-empty': 'error',
        'no-useless-escape': 'error',
        'no-case-declarations': 'error',
        'prefer-const': 'error',
        '@typescript-eslint/ban-ts-comment': 'error',
        '@typescript-eslint/no-empty-function': 'error',
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/no-require-imports': 'error',
        '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
        'no-restricted-imports': [
          'error',
          {
            paths: [
              {
                name: 'obsidian',
                message: 'src/core must not import obsidian. Inject a port from src/core/ports.ts instead.',
              },
              {
                name: 'svelte',
                message: 'src/core must not import svelte.',
              },
            ],
            patterns: [
              {
                group: ['svelte/*'],
                message: 'src/core must not import svelte.',
              },
              {
                group: ['**/adapters/**', '../adapters/**', '../../adapters/**'],
                message: 'src/core must not import src/adapters.',
              },
              {
                group: ['**/ui/**', '../ui/**', '../../ui/**'],
                message: 'src/core must not import src/ui.',
              },
              {
                group: [
                  '**/utils/logger',
                  '**/utils/logger.*',
                  '../utils/logger',
                  '../../utils/logger',
                ],
                message: 'src/core must not import src/utils/logger; use the Logger port.',
              },
              {
                group: [
                  '**/settings',
                  '**/settings.*',
                  '**/settings-types',
                  '**/settings-types.*',
                ],
                message: 'src/core must not import settings modules.',
              },
              {
                group: ['**/main', '**/main.*'],
                message: 'src/core must not import src/main.',
              },
            ],
          },
        ],
      },
    },
  ],
};
