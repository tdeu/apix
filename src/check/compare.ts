// src/check/compare.ts
//
// The deterministic map-vs-chain comparison. Pure: it takes the map and a
// snapshot of what the chain says (read by the adapter elsewhere) and returns
// findings in the shared format. Everything that could not be read becomes its
// own finding — never a silent "match".

import { ProductionMap, MapHolder } from '../map/schema';
import { NetworkName, NormalisedKey, AccountInfo, TokenInfo, ContractInfo, TOKEN_KEY_ROLES } from '../chain/adapter';
import { RawFinding } from '../scan/types';

const MAP_FILE = 'apix.yaml';

/** What the chain says about the entities a map references on one network */
export interface ChainSnapshot {
  network: NetworkName;
  /** Tokens that have an id on this network (keyed by the map's token name) */
  tokens: Record<string, TokenInfo>;
  /** Contracts that have an id on this network */
  contracts: Record<string, ContractInfo>;
  /** Accounts of holders that declare an account on this network */
  holderAccounts: Record<string, AccountInfo>;
}

type LineOf = (path: Array<string | number>) => number | undefined;

/** Two normalised keys are the same key */
export function keysEqual(a: NormalisedKey, b: NormalisedKey): boolean {
  const sorted = (xs: string[]) => [...xs].map(s => s.toLowerCase()).sort();
  const sameList = (x: string[], y: string[]) => x.length === y.length && sorted(x).every((v, i) => v === sorted(y)[i]);
  return a.kind === b.kind && (a.threshold ?? null) === (b.threshold ?? null) && sameList(a.publicKeys, b.publicKeys) && sameList(a.contractIds, b.contractIds);
}

/** A short, human description of a chain key for messages */
export function describeKey(key: NormalisedKey): string {
  switch (key.kind) {
    case 'none': return 'no key';
    case 'single': return `a single key (${key.publicKeys[0]?.slice(0, 12)}…)`;
    case 'threshold': return `a ${key.threshold}-of-${key.publicKeys.length + key.contractIds.length} key`;
    case 'contract': return `a contract key (${key.contractIds[0]})`;
    case 'self': return `controlled by itself (${key.contractIds[0]}, no external admin)`;
  }
}

function authority(f: Omit<RawFinding, 'area' | 'source'>): RawFinding {
  return { ...f, area: 'authority', source: 'deterministic' };
}

/**
 * Compare one declared key slot (a token role key or a contract admin key) with
 * the chain. Only called when the entity itself was read.
 */
/** A contract-id key that points only at the contract itself (self-governed ≈ immutable) */
function isSelfContractKey(key: NormalisedKey, selfContractId?: string): boolean {
  return key.kind === 'self' || (key.kind === 'contract' && key.contractIds.length === 1 && key.contractIds[0] === selfContractId);
}

