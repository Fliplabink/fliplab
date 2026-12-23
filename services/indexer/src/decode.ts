import { contractNames, type ContractName, type Deployment } from "@infer/config";
import { decodeEventLog, type Abi, type Hex, type Log } from "viem";
import type { EventArgs } from "./schema.js";

export type AbiMap = Record<ContractName, Abi>;
export type RawEvent = {
  seq: number; blockNumber: number; logIndex: number; blockHash: Hex; txHash: Hex; at: number;
  contract: ContractName; address: Hex; name: string; args: EventArgs; workId: Hex | null; disputeId: Hex | null;
};

export const SEQ_STRIDE = 1_000_000;
export const seqOf = (block: number, logIndex: number) => block * SEQ_STRIDE + logIndex;

/** Contract strings are untrusted: Postgres text and jsonb cannot hold NUL, and lone surrogates break encoders. */
const cleanText = (s: string) => s.replaceAll("\u0000", "").toWellFormed();
const isHexValue = (type: string) => type === "address" || type.startsWith("bytes");

function encodeArg(type: string, value: unknown): string | boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint" || typeof value === "number") return value.toString();
  if (typeof value === "string") return isHexValue(type) ? value.toLowerCase() : cleanText(value);
  return JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : typeof v === "string" ? cleanText(v) : v));
}

export function addressBook(d: Deployment): Map<string, ContractName> {
  return new Map(contractNames.map((n) => [d.contracts[n].toLowerCase(), n]));
}

const hash = (v: string | boolean | undefined): Hex | null => (typeof v === "string" && /^0x[0-9a-f]{64}$/.test(v) ? (v as Hex) : null);

/** Returns null for a topic the ABI does not know. */
export function decodeLog(log: Log, book: Map<string, ContractName>, abis: AbiMap, at: number): RawEvent | null {
  const contract = book.get(log.address.toLowerCase());
  if (!contract || log.blockNumber === null || log.logIndex === null || !log.blockHash || !log.transactionHash) return null;
  const abi = abis[contract];
  let name: string;
  let raw: Record<string, unknown>;
  try {
    const d = decodeEventLog({ abi, data: log.data, topics: log.topics });
    if (!d.eventName) return null;
    name = d.eventName;
    raw = (d.args ?? {}) as unknown as Record<string, unknown>;
  } catch {
    return null;
  }
  const inputs = abi.find((x) => x.type === "event" && x.name === name && x.inputs.length === Object.keys(raw).length);
  const types = new Map((inputs && "inputs" in inputs ? inputs.inputs : []).map((i) => [i.name, i.type]));
  const args: EventArgs = {};
  for (const [k, v] of Object.entries(raw)) args[k] = encodeArg(types.get(k) ?? "", v);
  const blockNumber = Number(log.blockNumber);
  return {
    seq: seqOf(blockNumber, log.logIndex), blockNumber, logIndex: log.logIndex, blockHash: log.blockHash,
    txHash: log.transactionHash, at, contract, address: log.address.toLowerCase() as Hex, name, args,
    workId: hash(args.workId) ?? hash(args.sessionId) ?? hash(args.channelId), disputeId: hash(args.disputeId),
  };
}
