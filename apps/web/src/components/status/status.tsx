"use client";
import type { ServiceStatus } from "@infer/protocol";
import { useBlock } from "wagmi";
import { Chip, ErrorState, Panel, Skeleton, Stat, Table, Td, Th, TimeAgo } from "@/components/ui";
import { useApi } from "@/lib/api";
import { chain, homeChain, isOwnChain, started } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { formatInt } from "@/lib/format";

export function Status() {
  const { data: s, error, refetch, isPending } = useApi<ServiceStatus>("/v1/status", { refetchInterval: 10_000 });
  const block = useBlock({ chainId: chain.id, query: { enabled: started, refetchInterval: 10_000, retry: 1 } });
  const cell = "p-4 sm:p-5";
  const open = getDeployment() !== null;
  return (
    <div className="grid gap-6">
      <Panel flush title={chain.name}>
        <div className="grid gap-0 sm:grid-cols-3">
          <Stat className={cell} label="Chain, asked from your browser" value={!started ? "Not started" : block.data ? "Answering" : block.isError ? "Not answering" : "Checking"} hint={block.data ? <>Block {formatInt(block.data.number)}, <TimeAgo at={Number(block.data.timestamp)} /></> : undefined} />
          {open && <Stat className={cell} label="Indexer" value={s ? (s.lagBlocks === null ? "Unknown lag" : `${formatInt(s.lagBlocks)} blocks behind`) : null} hint={s ? `Indexed to block ${formatInt(s.indexedBlock)}` : undefined} />}
          {open && <Stat className={cell} label="Reward reserve" value={s ? (s.reserveFunded ? "Funded" : "Not funded") : null} hint={s && !s.reserveFunded ? isOwnChain ? "New coins arrive with every block" : `No rewards are paid here. They start on ${homeChain.name}` : undefined} />}
        </div>
      </Panel>
      <Panel flush title="Services">
        {isPending ? <Skeleton /> : error ? <ErrorState title="The read API did not answer" error={error} onRetry={() => void refetch()} /> : (
          <Table caption="Service health" head={<><Th>Service</Th><Th>State</Th><Th num>Answer time</Th></>}>
            {s.services.map((x) => (
              <tr key={x.name}><Td>{x.name}</Td><Td><Chip tone={x.ok ? "ok" : "danger"}>{x.ok ? "Answering" : "Not answering"}</Chip></Td><Td num>{x.latencyMs === null ? "—" : `${formatInt(Math.round(x.latencyMs))} ms`}</Td></tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
