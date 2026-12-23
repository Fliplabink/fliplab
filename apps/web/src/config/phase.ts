import { ownIds } from "@infer/config";

/** True when this build is for our own chain. Before that, the marketplace runs on Robinhood Chain. */
export const onOwnChain = ownIds.includes(Number(process.env.NEXT_PUBLIC_CHAIN_ID));
