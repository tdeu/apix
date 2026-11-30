// src/adapters/hedera/discover.ts
//
// Hedera discovery reads for `apix map draft`: resolve the identifiers a
// repository holds (EVM addresses, public keys) to the ledger's own ids, through
// the public mirror node. Read-only, no keys. Every read reports its status;
// "not found" is data, never an exception.
//
// Endpoints (checked against testnet on 28 Nov 2026, responses recorded in
// __fixtures__): GET /contracts/{0x…} returns the contract (contract_id);
// GET /accounts?account.publickey={hex} lists the accounts with that key;
// GET /accounts/{0x…} returns the account with that EVM address.

import { ChainDiscovery, NetworkName, Resolved, AccountsForKey, ReadStatus } from '../../chain/adapter';
import { MirrorClient, MirrorOptions, GetResult } from './mirror';

interface MirrorContract { contract_id?: string }
interface MirrorAccount { account?: string; deleted?: boolean }
interface MirrorAccountList { accounts?: MirrorAccount[]; links?: { next?: string | null } }

const ENTITY_ID = /^\d+\.\d+\.\d+$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PUBLIC_KEY_HEX = /^[0-9a-fA-F]{64,66}$/;

function status(result: GetResult<unknown>): ReadStatus {
  if (result.state === 'ok') return { state: 'ok' };
  if (result.state === 'not-found') return { state: 'not-found' };
  return { state: 'error', reason: result.reason };
}

export class HederaDiscovery implements ChainDiscovery {
  readonly network: NetworkName;
  private readonly mirror: MirrorClient;

  constructor(options: MirrorOptions | MirrorClient) {
    this.mirror = options instanceof MirrorClient ? options : new MirrorClient(options);
    this.network = this.mirror.network;
  }

  async resolveContract(idOrAddress: string): Promise<Resolved> {
    if (!ENTITY_ID.test(idOrAddress) && !EVM_ADDRESS.test(idOrAddress)) {
      return { read: { state: 'error', reason: `"${idOrAddress}" is neither a contract id nor an EVM address` } };
    }
    const result = await this.mirror.get<MirrorContract>(`/contracts/${idOrAddress.toLowerCase()}`);
    if (result.state !== 'ok') return { read: status(result) };
    const id = result.body.contract_id;
    if (typeof id !== 'string' || !ENTITY_ID.test(id)) {
      return { read: { state: 'error', reason: `the mirror node returned no contract id for ${idOrAddress}` } };
    }
    return { read: { state: 'ok' }, id };
  }

  async accountsForPublicKey(publicKey: string): Promise<AccountsForKey> {
    if (!PUBLIC_KEY_HEX.test(publicKey)) {
      return { read: { state: 'error', reason: 'not a raw public key in hex' }, accountIds: [], more: false };
    }
    const result = await this.mirror.get<MirrorAccountList>(`/accounts?account.publickey=${publicKey.toLowerCase()}&limit=25`);
    // An empty list is "no account", not "not found": the query itself succeeded
    if (result.state === 'not-found') return { read: { state: 'ok' }, accountIds: [], more: false };
    if (result.state !== 'ok') return { read: status(result), accountIds: [], more: false };
    const accounts = Array.isArray(result.body.accounts) ? result.body.accounts : [];
    const accountIds = accounts
      .filter(a => a.deleted !== true && typeof a.account === 'string' && ENTITY_ID.test(a.account))
      .map(a => a.account as string);
    return { read: { state: 'ok' }, accountIds, more: Boolean(result.body.links?.next) };
  }

  async accountForEvmAddress(address: string): Promise<Resolved> {
    if (!EVM_ADDRESS.test(address)) return { read: { state: 'error', reason: `"${address}" is not an EVM address` } };
    const result = await this.mirror.get<MirrorAccount>(`/accounts/${address.toLowerCase()}`);
    if (result.state !== 'ok') return { read: status(result) };
    const id = result.body.account;
    if (typeof id !== 'string' || !ENTITY_ID.test(id)) {
      return { read: { state: 'error', reason: `the mirror node returned no account id for ${address}` } };
    }
    if (result.body.deleted === true) return { read: { state: 'not-found' } };
    return { read: { state: 'ok' }, id };
  }
}
