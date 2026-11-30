// src/map/draft/build.ts
//
// Steps 2 and 3 of `apix map draft`: read the chain for the entities found in
// the repository, and turn each on-chain key into a map entry. The draft
// describes the chain as it is; it never decides that a setup is correct, and
// it never writes a value it could not establish:
//
//   on-chain key                         in the draft
//   none                                 role: none
//   single, exactly one account          a holder for that account
//   single, no account or several        role left out + "# review" comment
//   threshold, every leaf matched        a multisig holder (threshold, members)
//   threshold with unmatched leaves      role left out + comment (m, n, leaves)
//   self (the contract itself)           admin_key: none + comment
//   another contract                     role left out + comment
//   EIP-1967 proxy, admin is an account  upgrade: { by } + "add timelock" comment
//   not a proxy                          upgrade: none
//
// Contracts: the schema reads a missing admin_key or upgrade as "none", so a
// contract role that cannot be established is not left out; the whole contract
// is kept out of the draft and listed for review instead.
//
// Any read that fails (not "not found") stops the draft with the entity named.

import {
  ChainAdapter, ChainDiscovery, NetworkName, NormalisedKey, TOKEN_KEY_ROLES, TokenKeyRole, TokenInfo, ContractInfo,
} from '../../chain/adapter';
import { RepoEntity } from './repo';

export interface NetworkReaders {
  adapter: ChainAdapter;
  discovery: ChainDiscovery;
}

/** A read failed: the draft stops rather than guess */
export class DraftReadError extends Error {
  constructor(readonly entity: string, readonly reason: string) {
    super(`Could not read ${entity}: ${reason}. Nothing was written; check the network and try again.`);
  }
}

export type HolderKind = 'person' | 'service' | 'multisig';

export interface DraftHolder {
  name: string;
  kind: HolderKind;
  /** person / service: one account per network */
  account?: Partial<Record<NetworkName, string>>;
  /** multisig */
  threshold?: number;
  members?: string[];
}

/** A value with the comments that explain it */
export interface Noted<T> {
  value?: T;
  /** Comment lines shown above the field (each becomes "# …") */
  notes: string[];
}

export interface DraftToken {
  name: string;
  id: Partial<Record<NetworkName, string>>;
  notes: string[];
  symbol: Noted<string>;
  type: Noted<'fungible' | 'nft'>;
  decimals: Noted<number>;
  supply_type: Noted<'finite' | 'infinite'>;
  max_supply: Noted<string>;
  treasury: Noted<string>;
  keys: Partial<Record<TokenKeyRole, Noted<string>>>;
}

export interface DraftContract {
  name: string;
  id: Partial<Record<NetworkName, string>>;
  notes: string[];
  admin_key: Noted<string>;
  upgrade: Noted<'none' | { by: string }>;
}

export interface Omission {
  entity: string;
  field: string;
  reason: string;
}

export interface Draft {
  holders: DraftHolder[];
  tokens: DraftToken[];
  contracts: DraftContract[];
  /** Fields left out, and why */
  omitted: Omission[];
  /** Entities kept out of the draft entirely, and why */
  excluded: Array<{ entity: string; reason: string }>;
  /** Ids found in the repository but not on the chain */
  notFound: Array<{ entity: string; network: NetworkName }>;
}

const short = (hex: string) => `${hex.slice(0, 6)}…`;
const holderNameFor = (accountId: string) => `account-${accountId.replace(/\./g, '-')}`;

const NAME_PREFIXES = /^(NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|PUBLIC_|HEDERA_)+/;
const NAME_SUFFIXES = /(_TOKEN_ID|_TOKEN|_CONTRACT_ID|_CONTRACT|_ID|_ADDRESS)$/;
const NETWORK_WORDS = /(^|_)(TESTNET|MAINNET)(?=_|$)/g;

