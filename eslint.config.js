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
          ],
          patterns: [
            {
              group: ['react-native/*', 'expo-*', '@expo/*', '*/modules/wt-engine*'],
              message:
                'src/core must remain platform-neutral and must not import React Native or Expo packages.',
            },
          ],
        },
      ],
    },
  },
]);
