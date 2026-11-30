// src/map/draft/index.ts
//
// `apix map draft`: write a first production map for an existing project. It
// finds the tokens and contracts in the repository (repo.ts), reads who controls
// them from the chain (build.ts), and writes apix.draft.yaml for the team to
// review. It never touches apix.yaml. The draft passes `apix map validate` once
// renamed, and `apix check` against it reports the chain as it is today.

import * as fs from 'fs';
import * as path from 'path';
import { Document, isMap, isPair, isScalar, Pair, Scalar, YAMLMap } from 'yaml';
import { NetworkName } from '../../chain/adapter';
import { collectProject } from '../../scan/files';
import { MAP_FILENAMES, parseMap, ValidationError } from '../parse';
import { discoverInRepo, RepoEntity } from './repo';
import { buildDraft, Draft, NetworkReaders, Noted } from './build';

export { DraftReadError } from './build';
export { discoverInRepo, classifyName } from './repo';
export type { RepoEntity } from './repo';

export const DRAFT_FILENAME = 'apix.draft.yaml';
const NETWORK_ORDER: NetworkName[] = ['testnet', 'mainnet'];

export interface DraftOptions {
  /** Networks to read; default: every network found in the repository */
  networks?: NetworkName[];
  /** Output file, relative to the directory (default apix.draft.yaml) */
  out?: string;
  /** Overwrite an existing draft */
  force?: boolean;
  /** Build the readers for a network (tests inject recorded fixtures) */
  readersFor: (network: NetworkName) => NetworkReaders;
  /** Do not write the file (tests, --json previews) */
  dryRun?: boolean;
}

export interface DraftReport {
  schemaVersion: 1;
  command: 'map draft';
  project: string;
  networks: NetworkName[];
  /** Where the draft was written (absolute), or null on a dry run */
  written: string | null;
  tokens: Array<{ name: string; id: Partial<Record<NetworkName, string>> }>;
  contracts: Array<{ name: string; id: Partial<Record<NetworkName, string>> }>;
  holders: Array<{ name: string; kind: string; account?: Partial<Record<NetworkName, string>> }>;
  omitted: Draft['omitted'];
  excluded: Draft['excluded'];
  notFound: Draft['notFound'];
  topics: Array<{ id: string; network: NetworkName; foundAt: string }>;
  unclassified: Array<{ id: string; network: NetworkName; foundAt: string }>;
  /** Accounts the repository names that no key or treasury refers to */
  unreferencedAccounts: Array<{ id: string; network: NetworkName; foundAt: string }>;
  nextStep: string;
}

export interface DraftResult {
  report: DraftReport;
  /** The YAML written (or that would be written) */
  yaml: string;
}

/** The draft could not be produced: nothing written (exit 2) */
export class DraftError extends Error {}

export const NEXT_STEP = `Review the comments, rename ${DRAFT_FILENAME} to apix.yaml, run apix map validate and apix check, and commit it in a pull request.`;

function projectName(dir: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (typeof pkg.name === 'string' && pkg.name.trim()) return pkg.name.trim();
  } catch { /* no package.json: use the folder name */ }
  return path.basename(path.resolve(dir));
}

const where = (e: RepoEntity) => e.foundAt.map(f => `${f.file}:${f.line} (${f.name})`).join(', ');

// --- rendering ---

function pairOf(map: YAMLMap, key: string): Pair<Scalar, unknown> | undefined {
  return map.items.find(p => isPair(p) && isScalar(p.key) && p.key.value === key) as Pair<Scalar, unknown> | undefined;
}

function commentBefore(map: YAMLMap, key: string, notes: string[]): void {
  const pair = pairOf(map, key);
  if (pair && notes.length > 0) pair.key.commentBefore = notes.map(n => ` ${n}`).join('\n');
}

function flow(map: YAMLMap, key: string): void {
  const value = pairOf(map, key)?.value;
  if (isMap(value)) value.flow = true;
}

/** A child map of a YAML map */
function child(map: YAMLMap, key: string): YAMLMap {
  return map.get(key, true) as unknown as YAMLMap;
}

function noted<T>(n: Noted<T>): T | undefined {
  return n.value;
}

