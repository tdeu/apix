// src/scan/types.ts
//
// The shared finding format. Every check (repo side today, chain side later)
// reports findings in this shape, so the CLI, the --json and SARIF output and
// the future GitHub Action can consume them without knowing which check ran.

import type { Coverage } from './files';

/** blocker: must be fixed before mainnet. warning: likely a problem. info: worth knowing. */
export type Severity = 'blocker' | 'warning' | 'info';

/** Area of the production map a finding belongs to */
export type FindingArea = 'authority' | 'secrets' | 'hedera' | 'cost';

/** What a rule reports, before the scan gives it an identity */
export interface RawFinding {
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
  /**
   * Map and check findings: the place in apix.yaml the finding is about, as a
   * dotted path (e.g. "contracts.Vault.upgrade"). Part of the locator an
   * acceptance is tied to (APIX-74).
   */
  subject?: string;
  /**
   * The values a reviewer accepts when accepting this finding (map values,
   * chain values, commit hashes). Hashed into the fingerprint, never printed:
   * the finding id assignment drops it. Without it the flagged line is hashed.
   */
  reviewed?: unknown;
}

/** An acceptance in apix.allowlist.json that no longer covers the code or value it was given for */
export interface ExpiredAcceptance {
  id: string;
  reason: string;
  acceptedBy?: string;
  acceptedAt?: string;
}

export interface Finding extends Omit<RawFinding, 'reviewed'> {
  /**
   * Stable identity: a hash of the rule, the file and the offending code
   * (not the line number), so it survives unrelated edits. Used by the
   * allow-list and to match findings across runs.
   */
  id: string;
  /**
   * Hash of exactly what a reviewer accepts (the flagged line, the route file,
   * the map or chain values): an acceptance holds while this is unchanged.
   */
  fingerprint?: string;
  /** Where the finding is, independent of its content: pairs an expired acceptance with the finding that replaced it */
  locator?: string;
  /** Set when an acceptance for this place expired because the code or value changed */
  expiredAcceptance?: ExpiredAcceptance;
}

/** A finding that did not count, and why */
export interface SuppressedFinding {
  id: string;
  rule: string;
  severity: Severity;
  file?: string;
  line?: number;
  /** allowlist: accepted in apix.allowlist.json (reviewed). inline: apix-ignore comment (warnings and info only). */
  by: 'allowlist' | 'inline';
  reason?: string;
  title?: string;
  /** Who accepted it and when (apix accept); absent on a legacy entry */
  acceptedBy?: string;
  acceptedAt?: string;
  /** Accepted by an entry with no fingerprint (written before apix accept): it never expires */
  legacy?: boolean;
}

export interface ScanSummary {
  blocker: number;
  warning: number;
  info: number;
}

export interface ScanResult {
  /** Version of this JSON shape; bump on breaking changes */
  schemaVersion: 2;
  command: 'scan';
  root: string;
  /** Kept for readers of schema 1; equals coverage.filesScanned */
  filesScanned: number;
  coverage: Coverage;
  gitHistoryChecked: boolean;
  /** The clone was shallow (e.g. CI checkout with fetch-depth 1): only recent history was searched */
  gitHistoryShallow: boolean;
  /** Findings that count: these decide the exit code */
  findings: Finding[];
  suppressed: SuppressedFinding[];
  /** Allow-list entries that matched nothing (fixed, or code changed): safe to remove */
  staleAllowlistEntries: string[];
  /** Legacy allow-list entries (no fingerprint) that matched: they never expire until pinned with apix accept */
  legacyAllowlistEntries?: string[];
  summary: ScanSummary;
}

export function summarize(findings: Finding[]): ScanSummary {
  const summary: ScanSummary = { blocker: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity]++;
  return summary;
}
