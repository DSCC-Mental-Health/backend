'use strict';

// Lint rules for the backend (run by `npm run lint` and in CI).
// Kept to ESLint's recommended set so it flags real mistakes (undefined
// names, unreachable code, unused variables) rather than style.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/', 'coverage/'] },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      // `catch (err) {}` and `(req, res, next)` handlers are common here.
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
    },
  },
];
