# evidence

Content-addressed store for evidence bundles. `sha256(bytes)` is the name; uploads are hashed while they are written and
become visible only when the hash matches.

- `PUT /evidence/:sha256hex` needs an `Upload` signature (SPEC section 4) by the miner of `x-infer-work`. Anyone may upload
  content whose hash is already recorded on chain, without a signature. New content: 201; already stored: 200.
- 12 signed uploads (4 per miner) and 4 without a signature (2 per IP address) run at once; more get 503. An upload slower than 32 KiB/s after
  10 s, or longer than 10 minutes, is cut off. Set `TRUST_PROXY_HOPS` behind a proxy, or all callers count as one address.
- `GET` and `HEAD /evidence/:sha256hex` are public.
- Storage is `EVIDENCE_DIR` by default, or an S3-compatible bucket when `EVIDENCE_BUCKET_URL` (`https://endpoint/bucket`),
  `EVIDENCE_BUCKET_KEY` and `EVIDENCE_BUCKET_SECRET` are set.
- Retention: an object is deleted when every work that refers to it is past its challenge deadline plus the retention
  period in `packages/config`, and none has an open dispute. Chain errors never lead to a deletion.

Run: `pnpm --filter @infer/evidence build && node services/evidence/dist/index.js`. Test: `pnpm --filter @infer/evidence test`.
