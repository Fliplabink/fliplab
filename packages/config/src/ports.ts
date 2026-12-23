/** Default local ports, used by the demo stack and .env.example files. */
export const ports = {
  anvil: 8545, web: 3000, gateway: 4001, api: 4002, evidence: 4003, marketplace: 4004, mcp: 4005, faucet: 4006,
  keeper: 4007, auditor: 4008, indexer: 4009, minerA: 4101, minerB: 4102, postgres: 5433,
} as const;
