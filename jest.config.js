module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  transform: {
    '^.+\\.ts$': ['ts-jest', {
      diagnostics: false,
    }],
  },
  transformIgnorePatterns: [
    'node_modules/(?!node-fetch)',
  ],
  extensionsToTreatAsEsm: ['.ts'],
    moduleNameMapper: {
    '^@noble/hashes/(sha512|crypto)$': '<rootDir>/node_modules/@noble/hashes/$1.js',
    '^@noble/hashes/(.*)$': '<rootDir>/node_modules/@noble/hashes/sha256.js',
    '^bun:ffi$': '<rootDir>/src/__mocks__/bun_ffi.ts',
  },
  testTimeout: 60000 
};
 
