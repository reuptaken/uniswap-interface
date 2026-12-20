import baseConfig from './vitest.config'

/** Fork tests: real transactions on local anvil copies of live chains. Run with `bunx vitest run -c vitest.fork.config.ts`; the unit tests skip them. */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: ['scripts/**/*.fork.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
}
