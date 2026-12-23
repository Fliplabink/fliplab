import path from "node:path";
import { defineConfig } from "vitest/config";
export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  oxc: { jsx: { runtime: "automatic" } },
  test: { include: ["test/**/*.test.{ts,tsx}", "src/**/*.test.{ts,tsx}"], env: { NEXT_PUBLIC_CHAIN_ID: "31337", NEXT_PUBLIC_RPC_PRIMARY: "http://127.0.0.1:1" } },
});
