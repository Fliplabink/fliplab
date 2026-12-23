# Web kit

Import UI from `@/components/ui`. Pages in `src/app/(app)/` get the dashboard shell, wallet and query client from the group layout; do not add providers.
Colours come from `brand.theme` as Tailwind names: `bg fg accent muted panel danger ok line line-strong raised`. The default Tailwind palette is off. Square corners, no shadows.
Build into your own folder: `NEXT_DIST_DIR=.next-features npx next build`, then `NEXT_DIST_DIR=.next-features npx next start -p <port>`.

## UI

| Component | Props |
|---|---|
| `Button` | `variant` primary (default), secondary, ghost, danger; `size` sm, md, lg; `busy`; all button attributes |
| `LinkButton` | next/link props + `variant`, `size` |
| `PageHeader` | `title`, `description?`, `badges?`, `actions?`. Renders the page's `h1` |
| `Panel` | `title?` (h2), `actions?`, `flush?` (no padding, use around `Table`), `className?` |
| `Stat` | `label`, `value` (null or undefined shows a dash), `hint?` |
| `Table` | `head` (list of `Th`), `caption` (required, for screen readers), `children` (plain `<tr>`), `maxHeight?`, `stack?`. Sticky header. Below 640px it scrolls sideways, or with `stack` shows each row as a block |
| `Th`, `Td` | cell attributes + `num` for right-aligned numbers. `Td` also takes `label`, shown in stacked rows |
| `Chip` | `tone` neutral, accent, ok, danger, muted; `title?` |
| `ProofChip` | `status: ProofStatus \| null`, `challengeDeadline?` |
| `DemoBadge` | `label?` (default "Demo miner"). Next to everything a demo miner served |
| `AuditReport` | none. In the `PageHeader` of every screen that moves tokens |
| `OperatorBadge` | none. When `operatorAdjudicated` is true |
| `Copyable` | `value`, `display?`, `label?` |
| `HashLink` | `hash`, `href?`, `full?`, `copy?` (default true), `label?` |
| `AddressLink` | `address`, `internal?` (app path instead of the explorer), `full?`, `copy?` |
| `TxLink` | `hash`, `full?`, `copy?` |
| `Field` | `label`, `hint?`, `error?`, one control as child. Wires id and aria |
| `Input`, `Select`, `Textarea` | native attributes. Use inside `Field`, or pass `aria-label` |
| `Tabs` | `items: {id,label,content}[]`, `label`, `value?`, `onChange?` |
| `EmptyState` | `title`, `children?`, `action?`. Say what to do next, no numbers |
| `NotOpen` | `title`, `children`, `actions?`, `solid?`. In place of a whole page that cannot work yet. `MarketGate` shows it on every marketplace page while there is no deployment |
| `ErrorState` | `error?`, `title?`, `onRetry?` |
| `Skeleton` | `lines?` |
| `Modal` | `open`, `onClose`, `title`, `children`, `side?`. Native dialog |
| `Countdown` | `to` unix seconds, `done?`, `prefix?` |
| `TimeAgo` | `at` unix seconds |
| `useNow(ms?)` | browser unix time, null on the server |

## Lib

- `@/lib/format`: `formatAmount(value, {decimals=18, maxFraction=4, symbol})`, `parseAmount(text, decimals=18): bigint | null`, `formatUnix(s, {time?})`, `formatFlops(v)`, `formatInt(v)`, `formatBps(bps)`, `formatDuration(s)`, `shortHash(h, lead, tail)`. All accept null and show a dash.
- `@/lib/api`: `apiGet<T>(path, {base?, method?, body?, headers?, signal?, timeoutMs?})` throws `ApiError {status, code, message}`; `useApi<T>(path | null, {enabled?, refetchInterval?, base?, staleTime?})` is a react-query result; `apiUrl`, `gatewayUrl`, `marketplaceUrl`, `faucetUrl` (empty when unset). Paths include `/v1`.
- `@/lib/deployment`: `getDeployment(): Deployment | null`; `useContracts()` gives `null` or `{MinerRegistry: {address, abi}, ...}`. Spread into wagmi: `useReadContract({...c?.StakingPool, functionName: "stakedOf", args: [a], query: {enabled: !!c}})`.
- `@/lib/chain`: `chain`, `chainId`, `isLocalChain`, `isTestnet`, `explorerUrl`, `txUrl(h)`, `addressUrl(a)`, `rpcUrls`.
- `@/lib/env`: `env` (typed public settings, `env.demo`).
- `@/lib/errors`: `explainError(e, abis?)` gives one plain sentence.
- `@/lib/wallet`: `ConnectButton {size?, label?}`; `RequireWallet {children, reason?}` handles no wallet and wrong network; `useWallet()` gives `address, isConnected, wrongNetwork, switchNetwork, disconnect, publicClient, walletClient, ethBalance, tokenBalance, isDemoWallet, connectorId, refresh`. Use `walletClient.signTypedData` for EIP-712.
- `@/lib/tx`:

```tsx
const tx = useTx();
const done = await tx.run({
  label: "Open channel",
  contract: "ComputeChannel",           // or { address, abi }
  functionName: "openChannel",
  args: [miner, modelHash, deposit, expiry],
  approve: { spender: "ComputeChannel", amount: deposit }, // optional; token? defaults to the product token
});
if (done) { done.hash; done.receipt; done.result /* return value from the simulation, here channelId */ }
<Button busy={tx.busy} ... />
<TxStatus tx={tx} />
```

`run` never throws: it returns null and `TxStatus` shows the reason. It simulates, estimates cost, sends, waits, then refreshes all queries. `tx.reset()` clears the status.
`done.result` can differ from the mined value if someone else's transaction lands first; read ids from `done.receipt.logs` (viem `parseEventLogs`) when they matter.

`motion` is installed; prefer CSS. Never print the product name or ticker by hand: use `brand` and `copy`.
