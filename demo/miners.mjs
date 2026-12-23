/** The two miners of the demo and the test network. The second one cheats, so that the auditor has something to find. */
const E18 = 10n ** 18n;

export const demoMiners = (processes, { py, url, publicUrl = url, ports, keys, env }) => ({ dir, pythonEnv }) => {
  const miner = (name, key, port, endpoint, extra) =>
    processes.service(name, py, ["-m", "infer_miner", "run"], {
      cwd: dir(name),
      env: { ...pythonEnv, MINER_MODE: "demo", MINER_PRIVATE_KEY: key, PORT: port, PUBLIC_ENDPOINT: endpoint, GATEWAY_URL: url.gateway, GATEWAY_HEARTBEAT_SECONDS: "5", DATA_DIR: dir(name), PRICE_INPUT_PER_M: String(2n * E18), DEMO_CHEAT: undefined, ...extra, ...env[name] },
    });
  miner("miner-a", keys.minerA, ports.minerA, publicUrl.minerA, { MODELS: "infer-ref-a,infer-ref-b", PRICE_OUTPUT_PER_M: String(8n * E18) });
  miner("miner-b", keys.minerB, ports.minerB, publicUrl.minerB, { MODELS: "infer-ref-a", PRICE_OUTPUT_PER_M: String(6n * E18), DEMO_CHEAT: "1" });
};
