// src/chain/costs.ts
//
// Chain-independent types for the launch cost engine (APIX-60): "what will these
// operations cost?", priced by the network itself. The Hedera implementation is
// estimateCosts in src/adapters/hedera/fees.ts. `apix ready` (APIX-40) is the
// intended caller; nothing here decides what to price or how to show it.

import { NetworkName } from './adapter';

/**
 * The operations the engine can price. `count` is always a number of
 * transactions: 1,000 `nft-mint` with nftsPerMint 10 is 10,000 NFTs.
 */
export const COST_OPERATIONS = [
  'token-create',         // fungible token
  'nft-create',           // non-fungible token (with a supply key)
  'token-mint',           // fungible mint
  'nft-mint',             // params: nftsPerMint, nftMetadataBytes
  'token-associate',      // one token
  'hbar-transfer',        // one sender, one receiver
  'token-transfer',       // one token, one sender, one receiver
  'account-create',
  'topic-create',
  'topic-message-submit', // params: messageBytes
  'schedule-create',      // wrapping an HBAR transfer
  'contract-create',      // params: bytecodeBytes, gas
  'contract-execute',     // params: gas
] as const;
export type CostOperation = (typeof COST_OPERATIONS)[number];

export interface CostParams {
  /** topic-message-submit: bytes per message (default 100, at most 1024) */
  messageBytes?: number;
  /** nft-mint: metadata bytes per NFT (default 100, at most 100) */
  nftMetadataBytes?: number;
  /** nft-mint: NFTs minted per transaction (default 1, at most 10) */
  nftsPerMint?: number;
  /** contract-create: size of the compiled bytecode in bytes (binary, not hex). Required. */
  bytecodeBytes?: number;
  /**
   * contract-create / contract-execute: gas used per transaction, e.g. from the
   * mirror's POST /contracts/call with estimate: true. Required: without it the
   * line is unavailable (gas is never guessed).
   */
  gas?: number;
}

export interface CostItem {
  operation: CostOperation;
  /** Number of transactions (a positive integer) */
  count: number;
  params?: CostParams;
}

/** network: the fee estimate endpoint priced it. gas estimate: gas × the network's gas price. */
export type PricedBy = 'network' | 'gas estimate';

/** One transaction or charge that makes up a single operation (e.g. FileCreate inside contract-create) */
export interface CostPart {
  label: string;
  /** How many of this part one operation needs (e.g. 3 FileAppend chunks) */
  count: number;
  unitUsd: number;
  unitHbar: number;
  pricedBy: PricedBy;
}

export interface CostLine {
  operation: CostOperation;
  count: number;
  /** The params actually priced, defaults filled in */
  params: CostParams;
  unitUsd: number;
  unitHbar: number;
  totalUsd: number;
  totalHbar: number;
  /** "gas estimate" when any part of the line is priced from gas */
  pricedBy: PricedBy;
  parts: CostPart[];
}

export interface UnavailableCost {
  item: CostItem;
  reason: string;
}

export interface CostExchangeRate {
  centEquivalent: number;
  hbarEquivalent: number;
  /** US cents per HBAR */
  centsPerHbar: number;
  /** When the network published the rate (ISO 8601) */
  asOf: string;
  /** When the rate stops applying (ISO 8601) */
  expiresAt: string;
  /** When the engine read it (ISO 8601) */
  fetchedAt: string;
}

export interface CostPlan {
  network: NetworkName;
  /** Absent when it could not be read: then every item is unavailable */
  exchangeRate?: CostExchangeRate;
  lines: CostLine[];
  /** Sum of the priced lines only */
  totals: { usd: number; hbar: number };
  unavailable: UnavailableCost[];
  /** false when anything is unavailable: the totals are then a lower bound */
  complete: boolean;
}
