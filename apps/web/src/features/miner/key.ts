import { getAddress, isAddress, type Address } from "viem";

export type KeyInput = { address: Address | null; error?: string; /** The text looks like a private key or a recovery phrase and must not stay on the page. */ secret?: true };

/** Reads the public address of a mining key. It never returns or repeats what looks like a secret. */
export function readKey(text: string, owner: string | undefined): KeyInput {
  const t = text.trim();
  if (/[0-9a-f]{64}/i.test(t.replace(/\s/g, "")) || /^([a-z]{3,8}\s+){11,}[a-z]{3,8}$/i.test(t))
    return { address: null, secret: true, error: "That looks like a private key or a recovery phrase, so the field was cleared. Never share it, not with this page and not with anybody. Enter only the address, which is 0x followed by 40 characters." };
  if (!t) return { address: null };
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return { address: null, error: "An address is 0x followed by 40 characters." };
  if (!isAddress(t)) return { address: null, error: "This address has a typing mistake: its capital letters do not match. Copy it again from the miner software." };
  if (/^0x0{40}$/.test(t)) return { address: null, error: "This address belongs to nobody." };
  if (owner && t.toLowerCase() === owner.toLowerCase()) return { address: null, error: "This is the wallet you are connected with. The mining key must be a different one." };
  return { address: getAddress(t) };
}
