// src/check/compare.ts
//
// The deterministic map-vs-chain comparison. Pure: it takes the map and a
// snapshot of what the chain says (read by the adapter elsewhere) and returns
// findings in the shared format. Everything that could not be read becomes its
// own finding — never a silent "match".

import { ProductionMap, MapHolder } from '../map/schema';
import { NetworkName, NormalisedKey, AccountInfo, TokenInfo, ContractInfo, ContractVerification, TOKEN_KEY_ROLES } from '../chain/adapter';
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
  /** Source verification of the contracts that were read; absent when it was not looked up (APIX-55) */
  verification?: Record<string, ContractVerification>;
  /** The verification service's name, for messages */
  verificationService?: string;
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
 * Tie findings to the map path they are about and to the map and chain values
 * that were compared: an acceptance holds only while these are unchanged (APIX-74).
 */
function about(subject: string, reviewed: unknown, findings: RawFinding[]): RawFinding[] {
  return findings.map(f => ({ ...f, subject, reviewed }));
}

const accountFacts = (account: AccountInfo | undefined) =>
  account ? { accountId: account.accountId, state: account.read.state, key: account.key, evmAddress: account.evmAddress } : null;

/**
 * Compare one declared key slot (a token role key or a contract admin key) with
 * the chain. Only called when the entity itself was read.
 */
/** A contract-id key that points only at the contract itself (self-governed ≈ immutable) */
function isSelfContractKey(key: NormalisedKey, selfContractId?: string): boolean {
  return key.kind === 'self' || (key.kind === 'contract' && key.contractIds.length === 1 && key.contractIds[0] === selfContractId);
}

function compareKeySlot(args: Parameters<typeof keySlotFindings>[0] & { subject: string }): RawFinding[] {
  const { declared, chainKey, holderAccount, subject } = args;
  return about(subject, { declared, chainKey, holderAccount: accountFacts(holderAccount) }, keySlotFindings(args));
}

