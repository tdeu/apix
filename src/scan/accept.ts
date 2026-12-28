// src/scan/accept.ts
//
// `apix accept <finding-id> --reason "..."` (APIX-74): record a reviewed
// acceptance in apix.allowlist.json, pinned to a fingerprint of exactly what
// was reviewed (the flagged line, the route file, the map or chain values),
// with who accepted it and when. The acceptance holds while the fingerprint
// matches and expires when the code or value changes. No keys needed: scan and
// map validate are local; with --network, check reads the public mirror node.

import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runScan, FILE_SCOPED_RULES } from './index';
import { Finding } from './types';
import { ALLOWLIST_PATH, AllowlistEntry, readAllowlist, refusalFor } from './allowlist';
import {
  DER_PRIVATE_KEY,
  RAW_KEY_ASSIGNMENT,
} from './rules/secrets';
import { validateMap } from '../map';
import { findMapFile } from '../map/parse';
import { runCheck } from '../check';
import { ChainAdapter, NetworkName } from '../chain/adapter';

export type AcceptErrorKind = 'unknown-id' | 'refused' | 'invalid';

export class AcceptError extends Error {
  constructor(readonly kind: AcceptErrorKind, message: string) {
    super(message);
    this.name = 'AcceptError';
  }
}

export interface AcceptOptions {
  reason: string;
  /** Who accepts (default: git user.name <user.email>) */
  by?: string;
  /** Also look in `apix check` findings for this network */
  network?: NetworkName;
  /** Search git history like `apix scan` (default true) */
  history?: boolean;
  /** Injected for tests */
  now?: () => Date;
  adapter?: ChainAdapter;
  gitUser?: (dir: string) => string | null;
}

export type AcceptStep = 'scan' | 'map' | 'check';

export interface AcceptResult {
  schemaVersion: 1;
  command: 'accept';
  /** The allow-list file written, relative to the directory */
  file: string;
  step: AcceptStep;
  entry: AllowlistEntry;
  /** Ids of entries this one replaced (the same id, or an expired acceptance at the same place) */
  replaced: string[];
  /** What the fingerprint covers, in words */
  covers: string;
}

/** "Name <email>" from git config, or whichever of the two is set */
export function gitUserOf(dir: string): string | null {
  const read = (key: string): string | undefined => {
    try {
      const value = execFileSync('git', ['config', key], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  };
  const name = read('user.name');
  const email = read('user.email');
  if (name && email) return `${name} <${email}>`;
  return name ?? email ?? null;
}

function covers(step: AcceptStep, finding: Finding): string {
  if (step === 'map') return 'the map values this finding is about';
  if (step === 'check') return 'the map and chain values this finding compared';
  if (finding.rule === 'secrets/key-in-git-history') return 'the commits that hold a key';
  if (FILE_SCOPED_RULES.has(finding.rule)) return `the whole file ${finding.file}`;
  return finding.line ? `line ${finding.line} of ${finding.file}` : 'this finding';
}

/** Looks like it holds a private key: a reason is committed, so it must never carry one */
function holdsKey(text: string): boolean {
  return new RegExp(DER_PRIVATE_KEY.source, DER_PRIVATE_KEY.flags.replace('g', '')).test(text) || RAW_KEY_ASSIGNMENT.test(text);
}

export async function runAccept(directory: string, id: string, options: AcceptOptions): Promise<AcceptResult> {
  const dir = path.resolve(directory);
  const reason = (options.reason ?? '').trim();
  if (!id || !id.trim()) throw new AcceptError('invalid', 'Give the id of the finding to accept (from apix scan, apix map validate or apix check).');
  if (!reason) throw new AcceptError('invalid', 'A reason is required: --reason "why this is acceptable". Reviewers read it in the pull request.');
  if (holdsKey(reason)) throw new AcceptError('invalid', 'The reason looks like it contains a private key. It is committed to the repo: describe the key instead of pasting it.');

  const existing = readAllowlist(dir);
  if (existing.error) throw new AcceptError('invalid', `${existing.error}. Fix it before accepting anything.`);

  // Every finding, accepted or not, from the steps that can run here
  const steps: Array<{ step: AcceptStep; findings: Finding[] }> = [];
  steps.push({ step: 'scan', findings: runScan(dir, { history: options.history, allowlist: false }).findings });
  const searched = ['apix scan'];
  if (findMapFile(dir)) {
    const map = validateMap(dir, { allowlist: false });
    if (map.valid) steps.push({ step: 'map', findings: map.findings });
    searched.push('apix map validate');
  }
  if (options.network) {
    const outcome = await runCheck(dir, options.network, options.adapter, { allowlist: false });
    if (outcome.kind === 'checked') steps.push({ step: 'check', findings: outcome.result.findings });
    searched.push(`apix check --network ${options.network}`);
  }

  const match = steps.flatMap(s => s.findings.map(f => ({ step: s.step, finding: f }))).find(m => m.finding.id === id);
  if (!match) {
    const inFile = existing.entries.some(e => e.id === id) ? ` It is in ${ALLOWLIST_PATH}, but nothing matches it any more (fixed, or the code changed: accept the new finding's id instead).` : '';
    const chainHint = options.network ? '' : ' For a chain finding, pass --network testnet or --network mainnet.';
    throw new AcceptError('unknown-id', `No finding with id "${id}" in ${searched.join(', ')}.${inFile}${chainHint} The ids are in each command's output and its --json.`);
  }
  const { step, finding } = match;
  const refusal = refusalFor(finding.rule);
  if (refusal) throw new AcceptError('refused', refusal);
  if (!finding.fingerprint || !finding.locator) throw new AcceptError('refused', `Finding ${id} has no fingerprint, so an acceptance could not expire: it cannot be accepted.`);

  const by = options.by?.trim() || (options.gitUser ?? gitUserOf)(dir);
  if (!by) throw new AcceptError('invalid', 'Cannot tell who is accepting: set git config user.name and user.email, or pass --by "Name <email>".');

  const entry: AllowlistEntry = {
    id: finding.id,
    rule: finding.rule,
    ...(finding.file ? { file: finding.file } : {}),
    ...(finding.line ? { line: finding.line } : {}),
    reason,
    fingerprint: finding.fingerprint,
    locator: finding.locator,
    acceptedBy: by,
    acceptedAt: (options.now ?? (() => new Date()))().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };

  // Replace the same id, and pinned entries at the same place that no current finding matches (expired)
  const current = new Set(steps.flatMap(s => s.findings.map(f => `${f.id}\u0000${f.fingerprint}`)));
  const file = path.join(dir, ALLOWLIST_PATH);
  const raw = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { schemaVersion?: number; accepted?: unknown[] }) : {};
  const kept: unknown[] = [];
  const replaced: string[] = [];
  for (const item of Array.isArray(raw.accepted) ? raw.accepted : []) {
    const e = item as Partial<AllowlistEntry>;
    const sameId = e?.id === entry.id;
    const expiredHere = typeof e?.fingerprint === 'string' && e.locator === entry.locator && !current.has(`${e.id}\u0000${e.fingerprint}`);
    if (sameId || expiredHere) replaced.push(String(e.id));
    else kept.push(item);
  }
  kept.push(entry);
  fs.writeFileSync(file, JSON.stringify({ ...raw, schemaVersion: 1, accepted: kept }, null, 2) + '\n');

  return { schemaVersion: 1, command: 'accept', file: ALLOWLIST_PATH, step, entry, replaced, covers: covers(step, finding) };
}
