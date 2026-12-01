import { configDefaults, defineConfig } from 'vitest/config'

const conditions = ['source', 'node', 'development|production']

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          execArgv: ['--expose-gc'],
          include: ['apps/*/test/**/*.test.ts', 'packages/*/test/**/*.test.ts', 'proof/test/**/*.test.ts', 'bench/test/**/*.test.ts', 'tools/test/*.test.ts'],
          exclude: [...configDefaults.exclude, '**/*.db.test.ts', '**/*.harness.test.ts', '**/*.spicedb.test.ts', '**/*.e8.test.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'db',
          include: ['apps/*/test/**/*.db.test.ts', 'packages/*/test/**/*.db.test.ts', 'proof/test/**/*.db.test.ts', 'bench/test/**/*.db.test.ts'],
          testTimeout: 30_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'harness',
          include: ['proof/test/**/*.harness.test.ts'],
          testTimeout: 900_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'spicedb',
          include: ['bench/test/**/*.spicedb.test.ts'],
          testTimeout: 900_000,
        },
      },
      {
        extends: true,
        test: {
          name: 'e8',
          include: ['proof/test/**/*.e8.test.ts'],
          testTimeout: 21_600_000,
        },
      },
    ],
  },
})
