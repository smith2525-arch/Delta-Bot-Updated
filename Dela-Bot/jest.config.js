/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  moduleNameMapper: {
    '^@api/(.*)$':        '<rootDir>/src/api/$1',
    '^@strategies/(.*)$': '<rootDir>/src/strategies/$1',
    '^@types/(.*)$':      '<rootDir>/src/types/$1',
    '^@utils/(.*)$':      '<rootDir>/src/utils/$1',
    '^@main/(.*)$':       '<rootDir>/src/main/$1',
    '^@renderer/(.*)$':   '<rootDir>/src/renderer/$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', {
      isolatedModules: true,
      tsconfig: {
        module: 'CommonJS',
        moduleResolution: 'node',
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        strict: false,
        noImplicitAny: false,
        types: ['jest', 'node'],
        baseUrl: '.',
        paths: {
          '@api/*':        ['src/api/*'],
          '@strategies/*': ['src/strategies/*'],
          '@types/*':      ['src/types/*'],
          '@utils/*':      ['src/utils/*'],
          '@main/*':       ['src/main/*'],
          '@renderer/*':   ['src/renderer/*'],
        },
      },
    }],
  },
};