function keySlotFindings(args: {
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
      rule: 'check/holder-unreadable', severity: 'blocker',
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

/**
 * A token key the map gives to a contract (e.g. `supply: Minter`): the contract
 * mints, freezes, wipes or pauses through the token service, which accepts it
 * only if the contract's id is in that token key (a contract-id or delegatable
 * contract-id key; the two read the same here). APIX-55.
 *
 * Limit: threshold keys are read flattened, so a contract inside a nested m-of-n
 * list is seen as a direct member of the outer list.
 */
function contractKeySlotFindings(args: {
  contractName: string;
  /** The contract as read on this network; undefined when it has no id here */
  contract?: ContractInfo;
  chainKey: NormalisedKey;
  network: NetworkName;
  label: string;
  line?: number;
}): RawFinding[] {
  const { contractName, contract, chainKey, network, label, line } = args;

  if (!contract) {
    return [authority({
      rule: 'check/holder-unresolved', severity: 'warning',
      title: 'Cannot verify a key: the contract has no id on this network',
      message: `The map says contract "${contractName}" manages ${label}, but "${contractName}" has no id on ${network}, so it cannot be matched to the chain key.`,
      fix: `Add contract "${contractName}"'s id for ${network} to the map.`,
      file: MAP_FILE, line,
    })];
  }

  if (contract.read.state !== 'ok') {
    return [authority({
      rule: 'check/holder-unreadable', severity: 'blocker',
      title: 'Cannot verify a key: the contract could not be read',
      message: `The map says contract "${contractName}" manages ${label}, but the contract ${contract.contractId} could not be read (${contract.read.reason ?? contract.read.state}).`,
      fix: `Check the contract id and the network, then run check again.`,
      file: MAP_FILE, line,
    })];
  }

  if (chainKey.kind === 'none') {
    return [authority({
      rule: 'check/key-missing', severity: 'warning',
      title: 'A declared key is not set on-chain',
      message: `The map says contract "${contractName}" (${contract.contractId}) manages ${label}, but the chain has no key there, so the contract cannot use it.`,
      fix: `Set the key on-chain to contract ${contract.contractId}, or change the map to "none" if it should not exist.`,
      file: MAP_FILE, line,
    })];
  }

  const inKey = chainKey.contractIds.includes(contract.contractId);
  if (inKey && chainKey.kind === 'contract') return [];
  if (inKey && chainKey.kind === 'threshold') {
    if ((chainKey.threshold ?? 1) <= 1) return [];
    return [authority({
      rule: 'check/contract-key-needs-cosigner', severity: 'warning',
      title: 'A contract is in a token key but cannot act alone',
      message: `The map says contract "${contractName}" (${contract.contractId}) manages ${label}. On-chain the key is ${describeKey(chainKey)} that includes the contract, so every call also needs ${(chainKey.threshold ?? 1) - 1} other signature${(chainKey.threshold ?? 1) - 1 === 1 ? '' : 's'}. The contract cannot use the key on its own.`,
      fix: `If the contract should act alone, set the key to the contract's id (or a 1-of-n list that includes it). If co-signing is intended, record that in the map's caveats.`,
      file: MAP_FILE, line,
    })];
  }

  return [authority({
    rule: 'check/contract-not-in-token-key', severity: 'blocker',
    title: 'A contract that manages a token is not in the token key',
    message: `The map says contract "${contractName}" (${contract.contractId}) manages ${label}, but on-chain that key is ${describeKey(chainKey)}, which does not include the contract. Calls from the contract that need this key will fail.`,
    fix: `Update the token key on-chain to contract ${contract.contractId} (a contract-id key; this needs the token's admin key), or change the map to name whoever actually holds the key.`,
    file: MAP_FILE, line,
  })];
}

/** HashScan's page for a contract, where its verification shows */
function hashscanContract(network: NetworkName, contractId: string): string {
  return `https://hashscan.io/${network}/contract/${contractId}`;
}

/**
 * A contract whose source is not publicly verified (info). An answer that could
 * not be had is its own info finding, never read as verified (APIX-55).
 */
function verificationFindings(name: string, info: ContractInfo, verified: ContractVerification, snapshot: ChainSnapshot, line?: number): RawFinding[] {
  const service = snapshot.verificationService ?? 'the verification service';
  if (verified.state === 'verified') return [];
  if (verified.state === 'unverified') {
    return [authority({
      rule: 'check/contract-unverified', severity: 'info',
      title: 'A contract\'s source is not verified on HashScan',
      message: `Contract "${name}" (${info.contractId}) has no verified source on ${service} for ${snapshot.network}, so users and reviewers cannot read the code they are trusting.`,
      fix: `Verify the contract's source (HashScan's "Verify contract", or the Hardhat/Foundry Sourcify plugin), then check ${hashscanContract(snapshot.network, info.contractId)}.`,
      file: MAP_FILE, line,
    })];
  }
  return [authority({
    rule: 'check/contract-verification-unreadable', severity: 'info',
    title: 'Could not confirm whether a contract\'s source is verified',
    message: `Could not ask ${service} whether contract "${name}" (${info.contractId}) is verified on ${snapshot.network}: ${verified.reason ?? 'no answer'}. This is not a pass.`,
    fix: `Run check again later, or look at ${hashscanContract(snapshot.network, info.contractId)}.`,
    file: MAP_FILE, line,
  })];
}

/** Leading zeros stripped, for comparing smallest-unit supplies as strings (no Number) */
function stripLeadingZeros(digits: string): string {
  return digits.replace(/^0+(?=\d)/, '');
}

const FIXED_AT_CREATION = ' This is fixed when a token is created, so it cannot be changed on this token.';

/**
 * Compare the decided values a token declares with what the chain reports. Only
 * declared fields are checked; an unread value is a blocker, never a match.
 * Pure, like the rest of compare.ts.
 */
function compareTokenProperties(
  symbol: string,
  token: ProductionMap['tokens'][string],
  info: TokenInfo,
  snapshot: ChainSnapshot,
  lineOf: LineOf,
): RawFinding[] {
  const findings: RawFinding[] = [];
  const props = info.properties;

  const unreadable = (field: string): RawFinding =>
    ({ ...authority({
      rule: 'check/token-property-unreadable', severity: 'blocker',
      title: 'A token property could not be read from the chain',
      message: `Could not read ${field} for token "${symbol}" from the mirror node, so it was not verified.`,
      fix: `Try again; the mirror node may be busy.`,
      file: MAP_FILE, line: lineOf(['tokens', symbol, field]),
    }), subject: `tokens.${symbol}.${field}` });

  const mismatch = (field: string, mapValue: string | number, chainValue: string | number, fixedAtCreation: boolean): RawFinding =>
    ({ ...authority({
      rule: 'check/token-property-mismatch', severity: 'blocker',
      title: `A token's on-chain ${field} differs from the map`,
      message: `The map says token "${symbol}" has ${field} ${mapValue}, but on ${snapshot.network} it has ${chainValue}.` + (fixedAtCreation ? FIXED_AT_CREATION : ''),
      fix: field === 'symbol'
        ? `Update the map or the token's symbol so they agree (changing the symbol on-chain needs the admin key).`
        : `If the map is right, this id points at a different token than intended: create the intended token and update its id. If the chain is right, update the map.`,
      file: MAP_FILE, line: lineOf(['tokens', symbol, field]),
    }), subject: `tokens.${symbol}.${field}`, reviewed: { field, map: mapValue, chain: chainValue } });

  // Plain values: compare when declared; unread → blocker, never a match.
  if (token.symbol !== undefined) {
    if (props?.symbol === undefined) findings.push(unreadable('symbol'));
    else if (props.symbol !== token.symbol) findings.push(mismatch('symbol', token.symbol, props.symbol, false));
  }
  if (token.type !== undefined) {
    if (props?.type === undefined) findings.push(unreadable('type'));
    else if (props.type !== token.type) findings.push(mismatch('type', token.type, props.type, true));
  }
  if (token.decimals !== undefined) {
    if (props?.decimals === undefined) findings.push(unreadable('decimals'));
    else if (props.decimals !== token.decimals) findings.push(mismatch('decimals', token.decimals, props.decimals, true));
  }
  if (token.supply_type !== undefined) {
    if (props?.supplyType === undefined) findings.push(unreadable('supply_type'));
    else if (props.supplyType !== token.supply_type) findings.push(mismatch('supply_type', token.supply_type, props.supplyType, true));
  }
  if (token.max_supply !== undefined) {
    if (props?.maxSupply === undefined) findings.push(unreadable('max_supply'));
    else if (stripLeadingZeros(props.maxSupply) !== stripLeadingZeros(token.max_supply)) findings.push(mismatch('max_supply', token.max_supply, props.maxSupply, false));
  }

  // Treasury: an id comparison against the holder's account (no key comparison).
  if (token.treasury !== undefined) {
    const line = lineOf(['tokens', symbol, 'treasury']);
    const chainTreasury = props?.treasuryAccountId;
    if (chainTreasury === undefined) {
      findings.push(unreadable('treasury'));
    } else {
      const account = snapshot.holderAccounts[token.treasury];
      const treasuryFindings: RawFinding[] = [];
      if (!account) {
        treasuryFindings.push(authority({
          rule: 'check/holder-unresolved', severity: 'warning',
          title: 'Cannot verify the treasury: the holder has no account on this network',
          message: `The map says ${token.treasury} is the treasury of token "${symbol}", but ${token.treasury} has no account declared on this network, so it cannot be matched to the chain.`,
          fix: `Add ${token.treasury}'s account for this network to the map.`,
          file: MAP_FILE, line,
        }));
      } else if (account.read.state !== 'ok') {
        treasuryFindings.push(authority({
          rule: 'check/holder-unreadable', severity: 'blocker',
          title: 'Cannot verify the treasury: the holder account could not be read',
          message: `The map says ${token.treasury} is the treasury of token "${symbol}", but ${token.treasury}'s account ${account.accountId} could not be read (${account.read.reason ?? account.read.state}).`,
          fix: `Check the account id and the network, then run check again.`,
          file: MAP_FILE, line,
        }));
      } else if (account.accountId !== chainTreasury) {
        treasuryFindings.push(authority({
          rule: 'check/treasury-mismatch', severity: 'blocker',
          title: 'A token treasury is not the holder the map names',
          message: `The map says ${token.treasury} is the treasury of token "${symbol}", but on-chain the treasury is ${chainTreasury}.`,
          fix: `Change the treasury on-chain (needs the admin key), or update the map.`,
          file: MAP_FILE, line,
        }));
      }
      findings.push(...about(`tokens.${symbol}.treasury`, { treasury: token.treasury, holderAccount: accountFacts(account), chainTreasury }, treasuryFindings));
    }
  }

  return findings;
}

export function compareEntities(map: ProductionMap, snapshot: ChainSnapshot, lineOf: LineOf): RawFinding[] {
  const findings: RawFinding[] = [];
  const holderOf = (name: string): MapHolder | undefined => (name !== 'none' ? map.holders[name] : undefined);

  // Tokens
  for (const [symbol, token] of Object.entries(map.tokens)) {
    const info = snapshot.tokens[symbol];
    if (!info) continue; // no id on this network; recorded separately as notOnNetwork
    if (info.read.state !== 'ok') {
      findings.push(...about(`tokens.${symbol}.id`, { id: info.tokenId, state: info.read.state }, [authority({
        rule: info.read.state === 'not-found' ? 'check/entity-not-found' : 'check/entity-unreadable',
        severity: 'blocker',
        title: info.read.state === 'not-found' ? 'A token in the map is not on this network' : 'A token in the map could not be read',
        message: `Token "${symbol}" (${info.tokenId}) ${info.read.state === 'not-found' ? 'was not found on ' + snapshot.network : 'could not be read (' + (info.read.reason ?? 'error') + ')'}.`,
        fix: info.read.state === 'not-found' ? `Check the token id for ${snapshot.network}, or remove it from the map.` : `Try again; the mirror node may be busy.`,
        file: MAP_FILE, line: lineOf(['tokens', symbol, 'id']),
      })]));
      continue;
    }
    for (const role of TOKEN_KEY_ROLES) {
      const declared = token.keys[role];
      if (declared === undefined) continue; // role left out: not checked
      if (declared !== 'none' && !map.holders[declared] && map.contracts[declared]) {
        // The map says a contract manages the token through this key (APIX-55)
        const contract = snapshot.contracts[declared];
        const subject = `tokens.${symbol}.keys.${role}`;
        findings.push(...about(subject, {
          declared, contract: declared,
          contractId: contract?.contractId ?? null, contractState: contract?.read.state ?? null,
          chainKey: info.keys[role],
        }, contractKeySlotFindings({
          contractName: declared, contract, chainKey: info.keys[role], network: snapshot.network,
          label: `token "${symbol}" ${role} key`, line: lineOf(['tokens', symbol, 'keys', role]),
        })));
        continue;
      }
      findings.push(...compareKeySlot({
        declared, chainKey: info.keys[role], holder: holderOf(declared),
        holderAccount: declared !== 'none' ? snapshot.holderAccounts[declared] : undefined,
        label: `token "${symbol}" ${role} key`, line: lineOf(['tokens', symbol, 'keys', role]),
        subject: `tokens.${symbol}.keys.${role}`,
      }));
    }
    // Decided values (symbol, type, decimals, supply, treasury)
    findings.push(...compareTokenProperties(symbol, token, info, snapshot, lineOf));
  }

  // Contracts
  for (const [name, contract] of Object.entries(map.contracts)) {
    const info = snapshot.contracts[name];
    if (!info) continue;
    if (info.read.state !== 'ok') {
      findings.push(...about(`contracts.${name}.id`, { id: info.contractId, state: info.read.state }, [authority({
        rule: info.read.state === 'not-found' ? 'check/entity-not-found' : 'check/entity-unreadable',
        severity: 'blocker',
        title: info.read.state === 'not-found' ? 'A contract in the map is not on this network' : 'A contract in the map could not be read',
        message: `Contract "${name}" (${info.contractId}) ${info.read.state === 'not-found' ? 'was not found on ' + snapshot.network : 'could not be read (' + (info.read.reason ?? 'error') + ')'}.`,
        fix: info.read.state === 'not-found' ? `Check the contract id for ${snapshot.network}, or remove it from the map.` : `Try again; the mirror node may be busy.`,
        file: MAP_FILE, line: lineOf(['contracts', name, 'id']),
      })]));
      continue;
    }
    // Hedera-native admin key
    findings.push(...compareKeySlot({
      declared: contract.admin_key, chainKey: info.adminKey, holder: holderOf(contract.admin_key),
      holderAccount: contract.admin_key !== 'none' ? snapshot.holderAccounts[contract.admin_key] : undefined,
      label: `contract "${name}" admin key`, line: lineOf(['contracts', name, 'admin_key']),
      subject: `contracts.${name}.admin_key`,
      selfContractId: info.contractId,
    }));
    // EVM upgrade right
    const verified = snapshot.verification?.[name];
    if (verified) findings.push(...about(`contracts.${name}.verification`, { contractId: info.contractId, evmAddress: info.evmAddress ?? null, state: verified.state },
      verificationFindings(name, info, verified, snapshot, lineOf(['contracts', name, 'id']))));
    const upgradeBy = contract.upgrade !== 'none' ? snapshot.holderAccounts[contract.upgrade.by] : undefined;
    findings.push(...about(`contracts.${name}.upgrade`, { declared: contract.upgrade, proxy: info.proxy, holderAccount: accountFacts(upgradeBy) },
      compareUpgrade(name, contract.upgrade, info, snapshot, lineOf)));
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
      rule: 'check/upgrade-unreadable', severity: 'blocker',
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