function compareKeySlot(args: {
  declared: string;            // 'none' or a holder name
  chainKey: NormalisedKey;
  holder?: MapHolder;
  holderAccount?: AccountInfo; // holder's account on this network (if any)
  label: string;               // "token \"CREDIT\" admin key"
  line?: number;
  /** For a contract admin key: the contract's own id, so a self-admin key reads as "none" */
  selfContractId?: string;
}): RawFinding[] {
  const { declared, chainKey, holder, holderAccount, label, line, selfContractId } = args;

  if (declared === 'none') {
    // A contract whose admin key is itself has no external admin: compares like
    // "none", but is reported distinctly (info) so it is never read as "no admin".
    if (isSelfContractKey(chainKey, selfContractId)) {
      return [authority({
        rule: 'check/self-admin', severity: 'info',
        title: 'A key is controlled by the contract itself',
        message: `The map declares ${label} as "none", and on-chain it is ${describeKey(chainKey)} — there is no external admin, which matches, but it is not the same as having no key at all.`,
        fix: `Leave it if the contract is meant to govern itself; otherwise set or clear the key on-chain to match the map.`,
        file: MAP_FILE, line,
      })];
    }
    if (chainKey.kind !== 'none') {
      return [authority({
        rule: 'check/unexpected-key', severity: 'blocker',
        title: 'A key exists that the map says should not',
        message: `The map declares ${label} as "none", but the chain has ${describeKey(chainKey)}.`,
        fix: `Either set this key to a holder in the map, or remove the key on-chain so it truly does not exist.`,
        file: MAP_FILE, line,
      })];
    }
    return [];
  }

  if (chainKey.kind === 'none') {
    return [authority({
      rule: 'check/key-missing', severity: 'warning',
      title: 'A declared key is not set on-chain',
      message: `The map says ${declared} holds ${label}, but the chain has no key there.`,
      fix: `Set the key on-chain to ${declared}'s account, or change the map to "none" if it should not exist.`,
      file: MAP_FILE, line,
    })];
  }

  if (!holderAccount) {
    return [authority({
      rule: 'check/holder-unresolved', severity: 'warning',
      title: 'Cannot verify a key: the holder has no account on this network',
      message: `The map says ${declared} holds ${label}, but ${declared} has no account declared on this network, so it cannot be matched to the chain key.`,
      fix: `Add ${declared}'s account for this network to the map.`,
      file: MAP_FILE, line,
    })];
  }

  if (holderAccount.read.state !== 'ok') {
    return [authority({
      rule: 'check/holder-unreadable', severity: 'warning',
      title: 'Cannot verify a key: the holder account could not be read',
      message: `The map says ${declared} holds ${label}, but ${declared}'s account ${holderAccount.accountId} could not be read (${holderAccount.read.reason ?? holderAccount.read.state}).`,
      fix: `Check the account id and the network, then run check again.`,
      file: MAP_FILE, line,
    })];
  }

  if (keysEqual(chainKey, holderAccount.key)) return [];

  if (holder?.kind === 'multisig' && chainKey.kind === 'single') {
    return [authority({
      rule: 'check/multisig-downgraded', severity: 'blocker',
      title: 'A key declared as a multisig is a single key on-chain',
      message: `The map says ${label} is held by the multisig ${declared}, but the chain key is a single key — weaker than declared.`,
      fix: `Set the key on-chain to the ${declared} multisig, or correct the map.`,
      file: MAP_FILE, line,
    })];
  }

  return [authority({
    rule: 'check/key-holder-mismatch', severity: 'blocker',
    title: 'A key is held by someone other than the map says',
    message: `The map says ${declared} holds ${label}, but the chain key does not match ${declared}'s account (${holderAccount.accountId}); it is ${describeKey(chainKey)}.`,
    fix: `Move the key on-chain to ${declared}, or update the map to name whoever actually holds it.`,
    file: MAP_FILE, line,
  })];
}

export function compareEntities(map: ProductionMap, snapshot: ChainSnapshot, lineOf: LineOf): RawFinding[] {
  const findings: RawFinding[] = [];
  const holderOf = (name: string): MapHolder | undefined => (name !== 'none' ? map.holders[name] : undefined);

  // Tokens
  for (const [symbol, token] of Object.entries(map.tokens)) {
    const info = snapshot.tokens[symbol];
    if (!info) continue; // no id on this network; recorded separately as notOnNetwork
    if (info.read.state !== 'ok') {
      findings.push(authority({
        rule: info.read.state === 'not-found' ? 'check/entity-not-found' : 'check/entity-unreadable',
        severity: info.read.state === 'not-found' ? 'blocker' : 'warning',
        title: info.read.state === 'not-found' ? 'A token in the map is not on this network' : 'A token in the map could not be read',
        message: `Token "${symbol}" (${info.tokenId}) ${info.read.state === 'not-found' ? 'was not found on ' + snapshot.network : 'could not be read (' + (info.read.reason ?? 'error') + ')'}.`,
        fix: info.read.state === 'not-found' ? `Check the token id for ${snapshot.network}, or remove it from the map.` : `Try again; the mirror node may be busy.`,
        file: MAP_FILE, line: lineOf(['tokens', symbol, 'id']),
      }));
      continue;
    }
    for (const role of TOKEN_KEY_ROLES) {
      const declared = token.keys[role];
      if (declared === undefined) continue; // role left out: not checked
      findings.push(...compareKeySlot({
        declared, chainKey: info.keys[role], holder: holderOf(declared),
        holderAccount: declared !== 'none' ? snapshot.holderAccounts[declared] : undefined,
        label: `token "${symbol}" ${role} key`, line: lineOf(['tokens', symbol, 'keys', role]),
      }));
    }
  }

  // Contracts
  for (const [name, contract] of Object.entries(map.contracts)) {
    const info = snapshot.contracts[name];
    if (!info) continue;
    if (info.read.state !== 'ok') {
      findings.push(authority({
        rule: info.read.state === 'not-found' ? 'check/entity-not-found' : 'check/entity-unreadable',
        severity: info.read.state === 'not-found' ? 'blocker' : 'warning',
        title: info.read.state === 'not-found' ? 'A contract in the map is not on this network' : 'A contract in the map could not be read',
        message: `Contract "${name}" (${info.contractId}) ${info.read.state === 'not-found' ? 'was not found on ' + snapshot.network : 'could not be read (' + (info.read.reason ?? 'error') + ')'}.`,
        fix: info.read.state === 'not-found' ? `Check the contract id for ${snapshot.network}, or remove it from the map.` : `Try again; the mirror node may be busy.`,
        file: MAP_FILE, line: lineOf(['contracts', name, 'id']),
      }));
      continue;
    }
    // Hedera-native admin key
    findings.push(...compareKeySlot({
      declared: contract.admin_key, chainKey: info.adminKey, holder: holderOf(contract.admin_key),
      holderAccount: contract.admin_key !== 'none' ? snapshot.holderAccounts[contract.admin_key] : undefined,
      label: `contract "${name}" admin key`, line: lineOf(['contracts', name, 'admin_key']),
      selfContractId: info.contractId,
    }));
    // EVM upgrade right
    findings.push(...compareUpgrade(name, contract.upgrade, info, snapshot, lineOf));
  }

  return findings;
}

