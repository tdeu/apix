// src/scan/types.ts
//
// The shared finding format. Every check (repo side today, chain side later)
// reports findings in this shape, so the CLI, the --json output and the
// future GitHub Action can consume them without knowing which check ran.

/** blocker: must be fixed before mainnet. warning: likely a problem. info: worth knowing. */
export type Severity = 'blocker' | 'warning' | 'info';

/** Area of the production map a finding belongs to */
export type FindingArea = 'authority' | 'secrets' | 'hedera' | 'cost';

export interface Finding {
  /** Stable rule id, e.g. "secrets/private-key-in-source" */
  rule: string;
  area: FindingArea;
  severity: Severity;
  /** Deterministic findings may block; AI findings never do (none exist yet) */
  source: 'deterministic';
  title: string;
  /** What was found, in plain language. Never contains a full secret. */
  message: string;
  /** How to fix it */
  fix: string;
  /** Repo-relative path, when the finding points at a file */
  file?: string;
  /** 1-based line, when known */
  line?: number;
  /** Short, masked excerpt of the offending line */
  evidence?: string;
}

export interface ScanSummary {
  blocker: number;
  warning: number;
  info: number;
}

export interface ScanResult {
  /** Version of this JSON shape; bump on breaking changes */
  schemaVersion: 1;
  command: 'scan';
  root: string;
  filesScanned: number;
  gitHistoryChecked: boolean;
  findings: Finding[];
  summary: ScanSummary;
}

export function summarize(findings: Finding[]): ScanSummary {
  const summary: ScanSummary = { blocker: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity]++;
  return summary;
}