/** CREDIT_TOKEN_ID → CREDIT; TOKEN_ID → "" (caller falls back) */
export function nameFromVariable(variable: string): string {
  const upper = variable.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
  let name = upper.replace(NETWORK_WORDS, '').replace(/^_+|_+$/g, '');
  name = name.replace(NAME_PREFIXES, '');
  name = name.replace(NAME_SUFFIXES, '');
  if (/^(TOKEN|CONTRACT|ID)$/.test(name)) return '';
  return name.replace(/^_+|_+$/g, '');
}

class Builder {
  readonly holders = new Map<string, DraftHolder>();
  /** "network:accountId" → holder name */
  private readonly holderByAccount = new Map<string, string>();
  private readonly multisigByShape = new Map<string, string>();
  readonly draft: Draft = { holders: [], tokens: [], contracts: [], omitted: [], excluded: [], notFound: [] };
  private readonly accountCache = new Map<string, Promise<{ ids: string[]; more: boolean }>>();

  constructor(private readonly readers: Partial<Record<NetworkName, NetworkReaders>>, private readonly entities: RepoEntity[]) {}

  private reader(network: NetworkName): NetworkReaders {
    const r = this.readers[network];
    if (!r) throw new Error(`no reader for ${network}`);
    return r;
  }

  /** The holder for an account on a network, created on first use */
  holderForAccount(network: NetworkName, accountId: string): string {
    const key = `${network}:${accountId}`;
    const existing = this.holderByAccount.get(key);
    if (existing) return existing;
    let name = holderNameFor(accountId);
    if (this.holders.has(name)) name = `${name}-${network}`;
    const serviceLike = this.entities.some(e => e.network === network && e.id === accountId && e.serviceLike);
    this.holders.set(name, { name, kind: serviceLike ? 'service' : 'person', account: { [network]: accountId } });
    this.holderByAccount.set(key, name);
    return name;
  }

  private async accountsFor(network: NetworkName, publicKey: string, what: string): Promise<{ ids: string[]; more: boolean }> {
    const key = `${network}:${publicKey}`;
    let pending = this.accountCache.get(key);
    if (!pending) {
      pending = this.reader(network).discovery.accountsForPublicKey(publicKey).then(result => {
        if (result.read.state === 'error') throw new DraftReadError(`the accounts holding ${what} (${network})`, result.read.reason ?? 'error');
        return { ids: result.accountIds, more: result.more };
      });
      this.accountCache.set(key, pending);
    }
    return pending;
  }

  /** One key slot on one network → a holder name, "none", or left out with a reason */
  async decide(network: NetworkName, key: NormalisedKey, what: string): Promise<{ value?: string; note?: string; omitReason?: string }> {
    switch (key.kind) {
      case 'none':
        return { value: 'none' };
      case 'self':
        return { value: 'none', note: 'controlled by the contract itself' };
      case 'contract':
        return { omitReason: `held by contract ${key.contractIds.join(', ')}` };
      case 'single': {
        const pk = key.publicKeys[0];
        const { ids, more } = await this.accountsFor(network, pk, what);
        if (ids.length === 1 && !more) return { value: this.holderForAccount(network, ids[0]) };
        const found = ids.length === 0 ? 'no account has it' : `${more ? 'more than ' + ids.length : ids.length} accounts have it`;
        return { omitReason: `key ${short(pk)} not matched to one account (${found})` };
      }
      case 'threshold': {
        const m = key.threshold ?? key.publicKeys.length + key.contractIds.length;
        const n = key.publicKeys.length + key.contractIds.length;
        const members: string[] = [];
        const unmatched: string[] = key.contractIds.map(id => `contract ${id}`);
        for (const pk of key.publicKeys) {
          const { ids, more } = await this.accountsFor(network, pk, `${what} (a ${m}-of-${n} key)`);
          if (ids.length === 1 && !more) members.push(this.holderForAccount(network, ids[0]));
          else unmatched.push(short(pk));
        }
        if (unmatched.length > 0) return { omitReason: `${m}-of-${n} key, unmatched leaves: ${unmatched.join(', ')}` };
        if (new Set(members).size < 2) return { omitReason: `${m}-of-${n} key whose leaves resolve to fewer than two accounts` };
        return { value: this.multisig(m, members) };
      }
    }
  }