function compareUpgrade(
  name: string,
  declared: ProductionMap['contracts'][string]['upgrade'],
  info: ContractInfo,
  snapshot: ChainSnapshot,
  lineOf: LineOf,
): RawFinding[] {
  const line = lineOf(['contracts', name, 'upgrade']);
  const { proxy } = info;

  if (proxy.read.state === 'error') {
    return [authority({
      rule: 'check/upgrade-unreadable', severity: 'warning',
      title: 'Cannot verify upgrade rights: the proxy slots could not be read',
      message: `Contract "${name}": the EIP-1967 storage could not be read (${proxy.read.reason ?? 'error'}).`,
      fix: `Try again; the mirror node may be busy.`, file: MAP_FILE, line,
    })];
  }

  if (declared === 'none') {
    if (proxy.kind === 'eip1967') {
      return [authority({
        rule: 'check/unexpected-upgrade', severity: 'blocker',
        title: 'A contract the map calls non-upgradeable is an upgradeable proxy',
        message: `The map says contract "${name}" has no upgrade right, but on-chain it is an EIP-1967 proxy (implementation ${proxy.implementation}${proxy.admin ? `, admin ${proxy.admin}` : ''}).`,
        fix: `Declare the upgrade right in the map (by whom, with a timelock), or remove the proxy.`,
        file: MAP_FILE, line,
      })];
    }
    return [];
  }

  // declared upgradeable by someone
  if (proxy.kind !== 'eip1967') {
    return [authority({
      rule: 'check/upgrade-not-a-proxy', severity: 'warning',
      title: 'A declared upgrade right is not an EIP-1967 proxy on-chain',
      message: `The map says contract "${name}" is upgradeable by ${declared.by}, but on-chain it is not an EIP-1967 proxy (no implementation slot).`,
      fix: `If upgrades happen through the Hedera admin key instead, declare that; otherwise correct the map.`,
      file: MAP_FILE, line,
    })];
  }
  if (!proxy.admin) {
    return [authority({
      rule: 'check/upgrade-admin-unset', severity: 'warning',
      title: 'A proxy has no admin set on-chain',
      message: `The map says contract "${name}" is upgradeable by ${declared.by}, but the proxy's EIP-1967 admin slot is empty.`,
      fix: `Set the proxy admin on-chain to ${declared.by}, or correct the map.`,
      file: MAP_FILE, line,
    })];
  }
  const account = snapshot.holderAccounts[declared.by];
  if (!account || account.read.state !== 'ok') {
    return [authority({
      rule: 'check/holder-unresolved', severity: 'warning',
      title: 'Cannot verify a proxy admin: the holder account is unknown',
      message: `The map says contract "${name}" is upgradeable by ${declared.by}, but ${declared.by}'s account on this network ${account ? 'could not be read' : 'is not in the map'}, so the proxy admin ${proxy.admin} cannot be matched.`,
      fix: `Add ${declared.by}'s account for this network to the map.`, file: MAP_FILE, line,
    })];
  }
  if (!account.evmAddress || account.evmAddress.toLowerCase() !== proxy.admin.toLowerCase()) {
    return [authority({
      rule: 'check/upgrade-admin-mismatch', severity: 'blocker',
      title: 'A proxy admin is not the holder the map names',
      message: `The map says contract "${name}" is upgradeable by ${declared.by} (${account.accountId}${account.evmAddress ? `, ${account.evmAddress}` : ''}), but the proxy admin on-chain is ${proxy.admin}.`,
      fix: `Set the proxy admin to ${declared.by}, or update the map to name the real admin.`, file: MAP_FILE, line,
    })];
  }
  return [];
}
