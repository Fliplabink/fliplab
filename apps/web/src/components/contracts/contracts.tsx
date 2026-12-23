"use client";
import { denyList } from "@infer/config";
import { AddressLink, EmptyState, Panel, Table, Td, Th } from "@/components/ui";
import { addressUrl, chain } from "@/lib/chain";
import { getDeployment } from "@/lib/deployment";
import { formatInt, formatUnix } from "@/lib/format";
import { contractNotes } from "./describe";

export function Contracts() {
  const d = getDeployment();
  return (
    <div className="grid gap-6">
      <Panel flush title={`${chain.name}, chain ${chain.id}`} actions={d && <span className="text-xs text-muted">Deployed {formatUnix(d.deployedAt)}, from block {formatInt(d.startBlock)}</span>}>
        {!d && <div className="border-b border-line"><EmptyState title="Contracts are not deployed on this network yet">Addresses appear here once a deployment is recorded. Below is what each contract will do.</EmptyState></div>}
        <Table maxHeight="none" caption="Contracts and their addresses" head={<><Th>Contract</Th>{d && <Th>Address</Th>}<Th>What it does</Th>{d && addressUrl("0x") && <Th>Source</Th>}</>}>
          {contractNotes.map(([name, note]) => {
            const address = d?.contracts[name];
            const url = address && addressUrl(address);
            return (
              <tr key={name}>
                <Td className="font-bold">{name}</Td>
                {address && <Td><AddressLink address={address} /></Td>}
                <Td className="min-w-48 whitespace-normal sm:min-w-72 text-muted">{note}</Td>
                {url && <Td><a href={`${url}?tab=contract`} target="_blank" rel="noreferrer" className="underline underline-offset-4 hover:text-accent">Check on explorer</a></Td>}
              </tr>
            );
          })}
        </Table>
      </Panel>
      {d && d.dealTokens.length > 0 && (
        <Panel flush title="Tokens allowed in hash-locked deals">
          <Table caption="Deal tokens" head={<><Th>Token</Th><Th>Address</Th><Th num>Decimals</Th></>}>
            {d.dealTokens.map((t) => <tr key={t.address}><Td>{t.symbol}</Td><Td><AddressLink address={t.address} /></Td><Td num>{t.decimals}</Td></tr>)}
          </Table>
        </Panel>
      )}
      <Panel flush title="Never accepted">
        <Table caption="Denied tokens" head={<><Th>Address</Th><Th>Reason</Th></>}>
          {denyList.map((t) => <tr key={t.address}><Td><AddressLink address={t.address} /></Td><Td className="min-w-40 whitespace-normal text-muted">{t.reason}</Td></tr>)}
        </Table>
      </Panel>
    </div>
  );
}
