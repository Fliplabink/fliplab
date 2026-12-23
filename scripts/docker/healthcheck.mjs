// Container health check: exits 0 when GET /health on $PORT (or the given default port) answers {"ok":true}.
const port = process.env.PORT || process.argv[2];
try {
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
  process.exit(res.ok && (await res.json()).ok === true ? 0 : 1);
} catch {
  process.exit(1);
}
