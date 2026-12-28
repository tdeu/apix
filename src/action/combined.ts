// src/action/combined.ts
//
// One sticky PR comment covering all three production checks — scan, map
// validate, and chain check — and the single verdict that gates the merge.
// The counts and the pass/fail come from the same functions as `apix verify`
// (src/verify/steps.ts); this file only adds the reasons and renders them.
// Whatever the chain could not read fails the check (fail closed in CI).

import { ScanResult, ScanSummary } from '../scan/types';
import { NetworkName } from '../chain/adapter';
import { MapStep, CheckStep, ZERO, mapSummary, chainSummary, chainUnreadable, tally, exitCodeFor, acceptedInSteps } from '../verify/steps';
import { legacyNotice } from '../scan/allowlist';
import { findingsTable, ICON, acceptedSection, ACCEPT_HINT } from './comment';

export const CI_MARKER = '<!-- apix-ci -->';

/** Said in the comment and the log when the Action runs with chain: 'false'. Never a pass of the chain. */
export const CHAIN_SKIPPED = 'Chain check skipped by configuration';

/**
 * Does CI count the "no production map" warning that `apix verify` reports?
 * Not yet: with fail-on: warning it would start failing PRs on every repo that
 * has no apix.yaml. This is the one place CI and `apix verify` still differ
 * (an open decision, APIX-85).
 */
export const CI_COUNTS_MISSING_MAP = false;

export interface CheckRun {
  network: NetworkName;
  step: CheckStep;
}

export interface Combined {
  scan: ScanResult | { error: string };
  map: MapStep;
  /** One per network checked; empty when the map is missing or invalid */
  checks: CheckRun[];
  failOn: 'blocker' | 'warning';
  /** chain: 'false': the chain step was skipped on purpose. Reported as such, never counted as a pass. */
  chainSkippedByConfig?: boolean;
}

export interface Verdict {
  code: 0 | 1;
  reasons: string[];
  totals: { blocker: number; warning: number };
}

function scanRan(scan: Combined['scan']): scan is ScanResult {
  return 'findings' in scan;
}

/** The counts CI gates on, per step: the same as `apix verify` (see CI_COUNTS_MISSING_MAP). */
export function combinedCounts(c: Combined): { code: ScanSummary; map: ScanSummary; chains: ScanSummary[] } {
  return {
    code: scanRan(c.scan) ? c.scan.summary : ZERO,
    map: c.map.present || CI_COUNTS_MISSING_MAP ? mapSummary(c.map) : ZERO,
    chains: c.checks.map(run => chainSummary(run.step)),
  };
}

export function combinedVerdict(c: Combined): Verdict {
  const strict = c.failOn === 'warning';
  const counts = combinedCounts(c);
  const { summary } = tally(counts.code, counts.map, counts.chains);
  const mapInvalid = c.map.present && !c.map.result.valid;
  // A scan that could not run fails CI (verify would have stopped with exit 2).
  const failing = !scanRan(c.scan) || exitCodeFor(summary, mapInvalid, strict) !== 0;

  // Reasons: why it fails, per step. They only explain the verdict above.
  const reasons: string[] = [];
  const explain = (s: ScanSummary, what: string) => {
    if (s.blocker > 0) reasons.push(`${s.blocker} ${what} blocker(s)`);
    else if (strict && s.warning > 0) reasons.push(`${s.warning} ${what} warning(s)`);
  };
  if (!scanRan(c.scan)) reasons.push(`the scan could not run: ${c.scan.error}`);
  else explain(counts.code, 'scan');
  if (mapInvalid && c.map.present) reasons.push(`apix.yaml is not valid (${c.map.result.errors.length} problem(s))`);
  else explain(counts.map, 'map');
  c.checks.forEach((run, i) => {
    const unreadable = chainUnreadable(run.step, run.network);
    if (unreadable) reasons.push(unreadable);
    else explain(counts.chains[i], `${run.network} chain`);
  });

  return { code: failing ? 1 : 0, reasons, totals: { blocker: summary.blocker, warning: summary.warning } };
}

// --- comment rendering ---

