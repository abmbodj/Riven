import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'
import tseslint from 'typescript-eslint'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import iconButtonLabel from './eslint-rules/icon-button-label.js'

export default defineConfig([
  globalIgnores(['dist', 'ios', 'coverage']),
  // Local rules (eslint-rules/). Registered for every file so `--rule riven/...` works on
  // any staged file; the rules only act on JSX.
  { plugins: { riven: { rules: { 'icon-button-label': iconButtonLabel } } } },
  {
    files: ['vite.config.js', 'playwright.config.js'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.node,
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
    },
  },
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      'no-unused-vars': ['error', {
        varsIgnorePattern: '^[A-Z_]|^motion$',
        argsIgnorePattern: '^[A-Z_]',
      }],
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  {
    // TypeScript (new and converted files). Same React rules as JS plus typescript-eslint's
    // recommended set; tsc (npm run typecheck) does the type checking.
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^_' }],
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  {
    // Every interactive control needs an accessible name: icon-only and colour-swatch
    // buttons must carry aria-label (health audit #15). Composite widgets and form fields
    // are labelled by other means and are skipped.
    files: ['**/*.{jsx,tsx}'],
    plugins: { 'jsx-a11y': jsxA11y },
    rules: {
      // warn repo-wide (80 existing, health audit #15); pre-commit and PR CI make it an
      // error for every file you touch, so the count only goes down.
      'riven/icon-button-label': 'warn',
      'jsx-a11y/control-has-associated-label': ['error', {
        ignoreElements: ['audio', 'canvas', 'embed', 'input', 'textarea', 'tr', 'video', 'select', 'label', 'th', 'td'],
        ignoreRoles: ['grid', 'listbox', 'menu', 'menubar', 'radiogroup', 'row', 'tablist', 'toolbar', 'tree', 'treegrid'],
        depth: 4,
      }],
    },
  },
])