export function renderDraft(draft: Draft, project: string, networks: NetworkName[], header: string[]): string {
  const holders: Record<string, unknown> = {};
  for (const h of draft.holders) {
    holders[h.name] = h.kind === 'multisig'
      ? { kind: 'multisig', threshold: h.threshold, members: h.members }
      : { kind: h.kind, account: h.account };
  }
  const tokens: Record<string, unknown> = {};
  for (const t of draft.tokens) {
    const body: Record<string, unknown> = { id: t.id };
    for (const field of ['symbol', 'type', 'decimals', 'supply_type', 'max_supply', 'treasury'] as const) {
      const v = noted(t[field] as Noted<unknown>);
      if (v !== undefined) body[field] = v;
    }
    const keys: Record<string, string> = {};
    for (const [role, n] of Object.entries(t.keys)) if (n?.value !== undefined) keys[role] = n.value;
    body.keys = keys;
    tokens[t.name] = body;
  }
  const contracts: Record<string, unknown> = {};
  for (const c of draft.contracts) contracts[c.name] = { id: c.id, admin_key: c.admin_key.value, upgrade: c.upgrade.value };

  const doc = new Document({ apix: 1, project, networks, holders, tokens, contracts });
  doc.commentBefore = header.map(l => ` ${l}`).join('\n');
  (doc.get('networks', true) as unknown as { flow: boolean }).flow = true;

  const holdersNode = doc.get('holders', true) as unknown as YAMLMap;
  for (const h of draft.holders) {
    const notes = h.kind === 'multisig'
      ? ['review: rename; a multisig found on-chain (members are the accounts behind its keys)']
      : ['review: rename', `review: confirm kind (${h.kind === 'service' ? 'named like an operator or account id in the repo' : 'no operator or account id name in the repo'})`];
    commentBefore(holdersNode, h.name, notes);
    flow(holdersNode, h.name);
    const holder = child(holdersNode, h.name);
    if (isMap(holder)) { flow(holder, 'account'); const members = holder.get('members', true); if (members && typeof members === 'object') (members as { flow?: boolean }).flow = true; }
  }

  const tokensNode = doc.get('tokens', true) as unknown as YAMLMap;
  for (const t of draft.tokens) {
    commentBefore(tokensNode, t.name, t.notes);
    const node = child(tokensNode, t.name);
    flow(node, 'id');
    for (const field of ['symbol', 'type', 'decimals', 'supply_type', 'max_supply', 'treasury'] as const) {
      const n = t[field] as Noted<unknown>;
      if (n.value !== undefined) commentBefore(node, field, n.notes);
    }
    const keysNode = child(node, 'keys');
    const omittedKeys: string[] = [];
    for (const [role, n] of Object.entries(t.keys)) {
      if (!n) continue;
      if (n.value !== undefined) commentBefore(keysNode, role, n.notes);
      else omittedKeys.push(...n.notes.map(note => `${role}: ${note.replace(/^review: /, '')}`));
    }
    const leftOut = (['symbol', 'type', 'decimals', 'supply_type', 'max_supply', 'treasury'] as const)
      .filter(f => (t[f] as Noted<unknown>).value === undefined && (t[f] as Noted<unknown>).notes.length > 0)
      .map(f => `${f}: ${(t[f] as Noted<unknown>).notes.join('; ').replace(/review: /g, '')}`);
    const keyNotes = omittedKeys.length > 0 ? [`review: left out (not checked until you add them): ${omittedKeys.join('; ')}`] : [];
    commentBefore(node, 'keys', keyNotes);
    if (leftOut.length > 0) commentBefore(node, 'id', [`review: left out: ${leftOut.join('; ')}`]);
  }

  const contractsNode = doc.get('contracts', true) as unknown as YAMLMap;
  for (const c of draft.contracts) {
    commentBefore(contractsNode, c.name, c.notes);
    const node = child(contractsNode, c.name);
    flow(node, 'id');
    commentBefore(node, 'admin_key', c.admin_key.notes);
    commentBefore(node, 'upgrade', c.upgrade.notes);
    flow(node, 'upgrade');
  }

  return doc.toString({ lineWidth: 0 });
}

// --- the command ---

