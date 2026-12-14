import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";
import { deferredEntries } from "./deferred-entries";

export default defineConfig({
  plugins: [deferredEntries()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // Like the server suite, run against workspace source before the first build.
      "@roughdraft/rfm": fileURLToPath(
        new URL("../rfm/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    // Large editor fixtures parse real documents. Bound cross-file contention
    // on shared hosts; each concurrency test still runs its own actors.
    maxWorkers: 4,
    coverage: {
      provider: "v8",
      reportsDirectory: "../../coverage/app",
      exclude: [
        "dist/**",
        "test/**",
        "src/**/*.test.ts",
        "src/**/*.test.tsx",
        "src/types.d.ts",
      ],
      thresholds: {
        lines: 60,
        functions: 60,
        branches: 50,
        statements: 60,
      },
    },
    environment: "jsdom",
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "test/**/*.test.ts",
      "test/**/*.test.tsx",
    ],
  },
});
