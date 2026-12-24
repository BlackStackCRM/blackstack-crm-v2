import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.js'],
    exclude: ['license-server/**', 'node_modules/**', 'tests/e2e/**', 'tests/playwright/**',
      // Browser suites require the isolated Playwright harness and its
      // E2E_PORT/DB_PATH contract; they are run by npm run test:e2e.
      'tests/**/*.e2e.test.js',
      // FIX (vitest collection): these are Playwright specs (require('@playwright/test')
      // browser tests against a live server on port 3100), not Vitest unit tests.
      // Vitest cannot collect them — exclude them from the unit run like the
      // other browser suites above; they run via their own Playwright config.
      'tests/audit-affected.test.js', 'tests/audit-affected2.test.js',
      'tests/audit-rapid-nav.test.js', 'tests/audit-rapid-nav2.test.js',
      'tests/audit-sidebar-pages.test.js',
      'tests/wallet-subscription-e2e.test.js', 'tests/wallet-subscription-rapid.test.js',
      // These files use Node's built-in test runner and are invoked by
      // `npm run test:native`, not collected by Vitest.
      // auth-failure-diagnosis + runtime-env-repair run as plain node scripts
      // (they manage their own env isolation; vitest's shared worker would
      // leak their process.env mutations across suites).
      'tests/auth-failure-diagnosis.test.js',
      'tests/runtime-env-repair.test.js',
      'tests/audit-opening-balance.test.js',
      'tests/create-ledger-account.regression.test.js',
      'tests/update-account-is-group.test.js',
      'tests/first-user-setup.test.js',
      'tests/accounting-complete.test.js',
      'tests/accounting-e2e.test.js',
      'tests/tax-gst.test.js'
    ],
    pool: 'forks',
    testTimeout: 300000,
    hookTimeout: 300000,
    environment: 'node',
    globals: true,
  },
});