export async function draftMap(directory: string, options: DraftOptions): Promise<DraftResult> {
  const dir = path.resolve(directory);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new DraftError(`${directory} is not a folder.`);

  const out = options.out ?? DRAFT_FILENAME;
  if (MAP_FILENAMES.includes(path.basename(out))) {
    throw new DraftError(`--out cannot be ${path.basename(out)}: the draft never replaces the reviewed map. Write it elsewhere and rename it after review.`);
  }
  const outPath = path.resolve(dir, out);
  if (!options.dryRun && fs.existsSync(outPath) && !options.force) {
    throw new DraftError(`${path.relative(dir, outPath) || out} already exists. Review or delete it first, or pass --force to overwrite it.`);
  }

  const { files } = collectProject(dir);
  const entities = discoverInRepo(files);
  const found = [...new Set(entities.map(e => e.network))];
  const networks = NETWORK_ORDER.filter(n => (options.networks ?? found).includes(n));
  const inScope = entities.filter(e => networks.includes(e.network));
  if (!inScope.some(e => e.kind === 'token' || e.kind === 'contract')) {
    const where = options.networks ? ` on ${options.networks.join(', ')}` : '';
    throw new DraftError(`No token or contract ids found${where} in ${dir}. APIX looks for NAME=0.0.N in env files (names containing TOKEN or CONTRACT), "0.0.N" literals assigned to names like tokenId, and Scaffold-HBAR's packages/nextjs/contracts/deployedContracts.ts.`);
  }

  const readers: Partial<Record<NetworkName, NetworkReaders>> = {};
  for (const n of networks) readers[n] = options.readersFor(n);
  const draft = await buildDraft(inScope, readers);
  if (draft.tokens.length === 0 && draft.contracts.length === 0) {
    const reasons = [...draft.notFound.map(f => `${f.entity}: not found on ${f.network}`), ...draft.excluded.map(x => `${x.entity}: ${x.reason}`)];
    throw new DraftError(`Nothing to draft: ${reasons.join('; ')}`);
  }

  const project = projectName(dir);
  const usedNetworks = NETWORK_ORDER.filter(n => draft.tokens.some(t => t.id[n]) || draft.contracts.some(c => c.id[n]));
  const pick = (kind: RepoEntity['kind']) => inScope.filter(e => e.kind === kind).map(e => ({ id: e.id ?? e.evmAddress!, network: e.network, foundAt: where(e) }));
  const referenced = new Set(draft.holders.flatMap(h => Object.entries(h.account ?? {}).map(([n, id]) => `${n}:${id}`)));
  const unreferencedAccounts = pick('account').filter(a => !referenced.has(`${a.network}:${a.id}`));

  const header = [
    `Draft production map, written by apix map draft from the repository and the chain (${usedNetworks.join(', ')}) as they are today.`,
    'It describes the chain; it does not say the setup is right. Every "review" comment needs a decision.',
    `Next: ${NEXT_STEP}`,
    ...draft.excluded.map(x => `review: not in the draft: ${x.entity}: ${x.reason}`),
    ...draft.notFound.map(f => `review: not found on ${f.network}: ${f.entity}`),
    ...pick('topic').map(t => `review: topic ${t.id} (${t.network}) found in ${t.foundAt}; the map has no topics yet`),
    ...pick('unclassified').map(u => `review: unclassified id ${u.id} (${u.network}) found in ${u.foundAt}`),
    ...unreferencedAccounts.map(a => `review: account ${a.id} (${a.network}) found in ${a.foundAt} holds no key or treasury here`),
  ];
  const yaml = renderDraft(draft, project, usedNetworks, header);

  // The draft must be a valid map; anything else is a bug in the draft, not the user's problem
  const parsed = parseMap(yaml);
  if (parsed.errors.length > 0) {
    throw new DraftError(`the draft APIX built is not a valid map (a bug, please report it): ${parsed.errors.map((e: ValidationError) => `${e.message}${e.line ? ` (line ${e.line})` : ''}`).join('; ')}`);
  }

  if (!options.dryRun) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, yaml);
  }

  const report: DraftReport = {
    schemaVersion: 1,
    command: 'map draft',
    project,
    networks: usedNetworks,
    written: options.dryRun ? null : outPath,
    tokens: draft.tokens.map(t => ({ name: t.name, id: t.id })),
    contracts: draft.contracts.map(c => ({ name: c.name, id: c.id })),
    holders: draft.holders.map(h => ({ name: h.name, kind: h.kind, ...(h.account ? { account: h.account } : {}) })),
    omitted: draft.omitted,
    excluded: draft.excluded,
    notFound: draft.notFound,
    topics: pick('topic'),
    unclassified: pick('unclassified'),
    unreferencedAccounts,
    nextStep: NEXT_STEP,
  };
  return { report, yaml };
}

/** Human summary for the terminal */
export function formatDraftReport(report: DraftReport, dir: string): string {
  const lines: string[] = [];
  const ids = (id: Partial<Record<NetworkName, string>>) => Object.entries(id).map(([n, v]) => `${v} ${n}`).join(', ');
  lines.push(report.written ? `Draft written: ${path.relative(dir, report.written) || report.written}` : 'Draft (not written)');
  lines.push('');
  lines.push(`Tokens (${report.tokens.length}): ${report.tokens.map(t => `${t.name} (${ids(t.id)})`).join('; ') || 'none'}`);
  lines.push(`Contracts (${report.contracts.length}): ${report.contracts.map(c => `${c.name} (${ids(c.id)})`).join('; ') || 'none'}`);
  lines.push(`Holders (${report.holders.length}): ${report.holders.map(h => `${h.name} [${h.kind}]`).join('; ') || 'none'}`);
  const section = (title: string, items: string[]) => { if (items.length) { lines.push(''); lines.push(`${title}:`); for (const i of items) lines.push(`  - ${i}`); } };
  section('Left out (not checked until you add them)', report.omitted.map(o => `${o.entity} ${o.field}: ${o.reason}`));
  section('Not in the draft', report.excluded.map(x => `${x.entity}: ${x.reason}`));
  section('Not found on the chain', report.notFound.map(f => `${f.entity} (${f.network})`));
  section('Topics (the map has no topics yet)', report.topics.map(t => `${t.id} (${t.network}) in ${t.foundAt}`));
  section('Unclassified ids', report.unclassified.map(u => `${u.id} (${u.network}) in ${u.foundAt}`));
  section('Accounts with no key or treasury here', report.unreferencedAccounts.map(a => `${a.id} (${a.network}) in ${a.foundAt}`));
  lines.push('');
  lines.push(`Next: ${report.nextStep}`);
  return lines.join('\n');
}