function scanSection(scan: Combined['scan']): string[] {
  const lines = ['#### 🔑 Secrets & Hedera scan', ''];
  if (!scanRan(scan)) return [...lines, `⚠️ The scan could not run: ${scan.error}`];
  const { blocker, warning, info } = scan.summary;
  if (scan.findings.length === 0) lines.push('No leaked keys or known Hedera mistakes in the files scanned. ✅');
  else lines.push(`${blocker} blocker(s), ${warning} warning(s)${info ? `, ${info} info` : ''}.`, '', ...findingsTable(scan.findings));
  return lines;
}

function mapSection(c: Combined): string[] {
  const lines = ['#### 🗺️ Production map — `apix.yaml`', ''];
  if (!c.map.present) return [...lines, 'No `apix.yaml` in the scanned directory: the map and chain checks were skipped.'];
  const map = c.map.result;
  if (!map.valid) {
    lines.push(`⚠️ The map is not valid (${map.errors.length} problem(s)); the chain check was skipped until it is fixed.`, '');
    for (const e of map.errors.slice(0, 15)) lines.push(`- ${e.message}${e.line ? ` (\`apix.yaml:${e.line}\`)` : ''}`);
    return lines;
  }
  if (map.findings.length === 0) lines.push('Valid, no authority problems. ✅');
  else lines.push(`Valid. ${map.summary.blocker} blocker(s), ${map.summary.warning} warning(s).`, '', ...findingsTable(map.findings));
  return lines;
}

function checkSection(run: CheckRun): string[] {
  const lines = [`#### ⛓️ Chain check — ${run.network}`, ''];
  const { step } = run;
  if (!step.ran) return [...lines, `Skipped: ${step.skipped}.`];
  const unreadable = chainUnreadable(step, run.network);
  if (unreadable) return [...lines, `⚠️ **Failing closed:** ${unreadable}. The map could not be verified against the chain, so this check fails. Re-run when the mirror node is reachable.`];
  if ('error' in step || step.outcome.kind !== 'checked') return [...lines, 'The map is not valid, so nothing was checked against the chain.'];
  const { result } = step.outcome;
  const coverage = `${result.checked.tokens} token(s), ${result.checked.contracts} contract(s)`;
  if (result.notOnNetwork.length) lines.push(`<sub>Not on ${run.network}: ${result.notOnNetwork.join(', ')}.</sub>`, '');
  if (result.findings.length === 0) lines.push(`The chain matches the map (${coverage}). ✅`);
  else lines.push(`${coverage}. ${result.summary.blocker} blocker(s), ${result.summary.warning} warning(s), ${result.summary.info} info.`, '', ...findingsTable(result.findings));
  return lines;
}

function chainSkippedSection(): string[] {
  return [
    '#### ⛓️ Chain check', '',
    `⏭️ **${CHAIN_SKIPPED}** (\`chain: false\`). The map was not compared with the chain, so this is not a pass of the chain check. Run \`apix check\` or \`apix verify\` to verify it.`,
  ];
}

export function renderCombinedComment(c: Combined, verdict = combinedVerdict(c)): string {
  const head: string[] = [CI_MARKER, '### APIX production check', ''];
  if (verdict.code === 0 && c.chainSkippedByConfig) head.push(`No blockers in the scan and the map. ✅ ${CHAIN_SKIPPED}: the chain was not verified.`);
  else if (verdict.code === 0) head.push('All clear — nothing blocks this merge. ✅');
  else head.push(`${ICON.blocker} **Must be fixed before merging:** ${verdict.reasons.join('; ')}.`);

  const accepted = acceptedSection(acceptedInSteps(c.scan, c.map, c.checks.map(run => run.step)));
  const legacy = 'legacyAllowlistEntries' in c.scan ? legacyNotice(c.scan.legacyAllowlistEntries ?? []) : null;
  return [
    ...head, '',
    ...scanSection(c.scan), '',
    ...mapSection(c), '',
    ...c.checks.flatMap(run => [...checkSection(run), '']),
    ...(c.chainSkippedByConfig ? [...chainSkippedSection(), ''] : []),
    ...(accepted.length ? [...accepted, ''] : []),
    ...(legacy ? [`<sub>${legacy}</sub>`, ''] : []),
    `<sub>APIX runs ${c.chainSkippedByConfig ? '`scan` and `map validate` (`check` is off here)' : '`scan`, `map validate` and `check`'} on every PR. ${ACCEPT_HINT}</sub>`,
  ].join('\n');
}