  private multisig(threshold: number, members: string[]): string {
    const sorted = [...new Set(members)].sort();
    const shape = `${threshold}:${sorted.join(',')}`;
    const existing = this.multisigByShape.get(shape);
    if (existing) return existing;
    let name = `multisig-${threshold}-of-${sorted.length}`;
    for (let i = 2; this.holders.has(name); i++) name = `multisig-${threshold}-of-${sorted.length}-${i}`;
    this.holders.set(name, { name, kind: 'multisig', threshold, members: sorted });
    this.multisigByShape.set(shape, name);
    return name;
  }
}

/** Fold one decision per network into one field: agreeing values are kept, the rest left out */
function fold<T>(perNetwork: Array<{ network: NetworkName; value?: T; note?: string; omitReason?: string }>): Noted<T> & { omitReason?: string } {
  const omitted = perNetwork.filter(d => d.omitReason);
  if (omitted.length > 0) {
    const reason = omitted.map(d => (perNetwork.length > 1 ? `${d.network}: ${d.omitReason}` : d.omitReason)).join('; ');
    return { notes: [`review: ${reason}`], omitReason: reason };
  }
  const values = perNetwork.map(d => JSON.stringify(d.value));
  if (new Set(values).size > 1) {
    const reason = `differs by network (${perNetwork.map(d => `${d.network}: ${JSON.stringify(d.value)}`).join(', ')})`;
    return { notes: [`review: ${reason}`], omitReason: reason };
  }
  const notes = [...new Set(perNetwork.map(d => d.note).filter((n): n is string => Boolean(n)))];
  return { value: perNetwork[0].value, notes };
}

function foundNotes(entities: RepoEntity[]): string[] {
  const places = entities.flatMap(e => e.foundAt.map(f => `${f.file}:${f.line} (${f.name}${entities.length > 1 ? `, ${e.network}` : ''})`));
  const notes = [`found in ${[...new Set(places)].join(', ')}`];
  for (const e of entities) if (e.networkAssumed) notes.push(`review: network assumed (${e.network}): no TESTNET/MAINNET in the name and no HEDERA_NETWORK in the file`);
  return notes;
}

function uniqueName(taken: Set<string>, wanted: string): string {
  let name = wanted;
  for (let i = 2; taken.has(name); i++) name = `${wanted}-${i}`;
  taken.add(name);
  return name;
}

/** Group entities of one kind by the map name they will get */
function groupByName(entities: RepoEntity[], nameOf: (e: RepoEntity) => string): Map<string, RepoEntity[]> {
  const groups = new Map<string, RepoEntity[]>();
  for (const e of entities) {
    const name = nameOf(e);
    // One entry per network: a second id for the same name and network is a separate entry
    const list = groups.get(name) ?? [];
    if (list.some(x => x.network === e.network)) {
      let i = 2;
      while (groups.get(`${name}-${i}`)?.some(x => x.network === e.network)) i++;
      groups.set(`${name}-${i}`, [...(groups.get(`${name}-${i}`) ?? []), e]);
    } else {
      groups.set(name, [...list, e]);
    }
  }
  return groups;
}

