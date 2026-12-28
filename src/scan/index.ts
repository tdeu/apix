// src/scan/index.ts
//
// `apix scan`: reads a repo and reports what puts keys, money or users at
// risk. Repo side only for now (no network, no keys needed); the chain side
// and the production map come next and report in the same format.

import { collectProject, hasIgnoreComment, ScannedFile } from './files';
import { secretRules, keysInGitHistory } from './rules/secrets';
import { hederaRules } from './rules/hedera';
import { agentRunRules } from './rules/agent-run';
import { operatorSigningRules } from './rules/operator-signing';
import { packageRules } from './rules/packages';
import { testNetworkRules } from './rules/test-network';
import { readAllowlist, fingerprint, identify, applyAllowlist, ALLOWLIST_PATH } from './allowlist';
import { Finding, RawFinding, ScanResult, SuppressedFinding, summarize } from './types';

export interface ScanOptions {
  /** Also search git history for committed keys (default true) */
  history?: boolean;
  /**
   * Apply apix.allowlist.json and apix-ignore comments (default true). apix
   * accept reads every finding, accepted or not, with false.
   */
  allowlist?: boolean;
}

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 } as const;

/**
 * Rules whose risk depends on the whole file, not the flagged line (a route's
 * access check can be anywhere in it): an acceptance covers the whole file.
 */
export const FILE_SCOPED_RULES: ReadonlySet<string> = new Set(['hedera/operator-signs-for-user', 'hedera/unprotected-operator-route']);

function withIds(raw: RawFinding[], byRel: Map<string, ScannedFile>): Finding[] {
  const seen = new Map<string, number>();
  return raw.map(finding => {
    const file = finding.file ? byRel.get(finding.file) : undefined;
    const code = file && finding.line ? file.lines[finding.line - 1] : undefined;
    const base = fingerprint(finding, code, 1);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    const id = occurrence > 1 ? fingerprint(finding, code, occurrence) : base;
    // What a reviewer accepts: the flagged line, or the whole file for route rules
    const reviewedCode = file && FILE_SCOPED_RULES.has(finding.rule) ? file.lines.join('\n') : code;
    return identify(finding, id, { kind: 'scan' }, reviewedCode);
  });
}

export function runScan(directory: string, options: ScanOptions = {}): ScanResult {
  const { facts, files, coverage } = collectProject(directory);
  const checkHistory = options.history !== false && facts.isGitRepo;
  const byRel = new Map(files.map(f => [f.rel, f]));

  const raw: RawFinding[] = [
    ...secretRules(files, facts),
    ...hederaRules(files, facts),
    ...agentRunRules(files, facts),
    ...operatorSigningRules(files, facts),
    ...packageRules(facts),
    ...testNetworkRules(files, facts),
    ...(checkHistory ? keysInGitHistory(facts) : []),
  ];

  const allowlist = readAllowlist(facts.root);
  if (allowlist.error) {
    raw.push({
      rule: 'apix/allowlist-invalid',
      area: 'secrets',
      severity: 'blocker',
      source: 'deterministic',
      title: 'Allow-list file cannot be read',
      message: `${allowlist.error}. No finding can be accepted until it is fixed.`,
      fix: `Fix the JSON in ${ALLOWLIST_PATH}.`,
      file: ALLOWLIST_PATH,
    });
  }

  const findings: Finding[] = [];
  if (options.allowlist === false) allowlist.entries = [];
  // An entry for a check that did not run (git history with --no-history) is neither applied nor stale
  const accepted = applyAllowlist(withIds(raw, byRel), allowlist.entries, { kind: 'scan' },
    entry => !checkHistory && entry.rule === 'secrets/key-in-git-history');
  const suppressed: SuppressedFinding[] = [...accepted.suppressed];

  for (const finding of accepted.findings) {
    const file = finding.file ? byRel.get(finding.file) : undefined;
    const ignored = options.allowlist !== false && file && finding.line ? hasIgnoreComment(file, finding.line) : false;
    if (ignored && finding.severity !== 'blocker') {
      suppressed.push({ id: finding.id, rule: finding.rule, severity: finding.severity, file: finding.file, line: finding.line, by: 'inline' });
      continue;
    }
    if (ignored) {
      // Blockers cannot be silenced in the code itself: whoever wrote the problem could hide it
      findings.push({
        ...finding,
        message: `${finding.message} An apix-ignore comment is on this line, but comments cannot silence blockers.`,
        fix: `${finding.fix} If it is truly acceptable, run \`apix accept ${finding.id} --reason "..."\` and commit ${ALLOWLIST_PATH} in a reviewed pull request.`,
      });
      continue;
    }
    findings.push(finding);
  }

  findings.sort((a, b) =>
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.file ?? '').localeCompare(b.file ?? '') ||
    (a.line ?? 0) - (b.line ?? 0) ||
    a.id.localeCompare(b.id));

  return {
    schemaVersion: 2,
    command: 'scan',
    root: facts.root,
    filesScanned: coverage.filesScanned,
    coverage,
    gitHistoryChecked: checkHistory,
    gitHistoryShallow: checkHistory && facts.isShallow,
    findings,
    suppressed,
    staleAllowlistEntries: accepted.stale,
    legacyAllowlistEntries: accepted.legacy,
    summary: summarize(findings),
  };
}

export * from './types';
