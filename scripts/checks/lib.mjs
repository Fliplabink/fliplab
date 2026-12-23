import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", ".next", ".turbo", ".state", "coverage", "test-results", "playwright-report", ".lighthouseci",
  "evidence-data", "faucet-data", "__pycache__", ".venv", ".pytest_cache", ".ruff_cache", "broadcast", ".vercel",
]);
// Vendored Solidity libraries, build output and side builds; the checks themselves have to name what they look for.
const SKIP_PATHS = [/^packages\/contracts\/(lib|out|cache)(-[^/]*)?$/, /(^|\/)(out|cache|\.next)-[^/]*$/, /^packages\/contracts\/(out|cache)$/, /^scripts\/checks$/, /\.egg-info$/];
const SKIP_FILES = /(^|\/)(pnpm-lock\.yaml|.*\.tsbuildinfo|\.env|\.env\.(?!example$).*)$/;
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|pdf|zip|gz|wasm|bin|gguf|safetensors|npz|npy|mp4|webm)$/i;

/** Every text file the project owns, as {path, text, lines}. Paths use forward slashes. */
export function loadFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      const path = relative(root, full).split(sep).join("/");
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !SKIP_PATHS.some((r) => r.test(path))) walk(full);
      } else if (e.isFile() && !SKIP_FILES.test(path) && !BINARY.test(path)) {
        let text;
        try {
          if (statSync(full).size > 8 * 1024 * 1024) continue;
          text = readFileSync(full, "utf8");
        } catch (err) {
          if (err.code === "ENOENT") continue; // removed while walking
          throw err;
        }
        if (!text.includes("\0")) out.push({ path, text, lines: text.split("\n") });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|sol|css|sh|toml|ya?ml|sql|html)$|(^|\/)Dockerfile[^/]*$/;
const TEST = /(^|\/)(tests?|__tests__|e2e|fixtures|mocks)\/|\.(test|spec)\.[a-z]+$|\.t\.sol$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/;
export const isTest = (path) => TEST.test(path);
export const isProductionSource = (path) => CODE.test(path) && !isTest(path);

/** One finding per matching line. `patterns` is a list of [regex, message]. */
export function grep(files, patterns) {
  const out = [];
  for (const f of files)
    f.lines.forEach((line, i) => {
      for (const [re, message] of patterns) if (re.test(line)) out.push({ file: f.path, line: i + 1, message });
    });
  return out;
}
export const at = (f, index) => f.text.slice(0, index).split("\n").length;
