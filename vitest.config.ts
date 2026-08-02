import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    hookTimeout: 30_000,
    testTimeout: 30_000,
    fileParallelism: false,
    setupFiles: ["./tests/setup.ts"],
  },
});
