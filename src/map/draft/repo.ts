// src/map/draft/repo.ts
//
// Step 1 of `apix map draft`: find a project's tokens, contracts and accounts in
// its repository, with no network. Three sources:
// - env files: NAME=0.0.N, classified by the variable name;
// - source code: a "0.0.N" string assigned to a name like tokenId or OPERATOR_ID;
// - Scaffold-HBAR: packages/nextjs/contracts/deployedContracts.ts (EVM addresses
//   keyed by chain id, then contract name), parsed with regular expressions.
// Values are ids, never keys: a variable whose name looks like a key or secret
// is never read.

import { NetworkName } from '../../chain/adapter';
import { ScannedFile } from '../../scan/files';

export type EntityKind = 'token' | 'contract' | 'account' | 'topic' | 'unclassified';

export interface FoundAt {
  file: string;
  line: number;
  /** The variable, property or contract name it was found under */
  name: string;
}

export interface RepoEntity {
  kind: EntityKind;
  network: NetworkName;
  /** True when no name or HEDERA_NETWORK said which network: testnet was assumed */
  networkAssumed: boolean;
  /** 0.0.N; absent for a Scaffold-HBAR contract known only by its EVM address */
  id?: string;
  /** 0x… EVM address (Scaffold-HBAR contracts) */
  evmAddress?: string;
  /** Scaffold-HBAR contract name, when the entity came from deployedContracts.ts */
  contractName?: string;
  /** Found under a name like …OPERATOR… or …ACCOUNT_ID… (a service account) */
  serviceLike: boolean;
  /** Every place it was found, in the order found */
  foundAt: FoundAt[];
}

/** Names that hold keys or secrets: never read, never printed */
const SECRET_NAME = /KEY|SECRET|MNEMONIC|SEED|PASSWORD|PASSPHRASE|PRIVATE|TOKEN_?SECRET|JWT|AUTH/i;
const ENTITY_ID = /^\d+\.\d+\.\d+$/;

/** Classify by the name, in the spec's order: TOKEN, CONTRACT, account words, TOPIC */
export function classifyName(name: string): EntityKind {
  const upper = splitWords(name);
  if (/(^|_)TOKEN(_|$)/.test(upper)) return 'token';
  if (/(^|_)CONTRACT(_|$)/.test(upper)) return 'contract';
  if (/(^|_)(ACCOUNT|OPERATOR|TREASURY|PAYER)(_|$)/.test(upper)) return 'account';
  if (/(^|_)TOPIC(_|$)/.test(upper)) return 'topic';
  return 'unclassified';
}

/** tokenId → TOKEN_ID, HEDERA-OPERATOR-ID → HEDERA_OPERATOR_ID */
function splitWords(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toUpperCase();
}

function isServiceName(name: string): boolean {
  const upper = splitWords(name);
  return /(^|_)OPERATOR(_|$)/.test(upper) || /(^|_)ACCOUNT_ID(_|$)/.test(upper);
}

