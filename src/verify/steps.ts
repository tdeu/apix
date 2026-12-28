// src/verify/steps.ts
//
// The steps behind one APIX verdict: scan (code), map validate, chain check,
// and the totals. `apix verify` (src/verify/index.ts) and the GitHub Action
// (src/action) both compose these, so the CLI and CI cannot disagree on what
// counts as a blocker. Each caller only decides which networks to check and
// how to render the result.

import { runScan } from '../scan';
import { ScanResult, Finding, ScanSummary, SuppressedFinding } from '../scan/types';
import { acceptedBlockers } from '../scan/allowlist';
import { validateMap, MapValidateResult } from '../map';
import { loadMap, findMapFile } from '../map/parse';
import { runCheck, CheckOutcome, CheckOptions } from '../check';
import { ChainAdapter } from '../chain/adapter';
import { NetworkName } from '../map/schema';
import { maskSecrets } from '../utils/secrets';

export const ZERO: ScanSummary = { blocker: 0, warning: 0, info: 0 };

/** The warning a project gets when it has no apix.yaml yet (not a blocker) */
export const NO_MAP_WARNING: Finding = {
  id: 'verify-no-map',
  rule: 'verify/no-production-map',
  area: 'authority',
  severity: 'warning',
  source: 'deterministic',
  title: 'No production map',
  message: "No production map: authority isn't verified. Run `npx --no-install apix map schema` and record who holds each key.",
  fix: 'Record who holds each key, role, token and contract in apix.yaml (run `npx --no-install apix map schema` for the format).',
};

export type MapStep =
  | { present: true; result: MapValidateResult }
  | { present: false; findings: Finding[]; summary: ScanSummary };

export type CheckStep =
  | { ran: true; outcome: CheckOutcome }
  | { ran: true; error: string }
  | { ran: false; skipped: string };

export interface VerifyVerdict {
  verified: boolean;
  blockers: { code: number; map: number; chain: number; total: number };
  warnings: number;
}

/** The map step plus what the chain step needs from it */
export interface MapStepResult {
  step: MapStep;
  valid: boolean;
  /** Networks the map declares (empty unless the map is valid) */
  networks: NetworkName[];
}

// --- the steps ---

/** 1. Code: scan the repo. Throws if the scan cannot run; the caller decides how to report it. */
export function scanStep(dir: string, options: { history?: boolean } = {}): ScanResult {
  return runScan(dir, { history: options.history });
}

/** 2. Map: validate + review when present; otherwise one warning (not a blocker). */
export function mapStep(dir: string): MapStepResult {
  if (!findMapFile(dir)) {
    return { step: { present: false, findings: [NO_MAP_WARNING], summary: { blocker: 0, warning: 1, info: 0 } }, valid: false, networks: [] };
  }
  const result = validateMap(dir);
  const networks = result.valid ? loadMap(dir).map?.networks ?? [] : [];
  return { step: { present: true, result }, valid: result.valid, networks };
}

/** 3. Chain: only when the map is valid and declares the network. A check that throws is reported, never a pass. */
export async function chainStep(dir: string, map: MapStepResult, network: NetworkName | null, adapter?: ChainAdapter, checkOptions: CheckOptions = {}): Promise<CheckStep> {
  if (!map.step.present) return { ran: false, skipped: 'no apix.yaml: there is nothing to compare with the chain' };
  if (!map.valid) return { ran: false, skipped: 'the map is invalid: fix it, then the chain can be checked' };
  if (!network) return { ran: false, skipped: 'no network chosen and the map declares none' };
  if (!map.networks.includes(network)) return { ran: false, skipped: `the map does not declare ${network}` };
  try {
    return { ran: true, outcome: await runCheck(dir, network, adapter, checkOptions) };
  } catch (error) {
    return { ran: true, error: maskSecrets((error as Error).message) };
  }
}

// --- accepted blockers ---

/**
 * The blockers accepted in apix.allowlist.json across the steps that ran, so
 * verify and the PR comment can list them (the review happens in the PR).
 */
export function acceptedInSteps(scan: ScanResult | { error: string }, map: MapStep, checks: CheckStep[]): SuppressedFinding[] {
  const out: SuppressedFinding[] = [];
  if ('suppressed' in scan) out.push(...acceptedBlockers(scan.suppressed));
  if (map.present) out.push(...acceptedBlockers(map.result.suppressed ?? []));
  for (const step of checks) {
    if (step.ran && !('error' in step) && step.outcome.kind === 'checked') out.push(...acceptedBlockers(step.outcome.result.suppressed ?? []));
  }
  return out;
}

// --- totals ---

export function mapSummary(step: MapStep): ScanSummary {
  return step.present ? step.result.summary : step.summary;
}

/**
 * The chain step's counts. A check that could not run is one blocker. A check
 * with failed mirror reads counts at least one blocker even when no finding
 * came of it (e.g. a holder account read for a key that is unset on-chain):
 * whatever cannot be read is a blocker, never a pass.
 */
export function chainSummary(step: CheckStep): ScanSummary {
  if (step.ran && 'error' in step) return { blocker: 1, warning: 0, info: 0 };
  if (step.ran && step.outcome.kind === 'checked') {
    const { summary, reads } = step.outcome.result;
    return reads.failed > 0 && summary.blocker === 0 ? { ...summary, blocker: 1 } : summary;
  }
  return ZERO;
}

/** Was any chain read impossible (check threw, or mirror reads failed)? Describes it, else null. */
export function chainUnreadable(step: CheckStep, network: NetworkName): string | null {
  if (step.ran && 'error' in step) return `the mirror node could not be reached for ${network} (${step.error})`;
  if (step.ran && step.outcome.kind === 'checked' && step.outcome.result.reads.failed > 0) {
    const failed = step.outcome.result.reads.failed;
    return `${failed} ${network} mirror read${failed === 1 ? '' : 's'} failed`;
  }
  return null;
}

/** One summary and verdict from the code, map and chain counts (one chain entry per network checked). */
export function tally(code: ScanSummary, map: ScanSummary, chains: ScanSummary[]): { summary: ScanSummary; verdict: VerifyVerdict } {
  const chain = chains.reduce((a, s) => ({ blocker: a.blocker + s.blocker, warning: a.warning + s.warning, info: a.info + s.info }), ZERO);
  const summary: ScanSummary = {
    blocker: code.blocker + map.blocker + chain.blocker,
    warning: code.warning + map.warning + chain.warning,
    info: code.info + map.info + chain.info,
  };
  const verdict: VerifyVerdict = {
    verified: summary.blocker === 0,
    blockers: { code: code.blocker, map: map.blocker, chain: chain.blocker, total: summary.blocker },
    warnings: summary.warning,
  };
  return { summary, verdict };
}

/** 0 no blockers (or warnings without strict), 1 blockers (or warnings with strict), 2 invalid map */
export function exitCodeFor(summary: ScanSummary, mapInvalid: boolean, strict = false): 0 | 1 | 2 {
  if (mapInvalid) return 2;
  return summary.blocker > 0 || (strict && summary.warning > 0) ? 1 : 0;
}
