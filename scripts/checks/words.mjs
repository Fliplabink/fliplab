import { grep, isProductionSource, isTest } from "./lib.mjs";

const banned = [
  "unhackable", "military[- ]grade", "guaranteed", "risk[- ]free", "trustless[- ]inference", "fully[- ]verified", "passive[- ]income", "profit(?:s|able|ability)?",
];
export const bannedWords = {
  name: "banned-words",
  what: "No claims the project cannot support, and no profit language",
  // Tests may quote the words to assert that they are absent.
  run: (files) => grep(files.filter((f) => !isTest(f.path)), banned.map((w) => [new RegExp(`\\b${w}\\b`, "i"), `banned wording: /${w}/`])),
  plants: [
    { "docs/a.md": "ok\nReturns are Guaranteed here\n" }, { "apps/web/src/a.tsx": "<p>A risk free way</p>\n" }, { "packages/a/b.ts": "// military-grade\n" }, { "services/x/a.ts": 'const t = "fully verified";\n' },
    { "a.md": "unhackable\n" }, { "a.md": "trustless inference\n" }, { "a.md": "passive income\n" }, { "a.md": "Make a profit\n" },
  ],
  clean: { "docs/a.md": "Guarantee nothing. Spot-checked by samples.\n", "apps/web/test/a.test.ts": "const words = /unhackable/;\n" },
};

/** The product name comes from brand.ts, the environment or params, so that a rename is one edit. */
// apps/web/public/brand/ is drawn from brand.ts by apps/web/scripts/gen-brand.mjs. apps/web/public/files/ is built by miner/one-file/build.py.
const brandExempt = (p) => /(^|\/)config\//.test(p) || /^docs\//.test(p) || /^deployments\//.test(p) || /^apps\/web\/public\/(brand|files)\//.test(p) || ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"].includes(p);
export const brandGrep = {
  name: "brand",
  what: 'The product name and ticker appear only in config/, deploy config and docs/',
  run: (files) => grep(files.filter((f) => !brandExempt(f.path)), [[/Fliplab/, "product name outside config/"], [/\bFLIP\b/, "token symbol outside config/"]]),
  plants: [{ "apps/web/src/app/page.tsx": "x\n<h1>Fliplab</h1>\n" }, { "packages/cli/src/a.ts": 'const s = "$FLIP";\n' }],
  clean: { "apps/web/src/config/brand.ts": 'export const name = "Fliplab"; const s = "FLIP";\n', "docs/a.md": "Fliplab\n", "a.ts": "// flip a bit\n" },
};

export const placeholders = {
  name: "placeholders",
  what: "No unfinished markers or stand-in data in production source",
  run: (files) => grep(files.filter((f) => isProductionSource(f.path)), [[/\b(TODO|FIXME)\b/, "unfinished marker"], [/mock|dummy|lorem/i, "stand-in data"]]),
  plants: [{ "services/a/src/a.ts": "ok\n// TODO later\n" }, { "miner/a.py": "x = 1  # FIXME\n" }, { "apps/web/src/a.tsx": "const useMockData = 1;\n" }, { "packages/contracts/src/A.sol": "// dummy\n" }, { "apps/web/src/b.tsx": "<p>Lorem ipsum</p>\n" }],
  clean: { "services/a/test/a.test.ts": "const mock = 1; // TODO\n", "packages/contracts/test/A.t.sol": "contract MockA {}\n", "miner/tests/test_a.py": "dummy = 1\n" },
};

export const envExamples = {
  name: "env-examples",
  what: ".env.example files hold variable names only",
  run: (files) =>
    files
      .filter((f) => f.path.endsWith(".env.example"))
      .flatMap((f) => f.lines.flatMap((l, i) => (/^\s*(#.*)?$|^[A-Z][A-Z0-9_]*=$/.test(l.replace(/\r$/, "")) ? [] : [{ file: f.path, line: i + 1, message: "only NAME= lines and comments are allowed" }]))),
  plants: [{ "services/a/.env.example": "A=\nKEY=secret\n" }, { ".env.example": "export A=\n" }],
  clean: { "services/a/.env.example": "# comment\nA=\n\nB_2=\n" },
};
