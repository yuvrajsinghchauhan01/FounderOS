import type { Config } from 'jest';

const config: Config = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        tsconfig: {
          // Allow tests to import from src without strict rootDir enforcement
          rootDir: '.',
        },
        // Skip full type-checking during tests for faster compilation
        // and to avoid OOM from large third-party type definitions (e.g. googleapis)
        isolatedModules: true,
      },
    ],
  },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^googleapis$': '<rootDir>/tests/__mocks__/googleapis.ts',
  },
  collectCoverageFrom: ['src/**/*.ts', '!src/index.ts', '!src/migrations/**'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
};

export default config;
