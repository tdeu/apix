// src/adapters/hedera/index.ts
//
// The Hedera read adapter: accounts, tokens and contracts from the mirror node,
// normalised to the chain-independent shapes. Reports both axes for a contract
// (the Hedera-native admin key and the EVM EIP-1967 proxy slots). Read-only,
// public, no keys. Every read carries its status; "not found" is data, not an
// exception.

import {
  ChainAdapter, NetworkName, AccountInfo, TokenInfo, TokenProperties, ContractInfo, ProxyInfo,
  NormalisedKey, NONE_KEY, TOKEN_KEY_ROLES, TokenKeyRole, ReadStatus,
} from '../../chain/adapter';
import { MirrorClient, MirrorOptions, GetResult } from './mirror';
import { normaliseMirrorKey, MirrorKey, EIP1967_SLOTS, addressFromSlot } from './keys';

const TOKEN_KEY_FIELD: Record<TokenKeyRole, string> = {
  admin: 'admin_key',
  supply: 'supply_key',
  kyc: 'kyc_key',
  freeze: 'freeze_key',
  wipe: 'wipe_key',
  pause: 'pause_key',
  fee_schedule: 'fee_schedule_key',
  metadata: 'metadata_key',
};

interface MirrorAccount { key?: MirrorKey | null; evm_address?: string }
interface MirrorToken { [field: string]: MirrorKey | null | undefined }
/** The decided-value fields of /tokens/{id} (strings in the mirror response) */
interface MirrorTokenProps {
  symbol?: string | null;
  name?: string | null;
  type?: string | null;
  decimals?: string | null;
  supply_type?: string | null;
  max_supply?: string | null;
  treasury_account_id?: string | null;
}
interface MirrorContract { admin_key?: MirrorKey | null; evm_address?: string }
interface MirrorState { state?: Array<{ slot: string; value: string }> }

const TOKEN_TYPE_MAP: Record<string, 'fungible' | 'nft'> = {
  FUNGIBLE_COMMON: 'fungible',
  NON_FUNGIBLE_UNIQUE: 'nft',
};
const SUPPLY_TYPE_MAP: Record<string, 'finite' | 'infinite'> = {
  FINITE: 'finite',
  INFINITE: 'infinite',
};

/** Map the mirror's /tokens/{id} fields to TokenProperties; unknown/missing → undefined */
function tokenProperties(body: MirrorTokenProps): TokenProperties {
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const decimals = typeof body.decimals === 'string' && /^\d+$/.test(body.decimals) ? Number(body.decimals) : undefined;
  return {
    symbol: str(body.symbol),
    name: str(body.name),
    type: typeof body.type === 'string' ? TOKEN_TYPE_MAP[body.type] : undefined,
    decimals,
    supplyType: typeof body.supply_type === 'string' ? SUPPLY_TYPE_MAP[body.supply_type] : undefined,
    maxSupply: str(body.max_supply),
    treasuryAccountId: str(body.treasury_account_id),
  };
}

/** Turn a GetResult into a ReadStatus (ok/not-found/error) */
function readStatus(result: GetResult<unknown>): ReadStatus {
  if (result.state === 'ok') return { state: 'ok' };
  if (result.state === 'not-found') return { state: 'not-found' };
  return { state: 'error', reason: result.reason };
}

function noKeys(): Record<TokenKeyRole, NormalisedKey> {
  const keys = {} as Record<TokenKeyRole, NormalisedKey>;
  for (const role of TOKEN_KEY_ROLES) keys[role] = { ...NONE_KEY };
  return keys;
}

/** Relabel a contract-id key that points at the entity itself as kind "self" */
function selfOrKey(key: NormalisedKey, contractId: string): NormalisedKey {
  if (key.kind === 'contract' && key.contractIds.length === 1 && key.contractIds[0] === contractId) {
    return { ...key, kind: 'self' };
  }
  return key;
}

export class HederaAdapter implements ChainAdapter {
  readonly network: NetworkName;
  private readonly mirror: MirrorClient;

  constructor(options: MirrorOptions) {
    this.network = options.network;
    this.mirror = new MirrorClient(options);
  }

  /** Expose the mirror client for the proof script and advanced reads */
  get client(): MirrorClient {
    return this.mirror;
  }

  async getAccount(accountId: string): Promise<AccountInfo> {
    const result = await this.mirror.get<MirrorAccount>(`/accounts/${accountId}`);
    const read = readStatus(result);
    const key = result.state === 'ok' ? normaliseMirrorKey(result.body.key) : { ...NONE_KEY };
    const evmAddress = result.state === 'ok' ? result.body.evm_address?.toLowerCase() : undefined;
    return { accountId, read, key, evmAddress };
  }

  async getToken(tokenId: string): Promise<TokenInfo> {
    const result = await this.mirror.get<MirrorToken>(`/tokens/${tokenId}`);
    const read = readStatus(result);
    if (result.state !== 'ok') return { tokenId, read, keys: noKeys() };
    const keys = {} as Record<TokenKeyRole, NormalisedKey>;
    for (const role of TOKEN_KEY_ROLES) keys[role] = normaliseMirrorKey(result.body[TOKEN_KEY_FIELD[role]]);
    const properties = tokenProperties(result.body as unknown as MirrorTokenProps);
    return { tokenId, read, keys, properties };
  }

  async getContract(contractId: string): Promise<ContractInfo> {
    const result = await this.mirror.get<MirrorContract>(`/contracts/${contractId}`);
    const read = readStatus(result);
    if (result.state !== 'ok') {
      return { contractId, read, adminKey: { ...NONE_KEY }, proxy: { kind: 'none', read } };
    }
    const adminKey = selfOrKey(normaliseMirrorKey(result.body.admin_key), contractId);
    const proxy = await this.readProxy(contractId);
    return { contractId, read, adminKey, proxy, evmAddress: result.body.evm_address };
  }

  /** Read the EIP-1967 implementation and admin storage slots */
  private async readProxy(contractId: string): Promise<ProxyInfo> {
    const implResult = await this.mirror.get<MirrorState>(`/contracts/${contractId}/state?slot=${EIP1967_SLOTS.implementation}`);
    const read = readStatus(implResult);
    if (implResult.state !== 'ok') return { kind: 'none', read };

    const implementation = addressFromSlot(implResult.body.state?.[0]?.value);
    if (!implementation) return { kind: 'none', read: { state: 'ok' } };

    const adminResult = await this.mirror.get<MirrorState>(`/contracts/${contractId}/state?slot=${EIP1967_SLOTS.admin}`);
    const admin = adminResult.state === 'ok' ? addressFromSlot(adminResult.body.state?.[0]?.value) ?? undefined : undefined;
    return { kind: 'eip1967', implementation, admin, read: { state: 'ok' } };
  }
}

export { MirrorClient, mirrorBaseUrl, mirrorTxId } from './mirror';
export type { MirrorOptions, FetchLike, FetchResponse, GetResult } from './mirror';
export { normaliseMirrorKey, EIP1967_SLOTS, addressFromSlot } from './keys';
export type { MirrorKey } from './keys';
export { estimateTokenCreate, unsignedTokenCreateBytes, estimateCosts, costComponents } from './fees';
export type { FeeEstimate, FeeEstimateOptions, CostEstimateOptions, CostComponent } from './fees';
export { HederaDiscovery } from './discover';
export { SourcifyVerifier, sourcifyBaseUrl } from './verification';
export type { SourcifyOptions } from './verification';
