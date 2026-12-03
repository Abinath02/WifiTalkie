const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');
const prettierConfig = require('eslint-config-prettier');

module.exports = defineConfig([
  expoConfig,
  prettierConfig,
  {
    ignores: ['dist/*', 'android/*', 'ios/*', '.expo/*', 'node_modules/*'],
  },
  {
    files: ['src/core/**/*.{ts,tsx,js,jsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'react-native',
              message: 'src/core must remain pure TypeScript and must not import react-native.',
            },
            {
              name: 'expo',
              message: 'src/core must remain pure TypeScript and must not import expo.',
            },
            {
              name: 'crypto',
              message:
                'src/core must not import Node crypto; use @noble/* and injected RandomSource.',
            },
            {
              name: 'node:crypto',
              message:
                'src/core must not import node:crypto; use @noble/* and injected RandomSource.',
            },
          ],
          patterns: [
            {
              group: ['react-native/*', 'expo-*', '@expo/*', '*/modules/wt-engine*'],
              message:
                'src/core must remain platform-neutral and must not import React Native or Expo packages.',
            },
            {
              group: ['node:*'],
              message: 'src/core must remain Hermes-safe and must not import Node built-ins.',
            },
            {
              regex: '^(?!\\./|\\.\\./|@noble/)',
              message:
                'src/core may only import @noble/* as external dependencies (plus relative imports).',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'crypto',
          message: 'src/core must not use global crypto; inject RandomSource instead.',
        },
      ],
      'no-restricted-properties': [
        'error',
        {
          object: 'Math',
          property: 'random',
          message: 'src/core must not use Math.random; inject RandomSource instead.',
        },
        {
          object: 'Date',
          property: 'now',
          message: 'src/core must not use Date.now; inject time (nowMs/nowSec) instead.',
        },
        {
          object: 'globalThis',
          property: 'crypto',
          message: 'src/core must not use globalThis.crypto; inject RandomSource instead.',
        },
      ],
    },
  },
]);
