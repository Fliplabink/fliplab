#!/usr/bin/env bash
# Builds every image in the repository from the repo root, to check that the Dockerfiles work. Nothing is pushed.
set -euo pipefail
cd "$(dirname "$0")/../.."
found=0
while IFS= read -r file; do
  found=1
  name="infer-$(basename "$(dirname "$file")")"
  echo "== $name ($file)"
  # The web image refuses to build without a chain id. The others ignore it.
  docker build --build-arg NEXT_PUBLIC_CHAIN_ID=31337 --file "$file" --tag "$name:check" .
done < <(git ls-files -co --exclude-standard -- '*Dockerfile' | sort)
[ "$found" = 1 ] || { echo "No Dockerfile found" >&2; exit 1; }
