import type { CreateConnectorFn } from "wagmi";
/** Stands in for a connector that this build does not include. */
export const createOptionalConnector = (): CreateConnectorFn | null => null;
export const topUpLocalEth = async (_address: string): Promise<boolean> => false;
