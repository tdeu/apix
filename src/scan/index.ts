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
import { readAllowlist, fingerprint, ALLOWLIST_PATH } from './allowlist';
import { Finding, RawFinding, ScanResult, SuppressedFinding, summarize } from './types';

export interface ScanOptions {
  /** Also search git history for committed keys (default true) */
  history?: boolean;
}

const SEVERITY_ORDER = { blocker: 0, warning: 1, info: 2 } as const;

function withIds(raw: RawFinding[], byRel: Map<string, ScannedFile>): Finding[] {
  const seen = new Map<string, number>();
  return raw.map(finding => {
    const file = finding.file ? byRel.get(finding.file) : undefined;
    const code = file && finding.line ? file.lines[finding.line - 1] : undefined;
    const base = fingerprint(finding, code, 1);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { ...finding, id: occurrence > 1 ? fingerprint(finding, code, occurrence) : base };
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
  const suppressed: SuppressedFinding[] = [];
  const matchedAllowlist = new Set<string>();

  for (const finding of withIds(raw, byRel)) {
    const accepted = allowlist.entries.get(finding.id);
    if (accepted) {
      matchedAllowlist.add(finding.id);
      suppressed.push({ id: finding.id, rule: finding.rule, severity: finding.severity, file: finding.file, line: finding.line, by: 'allowlist', reason: accepted.reason });
      continue;
    }
    const file = finding.file ? byRel.get(finding.file) : undefined;
    const ignored = file && finding.line ? hasIgnoreComment(file, finding.line) : false;
    if (ignored && finding.severity !== 'blocker') {
      suppressed.push({ id: finding.id, rule: finding.rule, severity: finding.severity, file: finding.file, line: finding.line, by: 'inline' });
      continue;
    }
    if (ignored) {
      // Blockers cannot be silenced in the code itself: whoever wrote the problem could hide it
      findings.push({
        ...finding,
        message: `${finding.message} An apix-ignore comment is on this line, but comments cannot silence blockers.`,
        fix: `${finding.fix} If it is truly acceptable, add id ${finding.id} with a reason to ${ALLOWLIST_PATH}, in a reviewed pull request.`,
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
    // An entry for a check that did not run (git history with --no-history) is not stale
    staleAllowlistEntries: [...allowlist.entries.values()]
      .filter(entry => !matchedAllowlist.has(entry.id) && (checkHistory || entry.rule !== 'secrets/key-in-git-history'))
      .map(entry => entry.id)
      .sort(),
    summary: summarize(findings),
  };
}

export * from './types';
