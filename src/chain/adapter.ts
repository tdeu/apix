// src/chain/adapter.ts
//
// The chain-independent read interface. `apix check` and the watcher talk to a
// ChainAdapter, never to a specific network's API, so a second chain (an EVM
// adapter) can be added later without touching the callers. Hedera is the first
// implementation (src/adapters/hedera).

/** A network a map and an adapter target. Kept in step with the map's networks. */
export type NetworkName = 'testnet' | 'mainnet';

/** The token key roles an adapter reads, matching the production map. */
export const TOKEN_KEY_ROLES = ['admin', 'supply', 'kyc', 'freeze', 'wipe', 'pause', 'fee_schedule', 'metadata'] as const;
export type TokenKeyRole = (typeof TOKEN_KEY_ROLES)[number];

/**
 * A key as read from the chain, normalised across curves and shapes:
 * - none: no key is set (the power does not exist)
 * - single: one public key
 * - threshold: a KeyList / ThresholdKey (m of n); publicKeys/contractIds are its leaves
 * - contract: the key is a contract id (another contract controls it)
 * - self: the key is the entity's own contract id — it is controlled by itself,
 *   so there is no external admin. Reported distinctly so it is never read as
 *   "no admin", even though it compares like "none".
 */
export type KeyKind = 'none' | 'single' | 'threshold' | 'contract' | 'self';

export interface NormalisedKey {
  kind: KeyKind;
  /** Leaf ED25519/ECDSA public keys, lowercase hex (raw, DER prefix stripped) */
  publicKeys: string[];
  /** Leaf contract-id keys (contractID / delegatable_contract_id), e.g. "0.0.123" */
  contractIds: string[];
  /** m, for a threshold/KeyList key (n-of-n for a plain KeyList) */
  threshold?: number;
}

export type ReadState = 'ok' | 'not-found' | 'error';

/** Whether an entity could be read, and why not. Never a silent gap. */
export interface ReadStatus {
  state: ReadState;
  /** Present when state is "error": what went wrong (secrets never appear here) */
  reason?: string;
}

export interface AccountInfo {
  accountId: string;
  read: ReadStatus;
  /** The account's key ("none" when unreadable) */
  key: NormalisedKey;
  /** The account's EVM address (lowercase), when known — for proxy-admin checks */
  evmAddress?: string;
}

/**
 * On-chain token values the map can record and check. Present only when the
 * token read is ok; any single field is undefined when the chain response did
 * not provide it or gave an unexpected value (never guessed).
 */
export interface TokenProperties {
  symbol?: string;
  name?: string;
  type?: 'fungible' | 'nft';
  decimals?: number;
  supplyType?: 'finite' | 'infinite';
  /** Smallest-unit cap as a string ("0" for an infinite supply); never a number */
  maxSupply?: string;
  treasuryAccountId?: string;
}

export interface TokenInfo {
  tokenId: string;
  read: ReadStatus;
  /** Every role; a role with no key on-chain is kind "none" */
  keys: Record<TokenKeyRole, NormalisedKey>;
  /** Decided values read from the chain; present only when read is ok */
  properties?: TokenProperties;
}

/** EVM proxy facts, read from storage (EIP-1967), orthogonal to the Hedera admin key */
export interface ProxyInfo {
  /** none: not an EIP-1967 proxy (empty implementation slot). eip1967: it is. */
  kind: 'none' | 'eip1967';
  /** EVM implementation address, when a proxy */
  implementation?: string;
  /** EVM admin address from the EIP-1967 admin slot (zero/absent when unset) */
  admin?: string;
  /** Whether the storage slots could be read */
  read: ReadStatus;
}

export interface ContractInfo {
  contractId: string;
  read: ReadStatus;
  /** Hedera-native admin key (entity-level); "none" when the contract is immutable */
  adminKey: NormalisedKey;
  /** EVM proxy / upgrade axis */
  proxy: ProxyInfo;
  /** The contract's EVM address, when known */
  evmAddress?: string;
}

/** Read-only view of a chain. All reads report their status; none throw for "not found". */
export interface ChainAdapter {
  readonly network: NetworkName;
  getAccount(accountId: string): Promise<AccountInfo>;
  getToken(tokenId: string): Promise<TokenInfo>;
  getContract(contractId: string): Promise<ContractInfo>;
}

export const NONE_KEY: NormalisedKey = { kind: 'none', publicKeys: [], contractIds: [] };

/** A lookup that resolves to one entity id, or to none ("not found" is data) */
export interface Resolved {
  read: ReadStatus;
  /** The entity id, when read is ok */
  id?: string;
}

/** The accounts whose key is exactly one public key */
export interface AccountsForKey {
  read: ReadStatus;
  /** Matching account ids (deleted accounts excluded), when read is ok */
  accountIds: string[];
  /** More accounts exist than were listed: treat as "several" */
  more: boolean;
}

/**
 * Discovery reads used to draft a production map (`apix map draft`): turn the
 * identifiers an app's repository holds (EVM addresses, public keys) into the
 * chain's own ids. Separate from ChainAdapter, which check and the watcher use.
 */
export interface ChainDiscovery {
  readonly network: NetworkName;
  /** A contract id (0.0.N) or EVM address (0x…) to the contract's id */
  resolveContract(idOrAddress: string): Promise<Resolved>;
  /** The accounts whose key is this single public key (lowercase hex) */
  accountsForPublicKey(publicKey: string): Promise<AccountsForKey>;
  /** An EVM address (0x…) to the account that has it */
  accountForEvmAddress(address: string): Promise<Resolved>;
}

/**
 * Whether a contract's source is publicly verified (APIX-55). Separate from
 * ChainAdapter: it reads a verification service, not the chain, and is optional.
 * - verified: the service has a source match (match is its label, e.g. "exact_match")
 * - unverified: the service answered that it has no match
 * - error: no answer could be had (reason says why); never read as either
 */
export interface ContractVerification {
  state: 'verified' | 'unverified' | 'error';
  match?: string;
  reason?: string;
}

export interface ContractVerifier {
  readonly network: NetworkName;
  /** Where a person can see the verification, for messages */
  readonly serviceName: string;
  verification(contract: ContractInfo): Promise<ContractVerification>;
}
