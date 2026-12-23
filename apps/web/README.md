# web

Next.js app: landing page, docs and dashboard. Names, colours and links come from `src/config/brand.ts`, long copy from
`src/config/copy.ts`, docs from `src/content/docs`. The component kit is described in `src/components/KIT.md`.

- `pnpm --filter @infer/web dev | build | start | test | typecheck`
- `pnpm --filter @infer/web brand` redraws the wordmark, mark and share image. Run it after changing the name or colours
- `pnpm --filter @infer/web whitepaper` makes `public/fliplab-whitepaper.pdf` from `src/content/whitepaper.md`, which the `/whitepaper` page
  shows. Run it after changing the text, a test compares the two. It needs a Chromium: `npx playwright install chromium`
- `pnpm --filter @infer/web docs:text <folder>` writes the docs with names and settings filled in, for readers outside the app
- Settings are listed in `.env.example` and checked in `next.config.ts`. Without `NEXT_PUBLIC_CHAIN_ID` the build targets the local
  chain 31337 and the default local ports
- Contract addresses are read from `deployments/<chainId>.json` when building. Build again after a deployment. A mainnet build
  without the file fails, unless `ALLOW_MISSING_DEPLOYMENT=1`
- The demo wallet is compiled in only for chain 31337 with `NEXT_PUBLIC_DEMO=1`, the faucet form only for test networks.
  `scripts/check-demo-code.mjs` runs after each build and fails it otherwise
- `NEXT_DIST_DIR` builds into another folder. Builds outside `.next` skip type checks, so run `typecheck` as well

The fonts are Hanken Grotesk and Geist Mono, under the SIL Open Font License (`src/fonts/OFL.txt`).