export async function buildDraft(entities: RepoEntity[], readers: Partial<Record<NetworkName, NetworkReaders>>): Promise<Draft> {
  const networks = Object.keys(readers) as NetworkName[];
  const inScope = entities.filter(e => networks.includes(e.network));
  const b = new Builder(readers, inScope);

  // --- Contracts known only by EVM address: resolve to ids first ---
  const contractEntities: RepoEntity[] = [];
  for (const e of inScope.filter(x => x.kind === 'contract')) {
    if (e.id) { contractEntities.push(e); continue; }
    const label = `contract ${e.contractName ?? e.evmAddress} (${e.evmAddress}, ${e.network})`;
    const resolved = await readers[e.network]!.discovery.resolveContract(e.evmAddress!);
    if (resolved.read.state === 'error') throw new DraftReadError(label, resolved.read.reason ?? 'error');
    if (resolved.read.state === 'not-found') { b.draft.notFound.push({ entity: label, network: e.network }); continue; }
    contractEntities.push({ ...e, id: resolved.id });
  }

  // --- Tokens ---
  const tokenReads = new Map<RepoEntity, TokenInfo>();
  for (const e of inScope.filter(x => x.kind === 'token')) {
    const info = await readers[e.network]!.adapter.getToken(e.id!);
    if (info.read.state === 'error') throw new DraftReadError(`token ${e.id} (${e.network})`, info.read.reason ?? 'error');
    if (info.read.state === 'not-found') { b.draft.notFound.push({ entity: `token ${e.id} (${e.foundAt[0].name})`, network: e.network }); continue; }
    tokenReads.set(e, info);
  }
  const tokenTaken = new Set<string>();
  const tokenGroups = groupByName([...tokenReads.keys()], e => {
    const fromVar = e.foundAt.map(f => nameFromVariable(f.name)).find(Boolean);
    return fromVar || tokenReads.get(e)?.properties?.symbol || `token-${e.id!.replace(/\./g, '-')}`;
  });
  for (const [wanted, group] of tokenGroups) {
    const name = uniqueName(tokenTaken, wanted);
    const token: DraftToken = {
      name, id: {}, notes: foundNotes(group),
      symbol: { notes: [] }, type: { notes: [] }, decimals: { notes: [] }, supply_type: { notes: [] },
      max_supply: { notes: [] }, treasury: { notes: [] }, keys: {},
    };
    for (const e of group) token.id[e.network] = e.id!;
    const props = (pick: (info: TokenInfo) => unknown) => group.map(e => ({ network: e.network, value: pick(tokenReads.get(e)!) }));
    const keepIfKnown = <T>(field: keyof DraftToken, values: Array<{ network: NetworkName; value: unknown }>) => {
      if (values.some(v => v.value === undefined)) return; // never guessed
      const folded = fold(values as Array<{ network: NetworkName; value: T }>);
      (token[field] as Noted<T>) = { value: folded.value as T, notes: folded.notes };
      if (folded.omitReason) b.draft.omitted.push({ entity: `token ${name}`, field: String(field), reason: folded.omitReason });
    };
    keepIfKnown('symbol', props(i => i.properties?.symbol));
    keepIfKnown('type', props(i => i.properties?.type));
    keepIfKnown('decimals', props(i => i.properties?.decimals));
    keepIfKnown('supply_type', props(i => i.properties?.supplyType));
    const finite = group.every(e => tokenReads.get(e)!.properties?.supplyType === 'finite');
    if (finite) keepIfKnown('max_supply', props(i => i.properties?.maxSupply));
    // Treasury: always an account, so it becomes a holder
    const treasuries = group.map(e => ({ network: e.network, accountId: tokenReads.get(e)!.properties?.treasuryAccountId }));
    if (treasuries.every(t => t.accountId)) {
      const folded = fold(treasuries.map(t => ({ network: t.network, value: b.holderForAccount(t.network, t.accountId!) })));
      token.treasury = { value: folded.value, notes: folded.notes };
      if (folded.omitReason) b.draft.omitted.push({ entity: `token ${name}`, field: 'treasury', reason: folded.omitReason });
    }
    for (const role of TOKEN_KEY_ROLES) {
      const decisions = [];
      for (const e of group) {
        decisions.push({ network: e.network, ...(await b.decide(e.network, tokenReads.get(e)!.keys[role], `token ${name}'s ${role} key`)) });
      }
      const folded = fold(decisions);
      token.keys[role] = { value: folded.value, notes: folded.notes };
      if (folded.omitReason) b.draft.omitted.push({ entity: `token ${name}`, field: `keys.${role}`, reason: folded.omitReason });
    }
    b.draft.tokens.push(token);
  }

  // --- Contracts ---
  const contractReads = new Map<RepoEntity, ContractInfo>();
  for (const e of contractEntities) {
    const label = `contract ${e.contractName ?? e.foundAt[0].name} ${e.id} (${e.network})`;
    const info = await readers[e.network]!.adapter.getContract(e.id!);
    if (info.read.state === 'error') throw new DraftReadError(label, info.read.reason ?? 'error');
    if (info.read.state === 'not-found') { b.draft.notFound.push({ entity: label, network: e.network }); continue; }
    if (info.proxy.read.state === 'error') throw new DraftReadError(`${label}'s proxy storage`, info.proxy.read.reason ?? 'error');
    contractReads.set(e, info);
  }
  const contractTaken = new Set<string>();
  const contractGroups = groupByName([...contractReads.keys()], e =>
    e.contractName || e.foundAt.map(f => nameFromVariable(f.name)).find(Boolean) || e.foundAt[0].name);
  for (const [wanted, group] of contractGroups) {
    const name = uniqueName(contractTaken, wanted);
    const adminDecisions = [];
    const upgradeDecisions: Array<{ network: NetworkName; value?: 'none' | { by: string }; note?: string; omitReason?: string }> = [];
    for (const e of group) {
      const info = contractReads.get(e)!;
      adminDecisions.push({ network: e.network, ...(await b.decide(e.network, info.adminKey, `contract ${name}'s admin key`)) });
      if (info.proxy.kind === 'none') {
        upgradeDecisions.push({ network: e.network, value: 'none' });
      } else if (!info.proxy.admin) {
        upgradeDecisions.push({ network: e.network, omitReason: 'EIP-1967 proxy with no admin set' });
      } else {
        const admin = await readers[e.network]!.discovery.accountForEvmAddress(info.proxy.admin);
        if (admin.read.state === 'error') throw new DraftReadError(`contract ${name}'s proxy admin ${info.proxy.admin} (${e.network})`, admin.read.reason ?? 'error');
        if (admin.read.state === 'not-found') {
          upgradeDecisions.push({ network: e.network, omitReason: `proxy admin ${info.proxy.admin} is not an account (a contract, such as a ProxyAdmin?)` });
        } else {
          upgradeDecisions.push({ network: e.network, value: { by: b.holderForAccount(e.network, admin.id!) }, note: 'review: add timelock if the upgrade has one' });
        }
      }
    }
    const admin = fold(adminDecisions);
    const upgrade = fold(upgradeDecisions);
    const reasons = [admin.omitReason && `admin key: ${admin.omitReason}`, upgrade.omitReason && `upgrade: ${upgrade.omitReason}`].filter(Boolean);
    if (reasons.length > 0) {
      // A missing admin_key or upgrade reads as "none": keep the contract out rather than write a wrong value
      b.draft.excluded.push({ entity: `contract ${name} (${group.map(e => `${e.id}, ${e.network}`).join('; ')})`, reason: `${reasons.join('; ')}. Add it to the map by hand once you know who holds it.` });
      continue;
    }
    const contract: DraftContract = {
      name, id: {}, notes: foundNotes(group),
      admin_key: { value: admin.value, notes: admin.notes },
      upgrade: { value: upgrade.value, notes: upgrade.notes },
    };
    for (const e of group) contract.id[e.network] = e.id!;
    b.draft.contracts.push(contract);
  }

  // Keep only holders the draft refers to (a contract kept out may have created one)
  const used = new Set<string>();
  for (const t of b.draft.tokens) {
    if (t.treasury.value) used.add(t.treasury.value);
    for (const k of Object.values(t.keys)) if (k?.value && k.value !== 'none') used.add(k.value);
  }
  for (const c of b.draft.contracts) {
    if (c.admin_key.value && c.admin_key.value !== 'none') used.add(c.admin_key.value);
    if (c.upgrade.value && c.upgrade.value !== 'none') used.add(c.upgrade.value.by);
  }
  for (const h of b.holders.values()) if (h.kind === 'multisig' && used.has(h.name)) h.members!.forEach(m => used.add(m));
  b.draft.holders = [...b.holders.values()].filter(h => used.has(h.name));
  return b.draft;
}
