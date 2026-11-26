// src/action/combined.ts
//
// One sticky PR comment covering all three production checks — scan, map
// validate, and chain check — and the single verdict that gates the merge.
// The mirror node being unreachable fails the check (fail closed in CI).

import { ScanResult, Finding } from '../scan/types';
import { MapValidateResult } from '../map';
import { CheckOutcome } from '../check';
import { NetworkName } from '../chain/adapter';
import { findingsTable, ICON } from './comment';

export const CI_MARKER = '<!-- apix-ci -->';

export interface CheckRun {
  network: NetworkName;
  /** Present when the check ran (even if it found the map invalid) */
  outcome?: CheckOutcome;
  /** Present when the check itself threw (e.g. DNS failure before any read) */
  error?: string;
}

export interface Combined {
  scan: ScanResult | { error: string };
  mapPresent: boolean;
  map?: MapValidateResult;
  checks: CheckRun[];
  failOn: 'blocker' | 'warning';
}

export interface Verdict {
  code: 0 | 1;
  reasons: string[];
  totals: { blocker: number; warning: number };
}

function scanRan(scan: Combined['scan']): scan is ScanResult {
  return 'findings' in scan;
}

/** Was any chain read impossible (mirror unreachable / errored)? Fail closed. */
function mirrorUnreachable(run: CheckRun): string | null {
  if (run.error) return `the mirror node could not be reached for ${run.network} (${run.error})`;
  if (run.outcome?.kind === 'checked' && run.outcome.result.reads.failed > 0) {
    return `${run.outcome.result.reads.failed} ${run.network} mirror read${run.outcome.result.reads.failed === 1 ? '' : 's'} failed`;
  }
  return null;
}

export function combinedVerdict(c: Combined): Verdict {
  const reasons: string[] = [];
  const totals = { blocker: 0, warning: 0 };
  const strict = c.failOn === 'warning';
  const count = (blocker: number, warning: number) => { totals.blocker += blocker; totals.warning += warning; };

  // Scan
  if (!scanRan(c.scan)) {
    reasons.push(`the scan could not run: ${c.scan.error}`);
  } else {
    count(c.scan.summary.blocker, c.scan.summary.warning);
    if (c.scan.summary.blocker > 0) reasons.push(`${c.scan.summary.blocker} scan blocker(s)`);
    else if (strict && c.scan.summary.warning > 0) reasons.push(`${c.scan.summary.warning} scan warning(s)`);
  }

  // Map
  if (c.mapPresent && c.map) {
    if (!c.map.valid) {
      reasons.push(`apix.yaml is not valid (${c.map.errors.length} problem(s))`);
    } else {
      count(c.map.summary.blocker, c.map.summary.warning);
      if (c.map.summary.blocker > 0) reasons.push(`${c.map.summary.blocker} map blocker(s)`);
      else if (strict && c.map.summary.warning > 0) reasons.push(`${c.map.summary.warning} map warning(s)`);
    }
  }

  // Chain checks
  for (const run of c.checks) {
    const unreachable = mirrorUnreachable(run);
    if (unreachable) { reasons.push(unreachable); continue; }
    if (run.outcome?.kind === 'checked') {
      const { summary } = run.outcome.result;
      count(summary.blocker, summary.warning);
      if (summary.blocker > 0) reasons.push(`${summary.blocker} ${run.network} chain blocker(s)`);
      else if (strict && summary.warning > 0) reasons.push(`${summary.warning} ${run.network} chain warning(s)`);
    } else if (run.outcome?.kind === 'invalid-map') {
      reasons.push(`apix.yaml is not valid, so the ${run.network} chain check did not run`);
    }
  }

  return { code: reasons.length > 0 ? 1 : 0, reasons, totals };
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
  if (!c.mapPresent || !c.map) return [...lines, 'No `apix.yaml` in the scanned directory: the map and chain checks were skipped.'];
  if (!c.map.valid) {
    lines.push(`⚠️ The map is not valid (${c.map.errors.length} problem(s)); the chain check was skipped until it is fixed.`, '');
    for (const e of c.map.errors.slice(0, 15)) lines.push(`- ${e.message}${e.line ? ` (\`apix.yaml:${e.line}\`)` : ''}`);
    return lines;
  }
  if (c.map.findings.length === 0) lines.push('Valid, no authority problems. ✅');
  else lines.push(`Valid. ${c.map.summary.blocker} blocker(s), ${c.map.summary.warning} warning(s).`, '', ...findingsTable(c.map.findings));
  return lines;
}

function checkSection(run: CheckRun): string[] {
  const lines = [`#### ⛓️ Chain check — ${run.network}`, ''];
  const unreachable = mirrorUnreachable(run);
  if (unreachable) return [...lines, `⚠️ **Failing closed:** ${unreachable}. The map could not be verified against the chain, so this check fails. Re-run when the mirror node is reachable.`];
  if (run.outcome?.kind !== 'checked') return [...lines, 'The map is not valid, so nothing was checked against the chain.'];
  const { result } = run.outcome;
  const coverage = `${result.checked.tokens} token(s), ${result.checked.contracts} contract(s)`;
  if (result.notOnNetwork.length) lines.push(`<sub>Not on ${run.network}: ${result.notOnNetwork.join(', ')}.</sub>`, '');
  if (result.findings.length === 0) lines.push(`The chain matches the map (${coverage}). ✅`);
  else lines.push(`${coverage}. ${result.summary.blocker} blocker(s), ${result.summary.warning} warning(s), ${result.summary.info} info.`, '', ...findingsTable(result.findings));
  return lines;
}

export function renderCombinedComment(c: Combined, verdict = combinedVerdict(c)): string {
  const head: string[] = [CI_MARKER, '### APIX production check', ''];
  if (verdict.code === 0) head.push('All clear — nothing blocks this merge. ✅');
  else head.push(`${ICON.blocker} **Must be fixed before merging:** ${verdict.reasons.join('; ')}.`);

  return [
    ...head, '',
    ...scanSection(c.scan), '',
    ...mapSection(c), '',
    ...c.checks.flatMap(run => [...checkSection(run), '']),
    '<sub>APIX runs `scan`, `map validate` and `check` on every PR. To accept a reviewed finding, add its id and a reason to `apix.allowlist.json`.</sub>',
  ].join('\n');
}
