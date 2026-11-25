// src/scan/index.ts
//
// `apix scan`: reads a repo and reports what puts keys, money or users at
// risk. Repo side only for now (no network, no keys needed); the chain side
// and the production map come next and report in the same format.

import { collectProject } from './files';
import { secretRules, keysInGitHistory } from './rules/secrets';
import { hederaRules } from './rules/hedera';
import { Finding, ScanResult, summarize } from './types';

export interface ScanOptions {
  /** Also search git history for committed keys (default true) */
  history?: boolean;
}

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 } as const;

export function runScan(directory: string, options: ScanOptions = {}): ScanResult {
  const { facts, files } = collectProject(directory);
  const checkHistory = options.history !== false && facts.isGitRepo;

  const findings: Finding[] = [
    ...secretRules(files, facts),
    ...hederaRules(files, facts),
    ...(checkHistory ? keysInGitHistory(facts) : []),
  ].sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.file ?? '').localeCompare(b.file ?? '') ||
    (a.line ?? 0) - (b.line ?? 0));

  return {
    schemaVersion: 1,
    command: 'scan',
    root: facts.root,
    filesScanned: files.length,
    gitHistoryChecked: checkHistory,
    findings,
    summary: summarize(findings),
  };
}

export * from './types';
