/** Models the network knows how to check. `tolerance` is calibrated per model and hardware (docs/proofs.md). */
export type ModelConfig = {
  modelId: string;
  /** SPEC section 5: sha256 over the sorted per-file sha256 manifest. */
  modelHash: `0x${string}`;
  parameters: number;
  contextLength: number;
  toolCalls: boolean;
  tolerance: { maxExpMismatches: number; maxMantissaMean: number; maxMantissaMedian: number };
  demo: boolean;
  sourceUrl: string | null;
};
export { models } from "./models.data.js";