function networkFromName(name: string): NetworkName | undefined {
  const upper = splitWords(name);
  if (/(^|_)MAINNET(_|$)/.test(upper)) return 'mainnet';
  if (/(^|_)TESTNET(_|$)/.test(upper)) return 'testnet';
  return undefined;
}

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["']?([^"'#\s]*)["']?\s*(?:#.*)?$/;

/** NAME=0.0.N lines in env files (and HEDERA_NETWORK for their network) */
function fromEnvFile(file: ScannedFile): RepoEntity[] {
  let fileNetwork: NetworkName | undefined;
  for (const line of file.lines) {
    const m = ENV_LINE.exec(line);
    if (m && m[1].toUpperCase() === 'HEDERA_NETWORK' && (m[2] === 'testnet' || m[2] === 'mainnet')) fileNetwork = m[2];
  }
  const found: RepoEntity[] = [];
  file.lines.forEach((line, index) => {
    const m = ENV_LINE.exec(line);
    if (!m || SECRET_NAME.test(m[1]) || !ENTITY_ID.test(m[2])) return;
    const byName = networkFromName(m[1]);
    found.push({
      kind: classifyName(m[1]),
      network: byName ?? fileNetwork ?? 'testnet',
      networkAssumed: !byName && !fileNetwork,
      id: m[2],
      serviceLike: isServiceName(m[1]),
      foundAt: [{ file: file.rel, line: index + 1, name: m[1] }],
    });
  });
  return found;
}

const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
// const TOKEN_ID = "0.0.123"; tokenId: '0.0.123'; operatorAccount = `0.0.5`
const SOURCE_LITERAL = /\b([A-Za-z_$][\w$]*)\s*[:=]\s*(["'`])(\d+\.\d+\.\d+)\2/g;
const COMMENT_START = /^\s*(?:\/\/|\/?\*)/;

/** "0.0.N" string literals assigned to a name that says what they are */
function fromSource(file: ScannedFile): RepoEntity[] {
  if (file.isTest || file.isEnv || !CODE_EXT.has(file.ext)) return [];
  const found: RepoEntity[] = [];
  file.lines.forEach((line, index) => {
    if (COMMENT_START.test(line)) return;
    const code = line.replace(/\s\/\/.*$/, '');
    for (const m of code.matchAll(SOURCE_LITERAL)) {
      const name = m[1];
      const kind = classifyName(name);
      if (kind === 'unclassified' || SECRET_NAME.test(name)) continue;
      const byName = networkFromName(name);
      found.push({
        kind,
        network: byName ?? 'testnet',
        networkAssumed: !byName,
        id: m[3],
        serviceLike: isServiceName(name),
        foundAt: [{ file: file.rel, line: index + 1, name }],
      });
    }
  });
  return found;
}

const SCAFFOLD_FILE = /(^|\/)packages\/nextjs\/contracts\/deployedContracts\.ts$/;
// Every numeric chain-id block (31337 for a local chain, 296 for testnet…), so an
// address is always attributed to the block it sits in
const CHAIN_BLOCK = /(?:^|[\s{,])(\d{2,})\s*:\s*\{/g;
const CONTRACT_ADDRESS = /([A-Za-z_$][\w$]*)\s*:\s*\{\s*address\s*:\s*["'](0x[0-9a-fA-F]{40})["']/g;
const CHAIN_NETWORK: Record<string, NetworkName> = { '295': 'mainnet', '296': 'testnet' };

/** Scaffold-HBAR's deployedContracts.ts: { 296: { Name: { address: "0x…", abi: […] } } } */
function fromScaffold(file: ScannedFile): RepoEntity[] {
  if (!SCAFFOLD_FILE.test(file.rel)) return [];
  const chains = [...file.text.matchAll(CHAIN_BLOCK)].map(m => ({ chain: m[1], at: m.index ?? 0 }));
  const lineAt = (offset: number) => file.text.slice(0, offset).split('\n').length;
  const found: RepoEntity[] = [];
  for (const m of file.text.matchAll(CONTRACT_ADDRESS)) {
    const at = m.index ?? 0;
    const chain = [...chains].reverse().find(c => c.at < at);
    const network = chain ? CHAIN_NETWORK[chain.chain] : undefined;
    if (!network) continue; // a local or other chain (31337, 297…): not a Hedera network the map knows
    found.push({
      kind: 'contract',
      network,
      networkAssumed: false,
      evmAddress: m[2].toLowerCase(),
      contractName: m[1],
      serviceLike: false,
      foundAt: [{ file: file.rel, line: lineAt(at), name: m[1] }],
    });
  }
  return found;
}

/** Merge entries for the same entity (same network and id, or same EVM address) */
function merge(entities: RepoEntity[]): RepoEntity[] {
  const byKey = new Map<string, RepoEntity>();
  for (const entity of entities) {
    const key = `${entity.network}:${entity.id ?? entity.evmAddress}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...entity, foundAt: [...entity.foundAt] });
      continue;
    }
    existing.foundAt.push(...entity.foundAt);
    existing.serviceLike ||= entity.serviceLike;
    existing.contractName ??= entity.contractName;
    existing.networkAssumed &&= entity.networkAssumed;
    // A classified sighting wins over an unclassified one
    if (existing.kind === 'unclassified') existing.kind = entity.kind;
  }
  return [...byKey.values()];
}

/** Every token, contract, account, topic and unclassified id the repository holds */
export function discoverInRepo(files: ScannedFile[]): RepoEntity[] {
  const found: RepoEntity[] = [];
  for (const file of files) {
    if (file.isEnv) found.push(...fromEnvFile(file));
    else if (SCAFFOLD_FILE.test(file.rel)) found.push(...fromScaffold(file));
    else found.push(...fromSource(file));
  }
  return merge(found);
}
