// src/check/index.ts
//
// `apix check`: read the map, read the chain through a ChainAdapter, and report
// where they disagree. Deterministic, read-only. Whatever could not be read is
// reported as a finding, never counted as a match.

import * as path from 'path';
import { Finding, ScanSummary, SuppressedFinding, summarize } from '../scan/types';
import { applyAllowlist, readAllowlist } from '../scan/allowlist';
import { assignIds } from '../map/findings';
import { loadMap, ValidationError } from '../map/parse';
import { ProductionMap, MapHolder } from '../map/schema';
import { ChainAdapter, NetworkName, AccountInfo, TokenInfo, ContractInfo, ContractVerifier, ContractVerification } from '../chain/adapter';
import { HederaAdapter, SourcifyVerifier } from '../adapters/hedera';
import { compareEntities, ChainSnapshot } from './compare';

export interface CheckResult {
  schemaVersion: 1;
  command: 'check';
  root: string;
  map: string;
  network: NetworkName;
  checked: { tokens: number; contracts: number; accounts: number };
  /** Entities in the map with no id on this network (not checked here) */
  notOnNetwork: string[];
  /** Read accounting: failed = reads that errored (not "not found", which is an answer) */
  reads: { ok: number; notFound: number; failed: number };
  /** Findings that count */
  findings: Finding[];
  /** Findings accepted in apix.allowlist.json for this network (APIX-74) */
  suppressed?: SuppressedFinding[];
  /** Acceptances for this network that match nothing any more: safe to remove */
  staleAllowlistEntries?: string[];
  summary: ScanSummary;
}

export type CheckOutcome =
  | { kind: 'invalid-map'; root: string; map: string; errors: ValidationError[] }
  | { kind: 'checked'; result: CheckResult };

/** The account id a holder uses on a network, if any (agents act via a service) */
function holderAccountId(holder: MapHolder | undefined, network: NetworkName): string | undefined {
  if (!holder) return undefined;
  if (holder.kind === 'person' || holder.kind === 'service') return holder.account[network];
  if (holder.kind === 'multisig') return holder.account?.[network];
  return undefined;
}

/** Holder names referenced by any checked key slot (so we only read what we need) */
function referencedHolders(map: ProductionMap): Set<string> {
  const names = new Set<string>();
  for (const token of Object.values(map.tokens)) {
    // A key may name a contract instead of a holder (APIX-55): that is read as a contract, not an account
    for (const holder of Object.values(token.keys)) if (holder && holder !== 'none' && map.holders[holder]) names.add(holder);
    if (token.treasury) names.add(token.treasury);
  }
  for (const contract of Object.values(map.contracts)) {
    if (contract.admin_key !== 'none') names.add(contract.admin_key);
    if (contract.upgrade !== 'none') names.add(contract.upgrade.by);
  }
  return names;
}

export interface CheckOptions {
  allowlist?: boolean;
  /**
   * Contract source verification (HashScan / Sourcify, APIX-55). false: skip it.
   * A verifier: use it (tests inject a fixture-backed one). Left out: the real
   * service, but only when the chain adapter is the real one too, so a test that
   * injects an adapter never reaches the network by accident.
   */
  verification?: false | ContractVerifier;
}

export async function runCheck(directory: string, network: NetworkName, adapter?: ChainAdapter, options: CheckOptions = {}): Promise<CheckOutcome> {
  const loaded = loadMap(directory);
  if (!loaded.map) {
    return { kind: 'invalid-map', root: directory, map: loaded.rel, errors: loaded.errors };
  }
  const map = loaded.map;
  const chain = adapter ?? new HederaAdapter({ network });

  const reads = { ok: 0, notFound: 0, failed: 0 };
  const account = <T extends { read: { state: string } }>(r: T): T => {
    if (r.read.state === 'ok') reads.ok++;
    else if (r.read.state === 'not-found') reads.notFound++;
    else reads.failed++;
    return r;
  };

  const tokens: Record<string, TokenInfo> = {};
  const contracts: Record<string, ContractInfo> = {};
  const holderAccounts: Record<string, AccountInfo> = {};
  const notOnNetwork: string[] = [];

  // Tokens and contracts declared on this network
  for (const [symbol, token] of Object.entries(map.tokens)) {
    const id = token.id[network];
    if (!id) { notOnNetwork.push(`token:${symbol}`); continue; }
    tokens[symbol] = account(await chain.getToken(id));
  }
  for (const [name, contract] of Object.entries(map.contracts)) {
    const id = contract.id[network];
    if (!id) { notOnNetwork.push(`contract:${name}`); continue; }
    contracts[name] = account(await chain.getContract(id));
  }

  // Accounts of the holders those keys reference
  for (const holderName of referencedHolders(map)) {
    const id = holderAccountId(map.holders[holderName], network);
    if (!id) continue; // unresolved: compare.ts reports it per slot
    holderAccounts[holderName] = account(await chain.getAccount(id));
  }

  // Source verification of the contracts that were read (info only, never a read that counts)
  const verifier = options.verification === false ? null : options.verification ?? (adapter ? null : new SourcifyVerifier({ network }));
  let verification: Record<string, ContractVerification> | undefined;
  if (verifier) {
    verification = {};
    for (const [name, info] of Object.entries(contracts)) {
      if (info.read.state === 'ok') verification[name] = await verifier.verification(info);
    }
  }

  const snapshot: ChainSnapshot = { network, tokens, contracts, holderAccounts, verification, verificationService: verifier?.serviceName };
  const all = assignIds(compareEntities(map, snapshot, loaded.lineOf), loaded.lines, { kind: 'check', network });
  const accepted = options.allowlist === false
    ? { findings: all, suppressed: [], stale: [] }
    : applyAllowlist(all, readAllowlist(path.resolve(directory)).entries, { kind: 'check', network });
  const findings = accepted.findings;

  const result: CheckResult = {
    schemaVersion: 1,
    command: 'check',
    root: directory,
    map: loaded.rel,
    network,
    checked: { tokens: Object.keys(tokens).length, contracts: Object.keys(contracts).length, accounts: Object.keys(holderAccounts).length },
    notOnNetwork: notOnNetwork.sort(),
    reads,
    findings,
    suppressed: accepted.suppressed,
    staleAllowlistEntries: accepted.stale,
    summary: summarize(findings),
  };
  return { kind: 'checked', result };
}

/**
 * Default path for the committed `--write` artifact: apix/check.<network>.json
 * (an "apix/" folder at the directory root — NOT ".apix/", which is gitignored).
 */
export function checkArtifactPath(directory: string, network: NetworkName): string {
  return path.join(directory, 'apix', `check.${network}.json`);
}

/** The JSON `apix check --json` prints (also returned by the MCP apix_check tool) */
export function checkJson(outcome: CheckOutcome): CheckResult | { schemaVersion: 1; command: 'check'; map: string; valid: false; errors: ValidationError[] } {
  return outcome.kind === 'checked'
    ? outcome.result
    : { schemaVersion: 1, command: 'check', map: outcome.map, valid: false, errors: outcome.errors };
}

/** Exit code: 0 ok, 1 blockers (or warnings with strict), 2 invalid/missing map */
export function checkExitCode(outcome: CheckOutcome, strict = false): 0 | 1 | 2 {
  if (outcome.kind === 'invalid-map') return 2;
  const { blocker, warning } = outcome.result.summary;
  return blocker > 0 || (strict && warning > 0) ? 1 : 0;
}

export { compareEntities, keysEqual, describeKey } from './compare';
export type { ChainSnapshot } from './compare';
export { toArtifact, canonicalJson } from './artifact';
