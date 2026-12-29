// src/verify/index.ts
//
// `apix verify`: run the three production checks — scan (repo), map validate,
// and chain check — in order, each always run, and reduce them to one verdict.
// No keys; the chain step is read-only public mirror-node GETs. A failing step
// never hides the others, and whatever cannot be read is a blocker, never a pass.
// The steps and the totals live in ./steps, shared with the GitHub Action.

import { ScanResult, Finding, ScanSummary, SuppressedFinding } from '../scan/types';
import { toArtifact, CheckOptions } from '../check';
import { ChainAdapter } from '../chain/adapter';
import { NetworkName } from '../map/schema';
import { MapStep, CheckStep, VerifyVerdict, scanStep, mapStep, chainStep, mapSummary, chainSummary, tally, exitCodeFor, acceptedInSteps } from './steps';

export { NO_MAP_WARNING } from './steps';
export type { MapStep, CheckStep, VerifyVerdict } from './steps';

export interface VerifyResult {
  schemaVersion: 1;
  command: 'verify';
  root: string;
  network: NetworkName | null;
  scan: ScanResult;
  map: MapStep;
  check: CheckStep;
  summary: ScanSummary;
  verdict: VerifyVerdict;
  /** Blockers accepted in apix.allowlist.json (not counted in the verdict, listed for review) */
  accepted: SuppressedFinding[];
}

export interface VerifyOptions {
  network?: NetworkName;
  history?: boolean;
  /** Injected for tests (recorded chain responses); the CLI uses the real mirror node */
  adapter?: ChainAdapter;
  /** Contract source verification in the chain step: false skips it (see CheckOptions) */
  verification?: CheckOptions['verification'];
}

export async function runVerify(dir: string, options: VerifyOptions = {}): Promise<VerifyResult> {
  const scan = scanStep(dir, { history: options.history });
  const map = mapStep(dir);
  // Chain: only when the map is valid and declares the chosen network (default: the map's first).
  const network: NetworkName | null = options.network ?? (map.valid ? map.networks[0] ?? null : null);
  const check = await chainStep(dir, map, network, options.adapter, options.verification === undefined ? {} : { verification: options.verification });
  const { summary, verdict } = tally(scan.summary, mapSummary(map.step), [chainSummary(check)]);
  const accepted = acceptedInSteps(scan, map.step, [check]);
  return { schemaVersion: 1, command: 'verify', root: scan.root, network, scan, map: map.step, check, summary, verdict, accepted };
}

/** 0 no blockers (or warnings without strict), 1 blockers (or warnings with strict), 2 invalid map */
export function verifyExitCode(result: VerifyResult, strict = false): 0 | 1 | 2 {
  return exitCodeFor(result.summary, result.map.present && !result.map.result.valid, strict);
}

/** The --json object: { schemaVersion, command, network, steps, summary, verdict } */
export function verifyJson(result: VerifyResult): object {
  return {
    schemaVersion: 1,
    command: 'verify',
    network: result.network,
    steps: {
      scan: result.scan,
      map: result.map.present ? result.map.result : { present: false, findings: result.map.findings, summary: result.map.summary },
      check: result.check.ran
        ? 'error' in result.check
          ? { error: result.check.error }
          : result.check.outcome.kind === 'checked'
            ? result.check.outcome.result
            : result.check.outcome
        : { skipped: result.check.skipped },
    },
    summary: result.summary,
    verdict: result.verdict,
    accepted: result.accepted,
  };
}

const stable = (f: Finding) => ({ id: f.id, rule: f.rule, area: f.area, severity: f.severity, title: f.title, message: f.message, fix: f.fix, file: f.file, line: f.line });

/** The byte-stable --write artifact (no root path, no timestamps): the thing T3 anchors on HCS */
export function verifyArtifact(result: VerifyResult): object {
  const mapArtifact = result.map.present
    ? { valid: result.map.result.valid, errors: result.map.result.errors, findings: result.map.result.findings.map(stable), summary: result.map.result.summary }
    : { present: false, findings: result.map.findings.map(stable), summary: result.map.summary };
  const chainArtifact = !result.check.ran
    ? { skipped: result.check.skipped }
    : 'error' in result.check
      ? { error: result.check.error }
      : result.check.outcome.kind === 'checked'
        ? toArtifact(result.check.outcome.result)
        : { invalidMap: true };
  return {
    schemaVersion: 1,
    command: 'verify',
    network: result.network,
    steps: {
      code: { findings: result.scan.findings.map(stable), summary: result.scan.summary },
      map: mapArtifact,
      chain: chainArtifact,
    },
    summary: result.summary,
    verdict: result.verdict,
    // Accepted blockers, so the anchored artifact says what was accepted and by whom. Absent when none (old artifacts unchanged).
    ...(result.accepted.length
      ? { accepted: result.accepted.map(a => ({ id: a.id, reason: a.reason ?? '', by: a.acceptedBy ?? null, date: a.acceptedAt ?? null })).sort((x, y) => x.id.localeCompare(y.id)) }
      : {}),
  };
}
