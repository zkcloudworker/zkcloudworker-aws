export type SupportedChain = "mina:devnet" | "mina:mainnet";

export function isSupportedChain(value: unknown): value is SupportedChain {
  return value === "mina:devnet" || value === "mina:mainnet";
}

export function normalizeChain(value: unknown): SupportedChain | undefined {
  if (value === "mina:devnet" || value === "devnet") return "mina:devnet";
  if (value === "mina:mainnet" || value === "mainnet") return "mina:mainnet";
  return undefined;
}

export function chainName(chain: unknown): "devnet" | "mainnet" | undefined {
  if (chain === "mina:devnet" || chain === "devnet") return "devnet";
  if (chain === "mina:mainnet" || chain === "mainnet") return "mainnet";
  return undefined;
}
