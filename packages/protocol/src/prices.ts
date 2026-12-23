/** SPEC section 12. */
export function turnCost(inputTokens: bigint | number, outputTokens: bigint | number, priceInPerM: bigint, priceOutPerM: bigint): bigint {
  const raw = BigInt(inputTokens) * priceInPerM + BigInt(outputTokens) * priceOutPerM;
  return (raw + 999_999n) / 1_000_000n;
}
export const COMPUTE_METHOD = "2pt/v1";
/** SPEC section 11: 2 x parameters x tokens. An estimate, recorded with its method id. */
export function estimateFlops(parameters: bigint | number, inputTokens: bigint | number, outputTokens: bigint | number): bigint {
  return 2n * BigInt(parameters) * (BigInt(inputTokens) + BigInt(outputTokens));
}
/**
 * Most input tokens a request can honestly be billed for without running its tokenizer. Byte-level tokenizers never
 * produce more tokens than bytes; the allowance covers role markers and the tool preamble chat templates add.
 */
export function maxInputTokens(canonicalRequestBytes: number, messages: number): number {
  return canonicalRequestBytes + 16 * messages + 512;
}
