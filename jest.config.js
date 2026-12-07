const esmOnly = "archiver|zip-stream|compress-commons|crc32-stream|is-stream";

/** @type {import('jest').Config} */
export default {
  preset: "ts-jest",
  testEnvironment: "node",
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
  },
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      { diagnostics: { ignoreCodes: [151002] } },
    ],
    [`/node_modules/(${esmOnly})/.+\\.js$`]: [
      "ts-jest",
      { diagnostics: false, tsconfig: { allowJs: true, module: "commonjs", esModuleInterop: true, isolatedModules: true } },
    ],
  },
  transformIgnorePatterns: [`/node_modules/(?!(${esmOnly})/)`],
  testMatch: ["<rootDir>/tests/**/*.test.ts"],
  collectCoverageFrom: [
    "src/**/*.ts",
    "!src/index.ts",
    "!src/check-node-version.ts",
  ],
  coverageThreshold: {
    global: {
      lines: 75,
      branches: 80,
      functions: 88,
      statements: 75,
    },
  },
};
