import { defineConfig } from "vitest/config";
// One file at a time: the network tests share one compiler cache.
export default defineConfig({ test: { testTimeout: 60_000, hookTimeout: 180_000, fileParallelism: false } });
