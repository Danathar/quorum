import { defineConfig } from "vitest/config";

// Every metric the CI "Coverage summary" step reports must also appear in the thresholds
// block below: a metric the block does not name is display-only, so a head with
// never-invoked functions can pass the lines gate (#431).
export const COVERAGE_THRESHOLD_PERCENT = 90;

// The thresholds above are totals over all of src/, which average an untested file away (#472),
// so each file also has a floor of its own. Branches get a lower one because several files
// already sit below 90 on branches; raise it as they improve.
export const PER_FILE_BRANCH_FLOOR_PERCENT = 70;

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The executable entry only wires process signals and exit codes to cli.main, which is tested
      // directly; scripts/smoke.mjs asserts that wiring against the built bundle.
      exclude: ["src/bin.ts"],
      reporter: ["text", "json-summary", "lcov"],
      thresholds: {
        lines: COVERAGE_THRESHOLD_PERCENT,
        branches: COVERAGE_THRESHOLD_PERCENT,
        functions: COVERAGE_THRESHOLD_PERCENT,
        statements: COVERAGE_THRESHOLD_PERCENT,
        // Not a glob key such as "src/**/*.ts": vitest checks a glob's files as one total.
        perFile: {
          lines: COVERAGE_THRESHOLD_PERCENT,
          branches: PER_FILE_BRANCH_FLOOR_PERCENT,
          functions: COVERAGE_THRESHOLD_PERCENT,
          statements: COVERAGE_THRESHOLD_PERCENT,
        },
      },
    },
  },
});
