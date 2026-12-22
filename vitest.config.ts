import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@\//,
        replacement: fileURLToPath(new URL("./apps/dashboard/src/", import.meta.url)),
      },
    ],
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    coverage: {
      provider: "v8",
      include: ["apps/*/src/**/*.ts", "packages/*/src/**/*.ts"],
      exclude: [
        "**/*.test.ts",
        "**/*.d.ts",
        // Process entrypoints: wiring only, exercised by the Compose and smoke checks.
        "apps/*/src/index.ts",
        "packages/db/src/cli.ts",
        "packages/db/src/seed-cli.ts",
      ],
      reporter: ["text-summary", "text", "html"],
      // Floor a few points under the measured baseline (Vitest 4 counting); raise it as coverage grows.
      thresholds: { lines: 82, statements: 79, functions: 82, branches: 66 },
    },
  },
});
